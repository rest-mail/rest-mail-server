# Windows and Linux desktop verification

Use two amd64 VMs, one Windows 11 and one Ubuntu 26.04 Desktop with GNOME.
Keep a clean snapshot of each with a dedicated local test user. Start each run
from that snapshot and log into the graphical desktop. Run REST Mail and the MCP
client in the VM under that user so the client can reach the loopback endpoint
and the app can access the user's credential store. Keep the same user and
profile for the restart check.

## Prerequisites

- **Both VMs** use Go 1.26.11 from [desktop/go.mod](../go.mod), Node.js 24,
  pnpm 10.30.3 and the Wails 3 CLI v3.1.0, as pinned by the
  [desktop workflow](../../.github/workflows/desktop.yml). Put Go-installed
  executables on PATH.
- **Windows** needs the Microsoft Edge WebView2 Runtime and a working Windows
  Credential Manager for the test user.
- **Linux** needs a C compiler, pkg-config, GTK 4 and WebKitGTK (the workflow uses
  `libwebkitgtk-6.0-dev` for this Wails build). The graphical login must provide
  a user D-Bus session and an unlocked Secret Service collection, for example
  through GNOME Keyring (`gnome-keyring`). Keep that service available across
  app launches.

On Linux, the desktop workflow installs the build dependencies with:

```sh
sudo apt-get update
sudo apt-get install -y build-essential pkg-config libgtk-4-dev libwebkitgtk-6.0-dev
```

From the repository root on either VM, install the pinned tools and dependencies:

```sh
npm install --global pnpm@10.30.3
pnpm --dir webmail install --frozen-lockfile
npm --prefix desktop/frontend ci
go install github.com/wailsapp/wails/v3/cmd/wails3@v3.1.0
```

## Build and launch

For release evidence, unpack the matching `desktop-windows-amd64` or
`desktop-linux-amd64` workflow artifact for the candidate commit and retain its
`release.json`. To reproduce a production build locally in the VM, check out
the candidate commit and run the platform task from `desktop/`:

| VM | Build task | Binary |
| --- | --- | --- |
| Windows | `wails3 task windows:build ARCH=amd64` | `bin/RESTMail.exe` |
| Linux | `wails3 task linux:build ARCH=amd64` | `bin/RESTMail` |

For a local rebuild record the source commit separately if the binary's embedded
metadata uses the Taskfile defaults. Run the binary with `--mcp` from the
graphical login. Use a normal launch with `RESTMAIL_DESKTOP_INSTANCE` unset.
Named test copies use in-memory credentials that disappear on exit.

Connect a Streamable HTTP MCP client using the URL and authorization token from
the new instance's discovery file. On Windows look under
`%AppData%\REST Mail`; on Linux use `os.UserConfigDir()/REST Mail` (normally
`~/.config/REST Mail`). See [MCP discovery and authentication](../README.md#desktop-automation-mcp)
for the per-process filename and authorization header. Read the fresh file and
reconnect after each launch.

## Test server and MCP checks

Use a reachable HTTPS REST Mail test server with a certificate trusted by the
VM. Prepare a disposable account with completed setup and TOTP already enrolled,
an Inbox fixture with a distinctive subject and known body, and a controlled
recipient mailbox for the send check. Pass the server base URL as the `server`
argument to `sign_in`.

Run the following on both VMs:

| Check | MCP call and expected result |
| --- | --- |
| Build identity | `app_info` returns the running version, commit and build time. Compare with `release.json` when using a workflow artifact. |
| TOTP sign-in | `sign_in` with `server`, `email` and `password` returns `needsTOTP: true`. Call `submit_totp` with the current authenticator `code` and expect `ok: true`. Then `session_status` returns `signedIn: true` and the expected server and email. |
| Restart persistence | Quit the app normally without signing out, relaunch the same binary and reconnect. `session_status` shows the same signed-in account without another password or TOTP submission. `list_folders` succeeds against the server, confirming that the restored credential works. On Linux this exercises the user's Secret Service store. |
| Inbox | `list_folders` includes Inbox. Pass its returned `name` as `folder` in `list_messages`; the response includes the fixture's subject and message ID. With Inbox visible, `ui_snapshot` includes the fixture row. |
| Reader | `get_message` with the fixture's `id` as a string returns the expected subject and body. Call `ui_click` with the fixture row's `testId` from `ui_snapshot`; the reader shows the same subject and body. |
| Search | `search` with a `query` matching the fixture's distinctive subject returns that fixture's message ID. |
| Send | `send_message` with `to` as a list of test recipients, a unique `subject` and known `body` returns `ok: true`. Verify the subject and body arrive in the controlled recipient mailbox. |
| Screenshot | `ui_screenshot` returns an MCP image with MIME type `image/png` via the UI bridge. Save the image bytes as a PNG and open it to confirm the rendered Inbox or reader is visible. Capture both views for each platform. |

## Release evidence

Attach the PNGs and a per-platform run record to the verification comment on
[#2211](https://github.com/rest-mail/rest-mail-server/issues/2211). Use one
structured record per OS and architecture with the release version, full commit,
artifact name, OS version, UTC run time, checklist results and artifact links.
Include a short reason for any failed or skipped check. Keep passwords, TOTP
values, discovery files and bearer tokens out of the record and attachments.

Provide the record and its issue-comment URL to the release-notes step for
DESK-PLAT-05. Use the same field names across runs so the release notes can match
evidence by commit and platform and report which platforms were actually run.
