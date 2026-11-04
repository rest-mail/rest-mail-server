package api

import (
	"io/fs"
	"net/http"

	oapifly "github.com/antimatter-studios/go-oapifly"

	"github.com/rest-mail/rest-mail-server"
	"github.com/rest-mail/rest-mail-server/internal/api/endpoint"
	"github.com/rest-mail/rest-mail-server/internal/api/middleware"
	"github.com/rest-mail/rest-mail-server/internal/api/respond"
)

// What the API's middleware adds to every operation it wraps, for the operations registered
// with endpoint.Register (#669, go-oapifly#25). Each sits beside the middleware it describes
// where the route groups are built in routes.go.

// securitySchemes are the ways a client authenticates, named as openapi.yaml names them.
var securitySchemes = map[string]oapifly.SecurityScheme{
	"CookieAuth": {Type: "apiKey", In: "cookie", Name: "restmail_access",
		Description: "httpOnly session cookie set by POST /api/v1/auth/login and /api/v1/auth/refresh. " +
			"State-changing requests (POST/PUT/PATCH/DELETE) additionally require the double-submit CSRF header."},
	"BearerAuth": {Type: "http", Scheme: "bearer", BearerFormat: "JWT",
		Description: "JWT access token as an Authorization: Bearer header. Exempt from the CSRF check."},
	"GatewaySessionAuth": {Type: "http", Scheme: "bearer", BearerFormat: "rmgs",
		Description: "A protocol gateway's connection session token (rmgs_...) from POST /api/v1/gateway-sessions, as an " +
			"Authorization: Bearer header, sent only over the internal mTLS listener with the client certificate of the gateway " +
			"that opened it. It reaches what the mail client's credential reaches, never the admin routes. Exempt from the CSRF check."},
	"APIKeyAuth": {Type: "http", Scheme: "bearer", BearerFormat: "rmk",
		Description: "A scoped API key (rmk_...) as an Authorization: Bearer header, allowed only where both the key's " +
			"permissions and its owner's live grants cover the capability at the target. Exempt from the CSRF check."},
}

// defaultSecurity is what an operation needs when nothing says otherwise.
var defaultSecurity = []oapifly.SecurityRequirement{{"CookieAuth": nil}, {"BearerAuth": nil}}

var errorBody = oapifly.TypeOf[respond.ErrorResponse]()

func refusal(status int, description string) oapifly.EndpointResponse {
	return oapifly.EndpointResponse{Status: status, Description: description, Type: errorBody}
}

// Several middleware answer 403, each with its own code, so they share one description.
var refusedBeforeTheHandler = refusal(http.StatusForbidden,
	"Refused before the handler runs: setup_required (the account has not finished setup), csrf_failed "+
		"(a cookie session's unsafe request without the CSRF header) or forbidden (the session lacks the capability)")

var (
	// describedAdminSession is the admin group's authentication: a session or a scoped API
	// key, whose token is current. Refused API keys are throttled at
	// login's rate.
	describedAdminSession = oapifly.Middleware{
		Security: []oapifly.SecurityRequirement{{"CookieAuth": nil}, {"BearerAuth": nil}, {"APIKeyAuth": nil}},
		Responses: []oapifly.EndpointResponse{
			refusal(http.StatusUnauthorized, "unauthorized: no token, a bad one, or a session that has ended"),
			rateLimited("rate_limited: refused API keys, throttled at login's rate"),
			refusal(http.StatusServiceUnavailable, "unavailable: the session or grants check could not be made"),
		},
	}
	describedSetupDone = oapifly.Middleware{Responses: []oapifly.EndpointResponse{refusedBeforeTheHandler}}
	describedCSRF      = oapifly.Middleware{Responses: []oapifly.EndpointResponse{refusedBeforeTheHandler}}
	describedBodyCap   = oapifly.Middleware{Responses: []oapifly.EndpointResponse{
		refusal(http.StatusRequestEntityTooLarge, "request_too_large: the body is over the API's size cap"),
	}}
)

var (
	// describedPersonSession is the authentication of the routes that need a person: a
	// session from signing in, never a scoped API key, whose token is current.
	describedPersonSession = oapifly.Middleware{
		Security: defaultSecurity,
		Responses: []oapifly.EndpointResponse{
			refusal(http.StatusUnauthorized, "unauthorized: no token, a bad one, or a session that has ended"),
			refusal(http.StatusServiceUnavailable, "unavailable: the session check could not be made"),
		},
	}
	// describedMailSession is the mail routes' authentication: a session, a scoped API key,
	// or a protocol gateway's connection session. Refused API keys are throttled at login's rate.
	describedMailSession = oapifly.Middleware{
		Security: []oapifly.SecurityRequirement{{"CookieAuth": nil}, {"BearerAuth": nil}, {"APIKeyAuth": nil}, {"GatewaySessionAuth": nil}},
		Responses: []oapifly.EndpointResponse{
			refusal(http.StatusUnauthorized, "unauthorized: no token, a bad one, a session that has ended, or a gateway session that has ended"),
			rateLimited("rate_limited: refused API keys, throttled at login's rate"),
			refusal(http.StatusServiceUnavailable, "unavailable: the credential or session check could not be made"),
		},
	}
)

