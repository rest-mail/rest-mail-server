package mailimport

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

type sourceResult struct {
	Folder string
	Flags  []string
	Date   string
	Octets []byte
}

func readWithMbox(text, format string, limit int64) ([]sourceResult, error) {
	var out []sourceResult
	err := Mbox(context.Background(), strings.NewReader(text), "", format, limit, func(_ string, m Message) error {
		out = append(out, sourceResult{m.Folder, m.Flags, m.InternalDate.String(), m.RawMessage})
		return nil
	})
	return out, err
}

func readWithSource(t *testing.T, text, format string, limit int64) ([]sourceResult, error) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "box")
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	var out []sourceResult
	err := MboxSource(context.Background(), func() (io.ReadSeekCloser, error) { return os.Open(path) }, "", format, limit,
		func(_ string, m Message, octets Source) error {
			rc, err := octets.Open()
			if err != nil {
				return err
			}
			got, err := io.ReadAll(rc)
			_ = rc.Close()
			if err != nil {
				return err
			}
			if int64(len(got)) != octets.Size {
				t.Errorf("source says %d octets and holds %d", octets.Size, len(got))
			}
			if len(m.RawMessage) != 0 {
				t.Errorf("message held %d octets", len(m.RawMessage))
			}
			out = append(out, sourceResult{m.Folder, m.Flags, m.InternalDate.String(), got})
			return nil
		})
	return out, err
}

// The octets a Source streams are the octets Mbox holds, for every framing, line ending,
// escaping and metadata field an mbox can have, and so are the refusals.
func TestMboxSourceStreamsWhatMboxHolds(t *testing.T) {
	const from = "From a@example.com Sat Dec 12 10:00:00 2026\n"
	cases := map[string]string{
		"plain":               from + "Subject: a\n\nbody\n\n",
		"no framing blank":    from + "Subject: a\n\nbody\n",
		"crlf":                from + "Subject: a\r\n\r\nbody\r\n\r\n",
		"crlf header lf body": from + "Subject: a\n\nbody\r\n\r\n",
		"lf header crlf tail": from + "Subject: a\n\nx\r\n\r\n",
		"crlf2 first":         from + "Subject: a\r\n\r\nbody\n\n",
		"escaped":             from + "Subject: a\n\n>From x\n>>From y\n>From\n> From z\nFrom\n\n",
		"escape in header":    from + ">From: a\nSubject: a\n\nb\n\n",
		"metadata":            from + "Status: RO\nX-Status: AF\nX-Keywords: $a\n  $b\nX-UID: 4\nSubject: a\nStatus: R\n\nStatus: not header\n\n",
		"metadata crlf":       from + "Status: RO\r\nSubject: a\r\n\r\nbody\r\n\r\n",
		"two":                 from + "Subject: one\n\nfirst\n\n" + from + "Subject: two\n\n>From second\n\n",
		"headers only":        from + "Subject: a\n",
		"headers blank":       from + "Subject: a\n\n",
		"headers blank2":      from + "Subject: a\n\n\n",
		"no newline":          from + "Subject: a\n\nbody",
		"empty message":       from + from + "Subject: a\n\nb\n\n",
		"blank lines":         from + "Subject: a\n\n\n\n\nb\n\n\n",
		"keywords":            from + "X-Keywords: \\Bad\n\nb\n\n",
		"bad status":          from + "Status: X\n\nb\n\n",
		"content-length":      from + "Content-Length: 3\n\nb\n\n",
		"x-imap":              from + "X-IMAP: 1\n\nb\n\n",
		"no separator":        "Subject: a\n\nb\n",
		"bad header":          from + "Subject a\n\nb\n",
		"long line":           from + "Subject: a\n\n" + strings.Repeat("x", 70000) + "\n>From " + strings.Repeat("y", 70000) + "\n\n",
	}
	for name, text := range cases {
		for _, format := range []string{"rfc4155", "mboxrd", "mboxo"} {
			for _, limit := range []int64{1 << 20, 30} {
				want, wantErr := readWithMbox(text, format, limit)
				got, gotErr := readWithSource(t, text, format, limit)
				if fmt.Sprint(wantErr) != fmt.Sprint(gotErr) {
					t.Errorf("%s/%s/%d: error %v, Mbox has %v", name, format, limit, gotErr, wantErr)
					continue
				}
				if len(want) != len(got) {
					t.Errorf("%s/%s/%d: %d messages, Mbox has %d", name, format, limit, len(got), len(want))
					continue
				}
				for i := range want {
					if !reflect.DeepEqual(want[i], got[i]) {
						t.Errorf("%s/%s/%d message %d:\n got %q\nwant %q", name, format, limit, i, got[i], want[i])
					}
				}
			}
		}
	}
}

