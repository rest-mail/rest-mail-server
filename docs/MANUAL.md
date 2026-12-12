# RESTMAIL Manual

This document consolidates every plan, stage document, and reference guide that previously lived across `docs/`, `docs/plans/`, and `docs/stages/`. It is the single source of truth for what the project is, what works today, how it was built, and what remains.

The original plan and stage documents have since been retired — completed work is tracked as GitHub issues and their history remains in git — so their content is consolidated here rather than kept as separate files.

---

## 1. Overview

RESTMAIL is a Go-based mail server platform that exposes full email functionality through a REST API while remaining protocol-indistinguishable from Postfix/Dovecot at the network layer. It ships with a React webmail, a separate React admin UI, SMTP/IMAP/POP3 gateways, and a pluggable pipeline engine (21 built-in filters, including JavaScript and Sieve custom-script filters). Email authentication and policy — DKIM, ARC, DMARC, MTA-STS, and Sieve — are provided by the extracted libraries `rest-mail/{dkim,arc,dmarc,mtasts,sieve}`. The standalone mail-server auditing CLI (Instant Mail Check) now lives in its own repository (see §4.5).

The development testbed simulates parallel mail domains: reference `mail1.test` and `mail2.test` run traditional Postfix + Dovecot (from the separate `rest-mail/reference-mailserver` project), while `restmail.test` routes through the RESTMAIL gateways. They exist to verify cross-domain delivery, anti-spoofing, and protocol compatibility in a realistic environment.

### Key design pillars