// rateLimited is a 429 with the Retry-After seconds the limiter writes.
func rateLimited(description string) oapifly.EndpointResponse {
	limited := refusal(http.StatusTooManyRequests, description)
	limited.Headers = map[string]oapifly.ResponseHeader{
		"Retry-After": {Description: "Seconds until a request may be made again", Required: true, Type: oapifly.TypeOf[int]()},
	}
	return limited
}

// describedThrottle is login's per-client-IP limit on a route that checks a password.
func describedThrottle(wrap func(http.Handler) http.Handler) endpoint.Middleware {
	return endpoint.Middleware{Wrap: wrap, Describes: oapifly.Middleware{Responses: []oapifly.EndpointResponse{
		rateLimited("rate_limited: too many requests to the shared authentication throttle"),
	}}}
}

// describedOwnerThrottle is the owner endpoints' per-client-IP limit: login's rate, in a
// bucket of its own.
func describedOwnerThrottle(wrap func(http.Handler) http.Handler) endpoint.Middleware {
	return endpoint.Middleware{Wrap: wrap, Describes: oapifly.Middleware{Responses: []oapifly.EndpointResponse{
		rateLimited("rate_limited: too many requests to the owner endpoints' throttle"),
	}}}
}

// describedTLSRPTThrottle is TLS-RPT ingestion's per-IP rate limit (#183).
func describedTLSRPTThrottle(wrap func(http.Handler) http.Handler) endpoint.Middleware {
	return endpoint.Middleware{Wrap: wrap, Describes: oapifly.Middleware{Responses: []oapifly.EndpointResponse{
		rateLimited("rate_limited: too many reports from one address"),
	}}}
}

// describedAudit records a route's action in the audit log. Recording does not change the
// response or the authentication requirement.
func describedAudit(audit func(action string, options ...middleware.AuditOption) func(http.Handler) http.Handler) func(string, ...middleware.AuditOption) endpoint.Middleware {
	return func(action string, options ...middleware.AuditOption) endpoint.Middleware {
		return endpoint.Middleware{Wrap: audit(action, options...)}
	}
}

// describedCapability makes a capability check a route is registered behind: it requires the
// capability as a role on every scheme, and answers 403 forbidden without it.
func describedCapability(check func(capability string) func(http.Handler) http.Handler) func(capability string) endpoint.Middleware {
	return func(capability string) endpoint.Middleware {
		return endpoint.Middleware{
			Wrap: check(capability),
			Describes: oapifly.Middleware{
				Roles:     []string{capability},
				Responses: []oapifly.EndpointResponse{refusedBeforeTheHandler},
			},
		}
	}
}

// Description is the API description generated from the registered routes, with the
// example pairs merged in, and the warnings about the routes.
func (rt *Routers) Description(version string) (map[string]interface{}, []string) {
	g := rt.generator(version)
	doc := g.Generate()
	var warnings []string
	for _, w := range g.Report() {
		if !exampleKinds[w.Kind] {
			warnings = append(warnings, w.Message)
		}
	}
	return doc, warnings
}

// exampleKinds are the warnings about openapi-example.json, which its own test holds to
// the description (examples_test.go), rather than the description's.
var exampleKinds = map[oapifly.WarningKind]bool{
	oapifly.WarnExamplesUnreadable: true,
	oapifly.WarnExampleOrphaned:    true,
	oapifly.WarnExampleMissing:     true,
	oapifly.WarnExampleInvalid:     true,
}

// generator is the generator of the API description: the registered routes, and the
// example pairs in openapi-example.json (#625).
func (rt *Routers) generator(version string) *oapifly.Generator {
	return describe(rt.Registry, version)
}

// describe is the generator of the description of the routes registry holds, with the
// example pairs in openapi-example.json, as /api/docs/openapi.json serves it.
func describe(registry *endpoint.Registry, version string) *oapifly.Generator {
	return describeWith(registry, version, restmail.Examples)
}

