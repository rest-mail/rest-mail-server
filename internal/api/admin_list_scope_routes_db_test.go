package api

import (
	"fmt"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/rest-mail/rest-mail-server/internal/api/respond"
	"github.com/rest-mail/rest-mail-server/internal/db/models"
	"github.com/rest-mail/rest-mail-server/internal/grants"
)

// #2098: every remaining filterAdminList route (mailboxes, domains, API keys,
// TLS reports, DMARC reports) shows a domain-scoped caller only its own
// domain's rows and pagination total, through the production router. Aliases,
// custom filters and pipelines are proven in their own tests.
func TestGrants_DomainAdminAdminListsNeverShowAForeignDomain(t *testing.T) {
	f := newGrantsFixture(t,
		fixtureAdmin{name: "left-admin", twoFactor: true},
		fixtureAdmin{name: "right-admin", twoFactor: true},
	)
	owner := f.token(t, "owner")

	now := time.Now().UTC().Truncate(time.Second)
	keys := map[uint]models.Credential{}
	tls := map[uint]models.TLSReport{}
	dmarc := map[uint]models.DMARCReportReceived{}
	for _, side := range []struct {
		domain  models.Domain
		mailbox models.Mailbox
	}{{f.a, f.ma}, {f.b, f.mb}} {
		key := models.Credential{AccountID: side.mailbox.ID, Kind: models.CredentialKindAPIKey, Name: "key-" + side.domain.Name, PublicID: "pub-" + side.domain.Name}
		report := models.TLSReport{DomainID: side.domain.ID, ReportingOrg: "org", StartDate: now, EndDate: now, PolicyType: "sts", PolicyDomain: side.domain.Name, ReceivedAt: now}
		received := models.DMARCReportReceived{DomainID: side.domain.ID, Reporter: "reporter.test", ReportingOrg: "org", ReportID: "r-" + side.domain.Name, StartDate: now, EndDate: now, ReceivedAt: now, Records: []models.DMARCReceivedRecord{{}}}
		for _, row := range []any{&key, &report, &received} {
			if err := f.db.Create(row).Error; err != nil {
				t.Fatal(err)
			}
		}
		keys[side.domain.ID], tls[side.domain.ID], dmarc[side.domain.ID] = key, report, received
	}

	ids := func(t *testing.T, token, path string) ([]uint, *respond.Pagination) {
		t.Helper()
		rr := doRequest(f.router, http.MethodGet, path, token, "")
		identityStatus(t, rr, http.StatusOK, "")
		var result struct {
			Data []struct {
				ID uint `json:"id"`
			} `json:"data"`
			Pagination *respond.Pagination `json:"pagination"`
		}
		decodeInto(t, rr, &result)
		got := make([]uint, 0, len(result.Data))
		for _, row := range result.Data {
			got = append(got, row.ID)
		}
		slices.Sort(got)
		return got, result.Pagination
	}

	type route struct {
		name, path  string
		left, right uint // row of the left (a.test) and right (b.test) domain
		filterByID  bool // the route takes ?domain_id=
		// foreignQuery is a request that names the other domain explicitly.
		foreignQuery func(foreign models.Domain) string
	}
	routes := []route{
		{"mailboxes", "/api/v1/admin/mailboxes", f.ma.ID, f.mb.ID, true, func(d models.Domain) string { return fmt.Sprintf("?domain_id=%d", d.ID) }},
		{"domains", "/api/v1/admin/domains", f.a.ID, f.b.ID, false, nil},
		{"api_keys", "/api/v1/admin/api-keys", keys[f.a.ID].ID, keys[f.b.ID].ID, false, func(d models.Domain) string { return "?owner=x@" + d.Name }},
		{"tls_reports", "/api/v1/admin/tls-reports", tls[f.a.ID].ID, tls[f.b.ID].ID, true, func(d models.Domain) string { return fmt.Sprintf("?domain_id=%d", d.ID) }},
		{"dmarc_reports", "/api/v1/admin/dmarc-reports", dmarc[f.a.ID].ID, dmarc[f.b.ID].ID, true, func(d models.Domain) string { return fmt.Sprintf("?domain_id=%d", d.ID) }},
	}

	for _, admin := range []struct {
		name         string
		own, foreign models.Domain
		pick         func(route) (own, foreign uint)
	}{
		{"left-admin", f.a, f.b, func(r route) (uint, uint) { return r.left, r.right }},
		{"right-admin", f.b, f.a, func(r route) (uint, uint) { return r.right, r.left }},
	} {
		t.Run(admin.name, func(t *testing.T) {
			identityStatus(t, f.grant(t, owner, f.admins[admin.name].user.ID, "admin", grants.Domain(admin.own.Name)), http.StatusCreated, "")
			token := f.token(t, admin.name)
			for _, r := range routes {
				t.Run(r.name, func(t *testing.T) {
					own, foreign := admin.pick(r)
					got, page := ids(t, token, r.path)
					if !slices.Equal(got, []uint{own}) {
						t.Fatalf("%s listed %v, want only %d (foreign row %d)", r.path, got, own, foreign)
					}
					if page == nil || page.Total != 1 {
						t.Fatalf("%s pagination %+v, want total 1: the count must be scoped too", r.path, page)
					}
					// Pipeline logs have no per-domain filter: the route is global-only,
					// so a domain-scoped caller is refused instead of shown a slice.
					identityStatus(t, doRequest(f.router, http.MethodGet, "/api/v1/admin/pipelines/logs", token, ""), http.StatusForbidden, "forbidden")
					// Naming the foreign domain must not widen the scope.
					if r.foreignQuery != nil {
						if rows, _ := ids(t, token, r.path+r.foreignQuery(admin.foreign)); len(rows) != 0 {
							t.Fatalf("%s%s leaked %v", r.path, r.foreignQuery(admin.foreign), rows)
						}
					}
				})
			}
		})
	}

	// Control: the unscoped owner sees both domains' rows, so the filtering
	// above is the scope at work and not an empty or one-sided table.
	identityStatus(t, doRequest(f.router, http.MethodGet, "/api/v1/admin/pipelines/logs", owner, ""), http.StatusOK, "")
	for _, r := range routes {
		got, _ := ids(t, owner, r.path)
		if !slices.Contains(got, r.left) || !slices.Contains(got, r.right) {
			t.Fatalf("owner %s = %v, want both %d and %d", r.path, got, r.left, r.right)
		}
	}
}
