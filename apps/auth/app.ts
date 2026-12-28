// Auth service using Express.
// `instrument.ts` is loaded via `node --import` (see package.json `start`
// script), not statically imported here, so Sentry's auto-instrumentation
// runs before `express` is loaded into the module graph.
import { config } from 'dotenv';
config();

import {
  auth,
  bootstrapTrustedClients,
  buildTrustedClients,
  clearSignupCooldown,
  evaluateSignupCooldown,
  grantsAdminFlag,
  resolveCorsOrigin,
  revealStationPasscode,
  revokeStationPasscode,
  rotateStationPasscode,
  StationPasscodeCapExceededError,
  StationPasscodeDecryptionError,
  StationPasscodeKeyUnsetError,
} from '@wxyc/authentication';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import cors from 'cors';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { rateLimitKeyFromRequest, sessionRateLimitKeyFromRequest } from './rate-limit-key';
import { makeHandler as makeRateLimitMetricsHandler, flushRateLimitMetrics } from './auth-rate-limit-metrics';
import { closeDatabaseConnection } from '@wxyc/database';
import {
  createExpressErrorMiddleware,
  getErrorReporter,
  redactQueryParams,
  requestScopeMiddleware,
} from '@wxyc/observability';
import { installAuthLogRedaction } from './log-redaction';
import {
  adminPrefixAuditMiddleware,
  holdTurnAcross,
  mountAuthenticatedAccountAudit,
  mountPublicAccountAudit,
} from './account-audit-middleware';
import { createAuthJsonBodyParser } from './json-content-type';
import { dropLoginPromptCookie, refuseRoleCappedRoutes, refuseRoleCappedSession } from './role-capped-session-guard';
import type { HealthCheckResponse } from '@wxyc/shared/dtos';
import { checkRequestBanHandler } from './check-request-ban-handler';
import { CompleteOnboardingError, completeOnboardingFromRequest } from './complete-onboarding';
import { UpdateIdentityError, updateIdentityFromRequest } from './update-identity';
import { fallbackErrorHandler } from './fallback-error-handler';
import { shouldCaptureAuthExpressError } from './sentry-error-filter';
import { lookupEmailByIdentifier } from './lookup-email';
import { provisionUser, ProvisionError } from './provision-user';
import { stationSignupFromRequest, StationSignupError, isStationSignupEnabled } from './station-signup';
import { createAutoDjUser } from './create-auto-dj-user';
import { createDefaultUser } from './create-default-user';
import { syncAdminRoles } from './sync-admin-roles';
import { resolveOrganization } from './resolve-organization';
import { approveSelfSignup, readStationSignupStatus, StationSignupAdminError } from './station-signup-admin';
import { E2E_INCOMPLETE_USER_ID, E2E_INCOMPLETE_USER_PASSWORD } from './e2e-test-constants';

// Before any request can reach the better-auth router (BS#3054). Registered here, not in instrument.ts, because
// instrument.js is bundled apart from the app.
installAuthLogRedaction();

const port = process.env.AUTH_PORT || '8082';

const app = express();

// Trust the reverse proxy so `req.ip` resolves from `X-Forwarded-For` for
// non-rate-limit consumers (Sentry's request integration, request logging).
// The Express rate limiter does NOT read `req.ip` — it uses an explicit
// `keyGenerator` keyed on the nginx-set `X-Real-IP`, so XFF spoofing
// cannot influence rate-limit bucketing (see ./rate-limit-key.ts and
// BS#1048). Mirrors the same line in apps/backend/app.ts.
app.set('trust proxy', true);

// Parse JSON bodies first (needed for auth endpoints). `type` is widened to
// match better-call's own JSON-parsing surface — see
// `./json-content-type.ts`'s module doc for the full rationale (BS#2558).
//
// Wrapped rather than mounted directly (BS#2558 PR #2566 review Finding 5):
// a body-parser PARSE error (malformed JSON, or a body over the default
// 100kb limit) calls `next(err)`, which skips every downstream non-error
// middleware — including both account-audit mounts below (the
// `app.use('/auth/admin', adminPrefixAuditMiddleware())` line and
// `mountPublicAccountAudit(app)`; grep for them rather than trusting a line
// number, which is what the first draft of this comment got wrong) — and
// this file registers no error handler until `fallbackErrorHandler` at the very
// bottom. Left unwrapped, that handler unconditionally answers 500
// (`./fallback-error-handler.ts`), regardless of the error's real status —
// so on exactly the widened content types this predicate exists to fix, a
// malformed or oversized body converted a would-be "audit row with NULL
// subject" into "no audit row AND a misclassified 500" (confirmed
// empirically against the real `fallbackErrorHandler` +
// `shouldCaptureAuthExpressError` pipeline while investigating this
// finding — not the 400/413 a naive read of Express's own default error
// shape would suggest).
//
// The wrapper swallows a parse error and calls `next()` instead of
// `next(err)`, restoring the pre-widening flow for these content types: the
// audit mount runs, and downstream sees an unparsed `req.body`. Verified
// empirically (not assumed) that this does NOT reproduce the two things
// that would make it unsafe to adopt: (1) NO HANG — body-parser's `read()`
// (via the `raw-body` package) fully drains the request stream BEFORE
// attempting to parse it, so by the time a parse error fires the stream is
// already ended; better-call's own `getRequest`, finding `req.body`
// undefined and the raw stream already exhausted, treats the request as
// having no body rather than blocking on one that will never arrive. (2)
// NO CONFUSING BODY — better-call does not see the malformed bytes (the
// stream is gone), so it never re-attempts to parse them; it proceeds with
// an empty body straight into its own (or better-auth's) validation, which
// answers its OWN clean error — a real behavior change from body-parser's
// message to better-call's, but not a hang and not a wrong body. Nothing in
// this codebase asserts on the specific body-parser error text this
// bypasses (grepped for `entity.parse.failed` / `entity.too.large` /
// `Unexpected token` / `Invalid JSON` under `apps/`, `shared/`, `jobs/`,
// `tests/` — no hits in `apps/auth`).
//
// This swallow applies to every Content-Type `isBetterCallJsonRequest`
// matches, which includes plain `application/json` — so it also fixes a
// PRE-EXISTING (not BS#2558-introduced) defect for the original,
// non-widened surface: a malformed `application/json` body has ALWAYS
// 500'd via `fallbackErrorHandler` with no audit row, for as long as this
// service has mounted `express.json()` at all. Post-fix, that request
// reaches better-call's/better-auth's own validation instead and gets a
// proper 4xx plus an audit row, the same as every other rejected request.
// It also closes the oversized-body functional regression this widening
// introduced: before this file's own `express.json()` started matching
// `application/jsonx` et al., such a body reached better-call completely
// unbounded (better-auth passes no `bodySizeLimit` to better-call, so
// there was never a size ceiling on that path) and was processed in full.
// With the swallow, body-parser's own default 100kb `limit` still applies
// — its `raw-body` dependency aborts and discards the stream once a body
// exceeds it, before `parse()` is ever called — so an oversized body no
// longer reaches better-call with its actual content; better-call sees an
// empty body and answers its own validation error instead. Net effect:
// strictly safer than either the pre-BS#2558 baseline (fully unbounded) or
// this PR without this fix (413-turned-500, no audit row) — bounded, and
// auditable.
//
// Built once, outside the request handler — `express.json(...)` returns a
// new middleware closure each call, and constructing one per request would
// be wasted work on every single request through this service.
app.use(createAuthJsonBodyParser());

// Gives each request its own reporter scope (BS#3409). After the body parser: its stream callbacks run outside the scope.
app.use(requestScopeMiddleware);

// Apply CORS globally to all routes (must be before auth handler).
// Fail closed when neither FRONTEND_SOURCE nor BETTER_AUTH_TRUSTED_ORIGINS is
// set (BS#1107): the old `|| '*'` fallback combined with `credentials: true`
// reflected any request origin with Access-Control-Allow-Credentials, exposing
// every cookie-authenticated better-auth route (including /auth/admin/*) to
// credentialed calls from arbitrary web origins. `resolveCorsOrigin` returns
// `false` (cors middleware disabled, no CORS headers served) and logs at
// error level instead. BETTER_AUTH_TRUSTED_ORIGINS is consulted second so a
// deploy that configures better-auth's trusted origins but not
// FRONTEND_SOURCE keeps serving its login flow.
app.use(
  cors({
    origin: resolveCorsOrigin(process.env, ['FRONTEND_SOURCE', 'BETTER_AUTH_TRUSTED_ORIGINS']),
    credentials: true,
    // X-Device-Fingerprint is sent on /auth/check-request-ban (BS#1261).
    // Add here so a future browser-origin caller (dj-site admin tool, iOS
    // WebView, etc.) isn't blocked by the preflight.
    allowedHeaders: ['Content-Type', 'Authorization', 'Cookie', 'Set-Cookie', 'X-Device-Fingerprint'],
    methods: ['GET', 'POST', 'OPTIONS', 'PUT', 'DELETE', 'PATCH'],
    exposedHeaders: ['Content-Length', 'Set-Cookie'],
  })
);

