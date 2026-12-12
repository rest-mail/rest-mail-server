package mailimport

import (
	"bytes"
	"encoding/json"
	"io"
	"runtime"
	"testing"
	"time"

	apitypes "github.com/rest-mail/rest-mail-server/pkg/apitypes"
)

func TestBodyIsTheJSONOfTheMessageWithItsLength(t *testing.T) {
	for _, size := range []int{0, 1, 2, 3, 4, 12287, 12288, 12289, 50000} {
		raw := bytes.Repeat([]byte("ab\r\n"), size/4+1)[:size]
		message := apitypes.ImportMessageBody{RawMessage: raw, Folder: "INBOX", Flags: []string{`\Seen`}, InternalDate: time.Unix(1700000000, 0).UTC()}
		body, err := NewBody(message)
		if err != nil {
			t.Fatal(err)
		}
		got, err := io.ReadAll(body.Clone())
		if err != nil || int64(len(got)) != body.Len() {
			t.Fatalf("size %d: read %d octets, Len %d, err %v", size, len(got), body.Len(), err)
		}
		var decoded apitypes.ImportMessageBody
		if err := json.Unmarshal(got, &decoded); err != nil || !bytes.Equal(decoded.RawMessage, raw) || decoded.Folder != "INBOX" || !decoded.InternalDate.Equal(message.InternalDate) {
			t.Fatalf("size %d: body does not decode to the message: %v", size, err)
		}
		again, _ := io.ReadAll(body)
		if !bytes.Equal(again, got) {
			t.Fatalf("size %d: a clone and the original differ", size)
		}
	}
}

// Reading the body adds no copy of the message: the memory allocated while the whole
// body is read stays far under the base64 size of the message.
func TestBodyAllocatesNoEncodedCopyOfTheMessage(t *testing.T) {
	raw := bytes.Repeat([]byte("0123456789abcdef\n"), 8<<20/17) // ~8 MiB
	body, err := NewBody(apitypes.ImportMessageBody{RawMessage: raw, Folder: "INBOX", InternalDate: time.Unix(1, 0)})
	if err != nil {
		t.Fatal(err)
	}
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	n, err := io.Copy(io.Discard, body)
	runtime.ReadMemStats(&after)
	if err != nil || n != body.Len() {
		t.Fatalf("copied %d of %d: %v", n, body.Len(), err)
	}
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 1<<20 {
		t.Fatalf("reading the body allocated %d bytes for a %d byte message", allocated, len(raw))
	}
}
