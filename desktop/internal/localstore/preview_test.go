package localstore

import (
	"strings"
	"testing"

	apitypes "github.com/rest-mail/rest-mail-server/pkg/apitypes"
)

func TestListCarriesTheStartOfEachCachedBody(t *testing.T) {
	store := testStore(t)
	ctx := t.Context()
	if err := store.PutFolders(ctx, []apitypes.FolderSummary{{Folder: "INBOX"}}); err != nil {
		t.Fatal(err)
	}
	both := fixture(1, "both", "Can you tell me\nby Wednesday?")
	both.BodyHTML = "<p>Can you tell me by Wednesday?</p>"
	onlyHTML := fixture(2, "html", " \r\n")
	onlyHTML.BodyHTML = "<style>p{}</style><p>Hello <b>Sam</b></p>"
	long := fixture(3, "long", strings.Repeat("é", 2*previewLength))
	if err := store.PutBatch(ctx, []apitypes.Message{both, onlyHTML, long}, true, 0); err != nil {
		t.Fatal(err)
	}
	if err := store.PutBatch(ctx, []apitypes.Message{fixture(4, "headers only", "")}, false, 0); err != nil {
		t.Fatal(err)
	}
	page, _, err := store.List(ctx, "INBOX", 0, 50)
	if err != nil || len(page) != 4 {
		t.Fatalf("list: %+v %v", page, err)
	}
	want := []string{"", strings.Repeat("é", previewLength), "Hello Sam", "Can you tell me\nby Wednesday?"}
	for index, message := range page {
		if message.BodyText != want[index] || message.BodyHTML != "" {
			t.Errorf("%s: text %q html %q, want text %q and no html", message.Subject, message.BodyText, message.BodyHTML, want[index])
		}
	}
	full, err := store.Get(ctx, 3, true)
	if err != nil || len([]rune(full.BodyText)) != 2*previewLength {
		t.Fatalf("whole body: %d characters, %v", len([]rune(full.BodyText)), err)
	}
}
