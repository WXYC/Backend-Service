import type { ErrorReporter } from '@wxyc/observability';
import { APIError } from 'better-auth/api';
import { WXYCRoles, isRoleCappedSession, type WXYCRole } from './auth.roles';

// QR device-authorization session TTL (ADR 0008). Browser sessions created
// via /device/token live for 12h, long enough to cover a longest-possible
// double DJ shift but bounded so a forgotten control-room login doesn't
// linger indefinitely. The plugin's createSession call uses the global
// session.expiresIn default; stampDeviceSessionOnCreate replaces it on
// device-auth sessions without affecting password sign-in.
export const DEVICE_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** The better-auth route that mints a QR sign-in session. Both session hooks key on it. */
export const DEVICE_TOKEN_PATH = '/device/token';

/** The role a QR sign-in session is capped at (BS#3857). */
export const DEVICE_SESSION_ROLE_CEILING = 'dj' satisfies WXYCRole;

/** What a session's `role_ceiling` may hold. A session with no ceiling is `null` or has no value. */
export type SessionRoleCeiling = typeof DEVICE_SESSION_ROLE_CEILING;

/**
 * Narrow a stored `role_ceiling` to the type. `null` is anything else, no value included; the column is a varchar, so
 * ask `isRoleCappedSession` first: a capped session that parses to `null` holds a value nothing writes, and is refused.
 */
export function parseSessionRoleCeiling(stored: string | null | undefined): SessionRoleCeiling | null {
  return stored === DEVICE_SESSION_ROLE_CEILING ? stored : null;
}

/**
 * Reject non-DJ users at /device/approve. Exported so the unit test can
 * exercise the policy without standing up the better-auth middleware.
 *
 * The plugin's own /device/approve route requires a session and flips the
 * device-code row to `approved` on success. We run before that flip so a
 * `member` (or a user with no membership / a role outside WXYCRoles) never
 * lands an approved row in the DB. Throwing `access_denied` is fine: the
 * error code is already part of the plugin's /device/token enum, so the
 * polling browser sees a clean RFC 8628 `access_denied` response on its
 * next poll.
 */
export async function applyDeviceApproveRoleGate(
  userId: string,
  selectMemberRole: (userId: string) => Promise<{ role: string } | undefined>,
  clearClaimant: (userId: string) => Promise<void>
): Promise<void> {
  const row = await selectMemberRole(userId);
  if (!row || row.role === 'member' || !Object.hasOwn(WXYCRoles, row.role)) {
    // S1: reset the claim so a legitimate DJ can still approve the same
    // user_code before it TTLs — the plugin's /device/approve requires
    // `deviceCodeRecord.userId === session.user.id`, so leaving the
    // rejected user's id on the row would burn the code for its 5-min
    // window. clearClaimant is scoped by userId so we only touch the
    // caller's own claim, not somebody else's in-flight approve.
    await clearClaimant(userId);
    throw new APIError('FORBIDDEN', {
      error: 'access_denied',
      error_description: 'Sign-in requires the DJ role or above.',
    });
  }
}

/** The parts of the endpoint context `stampDeviceSessionOnCreate` reads. */
export type SessionCreateContext = {
  path?: string;
  context?: { session?: { session?: { token: string; roleCeiling?: SessionRoleCeiling | null } } | null };
};

/**
 * Cap a new session as it is created. Fed by `databaseHooks.session.create.before`, so the fields are part of the row's
 * insert. A new session field here must also be declared in `session.additionalFields` (device-session-options.ts), or
 * better-auth drops it.
 *
 * On /device/token it becomes a QR session: it expires in DEVICE_SESSION_TTL_MS (ADR 0008), that same instant is its
 * hard cap against rolling refresh, and it is capped at DJ whatever the approver's role (BS#3857).
 *
 * On any other route, a session created while the request's caller session is role-capped inherits that cap (BS#3953):
 * the ceiling, the hard cap, and an expiry no later than it. `ctx.context.session` is the filtered session,
 * without the hard cap, so `readDeviceFlowCap` reads it from the caller's row; if it cannot, or the caller's ceiling
 * is not DEVICE_SESSION_ROLE_CEILING, the create is refused (`false`). The step-up sign-in routes load no caller
 * session before creating one, so theirs stay uncapped.
 * `/email-otp/verify-email` creates its session without reading the caller's, so this backstop does not cover it.
 */
export async function stampDeviceSessionOnCreate(
  data: Record<string, unknown>,
  ctx: SessionCreateContext | null | undefined,
  readDeviceFlowCap: (token: string) => Promise<Date | null | undefined>,
  onError: (error: unknown) => void,
  now: Date = new Date()
): Promise<{ data: Record<string, unknown> } | false | undefined> {
  if (ctx?.path === DEVICE_TOKEN_PATH) {
    const expiresAt = new Date(now.getTime() + DEVICE_SESSION_TTL_MS);
    return { data: { ...data, expiresAt, deviceFlowExpiresAt: expiresAt, roleCeiling: DEVICE_SESSION_ROLE_CEILING } };
  }

  const caller = ctx?.context?.session?.session;
  if (!caller || !isRoleCappedSession(caller)) {
    return undefined;
  }
  try {
    // The type rules this out, but the column is a varchar.
    if (!parseSessionRoleCeiling(caller.roleCeiling)) {
      throw new Error(`The caller session has a role ceiling other than ${DEVICE_SESSION_ROLE_CEILING}`);
    }
    const cap = await readDeviceFlowCap(caller.token);
    if (!cap) {
      throw new Error('The role-capped caller session has no hard cap to pass on');
    }
    const expiresAt = new Date(Math.min((data.expiresAt as Date).getTime(), cap.getTime()));
    return { data: { ...data, expiresAt, deviceFlowExpiresAt: cap, roleCeiling: DEVICE_SESSION_ROLE_CEILING } };
  } catch (error) {
    onError(error);
    return false;
  }
}