// Disable rate limiting in test environments to avoid flaky integration tests.
// This matches the pattern used by the backend's rateLimiting middleware.
// Positive-list gate (BS#1097): the AUTH_BYPASS / USE_MOCK_SERVICES escape
// hatches are honored only when NODE_ENV is explicitly development or test.
// In any other environment (production, staging, or unset) rate limits hold.
//
// Computed here — ahead of the admin-prefix limiter immediately below —
// rather than only just above the larger `if (!isTestEnv)` block further
// down (BS#2554): that block's own limiters all protect paths registered
// AFTER it in this file, but the admin-prefix limiter has to run ahead of
// the account-audit mount AND every hand-written `/auth/admin/*` route
// (`resolve-organization`, `provision-user`, the station-signup admin
// router) to actually bound them. Both usages read the same two consts; see
// the admin-prefix limiter's own comment for why its registration position
// is load-bearing.
const isDevOrTest = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
const isTestEnv =
  process.env.NODE_ENV === 'test' ||
  (isDevOrTest && (process.env.USE_MOCK_SERVICES === 'true' || process.env.AUTH_BYPASS === 'true'));

if (!isTestEnv) {
  // BS#2554 (parent epic #2534, decision recorded 2026-09-18) — dedicated
  // limiter for the WHOLE `/auth/admin` prefix. Every anonymous request to
  // a known admin path used to cost one `auth.api.getSession` DB read (the
  // account-audit mount below resolves an actor unconditionally, ahead of
  // any authorization check) plus one `account_audit_event` INSERT, with no
  // limiter of any kind bounding how often that could happen.
  //
  // Registration order is load-bearing, same as every other pre-limiter
  // mount in this file: this MUST sit above the account-audit prefix mount
  // immediately below, or a request that trips the limiter still pays for
  // both costs on its way to a 429 — the audit mount kicks off its session
  // read and registers its `res.on('finish')` listener the moment a request
  // reaches it, independent of what a later middleware does with it. It also
  // has to sit above `resolve-organization`, `provision-user`, and the
  // station-signup admin router (all registered further down as hand-written
  // Express routes), since Express matches-and-terminates in registration
  // order — a limiter mounted after a route that already answered the
  // request bounds nothing on that route.
  //
  // Decision 1 (recorded 2026-09-18): this does NOT move the audit write
  // behind the authorization outcome — a request within budget is still
  // audited on a 401/403 exactly as before. The limiter bounds volume, not
  // which outcomes get recorded; a probe against `set-role` or `remove-user`
  // inside the budget is exactly the forensic signal the audit trail exists
  // to produce.
  //
  // Own instance, own `MemoryStore` — never `authMutationRateLimit`'s shared
  // 10/15min bucket (the PR #2550 lesson, restated by the OTP limiters
  // below): this key is the shared Cloudflare edge dj-site's browser client
  // proxies every auth call through (see the BS#2604 block below for the
  // full key-space finding), so folding admin traffic into sign-in's budget
  // would let a manager's routine admin work 429 sign-in for whatever slice
  // of the DJ population shares that edge bucket.
  //
  // Same `rateLimitKeyFromRequest` generator as nine other limiters in this
  // file (BS#2604 added three more sharing it), so it inherits the /56 IPv6
  // normalization settled on the get-session ceiling below (BS#2193).
  //
  // Decision 2 (recorded 2026-09-18): sized at 100/15min, not the tighter
  // 10/15min brute-force tier. The limiter runs ahead of authentication, so
  // the budget has to clear the busiest legitimate burst — semester-start
  // provisioning, a station manager creating 20-30 accounts in one sitting,
  // each `POST /auth/admin/provision-user` paired with a `GET
  // /auth/admin/resolve-organization`, sometimes with a second manager
  // working alongside. ~60-90
  // requests in a few minutes is the realistic peak; 100/15min clears it
  // without much room to spare — if a real burst is ever measured exceeding
  // it, raise the number rather than treating this comment as settled. A 429
  // during provisioning is worse than a loose bound here.
  //
  // CORRECTION (BS#2604 review, binding): decision 2 above was reasoned on
  // the premise that this bucket is "the control room's one egress IP". That
  // premise is FALSE — production nginx sets `X-Real-IP` from `$remote_addr`
  // with no `real_ip` directives, and dj-site proxies every `/auth/*` call
  // through its own Cloudflare Workers route, so the peer is a Cloudflare
  // edge shared by a large slice of the station. The 100/15min number above
  // has NOT been re-derived for that key space; re-deriving it is its own
  // ticket, not a drive-by here. See the BS#2604 block below. Anonymous abuse
  // is still bounded to ~400/hour against a table whose size premise assumes
  // "thousands of rows" (`shared/database/src/schema.ts`'s
  // `account_audit_event` comment), which is the point.
  const adminPrefixRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 100,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
    keyGenerator: rateLimitKeyFromRequest,
  });
  app.use('/auth/admin', adminPrefixRateLimit);
}

// BS#3859: keep a replayed `oidc_login_prompt` cookie from resuming an OIDC authorization. MUST stay above the
// account-audit mounts below, which are the first to read the session.
app.use('/auth', dropLoginPromptCookie);

// Account-audit prefix mount (BS#2537, parent epic #2534 decision 3). MUST
// register above every hand-written `/auth/admin/*` route below — in
// particular `resolve-organization` (originally line 227), `provision-user`
// (originally line 257), and the station-signup admin router (originally
// line 530) — or Express sends those responses before this middleware ever
// hooks `res.on('finish')` and coverage silently zeroes on exactly the
// highest-value routes. `tests/unit/auth/account-audit-mount-order.test.ts`
// pins this as a source-text index comparison.
app.use('/auth/admin', adminPrefixAuditMiddleware());

// BS#3859: no admin route for a role-capped (QR) session. Below the audit mount, above the hand-written admin routes.
app.use('/auth/admin', refuseRoleCappedSession);

// Account-audit flat mounts, public half (BS#2537). Ahead of the rate
// limiters below (decision 11): no session exists on these paths, so
// resolving one here would be a pre-limit DB-read DoS amplifier. `next()`
// falls through to the rate limiter, then to the real handler. One `/auth`
// layer dispatching every public FlatMount internally (simplify pass, code
// review BS#2537 PR #2545 follow-up) — this exact call site is a needle in
// tests/unit/auth/account-audit-mount-order.test.ts, so keep its text
// stable.
mountPublicAccountAudit(app);