- **Protocol gateway model** — SMTP/IMAP/POP3 gateways translate wire protocol into REST calls backed by PostgreSQL. Clients see a conventional mail server; internally it is all HTTP. The SMTP gateway is a thin layer over the `rest-mail/go-smtp` fork; the IMAP and POP3 gateways are thin backend adapters over the `rest-mail/imap` and `rest-mail/pop3` server libraries; MIME parsing uses `emersion/go-message`.
- **REST-native inter-server delivery** — When two RESTMAIL servers discover each other via the `RESTMAIL` SMTP extension, they drop SMTP and upgrade to HTTPS POST, bypassing DATA phase entirely. Non-RESTMAIL peers get SMTP; a peer identified as RESTMAIL never does, even when its RESTMAIL delivery fails (#291).
- **Pluggable everywhere** — DNS providers (dnsmasq / manual / externaldns), pipeline filters, certificate management, and authentication backends are all swappable.
- **Dovecot compatibility** — Passwords stored in Dovecot-compatible `{BLF-CRYPT}` format, so RESTMAIL mailboxes interoperate with the traditional Postfix/Dovecot reference servers.

### Top-level directory layout

```
cmd/                  Go binaries (api, smtp-gateway, imap-gateway, pop3-gateway,
                      console, instance, migrate, seed, website)
internal/             Shared packages (api, auth, config, crypto, db, dns, gateway,
                      mail, metrics, mime, pipeline, console)
webmail/              React end-user webmail (Vite + TS + Tailwind)
admin/                React admin UI (TanStack Router + Zustand + Tailwind v4)
website/              Static project landing page
projects/             Dockerfiles and config templates (dnsmasq, smtp/imap/pop3
                      gateways, js-filter-sidecar, api-entrypoint)
chores.yml           Task runner for dev/build/test workflows (per-service
tasks/                image + container tasks; run `chore --list`)
tests/e2e/            End-to-end integration test suite
docs/                 This manual + reference docs (adapter-filters,
                      dns-providers, fail2ban-setup, proxy-protocol)
```

### Development environment notes

- The shared docker network `mailnet` uses subnet **`10.99.0.0/16`** (moved from `172.20.0.0/16` on 2026-04-22 to avoid host-level collisions with docker's default auto-allocation pool). It is created by `chore testbed:init` (first-run clone + config seed) / `chore testbed:up`.
- Static IPs are load-bearing, not defensive: `dnsmasq` publishes A records at specific IPs, SPF records embed literal IPs (`v=spf1 ip4:10.99.0.13 -all`), and the reference Postfix `mynetworks` uses the CIDR. Do not switch to docker service-name DNS without reworking the mail-internet simulation.
- The stack is no longer a single `docker-compose.yml`: each service is its own container image managed by discrete tasks in `chores.yml` (`chore <service>:up` / `:down`), started against the shared testbed. Run `chore --list` for the full catalog and `chore status` for current state.

---

## 2. Changelog

Dates below reflect when the corresponding feature/plan was merged, implemented, or last verified.

### 2026-11-03 — One ID follows a message through the logs
Each SMTP connection, and each IMAP or POP3 session, has one ID, logged as `request_id` by its gateway and sent to the API as `X-Request-Id`. The API adopts it only from a gateway on the internal listener whose certificate it verified (at most 64 characters of `[A-Za-z0-9._/-]`), and logs it on the request line and on every line logged while that request runs, the event stream's included; a public client's header is ignored. [§7.11](#711-following-one-message-through-the-logs).

### 2026-11-03 — App passwords from the CLI
`restmail app-password list|create|revoke --server URL` manages an account's app passwords through the public API (`GET`/`POST /api/v1/accounts/{id}/credentials`, `DELETE …/{credential_id}`), with a person's session token in `RESTMAIL_API_KEY` (sign in with `"client": "native"` and your authenticator code); `--account ID` names an account the session holds `mailbox:manage` on, and by default it is the token's own `account_id`. It keeps the API's rules: `create --name NAME [--expires-at TIME]` needs a sign-in with two-factor authentication at most 15 minutes old and asks for the current password again on the terminal without echo (`--password-stdin` for scripts; never a flag), then prints the new app password once; `revoke ID` asks first (`--yes` skips it) and needs a two-factor session. A `two_factor_required` or `recent_two_factor_required` refusal says how to get a session that passes: sign in again with the code and set the new token; the CLI cannot sign in with a second factor itself and has no way around the rule. `list --json`, and `--json` everywhere, for programs. [§3.3](#33-auth).

### 2026-10-20 — Self-service password reset
An account that set up two-factor authentication can reset a forgotten password itself: `POST /api/v1/auth/recover` with its address, a current code from its authenticator, one of its recovery codes (spent) and the new password (12+ characters). Both factors are required, because mail cannot carry a reset link to someone locked out of the mailbox it would go to; the authenticator is checked first, so a wrong code never spends a recovery code. The account keeps its authenticator, its app passwords are revoked and every session ends, as for a password change, and the answer is a fresh session. Every refusal is the same 401 `recovery_failed`, and each address, known or not, may be refused 5 times, then once per 15 minutes, from any IP; past that it is answered 429 without a check. An account without two-factor authentication has no self-service path: an admin resets it. [§3.3](#33-auth).

### 2026-10-17 — Mailboxes are the accounts
There is one kind of account: a mailbox, signing in by its address (`POST /api/v1/auth/login` takes `email`; there are no usernames). Admin users, webmail accounts, linked accounts and the two-factor tables are gone. An account's passwords, authenticator, recovery codes and app passwords are all credentials (0..n of each; an account may have no password), and what it may do comes from grants on it: admins hold roles at `*`, and `GET /api/v1/accounts` lists the session's own account first, then each account it holds a mail grant on, by mailbox id. `POST /api/v1/accounts` creates an account (`accounts:write` on its domain) and makes the creator its `owner`; `POST /api/v1/accounts/link` gives `owner` on an existing one by proving its password; unlinking removes the grant. Every gateway signs a mail client in by opening a connection session (`POST /api/v1/gateway-sessions`, #1586). The first account of a fresh install is `admin@<mailserver.domain>` (`RESTMAIL_BOOTSTRAP_ADMIN_ADDRESS`); the sign-in link, `restmail reset-admin`, `restmail-api mint-token` and the owner endpoints name accounts by address. No migration: a server from before this change is reinstalled from an empty database. [§3.3](#33-auth), [§4.1](#41-rest-api).

### 2026-10-17 — The webmail and the admin webmail deploy with the chart
The Helm chart now runs both web apps, each at the root of a host of its own: `webmail.<domain>` and `admin.<domain>` by default (`webmail.ingress.host`, `admin.ingress.host`). Each host's Ingress sends `/api` to the API, so the apps keep their same-origin cookies and `connect-src 'self'` CSP with no CORS; a sign-in on one host is not a sign-in on the other. Either app turns off with `webmail.enabled` / `admin.enabled`. The `admin` image is now published beside `webmail`, both versioned like the rest, and both serve from a read-only root filesystem as uid 101. [§4.6](#46-webmail-react--vite--tailwind--shadcn), [§4.7](#47-admin-ui-react--tanstack-router--zustand--tailwind-v4).

### 2026-10-17 — Push notifications to the iPhone app
With an APNs auth key configured (`RESTMAIL_APNS_*`, Helm `api.push.apns`), a signed-in phone registers with its session at `/api/v1/devices`, and new mail in the INBOX of any mailbox the session lists sends it a background push: the account and its unread count, never anything of the mail, which the app then fetches over the API. A device goes when its session does. With a VAPID key configured (`RESTMAIL_WEBPUSH_*`, Helm `api.push.webpush`), the webmail can do the same in a browser through Web Push (#1572): Settings → Notifications → "Notify me when no tab is open" asks the browser's permission, subscribes, and registers the subscription at the same route; its service worker shows "N unread" when no tab is visible, and clicking it opens the webmail. Without either key the routes answer 404 and nothing else changes. Every session carries a `sid` that survives refresh, and a token without one is refused. [§3.3](#33-auth).

### 2026-10-17 — App passwords
A mailbox can give each mail client or automation a named, revocable app password (`rm_<public id>_<secret>`), shown once and stored only as a SHA-256 of its secret. It signs in over IMAP, POP3 and SMTP, reaching only its own mailbox (the REST API takes no HTTP Basic); it never signs in at `POST /api/v1/auth/login` and never manages credentials, passwords or 2FA. Making one takes the mailbox's current password, entered again. Revoking one stops it at the next request, and a new password for the mailbox revokes them all. Creation, revocation, refusals and gateway session opens go into the audit log. [§3.3](#33-auth).

### 2026-10-15 — The installer shows the admin password as a QR code
`restmail sign-in-link` draws the link that opens the rest-mail app signed in — `https://rest-mail.com/setup#server=…&username=…&password=…` — as a QR code a phone's camera opens, and always prints the link, server, username and password as text too. `chore install:helm`, `install:pulumi` and `password:reset` show the password they made that way. [§7.9](#79-first-start-of-a-production-install).

### 2026-10-15 — No setup codes: the first admin is the bootstrap one
A server no longer prints a setup code, and nothing claims one: `POST /api/v1/auth/claim`, `restmail setup`, `mint-token --purpose setup` and `RESTMAIL_SETUP_LINK_BASE` are gone, and `GET /api/v1/server` says only what the server is. The first admin comes from the password the installer chose; a server with no admin and no bootstrap password refuses to start in production. Owner keys and `restmail reset-admin` remain the way back in. [§7.9](#79-first-start-of-a-production-install).

### 2026-10-10 — Claiming a server with the CLI, and handing it over
A fresh server prints a setup code (and its QR code) to its own output until it is claimed; `restmail setup` also claims one over its public API, proving ownership with a key the deployment lists, and shows a single-use link the app redeems; `restmail reset-admin` lets an admin back in and hands a server over, ending every session the account had, unexpired access tokens included. Agent-friendly throughout: `--json`, stable exit statuses, nothing prompts. [§7.9](#79-first-start-of-a-production-install).

### 2026-10-10 — First start of a production install
A fresh install creates its roles and, from `RESTMAIL_BOOTSTRAP_ADMIN_PASSWORD`, a first superadmin, which must set a new password and enroll a TOTP authenticator before it can use the admin API. `password_change_required` is now enforced rather than advisory. Playbook: [§7.9](#79-first-start-of-a-production-install).

### 2026-04-22 — Dev-env hardening
- Moved docker network `mailnet` subnet from `172.20.0.0/16` to `10.99.0.0/16` across `docker-compose.yml`, `tskfile.yml`, `docker/postfix/conf/main.cf.tmpl`, `docker/dnsmasq/dnsmasq.conf`, all `website/`/`admin/`/`webmail/`/`monitoring/` compose files, e2e test suite, and `docs/proxy-protocol.md` / `docs/dns-providers.md`.
- Added `run: once` to all 20 `start:*` tasks in `tskfile.yml` to dedupe parallel docker compose invocations (fixes race on `start:postgres-mail3`, `start:api`, etc.).
- Fixed webmail links on project landing page ([website/index.html:66](https://github.com/rest-mail/rest-mail-server/blob/d556fe0dc3fe6503ecbd11baca1ab51f7a26be8e/website/index.html#L66), [:514](https://github.com/rest-mail/rest-mail-server/blob/d556fe0dc3fe6503ecbd11baca1ab51f7a26be8e/website/index.html#L514); the site has since moved to [rest-mail/website](https://github.com/rest-mail/website)) — now use `/webmail` through the reverse proxy instead of raw `localhost:8080`.

### 2026-02-23 — Stage 4: Queue Management UI complete
- Multi-select with "select all / clear" across filtered results.
- Bulk retry and bulk delete with inline confirmation and sequential execution (prevents API overload).
- Raw message viewer component ([admin/src/components/queue/RawMessageViewer.tsx](../admin/src/components/queue/RawMessageViewer.tsx)) — collapsible, monospace, copy-to-clipboard.
- Auto-refresh every 15 s, pauses when tab hidden (Page Visibility API), manual refresh button.
- Toast notification system (success/error/warning/info, 5 s auto-dismiss).
- Updated [admin/src/lib/stores/queueStore.ts](../admin/src/lib/stores/queueStore.ts) with selection state and bulk actions; enhanced [admin/src/routes/queue/index.tsx](../admin/src/routes/queue/index.tsx) and [admin/src/routes/queue/$id.tsx](../admin/src/routes/queue/$id.tsx).

### 2026-02-22 — Instant Mail Check CLI shipped (now upstream)
- Originally a standalone diagnostic binary at `cmd/instantmailcheck/main.go` + `internal/mailcheck/` here.
- 2026-04-28: extracted to its own repo at https://github.com/rest-mail/instantmailcheck — no longer ships from this codebase. Install via `brew install antimatter-studios/tap/instantmailcheck` or `go install github.com/rest-mail/instantmailcheck@latest`.
- Four tiers: public probe (no credentials) → send test → authenticated round-trip → exploit simulation.
- 40+ individual checks across DNS, SMTP, IMAP, POP3, TLS, security, reputation, headers, round-trip.

### 2026-02-18 — Multiple plan batches drafted
Design and implementation documents for "Batch 2" (attachment ownership + dedup, quota accounting, connection limiter, fail2ban), "Batch 3" (contact auto-populate, vacation filter, queue bulk ops, SSE refinements), "Critical Items" (9 integration gaps), and "Webmail themes + settings" (6 palettes, user menu, settings page). Status of each item is tracked in §5 Outstanding — some have since been implemented; others remain on the backlog.

### 2026-02-17 — Bugfixes & endpoint wiring plans drafted
Design docs for 7 pipeline/gateway integration fixes and 5 API endpoint wiring tasks (attachments, contacts, drafts, threads, SSE events). Status tracked in §5.

### Pre-2026-02 — Foundation
- PLAN.md defines 11-phase architecture. Phases 1–5 landed: infrastructure, Postfix/Dovecot integration, dnsmasq + PostgreSQL, Go backend foundation (auth, chi router, GORM models), and core REST endpoints. Phase 6+ (TLS/cert management, Let's Encrypt, advanced admin) is partial.
- ADMIN_PLAN.md defines 8-phase admin UI roadmap. Phases 1–4 largely done (foundation, dashboard, domain management, mailbox CRUD, Stage 4 queue). Phases 5–8 (pipelines UI, RBAC backend, settings, polish) outstanding.
- Reference docs published: [adapter-filters.md](adapter-filters.md), [dns-providers.md](dns-providers.md), [fail2ban-setup.md](fail2ban-setup.md), [proxy-protocol.md](proxy-protocol.md).
- BACKUP_PLAN.md and EAI_PLAN.md drafted as deferred future work.

---

## 3. Architecture

### 3.1 Multi-server testing model
| Domain | Server type | Services |
|--------|-------------|----------|
| `mail1.test` | Traditional | Postfix + Dovecot (reference-mailserver project) |
| `mail2.test` | Traditional | Postfix + Dovecot (reference-mailserver project) |
| `restmail.test` | RESTMAIL | Go gateways → REST API → PostgreSQL |

The `restmail.test` domain uses the `restmail` PostgreSQL database, which holds `domains`, `mailboxes` (the accounts), `credentials`, `roles`, `grants`, `aliases`, `messages`, `quota_usage`, and ancillary tables. The traditional reference servers (`mail1.test`, `mail2.test`) run their own storage from the separate `rest-mail/reference-mailserver` project and are used only for cross-domain interop testing.

### 3.2 Database schema (selected core tables)
- `domains` — name, `server_type` (traditional|restmail), active, default_quota_bytes
- `mailboxes` — the accounts: domain_id, local_part, address (what signs in), display_name, quota_bytes, quota_used_bytes, active, last_login_at, password_change_required, two_factor_required, credential_epoch, bootstrap_expires_at, time_zone (IANA name, null for UTC; [IMAP search days](#43-mail-gateways)). No password column: passwords are credentials.
- `credentials` — account_id (a mailbox), kind (`password`, `totp`, `recovery_code`, `app_password`), name, public_id (unique), secret_hash (`{BLF-CRYPT}` bcrypt for passwords and recovery codes, SHA-256 for app password secrets), encrypted_secret (a TOTP secret, encrypted with `MASTER_KEY`), scope (JSONB), created_by_id, created_at, confirmed_at (a TOTP), last_used_at, expires_at, revoked_at. An account has 0..n of each. Never deleted: a revoked one stays for the audit trail.
- `roles`, `capabilities`, `role_capabilities` — the built-in roles (`superadmin`, `admin`, `readonly`, `owner`, `receiver`, `importer`, `server`) and what each holds.
- `grants` — holder_kind (`account`) + holder_id (a mailbox), role_id, scope (`*`, `domain:<name>`, `mailbox:<address>`), mode (`active`, `eligible`), granted_by, expires_at; `grant_activations` — an eligible grant switched on.
- `aliases` — domain_id, source_address, destination_address, active
- `messages` — mailbox_id, folder, message_id, subject, body_text, body_html, sender, recipients_to/cc (JSONB), size_bytes, is_read / is_flagged / is_starred / is_draft / is_deleted, received_at, date_header, thread_id, in_reply_to, references
- `quota_usage` — mailbox_id, subject_bytes, body_bytes, attachment_bytes, total_bytes (GENERATED), message_count
- `attachments` — message_id, filename, content_type, size, checksum (indexed for dedup), storage_type, storage_ref, disposition, content_id
- `outbound_queue` — sender, recipient, domain, raw_message, status, attempts, last_error, expires_at (72 h default), max_retries (30 default)
- `message_sources` — object key, byte length, SHA-256 digest, up to 64 KiB of header metadata, state, owner count and cleanup deadline.
- `vacation_configs` — mailbox_id (unique), enabled, subject, body, start_date, end_date
- `bans` — ip, reason, protocol (smtp|imap|pop3|all), created_by, expires_at (NULL = permanent)

### 3.3 Auth
- Password hashing: bcrypt cost 12, stored with `{BLF-CRYPT}` prefix (Dovecot-compatible). A successful sign-in replaces a cheaper bcrypt hash, or an imported SHA-crypt or Argon2 one, at cost 12, keeping the credential; a dearer bcrypt hash is kept. A rewrite that fails does not fail the sign-in, and a password over bcrypt's 72 bytes keeps its hash. Recovery codes are random, so they stay at cost 10. Implementation at [internal/auth/auth.go](../internal/auth/auth.go) and [internal/db/repositories/credential.go](../internal/db/repositories/credential.go).
- Failed sign-ins (#1643): no account is ever locked or refused for failures against it. Once the password has been checked, a wrong one waits, so a correct one never does. The wait is the longer of two: per address and client together (client: an IPv4 address or an IPv6 /64), 3 failures free, then 0.5s doubling to at most 5s; and per address from anywhere, 5 free, then 0.25s doubling to at most 3s. One failure is forgotten each minute, a success clears nothing, and an unknown address counts like a known one. It covers `POST /api/v1/auth/login` (including a wrong second-factor code), HTTP Basic guesses (so `protocolSignIn` and the mail routes), and `POST /api/v1/accounts/link`. At most 256 failures wait at once per API process, holding no database connection; past that a failure gets its ordinary answer at once and `restmail_signin_failures_unslowed_total` counts it. An address reaching 20 recent failures counts once in `restmail_signin_accounts_under_attack_total` (alert `SignInAccountUnderAttack`) and logs the masked address as `api_signin_account_under_attack`. Failures also count in `restmail_auth_failures_total{protocol="api"}`. It is off with `AUTH_RATE_LIMIT_ENABLED=false`, and counts per process, as the other limits do. Implementation at [internal/api/middleware/signin_tarpit.go](../internal/api/middleware/signin_tarpit.go).
- Accounts: an account is a mailbox. `POST /api/v1/auth/login` takes `email` (the address), `password` and, for an account with 2FA, `totp_code` or `recovery_code`; there are no usernames and no other kind of user. The password matches any of the account's `password` credentials (an account may have none: nothing then signs in to it).
- JWT: 15-min access token (memory only in browser), 7-day refresh token in HTTP-only `Secure SameSite=Strict` cookie. HS256 signed with `JWT_SECRET`. One kind of token. Claims: `sub` (`account:<id>`), `account_id` (the mailbox id), `address`, `iss=restmail`, `iat`, `exp`, `jti` (new at every refresh), `sid` (the session: minted at sign-in, 128 random bits, kept by every refresh, and recorded on the refresh token's ledger row as `session_id`; an access or refresh token without one is refused with 401), `amr` (how it signed in: `pwd`, plus `otp` with 2FA), `mfa` when its sign-in took 2FA, `cep` (the account's credential epoch: a token from before a credential change is refused), `setup` while the account is in setup; a refresh keeps them. No capabilities: they come from the account's grants on every request. An app password makes no JWT: a gateway sends it once to open a connection session and then sends that session's `rmgs_` token.
- Ending sessions (#354): a new password (`POST /api/v1/auth/password`, or an admin's `PATCH /api/v1/admin/mailboxes/{id}`), a reset, turning 2FA off, an admin's `DELETE /api/v1/admin/mailboxes/{id}/sessions` and a disable each end every session of the account in their own transaction (`endSessions`, [internal/api/handlers/sessions.go](../internal/api/handlers/sessions.go)): its refresh tokens are revoked and `credential_epoch` moves on. Every token carries the epoch it was minted at, and one from an older epoch is refused with 401 by `RejectStaleSessions` (every authenticated route group), by the event stream (when it opens, and before every event and keepalive, so an open stream ends), and by refresh (even if its ledger row was never revoked). The check reads a per-account cache (`SessionCache`, 5 seconds), so it costs no query per request; every change above made through the API empties the account's entry before answering, so it takes effect at the next request. The operator commands (`restmail-api reset-password`, `revoke-sessions`) run in another process and reach a running API within those 5 seconds. Enabling 2FA ends nothing. App passwords are credentials, not sessions: only a new password or a reset revokes them.
- Refresh flow: axios response interceptor in admin / webmail detects 401 → `POST /api/v1/auth/refresh` → retry request → logout on refresh failure. A refresh answers 401 only when the session is over; when the server cannot read the account or the refresh-token ledger it answers 500 and mints nothing, and the refresh token stays usable for a retry.
- RBAC: an account holds **grants** (`grants` table, [internal/grants](../internal/grants/)): a role at a scope, `*`, `domain:<name>` or `mailbox:<address>`, each covering everything beneath it, `active` or `eligible` (eligible does nothing until switched on). `RequireCapability` reads the caller's grants in force on every request (a 5-second cache, emptied by every grant change made through that replica, and never kept past an expiry), never the token. Routes on the domain or mailbox their `{id}` names accept a grant covering it; every other route needs the capability at `*`. Wildcard `*` = superadmin. Capabilities use `resource:action` format (e.g. `domains:write`, `users:delete`). The login response's `capabilities` lists what the grants give at `*` (`["*"]` for a superadmin), for display; client-side checks are UX only.
- Changing grants (`POST`/`DELETE /admin/grants`) needs `users:write`, a session whose `amr` includes `otp`, and holding every capability of the role at a scope covering the grant's. Each change and its audit entry commit in one transaction. The last superadmin grant at `*` held by an active admin who can use it (active, or eligible with an authenticator to switch it on) cannot be removed.
- Escalation (#346): an **eligible** grant gives nothing until its holder switches it on: `POST /admin/grants/{id}/activate` with `{reason, minutes, totp_code}` (or `recovery_code`). `minutes` defaults to 60, at most 240; the code must be given in the body, as a session's own 2FA is not enough. It stays on until it runs out (never past the grant's own expiry) or `POST /admin/grants/{id}/deactivate`. Only the grant's holder can do either (anyone else gets 404). `GET /admin/grants/mine` lists the caller's grants with any activation and `seconds_left`, for an "Escalate" button. Activations live in `grant_activations`; `grants.activate`, `grants.deactivate` and `grants.expire` go into the audit log in the same transaction. Expiry is recorded when noticed, by a sweeper in the API every minute or when `grants/mine` is read; the access stops at the moment it runs out regardless.
- Superadmin is eligible for a new install's first admin, who works day to day with `admin` at `*`. An admin holding a grant active can choose to hold it only when needed: `POST /admin/grants/{id}/make-eligible` with a fresh code, recorded as `grants.make_eligible`. Nothing makes it eligible for them. An owner whose only grant is `superadmin` should first grant themselves `admin` at `*` (`POST /admin/grants`), or day-to-day work needs escalating too. Making a grant eligible is one way: only another superadmin can make it active again.
- Mail on another account: capabilities are independent at `mailbox:<address>`: `mail:read` reads, `mail:write` changes mail, `mail:import` stores a message the account already has without delivery rules (IMAP `APPEND` and `COPY`, and the `restmail import-*` commands), and `mailbox:manage` manages settings and credentials. Every new account is granted `mail:import` on its own mailbox through the `importer` role, and the admin role holds it at its scope. REST sending from your own mailbox uses `mail:send`; sending from another requires `mail:send_as`. Set `on_behalf: true` on compose, forward, or draft-send to require `mail:send_on_behalf` instead, keeping the represented mailbox in `From` and putting the authenticated account’s stored address in RFC 5322 `Sender`. Read access grants neither sending mode. Both modes record the actual account and credential, the represented mailbox address/id, and `send_mode` in the audit log. The built-in `owner` role includes both delegated capabilities so owners can grant them independently; each account implicitly holds the other owner capabilities on itself, while receiving and importing require separate, revocable `receiver` and `importer` grants. SMTP submission still uses its existing sender checks; these two modes are currently implemented on the REST API. Creating an account (`POST /api/v1/accounts`) or linking one (`POST /api/v1/accounts/link`, proving its password and 2FA) gives the session's account the `owner` grant on it; unlinking (`DELETE /api/v1/accounts/{id}`) removes the session's own grants on it. A sub account is just an account you own.
- Receiving: account creation accepts optional `"receive": false` to omit the default `receiver` grant, for example `{"address":"agent@example.com","owned":true,"receive":false}`. Omission or `true` preserves normal receiving. Existing mailboxes receive the grant once during upgrade; restarting never restores a revoked grant. SMTP rejects an address without effective `mail:receive` at RCPT TO with the same 550 5.1.1 as an unknown address; REST and RESTMAIL delivery likewise hide it as unknown. This RBAC gate runs before filters and applies the live owner and server ceilings. Granting or removing `receiver` uses the normal grants API, requires a human 2FA session and the relevant grant authority, and is audited. Sender allowlists and blocklists remain filters; they do not replace the receive grant.
- Exporting: `mail:export` writes an account's data out with the `restmail export-*` commands, and each export is recorded as two `account.export` audit entries, its start and its end (#2116). Each names the actor, the credential, the account, the data (`mail`, `contacts`, `calendar` or `settings`) and its format (`maildir`, `vcard`, `icalendar` or `json`); the end adds `result` (`completed` or `aborted`), the rows and bytes written and any folders left out. Every account holds `mail:export` on its own mailbox, and the `owner` role holds it, so an owner exports the accounts it owns by default. A grant to read someone else's mail does not include it, and the `admin` and `readonly` roles do not hold it: an administrator exporting another account needs a role that names `mail:export` at a scope covering it, and the export is then recorded as that administrator's act. Like the other mailbox capabilities it reaches only where `mailbox:session` is held. An export its exporter never closes is closed as aborted a day after it started.
- Importing: every new account is granted the `importer` role on its own mailbox, holding `mail:import`. Removing that grant with the normal grants API (a human 2FA session, the relevant grant authority, audited, like `receiver`) refuses import for that one account, agent or automation: `POST /api/v1/accounts/{id}/messages/import` answers 403 and its IMAP clients' `APPEND` and `COPY` fail with `NO`. Granting `importer` again restores it. The owner and server ceilings still apply.
- App passwords: `POST /api/v1/accounts/{id}/credentials` for the session's own account or one it holds `mailbox:manage` on (a session from a password sign-in, with its 2FA code when the account has 2FA, and the session's own current password entered again in `password`: `403 reauth_required` without it, `403 invalid_password` when it is wrong (never `401`: the session is still good), checked with bcrypt against the hash as it is now and throttled with login's budget) makes one and shows it once; `GET` lists them, `DELETE …/{credential_id}` revokes one. A new password for the mailbox (`PATCH /api/v1/admin/mailboxes/{id}` with `password`) revokes all of them, in the transaction that sets it, with a `credentials.revoke` audit entry for each, `reason` `password_changed`. The gateways sign a client in with one by opening a connection session (`POST /api/v1/gateway-sessions` on the internal mTLS listener, the address and password in the body) and send the session's token with each request; the session and its credential are checked on every request, so a revoked one stops at the client's next command, and SMTP rechecks it before each message. There is no HTTP Basic. Its scope is its own account (read, write, send): never another the account holds grants on. Gateways sign every client in through that one path: a password works only for an account without 2FA and out of setup (`401 app_password_required`, `401 setup_required` otherwise, after the password is proven). Refusals are throttled at login's rate, per client IP for guesses and per credential for one whose secret matched. Implementation at [internal/api/middleware/session_passwords.go](../internal/api/middleware/session_passwords.go), [internal/api/handlers/gateway_sessions.go](../internal/api/handlers/gateway_sessions.go) and [internal/db/repositories/credential.go](../internal/db/repositories/credential.go).
- Push devices (#363): only with APNs configured (`RESTMAIL_APNS_KEY_FILE`, `_KEY_ID`, `_TEAM_ID`, `_TOPIC`); otherwise `GET`/`POST /api/v1/devices` and `DELETE /api/v1/devices/{id}` answer 404, which the app reads as "no push". A session registers its phone's APNs token (`platform`, `token`, `environment` `production` or `sandbox`, `app_id` = the topic), once per (session, token), at most 10; a refused registration answers 422 `validation_failed` with `details.fields`, like the rest of the API. A device belongs to its session: a logout that ends the session removes it, and a sweep every minute removes those of sessions revoked (a password change, `RevokeAllForAccount`) or expired, which get no push from the moment they end. New mail into the INBOX (not already read) of a mailbox the session lists in `GET /api/v1/accounts` sends each of its devices a background push (`apns-push-type: background`, priority 5, an hour's `apns-expiration`) over HTTP/2 with an ES256 provider token signed with the `.p8` and reused for 50 minutes. The whole payload is `{"aps":{"content-available":1},"restmail":{"v":1,"device":"<id>","account":<id in GET /accounts>,"unread":<INBOX unread>}}`. At most one push per device and account every 5 seconds: mail inside the window is told once at its end, with the count then. APNs answering 410, `BadDeviceToken` or `DeviceTokenNotForTopic` removes the device. Registration and removal are audited (`devices.register`, `devices.remove`; the server's own removals by the system, with the reason, in the transaction that deletes). Web Push (#1572), only with a VAPID key configured (`RESTMAIL_WEBPUSH_VAPID_KEY_FILE`, `RESTMAIL_WEBPUSH_VAPID_SUBJECT`): `GET /api/v1/devices` then also lists `webpush` and gives `web_push_key`, the VAPID public key a browser subscribes with; a browser registers `{"platform":"webpush","token":"<endpoint, https, at most 1024 characters>","keys":{"p256dh":"…","auth":"…"}}` (its `PushSubscription.toJSON()`), under the same session, cap and audit rules. Each push is the same payload as APNs, encrypted to the browser (RFC 8291, `aes128gcm`, one 4096-byte record) and POSTed to the endpoint with `Authorization: vapid t=<ES256 JWT: aud = the push service's origin, exp 12 hours, sub>, k=<public key>` (RFC 8292), `TTL: 3600` and `Urgency: normal` (RFC 8030); the endpoint must resolve to a public address. A 404 or 410 removes the subscription (audited with reason `webpush`). Quiet hours hold Web Push exactly as they hold APNs. Implementation at [internal/push](../internal/push/).
- Account setup: an account flagged `password_change_required`, or `two_factor_required` without a confirmed authenticator, is *in setup*. Its sessions carry the `setup` claim; `SetupDone` answers `403 setup_required` on every route but those that finish the setup (a new password, 2FA enrollment, `GET /auth/me`, logout), and refresh re-derives the state from the database so it is no way out. Login reports what is owed in `setup_required`. The roles and the first admin of a fresh install come from [internal/bootstrap](../internal/bootstrap/bootstrap.go) at every API start — see [§7.9](#79-first-start-of-a-production-install).

### 3.4 Web framework & runtime
- Go: chi router, zero external deps beyond stdlib for middleware (`func(http.Handler) http.Handler`).
- Logging: `log/slog` JSON to stdout only. External systems collect logs.
- DB pooling: `database/sql` with `DB_MAX_OPEN_CONNS` (default 25), `DB_MAX_IDLE_CONNS` (10), `DB_CONN_MAX_LIFETIME` (5 m). PgBouncer recommended for production HA.

### 3.5 Container stack
The stack no longer uses a single `docker-compose.yml`. Each service is its own container image, started and managed through `chores.yml` — `chore <service>:up` / `:down` / `:logs` / `:restart` (run `chore --list` for the full set). Core services: API, webmail, website, admin, SMTP/IMAP/POP3 gateways, the JavaScript-filter sidecar, PostgreSQL, and dnsmasq.

A shared **testbed** (the `mailnet` network, the certs volume, and the dnsmasq fragments volume) underpins everything and is brought up with `chore testbed:up`. Traditional reference Postfix/Dovecot servers (`mail1.test`, `mail2.test`) are not part of this repo — they come from the separate `rest-mail/reference-mailserver` project and are wired in for the e2e topology (`chore e2e:up`).

Optional add-on:
- `chore monitoring:up` — Prometheus + Grafana + postgres-exporter + node-exporter.

Containers resolve names through the testbed dnsmasq (`10.99.0.10`). Persistence uses named volumes (per-service data/logs volumes plus the shared `testbed_certs`). Certificates are issued into `testbed_certs` and `<project>-internal-mtls`, which also hold the CAs' private keys, so no service mounts either: each one gets `<container>-certs`, holding copies of only its own files, made right before it starts. The gateways run as uid 10001 with every capability dropped.

---

## 4. Implemented Features

### 4.1 REST API

API at `http://localhost:8080` (or `/api` through the reverse proxy). All endpoints under `/api/v1/`; server-to-server RESTMAIL endpoints under `/restmail/` (unversioned).

#### Account settings

The account settings API returns 404 `not_found` when `GET` or `DELETE`
`/api/v1/accounts/{id}/sieve` finds no stored script, and when `DELETE`
`/api/v1/accounts/{id}/vacation` finds no stored vacation reply. Install a script
or set a vacation reply before reading/deleting it. Deleting a stored Sieve
script returns 200; disabling a stored vacation reply returns 204, including
one already disabled. `GET` vacation retains its disabled defaults when absent.
Webmail treats a 404 while disabling vacation as already absent, not an error.

#### Auth / session
- `POST /api/v1/auth/login` — `{email, password, totp_code?|recovery_code?}`; returns access token + sets refresh cookie
- `POST /api/v1/auth/password`, `POST /api/v1/auth/2fa/{enroll,confirm,disable}` — any account's own password and authenticator
- `POST /api/v1/auth/logout` — revoke session
- `POST /api/v1/auth/refresh` — rotate access token
- `POST /api/v1/gateway-sessions` — internal, mTLS: a gateway opens a mail client's connection session (`client_ip` names the mail client's address; address and password in the body: an app password, or the password of an account without 2FA); the one path every gateway uses. `DELETE /api/v1/gateway-sessions/current` closes it
- `GET|POST /api/v1/accounts/:id/credentials`, `DELETE /api/v1/accounts/:id/credentials/:credential_id` — app passwords of the session's own account or one it owns; `restmail app-password list|create|revoke` from the CLI
- `GET|POST /api/v1/devices`, `DELETE /api/v1/devices/:id` — phones registered for push by this session (404 when push is off)

#### User-level mail (authenticated)
- `GET /api/v1/accounts` — the session's own account first, then every account it holds a mail grant on; `id` is the mailbox id
- `POST /api/v1/accounts` — `{address, display_name?, password?}`: create an account (needs `accounts:write` covering its domain); the creator gets `owner` on it. `201 {"data": Account}`, `403`, `409`, `422`; audited (`accounts.create`) in the transaction that creates it
- `POST /api/v1/accounts/link` — `{address, password, display_name?, totp_code?|recovery_code?}`: prove an account's password to get `owner` on it; a refused proof is `403` `invalid_credentials`, `totp_required` or `invalid_totp`, never `401`, since the session that sent it is still good; throttled like sign-in, audited (`accounts.link`)
- `DELETE /api/v1/accounts/:id` — unlink: remove the session's own grants on the account
- `GET /api/v1/accounts/:id/folders`
- `GET /api/v1/accounts/:id/folders/:folder/messages` — cursor pagination
- `GET /api/v1/accounts/:id/folders/:folder/threads` — grouped by `thread_id`
- `GET /api/v1/accounts/:id/search?q=` — Postgres FTS
- `GET /api/v1/messages/:id` — full message + headers + attachments
- `POST /api/v1/accounts/:id/messages` — send
- `PATCH /api/v1/messages/:id` — read/unread, flag, star, move
- `DELETE /api/v1/messages/:id` — move to trash / hard delete
- `POST /api/v1/accounts/:id/drafts` — save draft
- `PUT /api/v1/messages/draft/:id` — update draft
- `POST /api/v1/messages/draft/:id/send` — send draft
- `DELETE /api/v1/drafts/:id`
- `GET /api/v1/messages/:id/attachments/:aid` — streamed download (with ownership check, see §4.2)
- `GET /api/v1/attachments/:id`
- `GET /api/v1/messages/:id/attachments`
- `GET /api/v1/accounts/:id/contacts` — auto-collected on send
- `POST /api/v1/accounts/:id/contacts` — CRUD
- `PATCH /api/v1/accounts/:id/contacts/:cid`
- `DELETE /api/v1/accounts/:id/contacts/:cid`
- `POST /api/v1/accounts/:id/contacts/block`
- `POST /api/v1/accounts/:id/contacts/import` — JSON, or a vCard file with `Content-Type: text/vcard`; trust levels from the file only with `?restore_trust_level=true`
- `POST /api/v1/accounts/:id/contacts/import`
- `GET /api/v1/accounts/:id/agent/ledger` — an assistant's actions on the account, newest first (`before_seq`, `limit`, `capability`); append-only and hash-chained per account, in the audit log's shape; needs `mail:read`
- `POST /api/v1/accounts/:id/agent/ledger` — record an action (`capability`, `level`, `action`, `target?`, `undo?`), or `{undoes: seq}` within the entry's undo window; only the account's own signed-in session may write, and the actor comes from the session
- `PATCH /api/v1/accounts/:id/agent/trust` — set a capability (`send_mail`, `file_newsletters`) to `suggest`, `approve` or `auto`; every capability starts at `suggest`; needs `mailbox:manage` and a session with a recent second factor. What cannot be undone cannot be `auto`: sending never can, and nothing can while `AGENT_UNDO_WINDOW` is unset. A level never widens the account's grants
- `GET /api/v1/accounts/:id/events` — SSE stream (unidirectional). Events: `message.new`, `message.updated`, `message.deleted`, `message_sent`, `folder.updated`, `queue.delivered`, `queue.bounced`. Supports `Last-Event-ID` header for replay from ring buffer (64 events/mailbox).

#### Admin (capability-gated)
- Domains: `GET/POST /api/v1/admin/domains`, `GET/PATCH/DELETE /:id`, `GET /:id/dns` (required records), `POST /:id/verify`
- Mailboxes (the accounts): `GET /mailboxes`, `GET/PATCH/DELETE /mailboxes/:id` (display name, quota, active, a new password). They are created with `POST /api/v1/accounts`, the one way an account is made
- Aliases: standard CRUD
- Queue: list + filters (status, domain, sender, recipient, attempts), `GET /:id`, `POST /:id/retry`, `POST /:id/bounce`, `DELETE /:id`, plus bulk endpoints `POST /bulk-retry`, `POST /bulk-bounce`, `DELETE /bulk-delete` (accept `ids[]` up to 1000 or `filter{status, domain, sender, recipient}`). A retry works on `pending` and `deferred` entries, a bounce on `pending`, `deferred` and `delivering`: a single route refuses any other state with 400, and a bulk route passes over it. Bouncing a `delivering` entry does not stop the attempt in flight: if it delivers, the entry ends `delivered`; if it fails, the entry stays `bounced` and the attempt records nothing of its own (no retry, suppression or DSN)
- Pipelines: `GET/POST /pipelines`, `PATCH/DELETE /pipelines/:id`, `POST /pipelines/test`, `POST /pipelines/test-filter`, `GET /pipelines/logs`, `GET /pipelines/analytics`. Each pipeline is still per-domain, per-direction (the model carries `domain_id` + `direction`), but the API addresses pipelines by numeric id.
- Custom filters: `GET/POST /custom-filters`, `POST /custom-filters/validate`, `GET/PATCH/DELETE /custom-filters/:id`, `POST /custom-filters/:id/test`
- DKIM: `GET /dkim`, `GET/POST/DELETE /:domain`, `DELETE /:domain/:selector`, `GET /:domain/dns`
- Certificates: `GET /certs`, `GET/POST/DELETE /:domain`, `POST /:domain/provision` (ACME), `POST /:domain/renew`
- IP bans: `GET /bans?protocol=&active=`, `POST`, `DELETE /:id`, `DELETE /ip/:ip`
- Logs: `GET /logs` — structured / delivery / pipeline queries
- MTA-STS: `GET /domains/:id/mta-sts`, `PUT`, `DELETE`
- TLS-RPT: `GET /tls-reports?domain_id=&policy_type=&reporting_org=`
- Stats: `GET /stats` (dashboard)
- Grants (RBAC): `GET /roles`, `GET /capabilities`, `GET/POST /grants` (`?holder_kind=account&holder_id=&scope=`), `DELETE /grants/:id`, `GET /grants/mine`, `POST /grants/:id/{activate,deactivate,make-eligible}`

#### Server-to-server (RESTMAIL protocol, unauthenticated body verified by DKIM/SPF/DMARC)
- `GET /restmail/capabilities`
- `GET /restmail/mailboxes?address=` — recipient verification
- `POST /restmail/messages` — deliver

#### Health & test helpers
- `GET /api/health` — DB + queue + cert-expiry
- `GET /api/v1/health/servers`, `GET /api/v1/health/servers/:domain`
- `GET /api/v1/test/db/{domains,mailboxes,messages,queue}` — raw dumps (dev only)
- `POST /api/v1/test/send`, `GET /api/v1/test/mailbox/:address`
- `POST /api/v1/test/verify-delivery`
- `POST /api/v1/test/{smtp,imap,pop3}-probe/:domain`
- `GET /api/v1/test/dns/:domain`, `.../spf`, `.../dkim/:selector`, `.../dmarc`
- `POST /api/v1/test/reset`, `POST /api/v1/test/seed`, `POST /api/v1/test/snapshot`, `POST /api/v1/test/restore/:snapshot`
- `GET /metrics` — Prometheus

OpenAPI 3.1 spec: `/api/docs/openapi.yaml`, and the description generated from the routes the server registers at `/api/docs/openapi.json` (it replaces the YAML once the two agree, #670); Swagger UI at `/api/docs` shows the generated description. 146 documented operations.

### 4.2 Pipeline engine & filters

Per-domain, per-direction (inbound / outbound) filter chains. Configured via `/api/v1/admin/pipelines`. Filter registry at [internal/pipeline/](../internal/pipeline/); built-in filter implementations at [internal/pipeline/filters/](../internal/pipeline/filters/).

Each filter returns one of: `continue`, `reject`, `quarantine`, `discard`, `defer`. SMTP gateway maps these to reply codes 250 / 550 / silent discard / 200 / 451 respectively; a deferral by the `greylist` filter is `450 4.7.1 Greylisted, try again later` and one by the `rate_limit` filter is `450 4.7.1 Too many messages, try again later`, so a sending queue can tell them apart.

#### Built-in filters (21)

| Filter | Type | Notes |
|--------|------|-------|
| `spf_check` | Check | SPF verification (via go-spf) of the HELO and MAIL FROM identities; records the results for DMARC. `fail_action` (tag, reject, quarantine) acts on a MAIL FROM fail; the default, tag, leaves it to DMARC |
| `dkim_verify` | Check | DKIM verification (via go-dkim) of every signature; records one result per signature for DMARC. `fail_action` (tag, reject, quarantine) acts when a signature fails and none passes; none, neutral and the error results never act. The default, tag, leaves it to DMARC |
| `dmarc_check` | Check | DMARC policy enforcement: a DMARC fail does what the From domain's published `p=` (or `sp=`) asks — reject, quarantine, or nothing for `p=none`. It has no setting of its own |
| `arc_verify` | Check | ARC chain verification |
| `rate_limit` | Check | Per-sender/domain |
| `size_check` | Check | Message size ceiling |
| `header_validate` | Check | Require From/Date/Message-ID; reject header-injection attempts |
| `header_cleanup` | Transform | Strip internal headers (`X-RestMail-Internal`, `X-Pipeline-ID`, `X-Queue-ID`) and clear BCC on outbound |
| `greylist` | Check | DB-backed |
| `recipient_check` | Check | Verify recipient exists + quota |
| `sender_verify` | Check | Sender domain callback |
| `domain_allowlist` | Check | Installation-wide and domain-level allow/blocklists |
| `contact_whitelist` | Check | Per-user allowlist |
| `extract_attachments` | Action | Extract to filesystem, create `attachments` row, write `storage_ref` back to message |
| `vacation` | Action | DB-backed; reads `vacation_configs`, queues reply via `outbound_queue` with RFC 3834 headers: `Auto-Submitted: auto-replied`, `Precedence: bulk`, `In-Reply-To`, `References`, `X-Auto-Response-Suppress: All` |
| `sieve` | Action | Sieve script execution |
| `webhook` | Action | HTTP POST notification. A JSON request over `WEBHOOK_MAX_REQUEST_BYTES` (which also caps the `duplicate` filter) (default: `SMTP_MAX_MESSAGE_SIZE` x 2, which covers base64's 4/3 growth plus the envelope, headers and body renderings) is not sent; it counts as a failed call and delivery continues |
| `duplicate` | Action | Fork a copy of the message to a webhook. It shares the webhook filter's `WEBHOOK_MAX_REQUEST_BYTES` cap: a copy over it is not sent, the filter logs an error, and delivery continues |
| `javascript` | Action | Runs in [projects/js-filter-sidecar](../projects/js-filter-sidecar/): each script in its own QuickJS engine compiled to WebAssembly, in a Worker, with a memory limit, a CPU budget (`timeout_ms`) and a wall-clock deadline. The API calls it at `JS_FILTER_URL` with `JS_FILTER_TOKEN`; a filter's config cannot point it elsewhere. The sidecar answers 413 to a request larger than `JS_FILTER_MAX_BODY_BYTES` (default 32 MiB); give the API the same value and it refuses such a request itself, as a failed filter, without uploading it |
| `rspamd` | Adapter | HTTP POST to `rspamd:11333`, 5 s timeout, maps action enum. A message over `RSPAMD_MAX_REQUEST_BYTES` (default 50 MiB, rspamd's `max_message`; set it to the value rspamd runs with) is not sent and takes `fallback_action`, as a failed scan does |
| `clamav` | Adapter | HTTP POST to `clamav-rest:3000`, 30 s timeout, clean / infected. A message over `CLAMAV_MAX_REQUEST_BYTES` (default 25 MiB, clamd's `StreamMaxLength`; set it to the value clamd runs with) is not sent and takes `fallback_action`, as a failed scan does |

Filters that need runtime dependencies — the DB-backed ones (greylist, vacation, domain_allowlist, contact_whitelist, recipient_check, sender_verify) — are explicitly `pipeline.DefaultRegistry.Register()`'d in [internal/api/routes.go](../internal/api/routes.go). The remaining built-ins self-register via `init()` in [internal/pipeline/filters/](../internal/pipeline/filters/) on blank import.

DKIM signing is not a filter. Every outbound message — sent through the API, submitted over SMTP, or relayed by the queue worker — is signed once, over its finished wire bytes, by [internal/outbound](../internal/outbound/prepare.go) (`SignDKIM`, via go-dkim). A domain with a key either signs or the message waits: a key that cannot sign fails closed.

List-Unsubscribe (#144): `POST /api/v1/messages/send` takes `list_unsubscribe: {mailto, https}`, a bare address and/or one https URL the sender runs; the server publishes them as `List-Unsubscribe: <mailto:…>, <https://…>` and never fetches or posts to them. Only an `https` target adds the RFC 8058 one-click field, `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, and `SignDKIM` signs it along with `List-Unsubscribe` (go-dkim's default set plus `list-unsubscribe-post`; a field the message lacks is not named, so other mail signs as before). A one-click claim must be DKIM signed (RFC 8058 §4), so an `https` target from a domain with no DKIM key is refused with `422 dkim_required`; a `mailto`-only target sends either way. A target with a line break, space, comma, angle bracket or quote, another scheme, credentials, a display name, a `mailto:` query or a key other than `mailto` and `https` is refused with 400, and the request's fields replace any a pipeline transform set. A domain's `sending_policy` (admin domain API: `transactional`, `bulk` or `""`) holds the send API to it: a `bulk` domain's send without `list_unsubscribe` is refused with `422 list_unsubscribe_required`, a `transactional` domain's send with it with `422 list_unsubscribe_not_allowed`, and with no policy either goes out. SMTP submission, draft send and forward are not checked against the policy yet.

#### Pipeline DB context
Pipeline context carries `*gorm.DB` via `context.WithValue()`; filters access via `pipeline.DBFromContext()`. This lets filters query tables (e.g. `extract_attachments` checks the `attachments.checksum` index to dedup).

Adapter interface: `pipeline.ExternalAdapter` with `Name()`, `Scan()`, `Healthy()`. Write a custom adapter by implementing the interface and registering it.

Recommended order (inbound): `size_check → {spf,dkim,arc,dmarc}_check → domain_allowlist → rspamd → clamav → greylist → recipient_check → extract_attachments → sieve → vacation`.

#### Sender rules: installation and domain
`domain_allowlist` checks two sets of sender rules, each an address (`spam@evil.example`) or an `@domain` pattern: the installation's (`/api/v1/admin/sender-rules`, needing `domains:read` / `domains:write` at `*`, so a domain administrator cannot read or change them), which every domain inherits, and each recipient domain's (`/api/v1/admin/domains/{id}/allowlist` and `/blocklist`). A block wins over an allow at either scope: the installation's blocks and every recipient domain's blocks are checked before any allow, so a domain cannot allow a sender the installation blocks, a domain can still add blocks of its own, and one recipient's allow does not carry a message past another recipient's block. An allow (domain first, then installation) lets the message through and skips spam scanning only for an authenticated, aligned sender (#177). Changes are audited as every admin change is (`admin.change`). The admin UI edits them under Settings → Installation sender rules (#1576).

### 4.3 Mail gateways

Implementations at [internal/gateway/smtp/](../internal/gateway/smtp/), [internal/gateway/imap/](../internal/gateway/imap/), [internal/gateway/pop3/](../internal/gateway/pop3/). The wire-protocol engines are external libraries; each in-repo gateway supplies only the backend (accounts, folders, messages) and policy:

- **SMTP**: inbound relay (25, STARTTLS offered) and submission (465, implicit TLS). There is no cleartext submission on 587. Built on the `rest-mail/go-smtp` fork (`internal/gateway/smtp` is a thin layer over it) and still advertises the custom `RESTMAIL` EHLO capability for server-to-server upgrade. Wired for the outbound queue — inserts into `outbound_queue` on non-local RCPT with `ExpiresAt: now+5 days`, `MaxRetries: 60` (`models.QueueLifetime`, `models.DefaultMaxRetries`).
- **IMAP**: 993, implicit TLS only. A thin `Backend` adapter over the `rest-mail/imap` server library; the library handles the IMAP protocol (SELECT/FETCH/SEARCH/EXPUNGE/CREATE etc.) and the gateway serves mailbox data from the REST/DB layer. Snoozed threads remain visible through IMAP: snoozing or unsnoozing changes neither messages, UIDs, flags nor counts, and needs no EXPUNGE, VANISHED or mod-sequence change. The default API and webmail folder views still hide snoozed threads; API clients can opt in with `include_snoozed=true`. FETCH sends a space for a NUL in a header or in text, one octet for one, and encodes a NUL in binary data; RFC 3516 `BINARY` sends the exact octets, and the stored message never changes.
- **POP3**: 995, implicit TLS only. A thin `Backend` adapter over the `rest-mail/pop3` server library (STAT/LIST/RETR/DELE/QUIT). RETR and TOP send a space for a NUL in a header or in text, one octet for one, so LIST stays exact; binary data keeps its octets, because POP3 has no other way to reach them.

All three sign a client in through one path: `POST /api/v1/gateway-sessions` on the API's internal mTLS listener, with the gateway's own client certificate (IMAP, POP3, SMTP submission) and the address and password in the body, which checks the secret against the account's credentials (an app password, recognised by its format, or one of its passwords) and opens a connection session; every API call after it carries that session's token, and the session is closed at logout or disconnect (#1586). A password signs in only an account without 2FA and out of setup; an account with 2FA uses app passwords. Over SMTP, only a password session may send as another account it holds `mail:send` on; an app password sends as its own address only.

**IMAP search days.** Every timestamp is stored in UTC, and IMAP gives a client no way to say which zone its dates are in. So `SEARCH` and `UID SEARCH` `ON`, `BEFORE` and `SINCE` compare each message's calendar day in the account's own time zone, an IANA name read and set at `GET` and `PUT /api/v1/accounts/{id}/time-zone`. With no zone set they use the UTC day. The gateway reads the setting for each such `SEARCH`, so a change reaches a connection that is already open. If the gateway cannot read the setting, the `SEARCH` answers `NO [UNAVAILABLE]` rather than comparing another zone's days. `SENTON`, `SENTBEFORE` and `SENTSINCE` are not affected: as RFC 3501 §6.4.4 says, they compare the date the message's `Date:` header writes, in its own offset. `INTERNALDATE` in `FETCH` is always rendered in UTC (`+0000`), whatever the account's zone. This setting is separate from the quiet-hours time zone. Webmail's account settings have a field for it, under the quiet-hours settings.

#### Outbound queue worker
At [internal/gateway/queue/worker.go](../internal/gateway/queue/worker.go). Polls `outbound_queue`, attempts delivery, parses SMTP errors via `SMTPError{Code, Enhanced, Message}` + `parseSMTPError()`, and:
- 5xx permanent failure → immediately generate RFC 3464 bounce DSN (multipart/report: text/plain human-readable + message/delivery-status + text/rfc822-headers), insert bounce into queue back to original sender
- 4xx temporary → increment attempts, retry with exponential backoff until `ExpiresAt`

SMTP to another server, or to a domain's relay, has a timer per step and none for the attempt as a whole (RFC 5321 §4.5.3.2): the greeting, EHLO, STARTTLS, MAIL and RCPT 5 minutes each, DATA 2, each 64 KiB block of the message 3, the final reply 10, QUIT 5. The RESTMAIL EHLO probe uses the same greeting, EHLO and QUIT timers. A stalled peer is dropped at that step's timeout and the message is retried. Six of them are settings, the `QUEUE_SMTP_*_TIMEOUT` variables in [§6.1](#61-core-env-vars). The RESTMAIL hop's HTTPS requests keep their size-aware budget (`INTERNAL_DELIVERY_FLOOR_RATE`).

The worker holding a `delivering` row refreshes its `last_attempt` once a minute until the attempt ends, so `last_attempt` on such a row is its last sign of life, not when the attempt began. A row with no refresh for the longest step plus 2 minutes, 12 minutes by default, was left by a worker that crashed, and another worker claims it again.


**Line ends over SMTP DATA.** SMTP carries CR and LF only together as CRLF (RFC 5321 §2.3.8). A message that holds a bare LF, a bare CR or CR CR LF is normalised when it is relayed over DATA, on the direct and the configured-relay route: each such line end becomes one CRLF. This runs before DKIM signing, so the signature matches what is sent, and before dot-stuffing, so `<LF>.<LF>`, `<CR>.<CR>` and their like are stuffed content and can't read as an end of data at a receiver. The queue row keeps the exact source, and RESTMAIL carries those exact octets.

A part that isn't text never has its line ends changed. When it holds anything DATA would change, it goes as base64: a part with a non-text type, one declared `binary`, or one holding a NUL. A text part goes as base64 too if CRLF would take a line of 999 octets over the 1000-octet limit (RFC 5321 §4.5.3.1.6); a line already over the limit goes as it is. The message still bounces with `5.6.3` when the part can't be converted: under `multipart/signed` or `multipart/encrypted`, in an encoding the server can't read, or when a header line would go over the limit. BDAT with BINARYMIME isn't used. A message another domain signed keeps that signature and isn't signed again; the rewrite may break it, as #1921 records.

#### RESTMAIL protocol upgrade
- Outbound worker probes the recipient domain's primary MX: the EHLO `RESTMAIL` keyword is only a hint, and any address it carries is ignored (#291).
- It then asks `GET https://<mx-host>/.well-known/restmail?domain=<domain>` where to deliver, always verifying the certificate against the MX host name (even in development), through the SSRF-guarded dialer, with no redirects and a 4 KiB answer cap. The answer `{"endpoint":"https://…/restmail"}` may name any host; it must be https with no credentials, query or fragment. The message goes to `POST <endpoint>/messages`, always verifying the final endpoint's certificate against its host name too. Neither HTTPS hop honours `QUEUE_TLS_INSECURE` or development mode. Both use system roots plus the operator/testbed CA from `TRUSTED_CA_CERT` (default `/certs/ca.crt`).
- No SMTP fallback (#291): once the upgrade is taken (a cached supported capability for the current primary MX, or an EHLO probe that found `RESTMAIL`) the queue row is pinned (`outbound_queue.transport = 'restmail'`) before the first attempt, and the message never goes by SMTP. A RESTMAIL failure is a failure: discovery or network errors and an HTTP 408, 425, 429, 3xx or 5xx defer it (retried as RESTMAIL on the normal schedule; a 503 is the receiver holding the message back, and its error code says why: `greylisted`, as its default inbound pipeline does for a first message, is retried on the greylisting schedule, first after about 7 minutes; `rate_limited` on the rate limit schedule, first after about 15 minutes; `deferred`, any other deferral, first after about 5); any other 4xx bounces it with the peer's answer in the DSN (413 as 5.3.4, else 5.0.0, classified by its text). A 404 or 410 from discovery is a verified "not hosted": a REST Mail server refusing the domain, bounced as 550 5.7.1. A delivery error never clears the capability cache. A pinned row skips the cache and the EHLO probe on every retry and goes straight to the current primary MX's verified discovery endpoint, so an expired or "unsupported" cache entry or an EHLO that drops the keyword (what a downgrade attack shows) cannot send it by SMTP; an enforce-mode MTA-STS policy that no longer names the MX, or DANE now covering the domain, defers it instead. There is no option to allow SMTP. Not changed: an enforce-mode policy that does not name the MX declines the upgrade before it is taken (SMTP), REQUIRETLS and DANE-covered domains go by SMTP alone, and a peer never identified as RESTMAIL gets SMTP.
- Capability cache table with atomic upserts (`Clauses(clause.OnConflict{...})`) to avoid races between concurrent probes. It records only whether the MX speaks REST; the endpoint is discovered on every delivery.

#### TLS / SNI
- Primary `TLS_CERT_PATH` / `TLS_KEY_PATH` and per-domain `TLS_CERT_DIR` pairs
  reload on new full TLS handshakes, checking files at most every five seconds
  per loaded pair. SMTP, IMAP, POP3, and internal mTLS use the shared
  [file loader](../internal/tlsfiles/loader.go). Symlink replacements are followed;
  directory notifications are optional. No restart or signal is required.
- A bad or half-written renewal logs an error and retains the last complete pair
  until a successful retry. Existing connections keep their negotiated identity.
  Internal CA trust pools still require a restart when trust anchors change.
- For standalone issuance, scheduling, publication permissions, and validation,
  follow the [Certbot integration guide](external-certificates.md).

#### PROXY protocol
Enabled via `PROXY_PROTOCOL_TRUSTED_CIDRS` (comma-separated). Uses pires/go-proxyproto. Trusted connections: parse header, rewrite `RemoteAddr` to real client IP. Untrusted or missing header: ignored. Safe in mixed environments. **SMTP gateway only** — the IMAP and POP3 gateways do not read PROXY headers. The header is read lazily on each connection's own goroutine (first read/write), not in the accept loop, so a slow proxy handshake cannot stall acceptance of other connections. See [docs/proxy-protocol.md](proxy-protocol.md) for HAProxy / nginx examples.

#### Connection limiter (`internal/gateway/connlimiter/`)
Per-IP + global atomic counters. Per-IP auth-failure window with exponential backoff ban. Defaults: `MaxPerIP=20`, `MaxGlobal=1000`, `AuthMaxFails=5`, `AuthBanWindow=10m`, `AuthBanDuration=30m`. Methods: `Accept(ip)`, `Release(ip)`, `RecordAuthFail(ip)`, `ResetAuth(ip)`, `IsBanned(ip)`. On SMTP, admission (peer-IP resolution + the limiter check) runs lazily on each connection's own goroutine via `limitedConn`, not in the accept loop; on IMAP/POP3 the same limiter is passed to the server libraries, which satisfy its structural `Limiter` interface. Auth handlers call it on success/failure.

Two-layer ban system: in-memory limiter (fast) + persistent `bans` table (durable). `bancheck.Wire()` attaches a DB-backed `BanChecker` function to the limiter. Admin API at `/api/v1/admin/bans` for manual management. Optional fail2ban sidecar watches gateway JSON logs for `"event":"smtp_auth_failed"` patterns and calls the ban API; enabled via the `security` compose profile. See [docs/fail2ban-setup.md](fail2ban-setup.md).

### 4.4 DNS providers

Pluggable `Provider` interface at [internal/dns/](../internal/dns/) with methods `EnsureRecords()`, `RemoveRecords()`, `VerifyRecords()`. Factory `NewProvider(name, opts...)` selects by `DNS_PROVIDER` env var.

| Provider | Value | Use case | Behavior |
|----------|-------|----------|----------|
| Manual | `manual` | Production with external DNS | Logs required records; no auto-apply |
| Dnsmasq | `dnsmasq` (default) | Development testbed | Writes to dnsmasq config file (`address=`, `mx-host=`, `txt-record=`, `srv-host=`) |
| ExternalDNS | `externaldns` | Kubernetes with external-dns controller | Writes `DNSEndpoint` YAMLs to `/etc/externaldns/`; verify does live lookups |

`RequiredRecords(domain, ip)` generates the standard 4-record set: A, MX, TXT (SPF), TXT (DMARC). Custom providers implement the interface and register in the factory. See [docs/dns-providers.md](dns-providers.md).

### 4.5 Diagnostic tool: Instant Mail Check

Now lives at [`rest-mail/instantmailcheck`](https://github.com/rest-mail/instantmailcheck) — extracted 2026-04-28 because the tool is publicly useful beyond this project. Install via `brew install antimatter-studios/tap/instantmailcheck` or `go install github.com/rest-mail/instantmailcheck@latest`. Zero dependency on RESTMAIL API/DB — can audit any mail server. Raw TCP implementations of SMTP/IMAP/POP3 (not library-based) to control exact response codes and support intentional protocol misuse (e.g. SMTP smuggling tests). Uses `miekg/dns` for advanced DNS queries (TLSA, CAA, DNSSEC AD flag) that stdlib `net.Resolver` can't handle.

#### Tiers
- **Tier 1 (public probe)** — no credentials. 19 DNS checks (MX, SPF, DKIM with common selectors or `--dkim-selector`, DMARC, MTA-STS, TLS-RPT, PTR, DANE/TLSA, DNSSEC, CAA, BIMI, Forward-Confirmed rDNS, IPv6 readiness, client autoconfig), SMTP banner/STARTTLS/cert/submission/SMTPS/extensions, IMAPS/POP3S cert, open relay test, banner info leak, VRFY/EXPN, plaintext ports (110/143), TLS minimum version, self-signed cert, plaintext AUTH, auth mechanisms, DNSBL (12 major lists), domain blacklist (Spamhaus DBL, SURBL, URIBL).
- **Tier 2 (`--send-to`)** — unauthenticated SMTP delivery test via port 25.
- **Tier 3 (`--user` + `--pass`)** — password strength, IMAP capabilities / IDLE / quota (GETQUOTAROOT INBOX), IMAP + POP3 login, authenticated SMTP send (587), email round-trip (send + fetch + verify intact), header analysis (Authentication-Results, Received chain, DKIM sig, SPF alignment, spam score, ARC).
- **Tier 4 (`--security-audit`)** — user enumeration via RCPT TO and VRFY, brute-force protection (3 rapid bad AUTH), SMTP smuggling (CVE-2023-51766), connection rate limiting.

#### Scoring & exit codes
- Weighted checks: critical (10 pts) — open relay, blacklists, SPF, DKIM, DMARC, SMTP TLS cert, round-trip; important (5–8 pts) — STARTTLS, submission, PTR, DANE; nice-to-have (1–3 pts) — POP3S, PIPELINING, BIMI.
- Score = sum(passing weights) / sum(all weights) × 100. Warn = 50 % credit, Fail/Skip/Error = 0 %.
- Exit codes: `0` = pass, `1` = invalid args, `2` = score below `--threshold` (default 50 %).

#### Usage
```bash
./instantmailcheck example.com                                 # Tier 1
./instantmailcheck example.com --dkim-selector default
./instantmailcheck example.com --send-to test@example.com      # Tier 2
./instantmailcheck example.com --user x@example.com --pass s --send-to x@example.com --security-audit -v
./instantmailcheck example.com --json
./instantmailcheck example.com --markdown --output report.md
./instantmailcheck example.com --checks dns                    # filter category (dns|smtp|tls|imap|pop3|security|reputation|headers|roundtrip)
./instantmailcheck example.com --threshold 80                  # default 50
```

Install via Homebrew, Go, or pre-built binary — see https://github.com/rest-mail/instantmailcheck. The complete reference (architecture, every check explained, scoring table, CI integration) lives in that repo's README.

### 4.6 Webmail (React / Vite / Tailwind / shadcn)

Located at [webmail/](../webmail/). Features: rich text editor, contacts, drafts, threads, attachments, SSE live updates, vacation settings, send later. Send later, beside Send in compose, takes a date and time in the person's own time zone and sends it as UTC `scheduled_at`; the API refuses a time under a minute ahead or over a year ahead, and compose shows that refusal under the picker. The **scheduled** view lists the account's waiting messages (`GET /api/v1/messages/scheduled`) with their send times in the person's zone, and cancels one after a confirmation (`DELETE /api/v1/messages/scheduled/{id}`): a cancelled message is not sent and is not kept as a draft. One already being sent cannot be cancelled. Served on `:3000` (production build) or `:3001` (Vite HMR dev).

Deployed by the Helm chart at `webmail.<domain>` (`webmail.*` in [helm/restmail/values.yaml](../helm/restmail/values.yaml)), whose Ingress also sends `/api` to the API: the app calls the API at the root-relative `/api/v1` on its own origin, which its CSP (`connect-src 'self'`) and `SameSite=Strict` cookies require. The image (`ghcr.io/rest-mail/webmail`) takes the path it is served under when it starts (`NGINX_BASE_PATH`, default `/`) and names it in the page's `<base>`; the chart serves it at `/`.

#### SSE reconnect strategy
[webmail/src/hooks/useSSE.ts](../webmail/src/hooks/useSSE.ts) — manual reconnect with exponential backoff (1 s → 2× → 30 s max, reset on successful open). Events handled: `message.new`, `message.updated`, `message.deleted`, `message_sent`, `folder.updated`.

### 4.7 Admin UI (React / TanStack Router / Zustand / Tailwind v4)

Located at [admin/](../admin/). Served on `:3002` or through `/admin` on the reverse proxy.

Deployed by the Helm chart at `admin.<domain>` (`admin.*` in [helm/restmail/values.yaml](../helm/restmail/values.yaml)), with `/api` to the API on the same host, exactly as the webmail is (§4.6). The image (`ghcr.io/rest-mail/admin`) takes its path from `NGINX_BASE_PATH` when it starts and names it in the page's `<base>`, which is where the router reads its basepath; the chart serves it at `/`. Restricting `admin.` by source address is left to the ingress controller, through `admin.ingress.annotations`.

#### Tech stack (actual, not as PLAN.md originally described)
- TanStack Router (React 19), not TanStack Start
- Swiss Clean Design System, not shadcn/ui
- Zustand as primary state store; TanStack Query for fetch/cache invalidation
- React Hook Form + Zod validation
- Axios client with JWT refresh interceptor

#### Structure
```
admin/src/
├── routes/
│   ├── __root.tsx, index.tsx, login.tsx
│   ├── dashboard/index.tsx
│   ├── domains/{index,$id,new}.tsx
│   ├── mailboxes/{index,$id,new}.tsx
│   ├── aliases/{index,$id,new}.tsx
│   ├── queue/{index,$id}.tsx
│   ├── pipelines/{index,$id,new,logs}.tsx
│   ├── custom-filters/{index,$id,new}.tsx
│   ├── grants/index.tsx
│   ├── settings/{index,dkim,certificates,bans,tls-reports,mta-sts}.tsx
│   └── messages/$id/...
├── components/  (dashboard, domains, layout, mailboxes, pipelines, queue)
├── lib/
│   ├── api.ts   (axios client + per-resource calls)
│   └── stores/  (authStore, domainStore, mailboxStore, aliasStore, queueStore,
│                 pipelineStore, customFilterStore, filterRegistryStore,
│                 grantStore, dkimStore, certificateStore, banStore,
│                 tlsReportStore, mtastsStore, dashboardStore, analyticsStore,
│                 uiStore)
├── main.tsx, router.tsx, routeTree.gen.ts
└── styles.css
```

#### Implemented features
- **Dashboard** — metric cards (domains, mailboxes, queue counts), Recharts 3.7.0 installed. *Partial: volume chart + recent activity feed need real data integration.*
- **Domains** — full CRUD. *Partial: DNS status check component is template-only.*
- **Mailboxes** — the accounts: list, filter by domain, search, last login; a new one is made through `POST /api/v1/accounts` (the admin owns it), with or without a password. *Partial: quota visualization basic, bulk ops not implemented.*
- **Grants** — who holds which role at which scope; grant and remove roles (needs `users:write` and a 2FA session).
- **Queue** — complete (Stage 4, see §2 Changelog).

#### RBAC hook
`useCapabilities()` returns `hasCapability(cap)` and `hasAnyCapability([caps])`. Pattern: `{canCreate && <Button>New Domain</Button>}`. Superadmin `*` bypass. Server-side enforcement is authoritative.

### 4.8 Console admin tool

Terminal UI built with bubbletea at [cmd/console/main.go](../cmd/console/main.go). Features: inbox viewer, search, compose, live status, RBAC-aware capability display. Signs in by address: the seeded admin account (`admin@<domain>` / `admin123!@`, superadmin), set with `RESTMAIL_ADMIN_ADDRESS` and `RESTMAIL_ADMIN_PASSWORD`. Build: `chore build:console` (auto-detects platform) or `chore build:console:all`. Run: `chore run:console` (runs inside the api container).

Released as **`restmail`** on every SemVer tag (`v1.2.3`) by [release-cli.yml](../.github/workflows/release-cli.yml) and [.goreleaser.yaml](../.goreleaser.yaml): macOS and Linux binaries on the GitHub Release, each with a build-provenance attestation.

```sh
brew install antimatter-studios/tap/restmail
restmail version
```

That tap **pulls**: a person runs its sync, which reads this project's public releases, computes each archive's own sha256 and checks its attestation, then writes a branch for a person to open and merge. Nothing in this repository can push a formula, so no token here can change what `brew install` gives anybody. Check an archive yourself with `gh attestation verify restmail_1.2.3_darwin_arm64.tar.gz --repo rest-mail/rest-mail-server`.

**One tag releases the product.** `v1.2.3` publishes every server image as `ghcr.io/rest-mail/<component>:1.2.3` (docker.yml) and the CLI (release-cli.yml), so they always match. Set the chart's `appVersion` to `1.2.3` in a pull request first, then tag its merge commit: `git tag v1.2.3 <commit> && git push origin v1.2.3`.

### 4.9 Metrics & monitoring

Prometheus metrics at `/metrics`. Grafana dashboards under [monitoring/](../monitoring/). Enable with `chore monitoring:up` (Prometheus at `:9090`, Grafana at `:3001`, postgres-exporter and node-exporter included).

**Alert rules.** [helm/restmail/files/alerting-rules.yml](../helm/restmail/files/alerting-rules.yml) is the one copy of REST Mail's Prometheus alerts. The compose stack's Prometheus loads it (`chore monitoring:up`), and the chart's `PrometheusRule` (`metrics.prometheusRule.enabled=true`, off by default; needs the Prometheus Operator CRD) reads the same file, so the two cannot drift. The chart carries every group except `restmail-disk-node`:

| Group | Alerts | Compose | Chart |
| --- | --- | --- | --- |
| `restmail-alerts` | queue backlog, age, errors, saturated and stalled workers; certificate expiry and missing certificates; auth failures; HTTP errors and latency; database connection errors and pool saturation; pipeline filter errors; SMTP/IMAP connections stopped; DNSBL listing, provider and staleness | yes | yes |
| `restmail-disk-node` | `DiskSpaceLow`, `DiskSpaceCritical` (node-exporter) | yes | no |
| `restmail-disk-pvc` | `PVCSpaceLow`, `PVCSpaceCritical` (kubelet volume stats) | no series | yes |
| `restmail-dkim` | `DKIMKeyOverdue`, `DKIMPublicationStuck` | yes | yes |

The chart's render test checks its rendered groups equal the file's, rule for rule.

**Queue saturation, held destinations and backlog.** The SMTP gateway splits the outbound mail due now by what stands between it and a worker. `restmail_queue_waiting_for_worker` counts what a worker could send now (its destination has a place free under `QUEUE_MAX_PER_DESTINATION`), and `restmail_queue_waiting_for_worker_oldest_seconds` is how long the longest-waiting of it has been due. `restmail_queue_held_by_destination` counts mail held back because its destination already has `QUEUE_MAX_PER_DESTINATION` messages in flight. `QueueWorkersSaturated` fires when mail a worker could send has waited more than 5 minutes for one, so held mail never fires it. `QueueBacklogHigh` reads `restmail_queue_size` less the held mail, so a destination held back by the limit does not read as a backlog. `restmail_queue_due` still counts held mail and is not an alert's backlog measure. The runbook [Mail is queuing but not delivering](runbooks/mail-queuing-not-delivering.md#saturated-held-back-or-a-backlog) says how to tell the three apart and what to do about each.

**Delivery by IP version.** `restmail_outbound_smtp_attempts_total` counts attempts to deliver directly to an MX, labelled `ip_version` (`4` or `6`) and `result`: `delivered`, `deferred` (the MX answered 4xx), `rejected` (5xx) or `failed` (the connection broke, or the reply was not a verdict). The label is the version of the connection that was used, so compare the two to see whether receivers treat one more harshly; Grafana's *Direct SMTP Attempts by IP Version* panel plots them. One message tried at two MX hosts is two attempts. Not counted: a connection that never opened (it has no version), a message REST Mail itself declined to send over the connection, relay and RESTMAIL HTTPS deliveries. No alert reads it.

**TCP dials to MX hosts.** `restmail_outbound_mx_dial_attempts_total` counts each TCP dial to a resolved MX address for SMTP delivery or a RESTMAIL capability probe. `family` is `ipv4` or `ipv6`. `outcome` is `connected`, `refused`, `timeout`, `unreachable`, or `other`. `other` includes dials canceled when a fallback connection succeeds and addresses rejected by the outbound guard. An unreachable IPv6 dial followed by a successful IPv4 dial adds one to each series. The two labels produce ten series per worker process.

**Disk space.** The `restmail-disk-node` and `restmail-disk-pvc` groups warn when a volume REST Mail writes is over 80% full for 30 minutes (`DiskSpaceLow`, `PVCSpaceLow`) and pages when it is over 90% full for 5 minutes (`DiskSpaceCritical`, `PVCSpaceCritical`). A full database volume stops every write, so mail is refused. The limits are a share of the volume rather than a number of GB, so one rule fits a certificate volume of a few MB and a 50Gi Garage volume; at 90% the chart's default 20Gi database has about 2Gi left. The dashboard's Disk row shows the same numbers.

- **Compose stack:** `chore monitoring:up` starts node-exporter (pinned by digest, filesystem collector only), which mounts the database (`<project>-postgres-data`), attachment (`<project>-attachments`, `<project>-garage-data`) and certificate (`<project>-api-certs`) volumes read-only under `/volumes/<name>`. Prometheus scrapes it as job `node`. A volume that does not exist yet is skipped; restart node-exporter (`chore monitoring:node-exporter:up`) after creating it. Docker volumes share the host's filesystem, so on one host these read the same disk.
- **Kubernetes:** `PVCSpaceLow` and `PVCSpaceCritical` read kubelet's `kubelet_volume_stats_*` for the chart's PVCs: `<release>-postgres-data`, `<release>-api-attachments` and Garage's `data-<release>-garage-N`. They need the cluster's Prometheus to scrape kubelet, which kube-prometheus-stack does by default. The chart's `PrometheusRule` carries them. On Kubernetes the certificates live in Secrets and the database, not on a volume.

### 4.10 E2E test suite

13-stage test suite under [tests/e2e/](../tests/e2e/) covering infrastructure through cross-domain round-trip delivery. Run with `chore test:e2e` (requires stack up). `chore test:all` combines unit + integration + e2e.

`chore test:limits` restarts the API, so that its in-memory buckets are fresh, and spends every limit the served description declares: the sign-in, owner, TLS-RPT and pipeline preview throttles, refused API keys and gateway session passwords, recovery failures, sends per account, recipients per message, event streams per account, page sizes and body caps. Each must answer as declared, come back after `Retry-After`, and leave the other buckets alone. CI runs it after the contract phases.

---

## 5. Outstanding Work

> **Status note (2026-07 refresh):** much of the admin UI described below as outstanding has since been built. `admin/src/routes/` and `admin/src/lib/stores/` now ship pages and stores for aliases, pipelines, custom filters, grants (RBAC), and every settings subsection (DKIM, certificates, IP bans, TLS-RPT, MTA-STS), and the grants backend has landed (§5.1). The per-stage detail below is retained as historical planning context; each item still needs verification against the code before being treated as fully done.

### 5.1 Critical blockers

None outstanding. The former blocker — RBAC management — has landed as grants on accounts. The handler is at [internal/api/handlers/grants.go](../internal/api/handlers/grants.go), with routes registered in [internal/api/routes.go](../internal/api/routes.go):
```
GET    /api/v1/admin/roles
GET    /api/v1/admin/capabilities
GET    /api/v1/admin/grants
POST   /api/v1/admin/grants
DELETE /api/v1/admin/grants/{id}
```

Routes are capability-gated with a `needs(...)` helper against the taxonomy in [internal/api/middleware/capabilities.go](../internal/api/middleware/capabilities.go) — `users:read`, `users:write`, `users:delete`, plus the wildcard `*`. The matching admin UI ships at `admin/src/routes/grants/`.

### 5.2 High-priority next

#### Stage 5 — Pipelines & Filters UI (frontend only; backend ready)
Backend APIs already work. Need:
- Stores: `pipelineStore`, `customFilterStore`, `filterRegistryStore` (static metadata for the 23 built-ins)
- Routes: `/pipelines/{,new,$id,$id/test,logs}`, `/custom-filters/{,new,$id,$id/test}`
- Visual filter builder (drag-drop) using `@dnd-kit/core` + `@dnd-kit/sortable`
- Code editor for JS filters using `@monaco-editor/react`
- Test panel with sample-email builder
- Logs viewer with filtering + pagination

Phased plan (7 days): Day 1 stores → Days 2–3 3-panel editor → Day 3 drag-drop → Day 4 Monaco → Day 5 test UI → Day 6 logs → Day 7 polish.

#### Stage 2 — DNS status component
- Backend: new endpoint `GET /api/v1/admin/domains/{id}/dns` with real-time lookups (MX, SPF, DKIM, DMARC, MTA-STS), 5 s timeout, status per record (valid / invalid / missing)
- Frontend: `DomainDNS.tsx` component — record table, status badges, refresh button, last-checked timestamp; integrate into `/domains/$id.tsx`
- Dashboard auto-refresh (30 s polling + Visibility API)
- Message-volume chart real data integration
- Recent-activity feed via activity-logs API

#### Stage 3 — Alias management + mailbox polish
- Entirely missing on frontend: `aliasStore`, routes `/aliases/{index,new,$id}`
- Backend alias endpoints already functional (verify at `/api/v1/admin/aliases`)
- Mailbox detail: `QuotaBreakdown.tsx` (stacked bar: attachments / body / metadata), `PasswordStrength.tsx`
- `BulkImport.tsx` (CSV mailbox import), `BulkQuotaUpdate.tsx`
- Backend: `Preload("QuotaUsage")` in mailbox list/get handlers

#### Stage 7 — Settings (5 subsections; frontend only)
All subsections share the pattern: new Zustand store + route + form.

1. **DKIM** (`/settings/dkim`) — `dkimStore.ts`; list per domain, create/update keys, view public key for DNS, delete. Client-side RSA generation via Web Crypto API or node-forge.
2. **Certificates** (`/settings/certificates`) — `certificateStore.ts`; upload PEM, `getDaysUntilExpiry()` + `getExpiryStatus()` (red < 7 d, orange < 30 d, green ≥ 30 d), delete.
3. **IP bans** (`/settings/bans`) — `banStore.ts`; add ban with duration parser (`"24h"`, `"7d"` → Go duration), filter by protocol + active flag, gray out expired.
4. **TLS-RPT reports** (`/settings/tls-reports`) — `tlsReportStore.ts`; filter by domain/org, expand to see `failure_details` JSONB.
5. **MTA-STS** (`/settings/mta-sts`) — `mtastsStore.ts`; domain selector, mode (none / testing / enforce), MX hosts, max-age presets (1d/7d/30d), `generatePolicyPreview()` for `.well-known/mta-sts.txt`.

**Received DMARC aggregate reports:** keep the published DNS record's
`rua=mailto:postmaster@<domain>` and ensure that address can receive mail.
Creating a domain now creates that ordinary account in the same transaction as
the domain and its default pipelines. It is active and has the domain's default
quota (1 GiB unless specified; an explicit zero is unlimited), its normal receive
grant and quota-usage row, no password or other credential, and no owning account
(`OwnerID` is unset). As with an ordinary account creation, the creator receives
the owner grant; existing administrator grants continue to apply. No special
plan-limit exemption or additional reader is introduced. An administrator can
install credentials using the normal account-management flow. A fresh bootstrap
install also provisions postmaster for its new domain; an explicitly chosen
postmaster bootstrap administrator keeps the normal bootstrap credentials instead.
Restarting does not backfill existing domains or restore removed receive grants.

To replace the account with an alias, first create an active
`postmaster@<domain>` alias pointing at a receiving mailbox or external address,
then delete the postmaster account. Exact accounts take precedence, so disabling
the account is not a replacement: it still shadows the alias. Deleting or
disabling the last receiving address, breaking its alias chain, or removing its
last effective receive grant returns HTTP **409** with error code
`postmaster_required`; the change and its side effects are rolled back. Shared
grant-change locking serializes competing replacements. Creating a non-receiving
account cannot shadow an alias in the last working postmaster route. A domain can only be
activated once this address is configured, in addition to its valid certificate.

Domain deletion still refuses accounts or aliases, except for the automatically
provisioned postmaster when it holds no mail (including trashed mail) and has no
credentials of any kind. That empty postmaster, the domain and their live
configuration are archived in the same transaction rather than permanently
discarded. Historical reports and audit entries retain their original identities.
Deleting postmaster on its own still returns `409 postmaster_required`.

`POST /api/v1/admin/domains/{id}/restore` restores the archived domain and its
postmaster with their original IDs, configuration, quota and receive grant. It
requires installation-wide `domains:write` and a human two-factor session, and
restores grants only within that administrator's current authority. Eligible
grants need a new activation. A new live domain using the retired name blocks
restoration with `409 domain_exists`; failed restores leave the archive intact.

This supersedes the statement "REST Mail does not make it for you" in the
customer-guide work in PR #1712; that branch is not changed by this implementation.
The inbound `dmarc_reports_received` step reads `application/gzip`,
`application/zip` and `text/xml` attachments containing RFC 7489 or RFC 9990
`feedback` documents. It runs after required authentication and before attachment
extraction, including for domains with stored pipelines that omit, disable or
misplace it. Stored pipeline rows are not rewritten.

Only a trusted pipeline DMARC `pass` for the message's From domain permits
storage. `reporter` is that authenticated domain; `reporting_org` is the report's
bounded, untrusted organization name, not an identity assertion. The report's
published-policy domain must be hosted here and its postmaster address must be
an envelope recipient. No HTTP report intake is provided.
For a local alias, the pipeline keeps the original SMTP envelope recipient while
storing the mail in the resolved destination mailbox. A parsed report is still
delivered as ordinary mail, for both account and alias addresses (#730).

The compressed attachment budget per message is 512 KiB, with at most ten report
attachments. Each attachment may inflate to at most 512 KiB in total, including
all entries of a zip archive; an archive has at most ten entries. There are at
most 100 report rows per attachment, ten authentication results or override
reasons per row, and bounded strings and XML nesting. XML directives, including
DTDs and external entities, are refused. These security limits are not operator
knobs. Invalid, unauthenticated, duplicate or oversized reports do not prevent
normal mail delivery to postmaster; alignment, parser and storage failures are logged.

An additive migration creates `dmarc_reports_received`. A unique database index
on `(reporter, report_id)` discards retransmissions, rather than replacing the
first received report, including when the duplicate names another policy domain.
The original mail is still delivered on every attempt.

`GET /api/v1/admin/dmarc-reports` lists typed reports with optional `domain_id`
and case-insensitive `reporter` substring filters. Literal SQL wildcard characters
are escaped. Pagination follows the TLS report list: `limit` defaults to 50,
has a maximum of 200, and `offset` defaults to zero. Responses include the filtered
total and `has_more`. `GET /api/v1/admin/dmarc-reports/{id}` reads one report,
including its policy, source counts, evaluated disposition and authentication
results. Both require `domains:read`: domain-scoped administrators see only
their domains, while installation-wide readers need `*`. Another domain's
filter gives an empty list, and another domain's report ID gives the same 404
as a missing report. A mailbox-only scope is insufficient. The mobile report
screen is not part of this server implementation.

Estimated effort: 4–5 days.

#### Stage 8 — Polish & testing (10–14 days)
- Global `ErrorBoundary.tsx`, `parseApiError` utility, form-error mapping
- Skeleton components (`Skeleton`, `TableSkeleton`, `CardSkeleton`, `FormSkeleton`); button-loading states; optimistic updates
- Zod schemas for every form; integrate with React Hook Form via `zodResolver`
- Global toast system: `useToastStore` + `ToastContainer` + animations (currently only local to admin queue page)
- Responsive (sm/md/lg/xl breakpoints); test iPhone SE, iPad, 1920px
- WCAG 2.1 AA accessibility audit (semantic HTML, heading hierarchy, ARIA labels, focus management, 4.5:1 contrast, keyboard nav)
- Playwright E2E: `playwright.config.ts`, auth/domain/mailbox/queue/grant specs, fixtures, setup/teardown
- Performance: bundle < 500 KB gzipped, route-based code splitting (TanStack Router), `React.lazy` + Suspense, image optimization (AVIF + srcSet), Web Vitals tracking
- Security: CSP headers, DOMPurify if needed, CSRF token in header, 429 handling, secure-cookie settings
- Documentation: `USER_GUIDE.md`, `API_INTEGRATION.md`, `DEPLOYMENT.md`

### 5.3 Feb-2026 plan items — status uncertain, need code verification before treating as "done"

The following were drafted as design + implementation plans on 2026-02-17 and 2026-02-18. Some may have landed since; a few are probably still backlog. Each should be verified in code before being moved to §4.

#### 2026-02-17 bugfixes — 7 integration gaps
1. Pipeline execution in `DeliverMessage` (before DB insert) — [internal/api/handlers/messages.go](../internal/api/handlers/messages.go), [internal/api/routes.go](../internal/api/routes.go)
2. Explicit registration of DB-backed filters in `routes.go`
3. SMTP outbound queue writes in gateway — [internal/gateway/smtp/](../internal/gateway/smtp/)
4. `SendMessage` completion — serialize MIME, populate `RawMessage` + `MessageID` on queue entry
5. IMAP EXPUNGE (descending sequence, RFC 3501 compliant)
6. IMAP CREATE validation
7. IMAP SEARCH (ALL/UNSEEN/SEEN/FLAGGED/UNFLAGGED/FROM/TO/SUBJECT/SINCE/BEFORE/ON/UID sets, NOT/OR combinators)

#### 2026-02-17 endpoint wiring — 5 tasks
1. Wire existing attachment handlers (`GET /attachments/:id`, `GET /messages/:id/attachments`)
2. Contacts CRUD routes (6 endpoints)
3. Draft save / update / send (reuse `Message` model with `is_draft` flag; add `resolveSenderMailbox` helper)
4. Thread retrieval endpoint (`WHERE thread_id = ?`)
5. SSE `message_updated`, `message_deleted` event publishing

#### Batch 2 — attachments, quota, connlimiter, fail2ban (13 tasks)
- Attachment ownership check — JOIN `attachments → messages → mailboxes`, compare `mailbox.account_id`; return **404** (not 403) to avoid leaking existence. Both `GetAttachment` and `ListAttachments`.
- Checksum dedup — `SELECT storage_ref FROM attachments WHERE checksum = ? AND storage_type = ?`; add `idx_attachments_checksum`.
- Quota accounting — include attachment bytes in `quota_used_bytes`; `GREATEST(quota_used_bytes - ?, 0)` on delete to prevent underflow; check before `DeliverMessage` (422 if full); skip Sent folder on SendMessage quota overflow.
- Connection limiter package at `internal/gateway/connlimiter/` — structure exists in plan, verify in code.
- fail2ban sidecar — `docker/fail2ban/` Dockerfile + `jail.local` (3 jails) + filter.d regexes. Activated via `profile: security`.
- E2E tests — `stage3_gateway_inbound_test.go`, `stage4_gateway_outbound_test.go`: `TestIMAPGetQuota`, `TestAttachmentDownload`, `TestQuotaEnforcement`.

#### Batch 3 — contacts, vacation, queue bulk, SSE (8 tasks)
- Contact auto-populate on `SendMessage` via `FirstOrCreate` with unique `(mailbox_id, email)` index, `source="sent"`, `trust_level="auto"`.
- `VacationConfig` model migration — move from handler to [internal/db/models/pipeline.go](../internal/db/models/pipeline.go), add to central AutoMigrate.
- Vacation handler ownership check — `resolveMailboxID()` via `middleware.GetClaims()` on Get/Set/Disable.
- Vacation filter rewrite — read DB; queue actual reply via `outbound_queue` with RFC 3834 headers.
- Queue bulk ops — `POST /admin/queue/{bulk-retry,bulk-bounce}`, `DELETE /admin/queue/bulk-delete`; `bulkQueueRequest{ids[], filter{status, domain}}`; max 1000 IDs; `buildBulkQuery()` helper.
- SSE event IDs + ring buffer — per-mailbox counter, 64-event ring buffer, `SubscribeWithReplay()` reads `Last-Event-ID`.
- React SSE reconnect with exponential backoff — already in [webmail/src/hooks/useSSE.ts](../webmail/src/hooks/useSSE.ts); verify wiring.
- SSE `message_sent` event handler in [webmail/src/App.tsx](../webmail/src/App.tsx).

#### Critical Items — 9 integration fixes (14 tasks)
- `SMTPError` type + `parseSMTPError()` + `IsPermanent()` for 5xx-immediate bounce logic.
- RFC 3464 bounce generation (multipart/report with text/plain + message/delivery-status + text/rfc822-headers).
- `Clauses(clause.OnConflict{...})` atomic upsert for RESTMAIL capability cache.
- SMTP queue `ExpiresAt` + `MaxRetries` population in `handleDATA`.
- SMTP reply-code mapping: APIError 403 → 550, 503 → 451, else 451.
- `parseRawMessage()` extracts `To`, `Cc`, `InReplyTo`, `References` (space-split) plus `extractEmailFromHeader()` helper.
- SNI hot reload via fsnotify — `StartWatching()`/`Stop()`/`Invalidate()` on [internal/gateway/tlsutil/sni.go](../internal/gateway/tlsutil/sni.go).
- SSE `message_sent` after send; `folder_update` with unread_count after delivery/move.
- Draft `InReplyTo`/`References` propagation into `SendDraft`.
- Sent-message `threadID` = `InReplyTo` (or own MessageID); delivered-message thread root = first `References` entry, fallback to `InReplyTo`, fallback to own ID.
- Attachment DB rows — iterate `FinalEmail.Attachments` + `.Inline` after pipeline runs; create `models.Attachment` for each with storage_type / storage_ref / checksum.
- JS filter sidecar: replace `vm2` (CVE-heavy) with `vm.runInNewContext`, whitelist safe globals, `--max-old-space-size=64`.

#### Webmail themes + settings (9 tasks)
- Six palette classes in [webmail/src/index.css](../webmail/src/index.css): `dawn`, `linen`, `slate`, `dusk`, `midnight`, `forest` using `oklch()` variables.
- Theme type expanded in [webmail/src/stores/uiStore.ts](../webmail/src/stores/uiStore.ts) with `applyTheme()` that strips other classes + adds `.dark` for dark themes.
- New `settingsStore` — reading pane (`bottom` default / `right` / `off`), density (`comfortable` default / `compact`), auto-save drafts, desktop notifications, new-mail sound; persist to localStorage.
- TopBar rewrite — avatar + ChevronDown trigger, theme submenu grouped Light / Mid / Dark with swatch chips, Settings menu item.
- Sidebar gear icon on hover — click → `setSelectedAccountId` + `setView('accountSettings')`.
- `SettingsView` — 3 tabs (General / Accounts / Notifications).
- `AccountSettingsView` — 3 tabs (Details / Vacation / Danger Zone). Danger Zone disabled for primary account.
- `App.tsx` — new views `settings`, `accountSettings`; pass `readingPane`/`density` down to `MailView`.
- Density variant in `MessageList` (conditional row-padding class).

### 5.4 Future / deferred

#### Backup & restore — shipped as `chore backup:*`
The first slice exists (PR #332, `tasks/backup.yml` and `tasks/lifecycle/backup.sh`; guide in [installing.md](installing.md#backups), design in [design/install-flow.md](design/install-flow.md)). It runs against a Helm/Pulumi install through `kubectl`, and writes **one tar file**: a `manifest.json` saying what it holds and what it does not, plus the parts asked for.

| Command | What it takes |
| --- | --- |
| `chore backup:create --to DIR` | the database, the master key and the install's facts — everything except the attachments |
| `chore backup:database` | the database alone |
| `chore backup:keys` | the master key alone |
| `chore backup:attachments` | the attachments volume alone — streamed through the cluster, so it can be large |
| `chore backup:restore --from FILE` | puts a backup back into an install (below) |

All take `--name` (Helm release, default `restmail`) and `--namespace` (default `rest-mail`); the `backup:*` creators also take `--to`.

**What is captured**
- `database.dump` — `pg_dump -Fc` of the chart's embedded Postgres: mail metadata, accounts, filters, the queue, and the encrypted DKIM and ACME keys. If the database is not the chart's own Postgres, the part is skipped and the manifest says why: back it up where it runs.
- `keys.json` — `MASTER_KEY`, read from the Secret the API uses. **Critical:** without it the restored DKIM keys, ACME certificate keys and every admin's authenticator secret are unreadable — the server could not sign outbound mail or renew its certificate, and no admin would get past 2FA.
- `facts.json` — release name, namespace, chart version and the release's Helm values, with the bootstrap admin password, JWT secret, master key and Postgres password removed: what you need to deploy again before you can restore into it.
- `attachments.tar` — only from `backup:attachments`. `backup:create` measures the volume and names it in the manifest as "not in it", with its size and the command that takes it.

**What is not captured**
- The attachments, unless you ran `backup:attachments` too (a database restored without them gives working mail whose attachments are gone).
- The JWT secret, on purpose: losing it only signs everyone out, and restoring it would have the new server honour sessions minted before whatever went wrong.
- Anything else in the cluster: only the embedded Postgres and the attachments volume are read, so other Secrets (such as the internal mTLS certificates) are not in it.
- Anything outside the cluster: DNS records and your Pulumi stack. Helm values appear only as filtered in `facts.json`.

**The tar is a secret.** It contains the master key, so treat the file like a password: `chmod 600` is applied for you, and there is **no default destination** — pass `--to`, or record a place once on the release (`--set backupTarget=DIR`). It refuses a destination inside a git working tree that does not ignore it. The owner decided the tar is itself the secret, rather than encrypting it with a separate key: the original proposal in #145 was a key distinct from the master key, and that was not built. If you need encryption at rest, put the file in an encrypted store.

**Restoring**
```bash
chore backup:restore --from FILE
```
It reads the manifest and says what the file holds, what it lacks, and which release and cluster context it is about to overwrite. It warns if the database is there without the key, or without the attachments. Then it asks you to **type a code** it has just made up — the same guard as `data:destroy`, because a restore replaces what the server holds now and cannot be undone. `--i-mean-it` skips the code for a script that genuinely means to; with no terminal and no `--i-mean-it` it refuses. After the code it takes the server offline, puts back the master key (patched into the Secret), the database (`pg_restore --clean --if-exists`) and the attachments (extracted into the volume through a helper pod; files not in the backup are not removed), brings the server online and runs `chore server:verify`. If the server was offline before it stays offline. The target install must already exist: deploy from the facts in the backup first.

**Restore drills.** It isn't a backup until you've restored from it. Periodically restore the latest backup into a scratch install (or a throwaway namespace) and run `chore server:verify`: check that mail is there, attachments open, and an admin can sign in with their authenticator. Also check the file is somewhere that survives the loss of the cluster, and that the master key in it is the one you expect.

**Not built yet:** scheduled backups and retention, WAL archiving/pgBackRest for near-zero RPO, a restore-drill job, and backup monitoring alerts. Today a backup is taken when you run the command, and `chore upgrade:*` offers one if none is less than a day old.

#### Internationalized Email (EAI_PLAN.md)
Implemented in slices; issue #153 remains open.
- **IDN domains:** domain provisioning and outbound SMTP support IDNA conversion. Hosted domains retain the existing lowercase Punycode storage format; Unicode domain display/storage and the remaining DNS/protocol boundaries are unfinished.
- **SMTPUTF8:** inbound and submission advertise the capability and accept negotiated UTF-8 envelopes and top-level headers. Outbound delivery checks peer capabilities and refuses unsupported EAI delivery. MIME/header downgrading remains unfinished.
- **Internationalized DSNs (RFC 6533):** a bounce for a UTF-8 recipient reports it as `Final-Recipient: utf-8; …` (with `+`, `=`, `\` and spaces written as `\x{HEX}`) in a `message/global-delivery-status` part, and the report type is `global-delivery-status`. UTF-8 original headers are returned as `message/global-headers`. Each part is typed on its own; all-ASCII bounces keep the RFC 3464 types.
- **Hosted account identities:** `POST /api/v1/accounts` accepts UTF-8 local parts and Unicode domains, stores lowercase NFC local parts with Punycode domains, and checks permissions against that canonical domain. Linking, REST login, and protocol password/app-password sign-in accept equivalent Unicode/Punycode domains and NFC local parts. Existing exact account spellings retain precedence; a unique NFC-equivalent legacy account can be found without rewriting its address or grants. Ambiguous legacy equivalents are refused, and provisioning rejects new NFC-equivalent duplicates. This identity policy does not rewrite remote SMTP local parts or message headers.
- **Hosted recipients:** gateway and RESTMAIL recipient checks, address-based inbound delivery, and the recipient-check pipeline resolve the same NFC/IDNA mailbox identities. Exact legacy spellings retain precedence, inactive exact accounts do not redirect to active equivalents, and ambiguous legacy equivalents are refused. Quotas apply to the resolved mailbox; original message addresses and plus-address tags are preserved. RESTMAIL selects the hosted inbound pipeline for equivalent Unicode/Punycode domains. Legacy normalized fallback is scoped to the hosted domain.
- **Hosted senders:** SMTP submission accepts alternate Unicode/Punycode, case, and NFC spellings that resolve to the signed-in mailbox ID, including for app passwords. Distinct legacy accounts with NFC-equivalent names remain separate. Password sessions may also use a `mail:send` grant on another resolved hosted identity; app passwords remain scoped to their own mailbox. Submission records the message in the sender mailbox's Sent folder, including when every recipient is local, and bounces failed deliveries back to it. A mail app that also uploads its own copy with IMAP `APPEND` leaves one message in Sent: an `APPEND` to Sent whose `Message-ID` is on a message submission saved there in the last 5 minutes answers OK with that message's UID and stores nothing. The submitted spelling stays on the message and envelope.
- **REST API sends:** `POST /api/v1/messages/send`, sending a draft, and calendar replies deliver locally to a recipient (or organizer) that resolves to an active hosted mailbox through the same identity policy, instead of queueing it for outbound relay. Inactive exact accounts are not redirected to active equivalents. The submitted recipient spellings stay on the message.
- **RESTMAIL delivery auth:** sender-domain checks and DKIM alignment compare Unicode and Punycode spellings consistently, so alternate IDN spellings cannot bypass the hosted-domain spoofing gate.
- **Alias provisioning:** alias sources use lowercase NFC local parts and Punycode domains, matching hosted recipient checks across Unicode/Punycode and decomposed spellings. Display names are removed from the source identity and quoted local parts retain required quoting. Destination addresses keep their submitted spelling. Existing alias rows are not rewritten.
- **IMAP/POP3 header downgrade:** no client can enable UTF-8 on either gateway yet, so IMAP FETCH and POP3 RETR/TOP serve the top-level header block as ASCII (RFC 6857/6858): Subject/Comments/Keywords become encoded-words, an address field changes only what holds an 8-bit octet (names, group names and comments become encoded-words, IDN domains become A-labels, an address with a UTF-8 local part becomes an empty group named by its encoded original, and so does a whole group holding one); IMAP FETCH converts an encapsulated message's address fields, and any in a part header, by the same rules, so a forwarded message reads as the message itself would, Content-Type/Disposition parameters use RFC 2231, even when the stored value was unquoted or malformed, an 8-bit parameter name is spelled `%XX`, and any other non-ASCII field is renamed `Downgraded-<name>`. Headers that are already ASCII and all bodies are served byte for byte, with one exception on POP3: a top-level 8-bit boundary takes one 7-bit spelling in the Content-Type and on its delimiter lines, as IMAP FETCH sends it, so a client can split the parts, and `downgraded_size` counts that form. IMAP COPY keeps the stored original. POP3 RETR also sends every line ending in CRLF, adding one to a last line that has none, so `downgraded_size` and `pop3_utf8_size` count that form while `raw_size` and the stored message stay as they arrived; IMAP FETCH adds no line break. Reported sizes (RFC822.SIZE, POP3 STAT and LIST) count the octets sent, without POP3 dot-stuffing or the final terminator, and the IMAP ENVELOPE still reflects the stored message. Mail the server writes itself (a quarantine digest, a sending-limit notice, a test message, the Sent copy of a calendar reply) stores its source as any other message does. A row with no stored source is rebuilt from its fields when read, and reports `size_bytes`, which does not count that form: a draft, and a gateway or RESTMAIL delivery that sent no `raw_message`.
- **Legacy alias claims:** recipient-check and RESTMAIL plus-address fallback also recognize bare legacy sources with Unicode domains or decomposed local parts, scoped to the hosted domain. Equivalent aliases reserve the full recipient without rewriting rows; ambiguous destinations and lookup failures block delivery and fallback. Inactive aliases still reserve their address without delivering.
- **Aliases:** active aliases deliver to their single destination through SMTP and RESTMAIL. A hosted destination uses normal local delivery; an external destination uses the Sieve forwarding queue, with SRS on SMTP, DKIM and ARC. Exact mailboxes precede aliases, and explicit aliases precede plus-address fallback. Inactive aliases reserve their address without delivering. Chains are limited to eight aliases; loops and longer chains are refused. See [Forwarding mail](forwarding-mail.md#aliases).
- **Still planned:** quoted/display-name legacy alias lookup, IMAP `UTF8=ACCEPT`, POP3 `UTF8`, webmail input/display, and full-stack interoperability tests.
- Relevant RFCs: 6530 (overview), 6531 (SMTPUTF8), 6532 (headers), 6533 (DSN), 6855 (IMAP), 6856 (POP3), 6857 (downgrade), 5891 (IDNA 2008).
- Non-ASCII local parts cannot be converted to Punycode; unsupported outbound EAI delivery fails through the queue's existing failure handling.
- Database already UTF-8; consider ICU collation for sorting, `pg_trgm`/ICU-aware `LOWER()` indexes.

#### Phase-6+ items from original PLAN.md
- Cross-domain delivery verification (user@mail1.test → user@mail2.test)
- Periodic quota reconciliation task (fix drift)
- Certificate management: Let's Encrypt full integration (only self-signed for `.test` exists today)
- OpenAPI → TypeScript type generation pipeline
- Log query endpoints (partial — some exist, full delivery + pipeline log queries incomplete)

---

## 6. Configuration reference

### 6.1 Core env vars
| Variable | Default | Purpose |
|----------|---------|---------|
| `DB_HOST` | `localhost` | PostgreSQL host |
| `DB_PORT` | `5432` | |
| `DB_NAME` | `restmail` | |
| `DB_USER` | `restmail` | |
| `DB_PASS` | `restmail` | |
| `DB_MAX_OPEN_CONNS` | `25` | |
| `DB_MAX_IDLE_CONNS` | `10` | |
| `DB_CONN_MAX_LIFETIME` | `5m` | |
| `API_PORT` | `8080` | |
| `API_HOST` | `0.0.0.0` | |
| `JWT_SECRET` | `dev-secret-change-in-production` | **Required in prod** |
| `MASTER_KEY` | *(empty)* | AES-256-GCM key for encrypting private keys at rest. **Required in prod; losing it means losing all DKIM/TLS private keys.** |
| `RESTMAIL_BOOTSTRAP_ADMIN_PASSWORD` | *(empty)* | First admin of a fresh install (superadmin eligible, switched on when needed), created only while **no** admin exists; 16+ bytes. Empty = no bootstrap admin. See [§7.9](#79-first-start-of-a-production-install). |
| `RESTMAIL_BOOTSTRAP_ADMIN_ADDRESS` | *(empty)* | The address of that first account. The Helm chart sets it to `admin@<mailserver.domain>`; its domain is created with it if this server does not host it yet. |
| `RESTMAIL_AUDIT_ANCHOR_EMAIL_ENABLED` | `true` | Email audit-chain anchors daily and after administrative changes. |
| `RESTMAIL_AUDIT_ANCHOR_EMAIL_TO` | *(empty)* | Comma-separated mailbox addresses. Empty uses active accounts with a non-expired `superadmin` grant at `*`, active or eligible (the installation owners). Use an independent mailbox to retain anchors outside this server. |
| `RESTMAIL_AUDIT_ANCHOR_HTTPS_URL` | *(empty)* | Optional second anchor target: an append-only HTTPS endpoint on another host. Empty = off. Must be `https://` with a host and no credentials; anything else stops the API at startup. |
| `RESTMAIL_AUDIT_ANCHOR_HTTPS_TOKEN` | *(empty)* | Optional bearer token sent with each anchor POST; keep it in a secret. Setting it without the URL stops the API at startup. |
| `RESTMAIL_AUDIT_ANCHOR_S3_BUCKET` | *(empty)* | Optional third anchor target: a bucket with S3 Object Lock and a default retention rule. Empty = off. Any other `RESTMAIL_AUDIT_ANCHOR_S3_*` credential or endpoint without it stops the API at startup. |
| `RESTMAIL_AUDIT_ANCHOR_S3_ENDPOINT` | *(empty)* | S3-compatible store origin. Empty = AWS for the region. Must be `https://` with a host and no credentials, path or query. |
| `RESTMAIL_AUDIT_ANCHOR_S3_REGION` | `us-east-1` | Signing region. |
| `RESTMAIL_AUDIT_ANCHOR_S3_ACCESS_KEY_ID` | *(empty)* | Required with the bucket. Grant the key only `s3:PutObject` and `s3:GetBucketObjectLockConfiguration`. |
| `RESTMAIL_AUDIT_ANCHOR_S3_SECRET_ACCESS_KEY` | *(empty)* | Required with the bucket; keep it in a secret. |
| `RESTMAIL_AUDIT_ANCHOR_S3_PREFIX` | `audit-anchors/` | Relative object prefix ending in `/`. |
| `RESTMAIL_AUDIT_ANCHOR_S3_FORCE_PATH_STYLE` | `false` | Path-style requests, for stores such as MinIO. |
| `RESTMAIL_APNS_KEY_FILE` | *(empty)* | Path to the APNs auth key (`.p8`), mounted from a secret. Push is off unless this, the key id and the team id are all set; a key that is set and does not load stops the API starting. |
| `RESTMAIL_APNS_KEY_ID` | *(empty)* | The key's id, from the Apple Developer portal. |
| `RESTMAIL_APNS_TEAM_ID` | *(empty)* | The developer team the key belongs to. |
| `RESTMAIL_APNS_TOPIC` | `com.antimatterstudios.restmail` | The app's bundle id; registrations naming another are refused. |
| `RESTMAIL_WEBPUSH_VAPID_KEY_FILE` | *(empty)* | Path to the VAPID private key (PEM, P-256), mounted from a secret. Make one with `openssl ecparam -name prime256v1 -genkey -noout \| openssl pkcs8 -topk8 -nocrypt -out vapid.pem`. Web Push is off unless this and the subject are set; a key that is set and does not load stops the API starting. |
| `RESTMAIL_WEBPUSH_VAPID_SUBJECT` | *(empty)* | Where push services may contact the operator: a `mailto:` or `https:` URI (RFC 8292 §2.1). |
| `TOTP_2FA_ENABLED` | `true` | Lets accounts enroll in TOTP 2FA. The bootstrap admin must enroll, so the API refuses to create one while this is off. |
| `ENVIRONMENT` | `production` | Development/test runs must explicitly set `development` or `test` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `MESSAGE_STORAGE_DIR` | `/messages` | Absolute path to the message source volume when attachment storage uses the filesystem. Mount the same volume wherever the stored sources are used. |
| `MESSAGE_S3_PREFIX` | `messages/` | Message source key prefix in the configured attachment bucket. The prefix must end in `/` and be disjoint from `ATTACHMENT_S3_PREFIX`. |
| `MESSAGE_SPOOL_DIR` | System temporary directory | Local scratch space for message source uploads to S3. |
| `PIPELINE_FILTER_ERROR_ACTION` | `defer` | What a pipeline does with a filter that is missing, fails, panics or runs out of time: `defer` (temp-fail, the sender retries), `reject`, or `continue` (skip the filter). Any other value is `defer` |
| `PIPELINE_FILTER_TIMEOUT_SECONDS` | `60` | Longest one filter may run before it is stopped and handled as `PIPELINE_FILTER_ERROR_ACTION` says. Whole seconds; a non-positive or malformed value is the default |
| `PIPELINE_TOTAL_TIMEOUT_SECONDS` | `120` | Longest one run of a pipeline may take, all its filters together. When it passes, the filter running is stopped and the rest are not started, each handled as a filter that ran out of time (deferred by default). A message whose required checks and content checks run apart has this for each. Whole seconds; a non-positive or malformed value is the default |

#### Audit chain anchors

Audit anchor email contains only the server name (`GATEWAY_HOSTNAME`), UTC time,
latest audit sequence and hash, and the previous published sequence and hash.
The plain-text body is under 1 KiB and contains no log entries. The first message
uses previous sequence `0` and the genesis hash (64 zeros). Keep these messages
outside this server; a copy in its own database cannot reveal a rewritten log.
Supply `Seq:Hash` from a retained message to
`GET /api/v1/admin/audit/verify?anchor=<seq>:<hash>` for verification.

The API checks at startup and once a minute. It queues an initial anchor for a
nonempty log, then one every 24 hours; successful administrative writes trigger
another after five quiet minutes. Continuous administrative activity triggers
one after an hour. Publications are always at least an hour apart, including
across restarts and API replicas. Reads and failed requests do not trigger a
burst. Owner-key and grant changes also count. Configure delivery through the
two variables above (Helm: `api.auditAnchorEmail.enabled` and
`api.auditAnchorEmail.to`). No recipient means no publication, with an error in
the server log so configuration can be corrected.

Every publication appends `audit.anchor.email` with the anchored and previous
sequence/hash and `delivery: queued` in the same transaction that queues all
recipient copies. Queue failures roll back both; outbound delivery, DKIM signing,
retry and bounce handling follow the usual mail queue. Each copy names only its
own recipient. The sender is `audit-anchor@<first owner's mail domain>`, or
`audit-anchor@<GATEWAY_HOSTNAME>` when only explicit recipients exist. A queued
event records dispatch, not confirmed receipt; retain the received email as the
external evidence.

When `RESTMAIL_AUDIT_ANCHOR_HTTPS_URL` is set, the API also POSTs each anchor
to that endpoint as `text/plain; charset=utf-8`, with
`Authorization: Bearer <token>` when a token is set. The body is exactly the
email body above, so it never contains log entries. The endpoint follows the
same schedule (initial, daily, after a burst, at most hourly) with its own
previous anchor: `Previous-Seq`/`Previous-Hash` name the last anchor that
endpoint accepted. Any 2xx answer is acceptance. Each attempt makes up to three
POSTs, 10 seconds each, two and then four seconds apart; network errors, 408,
429 and 5xx are retried, any other answer (including a redirect, which is not
followed) is final. The endpoint should keep what it receives append-only, on
infrastructure this server's operator cannot rewrite.

Every attempt appends `audit.anchor.https` with the anchored and previous
sequence/hash, the endpoint host, `attempts`, the HTTP `status` when there was
one, and `delivery`: `accepted` (outcome `success`), or `refused` or
`unreachable` (outcome `failed`, also logged as an error). A failed attempt is
retried after an hour. The token is never recorded. The HTTPS target has its
own lock and schedule, so a slow or failing endpoint never delays or prevents
email anchors, and email can be switched off while the endpoint stays on.
Helm: `api.auditAnchorHTTPS.url` and `api.auditAnchorHTTPS.existingSecret` (a
Secret with key `TOKEN`).

When `RESTMAIL_AUDIT_ANCHOR_S3_BUCKET` is set, the API also writes each anchor
as an object to that bucket. The object holds the same text as the email body,
as `text/plain; charset=utf-8`, under
`<prefix><seq, 20 digits>-<UTC time>.txt`, with `Content-MD5`. The bucket must
have Object Lock enabled with a default retention rule; that rule, set by the
operator, is what keeps the object from being changed or deleted, and the
server never sets or shortens retention. Before every write the API reads the
bucket's Object Lock configuration and writes nothing when it is missing or has
no default retention. Garage, which can hold attachments, does not implement
Object Lock, so it cannot be this target; use a store that does, such as AWS S3.
The schedule, previous anchor, attempts, backoff and
retries are those of the HTTPS target (each attempt reads the configuration
and then writes the object; SDK retries are off). Every attempt appends
`audit.anchor.s3` with the anchored and previous sequence/hash, the endpoint
host, the bucket, `attempts`, the HTTP `status` when there was one, and
`delivery` (`accepted`, `refused` or `unreachable`). The credentials are never
recorded. The bucket target has its own lock and schedule, independent of the
email and HTTPS targets. Use a bucket in another account than this server's.
Helm: `api.auditAnchorS3.bucket`, `endpoint`, `region`, `prefix`,
`forcePathStyle` and `existingSecret` (a Secret with keys `ACCESS_KEY_ID` and
`SECRET_ACCESS_KEY`).

### 6.2 TLS / certs

| Variable | Default | Purpose |
|----------|---------|---------|
| `TLS_CERT_PATH` | *(empty)* | Primary fullchain PEM; checks for replacements on handshakes at most every 5s |
| `TLS_KEY_PATH` | *(empty)* | Matching PEM key; invalid replacements retain the previous pair and log an error |
| `TLS_CERT_DIR` | *(empty)* | SNI `<domain>.crt` / `<domain>.key` pairs; same 5s reload contract |
| `ACME_ENABLED` | `false` | Let's Encrypt auto-renewal |
| `ACME_EMAIL` | *(empty)* | Contact email |
| `ACME_DIRECTORY` | `https://acme-v02.api.letsencrypt.org/directory` | ACME directory URL |
| `ACME_STAGING` | `false` | Use staging directory |

For externally managed files, leave `ACME_ENABLED=false` and follow the
[standalone Certbot integration](external-certificates.md). Its scheduler owns
renewal; REST Mail consumes the files without starting another renewal process.
There is no REST Mail renew-now API or admin action by design. Ask the external
certificate manager with `cmctl renew` or `certbot renew --force-renewal`; see
[Certificates expiring](runbooks/certificates-expiring.md).

For manifest deployments using `cert_provider: acme`, `chore instance:certs:issue`
issues through HTTP-01 and saves the serving pair in the certs volume. Every
certificate name must resolve to the host, with port 80 reachable during issuance.
Re-run the task to renew these files. The command preserves a private (0600)
`.acme-account-<directory-hash>.key` in the same volume and reuses that CA account
on subsequent runs, including after failed orders. Include this hidden file in
volume backups. Staging and custom CA directories each use a separate key;
changing the contact email does not create a new account or update its contact.
A corrupt account key stops issuance rather than silently creating a new identity.
This file account storage applies to the instance command; the API's
`ACME_ENABLED` renewal manager stores certificates in the database separately.

To avoid unnecessary orders when repeating the instance task, use
`CONFIG=<name> chore instance:certs:issue CERT_RENEW_BEFORE=720h` (30 days).
The underlying `instance acme-issue -renew-before 720h` command reuses a matching
certificate/key pair only if it is valid now, covers every requested name, and
expires more than 720 hours from now. Otherwise it attempts issuance; a failed
order preserves the existing serving files. A reusable pair is checked before
the command opens its HTTP listener or contacts the CA. The Docker task still
reserves host port 80 when starting its container, even if issuance is skipped.
The default `CERT_RENEW_BEFORE=0s` always issues. Use that default when switching
between staging, production or custom CAs: reuse checks do not establish the
existing certificate's CA provenance or trust.

For opt-in continuous checks, run
`CONFIG=<name> chore instance:certs:issue CERT_RENEW_BEFORE=720h CERT_CHECK_INTERVAL=12h`.
This stays in the foreground: it checks immediately, then waits 12 hours after
each completed attempt. A positive renewal window is required in periodic mode
to avoid ordering a new certificate on every check. Failed checks are logged
and retried after the same interval; they do not stop the process. Supervise
this long-running task with your deployment's process manager and alert on its
error logs. The default `CERT_CHECK_INTERVAL=0s` retains one-shot behavior,
including returning issuance failures as a nonzero exit status.

The underlying command accepts `-check-interval 12h -renew-before 720h` and stops
on SIGINT or SIGTERM, canceling any active CA request. The volume lock is held
only during each check, so manual one-shot issuers can run between checks.
The Docker task reserves host port 80 for its entire lifetime in periodic mode,
including while waiting. Do not run it alongside another service on that port.
This does not reload serving gateways or install a host scheduler: deploying the
renewed files to running gateways remains the operator's responsibility.

Serving files are staged together before publication. If replacing the
certificate fails after replacing the key, the command restores the previous
key (or removes the new key on first issuance). If restoration also fails, the
error identifies the retained private backup for recovery. Instance issuers
take an advisory filesystem lock on `.acme-issue.lock` in the certs volume
before checking for reuse and hold it through issuance and publication. An
overlapping invocation fails immediately; retry after the active issuer finishes.
The lock is released on command or process exit. The empty lock file remains:
do not delete it while issuers may be running. The volume must support `flock`;
lock errors stop issuance. Other tools writing serving files must be serialized
separately because this lock is advisory.
The two file renames are not an atomic pair swap: readers can
briefly observe a mismatch. After a process crash between renames, the next
instance issuance/renewal check restores a retained `.acme-pair-*/previous.key`
only if it matches the serving certificate still on disk. Recovery runs under
the volume lock, before checking reuse or contacting the CA, and never rolls
back a complete matching pair. This can restore service even if the CA is
unavailable. It does not recover a lost certificate, a lost backup, or guarantee
durability after a host/filesystem failure. Keep interrupted staging directories
until recovery is verified; remove them manually afterward, with issuers stopped.
The recovery check retains these backups and does not install a startup hook for
gateways: run the instance task before restarting a gateway with a broken pair.

### 6.3 Gateways
| Variable | Default | Purpose |
|----------|---------|---------|
| `GATEWAY_HOSTNAME` | `localhost` | Hostname announced by gateways (testbed sets `restmail.test`) |
| `API_BASE_URL` | `http://localhost:8080` | Internal API URL |
| `SMTP_PORT_INBOUND` | `25` | Inbound relay; offers STARTTLS |
| `SMTP_PORT_SUBMISSION_TLS` | `465` | Submission, implicit TLS |
| `SMTP_MAX_MESSAGE_SIZE` | `10485760` (10 MiB) | Max accepted message size, bytes. Drives EHLO `SIZE`, `MAIL SIZE=` check, and DATA enforcement. Must be positive; a malformed/non-positive value is a hard startup error |
| `SMTP_MAX_RECEIVED_HEADERS` | `50` | Hop limit (Postfix `hopcount_limit`). An arriving message with more `Received:` fields than this, ours included, is a mail loop (RFC 5321 §6.3): `554 5.4.6` over SMTP, `403 rejected` on `/api/v1/messages/deliver` (arrivals only, not IMAP APPEND) and on RESTMAIL. Import does not count it. Must be positive |
| `MIME_MAX_NESTING_DEPTH` | `100` | Deepest multipart nesting (Postfix `mime_nesting_limit`). Past it: `554 5.6.0` over SMTP, `403 rejected` on delivery and on RESTMAIL, `422` on import. Parsing stops at the limit. Must be positive |
| `MIME_MAX_PARTS` | `1000` | Most MIME parts in one message, containers included (Go `mime/multipart` limit). Refused as for `MIME_MAX_NESTING_DEPTH`. Must be positive |
| `SMTP_MIN_TRANSFER_RATE` | `16384` (16 KiB/s) | Anti-slowloris average transfer-rate floor for message bodies, bytes/sec. `0` disables the rate floor |
| `SMTP_TRANSFER_GRACE_PERIOD` | `60` | Seconds at the start of a body transfer during which the rate floor is not enforced |
| `SMTP_TRANSFER_STALL_TIMEOUT` | `300` | Seconds a body transfer may deliver zero bytes before the connection is dropped |
| `IMAP_TLS_PORT` | `993` | |
| `POP3_TLS_PORT` | `995` | |
| `SRS_SECRET` | *(empty)* | Signs the SRS addresses forwards are sent with. **Required for the SMTP gateway in prod**, 32 bytes or more. Empty elsewhere: forwards keep their sender, and a bounce to an SRS address is refused. See [§7.10](#710-forwarding-and-the-srs-secret). |
| `SRS_PREVIOUS_SECRET` | *(empty)* | The SRS secret before the last rotation, still accepted when checking an address. |
| `QUEUE_WORKERS` | `4` | |
| `QUEUE_POLL_INTERVAL` | `5s` | How long an idle queue worker waits before looking again. A worker with mail due goes on to the next message at once |
| `QUEUE_MAX_PER_DESTINATION` | `2` | Most messages in flight to one recipient domain at once, across every queue worker on the database. Mail over the limit waits, still due, with no attempt counted. `0` removes the limit. With `QUEUE_WORKERS` at or below this number, one unresponsive domain can still occupy every worker |
| `QUEUE_SMTP_GREETING_TIMEOUT` | `5m` | Outbound SMTP: how long to wait for the 220 greeting (RFC 5321 §4.5.3.2). Go duration, like the five below; a malformed or non-positive value is a startup error |
| `QUEUE_SMTP_MAIL_TIMEOUT` | `5m` | Outbound SMTP: the reply to MAIL |
| `QUEUE_SMTP_RCPT_TIMEOUT` | `5m` | Outbound SMTP: the reply to RCPT |
| `QUEUE_SMTP_DATA_TIMEOUT` | `2m` | Outbound SMTP: the 354 after DATA |
| `QUEUE_SMTP_DATA_BLOCK_TIMEOUT` | `3m` | Outbound SMTP: writing each 64 KiB block of the message |
| `QUEUE_SMTP_FINAL_REPLY_TIMEOUT` | `10m` | Outbound SMTP: the reply to the final `.` |
| `SUPPRESSION_TTL` | `2160h` (90 days) | How long a recipient that hard bounced (no such mailbox or domain) stays suppressed for the sending domain |
| `MTASTS_ENFORCE` | `true` | Enforce recipient MTA-STS policies on outbound delivery (RFC 8461). Disabling it prevents the production SMTP gateway from starting; non-production logs a warning. |
| `DANE_RESOLVER` | (empty) | Loopback address of a DNSSEC-validating resolver, such as `127.0.0.1:53`; set, outbound SMTP applies DANE (RFC 7672) to DNSSEC-secure recipient domains. Any other address stops the SMTP gateway |
| `CORS_ALLOWED_ORIGINS` | `http://localhost:3000` | Comma-separated |
| `PROXY_PROTOCOL_TRUSTED_CIDRS` | *(empty)* | Comma-separated CIDRs; empty disables. SMTP gateway only |
| `DNS_PROVIDER` | `dnsmasq` | `dnsmasq`, `externaldns`, `manual` |

### 6.4 Connection limiter defaults
| Variable | Default | Purpose |
|----------|---------|---------|
| `CONNLIMIT_MAX_PER_IP` | `20` | Concurrent conns per source IP |
| `CONNLIMIT_MAX_GLOBAL` | `1000` | Total concurrent conns per gateway |
| `CONNLIMIT_AUTH_MAX_FAILS` | `5` | Auth failures before ban |
| `CONNLIMIT_AUTH_BAN_WINDOW` | `10m` | Rolling window for failure count |
| `CONNLIMIT_AUTH_BAN_DURATION` | `30m` | Ban duration |

### 6.5 Admin / webmail (Vite)
| Variable | Default | Purpose |
|----------|---------|---------|
| `VITE_API_URL` | `http://localhost:3000/api/v1` | Admin UI API base |
| `VITE_API_BASE_URL` | `http://localhost:3000` | Some admin calls |

---

## 7. Operational playbooks

### 7.1 Bringing up the stack
The stack is driven by per-service tasks in `chores.yml`, not a single compose file. Run `chore --list` for the full catalog; `chore status` shows what is running and where.
```bash
chore testbed:up          # shared testbed: mailnet network + certs volume + dnsmasq
chore instance:up         # bring up the full restmail stack (CONFIG defaults to restmail.test)
chore instance:down       # stop the restmail stack (preserves data volumes)
chore instance:restart    # stop + recreate the full stack (rebuilds images)
chore purge               # remove containers carrying RESTMAIL_LABEL (keeps volumes and networks)
chore clean               # remove what carries RESTMAIL_LABEL, even after a crash (keeps data volumes)
chore clean --volumes     # the labelled data volumes too (destructive)
chore db:reset            # drop postgres data volume, recreate, then seed (destructive)
chore db:seed             # seed the instance DB (admin/admin123!@ + restmail.test accounts)
chore postgres:reset      # drop the postgres data volume (destructive, clean slate)
chore <service>:logs      # tail a service's logs (e.g. chore smtp-gateway:logs)
```

Access depends on the local reverse-proxy / DNS setup (see `chore project:proxy:help`): website `/`, webmail `/webmail`, API `/api`, API docs `/api/docs`. Direct: API `http://localhost:8080`.

### 7.2 Building
```bash
chore build                          # all Go binaries
chore build:api
chore build:gateways                 # smtp / imap / pop3
chore build:console                  # auto-detects OS/arch
chore build:console:all              # cross-compile all platforms
chore build:tools                    # migrate, seed, website
```
(Instant Mail Check is no longer built here — it moved to the `rest-mail/instantmailcheck` repo; see §4.5.)

### 7.3 Testing
```bash
chore test                # unit
chore test:coverage
chore test:e2e            # requires stack up
chore test:limits         # restarts the API; run last
chore test:all
chore fmt / vet / lint / tidy
```

### 7.4 PROXY protocol load-balancer examples

**HAProxy:**
```
backend smtp
    server smtp1 10.99.0.13:25 send-proxy-v2
```

**nginx stream:**
```
upstream smtp {
    server 10.99.0.13:25;
}
server {
    listen 25;
    proxy_protocol on;
    proxy_pass smtp;
}
```

**Compose override (HAProxy at 10.99.0.30):**
```yaml
services:
  smtp-gateway:
    environment:
      PROXY_PROTOCOL_TRUSTED_CIDRS: "10.99.0.30/32"
```

Use `/32` CIDRs; never `0.0.0.0/0`. Firewall gateway ports so only the proxy can reach them. Prefer PROXY v2.

### 7.5 Enabling fail2ban
The `security`/`scanning` compose profiles no longer exist (the single compose file was removed). The optional fail2ban sidecar and scanners are provided through the reference / e2e topology rather than a repo task. The sidecar watches gateway JSON logs for `"event":"smtp_auth_failed"` (and IMAP/POP3 equivalents) and calls `POST /api/v1/admin/bans` with a duration. Default jails: 3 (SMTP / IMAP / POP3), 5 retries, 30 m ban. See [docs/fail2ban-setup.md](fail2ban-setup.md).

Recommended ban durations: SMTP brute (5 fails) = 1 h; IMAP brute (10 fails) = 30 m; known spam = 720 h; persistent abuser = permanent.

### 7.6 Enabling scanning
rspamd (`rspamd:11333`) and the ClamAV REST proxy (`clamav-rest:3000`) are optional external scanners; the built-in `rspamd` and `clamav` pipeline filters call them. Once the scanners are reachable, configure the filters on the relevant pipelines:
```json
{"name": "rspamd", "type": "action", "enabled": true,
 "config": {"url": "http://rspamd:11333", "timeout_ms": 5000, "fallback_action": "continue"}}
{"name": "clamav", "type": "action", "enabled": true,
 "config": {"url": "http://clamav-rest:3000", "timeout_ms": 30000, "fallback_action": "continue"}}
```

### 7.7 RESTMAIL inter-server protocol
When outbound worker probes recipient MX and sees `RESTMAIL https://restmail.example.com/` in EHLO, it upgrades:
1. `GET /restmail/capabilities` — confirm support + version
2. `GET /restmail/mailboxes?address=user@example.com` — recipient verification
3. `POST /restmail/messages` — deliver (body verified at receiver by DKIM/SPF/DMARC)

Capability cache (`restmail_capabilities` table) avoids re-probing; atomic upsert via `Clauses(clause.OnConflict{...})`. Probes expire after TTL to re-check for disabled endpoints.

### 7.8 Test accounts (seeded by `chore db:seed`)
**Admin:** `admin` / `admin123!@` — role `superadmin`, wildcard `*` capability. A test fixture, never shipped: it is *not* put through first-start setup, so dev instances and the e2e suite sign in with it directly. Production installs use [§7.9](#79-first-start-of-a-production-install) instead.

**restmail.test mailboxes** (all password `password123`):
- `eve@restmail.test` (Eve Wilson)
- `frank@restmail.test` (Frank Miller)
- `postmaster@restmail.test`

**Aliases on restmail.test:**
- `info@restmail.test → eve@restmail.test`
- `admin@restmail.test → eve@restmail.test`

### 7.9 First start of a production install

The production image ships only `restmail-api` — no seed tool, so no known passwords. At every start the API creates the built-in capabilities and the `superadmin`, `admin` and `readonly` roles (idempotent). Its first admin comes from the password the installer chose, below; a server with no admin and no bootstrap password **refuses to start** in production, because nobody could ever sign in to it. (A development stack starts anyway, and says so: it seeds its admins into the running API with `chore db:seed`.)

#### What a Helm install needs

A hostname, a domain, and the first admin's password (`api.bootstrapAdminPassword`, 16 characters or more; the chart will not render without it). The chart makes the API's `JWT_SECRET` and `MASTER_KEY`, the SMTP gateway's `SRS_SECRET`, and the embedded Postgres's credentials, on the first install. It keeps them across every upgrade, and keeps them when the release is uninstalled, so reinstalling under the same name finds them again. `MASTER_KEY` encrypts private keys at rest, and a new one would leave every stored key unreadable, which is why it is never regenerated.

```sh
helm install restmail oci://ghcr.io/rest-mail/charts/restmail \
  --namespace rest-mail --create-namespace \
  --set mailserver.hostname=mail.example.com --set mailserver.domain=example.com \
  --set api.bootstrapAdminPassword="$(openssl rand -base64 24)"
```

`chore install:helm` does this for you, and shows the password once.

The one thing the chart cannot make is a trusted TLS certificate: a `kubernetes.io/tls` Secret named `tls.secretName` (default `restmail-tls`), from cert-manager or your own. The API, the gateways and Postgres all mount it and wait until it exists, and the install notes say so when it is missing.

To manage the secrets yourself instead, name them with `api.existingSecret` and `postgres.existingSecret`. Do this for anything that renders the chart without a cluster to look in, such as Argo CD or `helm template`: those cannot keep a generated value, so they would make a new one every time.

#### Uninstalling keeps the mail

`helm uninstall` removes the software, not the mail. The database's volume and the attachments' volume are kept, along with the two Secrets, so you can uninstall and install again — to change something an upgrade will not, say — and the new release under the same name, in the same namespace, picks up the same mailboxes, keys and passwords.

Deleting the data is a separate step, and there is no undoing it. With the release uninstalled:

```sh
kubectl delete pvc restmail-postgres-data restmail-api-attachments -n rest-mail
kubectl delete secret restmail-api restmail-postgres -n rest-mail
```

Delete the volumes and keep the Secrets, or the other way round, only if you mean to: the data is unreadable without `MASTER_KEY`, and the database refuses a password it was not created with.

#### Publish MTA-STS only after policy HTTPS is ready

For a domain with an active policy, `chore dns:show` prints its policy-derived
`_mta-sts` TXT record and `mta-sts.<domain> CNAME <mail host>`; `chore dns:check`
compares both with public DNS. For cert-manager installs, run
`chore dns:mta-sts-hosts > mta-sts-hosts.json` in the deployment pipeline and pass
the result to Helm with `-f mta-sts-hosts.json`. It supplies `api.mtaSts.hosts`:
the API ingress routes only `/.well-known/mta-sts.txt` on those names, and adds
them to its TLS hosts for cert-manager's ingress-shim. Enable API ingress TLS
and configure its cert-manager issuer annotation first.

The record list cannot inspect the ingress or externally validate certificates,
so its per-domain warning accurately says HTTPS is unverified, even after a
successful deploy. Publish the CNAME, deploy routing and wait for certificate
issuance, then fetch the policy over normally verified HTTPS **before** publishing
`_mta-sts`. The [operator playbook](installing.md#mta-sts-policy-hosts-with-cert-manager)
has the pipeline commands and readiness checks. Installs **without cert-manager**
rely on [#123](https://github.com/rest-mail/rest-mail-server/issues/123), including
REST Mail's own ACME obtaining these certificates (item 4 of #727).

#### Route mail app discovery

`chore dns:show` also prints `autoconfig.<domain>` and `autodiscover.<domain>`, each a
CNAME to the mail host: where Thunderbird and Outlook look for a domain's settings, which
the API answers. List the hosted domains (A-label form) in `api.mailDiscovery.domains`:
the API ingress then routes only `/mail/config-v1.1.xml` on `autoconfig.<domain>` and only
`/autodiscover/autodiscover.xml` on `autodiscover.<domain>`, and adds both names to its TLS
hosts for cert-manager. Deploy the route and certificate before publishing the CNAMEs. The
[operator playbook](installing.md#mail-app-discovery-hosts-with-cert-manager) has the commands.

#### Ask the server what state it is in

```sh
restmail status --server https://mail.example.com
```

The CLI knows a server only by its address, whatever installed it, so it asks the server (`GET /api/v1/server`): whether it answers, and which version it runs. `--json` gives one object for scripts. It exits 0 when the server answered; 5 when it did not, or not as rest-mail.

#### Confirming a deploy: status keys

```sh
restmail status --server https://mail.example.com --key ~/.ssh/restmail_status_ed25519
```

With `--key`, the CLI also learns the commit the server was built from, when it was built, and when it started (`{version, commit, built_at, started_at}`), so a deploy can be seen to have landed and restarted the server. The deployment lists the keys allowed to ask in `RESTMAIL_STATUS_KEYS` (authorized_keys format, as `RESTMAIL_OWNER_KEYS`; Helm value `api.statusKeys`). A status key reads this and nothing else: it cannot reset an admin. Owner keys can read it too.

It is proved as `reset-admin` proves ownership, with the same challenge (`POST /api/v1/auth/owner/challenge`), signed for the purpose `status` instead of `reset-admin` and with no admin named, and sent to `POST /api/v1/auth/owner/status`. A signature made for one purpose cannot be presented for the other, and the challenge is spent, so an answer cannot be replayed. The key file must be unencrypted: the CLI never prompts, and `status` does not use ssh-agent. Exit status 6 means the key is not one the server lists (`not_status_key`), or it lists none.

`GET /api/health` says nothing of this: it stays a liveness probe.

#### The first admin: a bootstrap password

1. If `RESTMAIL_BOOTSTRAP_ADMIN_PASSWORD` is set **and no admin exists**, it creates the first admin: the account `RESTMAIL_BOOTSTRAP_ADMIN_ADDRESS` (the chart's `admin@<mailserver.domain>`, an account like any other, with its domain if it is new, not live until it has a certificate), holding `admin` at `*`, active, and `superadmin` at `*`, eligible, switched on when needed ([§3.3](#33-auth)), and logs `bootstrap account created`. It is created in setup, inside the transaction that sets its password from the deploy-time hash. Once any admin exists this never acts again — changing or removing the password later cannot reset an account or add a second one.

The API **refuses to start** if a bootstrap admin would be created with a password under 16 bytes (a placeholder left in), or while `TOTP_2FA_ENABLED` is off (the admin could never finish setup and would be locked out for good).

**Seeing it.** `chore install:helm`, `chore install:pulumi` and `chore password:reset` show a password they made once, as a QR code your phone's camera opens the app with, signed in, and always as text (the link, server, address and password) beneath it. They draw it with `printf '%s' "$PASSWORD" | restmail sign-in-link --server https://mail.example.com --address admin@example.com`: the password comes on stdin, never on the command line. The QR code is drawn only on a terminal wide enough for it (`--no-qr` turns it off), and the link is `https://rest-mail.com/setup#server=…&address=…&password=…` — after the `#`, so no web server is ever sent the password; where the app does not take the link, that page hands it to the app or shows it to type in.

**Setting the password.** Generate it at deploy time and keep it out of version control. With the Helm chart, set `api.bootstrapAdminPassword` (the chart puts it in the API Secret it makes), or put a `BOOTSTRAP_ADMIN_PASSWORD` key in your own Secret (`api.existingSecret`). Read it back with
`kubectl -n <namespace> get secret restmail-api -o jsonpath='{.data.BOOTSTRAP_ADMIN_PASSWORD}' | base64 -d`.

#### A forgotten password: `POST /api/v1/auth/recover`

Webmail and the admin sign-in page offer **Forgot password?**. Enter the account address, a current authenticator code, an unused recovery code saved during two-factor setup, and the new password twice. Success signs you in with the new password; your authenticator stays enabled. If either factor is unavailable, contact the server administrator for an assisted reset. **Use an account recovery token** remains the separate path for a token supplied by the operator.

An account with two-factor authentication resets its own password with a current authenticator code and one of its recovery codes, both (`email`, `totp_code`, `recovery_code`, `new_password`, optional `client: "native"`). The authenticator stays; app passwords and sessions end; the answer is a new session. Refusals are budgeted per address as well as per IP: 5, then one per 15 minutes, then 429. Without two-factor authentication there is no self-service path: an admin resets the password, or, for an admin who has lost every way in, the token below.

#### Getting back in, and handing a server over: `restmail reset-admin`

```sh
restmail reset-admin --server https://mail.example.com --address admin@example.com
```

A single-use link, shown as a QR code, for an admin who has lost every way in. The CLI produces `rest-mail://reset?…` for app handoff. Admin and Webmail also have a **Use an account recovery token** action on their login pages: paste the token there and choose a password directly on the site. A web handoff may use `<app URL>#reset_token=<token>`; the fragment is removed from browser history immediately and never sent in the page request or saved in browser storage. Treat the link as a credential and share it privately before it expires. Both web apps guide a bootstrap account through its required password change and authenticator enrollment, block their normal content during setup, and require a fresh sign-in after enrollment. Whoever redeems it (`POST /api/v1/auth/reset`) chooses a new password, loses the old authenticator and must enroll a new one, and **every token the account held is dead at once**: refresh tokens are revoked, and access tokens carry the account's credential epoch, which the reset bumps (`RejectStaleSessions`), so even one minted seconds earlier is refused. A password change does the same.

Ownership is proved with an SSH key, the way a server's first login usually is. The deployment lists the owner's **public** keys in `RESTMAIL_OWNER_KEYS` (authorized_keys format, one per line; Helm value `api.ownerKeys`). Nothing secret is configured, and the private key never leaves your machine. However the server runs — Kubernetes, Docker, a VM, anything — the CLI only talks to its public API: it asks for a challenge (`POST /api/v1/auth/owner/challenge`), signs it — bound to the admin it names, so a signature for one cannot be used for another — and sends it back (`POST /api/v1/auth/owner/token`). The server checks the key is listed and the signature verifies, spends the challenge so the answer cannot be replayed, and mints a single-use token, valid 15 minutes (`--lifetime`). Ed25519, ECDSA and RSA keys work; RSA signatures over SHA-1 are refused. Without `--key` the keys in ssh-agent are tried, which is also how a passphrase-protected key is used: the CLI never prompts. `--server` must be `https://`, or `http://` to localhost.

With no owner keys listed this does not work over the API (exit 6, `no_owner_keys`). The same token can then be minted on the server itself, however you reach a shell there: `restmail-api mint-token --purpose reset-admin --address ADDRESS` prints `{"purpose","token","expires_at"}`, and the app's link is `rest-mail://reset?server=<url>&token=<token>`. `chore password:reset` does the equivalent through the cluster, with a new password shown once.

That makes it the hand-over too. Someone — or an agent — who set the server up and holds its admin's credentials runs `reset-admin` and gives the link to the owner; once the owner redeems it, nothing the first holder knew works. The first holder could still mint another link while their key is listed in `RESTMAIL_OWNER_KEYS`, which is what owning it means: take their key off the list (and replace it with yours) to finish the hand-over.

#### Invite another account owner

Create an active account with its password left blank. In Admin, open its mailbox details, enter the full HTTPS address of your Webmail, and choose **Create invitation**. Share the private link directly with its recipient. It expires after 15 minutes; creating another invitation invalidates the previous link. An account that has already held credentials cannot be invited: use the separate recovery process for it.

The recipient opens Webmail, chooses a password of 12–72 bytes, enrolls an authenticator, and saves the recovery codes before signing in again. Their initial session can only finish setup; it cannot read mail. The administrator never chooses or receives that password. Both `TOTP_2FA_ENABLED` and `MASTER_KEY` must be configured, otherwise issuance and redemption return `503 unavailable`.

For API clients, `POST /api/v1/admin/mailboxes/{id}/invitation` requires `accounts:write` on that mailbox and returns the single-use `token` and `expires_at` with status 201. Only the token's hash is stored. Pass the token privately as `<webmail URL>#invite_token=<token>`; the web app removes the fragment from browser history immediately and keeps it only in memory. Do not put it in a query string, logs or persistent browser storage. `POST /api/v1/auth/invitation` accepts `{ "token": "…", "password": "…" }`; native clients also send `"client": "native"`. Browsers receive session cookies; native clients receive tokens. Issuance and redemption do not change account grants. Owner recovery tokens and invitations have separate purposes and cannot be exchanged.

#### For agents and scripts

Every `restmail` subcommand takes `--json`: one object on stdout, an error as one object on stderr, nothing else on either, and an exit status that says what happened — 0 ok, 2 usage, 4 no such account, 5 the server not reachable (or not rest-mail), 6 no key offered is an owner key (for `status --key`, a status or owner key), or none is listed, 1 anything else. Nothing prompts. The link grants admin, so `--json` leaves it out (`"link_redacted": true`) unless `--show-secret` is given. `restmail-api mint-token` itself follows the same contract on the server; `RESTMAIL_OPERATOR_DEBUG=1` adds its logs to stderr.

#### What the first admin must do

That password was chosen by a deploy tool and sits in its state, so the account is not yours alone until you replace it. The bootstrap admin starts **in setup** and owes two steps, in either order:

| Step | Owed until | Call |
|------|------------|------|
| `password` | a new password is set | `POST /api/v1/auth/password` |
| `two_factor` | a TOTP authenticator is confirmed | `POST /api/v1/auth/2fa/enroll`, then `POST /api/v1/auth/2fa/confirm` |

Until both are done, every session of the account — including any refreshed from it — can make only these calls and `GET /api/v1/auth/2fa`. Everything else, the admin API and the accounts included, answers `403` with code `setup_required`.

The admin web UI does not walk this setup yet: it shows the `403`s. Until it does, use the API directly. With `"client": "native"` the tokens come back in the body; send them as `Authorization: Bearer`.

```sh
API=https://mail.example.com/api/v1

# 1. Sign in with the bootstrap password.
curl -s $API/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"<bootstrap password>","client":"native"}'
#   → data.setup_required: ["password","two_factor"]; keep data.access_token as $TOKEN

# 2. Enroll an authenticator. Scan data.otpauth_url as a QR code (or type
#    data.secret into the app), and store data.recovery_codes somewhere safe:
#    they are shown once, and are the only way in if the device is lost.
curl -s -X POST $API/auth/2fa/enroll -H "Authorization: Bearer $TOKEN"

# 3. Confirm it with a code from the app.       → 204
curl -s -X POST $API/auth/2fa/confirm -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"totp_code":"123456"}'

# 4. Replace the password: 12+ characters, different from the old one.
#    Every session of the account is revoked, this one included.
curl -s -X POST $API/auth/password -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"current_password":"<bootstrap password>","new_password":"<yours>"}'

# 5. Sign in for real: new password and a current code.
curl -s $API/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com","password":"<yours>","totp_code":"123456","client":"native"}'
#   → no setup_required, capabilities: the admin role's

# 6. When you need superadmin (adding an admin, changing grants), switch it on
#    for a while with a fresh code and a reason. Its grant id is in grants/mine.
curl -s $API/admin/grants/mine -H "Authorization: Bearer $TOKEN"
curl -s -X POST $API/admin/grants/<id>/activate -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"reason":"add an admin","minutes":30,"totp_code":"123456"}'
#   → capabilities ["*"], until it runs out or you POST …/deactivate
```

After that the account is an ordinary admin that can switch superadmin on, except that **2FA cannot be disabled on it** (`403 two_factor_required`): the requirement is a rule, not a one-time gate. The bootstrap password no longer signs in, and can be removed from the Secret — though leaving it does nothing, since an admin now exists.

---

### 7.10 Forwarding and the SRS secret

A forward from a sender outside this server leaves with an SRS address under the forwarding domain as its envelope sender, so SPF passes at the next hop, and a bounce to that address is passed on to the sender. [Forwarding mail](forwarding-mail.md#sieve-redirects-spf-and-srs) describes what is rewritten and how a bounce is checked. It needs no DNS and no per-domain setup, and it has no off switch.

`SRS_SECRET` signs the addresses. Only the SMTP gateway reads it. A production gateway refuses to start when it is empty, shorter than 32 bytes, or the development default. It is a secret like `JWT_SECRET`, kept where that one is:

| Install | Generated | Stored |
|---------|-----------|--------|
| Helm, chart-made Secret | On install, or on the first upgrade that knows it | Key `SRS_SECRET` of the `restmail-api` Secret, kept across upgrades and uninstalls |
| Helm, `api.existingSecret` | By you: `openssl rand -hex 32` | Key `SRS_SECRET` of your Secret |
| `chore config:scaffold` | When the config is scaffolded | `RESTMAIL_SRS_SECRET` in `config/<domain>/secrets.env` |

**Upgrading to the first version with SRS.** The chart's own Secret needs nothing. With `api.existingSecret`, add the `SRS_SECRET` key before you upgrade, because the gateway pods will not start without it. A scaffolded instance from before SRS runs `chore config:srs:rotate CONFIG=<domain>` once to get its first secret, because a production gateway will not start without that either.

**Rotating.** Rotation is an administrator's action on the secret store, with no API. Signing uses the current secret, and checking accepts the current or the previous one, so a rotation invalidates no address in flight:

```sh
# A scaffolded instance: moves the current secret to RESTMAIL_SRS_PREVIOUS_SECRET
# and generates a new one. Prints no secret.
chore config:srs:rotate CONFIG=<domain>
chore smtp-gateway:restart

# Helm: the same two keys, in the Secret. An upgrade keeps them.
name=restmail-api        # or your api.existingSecret
old=$(kubectl get secret "$name" -o jsonpath='{.data.SRS_SECRET}')
new=$(openssl rand -hex 32 | tr -d '\n' | base64 | tr -d '\n')
kubectl patch secret "$name" --type merge \
  -p "{\"data\":{\"SRS_PREVIOUS_SECRET\":\"$old\",\"SRS_SECRET\":\"$new\"}}"
kubectl rollout restart deployment/restmail-smtp-gateway   # or daemonset/, as you deploy it
```

Only one previous secret is kept, and an address lives 21 days. So leave at least 21 days between rotations, or addresses signed two rotations ago are refused with `550 5.1.1` and their bounces do not reach the sender. To rotate because a secret leaked, rotate twice, and accept that loss: the first rotation alone leaves the leaked secret accepted as the previous one. Restart every SMTP gateway at about the same time, since one still on the old secrets refuses an address signed with the new one.

Addresses have a four-character hash, about a million values. An attacker needs a good guess per address, and each refused RCPT feeds the connection's tarpit. A good address only sends a message to the sender it carries, held to the per-recipient DSN limit.

### 7.11 Following one message through the logs

Each SMTP connection, and each IMAP or POP3 session from its sign-in, gets one ID. The gateway writes it as `request_id` on every line it logs for that connection, and sends it as the `X-Request-Id` header on each call it makes to the API. The API takes that ID for the request when the call comes over the internal listener with a client certificate it verified, and puts it on the request line (`[<id>] "POST /api/v1/messages/deliver …"`) and as `request_id` on the lines the delivery handler and the pipeline log for it. Every other request gets an ID the API makes; the API ignores a public client's `X-Request-Id`. An adopted ID has at most 64 characters, each a letter, digit, `-`, `_`, `.` or `/`; any other gets a new one.

To follow a message, find a gateway line for it, for example `smtp: message delivered` or `smtp: delivery failed`, take its `request_id`, and search every service's logs for it:

```sh
id=3f2a9c0d41b7e6a85b1e0c2d7f9a4e61
kubectl logs deploy/restmail-smtp-gateway | grep "$id"
kubectl logs deploy/restmail-api | grep "$id"
```

Inside the API, every line logged while a request runs carries its `request_id`: a handler that fails (`api: handler failed`), the auth and audit middleware, and the event stream. Each event the API publishes to a mailbox's event stream logs `sse: event published` (debug level; a warning when a slow subscriber misses it) with the request's ID; the ID stays in the log and is not added to the event clients receive. Background jobs (scheduled sends, snoozed threads returning, the push notification batch, the queue worker) run outside any request and log without one.

One SMTP connection can carry several messages, so the ID can match more than one. The audit log keeps it too, as the `request_id` of the API calls it records. The pipeline trace keeps the ID of the request that ran the pipeline: the admin trace view shows it as **Request ID**, with a button that copies it, and the admin trace API returns it as `request_id`. Start from a trace and search the logs for that ID. A trace written outside a request has none.

### 7.12 Tracing

The API and the SMTP, IMAP and POP3 gateways can export OpenTelemetry traces over OTLP/HTTP. Tracing is off unless an endpoint is set: with no `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`), no exporter is made, nothing is sent, and the spans are OpenTelemetry's no-op ones. REST Mail runs no collector; point it at yours.

| Variable | Effect |
|----------|--------|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | The collector's OTLP/HTTP base URL, e.g. `http://otel-collector:4318`. Spans go to `<endpoint>/v1/traces`. Setting it turns tracing on. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | The full traces URL, instead of the base one. |
| `OTEL_SERVICE_NAME` | The service name. Leave it unset and each binary uses its own: `rest-mail-api`, `rest-mail-smtp-gateway`, `rest-mail-imap-gateway`, `rest-mail-pop3-gateway`. |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | The sampler, e.g. `parentbased_traceidratio` and `0.1` to keep a tenth of the traces. The default keeps every trace. |
| `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TIMEOUT`, `OTEL_EXPORTER_OTLP_CERTIFICATE`, `OTEL_RESOURCE_ATTRIBUTES` | As the OpenTelemetry SDK reads them. |
| `OTEL_SDK_DISABLED=true` | Turns tracing off even with an endpoint. |

With the Helm chart, set `tracing.otlpEndpoint` (and optionally `tracing.sampler`, `tracing.samplerArg`); the chart passes them to the API and the three gateways. The chart's default-deny NetworkPolicy blocks the export until `tracing.networkPolicy.to` selects the collector (port `tracing.networkPolicy.port`, 4318). In the dev testbed, export the variables in the shell that runs the `chore` start tasks; each container gets the ones that are set.

A trace holds these spans:

- **The gateway's connection**: `smtp.session` per SMTP session (go-smtp starts a new one after STARTTLS), `imap.session` and `pop3.session` from sign-in to logout.
- **Each call the gateway makes to the API**, as a child of its connection, named by method and the path's shape (`POST /api/v1/messages/deliver`, ids replaced by `{}`). It sends a W3C `traceparent` header.
- **The API's handling**, named by method and route pattern (`GET /api/v1/messages/{id}/raw`), never the raw path. The API follows a `traceparent` only from a gateway whose client certificate it verified on the internal listener, the rule it uses for `X-Request-Id` (§7.11); any other request starts its own trace. A gateway's calls for a connection go to the internal listener, so the connection, its calls and the API's handling of them are one trace; a public client's request starts its own.
- **Local delivery** (`message.deliver_local`), the **pipeline run** (`pipeline.run`) under it, and one span per **filter** (`pipeline.filter <name>`).

Background work is traced too, one trace per unit of work, each with a root span of its own:

- **Each outbound delivery attempt** (`queue.deliver`), with the MX lookup (`queue.mx_lookup`), the RESTMAIL attempt (`queue.restmail`), each SMTP attempt (`queue.smtp`, by the MX's position in the list, never its name) or the relay (`queue.relay`) under it. The root span holds the queue row's id, the attempt number, the transport it went by (`queue.transport`: `restmail`, `smtp` or `relay`) and the status it left the row in (`queue.status`: `delivered`, `deferred`, `bounced` or `suppressed`, or `superseded` when the row was no longer this attempt's to record, because another worker reclaimed it or an operator bounced or deleted it while it was in flight), and for a failure its category and SMTP code. A queue row keeps nothing of the request that queued it, so each attempt starts a new trace rather than joining that request's.
- **Each pass of a periodic job**: `job.scheduled_send`, `job.snooze_return`, `job.send_limit_notices`, `job.push_dispatch` and `job.push_sweep`, `job.dkim_rotation`, `job.tlsrpt_report`, `job.attachment_cleanup`, `job.audit_anchor_email`, `job.audit_anchor_https` and `job.audit_anchor_s3`, `job.grant_expiry`, `job.greylist_purge`, `job.vacation_purge`, `job.gateway_session_sweep`, `job.trace_prune`, `job.rollup_snapshot`, `job.rollup_downsample` and `job.domain_state`.

Each unit of background work gets a job ID, `job-` and a request ID, held as `request_id` on its spans and on every log line it writes, the lines its helpers write included, so a job's trace and logs join as a request's do. One line lacks it: the warning that a recipient's MTA-STS policy could not be refreshed, which the MTA-STS resolver reports without the attempt's context. A worker's own started and stopped lines belong to no job and carry none.

Every span made within a request carries `request_id`, the ID from §7.11, so a trace and its log lines join on it. Spans hold only ids, counts, outcomes and durations: the pipeline and mailbox ids, the filter's name and action, HTTP method, route and status, and for a failure the error's Go type. No span holds an address, subject, body or token, and an error's text is not recorded, since it can name an address. What logs may hold about people is still to be decided (#1580); spans hold none of it until it is.

## 8. Test stack IPs (dev testbed on `10.99.0.0/16`)

These are the default static IPs for the `restmail.test` instance (overridable per-service via the corresponding `*_IP` chore var). The traditional reference servers get their IPs from the separate `rest-mail/reference-mailserver` project.

**restmail.test instance:**

| Service | IP |
|---------|-----|
| dnsmasq (testbed resolver) | `10.99.0.10` |
| smtp-gateway (`restmail.test` A record) | `10.99.0.13` |
| imap-gateway | `10.99.0.15` |
| pop3-gateway | `10.99.0.16` |
| api | `10.99.0.20` |
| webmail | `10.99.0.21` |
| js-filter sidecar | Docker-assigned on the instance's private internal network |
| admin | `10.99.0.27` |
| postgres | `10.99.0.43` |

**Monitoring add-on (`chore monitoring:up`):** prometheus `10.99.0.30`, grafana `10.99.0.31`, postgres-exporter `10.99.0.32`, node-exporter `10.99.0.33`.

**Reference servers (e2e, from `rest-mail/reference-mailserver`):** e.g. `mail2.test` Postfix `10.99.0.12`, Dovecot `10.99.0.112`, Postgres `10.99.0.42`; rspamd `10.99.0.23`, fail2ban `10.99.0.24`.

Static IPs are load-bearing: dnsmasq publishes A records at specific IPs and SPF records embed literal IPs, so the addresses cannot be reassigned without updating the DNS fragments.

The JavaScript filter joins only `<project>-js-filter-net`, an internal Docker bridge shared with that instance's API. `instance:up` creates it and `instance:down` removes it after both containers stop. Docker allocates its subnet and addresses automatically; the API inspects the filter's address before starting and retains its mounted testbed resolver. Legacy `js-filter` component IPs in manifests/config.env are ignored by the launch tasks. After recreating the filter by itself, recreate the API too (`chore api:restart`) to refresh its endpoint; `instance:restart` already recreates both.

---

## 9. Reference appendix — original docs mapping

For historical reference, source documents were:

| Current section | Source file(s) |
|-----------------|----------------|
| §1 Overview, §2 Changelog, §3 Architecture | PLAN.md, ADMIN_PLAN.md |
| §4.1 REST API | PLAN.md, ADMIN_PLAN.md, 2026-02-17-wire-endpoints.md |
| §4.2 Pipeline | PLAN.md, adapter-filters.md, 2026-02-17-bugfixes-wiring-design.md |
| §4.3 Gateways | PLAN.md, 2026-02-17-bugfixes, 2026-02-18-batch2, 2026-02-18-critical-items |
| §4.3 PROXY protocol | proxy-protocol.md |
| §4.3 Connection limiter / fail2ban | 2026-02-18-batch2-design/implementation, fail2ban-setup.md |
| §4.4 DNS providers | dns-providers.md |
| §4.5 Instant Mail Check | INSTANT-MAIL-CHECK.md, 2026-02-22-instant-mail-check.md |
| §4.6 Webmail | 2026-02-18-webmail-themes-settings-design/implementation |
| §4.7 Admin UI | ADMIN_PLAN.md, STAGE_2..STAGE_8 |
| §4.10 E2E | PLAN.md |
| §5.1 Blockers (admin-user backend) | STAGE_6_ADMIN_USERS_RBAC.md, ADMIN_PLAN.md |
| §5.2 Stage 5 | STAGE_5_PIPELINES_FILTERS.md |
| §5.2 Stage 2 | STAGE_2_DASHBOARD_DOMAINS.md |
| §5.2 Stage 3 | STAGE_3_MAILBOXES_ALIASES.md |
| §5.2 Stage 7 | STAGE_7_SETTINGS.md |
| §5.2 Stage 8 | STAGE_8_POLISH_TESTING.md |
| §5.3 Feb-2026 plans | 2026-02-17-*, 2026-02-18-* |
| §5.4 Backup | BACKUP_PLAN.md |
| §5.4 EAI | EAI_PLAN.md |
| Stage 4 complete (§2 Changelog) | STAGE_4_CHECKLIST.md, STAGE_4_FEATURES.md, STAGE_4_IMPLEMENTATION_COMPLETE.md, STAGE_4_SUMMARY.md, STAGE_4_TESTING_GUIDE.md, STAGE_4_QUEUE_MANAGEMENT.md |

These source documents have since been removed from the repository — completed work is tracked as GitHub issues, and their history remains in git (see §10).

---

## 10. Document maintenance

- This manual supersedes the retired plan documents; update it when a feature lands or a gap is identified.
- When a Feb-2026 design doc item (§5.3) is verified in code, move it into §4 with concrete file paths.
- `docs/adapter-filters.md`, `docs/dns-providers.md`, `docs/fail2ban-setup.md`, `docs/proxy-protocol.md` remain as-is — they are operational guides summarized in §4 but still useful at full length.

Gateway sign-in throttling and failure audit records use the mail client address stated by an authenticated IMAP, POP3, or SMTP submission gateway. Other certificates, public requests, and forwarded headers cannot supply that identity. IMAP and POP3 behind a TCP proxy still see the proxy address; only SMTP applies PROXY protocol.