// countingFile counts what the mbox file is read for, and the most it is asked for at once.
type countingFile struct {
	io.ReadSeekCloser
	read    *int64
	largest *int
}

func (f countingFile) Read(p []byte) (int, error) {
	n, err := f.ReadSeekCloser.Read(p)
	*f.read += int64(n)
	*f.largest = max(*f.largest, len(p))
	return n, err
}

// A large mbox is scanned once and each message is read once more to be sent, its octets are
// those the mbox holds, and neither the scan nor the send keeps a message or a buffer that grows
// with one (#2107 AC01).
func TestMboxSourceReadsEachMessageOnceAtScanAndOnceAtSendAndHoldsNone(t *testing.T) {
	const (
		messages = 2
		lines    = 800_000 // about 48 MiB of body per message
		limit    = 128 << 20
	)
	path := filepath.Join(t.TempDir(), "big.mbox")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	var want [messages][sha256.Size]byte
	for m := 0; m < messages; m++ {
		sum := sha256.New()
		both := io.MultiWriter(file, sum) // header and body octets are the same in file and message...
		fmt.Fprintf(file, "From a@example.com Sat Dec 12 10:0%d:00 2026\n", m)
		fmt.Fprintf(both, "Subject: big %d\n", m)
		fmt.Fprint(file, "Status: RO\nX-UID: 7\n") // ...except the metadata, which only the file has
		fmt.Fprint(both, "\n")
		for i := 0; i < lines; i++ {
			if i%1000 == 0 {
				fmt.Fprintf(file, ">From line %d of message %d\n", i, m) // escaped in the file
				fmt.Fprintf(sum, "From line %d of message %d\n", i, m)
				continue
			}
			fmt.Fprintf(both, "line %07d of message %d: padding padding padding padding\n", i, m)
		}
		fmt.Fprint(file, "\n") // the framing blank line, not in the message
		copy(want[m][:], sum.Sum(nil))
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	var scanRead, sendRead int64
	var scanLargest, sendLargest int
	opens := 0
	open := func() (io.ReadSeekCloser, error) {
		f, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		opens++
		if opens == 1 {
			return countingFile{f, &scanRead, &scanLargest}, nil
		}
		return countingFile{f, &sendRead, &sendLargest}, nil
	}

	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	var sizes []int64
	index := 0
	err = MboxSource(context.Background(), open, "", "mboxrd", limit, func(_ string, m Message, octets Source) error {
		if len(m.RawMessage) != 0 {
			t.Errorf("message %d is held: %d octets", index, len(m.RawMessage))
		}
		sum := sha256.New()
		rc, err := octets.Open()
		if err != nil {
			return err
		}
		n, err := io.Copy(sum, rc)
		_ = rc.Close()
		if err != nil {
			return err
		}
		if n != octets.Size {
			t.Errorf("message %d: %d octets sent, %d promised", index, n, octets.Size)
		}
		if !bytes.Equal(sum.Sum(nil), want[index][:]) {
			t.Errorf("message %d: octets sent are not the message's", index)
		}
		sizes = append(sizes, octets.Size)
		index++
		return nil
	})
	runtime.ReadMemStats(&after)
	if err != nil {
		t.Fatal(err)
	}
	if index != messages {
		t.Fatalf("%d messages, want %d", index, messages)
	}
	if scanRead != info.Size() {
		t.Errorf("the scan read %d octets of a %d octet file: not once", scanRead, info.Size())
	}
	var sent int64
	for _, size := range sizes {
		sent += size
	}
	// What is read to send a message is its range in the file: the message, less the framing
	// blank line, plus the metadata fields and the escape marks that come off it.
	if sendRead < sent || sendRead > info.Size() {
		t.Errorf("sending read %d octets for %d octets of messages in a %d octet file: not once", sendRead, sent, info.Size())
	}
	if scanLargest > mboxChunk || sendLargest > mboxChunk {
		t.Errorf("a read asked for %d octets at scan and %d at send; the buffer is %d", scanLargest, sendLargest, mboxChunk)
	}
	// Two messages of about 48 MiB went through: allocating a message's worth would show here.
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 8<<20 {
		t.Errorf("scanning and sending %d octets allocated %d: a message is being held", sent, allocated)
	}
	if sent < 80<<20 {
		t.Errorf("only %d octets in the test messages; it must be larger than the allocation bound", sent)
	}
}