// Test helper endpoints (must be registered BEFORE Better Auth handler).
// Positive-list gate (BS#1097): enable only in explicit dev/test. A negative
// check (`!== 'production'`) exposed these to staging or any host where
// NODE_ENV happened to be unset.
if (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') {
  // Get verification token for testing password reset flow
  // Better Auth stores password reset tokens with:
  //   identifier: "reset-password:<token>" or "email-verification:<token>"
  //   value: userId
  // This endpoint accepts an email, looks up the user, then finds their reset token
  app.get('/auth/test/verification-token', async (req, res) => {
    try {
      const identifier = typeof req.query.identifier === 'string' ? req.query.identifier : '';
      const type = typeof req.query.type === 'string' ? req.query.type : 'reset-password';
      if (!identifier) {
        return res.status(400).json({ error: 'identifier query parameter is required (email address)' });
      }

      const { db, verification, user } = await import('@wxyc/database');
      const { eq, desc, like, and } = await import('drizzle-orm');

      // First, look up the user by email to get their userId
      const userResult = await db.select({ id: user.id }).from(user).where(eq(user.email, identifier)).limit(1);

      if (userResult.length === 0) {
        return res.status(404).json({ error: 'User not found with this email' });
      }

      const userId = userResult[0].id;
      const tokenPrefix = `${type}:`;
      const result = await db
        .select()
        .from(verification)
        .where(and(eq(verification.value, userId), like(verification.identifier, `${tokenPrefix}%`)))
        .orderBy(desc(verification.createdAt))
        .limit(1);

      if (result.length === 0) {
        return res.status(404).json({ error: `No ${type} token found for this user` });
      }

      // Extract the actual token from the identifier (e.g., "reset-password:abc123" -> "abc123")
      const fullIdentifier = result[0].identifier;
      const token = fullIdentifier.startsWith(tokenPrefix) ? fullIdentifier.slice(tokenPrefix.length) : fullIdentifier;

      res.json({
        token,
        expiresAt: result[0].expiresAt,
        createdAt: result[0].createdAt,
      });
    } catch (error) {
      console.error('Error fetching verification token:', error);
      res.status(500).json({ error: 'Failed to fetch verification token' });
    }
  });

  // Expire a user's session for testing session timeout
  app.post('/auth/test/expire-session', async (req, res) => {
    try {
      const { userId } = req.body as { userId?: string };
      if (!userId || typeof userId !== 'string') {
        return res.status(400).json({ error: 'userId is required in request body' });
      }

      const { db, session } = await import('@wxyc/database');
      const { eq } = await import('drizzle-orm');

      await db
        .update(session)
        .set({ expiresAt: new Date(0) })
        .where(eq(session.userId, userId));

      res.json({ success: true, message: `Session expired for user ${userId}` });
    } catch (error) {
      console.error('Error expiring session:', error);
      res.status(500).json({ error: 'Failed to expire session' });
    }
  });

  // Confirm a user (mark onboarding as complete) for testing
  app.post('/auth/test/confirm-user', async (req, res) => {
    try {
      const { userId } = req.body as { userId?: string };
      if (!userId) {
        return res.status(400).json({ error: 'userId is required' });
      }

      const { db, user } = await import('@wxyc/database');
      const { eq } = await import('drizzle-orm');

      await db.update(user).set({ hasCompletedOnboarding: true }).where(eq(user.id, userId));

      return res.json({ success: true });
    } catch (error) {
      console.error('[TEST ENDPOINTS] Failed to confirm user:', error);
      return res.status(500).json({ error: 'Failed to confirm user' });
    }
  });

  // Reset the seeded test_incomplete user for session-onboarding E2E
  app.post('/auth/test/reset-incomplete-user', async (req, res) => {
    try {
      const userId =
        typeof (req.body as { userId?: string })?.userId === 'string'
          ? (req.body as { userId: string }).userId
          : E2E_INCOMPLETE_USER_ID;

      const context = await auth.$context;
      const passwordHash = await context.password.hash(E2E_INCOMPLETE_USER_PASSWORD);

      const { db, user, account, session } = await import('@wxyc/database');
      const { eq } = await import('drizzle-orm');

      await db
        .update(user)
        .set({
          hasCompletedOnboarding: false,
          realName: '',
          djName: '',
          updatedAt: new Date(),
        })
        .where(eq(user.id, userId));

      await db.update(account).set({ password: passwordHash }).where(eq(account.userId, userId));

      await db.delete(session).where(eq(session.userId, userId));

      return res.json({ success: true, userId });
    } catch (error) {
      console.error('[TEST ENDPOINTS] Failed to reset incomplete user:', error);
      return res.status(500).json({ error: 'Failed to reset incomplete user' });
    }
  });

  // Report session
  console.log(
    '[TEST ENDPOINTS] Test helper endpoints enabled (/auth/test/verification-token, /auth/test/expire-session, /auth/test/confirm-user, /auth/test/reset-incomplete-user)'
  );
}