/** The three fields `stampDeviceSessionOnCreate` writes, as a newly created session carries them. */
type DeviceStampFields = { roleCeiling?: string | null; expiresAt: Date; deviceFlowExpiresAt?: Date | null };

/** True when the session carries all three of `stampDeviceSessionOnCreate`'s writes (BS#3945). */
export function isStampedDeviceSession({ roleCeiling, expiresAt, deviceFlowExpiresAt }: DeviceStampFields): boolean {
  return roleCeiling === DEVICE_SESSION_ROLE_CEILING && !!deviceFlowExpiresAt && expiresAt <= deviceFlowExpiresAt;
}

/**
 * Fail a /device/token sign-in whose session the create hook did not stamp (BS#3945). The stamp depends on better-auth
 * passing the route to that hook; if an upgrade stops doing so, QR sessions would otherwise be minted uncapped and
 * long-lived with nothing logged. The session is revoked, not repaired, so the after-hook makes no second write of the
 * stamp. It is reported before the delete, so a failed delete is still reported, and that failure also fails the
 * sign-in.
 */
export async function applyDeviceSessionStampGate(
  session: DeviceStampFields & { token: string },
  deleteSession: (token: string) => Promise<void>,
  reporter: Pick<ErrorReporter, 'captureException'>
): Promise<void> {
  if (isStampedDeviceSession(session)) {
    return;
  }
  reporter.captureException(new Error(`${DEVICE_TOKEN_PATH} created a session without its device-flow stamp`), {
    tags: { subsystem: 'device-authorization' },
  });
  await deleteSession(session.token);
  throw new APIError('INTERNAL_SERVER_ERROR', {
    error: 'server_error',
    error_description: 'Sign-in could not be completed. Start again with a new code.',
  });
}

/**
 * Enforce the 12h ceiling against better-auth's rolling session refresh.
 *
 * Every `getSession` call whose row is past `updateAge` (default 1 day)
 * fires `internalAdapter.updateSession(token, { expiresAt: now + 7d, ...})`
 * — the default session `expiresIn` is 7 days and the refresh math at
 * `node_modules/better-auth/dist/api/routes/session.mjs:205` re-uses that
 * ceiling on every refresh. For a session we clamped to 12h at mint time,
 * `(mint + 12h) - 7d + 1d ≤ now` evaluates to true immediately, so the
 * very first call would walk `expires_at` back out to 7 days and the
 * "self-cleans before the next morning" property of ADR 0008 collapses.
 *
 * Exposed for the unit test. The `databaseHooks.session.update.before` hook in
 * device-session-options.ts feeds this the incoming
 * update payload and the row's current `device_flow_expires_at`; if the
 * row is device-flow-marked and the incoming payload wants to bump
 * `expiresAt` past that cap, we override the payload so the update writes
 * at most the cap. Non-device sessions (cap === null) are untouched.
 */
export function capSessionUpdateAgainstDeviceFlow(
  data: { expiresAt?: Date | string | null } & Record<string, unknown>,
  currentCap: Date | null | undefined
): { data: { expiresAt: Date } } | undefined {
  if (!currentCap || !data.expiresAt) return undefined;
  const incoming = data.expiresAt instanceof Date ? data.expiresAt : new Date(data.expiresAt);
  if (Number.isNaN(incoming.getTime())) return undefined;
  if (incoming.getTime() <= currentCap.getTime()) return undefined;
  return { data: { expiresAt: currentCap } };
}

/**
 * The password and emailed-code sign-in routes. Completing one while holding a
 * QR session is the step-up that lifts its cap (BS#3862).
 */
export const STEP_UP_SIGN_IN_PATHS: readonly string[] = ['/sign-in/username', '/sign-in/email', '/sign-in/email-otp'];

/** The parts of an `auth.api.getSession` result the step-up revocation reads. */
export type CarriedSession = {
  session: { token: string; roleCeiling?: SessionRoleCeiling | null };
  user: { id: string };
};

/**
 * Delete the capped session a step-up sign-in replaces, so a leaked QR token
 * stops working now and not at its 12h expiry (BS#3862). Only the signed-in
 * user's own session is deleted, and only if it is capped.
 *
 * `newSession` is absent when the sign-in failed, and then nothing is touched.
 * A failed read or delete goes to `onError` and is not thrown: the sign-in has
 * already succeeded, and the QR session still expires on its own.
 */
export async function revokeSteppedUpDeviceSession(
  newSession: { user: { id: string } } | null | undefined,
  readCarriedSession: () => Promise<CarriedSession | null>,
  deleteSession: (token: string) => Promise<void>,
  onError: (error: unknown) => void
): Promise<void> {
  if (!newSession) {
    return;
  }
  try {
    const carried = await readCarriedSession();
    if (!carried || !isRoleCappedSession(carried.session) || carried.user.id !== newSession.user.id) {
      return;
    }
    await deleteSession(carried.session.token);
  } catch (error) {
    onError(error);
  }
}