// describeWith is describe with its example pairs read from examples.
func describeWith(registry *endpoint.Registry, version string, examples fs.FS) *oapifly.Generator {
	return describeWithScope(registry, version, examples, strictAreaScope())
}

// describeWithScope is describeWith with the operations whose warnings Check fails on
// given, so a test can show what the strict areas catch.
func describeWithScope(registry *endpoint.Registry, version string, examples fs.FS, strict oapifly.StrictScope) *oapifly.Generator {
	g := oapifly.New(oapifly.Config{
		Title:           "REST Mail API",
		Description:     "Human sessions that prove a second factor carry auth_time: the original sign-in time, preserved across refresh. Refresh changes iat but never reopens the sudo window. Machine credentials never carry this proof. Sensitive actions require 2FA; administrative/read/sending grants, credential creation, password/2FA changes and audit access additionally require proof within 15 minutes. FRESH_TWO_FACTOR_WINDOW may shorten that window; invalid, non-positive or longer values refuse startup. Missing or stale proof returns 403 recent_two_factor_required so clients can sign in again. Initial authenticator enrollment and forced password setup before any factor exists remain available; once a factor is enrolled, sign in with it before changing the password.",
		Version:         version,
		SecuritySchemes: securitySchemes,
		Security:        defaultSecurity,
		Examples:        examples,
		ExamplesFile:    "openapi-example.json",
		Strict:          strict,

		ExampleRequirements: exampleRequirements,
	})
	g.Register(withResponseLinks(registry.Endpoints())...)
	g.Generate()["jsonSchemaDialect"] = "http://json-schema.org/draft-07/schema#"
	withItemFormats(g.Generate())
	withPathConstraints(g.Generate())
	withRequestConstraints(g.Generate())
	return g
}

// exampleRequirements is what an example pair may say proving it needs (#1236): the
// principal it is sent as, a body the description cannot hold, a limit spent, a
// dependency fault, or state the seeded fixtures do not have (an authenticator, an
// owner key, a grant in a given mode, a pipeline that discards). A pair that requires
// none of these runs as the fixture admin against the seeded data, which is what the
// live contract run provides.
var exampleRequirements = map[string][]string{
	"principal": {"anonymous", "without_capability"},
	"body":      {"over_cap", "malformed", "compressed", "unsupported_media"},
	"limit":     {"rate", "message_size"},
	"fault":     {"database", "database_pool", "session_store", "permission_store", "context_cancelled", "sidecar_response", "error_adapter", "acme_responder"},
	"network":   {"outside_metrics_allowlist", "restmail_delivery_auth", "without_gateway_certificate"},
	"state": {
		// Native rule cases are established through the production API on
		// PostgreSQL by TestStructuredRuleNamedExamples: an empty account, a
		// structured rule, an unconverted script, or a delivered effect whose
		// action/field determines whether undo can succeed (#2108).
		"no_account_rules", "structured_rule", "raw_sieve", "forward_effect", "changed_rule_effect",
		"password_only_session", "stale_two_factor_session",
		"own_session", "automatic_with_undo_window", "open_undo_window", "undone_entry", "closed_undo_window",
		"ledger_with_an_undo", "two_factor_session_with_undo_window",
		"send_as_grant", "send_on_behalf_grant", "read_only_mailbox_grant",
		"active_grant", "active_policy", "calendar_invitation", "client_secret", "discarding_pipeline", "dkim_revocation", "eligible_grant",
		"enrolled_authenticator", "enrollment_disabled", "event_stream", "existing_device", "existing_grant", "existing_link", "existing_policy", "existing_script",
		"full_mailbox", "future_time",
		// An account a new grant names that holds no grant of that role at that
		// scope, granted by a two-factor session (#1162): the live authorization
		// run makes one per request, as it cannot provide two_factor_session,
		// which other examples name for changes to the run's own data.
		"grant_holder",
		"held_by_domain_limit", "held_message", "known_password", "mail_host_unconfigured", "own_account", "owner_key",
		"pending_enrollment", "pending_recovery_email", "quarantined_message", "recovery_email_token", "recovery_email_unconfigured",
		// An account the request names, not the caller's, enrolled in 2FA, whose
		// current code and an unspent recovery code the sender holds (#1162):
		// the live authorization run makes one per request, which it cannot do
		// for enrolled_authenticator, the caller's own account.
		"recoverable_account",
		"revoked_client_secret", "sessions_restricted", "spent_send_limit", "two_factor_off", "two_factor_session", "verified_recovery_email",
		// What the live run's seeded data cannot be in (#1334): a record the
		// request meets or misses that the run's own fixtures make otherwise.
		"concurrent_change", "deleted_account", "existing_contact", "existing_domain", "existing_draft", "existing_folder",
		"last_superadmin", "missing_recipient", "no_authenticator", "no_master_key", "retired_domain", "uncertified_domain", "unhosted_domain",
		"acme_enabled", "acme_issued_token", "expunged_messages", "disposable_data",
		// The live run's accounts stay active: others sign in as them.
		"inactive_account",
		// The signing keys a RESTMAIL delivery's signature is checked against over DNS.
		"dkim_key_published", "dkim_key_lookup_failing",
		// A received list message whose List-Unsubscribe target the request reaches: a
		// mailto: address, or a one-click HTTPS target served by the test (#1575).
		"unsubscribe_target",
		// A database without pg_stat_statements preloaded (#1629): the live
		// run's chart-installed Postgres preloads it.
		"pg_stat_statements_not_loaded",
		// A server that lists no owner keys and no status keys (#1162): the
		// owner endpoints' 409s. The live authorization run registers an owner
		// key (owner_key), so it cannot send them; in process they are proven
		// on a server with an empty owner registry.
		"no_owner_keys",
	},
}

