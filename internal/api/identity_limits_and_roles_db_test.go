package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/rest-mail/rest-mail-server/internal/auth"
	"github.com/rest-mail/rest-mail-server/internal/config"
	"github.com/rest-mail/rest-mail-server/internal/db/models"
	"github.com/rest-mail/rest-mail-server/internal/grants"
)

// #2098 Identity AC01 (no limit bypass) and AC02 (no role carve-outs).
// Single use of a recovery link is already proved by
// TestIdentityProvisioningAndRecoverySafeguards; these tests add what it lacks.

// fromIP sends one JSON POST as a client at the given address.
func fromIP(router http.Handler, ip, path, session string, fields map[string]string) *httptest.ResponseRecorder {
	body, _ := json.Marshal(fields)
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(string(body)))
	req.RemoteAddr = ip + ":40000"
	req.Header.Set("Content-Type", "application/json")
	if session != "" {
		req.Header.Set("Authorization", "Bearer "+session)
	}
	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)
	return rr
}

func TestIdentityRecoveryAndInvitationPathsStayUnderTheLimits(t *testing.T) {
	db := openAccessDB(t)
	useRealGrants(t)
	routers := NewRouters(db, auth.NewJWTService("identity-limits-secret", time.Minute*15, time.Hour), &config.Config{
		Environment: "test", TOTP2FAEnabled: true, MasterKey: accessMasterKey,
		RecoveryEmailBaseURL: "https://mail.example.test",
		// Twenty requests per client address, then almost nothing refills.
		AuthRateLimitEnabled: true, AuthRateLimitRPS: 0.0001, AuthRateLimitBurst: 20,
	}, nil)
	t.Cleanup(routers.Close)
	router := routers.Public

	accounts := seedAdmins(t, db, []fixtureAdmin{{name: "recovering", twoFactor: true}, {name: "inviter", roles: []string{"admin"}, twoFactor: true}})
	recovering, inviter := accounts["recovering"], accounts["inviter"]
	const owner, attacker, bystander = "198.51.100.1", "203.0.113.7", "192.0.2.99"
	auth := func(ip, path, session string, f map[string]string) *httptest.ResponseRecorder {
		return fromIP(router, ip, "/api/v1/auth"+path, session, f)
	}
	login := func(a *seededAdmin) string {
		rr := auth(owner, "/login", "", map[string]string{"email": a.user.Address, "password": accessPassword, "totp_code": identityTOTP(t, a.secret), "client": "native"})
		return identitySession(t, rr, a.user.Address).AccessToken
	}
	session := login(recovering)

	// A verified recovery address with an unspent verify link and a recover link.
	const backup = "limits@external.test"
	identityStatus(t, auth(owner, "/recovery-email", session, map[string]string{"email": backup, "current_password": accessPassword}), http.StatusOK, "")
	verifyLink := queuedIdentityToken(t, db, backup, "verify", 1)
	identityStatus(t, auth(owner, "/recovery-email/verify", "", map[string]string{"token": verifyLink}), http.StatusOK, "")
	// Another account's still-unverified address, for a verify link left unspent.
	adminSession := login(inviter)
	pendingBackup := "second@external.test"
	identityStatus(t, auth(owner, "/recovery-email", adminSession, map[string]string{"email": pendingBackup, "current_password": accessPassword}), http.StatusOK, "")
	pendingLink := queuedIdentityToken(t, db, pendingBackup, "verify", 1)
	identityStatus(t, auth(owner, "/recover/email", "", map[string]string{"email": recovering.user.Address}), http.StatusOK, "")
	recoverLink := queuedIdentityToken(t, db, backup, "recover", 2)

	// A pending invitation for a mailbox without credentials.
	target := models.Mailbox{DomainID: inviter.user.DomainID, LocalPart: "newcomer", Address: "newcomer@access.test", Active: true}
	if err := db.Create(&target).Error; err != nil {
		t.Fatal(err)
	}
	rr := doRequest(router, http.MethodPost, fmt.Sprintf("/api/v1/admin/mailboxes/%d/invitation", target.ID), adminSession, "")
	identityStatus(t, rr, http.StatusCreated, "")
	var issued struct{ Data struct{ Token string } }
	decodeInto(t, rr, &issued)
	invitation := issued.Data.Token

	// One client address spends its allowance guessing links.
	throttled := false
	for i := 0; i < 60 && !throttled; i++ {
		guess := fmt.Sprintf("guess-%d", i)
		throttled = auth(attacker, "/recover/email/redeem", "", map[string]string{"token": guess, "new_password": recoveredPassword}).Code == http.StatusTooManyRequests
	}
	if !throttled {
		t.Fatal("sixty wrong recovery links from one address were never throttled")
	}

	// From that address no recovery or invitation path takes a valid link: each
	// is refused with 429 and the link and account stay as they were.
	identityStatus(t, auth(attacker, "/recover/email/redeem", "", map[string]string{"token": recoverLink, "new_password": recoveredPassword}), http.StatusTooManyRequests, "rate_limited")
	identityStatus(t, auth(attacker, "/recovery-email/verify", "", map[string]string{"token": pendingLink}), http.StatusTooManyRequests, "rate_limited")
	identityStatus(t, auth(attacker, "/invitation", "", map[string]string{"token": invitation, "password": identityPassword, "client": "native"}), http.StatusTooManyRequests, "rate_limited")
	var unspent int64
	if err := db.Model(&models.OneTimeToken{}).Where("used_at IS NULL AND purpose IN ?", []string{models.OneTimeTokenRecoverEmail, models.OneTimeTokenInvitation}).Count(&unspent).Error; err != nil || unspent != 2 {
		t.Fatalf("throttled requests left %d unspent recover/invitation links, err %v, want 2", unspent, err)
	}
	identityPasswordMatches(t, db, recovering.user.ID, accessPassword, true)
	identityPasswordMatches(t, db, target.ID, identityPassword, false)

	// The per-address budget holds across client addresses: requests for links
	// from ever-new addresses run out, and the refused one queues no mail.
	queued := func() int64 {
		var n int64
		if err := db.Model(&models.OutboundQueue{}).Where("recipient = ?", backup).Count(&n).Error; err != nil {
			t.Fatal(err)
		}
		return n
	}
	refused := false
	for i := 0; i < 8 && !refused; i++ {
		before := queued()
		rr := auth(fmt.Sprintf("203.0.113.%d", 100+i), "/recover/email", "", map[string]string{"email": recovering.user.Address})
		if rr.Code == http.StatusTooManyRequests {
			refused = true
			if queued() != before {
				t.Fatal("a request refused for the address budget still queued a recovery email")
			}
		}
	}
	if !refused {
		t.Fatal("eight recovery requests from distinct addresses for one account were never refused")
	}

	// A bystander's address is not affected by the attacker's, and the newest
	// link (each request replaces the last) still works exactly once.
	recoverLink = queuedIdentityToken(t, db, backup, "recover", queued())
	identityStatus(t, auth(bystander, "/recover/email/redeem", "", map[string]string{"token": recoverLink, "new_password": recoveredPassword}), http.StatusOK, "")
	identityStatus(t, auth(bystander, "/recover/email/redeem", "", map[string]string{"token": recoverLink, "new_password": identityPassword}), http.StatusUnauthorized, "invalid_token")
	identityPasswordMatches(t, db, recovering.user.ID, recoveredPassword, true)
	identityStatus(t, auth(bystander, "/invitation", "", map[string]string{"token": invitation, "password": identityPassword, "client": "native"}), http.StatusOK, "")
}

