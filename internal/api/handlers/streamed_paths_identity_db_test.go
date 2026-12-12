package handlers

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/rest-mail/rest-mail-server/internal/db/models"
	rmime "github.com/rest-mail/rest-mail-server/internal/mime"
	"gorm.io/gorm"
)

// storedState is everything a message keeps that the streamed paths must leave alone.
type storedState struct {
	source      []byte
	flags       string
	attachments []storedAttachment
}

type storedAttachment struct {
	filename, contentType, checksum string
	size                            int64
	content                         []byte
}

// loadStoredState reads the message's stored source, flags and attachment objects straight
// from the database and the attachment store, never through a streamed path.
func loadStoredState(t *testing.T, db *gorm.DB, id uint) storedState {
	t.Helper()
	var m models.Message
	if err := db.First(&m, id).Error; err != nil {
		t.Fatal(err)
	}
	state := storedState{source: append([]byte(nil), m.Source()...)}
	state.flags = fmt.Sprintf("read=%t answered=%t flagged=%t draft=%t deleted=%t keywords=%q",
		m.IsRead, m.IsAnswered, m.IsFlagged, m.IsDraft, m.IsDeleted, m.Keywords)
	var rows []models.Attachment
	if err := db.Where("message_id = ?", id).Order("id").Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		content, err := os.ReadFile(row.StorageRef)
		if err != nil {
			t.Fatal(err)
		}
		state.attachments = append(state.attachments, storedAttachment{row.Filename, row.ContentType, row.Checksum, row.SizeBytes, content})
	}
	return state
}

// requireSameBytes fails with the field and the offset of the first differing octet.
func requireSameBytes(t *testing.T, field string, want, got []byte) {
	t.Helper()
	if bytes.Equal(want, got) {
		return
	}
	offset := 0
	for offset < len(want) && offset < len(got) && want[offset] == got[offset] {
		offset++
	}
	t.Fatalf("%s differs at offset %d (want %d octets, got %d octets)", field, offset, len(want), len(got))
}

func requireSameState(t *testing.T, step string, before, after storedState) {
	t.Helper()
	requireSameBytes(t, step+": stored source", before.source, after.source)
	if before.flags != after.flags {
		t.Fatalf("%s: flags changed: %s -> %s", step, before.flags, after.flags)
	}
	if len(before.attachments) != len(after.attachments) {
		t.Fatalf("%s: %d attachments became %d", step, len(before.attachments), len(after.attachments))
	}
	for i, want := range before.attachments {
		got := after.attachments[i]
		requireSameBytes(t, fmt.Sprintf("%s: attachment %d (%s) content", step, i, want.filename), want.content, got.content)
		if want.filename != got.filename || want.contentType != got.contentType || want.checksum != got.checksum || want.size != got.size {
			t.Fatalf("%s: attachment %d metadata changed: %+v -> %+v", step, i, want, got)
		}
	}
}

// fetchLiteral runs a UID FETCH and returns the first literal it answers, read octet for octet.
func (c *imapProofClient) fetchLiteral(uid uint, items string) []byte {
	c.t.Helper()
	tag := c.nextTag()
	c.write(fmt.Sprintf("%s UID FETCH %d %s\r\n", tag, uid, items))
	var literal []byte
	for {
		line := c.line()
		if strings.HasPrefix(line, tag+" ") {
			if !strings.HasPrefix(line, tag+" OK") {
				c.t.Fatalf("UID FETCH %s: %q", items, line)
			}
			if literal == nil {
				c.t.Fatalf("UID FETCH %s answered no literal", items)
			}
			return literal
		}
		if match := regexp.MustCompile(`\{(\d+)\}$`).FindStringSubmatch(line); match != nil && literal == nil {
			size, _ := strconv.Atoi(match[1])
			literal = make([]byte, size)
			if _, err := io.ReadFull(c.reader, literal); err != nil {
				c.t.Fatalf("literal of %d octets: %v", size, err)
			}
		}
	}
}

