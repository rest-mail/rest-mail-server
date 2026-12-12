package filters

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/rest-mail/rest-mail-server/internal/pipeline"
)

// newCappedDuplicate builds a duplicate filter aimed at srv. The SSRF guard
// refuses httptest's loopback address, so the test swaps in a plain transport.
func newCappedDuplicate(t *testing.T, url string, limit int64) pipeline.Filter {
	t.Helper()
	f, err := NewDuplicateWithLimit(limit)([]byte(`{"webhook_url":"` + url + `","timeout_ms":2000}`))
	if err != nil {
		t.Fatal(err)
	}
	f.(*duplicateFilter).client.Transport = http.DefaultTransport
	return f
}

func TestDuplicateRequestCap(t *testing.T) {
	email := unitEmail()
	want, err := json.Marshal(email)
	if err != nil {
		t.Fatal(err)
	}
	size := int64(len(want))

	t.Run("at limit is sent unchanged", func(t *testing.T) {
		got := make(chan []byte, 4)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			got <- b
		}))
		defer srv.Close()

		res, err := newCappedDuplicate(t, srv.URL, size).Execute(t.Context(), email)
		if err != nil {
			t.Fatal(err)
		}
		if res.Action != pipeline.ActionContinue || res.Log.Result != "pass" {
			t.Fatalf("result = %s/%s, want continue/pass", res.Action, res.Log.Result)
		}
		select {
		case b := <-got:
			if string(b) != string(want) {
				t.Fatalf("server received %d bytes, want the %d marshalled bytes", len(b), len(want))
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no request reached the server")
		}
	})

	t.Run("one byte over is not sent", func(t *testing.T) {
		got := make(chan []byte, 4)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			got <- b
		}))
		defer srv.Close()

		res, err := newCappedDuplicate(t, srv.URL, size-1).Execute(t.Context(), email)
		if err != nil {
			t.Fatal(err)
		}
		if res.Action != pipeline.ActionContinue || res.Log.Result != "error" {
			t.Fatalf("result = %s/%s, want continue/error", res.Action, res.Log.Result)
		}
		select {
		case b := <-got:
			t.Fatalf("server received %d bytes, want no request", len(b))
		case <-time.After(500 * time.Millisecond):
		}
	})
}

// The filter logs "pass" only for a copy the receiver accepted: a refused copy
// (non-2xx) or an unreachable receiver is "error", never "pass" (#2107 AC02).
func TestDuplicateLogsPassOnlyAfterTheCopyIsDelivered(t *testing.T) {
	email := unitEmail()

	t.Run("receiver refuses the copy", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			http.Error(w, "no", http.StatusInternalServerError)
		}))
		defer srv.Close()

		res, err := newCappedDuplicate(t, srv.URL, 1<<20).Execute(t.Context(), email)
		if err != nil {
			t.Fatal(err)
		}
		if res.Action != pipeline.ActionContinue {
			t.Fatalf("action = %s, want continue", res.Action)
		}
		if res.Log.Result == "pass" {
			t.Fatalf("logged pass for a refused copy: %+v", res.Log)
		}
		if res.Log.Result != "error" {
			t.Fatalf("result = %q, want error", res.Log.Result)
		}
	})

	t.Run("receiver unreachable", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
		url := srv.URL
		srv.Close()

		res, err := newCappedDuplicate(t, url, 1<<20).Execute(t.Context(), email)
		if err != nil {
			t.Fatal(err)
		}
		if res.Log.Result != "error" {
			t.Fatalf("result = %q, want error: %+v", res.Log.Result, res.Log)
		}
	})

	t.Run("pass is not logged before the receiver has answered", func(t *testing.T) {
		got := make(chan struct{})
		release := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			close(got)
			<-release
		}))
		defer srv.Close()
		var once sync.Once
		defer once.Do(func() { close(release) }) // runs before srv.Close, so a failing run cannot hang

		done := make(chan *pipeline.FilterResult, 1)
		go func() {
			res, _ := newCappedDuplicate(t, srv.URL, 1<<20).Execute(t.Context(), email)
			done <- res
		}()
		<-got
		select {
		case res := <-done:
			t.Fatalf("Execute returned %+v before the receiver answered", res.Log)
		default:
		}
		once.Do(func() { close(release) })
		if res := <-done; res.Log.Result != "pass" {
			t.Fatalf("result = %q, want pass once delivered", res.Log.Result)
		}
	})
}
