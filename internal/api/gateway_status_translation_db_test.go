package api

import (
	"net/http"
	"strings"
	"testing"

	"github.com/rest-mail/rest-mail-server/internal/db/models"
	rmime "github.com/rest-mail/rest-mail-server/internal/mime"
)

// A real inbound SMTP session in front of the real delivery route and the domain's default inbound
// pipeline on PostgreSQL: each refusal the pipeline or the route makes is the REST status HTTP defines
// (403 rejected, 503 deferred; a routing loop is the gateway's own 554 5.4.6 before the API is called,
// and the API's own hop-limit 403 is TestDeliveryOwnRefusalsAreForbiddenThroughTheGatewayClient) and reaches the sending server as the SMTP reply its queue acts on (550
// 5.7.1 permanent, 450 4.7.1 or 451 4.3.0 to retry), never an SMTP code as an HTTP status, and a
// refused delivery stores nothing (#2100 Native AC04, #1161, #1905).
func TestGatewayStatusTranslationThroughTheRealDeliveryRoute(t *testing.T) {
	s := newEightBitServer(t)
	message := func(id string, hops int) string {
		return strings.Repeat("Received: from relay.test by relay.test; Tue, 3 Nov 2026 10:00:00 +0000\r\n", hops) +
			"From: sender@remote.test\r\nTo: " + s.address + "\r\nSubject: " + id + "\r\nDate: Wed, 04 Nov 2026 12:00:00 +0000\r\nMessage-ID: <" + id + "@remote.test>\r\n\r\nbody\r\n"
	}
	stored := func() (count int64) {
		if err := s.db.Model(&models.Message{}).Where("mailbox_id = ?", s.mailboxID).Count(&count).Error; err != nil {
			t.Fatal(err)
		}
		return count
	}
	for _, step := range []struct {
		name            string
		before          func()
		sender          string
		hops            int
		http            int
		reply, enhanced string // the sending server's reply code, and the enhanced status it carries
	}{
		{name: "greylisted first contact is deferred", sender: "new@remote.test", http: http.StatusServiceUnavailable, reply: "450", enhanced: "4.7.1"},
		{name: "past greylisting it is accepted", before: func() { s.pastGreylist("sender@remote.test") }, sender: "sender@remote.test", http: http.StatusCreated, reply: "250"},
		{name: "a routing loop is refused by the gateway before the API is asked", sender: "sender@remote.test", hops: rmime.CurrentLimits().MaxReceived + 1, http: 0, reply: "554", enhanced: "5.4.6"},
		{name: "a blocked sender is refused for good", before: func() {
			if err := s.db.Create(&models.InstallationSenderRule{Pattern: "@blocked.test", ListType: "block"}).Error; err != nil {
				t.Fatal(err)
			}
			s.pastGreylist("anyone@blocked.test")
		}, sender: "anyone@blocked.test", http: http.StatusForbidden, reply: "550", enhanced: "5.7.1"},
	} {
		t.Run(step.name, func(t *testing.T) {
			s.t = t
			if step.before != nil {
				step.before()
			}
			before := stored()
			reply, statuses, body := s.deliver(step.sender, s.address, message(strings.ReplaceAll(step.name, " ", "-"), step.hops))
			t.Logf("API %v, SMTP %q", statuses, reply)
			if step.http == 0 && len(statuses) != 0 || step.http != 0 && (len(statuses) != 1 || statuses[0] != step.http) {
				t.Fatalf("API answered %v %s, want %d (0 is no call)", statuses, body, step.http)
			}
			// net/smtp quotes the text of an error reply, so the enhanced code follows the quote.
			if !strings.HasPrefix(reply, step.reply) || !strings.Contains(reply, step.enhanced) {
				t.Fatalf("SMTP reply %q, want %s %s (API %v %s)", reply, step.reply, step.enhanced, statuses, body)
			}
			if step.http != http.StatusCreated && stored() != before {
				t.Fatalf("a refused delivery stored %d message(s)", stored()-before)
			}
			if step.http == http.StatusCreated && stored() != before+1 {
				t.Fatalf("an accepted delivery stored %d message(s)", stored()-before)
			}
		})
	}
}
