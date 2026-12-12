package mailimport

import (
	"context"
	"io"

	apitypes "github.com/rest-mail/rest-mail-server/pkg/apitypes"
	shared "github.com/rest-mail/rest-mail-server/pkg/mailimport"
)

// readMaildir is Maildir with each message's octets read into RawMessage, for tests that compare
// what the source holds.
func readMaildir(ctx context.Context, root string, limit int64, visit Visit, renamed func(FolderRename)) error {
	return Maildir(ctx, root, limit, func(name string, m apitypes.ImportMessageBody, source shared.Source) error {
		r, err := source.Open()
		if err != nil {
			return err
		}
		defer r.Close()
		if m.RawMessage, err = io.ReadAll(r); err != nil {
			return err
		}
		return visit(name, m)
	}, renamed)
}
