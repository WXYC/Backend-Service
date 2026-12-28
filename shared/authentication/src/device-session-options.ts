/**
 * The better-auth wiring of a QR sign-in session, shared by auth.definition.ts and the real-router test fixture
 * (`tests/unit/authentication/fixtures/mint-qr-session-jwts.ts`), so the fixture runs what production runs (BS#3975).
 * It takes its database read and error sinks as arguments and must not import `@wxyc/database`.
 */
import type { BetterAuthOptions } from 'better-auth';
import { capSessionUpdateAgainstDeviceFlow, stampDeviceSessionOnCreate } from './device-authorization';

/**
 * `session`: the options to spread into betterAuth's `session` block. `databaseHooks.session`: the hooks that stamp and
 * hold a session's caps. `readDeviceFlowCap` reads a session row's hard cap; `onError` receives what a hook swallowed.
 */
export function deviceSessionAuthOptions({
  readDeviceFlowCap,
  onError,
}: {
  readDeviceFlowCap: (token: string) => Promise<Date | null | undefined>;
  onError: (message: string, error: unknown) => void;
}) {
  return {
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
}
