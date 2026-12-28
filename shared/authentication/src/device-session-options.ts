/**
 * The better-auth wiring of a QR sign-in session, shared by auth.definition.ts and the real-router test fixture
 * (`tests/unit/authentication/fixtures/mint-qr-session-jwts.ts`), so the fixture runs what production runs (BS#3975).
 * It takes its database read and error sinks as arguments and must not import `@wxyc/database`.
 */
import type { ErrorReporter } from '@wxyc/observability';
import type { BetterAuthOptions, GenericEndpointContext } from 'better-auth';
import { setSessionCookie } from 'better-auth/cookies';
import {
  applyDeviceSessionStampGate,
  capSessionUpdateAgainstDeviceFlow,
  DEVICE_SESSION_TTL_MS,
  DEVICE_TOKEN_PATH,
  stampDeviceSessionOnCreate,
} from './device-authorization';

/** An after-hook's context: `returned` is the endpoint's response body. */
type AfterHookContext = GenericEndpointContext & { context: { returned?: unknown } };

/**
 * `session`: the options to spread into betterAuth's `session` block. `databaseHooks.session`: the hooks that stamp and
 * hold a session's caps. `afterDeviceToken`: the `/device/token` arm of `hooks.after`, a no-op on every other path.
 * `readDeviceFlowCap` reads a session row's hard cap; `onError` receives what a database hook swallowed;
 * `getErrorReporter` is where the after-hook reports a session it revokes. `session.expiresIn` is the lifetime of
 * every session, password and anonymous ones included, not only QR ones.
 */
export function deviceSessionAuthOptions({
  readDeviceFlowCap,
  onError,
  getErrorReporter,
}: {
  readDeviceFlowCap: (token: string) => Promise<Date | null | undefined>;
  onError: (message: string, error: unknown) => void;
  getErrorReporter: () => Pick<ErrorReporter, 'captureException'>;
}) {
  const options = {
    // better-auth's default session.expiresIn is 7 days and updateAge is 1 day.
    // Sessions stay alive because the roll-forward extends expiresAt under the
    // same session token (the token value never changes) whenever the client
    // touches a session endpoint such as /auth/token after updateAge has
    // elapsed. Under the 7-day default, a session left untouched for a week
    // fails the expiresAt check and is deleted (BS#966 pinned this window).
    // Pinning expiresIn here sets a rolling 1-year window that ordinary DJ usage
    // cadence keeps extending.
    session: {
      expiresIn: 60 * 60 * 24 * 365,
      additionalFields: {
        // input: false on both keeps POST /update-session from lifting a QR session's caps.
        // ADR 0008: undeclared, better-auth drops the hard cap from the insert.
        deviceFlowExpiresAt: { type: 'date', required: false, input: false, returned: false },
        // BS#3857.
        roleCeiling: { type: 'string', required: false, input: false },
      },
    },
    databaseHooks: {
      session: {
        create: {
          // ADR 0008, BS#3857, BS#3953: see stampDeviceSessionOnCreate.
          before: async (data, ctx) =>
            stampDeviceSessionOnCreate(data, ctx, readDeviceFlowCap, (error) => {
              onError('Refused a session that could not inherit the QR cap', error);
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
            if (!payload.expiresAt) {
              return;
            }
            const contextWithSession = (ctx ?? {}) as {
              context?: { session?: { session?: { token?: string | null } | null } | null };
            };
            const token = contextWithSession.context?.session?.session?.token;
            if (!token) {
              return;
            }
            try {
              return capSessionUpdateAgainstDeviceFlow(payload, await readDeviceFlowCap(token));
            } catch (error) {
              onError('Session-update cap lookup failed', error);
              return;
            }
          },
        },
      },
    },
  } satisfies BetterAuthOptions;

  // ADR 0008: the cookie and expires_in of a /device/token session. The row
  // already carries its 12h expiry (stampDeviceSessionOnCreate); both are
  // set to match it, so the browser and DB agree. A row without the stamp
  // is revoked first (BS#3945, applyDeviceSessionStampGate).
  // ctx.context.returned is the raw body object `ctx.json` produced when
  // the dispatcher is invoked with asResponse=false (see
  // node_modules/better-auth/dist/api/dispatch.mjs:225) — mutating
  // expires_in on it propagates to the HTTP response.
  const afterDeviceToken = async (ctx: AfterHookContext): Promise<void> => {
    if (ctx.path !== DEVICE_TOKEN_PATH) {
      return;
    }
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
  };

  return { ...options, afterDeviceToken };
}
