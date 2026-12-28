import { getErrorReporter } from '@wxyc/observability';
import {
  account,
  db,
  deviceCode,
  invitation,
  jwks,
  member,
  oauthAccessToken,
  oauthApplication,
  oauthConsent,
  organization,
  session,
  user,
  verification,
} from '@wxyc/database';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import {
  admin,
  anonymous,
  bearer,
  deviceAuthorization,
  emailOTP,
  jwt,
  oidcProvider,
  organization as organizationPlugin,
  username,
} from 'better-auth/plugins';
import { generateId } from '@better-auth/core/utils/id';
import { and, eq, sql } from 'drizzle-orm';
import { authLogHandler } from './auth-log';
import { capabilityAssignGuardPlugin } from './capability-assign-plugin';
import { protectedAccountGuardPlugin, type GuardAuth } from './protected-account-guard';
import { WXYCRoles } from './auth.roles';
import {
  applyDeviceApproveRoleGate,
  applyDeviceSessionStampGate,
  capSessionUpdateAgainstDeviceFlow,
  stampDeviceSessionOnCreate,
  DEVICE_SESSION_TTL_MS,
  DEVICE_TOKEN_PATH,
} from './device-authorization';
import { stepUpRevocationPlugin, type CarriedSessionApi } from './step-up-revocation-plugin';
import { deriveUserNameOnCreate, deriveOrRejectUserNameOnUpdate } from './derive-user-display-name';
import { sendEmail, sendOTPEmail, sendResetPasswordEmail, sendVerificationEmailMessage } from './email';
import { buildTrustedClients } from './oidc-trusted-clients';
import { buildLoginPage } from './oidc-login-page';
import { buildResetUrl, rewriteUrlForFrontend } from './url-rewrite';
import { accountSetupTokenExpiresInSeconds } from './account-setup-token';
import { revokeOutstandingAccountSetupTokens } from './revoke-account-setup-tokens';
import { definePayloadFor, buildOidcUserInfoClaim, type MemberRoleRow } from './jwt-payload';
import {
  grantsAdminFlag,
  syncAdminFlagOnAddMember,
  syncAdminFlagOnRemoveMember,
  syncAdminFlagOnUpdateMemberRole,
  type AdminFlagSyncDeps,
} from './admin-flag-sync';

/**
 * The one place a station role is read. Both token-minting paths and the
 * device-approve gate resolve `role` from `auth_member`, never from
 * `auth_user.role` — that column is the better-auth admin plugin's system
 * flag and carries no station role.
 *
 * KNOWN GAP, deliberately not fixed here (BS#2286): this `.limit(1)` has no
 * `ORDER BY` and no default-org filter, so a user holding two memberships
 * mints a non-deterministic station role into their JWT, and a membership in
 * *any* organization can supply it. That is the same multi-membership hazard
 * this change removed from `hasOtherAdminMembership` below — the difference is
 * that fixing it here changes which role real users get in their token, which
 * deserves its own PR and its own review rather than riding along with a
 * refactor that is otherwise behavior-preserving.
 */
const selectMemberRole = async (userId: string): Promise<MemberRoleRow> => {
  const rows = await db.select({ role: member.role }).from(member).where(eq(member.userId, userId)).limit(1);
  return rows[0];
};

/** The user's stored `capabilities`, or `[]` when the row is missing or the column is NULL. */
const readCapabilities = async (userId: string): Promise<string[]> => {
  const rows = await db.select({ capabilities: user.capabilities }).from(user).where(eq(user.id, userId)).limit(1);
  return rows[0]?.capabilities ?? [];
};

/** An organization's memberships for the last-station-manager guard (BS#3822), which applies the role predicate. */
const selectOrgAccounts = async (orgSlug: string) =>
  db
    .select({
      userId: user.id,
      memberId: member.id,
      organizationId: member.organizationId,
      email: user.email,
      memberRole: member.role,
      userRole: user.role,
      banned: user.banned,
      banExpires: user.banExpires,
    })
    .from(member)
    .innerJoin(user, eq(member.userId, user.id))
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .where(eq(organization.slug, orgSlug));

/**
 * Does any *other* membership in the default organization still justify the
 * admin flag? Consulted when a member is removed, so a user who holds the
 * role through a second row does not lose it.
 */
const hasOtherAdminMembership = async (userId: string, defaultOrgSlug: string): Promise<boolean> => {
  // The role predicate is applied in TS via `grantsAdminFlag`, not as a SQL
  // IN-list, so grant and revocation accept exactly the same strings — a
  // hardcoded list here would stay narrow while the grant path widened with
  // the shared alias table (BS#2282). Consequently there is NO `.limit(1)`:
  // with the role filter out of SQL, a limit would return one arbitrary
  // membership, and a user holding both a `dj` and a `stationManager` row
  // would wrongly lose the flag on removal.
  //
  // The query is therefore unbounded, and nothing in the configuration bounds
  // it either — `organizationLimit` is NOT that bound, whatever its name
  // suggests: better-auth checks it only in `createOrganization`, so it caps
  // organizations a user creates, not memberships a user holds. What actually
  // keeps this small is the shape of the data — it is one user's rows in ONE
  // organization (`organization.slug = defaultOrgSlug`), and a user has no
  // reason to hold more than a handful of memberships there. Correctness
  // needs all of them, so a `LIMIT` would be wrong at any size.
  const rows = await db
    .select({ role: member.role })
    .from(member)
    .innerJoin(organization, sql`${member.organizationId} = ${organization.id}`)
    .where(
      sql`${member.userId} = ${userId}
                AND ${organization.slug} = ${defaultOrgSlug}`
    );
  return rows.some((row) => typeof row.role === 'string' && grantsAdminFlag(row.role));
};

