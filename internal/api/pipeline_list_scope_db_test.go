package api

import (
	"net/http"
	"slices"
	"strconv"
	"testing"

	"github.com/rest-mail/rest-mail-server/internal/db/models"
	"github.com/rest-mail/rest-mail-server/internal/grants"
)

// MERGED-2206-01 (#2098): a caller holding a domain grant sees only that
// domain's rows on every pipeline list route, through the production router.
// Unfiltered requests (no domain_id) are the ones a missing scope would leak.
func TestGrants_DomainAdminPipelineListsNeverShowAForeignDomain(t *testing.T) {
	fixture := newGrantsFixture(t,
		fixtureAdmin{name: "left-admin", twoFactor: true},
		fixtureAdmin{name: "right-admin", twoFactor: true},
	)
	ownerToken := fixture.token(t, "owner")

	pipelines := map[uint]models.Pipeline{}
	filters := map[uint]models.CustomFilter{}
	for _, domain := range []models.Domain{fixture.a, fixture.b} {
		pipeline := models.Pipeline{DomainID: domain.ID, Direction: "inbound", Filters: []byte(`[]`), Active: true}
		filter := models.CustomFilter{DomainID: domain.ID, Name: "f-" + domain.Name, FilterType: "action", Direction: "both", Config: []byte(`{}`), Enabled: true}
		if err := fixture.db.Create(&pipeline).Error; err != nil {
			t.Fatal(err)
		}
		if err := fixture.db.Create(&filter).Error; err != nil {
			t.Fatal(err)
		}
		pipelines[domain.ID], filters[domain.ID] = pipeline, filter
	}

	type row struct {
		ID       uint `json:"id"`
		DomainID uint `json:"domain_id"`
	}
	listed := func(t *testing.T, token, path string) []row {
		t.Helper()
		response := doRequest(fixture.router, http.MethodGet, path, token, "")
		identityStatus(t, response, http.StatusOK, "")
		var result struct {
			Data []row `json:"data"`
		}
		decodeInto(t, response, &result)
		return result.Data
	}
	onlyDomain := func(t *testing.T, rows []row, domainID, wantID uint) {
		t.Helper()
		if len(rows) != 1 || rows[0].ID != wantID || rows[0].DomainID != domainID {
			t.Fatalf("rows %+v, want exactly id %d of domain %d", rows, wantID, domainID)
		}
	}

	for _, admin := range []struct {
		name            string
		own, foreign    models.Domain
		grantedToDomain string
	}{
		{"left-admin", fixture.a, fixture.b, fixture.a.Name},
		{"right-admin", fixture.b, fixture.a, fixture.b.Name},
	} {
		t.Run(admin.name, func(t *testing.T) {
			identityStatus(t, fixture.grant(t, ownerToken, fixture.admins[admin.name].user.ID, "admin", grants.Domain(admin.grantedToDomain)), http.StatusCreated, "")
			token := fixture.token(t, admin.name)

			onlyDomain(t, listed(t, token, "/api/v1/admin/pipelines"), admin.own.ID, pipelines[admin.own.ID].ID)
			onlyDomain(t, listed(t, token, "/api/v1/admin/custom-filters"), admin.own.ID, filters[admin.own.ID].ID)

			// Naming the foreign domain must not widen the scope.
			foreignQuery := "?domain_id=" + strconv.FormatUint(uint64(admin.foreign.ID), 10)
			for _, path := range []string{"/api/v1/admin/pipelines", "/api/v1/admin/custom-filters"} {
				if rows := listed(t, token, path+foreignQuery); len(rows) != 0 {
					t.Fatalf("%s%s leaked %+v", path, foreignQuery, rows)
				}
			}

			// A per-ID read of a foreign custom filter is refused, an own one is served.
			identityStatus(t, doRequest(fixture.router, http.MethodGet, "/api/v1/admin/custom-filters/"+strconv.FormatUint(uint64(filters[admin.foreign.ID].ID), 10), token, ""), http.StatusForbidden, "forbidden")
			identityStatus(t, doRequest(fixture.router, http.MethodGet, "/api/v1/admin/custom-filters/"+strconv.FormatUint(uint64(filters[admin.own.ID].ID), 10), token, ""), http.StatusOK, "")
		})
	}

	// Control: the unscoped owner sees both domains, so the filtering above is
	// the scope at work and not an empty or one-sided table.
	for path, want := range map[string][]uint{
		"/api/v1/admin/pipelines":      {pipelines[fixture.a.ID].ID, pipelines[fixture.b.ID].ID},
		"/api/v1/admin/custom-filters": {filters[fixture.a.ID].ID, filters[fixture.b.ID].ID},
	} {
		var got []uint
		for _, r := range listed(t, ownerToken, path) {
			got = append(got, r.ID)
		}
		slices.Sort(got)
		if !slices.Equal(got, want) {
			t.Fatalf("owner %s = %v, want %v", path, got, want)
		}
	}
}