// Resolve an organization slug to its UUID.
// Used by dj-site admin pages to avoid the fragile getFullOrganization SDK call.
app.get('/auth/admin/resolve-organization', async (req, res) => {
  try {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session?.user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if ((session.user as { role?: string }).role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: admin role required' });
    }

    const slug = req.query.slug;
    if (!slug || typeof slug !== 'string') {
      return res.status(400).json({ error: 'Missing required query parameter: slug' });
    }

    const org = await resolveOrganization(slug);
    if (!org) {
      return res.status(404).json({ error: `Organization not found for slug: "${slug}"` });
    }

    return res.json(org);
  } catch (error) {
    console.error('[RESOLVE ORG] Unexpected error:', error);
    getErrorReporter().captureException(error, { tags: { subsystem: 'resolve-organization' } });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Provision a new user atomically: create user + credential + org membership.
// Registered before the better-auth handler so it intercepts the request.
app.post('/auth/admin/provision-user', async (req, res) => {
  try {
    // Validate admin session
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session?.user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if ((session.user as { role?: string }).role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: admin role required' });
    }

    // Validate required fields. `name` is deliberately NOT in this list
    // (DJ real-name PII safeguards plan, Track 2c) — provisionUser() derives
    // the stored name itself from djName/username, never from a
    // client-supplied value. A still-supplied `name` is accepted-and-ignored
    // for the deploy overlap window while dj-site still sends it.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { email, username, organizationSlug, role, realName, djName } = body;
    const missing = ['email', 'username', 'organizationSlug', 'role'].filter(
      (field) => !body[field] || typeof body[field] !== 'string'
    );
    if (missing.length > 0) {
      return res.status(400).json({ error: `Missing required fields: ${missing.join(', ')}` });
    }
    if ('password' in body) {
      return res
        .status(400)
        .json({ error: 'password must not be supplied; users set their password via the invite onboarding flow' });
    }

    const result = await provisionUser({
      email: email as string,
      username: username as string,
      organizationSlug: organizationSlug as string,
      role: role as string,
      realName: realName as string | undefined,
      djName: djName as string | undefined,
    });

    return res.status(201).json(result);
  } catch (error) {
    if (error instanceof ProvisionError) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    console.error('[PROVISION USER] Unexpected error:', redactQueryParams(error));
    getErrorReporter().captureException(error, { tags: { subsystem: 'provision-user' } });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------------------------------------------------------------------------
// Station self-signup manager API (BS#2362)
// ---------------------------------------------------------------------------
//
// Six operations behind the SAME admin-flag gate as /auth/admin/provision-user
// directly above — `session.user.role !== 'admin'` -> 403. See
// station-signup-admin.ts's module header for why this is deliberately not a
// stationManager-only gate. `requirePermissions` is the backend app's
// middleware and is not available here.
//
// They share one path prefix and are mounted as ONE express.Router with the
// gate on `router.use`, rather than six flat `app.post`s each wrapped in it.
// The prefix is registered before the better-auth handler, like every other
// /auth/admin route in this file, so it intercepts rather than falls through.

/** Common mount point for all six. Every path below is this plus one segment. */
const STATION_SIGNUP_ADMIN_PREFIX = '/auth/admin/station-signup';

/** `res.locals` key the gate writes the acting manager's id under. */
const STATION_SIGNUP_ACTOR_LOCAL = 'stationSignupActorUserId';

/**
 * THE GATE. Mounted ONCE with `router.use` at the prefix above, so it runs
 * ahead of every handler on this router — including one a future change
 * forgets to think about. It used to be a line inside the per-route wrapper,
 * which made "no route can be added without the gate" a convention held by
 * whoever registered the next route; mounting it on the router makes it
 * structural (BS#2362 review).
 *
 * The id it stashes is the ONLY source of `actorUserId` for the reveal audit
 * row and of `reviewedBy` on approve. Neither is ever read from the request
 * body: an audit trail a caller can forge names the wrong person, and
 * WXYC/dj-site#1358's any-manager attribution residual is exactly what
 * deriving it server-side retires.
 *
 * `session.user.role !== 'admin'` -> 403. See station-signup-admin.ts's
 * module header for why this is deliberately not a stationManager-only gate.
 */
const stationSignupAdminGate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session?.user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if ((session.user as { role?: string }).role !== 'admin') {
      res.status(403).json({ error: 'Forbidden: admin role required' });
      return;
    }
    res.locals[STATION_SIGNUP_ACTOR_LOCAL] = session.user.id;
    next();
  } catch (error) {
    // A session lookup that throws must not fall through to the routes with
    // no actor resolved. Same 500 shape the operation wrapper below writes.
    console.error('[STATION SIGNUP ADMIN] gate: session lookup failed', error);
    getErrorReporter().captureException(error, { tags: { subsystem: 'station-signup-gate' } });
    res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * The acting manager the gate resolved. Never optional in practice — the
 * router cannot reach a handler without running `stationSignupAdminGate`
 * first — so a miss means the gate was unmounted, and this fails closed with
 * the same 401 an anonymous caller gets rather than running the operation
 * with an undefined actor.
 */
const stationSignupActorOf = (res: Response): string => {
  const actorUserId: unknown = res.locals[STATION_SIGNUP_ACTOR_LOCAL];
  if (typeof actorUserId !== 'string') throw new StationSignupAdminError('Unauthorized', 401);
  return actorUserId;
};

/**
 * Wrap one manager operation: run it, and map the module's typed failures
 * onto status codes. The gate is the router's, not this wrapper's.
 */
const stationSignupAdminRoute =
  (subsystem: string, handler: (actorUserId: string, req: Request, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response) => {
    try {
      const body = await handler(stationSignupActorOf(res), req, res);
      if (res.headersSent) return;
      return res.json(body);
    } catch (error) {
      if (error instanceof StationSignupAdminError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      if (error instanceof StationPasscodeCapExceededError) {
        // Not a server fault: two codes are already live and the room is
        // presumably still using at least one of them. Revoke one first.
        return res.status(409).json({ error: error.message, code: 'passcode_cap_exceeded' });
      }
      if (error instanceof StationPasscodeKeyUnsetError) {
        // Unconfigured, not corrupt. Mirrors the decrypt branch below but
        // names the variable that is actually missing: with no
        // STATION_PASSCODE_KEY, reveal previously blamed
        // STATION_PASSCODE_KEY_PREVIOUS (the decrypt path defaults an
        // untyped throw to `corrupt`) or answered `200 {passcodes: []}` on an
        // empty table, and rotate fell through to a code-less 500.
        console.error(`[STATION SIGNUP ADMIN] ${subsystem}: STATION_PASSCODE_KEY is not set`, error);
        getErrorReporter().captureException(error, { tags: { subsystem: `station-signup-${subsystem}` } });
        return res.status(503).json({
          error:
            'STATION_PASSCODE_KEY is not set on the auth service, so station passcodes can be neither revealed ' +
            'nor minted. Set it on the host and restart the service.',
          code: 'passcode_key_unset',
        });
      }
      if (error instanceof StationPasscodeDecryptionError) {
        // The gate is down for the same reason every signup attempt is
        // failing closed. 503, and say what fixes it — the runbook lives at
        // the top of station-passcode.ts.
        console.error(`[STATION SIGNUP ADMIN] ${subsystem}: active passcode row will not decrypt`, error);
        getErrorReporter().captureException(error, { tags: { subsystem: `station-signup-${subsystem}` } });
        return res.status(503).json({
          error:
            'An active station passcode will not decrypt, so the signup gate is failing closed. Set ' +
            'STATION_PASSCODE_KEY_PREVIOUS to the key that wrote it, or rotate, which administratively ' +
            'revokes undecryptable active rows.',
          code: 'passcode_undecryptable',
        });
      }
      console.error(`[STATION SIGNUP ADMIN] ${subsystem}: unexpected error`, error);
      getErrorReporter().captureException(error, { tags: { subsystem: `station-signup-${subsystem}` } });
      return res.status(500).json({ error: 'Internal server error' });
    }
  };

/**
 * The six operations, on ONE router mounted at STATION_SIGNUP_ADMIN_PREFIX.
 *
 * The paths are unchanged — `${prefix}/reveal` and so on — but the gate is
 * now the router's `use`, so a seventh route added here is gated by
 * construction rather than by remembering to wrap it (BS#2362 review). The
 * mount is also a prefix match on segment boundaries, so anything under
 * `/auth/admin/station-signup/` that this router does not answer meets the
 * gate before falling through to the better-auth handler below.
 */
const stationSignupAdminRouter = express.Router();
stationSignupAdminRouter.use(stationSignupAdminGate);

// Current plaintext code(s), for a manager to read to a stranded DJ by phone.
// POST, not GET: readable storage removed show-once's structural guarantee
// that only whoever rotated ever saw the code, so every reveal WRITES a
// `passcode_revealed` attempt row carrying the acting manager's id — that
// audit log is what replaces the guarantee, and it is what makes "who could
// have seen this?" answerable after a suspected leak.
stationSignupAdminRouter.post(
  '/reveal',
  stationSignupAdminRoute('reveal', async (actorUserId) => ({
    passcodes: await revealStationPasscode(actorUserId),
  }))
);

// Mint a new code and return its plaintext once. Refuses beyond two active
// rows (409) rather than silently retiring a note the room is still using.
stationSignupAdminRouter.post(
  '/rotate',
  stationSignupAdminRoute('rotate', async (actorUserId) => await rotateStationPasscode({ createdBy: actorUserId }))
);

// Manual kill switch for one code.
stationSignupAdminRouter.post(
  '/revoke',
  stationSignupAdminRoute('revoke', async (_actorUserId, req) => {
    const passcodeId = (req.body as { passcodeId?: unknown } | undefined)?.passcodeId;
    if (!passcodeId || typeof passcodeId !== 'string') {
      throw new StationSignupAdminError('Missing required field: passcodeId', 400);
    }
    // 'manual' distinguishes a manager's revoke from rotation's
    // STATION_PASSCODE_UNDECRYPTABLE_REVOKED_REASON auto-revoke, which the
    // status endpoint reports as `revokedByKeyRotation`.
    const revoked = await revokeStationPasscode(passcodeId, { revokedReason: 'manual' });
    // `false` is the idempotent no-op: no such row, or already revoked.
    return { passcodeId, revoked };
  })
);

// THE ANTI-LOCKOUT ESCAPE HATCH. Writes a `cooldown_cleared` attempt row,
// which `evaluateSignupCooldown` already honours as a floor on the failure
// window — it DELETES NOTHING, because that log is both the cooldown's own
// input and the 30-day audit trail. Without this a sustained attacker can
// hold the endpoint in cooldown with nothing in the product able to clear it,
// and "wait for a manager who is not on site" becomes the failure mode; with
// it, one phone call.
stationSignupAdminRouter.post(
  '/clear-cooldown',
  stationSignupAdminRoute('clear-cooldown', async (actorUserId) => {
    await clearSignupCooldown(actorUserId);
    return { cleared: true, cooldown: await evaluateSignupCooldown() };
  })
);

// Read-only. Writes nothing at all — safe to poll.
stationSignupAdminRouter.get(
  '/status',
  stationSignupAdminRoute('status', async () => await readStationSignupStatus())
);

// Clear one account out of the manager review queue, optionally handing back
// the `dj` role the 30-day actuator took. See approveSelfSignup for the lock
// order it shares with jobs/station-signup-review, and for why
// `self_signup_downgraded_at` survives approval.
stationSignupAdminRouter.post(
  '/approve',
  stationSignupAdminRoute('approve', async (actorUserId, req) => {
    const body = (req.body ?? {}) as { userId?: unknown; restoreDjRole?: unknown };
    if (!body.userId || typeof body.userId !== 'string') {
      throw new StationSignupAdminError('Missing required field: userId', 400);
    }
    if (body.restoreDjRole !== undefined && typeof body.restoreDjRole !== 'boolean') {
      throw new StationSignupAdminError('restoreDjRole must be a boolean', 400);
    }
    // reviewerId comes from the session, never the body.
    return await approveSelfSignup({
      userId: body.userId,
      reviewerId: actorUserId,
      restoreDjRole: body.restoreDjRole === true,
    });
  })
);

app.use(STATION_SIGNUP_ADMIN_PREFIX, stationSignupAdminRouter);

// Resolve a login identifier (username or email) to a verification email.
// Public — rate-limited below alongside the other brute-force-sensitive
// endpoints. The login UI accepts a single "Username or email" field and
// calls this only when the identifier contains no '@'. Returning the email
// for a known username is a mild enumeration vector that matches the
// existing leak surface of /auth/sign-in/username (which already reveals
// "user exists" via its error responses). Rate limiting bounds it.
const lookupEmailHandler = async (req: Request, res: Response) => {
  try {
    const identifier = (req.body as { identifier?: unknown })?.identifier;
    if (!identifier || typeof identifier !== 'string') {
      return res.status(400).json({ error: 'identifier required' });
    }

    const email = await lookupEmailByIdentifier(identifier);
    return res.json({ email });
  } catch (error) {
    console.error('[LOOKUP EMAIL] Unexpected error:', error);
    getErrorReporter().captureException(error, { tags: { subsystem: 'lookup-email' } });
    return res.status(500).json({ error: 'Internal server error' });
  }
};

const completeOnboardingHandler = async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await completeOnboardingFromRequest(body, fromNodeHeaders(req.headers));
    return res.json(result);
  } catch (error) {
    if (error instanceof CompleteOnboardingError) {
      return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('[COMPLETE ONBOARDING] Unexpected error:', redactQueryParams(error));
    getErrorReporter().captureException(error, { tags: { subsystem: 'complete-onboarding' } });
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Self-service identity edit. The DJ's own `realName`/`djName`, and nothing
// else — see apps/auth/update-identity.ts for why this route exists rather
// than the `input: false` lock on those two fields being relaxed.
const updateIdentityHandler = async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await updateIdentityFromRequest(body, fromNodeHeaders(req.headers));
    return res.json(result);
  } catch (error) {
    if (error instanceof UpdateIdentityError) {
      return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('[UPDATE IDENTITY] Unexpected error:', redactQueryParams(error));
    getErrorReporter().captureException(error, { tags: { subsystem: 'update-identity' } });
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Passcode-gated self-signup (BS#2361). Public — no session, no JWT. The
// dedicated rate limiter below (not `rateLimitedPaths`) is what bounds
// abuse here; see its own comment for why the brute-force tier is wrong for
// this endpoint's traffic profile.
const stationSignupHandler = async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawIp = req.headers['x-real-ip'];
    const rawClientIp = Array.isArray(rawIp) ? rawIp[0] : rawIp;
    const result = await stationSignupFromRequest(body, rawClientIp);
    return res.status(201).json(result);
  } catch (error) {
    if (error instanceof StationSignupError) {
      return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('[STATION SIGNUP] Unexpected error:', redactQueryParams(error));
    getErrorReporter().captureException(error, { tags: { subsystem: 'station-signup' } });
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// isDevOrTest / isTestEnv are declared once, above the admin-prefix limiter
// near the top of this file (BS#2554) — see that declaration's comment for
// why it had to move ahead of the account-audit mount instead of staying
// here.
if (!isTestEnv) {
  // Strict limit for auth mutations vulnerable to brute-force attacks.
  // These are the only endpoints that need tight rate limiting.
  const authMutationRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
    keyGenerator: rateLimitKeyFromRequest,
  });

  const rateLimitedPaths = [
    '/auth/sign-in',
    '/auth/sign-up',
    // BS#2551: left in this shared 15min/10 bucket deliberately, not an
    // oversight the OTP mounts below got a dedicated limiter for. Every
    // real call to this endpoint today carries `type: 'sign-in'` (no WXYC
    // client sends `forget-password` here), and 15min/10 is already the
    // SAME tier `otpPasswordResetSendRateLimit` below uses for the
    // dedicated email-sending reset mounts — there is no looser-bucket
    // hazard to fix. See the FLAT_MOUNTS entry for this path in
    // apps/auth/audit-coverage.ts for the full reasoning.
    '/auth/email-otp/send-verification-otp',
    // M1 (code review BS#2537 PR #2545): was the literal string
    // '/auth/forget-password', which matches no better-auth route in the
    // installed version (^1.6.30) — the real "forgot password" route is
    // request-password-reset (see apps/auth/audit-coverage.ts's header).
    // The dead string matched nothing, so this is a strict tightening, not
    // a behavior change to anything that was actually rate-limited before.
    // It also makes the account-audit middleware's public-mount doc
    // comments (decision 11: "mounted ahead of the Express rate limiters")
    // literally true for this path, not just aspirational.
    '/auth/request-password-reset',
    '/auth/wxyc/lookup-email',
    '/auth/wxyc/complete-onboarding',
    // ADR 0008 — QR device-authorization. Including /code (anonymous,
    // brute-force on the 8-char user_code namespace), /approve (authenticated
    // state-changing), and /deny (authenticated; bounds noise from a stuck
    // client). NOT including /auth/device/token — the plugin enforces
    // pollingInterval server-side via lastPolledAt and returns a structured
    // `slow_down` JSON body when polling is too fast; an HTTP 429 in front
    // would shadow it and break every polling client.
    //
    // Also NOT including `GET /auth/device` (the claim step). Cannot use
    // the plain string form: express `app.use(path, mw)` is a *prefix*
    // match, so `/auth/device` would swallow `/auth/device/token` and
    // shadow `slow_down` in a 429. In practice the 8-char user_code space
    // is ~1.1e12 over a 5-min TTL — brute-forcing a live pending code is
    // impractical — so we accept this as defense-in-depth. If future data
    // shows real oracle abuse, wire in a method+exact-path limiter
    // (`app.use((req, next) => req.method === 'GET' && req.path === '/auth/device' ? limit : next)`).
    '/auth/device/code',
    '/auth/device/approve',
    '/auth/device/deny',
  ];

  for (const path of rateLimitedPaths) {
    app.use(path, authMutationRateLimit);
  }

  // BS#1261 — separate, more generous limiter for /auth/check-request-ban.
  // The brute-force-sensitive limiter above (10/15min) is too tight for the
  // per-request-line traffic profile, but the endpoint is public + does JWT
  // signature verification + 1-2 DB lookups per call, so leaving it
  // unbounded exposes the auth-service DB pool to a cheap DoS.
  const checkRequestBanRateLimit = rateLimit({
    windowMs: 60_000,
    limit: 120, // 2/s sustained per IP, well above expected ROM volume
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
    keyGenerator: rateLimitKeyFromRequest,
  });
  app.use('/auth/check-request-ban', checkRequestBanRateLimit);

  // M3 (code review BS#2547, corrected on re-review): the three OTP
  // password-reset arms get their OWN limiters, not `rateLimitedPaths`'s
  // 10/15min brute-force tier — decoupling them from sign-in's shared
  // bucket is right (two DJs resetting before a shift from the control
  // room's one egress IP shouldn't be able to lock out everyone's sign-in).
  // But the three paths do NOT have the same per-call cost, so they don't
  // get the same budget — an earlier version of this fix copied
  // `checkRequestBanRateLimit`'s 60s/120 shape onto all three, which is
  // wrong for two of them:
  //
  //   - EMAIL-SENDING paths (`request-password-reset`, `forget-password`
  //     alias): both call `sendVerificationOTP`, which fires a real SES
  //     email. `emailOTP()` (shared/authentication/src/auth.definition.ts)
  //     does not set `resendStrategy`, so there is no internal resend
  //     cooldown — every call mints a fresh OTP and sends a fresh email.
  //     A 120/min budget is a 120-message-per-minute mail-bomb vector
  //     against any address a caller names, plus an SES cost/reputation
  //     hit. This is the IDENTICAL operation, at the IDENTICAL cost, as
  //     the token-based `POST /request-password-reset` above — which sits
  //     in `rateLimitedPaths` at 10/15min — so it gets that same tier here,
  //     just on its own instance (not folded back into `rateLimitedPaths`,
  //     which would re-couple it to sign-in — the exact thing M3 fixed).
  //   - The VERIFY/COMPLETE path (`email-otp/reset-password`) sends no
  //     email at all, and better-auth already bounds guesses per
  //     identifier server-side (`allowedAttempts: 5`). Sized instead for
  //     hand-entry across a shared control-room IP: loose enough that one
  //     DJ mistyping a code doesn't block the room's other resets, tight
  //     enough to still bound the one `auth_user` read the email-lookup
  //     subject strategy performs per call (the DoS argument in
  //     docs/authentication.md).
  const otpPasswordResetSendRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
    keyGenerator: rateLimitKeyFromRequest,
  });
  for (const path of ['/auth/email-otp/request-password-reset', '/auth/forget-password/email-otp']) {
    app.use(path, otpPasswordResetSendRateLimit);
  }

  const otpPasswordResetVerifyRateLimit = rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
    keyGenerator: rateLimitKeyFromRequest,
  });
  app.use('/auth/email-otp/reset-password', otpPasswordResetVerifyRateLimit);

  // BS#2361 — station signup gets its OWN limiter, not `rateLimitedPaths`'s
  // 10/15min brute-force tier. Every legitimate caller of this endpoint
  // shares one IP (the control-room computer), so that tier would let three
  // DJs fumbling a hand-copied code lock the whole room out for fifteen
  // minutes with no manager on site. Adopts checkRequestBanRateLimit's shape
  // verbatim (60s/120): public, cheap per call (~3 indexed reads, one
  // insert, two AES decrypts), but must not exhaust the DB pool.
  //
  // Mounted only when the feature is ON, in lockstep with the route below:
  // a limiter on a path that answers nothing is a fingerprint of its own
  // (429 headers on an otherwise "nonexistent" path).
  if (isStationSignupEnabled()) {
    const stationSignupRateLimit = rateLimit({
      windowMs: 60_000,
      limit: 120,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'Too many requests, please try again later.' },
      keyGenerator: rateLimitKeyFromRequest,
    });
    app.use('/auth/wxyc/station-signup', stationSignupRateLimit);
  }

  // BS#2169 — GET /auth/get-session. auth.definition.ts's `customRules`
  // block disables better-auth's own IP-keyed limiter for this path (it
  // buckets by Cloudflare egress IP and never resets while continuously
  // busy — see the plan for the full mechanism); these two Express limiters
  // replace it.
  //
  // Two limiters, mounted in this exact order, not one. The IP-keyed
  // ceiling is a SECURITY REQUIREMENT, not an optimization — do not
  // "simplify" it away. Neither the session cookie nor the bearer token is
  // verified at keyGenerator time (that happens later, inside better-auth
  // itself), so a caller sending a fresh random `Authorization: Bearer
  // <nonce>` on every request mints a brand-new identity-keyed bucket every
  // request and is never throttled by the identity limiter alone — while
  // each request still costs a DB session lookup. See
  // plans/bs2169-get-session-limiter-key.md's "Why the second limiter is
  // not optional" for the full argument, and tests/unit/auth/rate-limiting.test.ts
  // for the test that pins both limiters staying mounted.
  const getSessionSharedOpts = {
    windowMs: 60_000,
    legacyHeaders: false,
    // Preserve the body shape both existing auth limiters above use so
    // dj-site sees one 429 shape across every auth route.
    message: { error: 'Too many requests, please try again later.' },
  };

  // Abuse ceiling: bounds fabricated-credential floods, which the identity
  // key below cannot. standardHeaders is off — this is an invisible
  // backstop, not a client contract, and two co-mounted limiters would
  // otherwise fight over the draft-7 headers (express-rate-limit writes
  // RateLimit-*/RateLimit-Policy unconditionally per limiter, and both
  // default requestPropertyName to 'rateLimit', so whichever limiter ran
  // last would silently win both).
  // Retry-After is NOT suppressed along with them — the custom handler sets it
  // explicitly; auth-rate-limit-metrics.ts has the why.
  // NOTE: rateLimitKeyFromRequest returns a BARE ip with no namespace
  // prefix, unlike sessionRateLimitKeyFromRequest's `ip:` fallback arm.
  // Separate express-rate-limit stores, so no poisoning between them — but
  // the two `ip`-shaped key spaces are NOT the same one.
  //
  // SETTLED (BS#2193): `rateLimitKeyFromRequest` normalizes an IPv6
  // X-Real-IP to its /56 via express-rate-limit's `ipKeyGenerator`, so one
  // client rotating through its delegated prefix cannot mint unlimited
  // ceiling buckets; IPv4 keys are unchanged. Whether nginx can hand us an
  // IPv6 X-Real-IP (/etc/nginx/nginx.conf on the EC2 host, not in this repo)
  // was NOT confirmed — DNS publishes no AAAA for api.wxyc.org, but the
  // `listen [::]` and Cloudflare real_ip config were unread — so the /56 key
  // is applied unconditionally. It rekeys every limiter sharing the
  // generator, deliberately: they all want a per-client bucket.
  const getSessionIpRateLimit = rateLimit({
    ...getSessionSharedOpts,
    limit: 600,
    standardHeaders: false,
    keyGenerator: rateLimitKeyFromRequest,
    handler: makeRateLimitMetricsHandler('ip'),
  });

  // Fairness: each DJ gets their own budget. This is the fix for the
  // reported bug (a shared per-Cloudflare-edge bucket silently logging DJs
  // out). This limiter owns the client-facing RateLimit headers.
  const getSessionIdentityRateLimit = rateLimit({
    ...getSessionSharedOpts,
    limit: 120,
    standardHeaders: 'draft-7',
    keyGenerator: sessionRateLimitKeyFromRequest,
    handler: makeRateLimitMetricsHandler('identity'),
  });

  app.use('/auth/get-session', getSessionIpRateLimit, getSessionIdentityRateLimit);

  // BS#2604 (parent epic #2534) — the fourteen authenticated flat mounts
  // `mountAuthenticatedAccountAudit` dispatches below (`/auth/change-password`,
  // `/auth/change-email`, `/auth/update-user`, `/auth/delete-user`, and the
  // ten `/auth/organization/*` mutations) carried NO rate limiter at all —
  // the exact defect class BS#2554 fixed for `/auth/admin`, left open here
  // until now (see the `account_audit_event` comment in
  // `shared/database/src/schema.ts`). That dispatch middleware resolves the
  // caller's session and INSERTs an audit row unconditionally, matching by
  // path with no auth check at that layer — the real authorization happens
  // later, inside better-auth's own handler — so an anonymous or
  // credential-stuffing loop against any of these paths cost one
  // `auth.api.getSession` DB read plus one `account_audit_event` INSERT per
  // request, with nothing bounding how often that could happen.
  //
  // Three dedicated instances below, not one shared bucket: the fourteen
  // paths are not one traffic profile, and a single bucket would reproduce
  // the PR #2550 shared-bucket hazard one level down — a DJ toggling dark
  // mode must not drain the budget a station manager needs for roster work.
  //
  // KEY-SPACE CORRECTION (found in review, binding — supersedes an earlier
  // "the control room is one egress IP" framing this block used to carry):
  // `rateLimitKeyFromRequest` does not key on a control-room IP. dj-site's
  // browser auth client resolves its base URL to a same-origin
  // `${window.location.origin}/auth` proxy (`lib/features/authentication/
  // client.ts`), and `app/auth/[...path]/route.ts` fetches `api.wxyc.org`
  // from the Cloudflare Workers runtime — so the TCP peer nginx sees, and
  // the value `X-Real-IP` carries (the live `/etc/nginx/nginx.conf` has no
  // `set_real_ip_from`/`real_ip_header`/`real_ip_recursive` directive; it
  // assigns `$remote_addr` verbatim), is a Cloudflare edge egress IP, not a
  // DJ's browser or a single control-room machine. Already measured on this
  // exact generator: `plans/bs2169-get-session-limiter-key.md` found 100%
  // of `/auth/get-session` traffic — same client, same proxy, same upstream
  // — landing on ~10 Cloudflare egress buckets. `auth_member` holds 174
  // `dj` + 8 `stationManager` + 5 `musicDirector`; split unevenly across
  // ~10 buckets, the busiest one plausibly carries most of the station.
  //
  // Consequence: under a shared-edge key, a tight limit buys NO brute-force
  // protection, only collateral damage. These three limiters are DoS
  // ceilings on audit-row minting, nothing more — see each limiter's own
  // comment below for why its number is sized that way. Per-account
  // brute-force defense is better-auth's own limiter (next paragraph) plus
  // a future identity-keyed arm, not this layer's job.
  //
  // better-auth's own limiter does NOT make this redundant.
  // `shared/authentication/src/auth.definition.ts` sets only
  // `customRules: { '/get-session': false }`, leaving its built-in limiter
  // at production defaults (10s/100) covering all fourteen of these paths
  // too. But that limiter lives inside `toNodeHandler`, mounted BELOW
  // `mountAuthenticatedAccountAudit` (see that call's own comment below) —
  // a request it rejects has already paid the audit dispatch's `getSession`
  // read, and the `finish` listener still fires with `outcome: 429`, so the
  // row is written regardless. It bounds handler work, not audit-layer
  // cost; these three Express-layer limiters are what bounds the latter, by
  // registering ahead of the audit dispatch.
  //
  // Sizing note that applies to all three limiters below: the live
  // `account_audit_event` table held 17 rows total spanning these fourteen
  // paths over the two days since BS#2537 shipped, and only `update-user`
  // appeared at all (6 events, never more than one in any 60s or 15min
  // window; zero organization mutations). That sample is too thin to size
  // from and does not cover semester start, which is the peak these numbers
  // have to clear — so they come from what the dj-site UI can emit plus
  // margin, not from measured load. If a real burst is ever measured above
  // one of them, raise the number rather than treating this comment as
  // settled — a 429 during legitimate use is worse than a loose bound.
  //
  // IPv6 (BS#2193): these limiters share `rateLimitKeyFromRequest`, which
  // keys an IPv6 `X-Real-IP` on its /56, so one client cannot mint buckets
  // by rotating through its own prefix.
  //
  // No 429 observability on these three, unlike the `/auth/get-session`
  // pair above (`makeRateLimitMetricsHandler`): a throttled request here
  // publishes no CloudWatch metric, only the standard `RateLimit-*`
  // response headers. Not built here — follow-up, not a drive-by.
  //
  // Forensic inversion, worth knowing before reading this table after an
  // incident: because these three limiters register ahead of
  // `mountAuthenticatedAccountAudit` (below), a burst that exceeds one of
  // them yields exactly `limit` audit rows and then silence for the rest of
  // the window — the 429 short-circuits above the audit dispatch, so a
  // sustained attempt looks, in the table, like it stopped rather than like
  // it continued unrecorded.

  // `/auth/update-user` is wired to an undebounced UI control: dj-site's
  // `ColorSchemeToggle` calls `authClient.updateUser()` straight out of an
  // `IconButton onClick` (via `useThemePreferenceActions().persistPreference`
  // in `src/hooks/themePreferenceHooks.ts`) with no debounce and no reload.
  // `ThemeSwitcher`/`ThemePicker` hit the same path but force a
  // `window.location.reload()` afterward, so they self-limit — the
  // light/dark toggle does not. A 60-SECOND window, not the 15-minute tier
  // below: a 15-minute window would mean one burst of toggling locks the
  // account out for the remaining fourteen minutes, while 60s recovers
  // within a minute. Shape borrowed from `checkRequestBanRateLimit` above,
  // for the same reason. Own instance: folding this into either tier below
  // would either starve the roster-work budget or apply a 15-minute lockout
  // to a UI toggle.
  //
  // 300, not a brute-force number: this key is the shared Cloudflare edge
  // (see the block comment above), so the legitimate worst case isn't one
  // DJ mashing a toggle — it's a client-side theme-migration firing
  // `updateUser()` once on load for every signed-in DJ, landing however
  // many of 174 `dj` + 8 `stationManager` + 5 `musicDirector` accounts sit
  // on the busiest of ~10 edge buckets, inside the same 60-second window.
  // 300/60s clears that with margin. Still a DoS ceiling, not brute-force
  // defense: a shared-edge key gives no individual account fairness, so
  // throttling one account being toggle-spammed by someone else on the same
  // edge is not this limiter's job — that needs a per-account
  // (identity-keyed) arm, a follow-up, not built here.
  const updateUserRateLimit = rateLimit({
    windowMs: 60_000,
    limit: 300,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
    keyGenerator: rateLimitKeyFromRequest,
  });
  app.use('/auth/update-user', updateUserRateLimit);
  // Same bucket, deliberately: `/auth/wxyc/update-identity` is the same
  // operation class — a signed-in DJ writing their own `auth_user` row — and
  // is strictly RARER than the toggle traffic this limit is sized for (a
  // settings-form save, not an `onClick`), so it fits under a ceiling built
  // for toggle bursts with room to spare. It is NOT in `rateLimitedPaths`'s
  // 10/15min brute-force tier: that bucket is keyed on the shared Cloudflare
  // edge (see the block comment above), so 10/15min across every DJ on one
  // edge bucket would lock the settings form for a quarter hour the moment a
  // few people edit their profile at the start of a semester — the exact
  // mis-sizing `sensitiveAuthMutationRateLimit` was corrected for.
  app.use('/auth/wxyc/update-identity', updateUserRateLimit);

  // `/auth/change-password`, `/auth/change-email`, `/auth/delete-user` —
  // rare, deliberate, security-sensitive operations, not UI chrome.
  // `change-password` takes `currentPassword` and is therefore a password
  // oracle; `change-email` sends mail. Its own instance and its own store —
  // never folded into `authMutationRateLimit`'s shared bucket, for the same
  // shared-edge-key reason as every other limiter in this block.
  //
  // Mounting `/auth/delete-user` also covers better-auth's
  // `/delete-user/callback` (the email-confirmation arm of the same flow).
  // That route is not itself one of the fourteen audited paths, so bounding
  // it is a small bonus, not a regression — noted here so the next reader
  // knows the mount is deliberately one route wider than the audited path.
  //
  // 200/15min, corrected from an earlier 10/15min that assumed this bucket
  // was a control-room IP. It is the shared Cloudflare edge instead (see
  // the block comment above), so 10/15min meant "ten of these three
  // security-sensitive operations, shared across whatever fraction of 174
  // `dj` + 8 `stationManager` + 5 `musicDirector` lands on one busy edge
  // bucket" — a semester-start password wave clears that in minutes and
  // locks legitimate DJs out of a security operation for the rest of the
  // window. 200/15min is sized for that wave with margin. Still a DoS
  // ceiling, not brute-force defense: a shared-edge key cannot give any one
  // account fairness, so throttling a genuine password-guessing attempt is
  // better-auth's own limiter's job (see the block comment above) plus a
  // future identity-keyed arm — not this instance's.
  const sensitiveAuthMutationRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 200,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
    keyGenerator: rateLimitKeyFromRequest,
  });
  for (const path of ['/auth/change-password', '/auth/change-email', '/auth/delete-user']) {
    app.use(path, sensitiveAuthMutationRateLimit);
  }

  // The ten `/auth/organization/*` mutations, as an EXPLICIT path list —
  // NOT the `/auth/organization` prefix. better-auth mounts 35 routes under
  // `/organization/`, of which only these ten are audited mutations;
  // dj-site reads its roster through `organization.listMembers` and
  // `getFullOrganization` from a handful of production call sites
  // (`lib/features/admin/api.ts`, `lib/features/authentication/
  // organization-utils.ts`, `AccountEditForm.tsx`), and a prefix limiter
  // would 429 the roster page for whichever slice of the shared edge is
  // browsing it — the same mistake PR #2550 made, in a new place.
  //
  // Segment-aware matching verified empirically before relying on it
  // (Express 5.2.1, `app.use`): `/auth/organization/create` matches
  // `/auth/organization/create` and `/auth/organization/create/sub`, and
  // does NOT match `create-role`, `create-team`, or `createx`. Without that
  // verification this list would silently over-match — `update` would
  // swallow `update-member-role`, `update-role`, and `update-team`, and
  // `delete` would swallow `delete-role`. That verification is load-bearing
  // for this path list being safe.
  //
  // 300/15min, corrected from an earlier 100/15min that mirrored
  // `adminPrefixRateLimit` as a genuine peer — same sitting, same manager,
  // roster work alternating with `/auth/admin/provision-user`. That peer
  // relationship still holds, but 100 inherited `adminPrefixRateLimit`'s
  // own control-room framing rather than being sized for the shared-edge
  // key this actually is — see the corrected BS#2554 note in
  // docs/authentication.md (its number is unchanged there; out of scope
  // here). 300/15min re-derives this one for the real key space: a
  // semester-start roster burst from a busy edge bucket, with margin. Still
  // a DoS ceiling, not brute-force defense: this key gives no manager
  // individual fairness against traffic from other managers on the same
  // edge — that is a future identity-keyed arm, not this instance's job.
  const organizationMutationRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
    keyGenerator: rateLimitKeyFromRequest,
  });
  const organizationMutationPaths = [
    '/auth/organization/create',
    '/auth/organization/update',
    '/auth/organization/delete',
    '/auth/organization/invite-member',
    '/auth/organization/cancel-invitation',
    '/auth/organization/accept-invitation',
    '/auth/organization/reject-invitation',
    '/auth/organization/remove-member',
    '/auth/organization/update-member-role',
    '/auth/organization/leave',
  ];
  for (const path of organizationMutationPaths) {
    app.use(path, organizationMutationRateLimit);
  }
}

// Account-audit flat mounts, authenticated half (BS#2537). Ahead of the
// better-auth catch-all below, like every other authenticated flat mount —
// these resolve the caller's session (`resolveActor: true`). Unlike the
// public mounts above (`adminPrefixAuditMiddleware` and
// `mountPublicAccountAudit`'s own FlatMounts), which sit ahead of the rate
// limiters declared LATER in this file — but NOT ahead of every rate
// limiter: `adminPrefixRateLimit` is deliberately mounted FIRST, at the top
// of the preceding `if (!isTestEnv)` block, specifically so the admin
// prefix stays bounded even before its own audit mount (see that limiter's
// own comment) — this mount now registers BELOW the `/auth/update-user`,
// sensitive-trio, and `/auth/organization/*` limiters declared in the
// `if (!isTestEnv)` block above (BS#2604): an over-budget request against
// any of those fourteen paths 429s before this middleware's `getSession`
// read and INSERT ever run. Nothing in Express enforces that registration
// order by itself, so tests/unit/auth/account-audit-mount-order.test.ts
// pins it explicitly.
// One `/auth` layer dispatching every authenticated FlatMount internally
// (simplify pass, code review BS#2537 PR #2545 follow-up) — this exact call
// site is a needle in tests/unit/auth/account-audit-mount-order.test.ts, so
// keep its text stable.
mountAuthenticatedAccountAudit(app);

// BS#3859: organization management, account changes and OIDC authorization, likewise refused to a capped session.
// Outside `!isTestEnv`, below the audit mount, above every handler.
app.use('/auth', refuseRoleCappedRoutes);

app.post('/auth/wxyc/lookup-email', lookupEmailHandler);
app.post('/auth/wxyc/complete-onboarding', completeOnboardingHandler);
app.post('/auth/wxyc/update-identity', updateIdentityHandler);

// BS#2361 — mounted only when STATION_SIGNUP_ENABLED is on. Not a
// convenience: with the flag off the path falls through to the better-auth
// handler's own catch-all below, so a disabled deployment is
// INDISTINGUISHABLE from one that never shipped the feature. Mounting the
// route unconditionally and answering `{"error":"Not found","code":"NOT_FOUND"}`
// advertised the endpoint's existence — and its exact body shape — to anyone
// probing, which is the opposite of what the 404 was for. The handler keeps
// its own flag guard for direct callers.
if (isStationSignupEnabled()) {
  app.post('/auth/wxyc/station-signup', stationSignupHandler);
}

// BS#1261 — request-line ban enforcement. Registered before the better-auth
// handler so this specific path doesn't fall through to better-auth's
// catch-all. ROM calls this on every POST /request to decide allow/block.
// The endpoint is intentionally public (no X-Internal-Key gate): callers
// authenticate per-request via JWT and/or X-Device-Fingerprint, and the
// response shape is driven by those. Per-IP rate limiting is applied
// above to bound the JWT-verify + DB lookup cost.
app.post('/auth/check-request-ban', checkRequestBanHandler);

// BS#3717: a capability-writing update-user holds its subject's turn across this awaited handler (BS#3821: and a request flagged stationManagerTurn holds the station-wide turn, taken first).
app.use('/auth', holdTurnAcross(toNodeHandler(auth)));

// Liveness/readiness endpoint. Body conforms to HealthCheckResponse from
// @wxyc/shared (api.yaml v1.3.0 / @wxyc/shared v0.13.0); the shape is the
// cross-language contract owned by wxyc-fastapi and adopted here so every
// WXYC service exposes the same status enum + per-dependency `services`
// map. Status codes are preserved verbatim — the upstream /auth/ok status
// is forwarded on the proxy-reachable branch and the catch branch keeps
// 500 — only the body shape changes. wxyc-canary checks `r.ok` only, so
// the body change is non-breaking for the alarm. See
// WXYC/Backend-Service#804.
app.get('/healthcheck', async (req, res) => {
  const authServiceUrl = `http://localhost:${port}`; // Use the port the server is listening on
  try {
    // Make an internal HTTP request to the better-auth /ok endpoint.
    // X-Real-IP is set to 127.0.0.1 because the loopback fetch has no real
    // client. At better-auth@1.6.26, every caller it can't resolve an IP for
    // shares ONE bucket keyed on the literal string `no-trusted-ip|<path>`
    // (only the "Rate limiting skipped" warning latches to one-shot, not the
    // limiter). So without this header the healthcheck would share a
    // rate-limit bucket with every other IP-less caller; with it, it gets its
    // own. We pass X-Real-IP rather than XFF because
    // `auth.definition.ts` configures `ipAddressHeaders: ['x-real-ip']` to
    // ignore client-controlled XFF spoofing. See #765, #774, BS#2169.
    const response = await fetch(`${authServiceUrl}/auth/ok`, {
      headers: { 'X-Real-IP': '127.0.0.1' },
    });

    // Forward the upstream status verbatim. Drain the body so the socket is
    // freed but discard the legacy `{ ok: true }` payload — the response
    // shape is the shared HealthCheckResponse, derived purely from
    // response.ok rather than the upstream body.
    await response.text().catch(() => undefined);
    const body: HealthCheckResponse = response.ok
      ? { status: 'healthy', services: { auth: 'ok' } }
      : { status: 'unhealthy', services: { auth: 'unavailable' } };
    res.status(response.status).json(body);
  } catch (error) {
    console.error('Error proxying /healthcheck to /auth/ok:', error);
    // If the internal call fails, it indicates a problem with the auth service itself
    const body: HealthCheckResponse = { status: 'unhealthy', services: { auth: 'unavailable' } };
    res.status(500).json(body);
  }
});

// Express error capture is Sentry's `expressIntegration`, configured in
// `instrument.ts` with `shouldCaptureAuthExpressError` (BS#1387, BS#2949) — no
// handler is registered here.

// PostHog's copy of what Sentry's expressIntegration captures, under the same predicate (BS#3409).
// fallbackErrorHandler always answers 500. For an Error, fallbackErrorHandler's own capture below reaches PostHog
// a second time, and the reporter's 60 s dedupe collapses the pair (a known overlap the issue accepts).
app.use(createExpressErrorMiddleware({ shouldCapture: shouldCaptureAuthExpressError, statusOf: () => 500 }));

// Fallback error handler — sanitises response body, forwards full error to
// Sentry. See `./fallback-error-handler.ts` for rationale (BS#1109).
app.use(fallbackErrorHandler);

const onAdminSyncError = (error: unknown) => {
  console.error('[ADMIN PERMISSIONS] Error fixing admin roles:', error);
  getErrorReporter().captureException(error, { level: 'warning', tags: { subsystem: 'admin-sync' } });
};

// Reconcile the admin flag for existing stationManagers. Runs on every boot,
// not once: it is the retry path for a membership hook that failed.
const runSyncAdminRoles = async () => {
  try {
    const { db, user, member, organization } = await import('@wxyc/database');
    const { eq, sql } = await import('drizzle-orm');

    await syncAdminRoles({
      defaultOrgSlug: process.env.DEFAULT_ORG_SLUG,
      // Find all users whose membership justifies the admin flag but who lack it.
      //
      // The role predicate is `grantsAdminFlag` in TS, not a SQL IN-list: this
      // is the same question the membership hooks answer, and this reconciler
      // is the retry path for a GRANT hook that failed, so the two must accept
      // exactly the same strings or the retry can't repair what the hook did.
      //
      // Note the motive is that consistency itself, NOT a live scenario: no
      // write path can store an alias like `station_manager` in the first place
      // (`organizationPlugin({ roles: WXYCRoles })` validates better-auth's own
      // updates, `provisionUser` gates on `Object.hasOwn(WXYCRoles, role)`), so
      // the widening `normalizeRole` inherited from the shared alias table is
      // read-side only — see its JSDoc. What a hardcoded list here would buy is
      // a second definition free to drift from the one in `admin-flag-sync.ts`,
      // which is the defect BS#2282 exists to remove.
      //
      // Scope, stated precisely because the surrounding change is about
      // grant/revoke symmetry and this sweep does NOT have it: it only ever
      // adds the flag. `syncAdminRoles` calls `setUserRole(id, 'admin')` and
      // nothing else, and the query below selects only users *missing* the
      // flag, so a failed *revocation* hook — a stationManager demoted to `dj`
      // whose `setUserRole(id, null)` write did not land — is not repaired
      // here and the stale `auth_user.role='admin'` persists. Closing that
      // needs a second sweep over `user.role='admin'` with no admin-granting
      // membership, which is new behavior on a privileged column and belongs
      // in its own change rather than this refactor.
      //
      // Sizing, since moving the predicate out of SQL widened this from a
      // selective query to the default org's whole roster (minus users already
      // flagged `admin`): ~2k memberships at WXYC, one row each of four short
      // columns, read once per auth-service boot and awaited before
      // `app.listen()`. That is well inside the budget, but note what it means
      // — startup latency now scales with roster size rather than with the
      // number of station managers, so if it ever does bite it will present as
      // a slow container boot on deploy, not as an error. Page it at that
      // point; do NOT reach for a `LIMIT`.
      // This is a repair sweep, and a bare limit would silently leave the
      // remainder unrepaired every boot, which is the failure mode the sweep
      // exists to prevent.
      findUsersMissingAdminFlag: async (defaultOrgSlug) => {
        const rows = await db
          .select({
            userId: user.id,
            userEmail: user.email,
            userRole: user.role,
            memberRole: member.role,
          })
          .from(user)
          .innerJoin(member, sql`${member.userId} = ${user.id}`)
          .innerJoin(organization, sql`${member.organizationId} = ${organization.id}`)
          .where(
            sql`${organization.slug} = ${defaultOrgSlug}
        AND (${user.role} IS NULL OR ${user.role} != 'admin')`
          );
        return rows.filter((row) => typeof row.memberRole === 'string' && grantsAdminFlag(row.memberRole));
      },
      setUserRole: async (userId, role) => {
        await db.update(user).set({ role }).where(eq(user.id, userId));
      },
    });
  } catch (error) {
    onAdminSyncError(error);
  }
};

// Initialize default user and sync admin roles before starting the server
void (async () => {
  await createDefaultUser();
  // Runs after createDefaultUser so the default org already exists. Gated by
  // CREATE_AUTO_DJ_USER (default off); idempotent skip-if-exists. See #1644.
  await createAutoDjUser();
  await runSyncAdminRoles();

  // Bootstrap oauthApplication rows for every trustedClient. See
  // `bootstrap-trusted-clients.ts` for why this exists. warn-and-continue to
  // match sibling `createDefaultUser` / `syncAdminRoles` posture — a transient
  // DB blip shouldn't take sign-in / session / provision-user down for a bug
  // that only affects OIDC token exchange for two clients. If bootstrap fails,
  // OIDC login 500s at first attempt (loud), everything else keeps working.
  const trustedClients = buildTrustedClients(process.env);
  if (trustedClients.length === 0) {
    console.log(
      '[OIDC BOOTSTRAP] no trustedClients configured — skipping (check *_OIDC_CLIENT_ID env vars if unexpected)'
    );
  } else {
    try {
      // Split the try so an `auth.$context` failure (plugin init, DB pool
      // warm-up race) doesn't mis-tag as an oidc-bootstrap failure — a
      // $context failure would break login/session/provision-user too, so
      // on-call needs the right root-cause tag.
      const context = await auth.$context;
      try {
        const { created, updated } = await bootstrapTrustedClients(context.adapter, trustedClients);
        console.log(
          `[OIDC BOOTSTRAP] trustedClients synced (${created} created, ${updated} updated of ${trustedClients.length})`
        );
      } catch (error) {
        console.error(
          '[OIDC BOOTSTRAP] Failed to sync trustedClients — OIDC token exchange will 500 until this is resolved.',
          error
        );
        getErrorReporter().captureException(error, { level: 'warning', tags: { subsystem: 'oidc-bootstrap' } });
      }
    } catch (error) {
      console.error('[AUTH CONTEXT] Failed to resolve auth.$context before bootstrap:', error);
      getErrorReporter().captureException(error, { level: 'warning', tags: { subsystem: 'auth-context' } });
    }
  }

  const server = app.listen(parseInt(port), () => {
    console.log(`listening on port: ${port}! (auth service)`);
  });

  function shutdown(signal: string): void {
    console.log(`[auth-shutdown] Received ${signal}, shutting down...`);
    server.close(() => {
      // Flush buffered rate-limit metrics before closing the DB (BS#2169).
      // The emitter's flush timer is unref'd on a 30 s interval, so without
      // this a deploy drops up to a full window of RateLimited points. The
      // call is internally bounded and never rejects, so it cannot delay or
      // wedge shutdown — see flushRateLimitMetrics.
      flushRateLimitMetrics()
        // Bounded, and never rejects: flushes Sentry and PostHog (BS#3409).
        .then(() => getErrorReporter().flush(2_000))
        .then(() => closeDatabaseConnection())
        .then(() => process.exit(0))
        .catch(() => process.exit(1));
    });
    setTimeout(() => server.closeAllConnections(), 5_000).unref();
    setTimeout(() => process.exit(1), 10_000).unref();
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
})();

export default app;
