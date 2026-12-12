package api

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	chimw "github.com/go-chi/chi/v5/middleware"
	"github.com/go-chi/cors"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	acmeclient "github.com/rest-mail/rest-mail-server/internal/acme"
	"github.com/rest-mail/rest-mail-server/internal/api/endpoint"
	"github.com/rest-mail/rest-mail-server/internal/api/handlers"
	"github.com/rest-mail/rest-mail-server/internal/api/middleware"
	"github.com/rest-mail/rest-mail-server/internal/attachmentstore"
	"github.com/rest-mail/rest-mail-server/internal/audit"
	"github.com/rest-mail/rest-mail-server/internal/auth"
	"github.com/rest-mail/rest-mail-server/internal/bootstrap"
	"github.com/rest-mail/rest-mail-server/internal/config"
	"github.com/rest-mail/rest-mail-server/internal/db/models"
	"github.com/rest-mail/rest-mail-server/internal/db/repositories"
	"github.com/rest-mail/rest-mail-server/internal/dns"
	"github.com/rest-mail/rest-mail-server/internal/grants"
	"github.com/rest-mail/rest-mail-server/internal/messagestore"
	"github.com/rest-mail/rest-mail-server/internal/metrics"
	pipelineobs "github.com/rest-mail/rest-mail-server/internal/metrics/observer"
	"github.com/rest-mail/rest-mail-server/internal/netallow"
	"github.com/rest-mail/rest-mail-server/internal/pipeline"
	"github.com/rest-mail/rest-mail-server/internal/pipeline/filters" // register built-in filters via init() + DB-backed factories
	"github.com/rest-mail/rest-mail-server/internal/ratelimit"
	"github.com/rest-mail/rest-mail-server/internal/sendlimits"
	"github.com/rest-mail/rest-mail-server/internal/trace"
	"gorm.io/gorm"
)

// Routers bundles the HTTP handlers a running API exposes. Public is always
// present. Internal is non-nil only when internal mTLS is enabled: it serves
// the gateway-facing machine-to-machine routes (recipient checks + inbound
// delivery) and is meant to be served on a dedicated listener that requires a
// verified gateway client certificate. When internal mTLS is disabled those
// routes live on Public (tokenless), preserving pre-mTLS behavior.
type Routers struct {
	Public   http.Handler
	Internal http.Handler

	// Recorder is the async per-message trace sink shared by the delivery
	// handlers. It owns a background goroutine; callers that manage a server
	// lifecycle (cmd/api) must call Routers.Close on shutdown to flush it.
	Recorder *trace.Recorder

	// Messages is the mail handler, exposed so the server can start the
	// scheduled-send loop it owns. Not started here: route tests, which have
	// no mail to send, must not start a background sender.
	Messages *handlers.MessageHandler

	// Registry holds every route registered with endpoint.Register: the types
	// each one takes and answers, from which the API description is generated.
	// A route mounted without it is on the shrinking list the route-registry
	// test keeps (#669).
	Registry *endpoint.Registry

	// push is push notifications, when configured; its dispatcher owns a
	// goroutine that Routers.Close stops.
	push *pushService

	// sendLimits and recoverFailures are the per-account send limits and the
	// per-address recovery budget the routes above use, kept so a router test
	// can move their clocks instead of waiting an hour.
	sendLimits      *sendlimits.Service
	recoverFailures *middleware.FailureBudget
	signInTarpit    *middleware.SignInTarpit
}

// Close releases background resources owned by the routers — currently the trace
// recorder, whose buffered traces are flushed and whose goroutine is stopped.
// Safe to call on a zero/never-started recorder.
func (rt *Routers) Close() {
	if rt == nil {
		return
	}
	rt.push.close()
	rt.Recorder.Shutdown()
}

// NewRouter creates and configures the chi router with all API routes and
// returns the public handler. It is the entry point for callers that do not
// run a separate internal mTLS listener (tests, tooling).
// The acmeClient parameter is optional; pass nil when ACME is disabled.
// sessionCheck builds the check that refuses tokens from before the account's
// sessions last ended, from the router's session cache. A variable so this
// package's route tests, which run on a database that fails every query in
// order to test the capability gates alone, can stand it aside; the check
// itself is tested against a real database.
var sessionCheck = cachedSessionCheck

func cachedSessionCheck(cache *handlers.SessionCache) middleware.SessionCurrent {
	return cache.Current
}

// heldGrants builds what RequireCapability reads an account's grants from:
// the router's grants cache. A variable for the same reason as sessionCheck;
// the grants themselves are tested against a real database.
var heldGrants = cachedHeldGrants

func cachedHeldGrants(cache *grants.Cache) middleware.HeldGrants {
	return cache.Held
}

func NewRouter(db *gorm.DB, jwtService *auth.JWTService, cfg *config.Config, dnsProvider dns.Provider, acmeClient ...*acmeclient.Client) http.Handler {
	return NewRouters(db, jwtService, cfg, dnsProvider, acmeClient...).Public
}

