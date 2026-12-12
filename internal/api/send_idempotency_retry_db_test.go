package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/rest-mail/rest-mail-server/internal/db/models"
	"github.com/rest-mail/rest-mail-server/internal/sendidempotency"
)

// #2105 queue AC01 "Retrying a send cannot duplicate its durable effects"
// (SRC-1644), held through the production router on real PostgreSQL. The three
// approved routes are the three that take an Idempotency-Key: POST
// /api/v1/messages/send, POST /api/v1/messages/draft/{id}/send and POST
// /api/v1/messages/{id}/forward. SMTP submission takes no such key and is not
// one of them.
//
// Policies this test records as they are today, none of them changed here:
//   - The same key with a different body, route or resource is refused with
//     409 idempotency_conflict and sends nothing (stated in the route
//     description, sendIdempotencyDescription).
//   - A key is scoped to the authenticated account.
//   - A receipt lives 24 hours after the send commits. The handler reads the
//     wall clock directly and offers no clock to inject, so the expiry
//     boundary is crossed by moving the stored receipt's expires_at, as
//     TestSendIdempotencyAccountScopeExpiryAndDifferentBody does.
func TestSendIdempotencyRetriesDoNotDuplicateEffects(t *testing.T) {
	if os.Getenv("DB_HOST") == "" {
		t.Skip("set DB_HOST for the PostgreSQL retry test")
	}
	useRealGrants(t)

	const (
		key       = "retry-key"
		recipient = "recipient@remote.test"
	)
	type account struct {
		address, session string
		id               uint
	}
	routes := []struct {
		name string
		// consumed is true when the first send removes its own resource, so
		// an expired key needs a fresh one to send again.
		consumed bool
		request  func(f *credentialFixture, a account, subject string) (path, body string)
	}{
		{"send", false, func(f *credentialFixture, a account, subject string) (string, string) {
			return "/api/v1/messages/send", fmt.Sprintf(`{"from":%q,"to":[%q],"subject":%q,"body_text":"hello"}`, a.address, recipient, subject)
		}},
		{"send-draft", true, func(f *credentialFixture, a account, subject string) (string, string) {
			id := seedRetryMessage(f, a.id, a.address, models.Message{
				Folder: "Drafts", IsDraft: true, Sender: a.address,
				RecipientsTo: models.JSONB(fmt.Sprintf(`[%q]`, recipient)),
			}, subject)
			return fmt.Sprintf("/api/v1/messages/draft/%d/send", id), ""
		}},
		{"forward", false, func(f *credentialFixture, a account, subject string) (string, string) {
			id := seedRetryMessage(f, a.id, a.address, models.Message{
				Folder: "INBOX", Sender: "original@remote.test",
				RecipientsTo: models.JSONB(fmt.Sprintf(`[%q]`, a.address)),
			}, "original")
			return fmt.Sprintf("/api/v1/messages/%d/forward", id), fmt.Sprintf(`{"from":%q,"to":[%q],"body_text":%q}`, a.address, recipient, subject)
		}},
	}

	for _, route := range routes {
		t.Run(route.name, func(t *testing.T) {
			f := newCredentialFixture(t)
			first := account{address: f.address, session: f.session, id: f.mailboxID}
			secondID := f.seedMailbox(f.mustDomainID(), "second")
			second := account{address: "second@example.test", session: f.signIn("second@example.test"), id: secondID}
			for _, a := range []account{first, second} {
				if err := f.db.FirstOrCreate(&models.QuotaUsage{}, models.QuotaUsage{MailboxID: a.id}).Error; err != nil {
					t.Fatal(err)
				}
			}
			call := func(a account, path, body string) *httptest.ResponseRecorder {
				req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
				req.Header.Set("Authorization", a.session)
				req.Header.Set("Idempotency-Key", key)
				if body != "" {
					req.Header.Set("Content-Type", "application/json")
				}
				response := httptest.NewRecorder()
				f.router.ServeHTTP(response, req)
				return response
			}
			sameAs := func(phase string, got, want *httptest.ResponseRecorder) {
				t.Helper()
				if got.Code != want.Code || got.Body.String() != want.Body.String() {
					t.Fatalf("%s = %d %s, want the first result %d %s", phase, got.Code, got.Body, want.Code, want.Body)
				}
			}
			receipts := func() int64 {
				var n int64
				if err := f.db.Model(&models.SendIdempotency{}).Count(&n).Error; err != nil {
					t.Fatal(err)
				}
				return n
			}

			// Concurrent identical requests: one result for all, one effect.
			path, body := route.request(f, first, "retry subject")
			const attempts = 8
			start := make(chan struct{})
			results := make([]*httptest.ResponseRecorder, attempts)
			var workers sync.WaitGroup
			for i := range results {
				workers.Go(func() { <-start; results[i] = call(first, path, body) })
			}
			close(start)
			workers.Wait()
			wantSent(t, route.name+" concurrent", results[0])
			for i, response := range results {
				sameAs(fmt.Sprintf("concurrent attempt %d", i), response, results[0])
			}
			assertIdempotencyRestartCounts(f, "concurrent retries", 1)
			if n := receipts(); n != 1 {
				t.Fatalf("receipts after concurrent retries = %d, want 1", n)
			}

			// Sequential identical retries, including after the draft or source
			// no longer exists, replay the first result and add nothing.
			for i := range 3 {
				sameAs(fmt.Sprintf("sequential retry %d", i), call(first, path, body), results[0])
			}
			assertIdempotencyRestartCounts(f, "sequential retries", 1)

			// Conflicting payload: the current policy is a 409 idempotency_conflict
			// that sends nothing and keeps the first receipt intact.
			otherPath, otherBody := path, ""
			if route.name == "send-draft" {
				otherPath, _ = route.request(f, first, "a different draft")
			} else {
				_, otherBody = route.request(f, first, "a different body")
			}
			conflict := call(first, otherPath, otherBody)
			if conflict.Code != http.StatusConflict || !strings.Contains(conflict.Body.String(), "idempotency_conflict") {
				t.Fatalf("same key, different payload = %d %s, want 409 idempotency_conflict", conflict.Code, conflict.Body)
			}
			assertIdempotencyRestartCounts(f, "conflicting payload", 1)
			sameAs("first request after the conflict", call(first, path, body), results[0])
			assertIdempotencyRestartCounts(f, "replay after the conflict", 1)

			// Another account may use the same key for its own send: a separate
			// result and its own effects, replayed on its own retry only.
			secondPath, secondBody := route.request(f, second, "retry subject")
			other := call(second, secondPath, secondBody)
			wantSent(t, route.name+" second account", other)
			if other.Body.String() == results[0].Body.String() {
				t.Fatalf("second account got the first account's result: %s", other.Body)
			}
			sameAs("second account retry", call(second, secondPath, secondBody), other)
			assertIdempotencyRestartCounts(f, "second account", 2)
			if n := receipts(); n != 2 {
				t.Fatalf("receipts with two accounts = %d, want 2", n)
			}

			// Retention: 24 hours from the commit, kept until the second it ends.
			var receipt models.SendIdempotency
			if err := f.db.Where("account_id = ?", f.accountID).First(&receipt).Error; err != nil {
				t.Fatal(err)
			}
			if remaining := time.Until(receipt.ExpiresAt); remaining < sendidempotency.Retention-time.Minute || remaining > sendidempotency.Retention {
				t.Fatalf("retention left = %v, want just under %v", remaining, sendidempotency.Retention)
			}
			setExpiry := func(at time.Time) {
				t.Helper()
				if err := f.db.Model(&models.SendIdempotency{}).Where("account_id = ?", f.accountID).Update("expires_at", at).Error; err != nil {
					t.Fatal(err)
				}
			}
			setExpiry(time.Now().Add(time.Minute))
			sameAs("retry just before expiry", call(first, path, body), results[0])
			assertIdempotencyRestartCounts(f, "just before expiry", 2)

			setExpiry(time.Now().Add(-time.Second))
			if route.consumed {
				path, body = route.request(f, first, "after expiry")
			}
			after := call(first, path, body)
			wantSent(t, route.name+" after expiry", after)
			if after.Body.String() == results[0].Body.String() {
				t.Fatalf("a send after expiry replayed the old result: %s", after.Body)
			}
			assertIdempotencyRestartCounts(f, "after expiry", 3)
			var renewed models.SendIdempotency
			if err := f.db.Where("account_id = ?", f.accountID).First(&renewed).Error; err != nil {
				t.Fatal(err)
			}
			if !renewed.ExpiresAt.After(time.Now().Add(sendidempotency.Retention - time.Minute)) {
				t.Fatalf("receipt after expiry not renewed: expires %v", renewed.ExpiresAt)
			}
			sameAs("retry after the renewed send", call(first, path, body), after)
			assertIdempotencyRestartCounts(f, "retry after the renewed send", 3)
		})
	}
}

func seedRetryMessage(f *credentialFixture, mailboxID uint, address string, message models.Message, subject string) uint {
	f.t.Helper()
	message.MailboxID = mailboxID
	message.Subject, message.BodyText = subject, "hello"
	message.RecipientsCc = models.JSONB(`[]`)
	if err := f.db.Create(&message).Error; err != nil {
		f.t.Fatal(err)
	}
	return message.ID
}
