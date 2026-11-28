package main

import (
	"context"
	"testing"
	"time"

	"github.com/rest-mail/rest-mail-server/internal/bootstrap"
	"github.com/rest-mail/rest-mail-server/internal/db/models"
	"github.com/rest-mail/rest-mail-server/internal/db/repositories"
)

func TestInvitationProbePreparesTheDrawnTokenWithoutReusingAnAccount(t *testing.T) {
	database := fixtureDB(t)
	hosted := models.Domain{Name: "restmail.test", ServerType: "traditional", Active: true}
	if err := database.Create(&hosted).Error; err != nil {
		t.Fatal(err)
	}
	var previous uint
	for range 2 {
		if err := prepareInvitationProbe(database, hosted.Name, "x"); err != nil {
			t.Fatal(err)
		}
		account, err := bootstrap.AcceptInvitation(context.Background(), database, "x", "Qv7#mZ2!pL9k$R5x")
		if err != nil {
			t.Fatal(err)
		}
		if account.ID == previous {
			t.Fatal("a consumed invitation's account was reused")
		}
		previous = account.ID
		if _, err := bootstrap.AcceptInvitation(context.Background(), database, "x", "Qv7#mZ2!pL9k$R5x"); err != bootstrap.ErrTokenInvalid {
			t.Fatalf("a second redemption = %v, want invalid token", err)
		}
	}
}

func TestInvitationStateReadsEligibilityWithoutIssuingAToken(t *testing.T) {
	database := fixtureDB(t)
	hosted := models.Domain{Name: "restmail.test", ServerType: "traditional", Active: true}
	if err := database.Create(&hosted).Error; err != nil {
		t.Fatal(err)
	}
	account := models.Mailbox{DomainID: hosted.ID, Address: "new@restmail.test", LocalPart: "new", Active: true}
	if err := database.Create(&account).Error; err != nil {
		t.Fatal(err)
	}
	check := func(id uint, want string) {
		t.Helper()
		state, err := invitationState(database, uint64(id))
		if err != nil || state != want {
			t.Fatalf("invitationState(%d) = %q, %v, want %q", id, state, err, want)
		}
	}
	check(account.ID+1, "missing")
	check(account.ID, "eligible")
	if _, err := repositories.NewCredentialRepository(database).SetPassword(account.ID, "fixture-hash", nil, time.Now()); err != nil {
		t.Fatal(err)
	}
	check(account.ID, "ineligible")
	var tokens int64
	if err := database.Model(&models.OneTimeToken{}).Where("account_id = ?", account.ID).Count(&tokens).Error; err != nil || tokens != 0 {
		t.Fatalf("invitation state read left %d tokens, count error %v", tokens, err)
	}
}

func TestInvitationProbeRefusesOtherTopologiesAndUnusableTokens(t *testing.T) {
	for _, request := range []struct{ domain, token string }{
		{"example.test", "x"}, {"restmail.test", ""}, {"restmail.test", " "},
	} {
		if err := prepareInvitationProbe(nil, request.domain, request.token); err == nil {
			t.Fatalf("accepted %q, %q", request.domain, request.token)
		}
	}
}