// NewRouters builds the public handler and, when cfg.InternalMTLSEnabled is
// true, the internal mTLS handler. Both share the same handler instances — most
// importantly the same SSE broker and pipeline engine — so inbound deliveries
// arriving on the internal listener still publish real-time events to webmail
// clients subscribed on the public listener.
func NewRouters(db *gorm.DB, jwtService *auth.JWTService, cfg *config.Config, dnsProvider dns.Provider, acmeClient ...*acmeclient.Client) *Routers {
	r := chi.NewRouter()
	registry := endpoint.NewRegistry()
	publicRoutes := func(router chi.Router) endpoint.Routes {
		rs := endpoint.Routes{Router: router, Registry: registry}
		if cfg.SecurityHeadersEnabled {
			rs.ResponseHeaders = describedSecurityHeaders(middleware.SecurityHeadersConfig{HSTSMaxAgeSeconds: cfg.HSTSMaxAgeSeconds})
		}
		return rs
	}

	// Global middleware
	//
	// A forwarded header (X-Forwarded-For) is honored only when the direct TCP peer
	// is a configured trusted proxy (PROXY_PROTOCOL_TRUSTED_CIDRS). The allowlist is
	// empty by default, so out of the box the genuine socket peer is always used and
	// a public client cannot spoof its source IP. This one allowlist governs both
	// the metrics network-gate and the RealIP rewrite below.
	trustedProxies := netallow.New("api-proxy", cfg.ProxyProtocolTrustedCIDRs)

	// Security headers (OSI-11) — HSTS/nosniff/frame-deny/referrer-policy/CSP on
	// every response, so they come before any middleware that can answer on its
	// own, the metrics gate's 404 included. Opt-out via SECURITY_HEADERS_ENABLED
	// for deployments that terminate these at a reverse proxy.
	if cfg.SecurityHeadersEnabled {
		r.Use(middleware.SecurityHeaders(middleware.SecurityHeadersConfig{
			HSTSMaxAgeSeconds: cfg.HSTSMaxAgeSeconds,
		}))
	}
	// Metrics network-gate (OSI-12) MUST come before the RealIP rewrite so
	// it evaluates the genuine TCP peer, not a client-spoofable X-Forwarded-For. It
	// restricts /metrics to internal CIDRs (default loopback + RFC1918, so the
	// in-cluster Prometheus scrape keeps working) and 404s any other peer; every
	// non-/metrics path passes straight through.
	r.Use(middleware.MetricsAllowlist(middleware.MetricsAllowlistConfig{
		Path:           "/metrics",
		Allow:          netallow.New("api-metrics", cfg.MetricsAllowedCIDRs()),
		TrustedProxies: trustedProxies,
	}))
	r.Use(middleware.RequestID)
	r.Use(middleware.Tracing)
	r.Use(handlers.TwoFactorWindow(cfg.FreshTwoFactorWindow))
	// TrustedRealIP replaces chi's RealIP: it resolves the client IP from
	// X-Forwarded-For ONLY for trusted-proxy peers and writes it into RemoteAddr, so
	// the auth rate limiter, the RESTMAIL delivery-auth gate, and the negative-lookup
	// tarpit — all of which key on RemoteAddr — cannot be fooled by a spoofed header.
	r.Use(middleware.TrustedRealIP(trustedProxies))
	r.Use(chimw.Logger)
	r.Use(chimw.Recoverer)
	r.Use(cors.Handler(cors.Options{
		AllowedOrigins:   cfg.CORSAllowedOrigins,
		AllowedMethods:   []string{"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"},
		AllowedHeaders:   []string{"Accept", "Authorization", "Content-Type", "Idempotency-Key", auth.CSRFHeaderName},
		AllowCredentials: true,
		MaxAge:           300,
	}))
	r.Use(metrics.HTTPMetrics)

	// Initialize handlers
	// What each account may do is read from its grants on every request,
	// through a cache that every grant change made here empties at once
	// (#345).
	grantCache := grants.NewCache(db, grants.CacheTTL)
	grantH := handlers.NewGrantHandler(db, grantCache, cfg.MasterKey)
	// Whether a session is still current (its account active, its token from
	// the account's credential epoch) is read on every request too, through a
	// cache that every change made here that ends an account's sessions
	// empties for that account at once (#354).
	sessions := handlers.NewSessionCache(db, handlers.SessionCacheTTL)
	sessionCurrent := sessionCheck(sessions)

	healthH := handlers.NewHealthHandler(db, jwtService)
	authH := handlers.NewAuthHandler(db, jwtService, cfg.MasterKey, sessions)
	recoveryEmailH := handlers.NewRecoveryEmailHandler(db, authH, cfg.RecoveryEmailBaseURL)
	invitationH := handlers.NewInvitationHandler(db, authH, cfg.TOTP2FAEnabled && cfg.MasterKey != "")
	twofaH := handlers.NewTwoFactorHandler(db, cfg.MasterKey, cfg.TOTP2FAEnabled, sessions)
	domainH := handlers.NewDomainHandler(db, dnsProvider, grantCache)
	domainH.SetMasterKey(cfg.MasterKey)
	domainH.SetMailServer(cfg.GatewayHostname, cfg.MasterKey, dns.ClientPorts{Submission: cfg.SMTPPortSubmissionTLS, IMAP: cfg.IMAPTLSPort, POP3: cfg.POP3TLSPort})
	mailboxH := handlers.NewMailboxHandler(db, grantCache, sessions)
	aliasH := handlers.NewAliasHandler(db)
	broker := handlers.NewSSEBroker()
	eventH := handlers.NewEventHandler(db, broker, sessionCurrent)
	accountH := handlers.NewAccountHandler(db, grantCache, cfg.MasterKey, cfg.MaxOwnedAccounts)
	searchH := handlers.NewSearchHandler(db)
	attachmentStore := attachmentstore.NewS3(cfg.Attachments)
	attachmentH := handlers.NewAttachmentHandler(db, attachmentStore)
	messageImportH := handlers.NewMessageImportHandler(db, cfg.SMTPMaxMessageSize, attachmentStore, broker)
	messageTransferH := handlers.NewMessageTransferHandler(db, broker)
	exportSessionH := handlers.NewExportSessionHandler(db)
	contactH := handlers.NewContactHandler(db)
	vacationH := handlers.NewVacationHandler(db)
	agentH := handlers.NewAgentHandler(db, cfg.AgentUndoWindow)
	sieveH := handlers.NewSieveHandler(db)
	senderRuleH := handlers.NewSenderRuleHandler(db)
	suppressionH := handlers.NewSuppressionHandler(db)
	queueH := handlers.NewQueueHandler(db)
	banH := handlers.NewBanHandler(db)
	logH := handlers.NewLogHandler(db)
	dkimH := handlers.NewDKIMHandler(db, cfg.MasterKey)
	certH := handlers.NewCertificateHandler(db, cfg.MasterKey)
	testH := handlers.NewTestHandler(db, cfg)
	testH.ResetRuntime(broker, sessions, authH, recoveryEmailH)
	testH.OnReset(grantCache.Invalidate)
	testH.OnReset(filters.ResetRateLimit)
	rateLimit := func(settings middleware.RateLimitConfig) func(http.Handler) http.Handler {
		throttle, reset := middleware.ResettableRateLimit(settings)
		testH.OnReset(reset)
		return throttle
	}
	mtastsH := handlers.NewMTASTSHandler(db)
	relayH := handlers.NewRelayHandler(db, cfg.MasterKey)
	tlsrptH := handlers.NewTLSReportHandler(db)
	statsH := handlers.NewStatsHandler(db)
	auditH := handlers.NewAuditHandler(db)

	// The audit log (#343): sign-ins and every administrative change are
	// recorded at the edge, by middleware on the routes below. Each Audit sits
	// after the JWT middleware, to see who is acting, and after the rate limit
	// of a route anyone may call, so nobody can write to the log faster than
	// that limit allows.
	auditor := middleware.NewAuditor(
		func(e *models.AuditEntry) error { return audit.Append(db, e) },
		func(kind, name string) (*uint, error) { return audit.ActorID(db, kind, name) },
		jwtService,
	)
	auditLog := auditor.Audit

	// A mail client's password reaches the API only when a protocol gateway
	// opens a connection session for it (#1586): an app password (#344) or one
	// of the account's passwords, in the open request's body. There is no HTTP
	// Basic. Each refusal is recorded, and refusals (of passwords and of API
	// keys) are throttled at login's rate (see middleware.SessionPasswords).
	var credentialRefusals *middleware.RateLimitConfig
	if cfg.AuthRateLimitEnabled {
		credentialRefusals = &middleware.RateLimitConfig{RPS: cfg.AuthRateLimitRPS, Burst: cfg.AuthRateLimitBurst}
	}
	sessionPasswords := middleware.NewSessionPasswords(handlers.PasswordVerifier(db), auditor.CredentialRefused, credentialRefusals,
		handlers.GatewaySignsInMailClients(middleware.DefaultGatewayServices))
	// Every way of guessing an account's password waits the same, and the
	// counts are shared: see middleware.SignInTarpit (#1643).
	var signInTarpit *middleware.SignInTarpit
	if cfg.AuthRateLimitEnabled {
		signInTarpit = middleware.NewSignInTarpit()
		testH.OnReset(signInTarpit.Reset)
	}
	sessionPasswords.SetTarpit(signInTarpit)
	authH.SetSignInTarpit(signInTarpit)
	accountH.SetSignInTarpit(signInTarpit)
	credentialH := handlers.NewCredentialHandler(db)
	// Protocol gateway connection sessions (#1586): a gateway, identified by its
	// mTLS client certificate on the internal listener, opens one when a mail
	// client signs in and sends its token on every call for that connection.
	gatewaySessionH := handlers.NewGatewaySessionHandler(db, middleware.DefaultGatewayServices)
	gatewaySessions := middleware.GatewaySessions(middleware.DefaultGatewayServices,
		repositories.GatewaySessionTokenPrefix, handlers.GatewaySessionVerifier(db))
	oauthH := handlers.NewOAuthHandler(db, jwtService)
	machineTokens := repositories.NewCredentialRepository(db).MachineTokenVerifier()
	apiKeys := middleware.NewAPIKeys(repositories.NewCredentialRepository(db).APIKeyVerifier(),
		func(r *http.Request, refusal *auth.CredentialRefusal) { auditor.CredentialRefused(r, "", refusal) }, credentialRefusals)

	// Register DB-backed filters that need a database connection.
	pipeline.DefaultRegistry.Register("extract_attachments", filters.NewExtractAttachmentsWithS3(attachmentStore))
	pipeline.DefaultRegistry.Register("greylist", filters.NewGreylist(db))
	pipeline.DefaultRegistry.Register("vacation", filters.NewVacation(db))
	pipeline.DefaultRegistry.Register("domain_allowlist", filters.NewDomainAllowlist(db))
	pipeline.DefaultRegistry.Register("contact_whitelist", filters.NewContactWhitelist(db))
	pipeline.DefaultRegistry.Register("recipient_check", filters.NewRecipientCheck(db))
	pipeline.DefaultRegistry.Register("sender_verify", filters.NewSenderVerify(db))
	// #178: bind dmarc_check to the deployment's trusted-ARC-sealer allowlist,
	// overriding the empty-allowlist default from init(). A passing ARC chain
	// overrides a DMARC failure only when its sealing domain is allowlisted; the
	// default (empty) keeps ARC informational so an untrusted sealer cannot bypass
	// the From domain's p=reject/quarantine.
	pipeline.DefaultRegistry.Register("dmarc_check", filters.NewDMARCCheckWithSealers(cfg.TrustedARCSealers()))
	// OSI-13: bind the sieve filter to the deployment's redirect allowlist,
	// overriding the deny-external default baked into the init() registration.
	sieveRedirect := cfg.SieveRedirect()
	pipeline.DefaultRegistry.Register("mail_rules", filters.NewNativeRulesWithPolicy(filters.SieveRedirectPolicy{
		AllowExternal: sieveRedirect.AllowExternal, AllowedDomains: sieveRedirect.AllowedDomains,
	}))
	pipeline.DefaultRegistry.Register("sieve", filters.NewSieveWithPolicy(filters.SieveRedirectPolicy{
		AllowExternal:  sieveRedirect.AllowExternal,
		AllowedDomains: sieveRedirect.AllowedDomains,
	}))
	// OSI-15: bind the external content-scanner filters to the deployment's shared
	// HMAC secret so verdicts are authenticated end-to-end (a plain-HTTP verdict
	// cannot be forged/downgraded). The adapters also default to fail-CLOSED
	// (defer) when the scanner is unreachable/errors. No scanner runs by default — these filters are active only when an
	// operator adds them to a pipeline, so the default pipeline is unaffected.
	scannerSecret := cfg.ScannerHMACSecret()
	pipeline.DefaultRegistry.Register("rspamd", filters.NewRspamdWithLimits(scannerSecret, cfg.RspamdMaxRequestBytes()))
	pipeline.DefaultRegistry.Register("clamav", filters.NewClamAVWithLimits(scannerSecret, cfg.ClamAVMaxRequestBytes()))
	pipeline.DefaultRegistry.Register("webhook", filters.NewWebhookWithLimit(cfg.WebhookMaxRequestBytes()))
	pipeline.DefaultRegistry.Register("duplicate", filters.NewDuplicateWithLimit(cfg.WebhookMaxRequestBytes()))
	// #160: javascript filters run on the deployment's sidecar, authenticated
	// with its token; a pipeline's config cannot point them elsewhere.
	jsSidecar := filters.JSSidecar{URL: cfg.JSFilterURL(), Token: cfg.JSFilterToken(), MaxBodyBytes: cfg.JSFilterMaxBodyBytes()}
	pipeline.DefaultRegistry.Register("javascript", filters.NewJavaScriptWithSidecar(jsSidecar))

	// The message-processing engine carries the metrics observer so real
	// inbound/outbound message flow emits pipeline metrics. The pipeline
	// preview/test handler uses a plain engine so admin "try this pipeline"
	// runs never pollute the aggregate metrics.
	pipelineEngine := pipeline.NewEngine(pipeline.DefaultRegistry, slog.Default(), pipelineobs.New())
	previewEngine := pipeline.NewEngine(pipeline.DefaultRegistry, slog.Default())
	// OSI-18: apply the configured fail-open/closed action for unknown or errored
	// filters. The engine defaults to fail-closed (defer); this lets an operator
	// choose (e.g. "continue" to fail open).
	filterErrAction := pipeline.Action(cfg.PipelineFilterErrorAction())
	pipelineEngine.SetFilterErrorAction(filterErrAction)
	previewEngine.SetFilterErrorAction(filterErrAction)
	// Per-filter execution backstop: a hung/deadlocked filter is abandoned after
	// this and routed through the fail-closed policy above, so it can never wedge
	// delivery. Combined with the engine's panic recovery, a single misbehaving
	// filter is always contained to its own step.
	filterTimeout := cfg.PipelineFilterTimeout()
	pipelineEngine.SetFilterTimeout(filterTimeout)
	previewEngine.SetFilterTimeout(filterTimeout)
	// One deadline for each run of a pipeline, all its filters together (#2107),
	// so many slow filters cannot add up past it; an overrun takes the same
	// policy as one filter's timeout.
	totalTimeout := cfg.PipelineTotalTimeout()
	pipelineEngine.SetTotalTimeout(totalTimeout)
	previewEngine.SetTotalTimeout(totalTimeout)

	// Async per-message trace recorder: durable MessageTrace rows are written off
	// the hot path by one background goroutine, so a slow/failed DB drops traces
	// (drop-on-full) but never blocks or fails message processing. Injected into
	// the delivery handlers; stopped/flushed via Routers.Close on shutdown.
	//
	// PR4 sampling/retention: happy-path traces are kept at cfg.TraceSampleRate
	// (anomalies always 100%); recorded traces get an expires_at horizon
	// (cfg.TraceRetention) for the pruner. Aggregate counts are unaffected — they
	// come from the always-on metrics, not these sampled rows.
	traceRecorder := trace.NewRecorder(db, trace.Config{
		SampleRate: cfg.TraceSampleRate,
		Retention:  cfg.TraceRetention(),
	})
	traceRecorder.Start()

	messageH := handlers.NewMessageHandler(db, broker, pipelineEngine, cfg.MasterKey, traceRecorder)
	if sources, err := messagestore.NewSources(db, cfg); err == nil {
		messageH.SetMessageSources(sources)
		testH.SetMessageSources(sources)
		messageH.SetMessageSpoolDir(cfg.Messages.SpoolDir)
	} else if cfg.Attachments.Type != "" {
		slog.Error("configure message sources", "error", err)
	}
	tlsReportEmail := handlers.NewTLSReportEmailReceiver(db, cfg.TLSRPTReportAddress)
	messageH.SetTLSReportEmailReceiver(tlsReportEmail)
	messageH.SetForwardStorage(cfg.SMTPMaxMessageSize, attachmentStore)
	// Send-path abuse limits (#184): a per-message recipient cap and a per-account
	// send rate limiter, mirroring the SMTP submission caps (#171) so the webmail/API
	// send path (and the draft-send / forward paths that delegate to it) cannot be
	// used to fan out unlimited bulk mail. The limiter is shared across all requests.
	messageH.SetSendLimits(
		cfg.APIMaxRecipientsPerMessage,
		ratelimit.NewSubmissionLimiter(cfg.APISendRateLimitPerMinute, cfg.APISendRateLimitPerHour),
	)
	sendLimits := sendlimits.FromConfig(cfg.SendLimits)
	messageH.SetLayeredSendLimits(sendLimits)
	// Push notifications (#363): off, with no devices routes, unless APNs is
	// configured. New mail in an INBOX goes to the phones of the sessions that
	// list the mailbox, and a logout takes its session's phones with it.
	pushSvc := newPushService(db, cfg)
	if pushSvc != nil {
		messageH.SetNewMailNotifier(pushSvc.dispatcher)
		authH.SetPushDevices(pushSvc.store)
	}
	pipelineH := handlers.NewPipelineHandler(db, previewEngine, jsSidecar)
	restmailDeliverAuth := cfg.RestmailDeliverAuth()
	restmailH := handlers.NewRestmailHandler(db, pipelineEngine, traceRecorder, handlers.RestmailTarpitConfig{
		Enabled: cfg.RestmailTarpitEnabled,
		Base:    cfg.RestmailTarpitBase,
		Max:     cfg.RestmailTarpitMax,
	}, handlers.RestmailDeliverAuthConfig{
		Strict:       restmailDeliverAuth.Strict,
		TrustedCIDRs: restmailDeliverAuth.TrustedCIDRs,
	})
	restmailH.SetTLSReportEmailReceiver(tlsReportEmail)
	restmailH.SetLocalDelivery(messageH)

	// ═══════════════════════════════════════════════════════════════
	// API root — version and discovery (no auth)
	// ═══════════════════════════════════════════════════════════════
	// Registered with what this server is, below, where the owner endpoints' throttle is.

	// ═══════════════════════════════════════════════════════════════
	// API Documentation (no auth)
	// ═══════════════════════════════════════════════════════════════
	registerDocs(publicRoutes(r))

	// ═══════════════════════════════════════════════════════════════
	// Health — public liveness probe (no auth, always 200 when up). The handler
	// additionally surfaces the certificate inventory/expiry, but ONLY to a valid
	// admin token; unauthenticated callers receive the liveness response only.
	// ═══════════════════════════════════════════════════════════════
	healthH.Register(publicRoutes(r))
	healthH.RegisterPublicStatus(publicRoutes(r))

	// ═══════════════════════════════════════════════════════════════
	// Prometheus metrics (no auth)
	// ═══════════════════════════════════════════════════════════════
	// Key and certificate inventory belong to the API, rather than each
	// protocol gateway, so each is one set of series per installation.
	// A router-local registry avoids retaining DB handles in the global registry.
	inventoryRegistry := prometheus.NewRegistry()
	inventoryRegistry.MustRegister(metrics.NewDKIMKeyAgeCollector(db), metrics.NewCertExpiryCollector(db))
	registerMetrics(publicRoutes(r), promhttp.InstrumentMetricHandler(prometheus.DefaultRegisterer,
		promhttp.HandlerFor(prometheus.Gatherers{
			prometheus.DefaultGatherer, inventoryRegistry,
		}, promhttp.HandlerOpts{})))

	// ═══════════════════════════════════════════════════════════════
	// Email client auto-configuration (no auth)
	// ═══════════════════════════════════════════════════════════════
	autoconfigH := handlers.NewAutoconfigHandler(db, cfg.GatewayHostname)
	autoconfigH.Register(publicRoutes(r), handlers.AutoconfigRouteChecks{
		AutodiscoverBody: endpoint.Middleware{Wrap: middleware.MaxBodyBytes(handlers.AutodiscoverMaxBody), Describes: describedBodyCap},
	})

	// ═══════════════════════════════════════════════════════════════
	// MTA-STS policy (no auth — served to external MTAs per RFC 8461)
	// ═══════════════════════════════════════════════════════════════
	mtastsH.RegisterPolicyFile(publicRoutes(r))

	// ═══════════════════════════════════════════════════════════════
	// TLS-RPT report ingestion (no auth — receives reports from external MTAs per RFC 8460)
	//
	// Unauthenticated, so it is throttled per client IP (issue #183) to stop it
	// being used as a storage write-amplification vector. The handler additionally
	// caps the body size and the number of policy entries, and stores reports only
	// for domains this server hosts.
	// ═══════════════════════════════════════════════════════════════
	tlsrptThrottle := func(next http.Handler) http.Handler { return next }
	if cfg.TLSRPTRateLimitEnabled {
		tlsrptThrottle = rateLimit(middleware.RateLimitConfig{
			RPS:   cfg.TLSRPTRateLimitRPS,
			Burst: cfg.TLSRPTRateLimitBurst,
		})
	}
	tlsrptH.RegisterReceive(publicRoutes(r), describedTLSRPTThrottle(tlsrptThrottle))

	// ═══════════════════════════════════════════════════════════════
	// ACME HTTP-01 challenge (no auth — served to ACME CA for domain validation)
	// ═══════════════════════════════════════════════════════════════
	if len(acmeClient) > 0 && acmeClient[0] != nil {
		registerACME(publicRoutes(r), acmeClient[0].ChallengeHandler())
	}

	// ═══════════════════════════════════════════════════════════════
	// Auth (no JWT). Login (credential verification) and refresh (token
	// minting) are throttled per client IP to blunt brute-force /
	// credential-stuffing; logout carries no such risk. The limiter is a
	// dependency-free per-IP token bucket (see middleware.RateLimit) and is
	// bounded so ordinary interactive use is unaffected.
	// ═══════════════════════════════════════════════════════════════
	authThrottle := func(next http.Handler) http.Handler { return next }
	if cfg.AuthRateLimitEnabled {
		authThrottle = rateLimit(middleware.RateLimitConfig{
			RPS:   cfg.AuthRateLimitRPS,
			Burst: cfg.AuthRateLimitBurst,
		})
	}
	// Sign-in, refresh and recovery (below) are throttled like login; logout is
	// unthrottled, so only a logout that names a session is recorded.
	signInChecks := handlers.SessionRouteChecks{Throttle: describedThrottle(authThrottle), Audit: describedAudit(auditLog)}
	// Redeeming a single-use token minted by the operator command (restmail-api
	// mint-token) or for an owner key, reset (registered with sign-in), lets an
	// admin who has lost every way in back in. Throttled like login: it
	// guesses at a secret.
	// Self-service password reset with the authenticator and a recovery code
	// the account set up in advance (#124). Throttled like login, and each
	// address may be refused only 5 times, then once per 15 minutes, so
	// guesses spread across many IPs still cannot add up against one account.
	var recoverFailures *middleware.FailureBudget
	if cfg.AuthRateLimitEnabled {
		recoverFailures = middleware.NewFailureBudget(middleware.RateLimitConfig{
			RPS:   1.0 / (15 * 60),
			Burst: 5,
			TTL:   2 * time.Hour,
		})
		authH.SetRecoverFailures(recoverFailures)
	}
	publicAuth := publicRoutes(r.With(middleware.MaxBodyBytes(cfg.APIMaxBodyBytes))).Describing(describedBodyCap)
	authH.RegisterSignIn(publicAuth, signInChecks)
	oauthH.Register(publicAuth, signInChecks)
	recoveryEmailH.RegisterPublic(publicAuth, signInChecks)
	invitationH.RegisterPublic(publicRoutes(r.With(middleware.MaxBodyBytes(cfg.APIMaxBodyBytes))).Describing(describedBodyCap), signInChecks)
	// Owners prove themselves with a key registered in PostgreSQL: sign a
	// challenge, get a reset-admin token to redeem above. Throttled at
	// login's rate, but in a bucket of its own: the CLI's requests must not use
	// up the budget the owner then needs to sign in. main has already refused
	// to start on keys that do not parse.
	ownerThrottle := func(next http.Handler) http.Handler { return next }
	if cfg.AuthRateLimitEnabled {
		ownerThrottle = rateLimit(middleware.RateLimitConfig{
			RPS:   cfg.AuthRateLimitRPS,
			Burst: cfg.AuthRateLimitBurst,
		})
	}
	statusKeys, _ := bootstrap.ParseStatusKeys(cfg.StatusKeys)
	ownerH := handlers.NewOwnerHandler(db, statusKeys, cfg.JWTSecret)
	// The same challenge, signed for "status" with a key in
	// RESTMAIL_STATUS_KEYS (or an owner key), reads the version, commit, build
	// and start time: a deploy confirmed from outside. Same bucket.
	ownerH.Register(publicAuth, describedOwnerThrottle(ownerThrottle), describedAudit(auditLog))

	// What this server is, for anyone who can reach it: how `restmail status`
	// and the app confirm what is running. Shares the owner endpoints' bucket,
	// so a script polling it cannot use up the budget anyone needs to sign in.
	handlers.RegisterSystem(publicRoutes(r), describedOwnerThrottle(ownerThrottle))

	// M-14 (CWE-770): the admin pipeline/filter test endpoints each run a message
	// through the pipeline engine. They are capability-gated but were otherwise
	// unthrottled, so an authenticated admin could hammer them. Apply the same
	// per-client-IP token bucket used on the auth routes, on its own dedicated
	// limiter (separate bucket from auth) and its own config knobs.
	pipelineTestThrottle := func(next http.Handler) http.Handler { return next }
	if cfg.PipelineTestRateLimitEnabled {
		pipelineTestThrottle = rateLimit(middleware.RateLimitConfig{
			RPS:   cfg.PipelineTestRateLimitRPS,
			Burst: cfg.PipelineTestRateLimitBurst,
		})
	}

	// ═══════════════════════════════════════════════════════════════
	// Inbound delivery — machine-to-machine, called by the protocol
	// gateways with no user token.
	//
	// registerInternal wires the two gateway-facing routes onto a router.
	// When internal mTLS is DISABLED they go on the public router here, exactly
	// as before (network-trust deployments unchanged). When ENABLED they are
	// withheld from the public router and served only on the dedicated internal
	// mTLS listener built below, so an unauthenticated public caller can no
	// longer reach them.
	// ═══════════════════════════════════════════════════════════════
	// OSI-7: bound the delivery body so a runaway upload cannot buffer without
	// limit, while never capping below the configured max message size (the limit
	// is a multiple of SMTP_MAX_MESSAGE_SIZE plus headroom). The recipient-check
	// GET carries no body, so only the deliver POST is wrapped. Its 413 is described
	// like every other body cap's.
	deliverBodyLimit := endpoint.Middleware{Wrap: middleware.MaxBodyBytes(cfg.InternalDeliveryBodyLimit()), Describes: describedBodyCap}
	// Registered once, on whichever router serves them, so the description holds them either way.
	registerInternal := func(rt chi.Router) {
		internal := endpoint.Routes{Router: rt, Registry: registry}
		if !cfg.InternalMTLSEnabled {
			internal = publicRoutes(rt)
		}
		mailboxH.RegisterAddressCheck(internal)
		messageH.RegisterDelivery(internal, deliverBodyLimit)
		gatewaySessionH.Register(internal, handlers.GatewaySessionRouteChecks{
			Credential: endpoint.Middleware{Wrap: sessionPasswords.Authenticate(), Describes: describedSessionPasswords},
			Throttle:   describedThrottle(authThrottle),
			Audit:      describedAudit(auditLog),
		})
	}
	if !cfg.InternalMTLSEnabled {
		registerInternal(r)
	}

	// ═══════════════════════════════════════════════════════════════
	// RESTMAIL server-to-server. No API key (like SMTP, any server may connect),
	// but delivery is authenticated at the handler (OSI-3): trusted-peer network
	// or DKIM alignment, refusing spoofed local-domain injection.
	// ═══════════════════════════════════════════════════════════════
	restmailDiscoveryH := handlers.NewRestmailDiscoveryHandler(db, cfg.GatewayHostname)
	restmailDiscoveryH.Register(publicRoutes(r))
	// OSI-7: same delivery-body bound as the machine deliver route — the RESTMAIL
	// hop must accept up to a full max-size message but not buffer without limit.
	restmailH.Register(publicRoutes(r), deliverBodyLimit)

	// ═══════════════════════════════════════════════════════════════
	// SSE — a session from the restmail_access cookie (native EventSource) or an
	// Authorization: Bearer header, never an API key or HTTP Basic. GET, so it
	// needs no CSRF check; a stream is not a body, so no size cap.
	// ═══════════════════════════════════════════════════════════════
	r.Group(func(r chi.Router) {
		r.Use(middleware.JWTMiddleware(jwtService))
		r.Use(middleware.RejectStaleSessions(sessionCurrent))
		r.Use(middleware.SetupDone)
		eventH.Register(publicRoutes(r).
			Describing(describedPersonSession, describedSetupDone))
	})

	// Provisioning uses the same live accounts:write check for sessions and
	// explicitly scoped API keys. Other identity and credential changes below
	// still require a password-authenticated session.
	audited := describedAudit(auditLog)
	accountH.RegisterCreate(publicRoutes(r.With(
		apiKeys.Authenticate(middleware.JWTMiddleware(jwtService)),
		middleware.RejectStaleSessions(sessionCurrent), middleware.SetupDone,
		middleware.CSRF(), middleware.MaxBodyBytes(cfg.APIMaxBodyBytes))).
		Describing(describedAdminSession, describedSetupDone).
		DescribingWhen(middleware.CSRFProtectsMethod, describedCSRF).Describing(describedBodyCap),
		audited(handlers.ActionAccountsCreate, middleware.AuditBodyFields("address"), middleware.AuditFailuresOnly()))

	// ═══════════════════════════════════════════════════════════════
	// Authenticated routes that need a person: a session from signing in
	// with a password. They take no credential over HTTP Basic, so an app
	// password can never change a password or 2FA, create or link an
	// account, or create or revoke a credential (#341, Decided 5).
	// ═══════════════════════════════════════════════════════════════
	r.Group(func(r chi.Router) {
		r.Use(middleware.JWTMiddleware(jwtService))
		// A token minted before the account's last credential change is dead.
		r.Use(middleware.RejectStaleSessions(sessionCurrent))
		// Double-submit CSRF guard for cookie-authenticated browser sessions on
		// state-changing methods; Bearer-token (gateway) callers send no cookie
		// and are transparently exempt (see middleware.CSRF).
		r.Use(middleware.CSRF())
		// #184: cap the request body across the authenticated surface (send,
		// drafts, contacts import, sieve PUT, …) so an unbounded JSON upload
		// cannot exhaust memory. cfg.APIMaxBodyBytes <= 0 makes this a no-op.
		r.Use(middleware.MaxBodyBytes(cfg.APIMaxBodyBytes))

		// Finishing an account's setup, and managing its own 2FA (OSI-19):
		// the only routes a session still in setup reaches.
		//
		// #204: the state-changing / code-verifying endpoints share the SAME
		// per-client-IP auth throttle as /auth/login (same limiter instance). Left
		// unthrottled they were bounded only by the 15-minute access-token
		// lifetime, so a holder of a live session could hammer confirm/disable to
		// brute-force TOTP codes — inconsistent with the throttled login path. The
		// status read carries no secret to guess and is left unthrottled so the SPA
		// can poll it freely.
		personChecks := handlers.SessionRouteChecks{Throttle: describedThrottle(authThrottle), Audit: audited}
		inSetup := publicRoutes(r).
			Describing(describedPersonSession).
			DescribingWhen(middleware.CSRFProtectsMethod, describedCSRF).Describing(describedBodyCap)
		twofaH.RegisterOwn(inSetup, personChecks)
		// An account replaces its own password; with 2FA enrollment, all a
		// session in setup can do. Throttled like login: it checks a password.
		authH.RegisterPasswordChange(inSetup, personChecks)

		r.Group(func(r chi.Router) {
			r.Use(middleware.SetupDone)
			person := publicRoutes(r).
				Describing(describedPersonSession).
				DescribingWhen(middleware.CSRFProtectsMethod, describedCSRF).Describing(describedBodyCap, describedSetupDone)
			recoveryEmailH.RegisterOwn(person, personChecks)

			// Accounts (#347). Creating one needs accounts:write covering its
			// domain, and makes the creator its owner; the account, its grant
			// and their entries are recorded in the change's transaction, and a
			// refused attempt here.
			// Linking proves an account's password (and its 2FA), so it is an
			// online password-guessing oracle: it shares the SAME per-client-IP
			// auth throttle as /auth/login (same limiter instance), so a wrong
			// guess consumes the same budget as a failed login and cannot be
			// used to sidestep it. Unlinking removes the caller's own grants on
			// the account.
			accountH.RegisterLinks(person, personChecks)
			messageH.RegisterSendLimits(person, personChecks)

			// Credentials (#344): an account's app passwords, its own or one it
			// holds mailbox:manage on. The secret is in the answer to creating
			// one, once, and never in the audit log. Creating one takes the
			// session's current password, so it is throttled like login, with
			// the same limiter: a wrong one spends login's budget.
			//
			// API keys are distinct from mail-client app passwords. Their
			// permissions can only be delegated by a two-factor session, never
			// by another key; handlers audit changes in their transactions.
			credentialH.Register(person, personChecks)

			// The assistant's ledger and trust (#1423): writing an entry takes the
			// account's own session and changing a level a fresh second factor,
			// so no credential over HTTP Basic reaches them.
			agentH.Register(person, personChecks)

			// Push devices (#363): the phones this session registers, only when
			// push is configured; otherwise there are no such routes, and the
			// 404 tells the app push is off. Never the token in the audit log.
			if pushSvc != nil {
				pushSvc.devices.RegisterRoutes(person, describedAudit(auditLog))
			}
		})
	})

	// ═══════════════════════════════════════════════════════════════
	// Authenticated routes (mail server operations): a session, an API key,
	// or a protocol gateway's connection session (#1586), which reaches what
	// the mail client's credential reaches: an app password only its own
	// mailbox, with read, write and send.
	// ═══════════════════════════════════════════════════════════════
	r.Group(func(r chi.Router) {
		r.Use(gatewaySessions(apiKeys.Authenticate(middleware.JWTMiddleware(jwtService, machineTokens))))
		r.Use(middleware.RejectStaleSessions(sessionCurrent))
		r.Use(middleware.SetupDone)
		r.Use(middleware.CSRF())
		// A contact import goes to disk and is held to its own limit.
		r.Use(middleware.MaxBodyBytesExcept(cfg.APIMaxBodyBytes, func(r *http.Request) bool {
			return handlers.ContactImportRoute(r) || handlers.DraftAttachmentUploadRoute(r)
		}))

		accountH.RegisterReads(publicRoutes(r).
			Describing(describedMailSession, describedSetupDone).
			DescribingWhen(middleware.CSRFProtectsMethod, describedCSRF).Describing(describedBodyCap))

		// Folders and quota
		mail := publicRoutes(r).
			Describing(describedMailSession, describedSetupDone).
			DescribingWhen(middleware.CSRFProtectsMethod, describedCSRF).Describing(describedBodyCap)
		messageH.RegisterFolders(mail)
		messageH.RegisterMessages(mail)
		messageImportH.Register(mail)
		messageTransferH.Register(mail)
		exportSessionH.Register(mail)
		searchH.Register(mail)
		attachmentH.Register(mail)
		messageH.RegisterCompose(mail, audited)

		// Contacts
		contactH.RegisterContacts(publicRoutes(r).
			Describing(describedMailSession, describedSetupDone).
			DescribingWhen(middleware.CSRFProtectsMethod, describedCSRF).Describing(describedBodyCap))

		// Mail rules: the vacation reply and the Sieve script
		mailRules := publicRoutes(r).
			Describing(describedMailSession, describedSetupDone).
			DescribingWhen(middleware.CSRFProtectsMethod, describedCSRF).Describing(describedBodyCap)
		vacationH.Register(mailRules)
		agentH.RegisterRead(mailRules)
		sieveH.Register(mailRules)
		handlers.NewNativeRuleHandler(db).Register(mailRules)
		messageH.RegisterRuleEffects(mail)

		// Quarantine
		pipelineH.RegisterQuarantine(publicRoutes(r).
			Describing(describedMailSession, describedSetupDone).
			DescribingWhen(middleware.CSRFProtectsMethod, describedCSRF).Describing(describedBodyCap))
	})

	// ═══════════════════════════════════════════════════════════════
	// Admin routes
	//
	// A session only (no credential over HTTP Basic), whose account is set
	// up; then each route requires the capability for its resource/action,
	// read from the caller's grants. Capability names are the seeded
	// capabilities (see middleware/capabilities.go for the taxonomy);
	// superadmin's "*" wildcard satisfies all of them.
	//
	// needs wants the capability at "*". needsOnDomain and needsOnMailbox are
	// for routes acting on the domain or mailbox their {id} names: a grant on
	// that domain (or mailbox) is enough, so a domain admin reaches its own
	// domain and is refused on every other.
	// ═══════════════════════════════════════════════════════════════
	r.Group(func(r chi.Router) {
		r.Use(apiKeys.Authenticate(middleware.JWTMiddleware(jwtService, machineTokens)))
		// Every change through the admin API is recorded, including those the
		// checks below refuse; sensitive reads are audited on their own routes.
		r.Use(auditLog("admin.change", middleware.AuditWritesOnly()))
		// A token minted before the account's last credential change is dead.
		r.Use(middleware.RejectStaleSessions(sessionCurrent))
		r.Use(middleware.SetupDone)
		// Same double-submit CSRF guard as the mailbox surface (cookie sessions
		// only; Bearer callers exempt).
		r.Use(middleware.CSRF())
		// #184: same request-body cap as the mailbox surface, covering the admin
		// JSON endpoints (pipeline create/test, custom filters, …).
		r.Use(middleware.MaxBodyBytes(cfg.APIMaxBodyBytes))
		held := heldGrants(grantCache)
		needs := func(capability string) func(http.Handler) http.Handler {
			return middleware.RequireCapability(held, capability, nil)
		}
		onDomain, onMailbox := handlers.DomainScopeOf(db), handlers.MailboxScopeOf(db)
		needsOnDomain := func(capability string) func(http.Handler) http.Handler {
			return middleware.RequireCapability(held, capability, onDomain)
		}
		needsOnMailbox := func(capability string) func(http.Handler) http.Handler {
			return middleware.RequireCapability(held, capability, onMailbox)
		}
		needsOnList := func(capability string) func(http.Handler) http.Handler {
			return middleware.RequireCapabilityOnList(held, capability)
		}
		needsOnAlias := func(capability string) func(http.Handler) http.Handler {
			return middleware.RequireCapability(held, capability, handlers.AliasScopeOf(db))
		}

		// The routes registered with their types, and what this group's middleware
		// adds to each of them (#669).
		admin := publicRoutes(r).
			Describing(describedAdminSession, describedSetupDone).
			DescribingWhen(middleware.CSRFProtectsMethod, describedCSRF).Describing(describedBodyCap)

		// Roles, capabilities, grants and escalation (#644).
		grantH.Register(admin, handlers.GrantRouteChecks{
			At:           describedCapability(needs),
			SessionOnly:  endpoint.Middleware{Wrap: middleware.SessionOnly, Describes: describedSessionOnly},
			AuthThrottle: endpoint.Middleware{Wrap: authThrottle, Describes: describedAuthThrottle},
		})

		// Dashboard stats — every admin role holds domains:read
		statsH.Register(admin, describedCapability(needs))

		// Domains
		domainH.Register(admin, handlers.DomainRouteChecks{
			At:       describedCapability(needs),
			OnList:   describedCapability(needsOnList),
			OnDomain: describedCapability(needsOnDomain),
		})

		// Accounts (mailboxes). Creating one is POST /api/v1/accounts, the same
		// for everyone; deleting one removes its grants under the grants rules.
		mailboxH.Register(admin, handlers.MailboxRouteChecks{
			OnList: describedCapability(needsOnList), OnMailbox: describedMailboxCapability(needsOnMailbox),
		})
		invitationH.RegisterAdmin(admin, handlers.MailboxRouteChecks{
			OnMailbox: describedMailboxCapability(needsOnMailbox),
		})
		credentialH.RegisterAdmin(admin, describedCapability(needsOnList))
		aliasH.Register(admin, handlers.AliasRouteChecks{
			OnList: describedCapability(needsOnList), OnAlias: describedAliasCapability(needsOnAlias),
		})

		// Pipelines
		pipelineH.Register(admin, handlers.PipelineRouteChecks{
			At: describedCapability(needs), OnList: describedCapability(needsOnList),
			OnPipeline: describedCapability(func(capability string) func(http.Handler) http.Handler {
				return middleware.RequireCapability(held, capability, handlers.DomainResourceScopeOf(db, "pipelines"))
			}),
			OnCustomFilter: describedCapability(func(capability string) func(http.Handler) http.Handler {
				return middleware.RequireCapability(held, capability, handlers.DomainResourceScopeOf(db, "custom_filters"))
			}),
			TestThrottle: endpoint.Middleware{Wrap: pipelineTestThrottle, Describes: describedPipelineTestThrottle},
		})

		// Pipeline observability (PR5) — analytics funnel + per-message trace.
		// Gated by the dedicated observability:read capability (seeded into the
		// admin and readonly roles; satisfied by superadmin "*"). The existing
		// pipelines/logs read above keeps its pipelines:read gate — its authz is
		// unchanged, only its data source was repointed to message_traces.
		statsH.RegisterPipelineAnalytics(admin, describedCapability(needs)(middleware.CapObservabilityRead))

		// Queue management
		queueH.Register(admin, handlers.QueueRouteChecks{Read: describedCapability(needsOnList)(middleware.CapQueueRead), At: describedCapability(needs)})
		handlers.NewReputationHandler(db).Register(admin, describedCapability(needs))

		// The slow statement view (#1629): database:read lists, database:manage resets.
		handlers.NewSlowStatementsHandler(db).Register(admin, describedCapability(needs), audited("admin.database.statements.read"))

		policyChecks := handlers.DomainPolicyRouteChecks{
			OnDomain: describedCapability(needsOnDomain),
			OnList:   describedCapability(needsOnList),
			At:       describedCapability(needs),
		}
		senderRuleH.Register(admin, policyChecks)
		suppressionH.Register(admin, policyChecks)
		mtastsH.Register(admin, policyChecks)
		relayH.Register(admin, policyChecks)
		tlsrptH.Register(admin, policyChecks)
		handlers.NewDMARCReportHandler(db).Register(admin, describedCapability(needsOnList))

		// DKIM and certificates retain their existing capability scopes.
		dkimH.Register(admin, handlers.DKIMRouteChecks{
			At: describedCapability(needs), OnDomain: describedCapability(needsOnDomain),
		})
		certH.Register(admin, handlers.CertificateRouteChecks{At: describedCapability(needs)})

		// Ban management
		banH.Register(admin, describedCapability(needs))

		// Logs
		logH.Register(admin, describedCapability(needs))

		// Audit log (#343): reading it is itself audited, including a read the
		// capability check refuses.
		auditH.Register(admin, handlers.AdminLogRouteChecks{
			At:        describedCapability(needs),
			AuditRead: describedAuditRead(auditLog("audit.read")),
		})

		// Test endpoints (non-production only): "*" itself
		testH.Register(admin, handlers.TestRouteChecks{At: describedCapability(needs)})
	})

	routers := &Routers{Public: r, Recorder: traceRecorder, push: pushSvc, Messages: messageH, Registry: registry,
		sendLimits: sendLimits, recoverFailures: recoverFailures, signInTarpit: signInTarpit}

	// Dedicated internal mTLS handler. Only built when enabled; served on a
	// separate listener whose TLS layer requires a verified gateway client
	// certificate (see cmd/api). RequireClientCert is defense-in-depth on top of
	// that TLS enforcement. It reuses the same handler instances as the public
	// router, so delivery-side SSE/pipeline behavior is identical.
	if cfg.InternalMTLSEnabled {
		ir := chi.NewRouter()
		ir.Use(middleware.RequestID)
		// Same trusted-proxy-aware RealIP as the public listener: never trust a
		// forwarded header from an untrusted peer (see the public middleware above).
		ir.Use(middleware.TrustedRealIP(trustedProxies))
		ir.Use(chimw.Logger)
		ir.Use(chimw.Recoverer)
		ir.Use(metrics.HTTPMetrics)
		ir.Use(middleware.RequireClientCert)
		registerInternal(ir.With(middleware.Tracing))
		// A gateway acting for a mail client in its connection session calls the
		// mail routes here, with its certificate and the session's token; they
		// are the public router's, which sees the certificate this listener
		// verified (#1586). Nothing else reaches the public routes from here.
		forwardGatewaySession := func(w http.ResponseWriter, req *http.Request) {
			if _, ok := middleware.GatewaySessionToken(req, repositories.GatewaySessionTokenPrefix); !ok {
				http.NotFound(w, req)
				return
			}
			r.ServeHTTP(w, req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, nil)))
		}
		ir.NotFound(forwardGatewaySession)
		ir.MethodNotAllowed(forwardGatewaySession)
		routers.Internal = ir
	}

	return routers
}