// TestAC04StreamedPathsLeaveStoredBytesAndFlagsIdentical stores a message with an attachment
// and flags through a real IMAP APPEND on PostgreSQL, then reads it through the streamed paths
// (IMAP FETCH, the REST raw route, a forward), and requires the stored source, each
// attachment's bytes and the flags to be exactly as they were, octet for octet (#2107 AC04).
// The attachment holds every octet value, so a text conversion anywhere would show.
func TestAC04StreamedPathsLeaveStoredBytesAndFlagsIdentical(t *testing.T) {
	directory := t.TempDir()
	db := importProofDB(t, &models.OutboundQueue{}, &models.Contact{})
	account := seedAccountsFixture(t, db).user
	if err := db.Model(&models.Mailbox{}).Where("id = ?", account.ID).Update("quota_bytes", int64(1<<24)).Error; err != nil {
		t.Fatal(err)
	}
	apiURL := imapProofAPIIn(t, db, account, directory)
	client := newIMAPProofClient(t, apiURL)

	payload := make([]byte, 0, 1024)
	for i := 0; i < 1024; i++ {
		payload = append(payload, byte(i))
	}
	encoded := base64.StdEncoding.EncodeToString(payload)
	var wrapped strings.Builder
	for len(encoded) > 76 {
		wrapped.WriteString(encoded[:76] + "\r\n")
		encoded = encoded[76:]
	}
	wrapped.WriteString(encoded + "\r\n")
	message := "Message-ID: <ac04@example.test>\r\nFrom: Original <old@example.test>\r\nTo: user@example.test\r\nSubject: ac04\r\n" +
		"Content-Type: multipart/mixed; boundary=B\r\n\r\n" +
		"--B\r\nContent-Type: text/plain; charset=utf-8\r\n\r\ncaf\xc3\xa9 body\r\n" +
		"--B\r\nContent-Type: application/octet-stream; name=all.bin\r\nContent-Disposition: attachment; filename=all.bin\r\n" +
		"Content-Transfer-Encoding: base64\r\n\r\n" + wrapped.String() + "--B--\r\n"

	// \Seen is left off on purpose: a read that is not a peek would set it.
	client.ok("SELECT INBOX")
	_, uid := client.append("INBOX", `(\Flagged \Answered $Junk) `, message)
	before := loadStoredState(t, db, uid)
	requireSameBytes(t, "APPEND: stored source", []byte(message), before.source)
	if len(before.attachments) != 1 {
		t.Fatalf("stored %d attachments, want 1", len(before.attachments))
	}
	requireSameBytes(t, "APPEND: attachment content", payload, before.attachments[0].content)
	if before.flags != `read=false answered=true flagged=true draft=false deleted=false keywords=["$Junk"]` {
		t.Fatalf("flags after APPEND: %s", before.flags)
	}

	t.Run("IMAP FETCH streams the stored octets", func(t *testing.T) {
		for _, items := range []string{"BODY.PEEK[]", "BODY.PEEK[2]"} {
			got := client.fetchLiteral(uid, "("+items+")")
			if items == "BODY.PEEK[]" {
				requireSameBytes(t, "FETCH BODY.PEEK[]", before.source, got)
			} else {
				decoded, err := base64.StdEncoding.DecodeString(strings.ReplaceAll(string(got), "\r\n", ""))
				if err != nil {
					t.Fatal(err)
				}
				requireSameBytes(t, "FETCH BODY.PEEK[2] attachment", payload, decoded)
			}
			requireSameState(t, "after "+items, before, loadStoredState(t, db, uid))
		}
	})

	t.Run("REST raw read answers the stored octets", func(t *testing.T) {
		response, err := http.Get(fmt.Sprintf("%s/api/v1/messages/%d/raw", apiURL, uid))
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		got, err := io.ReadAll(response.Body)
		if err != nil || response.StatusCode != http.StatusOK {
			t.Fatalf("raw read: HTTP %d, %v", response.StatusCode, err)
		}
		requireSameBytes(t, "raw route body", before.source, got)
		if response.Header.Get("Content-Length") != strconv.Itoa(len(before.source)) {
			t.Fatalf("raw route Content-Length %q, want %d", response.Header.Get("Content-Length"), len(before.source))
		}
		requireSameState(t, "after raw read", before, loadStoredState(t, db, uid))
	})

	t.Run("forward carries the attachment octets and leaves the original", func(t *testing.T) {
		h := testMessageHandler(t, db)
		h.forwardRoot = directory
		h.SetForwardStorage(1<<20, nil)
		var original models.Message
		if err := db.First(&original, uid).Error; err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest(http.MethodPost, "/forward", nil)
		parts, err := h.readForwardParts(r, &original)
		if err != nil || len(parts) != 1 {
			t.Fatalf("forward parts: %d, %v", len(parts), err)
		}
		req := sendMessageRequest{From: account.Address, To: []string{"target@remote.test"}, Subject: "Fwd: ac04", BodyText: "forwarded"}
		sent := &models.Message{MailboxID: account.ID, Folder: "Sent", MsgID: "<ac04-fwd@example.test>", Sender: account.Address,
			Subject: req.Subject, BodyText: req.BodyText, SizeBytes: len(req.Subject) + len(req.BodyText), IsRead: true, ReceivedAt: time.Now()}
		if err := spoolForwardForTest(h, r, req, sent, parts); err != nil {
			t.Fatalf("forward: %v", err)
		}
		parsed, err := rmime.Parse([]byte(composedRaw(t, h, sent.SourceRef)))
		if err != nil || len(parsed.Attachments) != 1 {
			t.Fatalf("forwarded message: %d attachments, %v", len(parsed.Attachments), err)
		}
		forwarded, err := base64.StdEncoding.DecodeString(parsed.Attachments[0].Content)
		if err != nil {
			t.Fatal(err)
		}
		requireSameBytes(t, "forwarded attachment content", payload, forwarded)
		requireSameState(t, "after forward", before, loadStoredState(t, db, uid))
	})

	// Last, the whole sequence is seen again from the client's side.
	requireSameBytes(t, "FETCH BODY.PEEK[] after every path", before.source, client.fetchLiteral(uid, "(BODY.PEEK[])"))
	requireSameState(t, "at the end", before, loadStoredState(t, db, uid))
}
