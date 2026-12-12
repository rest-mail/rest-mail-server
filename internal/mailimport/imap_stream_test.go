package mailimport

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	apitypes "github.com/rest-mail/rest-mail-server/pkg/apitypes"
	shared "github.com/rest-mail/rest-mail-server/pkg/mailimport"
)

// countedReader notes how many octets a Source's reader gave out and the largest buffer it
// was asked to fill.
type countedReader struct {
	io.ReadCloser
	read, buffer *int64
}

func (c countedReader) Read(p []byte) (int, error) {
	if int64(len(p)) > *c.buffer {
		*c.buffer = int64(len(p))
	}
	n, err := c.ReadCloser.Read(p)
	*c.read += int64(n)
	return n, err
}

// TestIMAPLiteralStreamsToSpoolAndIsReadOnceAtSend proves #2107 AC01 for the IMAP reader: a
// large literal is spooled to disk as it arrives, the visitor is handed a Source and not the
// octets, the send reads the spool once, in bounded steps, and the bytes sent are the bytes
// the source held. The spool is gone when the visit returns.
func TestIMAPLiteralStreamsToSpoolAndIsReadOnceAtSend(t *testing.T) {
	spoolDir := t.TempDir()
	t.Setenv("TMPDIR", spoolDir)
	head := "From: a@example.com\r\nTo: b@example.com\r\nSubject: big\r\nMessage-ID: <big@example.com>\r\n\r\n"
	line := "0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz\r\n"
	raw := head + strings.Repeat(line, (16<<20)/len(line))
	want := sha256.Sum256([]byte(raw))
	f := &imapSourceFixture{raw: raw, flags: `\Seen`, count: 1, folders: "* LIST () \".\" \"INBOX\"\r\n"}
	options := newIMAPFixture(t, f)

	var spooled []string
	visits := 0
	err := IMAP(context.Background(), options, 1<<30, func(name string, m apitypes.ImportMessageBody, source shared.Source) error {
		visits++
		if len(m.RawMessage) != 0 {
			t.Fatalf("%s: the reader holds %d octets of the message", name, len(m.RawMessage))
		}
		if source.Size != int64(len(raw)) {
			t.Fatalf("%s: source size %d, want %d", name, source.Size, len(raw))
		}
		entries, _ := filepath.Glob(filepath.Join(spoolDir, "restmail-imap-*"))
		spooled = entries
		var read, buffer int64
		opened := 0
		counted := shared.Source{Size: source.Size, Open: func() (io.ReadCloser, error) {
			opened++
			r, err := source.Open()
			return countedReader{r, &read, &buffer}, err
		}}
		if opened != 0 {
			t.Fatalf("%s: opened before it was sent", name)
		}
		body, err := shared.NewBodySource(m, counted)
		if err != nil {
			return err
		}
		sent := sha256.New()
		var encoded bytes.Buffer
		n, err := io.Copy(io.MultiWriter(&encoded, sent), body)
		if err != nil || n != body.Len() {
			t.Fatalf("%s: sent %d of %d: %v", name, n, body.Len(), err)
		}
		if opened != 1 || read != source.Size {
			t.Fatalf("%s: opened %d times and read %d of %d octets; want once, and each once", name, opened, read, source.Size)
		}
		if buffer > 1<<20 {
			t.Fatalf("%s: read into a %d-octet buffer for a %d-octet message", name, buffer, source.Size)
		}
		var fields struct {
			Raw []byte `json:"raw_message"`
		}
		if err := json.Unmarshal(encoded.Bytes(), &fields); err != nil {
			t.Fatal(err)
		}
		if sha256.Sum256(fields.Raw) != want || base64.StdEncoding.EncodedLen(len(fields.Raw)) == 0 {
			t.Fatalf("%s: the bytes sent are not the bytes the source held", name)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if visits != 1 || len(spooled) != 1 {
		t.Fatalf("visits %d, spool files during the visit %v; want one visit with one spool file", visits, spooled)
	}
	if left, _ := os.ReadDir(spoolDir); len(left) != 0 {
		t.Fatalf("spool files left behind: %v", left)
	}
}

// TestIMAPOversizedLiteralLeavesNoSpool keeps the size limit and the error: a literal over the
// limit is refused, never visited, and leaves no file on disk.
func TestIMAPOversizedLiteralLeavesNoSpool(t *testing.T) {
	spoolDir := t.TempDir()
	t.Setenv("TMPDIR", spoolDir)
	raw := "Subject: x\r\n\r\n" + strings.Repeat("y", 4096)
	size := 100
	f := &imapSourceFixture{raw: raw, flags: `\Seen`, count: 1, size: &size, folders: "* LIST () \".\" \"INBOX\"\r\n"}
	options := newIMAPFixture(t, f)
	err := IMAP(context.Background(), options, 1024, func(string, apitypes.ImportMessageBody, shared.Source) error {
		t.Fatal("visited an oversized message")
		return nil
	})
	if err == nil {
		t.Fatal("oversized literal was accepted")
	}
	if left, _ := os.ReadDir(spoolDir); len(left) != 0 {
		t.Fatalf("spool files left behind: %v", left)
	}
}