// The preview limit applies per IP before binding or running the engine.
var describedPipelineTestThrottle = oapifly.Middleware{Responses: []oapifly.EndpointResponse{
	{Status: http.StatusTooManyRequests, Description: "rate_limited: pipeline preview limit exceeded", Type: errorBody, Headers: map[string]oapifly.ResponseHeader{"Retry-After": {Description: "Seconds until another preview is allowed", Required: true, Type: oapifly.TypeOf[int]()}}},
}}

// Resource checks resolve the mailbox or source domain before binding. A failed lookup
// answers 503; a missing or out-of-scope target answers the existing 403.
func describedResourceCapability(check func(string) func(http.Handler) http.Handler) func(string) endpoint.Middleware {
	return func(capability string) endpoint.Middleware {
		m := describedCapability(check)(capability)
		m.Describes.Responses = append(m.Describes.Responses,
			refusal(http.StatusServiceUnavailable, "unavailable: the resource scope could not be checked"))
		return m
	}
}
func describedMailboxCapability(check func(string) func(http.Handler) http.Handler) func(string) endpoint.Middleware {
	return describedResourceCapability(check)
}
func describedAliasCapability(check func(string) func(http.Handler) http.Handler) func(string) endpoint.Middleware {
	return describedResourceCapability(check)
}

// Grant changes and escalation require a person's session, never a machine key.
var describedSessionOnly = oapifly.Middleware{
	Security: []oapifly.SecurityRequirement{{"CookieAuth": nil}, {"BearerAuth": nil}},
	Responses: []oapifly.EndpointResponse{
		refusal(http.StatusUnauthorized, "unauthorized: authentication required"),
		refusal(http.StatusForbidden, "session_required: sign in with your password to manage eligible permissions"),
	},
}

var describedAuthThrottle = oapifly.Middleware{Responses: []oapifly.EndpointResponse{
	{Status: http.StatusTooManyRequests, Description: "rate_limited: login's per-IP limit", Type: errorBody,
		Headers: map[string]oapifly.ResponseHeader{"Retry-After": {Description: "Seconds until another try is allowed", Required: true, Type: oapifly.TypeOf[int]()}}},
}}

// describedAuditRead records every audit read, including a capability refusal.
// Recording does not change the response or the authentication requirement.
func describedAuditRead(wrap func(http.Handler) http.Handler) endpoint.Middleware {
	return endpoint.Middleware{Wrap: wrap}
}

// describedSecurityHeaders is attached only to the listener that installs the middleware.
func describedSecurityHeaders(cfg middleware.SecurityHeadersConfig) func(string) map[string]oapifly.ResponseHeader {
	return func(path string) map[string]oapifly.ResponseHeader {
		headers := map[string]oapifly.ResponseHeader{}
		for name, values := range middleware.SecurityHeaderValues(cfg, path) {
			headers[name] = oapifly.ResponseHeader{Description: values[0], Required: true}
		}
		return headers
	}
}

// describedSessionPasswords is the gateway session open route's check of the
// mail client's address and password (middleware.SessionPasswords): refusals
// are recorded and throttled at login's rate.
var describedSessionPasswords = oapifly.Middleware{
	Responses: []oapifly.EndpointResponse{
		refusal(http.StatusBadRequest, "credential_required: the body holds no address or no password"),
		refusal(http.StatusUnauthorized, "unauthorized, app_password_required or setup_required: the address and password were refused"),
		rateLimited("rate_limited: refused passwords, throttled at login's rate"),
		refusal(http.StatusServiceUnavailable, "unavailable: the password could not be checked"),
	},
}
