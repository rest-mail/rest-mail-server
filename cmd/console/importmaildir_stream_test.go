package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/rest-mail/rest-mail-server/internal/mailimport"
	apitypes "github.com/rest-mail/rest-mail-server/pkg/apitypes"
	shared "github.com/rest-mail/rest-mail-server/pkg/mailimport"
)

// readMaildir is mailimport.Maildir with each message's octets read into RawMessage, for a test
// that compares what the source holds.
func readMaildir(ctx context.Context, root string, limit int64, visit mailimport.Visit, renamed func(mailimport.FolderRename)) error {
	return mailimport.Maildir(ctx, root, limit, func(name string, m apitypes.ImportMessageBody, source shared.Source) error {
		r, err := source.Open()
		if err != nil {
			return err
		}
		defer r.Close()
		if m.RawMessage, err = io.ReadAll(r); err != nil {
			return err
		}
		return visit(name, m)
	}, renamed)
}

// countingFile counts the octets read through it and the buffer sizes it was asked to fill, which
// is what a reader holds at a time.
type countingFile struct {
	io.ReadCloser
	read    *int64
	largest *int
}

func (c countingFile) Read(p []byte) (int, error) {
	if len(p) > *c.largest {
		*c.largest = len(p)
	}
	n, err := c.ReadCloser.Read(p)
	*c.read += int64(n)
	return n, err
}

// A Maildir of messages of growing size is sent without the reader holding any of them: each file
// is opened only when its body is sent, is read once for that, arrives as it is on disk, and the
// largest read buffer the body asks the file for does not grow with the message.
func TestMaildirMessagesStreamFromTheirFilesWithBoundedBuffers(t *testing.T) {
	root := filepath.Join(t.TempDir(), "Maildir")
	for _, dir := range []string{"cur", "new", "tmp"} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	sizes := []int{1 << 10, 1 << 20, 16 << 20, 64 << 20}
	sums := map[string][32]byte{}
	for i, size := range sizes {
		head := fmt.Sprintf("From: a@example.com\r\nTo: b@example.com\r\nSubject: m%d\r\nMessage-ID: <m%d@example.com>\r\n\r\n", i, i)
		line := []byte("0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz\r\n")
		raw := append([]byte(head), bytes.Repeat(line, size/len(line))...)
		name := fmt.Sprintf("cur/%d.host:2,S", i)
		if err := os.WriteFile(filepath.Join(root, name), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		sums[name] = sha256.Sum256(raw)
	}

	largest := map[string]int{}
	seen := 0
	err := mailimport.Maildir(context.Background(), root, 1<<30, func(name string, m apitypes.ImportMessageBody, source shared.Source) error {
		seen++
		if len(m.RawMessage) != 0 {
			t.Fatalf("%s: the reader holds %d octets of the message", name, len(m.RawMessage))
		}
		var read int64
		var buffer int
		opened := 0
		counted := shared.Source{Size: source.Size, Open: func() (io.ReadCloser, error) {
			opened++
			f, err := source.Open()
			return countingFile{f, &read, &buffer}, err
		}}
		if opened != 0 {
			t.Fatalf("%s: opened before it was sent", name)
		}
		body, err := shared.NewBodySource(m, counted)
		if err != nil {
			return err
		}
		sent := sha256.New()
		var fields struct {
			Raw []byte `json:"raw_message"`
		}
		var encoded bytes.Buffer
		n, err := io.Copy(io.MultiWriter(&encoded, sent), body)
		if err != nil || n != body.Len() {
			t.Fatalf("%s: sent %d of %d: %v", name, n, body.Len(), err)
		}
		if opened != 1 || read != source.Size {
			t.Fatalf("%s: opened %d times and read %d of %d octets; want once, and each once", name, opened, read, source.Size)
		}
		if err := json.Unmarshal(encoded.Bytes(), &fields); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if sha256.Sum256(fields.Raw) != sums[name] || base64.StdEncoding.EncodedLen(len(fields.Raw)) == 0 {
			t.Fatalf("%s: the bytes sent are not the bytes on disk", name)
		}
		largest[name] = buffer
		return nil
	}, nil)
	if err != nil || seen != len(sizes) {
		t.Fatalf("read %d of %d messages: %v", seen, len(sizes), err)
	}
	first := largest["cur/0.host:2,S"]
	for name, got := range largest {
		if got != first || got > 64<<10 {
			t.Fatalf("%s: the body asked the file for a %d byte buffer; the smallest message's was %d, and it must not grow with the message", name, got, first)
		}
	}
}