func TestIdentityNoRoleSkipsTheCapabilityCheckOrWidensItself(t *testing.T) {
	db := openAccessDB(t)
	router := identityRouter(t, db)
	accounts := seedAdmins(t, db, []fixtureAdmin{
		{name: "root", roles: []string{"superadmin"}, twoFactor: true},
		{name: "owner"}, {name: "child"}, {name: "ops", roles: []string{"admin"}},
	})
	root, ownerAcct, child := accounts["root"], accounts["owner"].user, accounts["child"].user
	var ownerRole models.Role
	if err := db.Where("name = ?", models.RoleOwner).First(&ownerRole).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&child).Update("owner_id", ownerAcct.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Grant{
		HolderKind: models.GrantHolderAccount, HolderID: ownerAcct.ID, RoleID: ownerRole.ID,
		Scope: grants.Mailbox(child.Address), Mode: models.GrantActive,
		GrantedByKind: models.AuditActorSystem, GrantedAt: time.Now(),
	}).Error; err != nil {
		t.Fatal(err)
	}
	signIn := func(a models.Mailbox, totp string) string {
		return identitySession(t, identityLogin(router, a.Address, accessPassword, totp), a.Address).AccessToken
	}
	ownerSession, childSession := signIn(ownerAcct, ""), signIn(child, "")
	grantCount := func() (n int64) {
		if err := db.Model(&models.Grant{}).Count(&n).Error; err != nil {
			t.Fatal(err)
		}
		return n
	}
	domains := func(session string) *httptest.ResponseRecorder {
		return doRequest(router, http.MethodGet, "/api/v1/admin/domains", session, "")
	}

	// Neither a client nor its mailbox's owner can widen a role, for itself or
	// the other, by asking for one: the capability check refuses it.
	before := grantCount()
	self := func(a models.Mailbox, role string) string {
		return fmt.Sprintf(`{"holder":{"kind":"account","id":%d},"role":%q,"scope":"*"}`, a.ID, role)
	}
	for _, c := range []struct {
		name, session string
		account       models.Mailbox
	}{{"child", childSession, child}, {"owner", ownerSession, ownerAcct}} {
		for _, role := range []string{"admin", "superadmin", models.RoleOwner} {
			rr := doRequest(router, http.MethodPost, "/api/v1/admin/grants", c.session, self(c.account, role))
			if rr.Code != http.StatusForbidden {
				t.Errorf("%s granting itself %s = %d %s, want 403", c.name, role, rr.Code, rr.Body.String())
			}
		}
		if rr := domains(c.session); rr.Code != http.StatusForbidden {
			t.Errorf("%s reached the admin domains list: %d", c.name, rr.Code)
		}
	}
	if after := grantCount(); after != before {
		t.Fatalf("refused grants changed the grant count from %d to %d", before, after)
	}

	// A role is not a carve-out: take a capability from the server ceiling and
	// an administrator holding it at "*" is refused on its route at once.
	rootSession := signIn(root.user, identityTOTP(t, root.secret))
	opsSession := signIn(accounts["ops"].user, "")
	identityStatus(t, domains(rootSession), http.StatusOK, "")
	identityStatus(t, domains(opsSession), http.StatusOK, "")
	names, _, err := grants.ServerCeiling(db, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	var kept []string
	for _, name := range names {
		if name != "domains:read" {
			kept = append(kept, name)
		}
	}
	if len(kept) == len(names) {
		t.Fatalf("ceiling %v does not hold domains:read", names)
	}
	payload, _ := json.Marshal(map[string][]string{"capabilities": kept})
	identityStatus(t, doRequest(router, http.MethodPut, "/api/v1/admin/server-capabilities", rootSession, string(payload)), http.StatusOK, "")
	identityStatus(t, domains(opsSession), http.StatusForbidden, "")
	// The one carve-out is the documented one (grants.withinServer): the global
	// wildcard superadmin is the ceiling's own administrator and is not capped.
	identityStatus(t, domains(rootSession), http.StatusOK, "")
}