/**
 * `defaultOrgSlug` is resolved per invocation, matching the hooks' original
 * per-fire `process.env` read.
 */
const adminFlagSyncDeps = (hookName: string): AdminFlagSyncDeps => ({
  defaultOrgSlug: process.env.DEFAULT_ORG_SLUG,
  setUserRole: async (userId, role) => {
    await db.update(user).set({ role }).where(eq(user.id, userId));
  },
  onError: (error) => console.error(`Error syncing admin role in ${hookName}:`, error),
});

/** A session row's `device_flow_expires_at`, which better-auth leaves off every session object it hands out. */
async function readDeviceFlowCap(token: string): Promise<Date | null> {
  const rows = await db
    .select({ cap: session.deviceFlowExpiresAt })
    .from(session)
    .where(eq(session.token, token))
    .limit(1);
  return rows[0]?.cap ?? null;
}

// Type annotation avoids TS2742: tsup's DTS emitter cannot reference
// better-auth's internal anonymous plugin types (unexported subpath).
// The `as` is safe — all Auth instances share the same runtime API surface.
export const auth = betterAuth({
  // better-auth logs the raw caught error, bound parameters included; route it through the redactor (BS#3054).
  logger: { log: authLogHandler },
  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: {
      user: user,
      session: session,
      account: account,
      verification: verification,
      jwks: jwks,
      organization: organization,
      member: member,
      invitation: invitation,
      deviceCode: deviceCode,
      oauthApplication: oauthApplication,
      oauthAccessToken: oauthAccessToken,
      oauthConsent: oauthConsent,
    },
  }),

  // better-auth's default session.expiresIn is 7 days and updateAge is 1 day.
  // Sessions stay alive because the roll-forward extends expiresAt under the
  // same session token (the token value never changes) whenever the client
  // touches a session endpoint such as /auth/token after updateAge has
  // elapsed. Under the 7-day default, a session left untouched for a week
  // fails the expiresAt check and is deleted (BS#966 pinned this window).
  // Pinning expiresIn here sets a rolling 1-year window that ordinary DJ usage
  // cadence keeps extending. Turning cookieCache off makes every /auth/token
  // call read the session row, so the extension happens on that call and a
  // revoked session is rejected immediately.
  session: {
    expiresIn: 60 * 60 * 24 * 365,
    updateAge: 60 * 60 * 24,
    cookieCache: { enabled: false },
    additionalFields: {
      // input: false on both keeps POST /update-session from lifting a QR session's caps.
      // ADR 0008: undeclared, better-auth drops the hard cap from the insert.
      deviceFlowExpiresAt: { type: 'date', required: false, input: false, returned: false },
      // BS#3857.
      roleCeiling: { type: 'string', required: false, input: false },
    },
  },

  // Base URL for the auth service
  baseURL: process.env.BETTER_AUTH_URL || 'http://localhost:8082/auth',

  // Trusted origins for CORS.
  //
  // `CORS_PREVIEW_ORIGINS` is unioned on rather than being another `||` rung:
  // it must widen the primary list, never replace it, and it must apply
  // whichever of the two primaries won. Wildcard entries (e.g.
  // `https://*.dj-site.pages.dev` for the dj-site Cloudflare Pages preview
  // deployments) pass straight through — better-auth matches each entry with
  // `matchesOriginPattern`, which understands `*`/`?` globs. The Express CORS
  // layer compiles the same wildcards via `resolveCorsOrigin` reading the same
  // variable, so both trust layers agree on exactly which previews are trusted.
  //
  // The previews deliberately do NOT live in `FRONTEND_SOURCE`: that variable
  // is read as a single origin by `oidc-login-page.ts`, `url-rewrite.ts`, and
  // `provision-user.ts`, and a comma-joined value parses there rather than
  // throwing (`new URL('https://a.org,https://b.dev').host` is `a.org,https`).
  trustedOrigins: [
    process.env.BETTER_AUTH_TRUSTED_ORIGINS || process.env.FRONTEND_SOURCE || 'http://localhost:3000',
    process.env.CORS_PREVIEW_ORIGINS ?? '',
  ]
    .join(',')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),

  // Email+password only (social omitted), admin-only creation is in UI
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    minPasswordLength: 8,
    disableSignUp: true,
    sendResetPassword: async ({ user, url, token }, request) => {
      const redirectTo = process.env.PASSWORD_RESET_REDIRECT_URL?.trim();
      const resetUrl = buildResetUrl(url, redirectTo);

      // Detect if this is a new user setup or actual password reset
      const userWithCustomFields = user as typeof user & {
        hasCompletedOnboarding?: boolean;
      };
      const isNewUserSetup = userWithCustomFields.hasCompletedOnboarding === false;

      const emailType = isNewUserSetup ? 'accountSetup' : 'passwordReset';

      // Account-setup invites that reach this hook (admin roster "Send Invite"
      // resend, or a forgot-password by a not-yet-onboarded DJ) arrive with
      // better-auth's 1-hour reset token already minted. Extend it to the
      // account-setup TTL so the emailed link matches provisionUser's long-lived
      // invite — DJs act on setup links days later (BS#1969). Genuine password
      // resets (completed users) keep the 1-hour default untouched. Uses `db`
      // directly (like the other hooks in this file) rather than `auth.$context`
      // to avoid referencing `auth` before its initializer completes.
      if (isNewUserSetup) {
        // Cutoff for the revocation below. better-auth minted this request's
        // token microseconds ago, so anything older is a superseded invite and
        // anything newer belongs to a concurrent send that must survive.
        const invitedAt = new Date();
        try {
          const extended = await db
            .update(verification)
            .set({ expiresAt: new Date(Date.now() + accountSetupTokenExpiresInSeconds() * 1000) })
            .where(eq(verification.identifier, `reset-password:${token}`))
            .returning({ id: verification.id });
          // better-auth minted this row microseconds ago, so a zero-row match is
          // never expected — it would mean the `reset-password:` identifier
          // contract drifted (e.g. a better-auth upgrade) and the DJ silently got
          // an un-extended 1-hour link, re-opening BS#1969 with no other signal.
          if (extended.length === 0) {
            getErrorReporter().captureException(
              new Error('Account-setup token expiry extension matched no verification row'),
              {
                tags: { subsystem: 'account-setup-invite', step: 'extend-token-expiry' },
              }
            );
          }
        } catch (error) {
          console.error('Error extending account-setup token expiry:', error);
          getErrorReporter().captureException(error, {
            tags: { subsystem: 'account-setup-invite', step: 'extend-token-expiry' },
          });
        }

        // This is the roster "Send Invite" resend path, which used to mint a
        // second concurrently-valid token on every click — better-auth's
        // resetPassword consumes only the token it is handed and never sweeps
        // the rest. Retire the predecessors so exactly one link is live; that
        // invariant is what makes the 30-day TTL affordable. Never throws.
        await revokeOutstandingAccountSetupTokens(user.id, {
          exceptIdentifier: `reset-password:${token}`,
          createdBefore: invitedAt,
        });
      }

      // Fire-and-forget so the /request-password-reset response isn't held open
      // on the SES round-trip — this hook is awaited by better-auth's
      // runInBackgroundOrAwait, so awaiting the send would block the endpoint on
      // SES latency for every reset. Throttles/bounces still reach Sentry rather
      // than vanishing (BS#1969). Mirrors the emailVerification hook below; the
      // endpoint keeps its generic 200 so a caller can't learn whether the
      // address exists.
      void sendEmail({
        type: emailType,
        to: user.email,
        url: resetUrl,
      }).catch((error) => {
        console.error(`Error sending ${emailType} email:`, error);
        getErrorReporter().captureException(error, {
          tags: { subsystem: 'auth-reset-email', email_type: emailType },
        });
      });
    },
    onPasswordReset: async ({ user }, request) => {
      console.log(`Password for user ${user.email} has been reset.`);
    },
  },

  emailVerification: {
    sendVerificationEmail: async ({ user, url }, request) => {
      const verificationUrl = rewriteUrlForFrontend(url);

      void sendVerificationEmailMessage({
        to: user.email,
        verificationUrl,
      }).catch((error) => {
        console.error('Error sending verification email:', error);
      });
    },
    autoSignInAfterVerification: true,
  },

  // Subdomain-friendly cookie setting (recommended over cross-site cookies)
  advanced: {
    defaultCookieAttributes: {
      sameSite: (process.env.COOKIE_SAME_SITE as 'lax' | 'strict' | 'none') || 'lax',
      secure: process.env.NODE_ENV === 'production',
    },
    // better-auth's getIp reads the first matching header in
    // `ipAddressHeaders` and trusts `value.split(',')[0].trim()` without
    // consulting Express's `trust proxy`. The default (`x-forwarded-for`)
    // is client-controlled — nginx appends to XFF rather than replacing
    // it, so an external caller can spoof `127.0.0.1` into the first slot
    // and share a rate-limit bucket with the auth healthcheck loopback.
    // The production nginx config (api.wxyc.org server block) sets
    // `X-Real-IP $remote_addr` authoritatively for /auth/* and /healthcheck,
    // so reading from `x-real-ip` makes XFF irrelevant for IP determination.
    // See WXYC/Backend-Service#774.
    ipAddress: {
      ipAddressHeaders: ['x-real-ip'],
    },
  },

  // BS#2169. better-auth keys its internal limiter on `${ip}|${path}`, and
  // 100% of /auth/get-session traffic reaches us from Cloudflare egress IPs
  // (dj-site's SSR arm is an edge-side fetch carrying only a cookie), so the
  // entire DJ population shares ~10 buckets. Worse, the limiter resets on time
  // since the last ALLOWED request, so a continuously-active key accumulates to
  // `max` and 429s regardless of rate. Express owns this path instead, keyed on
  // the session cookie — see apps/auth/rate-limit-key.ts.
  //
  // The key is `/get-session`, not `/auth/get-session`: normalizePathname
  // strips the basePath before matching. `false` short-circuits
  // resolveRateLimitConfig before storage is touched.
  //
  // This block does NOT enable rate limiting or change window/max — those keep
  // their create-context defaults (`enabled: ?? isProduction`, 10s/100).
  rateLimit: {
    customRules: {
      '/get-session': false,
    },
  },

  plugins: [
    admin(),
    username({ minUsernameLength: 2 }),
    anonymous({
      emailDomainName: 'anonymous.wxyc.org',
    }),
    bearer(),
    // BS#3570: resolves the session through auth.api.getSession so bearer callers are seen, see capability-assign-plugin.ts.
    capabilityAssignGuardPlugin(() => auth, { selectMemberRole, readCapabilities }),
    // BS#3822/BS#3823: refuses a write that would leave no usable station manager, see protected-account-guard.ts.
    // The cast: while `auth` is being defined its type has no plugin endpoints, but both plugins are in this list.
    protectedAccountGuardPlugin(() => auth as unknown as GuardAuth, { selectOrgAccounts }),
    jwt({
      // JWT plugin configuration
      // JWKS endpoint automatically exposed at /api/auth/jwks
      // Custom payload to include organization member role and capabilities
      jwt: {
        definePayload: definePayloadFor(selectMemberRole, (error) =>
          console.error('[JWT] Failed to fetch member role:', error)
        ),
      },
    }),
    oidcProvider({
      loginPage: buildLoginPage(process.env),
      allowDynamicClientRegistration: false,
      requirePKCE: true,
      // #1580 — route id_token signing through the JWT plugin's asymmetric
      // key (RS256 / EdDSA) rather than the default per-client HMAC (HS256).
      // Better-auth's HS256 path signs with `client.clientSecret` as the
      // HMAC key (`node_modules/better-auth/dist/plugins/oidc-provider/index.mjs:649`);
      // for a public client (`type: 'public'`, no `clientSecret`), the call
      // reduces to `sign(new TextEncoder().encode(undefined))` → zero-length
      // key → jose throws `JWSInvalid` → 500 out of the token endpoint. The
      // JWT plugin's asymmetric signer works uniformly for `web` and
      // `public` clients and needs no per-client secret. This flag requires
      // the `jwt()` plugin to be registered ahead of `oidcProvider` — the
      // pin is asserted by `tests/unit/authentication/oidc-provider-public-client-jwt.test.ts`.
      // Do not flip this to `false` without also removing the wxyc-canary
      // public trustedClient (see #1578, wxyc-canary#60).
      useJWTPlugin: true,
      trustedClients: buildTrustedClients(process.env),
      getAdditionalUserInfoClaim: async (userRecord) => buildOidcUserInfoClaim(userRecord, selectMemberRole),
    }),
    organizationPlugin({
      // Configure for single organization model
      allowUserToCreateOrganization: false, // Only admins can create organizations
      organizationLimit: 1, // Users can only be in one organization
      roles: WXYCRoles,
      // Role information is included via custom JWT definePayload function above
      organizationHooks: {
        // Sync global user.role when members are added to default organization
        afterAddMember: async (data) => syncAdminFlagOnAddMember(data, adminFlagSyncDeps('afterAddMember')),

        // Sync global user.role when member roles are updated
        afterUpdateMemberRole: async (data) =>
          syncAdminFlagOnUpdateMemberRole(data, adminFlagSyncDeps('afterUpdateMemberRole')),

        // Sync global user.role when members are removed from default organization
        afterRemoveMember: async (data) =>
          syncAdminFlagOnRemoveMember(data, { ...adminFlagSyncDeps('afterRemoveMember'), hasOtherAdminMembership }),
      },
    }),
    // ADR 0008 — QR sign-in for the shared control-room computer (RFC 8628).
    // Browser at dj.wxyc.org calls /device/code, polls /device/token, and the
    // DJ approves from the iOS app via /device/approve. The role gate
    // (hooks.before) rejects `member` users with `access_denied`; device-auth
    // sessions alone live 12h (session.create.before for the row, hooks.after
    // for the cookie). The verificationUri keeps a
    // universal-link fallback open for later but the iOS app reads the
    // user_code out of the QR payload directly — it does not navigate the
    // URL.
    deviceAuthorization({
      expiresIn: '5min',
      interval: '5s',
      userCodeLength: 8,
      deviceCodeLength: 32,
      verificationUri: 'https://dj.wxyc.org/device-auth',
      // Upstream quirk on better-auth ≤ 1.6.20: `schema` was declared
      // `z.custom(() => true)` with no `.optional()` in
      // deviceAuthorizationOptionsSchema, so the runtime zod parse threw
      // when absent while TypeScript's looser `unknown` type hid it. Fixed
      // upstream in 1.6.21 (better-auth#9939); this `{}` becomes droppable
      // once we bump the dependency (dependabot #1510). Passing `{}` stays
      // safe on 1.6.22 — `mergeSchema()` folds in the plugin defaults from
      // node_modules/better-auth/dist/plugins/device-authorization/schema.mjs.
      schema: {},
    }),
    emailOTP({
      async sendVerificationOTP({ email, otp, type }) {
        void sendOTPEmail({ to: email, otp, type }).catch((error) => {
          // Pre-2026-05-24 this was console.error only, so SES errors were
          // invisible to Sentry / oncall. The OTP path is the loudest
          // user-visible email; the other three callers in this file still
          // use console.error and can be migrated as a follow-up.
          console.error('Error sending OTP email:', error);
          getErrorReporter().captureException(error, { tags: { subsystem: 'auth-otp', email_type: type } });
        });
      },
      otpLength: 6,
      expiresIn: 300,
      disableSignUp: true,
      allowedAttempts: 5,
      storeOTP: process.env.NODE_ENV === 'production' ? 'hashed' : 'plain',
    }),
    // BS#3862. Keep it after anonymous(); see the plugin's doc comment.
    stepUpRevocationPlugin(() => auth as unknown as CarriedSessionApi),
  ],

  hooks: {
    // ADR 0008: gate /device/approve so non-DJ users can't approve a QR
    // sign-in. The plugin's own session check 401s anonymous callers; this
    // hook adds the role check on top.
    //
    // ctx.context.session is not pre-populated for /device/approve — the
    // plugin's handler resolves it on its own via getSessionFromCtx (see
    // node_modules/better-auth/dist/plugins/device-authorization/routes.mjs
    // deviceApprove). We do the same here so the role lookup runs against
    // the same session the handler will see. Costs one extra DB round-trip
    // per approve request, fine for the ADR 0008 path.
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== '/device/approve') return;
      const session = await getSessionFromCtx(ctx);
      if (!session?.user?.id) return; // let the plugin's own UNAUTHORIZED fire
      await applyDeviceApproveRoleGate(session.user.id, selectMemberRole, async (uid) => {
        // S1 (#1494 review): reset any *pending* device-code row the
        // rejected user claimed via GET /auth/device?user_code=… so the
        // plugin's `deviceCodeRecord.userId === session.user.id` check
        // stops treating them as the approver. Scoped by (userId + pending)
        // so we don't disturb an in-flight approval elsewhere.
        await db
          .update(deviceCode)
          .set({ userId: null })
          .where(and(eq(deviceCode.userId, uid), eq(deviceCode.status, 'pending')));
      });
    }),
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path === '/admin/create-user') {
        // BS#1118: key the auto-verify UPDATE off the just-created user's id,
        // not the request-body email. The admin/create-user endpoint's own
        // handler lowercases ctx.body.email before storing it and only
        // checks for a case-sensitive existing match, so an admin submitting
        // a different case than what ends up on disk (or a pre-existing
        // case-variant row from another write path) previously meant
        // `WHERE email = ctx.body.email` could silently miss the new row,
        // flip an unrelated same-email-different-case row instead, or (in a
        // create race) flip both. ctx.context.returned is the endpoint's
        // `ctx.json({ user })` response body — the same mechanism the
        // /device/token hook below already relies on — so the created id is
        // available here.
        const created = ctx.context.returned as { user?: { id?: string } } | undefined;
        const userId = created?.user?.id;
        if (!userId || typeof userId !== 'string') {
          return;
        }

        // Auto-verify email for admin-created users (trusted operation)
        try {
          await db.update(user).set({ emailVerified: true }).where(eq(user.id, userId));
        } catch (error) {
          console.error('Error auto-verifying admin-created user:', error);
        }
        return;
      }

      // ADR 0008: the cookie and expires_in of a /device/token session. The row
      // already carries its 12h expiry (stampDeviceSessionOnCreate); both are
      // set to match it, so the browser and DB agree. A row without the stamp
      // is revoked first (BS#3945, applyDeviceSessionStampGate).
      // ctx.context.returned is the raw body object `ctx.json` produced when
      // the dispatcher is invoked with asResponse=false (see
      // node_modules/better-auth/dist/api/dispatch.mjs:225) — mutating
      // expires_in on it propagates to the HTTP response.
      if (ctx.path === DEVICE_TOKEN_PATH) {
        const newSession = ctx.context.newSession;
        const body = ctx.context.returned as { expires_in?: number } | undefined;
        // Only on the success path: failed polls (authorization_pending,
        // slow_down, expired_token, access_denied) don't populate newSession.
        if (!newSession || !body) {
          return;
        }

        // Before the cookie and expires_in, which would both claim 12h for a
        // row the stamp skipped.
        await applyDeviceSessionStampGate(
          newSession.session,
          (token) => ctx.context.internalAdapter.deleteSession(token),
          getErrorReporter()
        );

        // The device-authorization plugin's /device/token route creates the
        // session (setNewSession) but never setSessionCookie — it is an OAuth
        // token endpoint that hands the session back as a bearer `access_token`
        // in the body. WXYC's shared-computer QR flow is browser-based (the
        // "device" is the control-room browser), and that browser drives SSR
        // requireAuth off the session *cookie*, not the bearer. Without this the
        // poll 200s but the browser never actually signs in (WXYC/dj-site#841).
        // Emit the cookie here, clamped to the same 12h ceiling as the DB row
        // (ADR 0008) via an explicit maxAge override.
        await setSessionCookie(ctx, newSession, false, {
          maxAge: DEVICE_SESSION_TTL_MS / 1000,
        });
        body.expires_in = DEVICE_SESSION_TTL_MS / 1000;
      }
    }),
  },

  // Auto-add every newly created non-anonymous user to the default
  // organization as a `member`. Acts as a safety net for any code path that
  // creates users without going through `provisionUser` (e.g. better-auth's
  // bare `POST /admin/create-user` admin endpoint). Without this, those
  // users land in `auth_user` with no `auth_member` row, which breaks
  // `organization.listMembers` (FORBIDDEN) for the affected user and any
  // call that tries to promote them. provisionUser still sets the requested
  // role; it now upserts on top of the row this hook auto-creates.
  databaseHooks: {
    user: {
      create: {
        // DJ real-name PII safeguards plan, Track 2b: the one choke point
        // for auth_user.name — see derive-user-display-name.ts for the full
        // constraint writeup (the {data} merge contract, why update.before
        // can't fetch the row it's updating).
        before: async (data) =>
          deriveUserNameOnCreate(
            data as { name: string; username?: string | null; djName?: string | null } & Record<string, unknown>
          ),
        after: async (createdUser) => {
          const u = createdUser as { id: string; isAnonymous?: boolean | null };
          // Anonymous-plugin users are per-device throwaways, not station members.
          if (u.isAnonymous) return;

          const defaultOrgSlug = process.env.DEFAULT_ORG_SLUG;
          if (!defaultOrgSlug) {
            console.warn(`[user.create.after] DEFAULT_ORG_SLUG not set; skipping auto-membership for ${u.id}`);
            return;
          }

          try {
            const orgRows = await db
              .select({ id: organization.id })
              .from(organization)
              .where(eq(organization.slug, defaultOrgSlug))
              .limit(1);
            if (orgRows.length === 0) {
              console.warn(
                `[user.create.after] No organization with slug "${defaultOrgSlug}"; skipping auto-membership for ${u.id}`
              );
              return;
            }

            const existing = await db
              .select({ id: member.id })
              .from(member)
              .where(and(eq(member.userId, u.id), eq(member.organizationId, orgRows[0].id)))
              .limit(1);
            if (existing.length > 0) return;

            await db.insert(member).values({
              id: generateId(32),
              userId: u.id,
              organizationId: orgRows[0].id,
              role: 'member',
              createdAt: new Date(),
            });
          } catch (error) {
            // Don't fail user creation just because the safety-net insert
            // hit a race or transient error — the operator can backfill
            // with scripts/backfill-missing-org-members.ts.
            console.error('[user.create.after] Failed to auto-add member row:', error);
          }
        },
      },
      update: {
        // Same Track 2b choke point as create.before above — payload-only,
        // see derive-user-display-name.ts for why (update.before never
        // receives the row it's updating). This hook can also return
        // `false` and abort the entire write — see the rejection policy on
        // `deriveOrRejectUserNameOnUpdate` in derive-user-display-name.ts.
        before: async (data) =>
          deriveOrRejectUserNameOnUpdate(data as { djName?: string | null } & Record<string, unknown>),
      },
    },
    session: {
      create: {
        // ADR 0008, BS#3857, BS#3953: see stampDeviceSessionOnCreate.
        before: async (data, ctx) =>
          stampDeviceSessionOnCreate(data, ctx, readDeviceFlowCap, (error) => {
            console.error('[device-auth] Refused a session that could not inherit the QR cap:', error);
            getErrorReporter().captureException(error, { tags: { subsystem: 'device-authorization' } });
          }),
      },
      update: {
        // ADR 0008 — enforce the device-flow 12h cap against better-auth's
        // rolling refresh. `getSession` past `updateAge` (default 1d) calls
        // `internalAdapter.updateSession(token, {expiresAt: now + expiresIn})`
        // and, because our global session.expiresIn is pinned to 1 year and
        // the refresh math triggers on the very first read of a 12h session,
        // that would silently walk the row back out to a year.
        //
        // We look up the row's `device_flow_expires_at` via the token in
        // the endpoint context (set by `getSession` before its updateSession
        // call) and, if the incoming write wants a later `expiresAt`,
        // downgrade it to the cap. Non-device sessions have `cap === null`
        // and the helper is a no-op — the password-auth refresh path is
        // unaffected. If we can't identify the session (no context.session)
        // we skip the cap; the cap is best-effort, and the sweeper-style
        // fallback would be a follow-up (BS#1494 review).
        before: async (data, ctx) => {
          const payload = data as { expiresAt?: Date | string | null } & Record<string, unknown>;
          if (!payload.expiresAt) return;
          const contextWithSession = (ctx ?? {}) as {
            context?: { session?: { session?: { token?: string | null } | null } | null };
          };
          const token = contextWithSession.context?.session?.session?.token;
          if (!token) return;
          try {
            return capSessionUpdateAgainstDeviceFlow(payload, await readDeviceFlowCap(token));
          } catch (error) {
            console.error('[device-auth] Session-update cap lookup failed:', error);
            getErrorReporter().captureException(error, { tags: { subsystem: 'device-authorization' } });
            return;
          }
        },
      },
    },
  },

  // Enable username-based login
  username: { enabled: true },

  user: {
    additionalFields: {
      // input: false (BS#2297 review finding 3): without it, better-auth's
      // public POST /update-user let any signed-in session rewrite
      // realName/djName directly — bypassing every enumerated write flow
      // (provisioning, onboarding, dj-site's admin roster path) and the
      // databaseHooks.user choke point this whole plan builds around.
      // input:false is enforced only by the public route handlers
      // (api/routes/update-user.mjs's parseUserInput call, and sign-up's);
      // verified it does NOT break the two legitimate writers, both of
      // which bypass that filtering entirely:
      //   - dj-site's roster editing (authClient.admin.updateUser) hits the
      //     admin plugin's adminUpdateUser route, which passes ctx.body.data
      //     straight to internalAdapter.updateUser with no input-filtering
      //     call anywhere in that route.
      //   - provisioning (provision-user.ts, internalAdapter.createUser) and
      //     onboarding (complete-onboarding.ts, internalAdapter.updateUser)
      //     both call internalAdapter methods directly, which hand their
      //     payload straight to createWithHooks/updateWithHooks — no
      //     input-filtering call there either.
      //
      // This lock and the databaseHooks.user veto (derive-user-display-name.ts's
      // deriveOrRejectUserNameOnUpdate) are complementary, not redundant: this
      // input:false block cannot reach the core `name` field at all (better-auth
      // destructures `name` out of `body` before parseUserInput ever runs, so
      // there is no additionalFields gate for it to sit behind), and the hook
      // veto cannot be bypassed by a non-public writer the way an input-level
      // lock could be (it runs inside createWithHooks/updateWithHooks itself,
      // not in route-level filtering). Do not remove either mechanism believing
      // the other already covers it.
      realName: { type: 'string', required: false, input: false },
      djName: { type: 'string', required: false, input: false },
      appSkin: { type: 'string', required: true, defaultValue: 'modern-light' },
      // input:false (BS#2358). Explicit rather than inherited, deliberately.
      // better-auth's own anonymous plugin already declares this field
      // `input: false` (plugins/anonymous/schema.mjs), and today THAT
      // declaration is what holds on the write path: `getFields()`
      // (better-auth/dist/db/schema.mjs) spreads plugin schemas AFTER
      // `options.user.additionalFields`, so the plugin's entry wins for
      // `parseUserInput`. But `getAuthTables()` (@better-auth/core) spreads the
      // two in the OPPOSITE order — additionalFields last — so this entry is
      // the one that wins there. Leaving the flag off meant the lock held only
      // by virtue of which of two contradictory merge orders a given call site
      // happens to use; restating it here removes that dependency instead of
      // betting on it surviving a better-auth bump. No legitimate writer is
      // affected: /sign-in/anonymous sets isAnonymous through
      // `internalAdapter.createUser` directly, which never calls parseUserInput.
      isAnonymous: { type: 'boolean', required: false, defaultValue: false, input: false },
      // input:false (BS#2358 / station-signup-schema): without it, public
      // POST /update-user could already flip this — the same BS#2297 hole,
      // just never registered with the flag until now. Every current writer
      // goes through internalAdapter or a direct db.update, so the flag
      // breaks nothing.
      hasCompletedOnboarding: { type: 'boolean', required: false, defaultValue: false, input: false },
      // Station self-signup review tracking (BS#2358). All three input:false
      // for the same BS#2297 reason as realName/djName above:
      // selfSignupReviewedAt/_By are exactly the shape that finding warned
      // about, and the account holder under review is signed in, so without
      // the lock a DJ could approve their own pending signup via public
      // /update-user. (BS#2362's approve endpoint therefore must not use
      // public /update-user — it uses the admin plugin route, which bypasses
      // parseUserInput. That is the point of the lock, not a problem with it.)
      //
      // `returned` is the SEPARATE, output-side flag, and only
      // selfSignupReviewedBy carries it. The two flags are independent:
      // `parseUserInput` filters on `input`, `parseUserOutput`
      // (better-auth/dist/db/schema.mjs:24 -> filterOutputFields) filters on
      // `returned`, so input:false alone leaves a field on every response body.
      //
      // Why selfSignupReviewedBy is `returned: false`: it holds ANOTHER
      // person's `auth_user.id` — the manager who cleared the review. Without
      // the flag that id rides /get-session back to the very DJ who was
      // reviewed, and `buildJwtPayload` spreads the whole user object, so it
      // also lands in the signed JWT; /admin/list-users maps rows through the
      // same parseUserOutput. A reviewer's internal id is not part of any
      // contract those consumers have; this is the one field here that
      // discloses a third party.
      //
      // The OIDC `additional_user_info` claim handed to every relying party
      // (wxyc-crm, wxyc-canary) is NOT covered by this flag: better-auth gives
      // `getAdditionalUserInfoClaim` the raw `findUserById` row, never a
      // parseUserOutput result. It is protected by `buildOidcUserInfoClaim`
      // returning exactly `{ role, capabilities }` (jwt-payload.ts), pinned by
      // a payload test in tests/unit/authentication/jwt-payload.test.ts.
      //
      // Why selfSignupAt and selfSignupReviewedAt are NOT `returned: false`,
      // deliberately — verified against better-auth, not assumed. `returned`
      // is global, not audience-scoped: the admin plugin's roster route runs
      // the same filter (`plugins/admin/routes.mjs:373` maps every row through
      // `parseUserOutput`), so hiding these hides them from
      // `admin/list-users` too. dj-site's roster review queue reads them
      // straight off that payload — its `isPendingManagerReview` predicate is
      // `self_signup_at IS NOT NULL AND self_signup_reviewed_at IS NULL` — and
      // an absent field silently pins that predicate to a constant: drop
      // selfSignupReviewedAt and every reviewed account reads as pending
      // forever; drop selfSignupAt and the queue is permanently empty, the
      // exact "ships looking healthy with an empty manager queue" failure the
      // epic warns about. Nothing goes red either way. Both are timestamps on
      // the account holder's OWN row and name no third party, so the trade is
      // one-sided: a manager's id is withheld, two of the subject's own
      // timestamps are not. If a "reviewed by <name>" display is ever wanted
      // in the roster, it must come from an admin endpoint of ours (BS#2362's
      // surface), never from re-opening this flag.
      selfSignupAt: { type: 'date', required: false, input: false },
      selfSignupReviewedAt: { type: 'date', required: false, input: false },
      selfSignupReviewedBy: { type: 'string', required: false, input: false, returned: false },
      // selfSignupDowngradedAt (BS#2364): the marker jobs/station-signup-review
      // stamps when it auto-downgrades an unreviewed account dj -> member.
      //
      // input: false for a sharper version of the reason above — this is the
      // ONE field here whose value suppresses an automatic privilege action.
      // The job's downgrade pass selects `AND self_signup_downgraded_at IS
      // NULL`, so a signed-in DJ who could POST /update-user this column would
      // exempt themselves from the 30-day backstop permanently, with nothing
      // going red. Its only legitimate writer is the job's own `db.update`,
      // which never touches parseUserInput.
      //
      // NOT `returned: false`, for exactly the reason the two sibling
      // timestamps aren't, and the reason selfSignupReviewedBy is: `returned`
      // is global rather than audience-scoped, and this timestamp names nobody
      // but the account holder. It records what happened to the subject's own
      // row, not who did it — the job is the actor, and it is not a person.
      // Hiding it would hide it from `admin/list-users` too, which is the only
      // payload dj-site's roster has: a manager looking at a `member`-role
      // account in the review queue could not tell "auto-downgraded on
      // 2026-08-06, still needs review" from "signed up as a member", and
      // BS#2362's approve endpoint could not preserve it as history. The
      // asymmetry with selfSignupReviewedBy is deliberate and one-sided: a
      // third party's id is withheld, three of the subject's own timestamps
      // are not.
      selfSignupDowngradedAt: { type: 'date', required: false, input: false },
      // Cross-cutting capabilities independent of role hierarchy (e.g., 'editor', 'webmaster').
      //
      // input:false (BS#2358). This is the highest-stakes instance of the
      // BS#2297 hole above, because the field is a PRIVILEGE grant rather than
      // PII: `buildJwtPayload` and `buildOidcUserInfoClaim` (jwt-payload.ts)
      // copy the array verbatim onto the JWT and OIDC `capabilities` claim, and
      // docs/authentication.md records that claim gating WXYC/wxyc-crm's
      // donor-dedup admin tool (`crm_merge`) and dj-site's editor/webmaster
      // surfaces. Without the flag the escalation was a single request:
      // POST /update-user sits behind `sessionMiddleware` only and types its
      // body `z.record(z.string(), z.any())`, `parseInputData` passes through
      // every additionalField that lacks input:false, and the
      // `databaseHooks.user.update.before` choke point only vetoes `name` — so
      // any signed-in DJ could grant themselves any capability.
      //
      // Verified this does NOT break the documented operator grant path:
      // `authClient.admin.updateUser` (dj-site's AccountEditForm.tsx
      // `updateCapabilities`) hits the admin plugin's `/admin/update-user`,
      // which passes `ctx.body.data` straight to `internalAdapter.updateUser`
      // with no `parseUserInput` call anywhere in the route — the same bypass
      // the realName/djName writeup above verified.
      capabilities: { type: 'string[]', required: false, defaultValue: [], input: false },
    },
  },
}) as unknown as ReturnType<typeof betterAuth>;
