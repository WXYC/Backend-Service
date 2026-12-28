/**
 * Role resolution for the two token-minting paths.
 *
 * Both answer the same question — "what is this user's WXYC station role?" —
 * and both must answer it from `auth_member.role`. `auth_user.role` is the
 * better-auth admin plugin's own system flag ('user' | 'admin' | NULL) and
 * carries no station role; reading a station role off it is the defect
 * tracked in BS#2171.
 *
 * Extracted from the `betterAuth({...})` literal so the policy is
 * unit-testable: the literal's properties are unreachable from a test, and
 * `jest.unit.config.ts` maps `@wxyc/authentication` to a mock. DB access
 * arrives as a callback for the same reason — a value import from
 * `@wxyc/database` would re-engage the DB mock and defeat the injection.
 * Same shape as `device-authorization.ts`.
 */

import { capAccountAtCeiling, isRoleCappedSession } from './auth.roles';
import { DEVICE_SESSION_ROLE_CEILING, parseSessionRoleCeiling, type SessionRoleCeiling } from './device-authorization';

/** A single `auth_member` row's role, or `undefined` when the user has no membership. */
export type MemberRoleRow = { role: string } | undefined;

export type FetchMemberRole = (userId: string) => Promise<MemberRoleRow>;

/**
 * Declared on the parameters rather than cast onto them: `capabilities` is a
 * WXYC column better-auth's own `User` type does not know about.
 */
type WithCapabilities = { capabilities?: string[] | null };

/**
 * Build the JWT payload for a user, resolving `role` from organization
 * membership.
 *
 * A membership row supplies `role`. Absent membership — or a failed lookup —
 * falls through to the caller's own fields.
 *
 * Under a session `roleCeiling` (BS#3858) none of that fallthrough applies:
 * `role` is the membership role clamped to the ceiling (`member` with no row),
 * capabilities are empty, and the payload says it was capped. `roleCeiling` is
 * the raw column: any value but `'dj'` is reported and mints `member`. The claim
 * is `'dj'` on every capped payload, so no reader takes it for uncapped.
 */
export async function buildJwtPayload<TUser extends { id?: string } & WithCapabilities>(
  user: TUser,
  fetchMemberRole: FetchMemberRole,
  onError: (error: unknown) => void,
  roleCeiling?: string | null
): Promise<TUser & { role?: string; capabilities: string[]; roleCeiling?: SessionRoleCeiling }> {
  let memberRow: MemberRoleRow;

  if (user?.id) {
    try {
      memberRow = await fetchMemberRole(user.id);
    } catch (error) {
      onError(error);
    }
  }

  const capabilities = user?.capabilities ?? [];

  if (isRoleCappedSession({ roleCeiling })) {
    const known = parseSessionRoleCeiling(roleCeiling) !== null;
    if (!known) {
      onError(new Error(`The session has a role ceiling other than ${DEVICE_SESSION_ROLE_CEILING}`));
    }
    // `user.role` is the admin flag, which the `admin` alias would clamp to 'dj', so only the membership row is read.
    // No role at all clamps to `member`.
    const role = known ? memberRow?.role : undefined;
    const account = capAccountAtCeiling({ role, capabilities }, DEVICE_SESSION_ROLE_CEILING);
    return { ...user, ...account, roleCeiling: DEVICE_SESSION_ROLE_CEILING };
  }

  // With no organization membership, or a failed query, the user's own fields stand.
  return memberRow ? { ...user, role: memberRow.role, capabilities } : { ...user, capabilities };
}

/**
 * The jwt plugin's `definePayload`. better-auth hands it `{ session, user }`, and the session row keeps its
 * additionalFields, `roleCeiling` among them.
 */
export const definePayloadFor =
  (fetchMemberRole: FetchMemberRole, onError: (error: unknown) => void) =>
  ({
    user,
    session,
  }: {
    user: { id: string } & Record<string, unknown>;
    session: { roleCeiling?: string | null } & Record<string, unknown>;
  }) =>
    buildJwtPayload(user, fetchMemberRole, onError, session.roleCeiling);

/**
 * Build the `id_token` additional-info claim for the OIDC provider.
 *
 * Degrades to `'member'` — the least-privileged station role — on both an
 * absent membership and a thrown lookup, so a transient DB failure cannot
 * mint a token claiming more authority than the user holds.
 *
 * The explicit `{ role, capabilities }` return is load-bearing: better-auth
 * passes the raw user row here, so `returned: false` on an additionalField
 * does not apply. Do not spread `userRecord` (unlike `buildJwtPayload`) or
 * every column reaches every relying party.
 */
export async function buildOidcUserInfoClaim(
  userRecord: { id: string } & WithCapabilities,
  fetchMemberRole: FetchMemberRole
): Promise<{ role: string; capabilities: string[] }> {
  try {
    const memberRow = await fetchMemberRole(userRecord.id);
    return {
      role: memberRow?.role ?? 'member',
      capabilities: userRecord.capabilities ?? [],
    };
  } catch {
    return { role: 'member', capabilities: [] };
  }
}
