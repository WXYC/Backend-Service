import { APIError } from 'better-auth/api';
import { grantsAdminFlag } from './admin-flag-sync';
import { isBanInForce } from './ban-in-force';

/** One default-organization membership with the account columns that decide whether it can act as station manager. */
export interface OrgMemberAccount {
  userId: string;
  /** `auth_member.role` */
  memberRole: string;
  /** `auth_user.role`, the admin plugin's flag */
  userRole: string | null;
  banned: boolean | null;
  banExpires: Date | null;
}

/** The target account as the request would leave it; `null` means removed. */
type Change = (account: OrgMemberAccount) => OrgMemberAccount | null;
type Body = { userId?: unknown; role?: unknown; data?: unknown };
/** An admin plugin permission statement, as `userHasPermission` takes it. */
export type Permissions = Record<string, string[]>;

const dataOf = (body: Body): Record<string, unknown> => (body.data ?? {}) as Record<string, unknown>;

/** What the admin plugin persists for a `role` input: `parseRoles` joins an array with commas. */
const persistedRole = (role: unknown): string | null => {
  const joined = Array.isArray(role) ? role.join(',') : role;
  return typeof joined === 'string' ? joined : null;
};

/**
 * Each guarded route: the admin plugin permissions it checks for this body (the plugin refuses with 403 when the caller
 * lacks any of them, see `callerIsRefused` in protected-account-guard.ts), and its own write, or `null` when this
 * request writes nothing that decides usability.
 */
const WRITES: Record<string, { permissions: (body: Body) => Permissions; change: (body: Body) => Change | null }> = {
  '/admin/set-role': {
    permissions: () => ({ user: ['set-role'] }),
    change: (body) => (account) => ({ ...account, userRole: persistedRole(body.role) }),
  },
  '/admin/update-user': {
    permissions: (body) => {
      const data = dataOf(body);
      return {
        user: [
          'update',
          ...(Object.hasOwn(data, 'role') ? ['set-role'] : []),
          ...(['banned', 'banReason', 'banExpires'].some((key) => Object.hasOwn(data, key)) ? ['ban'] : []),
        ],
      };
    },
    // `data` is written straight through, so each column that decides usability is read from it.
    change: (body) => {
      const data = dataOf(body);
      const writes = (key: string) => Object.hasOwn(data, key);
      if (!['role', 'banned', 'banExpires'].some(writes)) {
        return null;
      }
      return (account) => ({
        ...account,
        ...(writes('role') && { userRole: persistedRole(data.role) }),
        // Anything but false/null is taken as a ban: fail closed on a value the column might still read as true.
        ...(writes('banned') && { banned: data.banned !== false && data.banned !== null }),
        ...(writes('banExpires') && {
          banExpires: data.banExpires === null ? null : new Date(data.banExpires as string),
        }),
      });
    },
  },
  '/admin/ban-user': {
    permissions: () => ({ user: ['ban'] }),
    // Always a ban in force. better-auth can leave an already-lapsed expiry in place when no `banExpiresIn` is given, so
    // this over-refuses in that corner on purpose: it fails closed.
    change: () => (account) => ({ ...account, banned: true, banExpires: null }),
  },
  '/admin/remove-user': { permissions: () => ({ user: ['delete'] }), change: () => () => null },
};

/** The routes this rule covers (BS#3822). Membership and self-service routes are BS#3823. */
export const STATION_MANAGER_WRITE_PATHS: readonly string[] = Object.keys(WRITES);

/**
 * The write a request would make to an account's usability, and the admin plugin permissions the same request needs, or
 * `null` when the rule does not apply to it.
 */
export function stationManagerWrite(
  path: string | undefined,
  body: unknown
): { userId: string; change: Change; permissions: Permissions } | null {
  if (path === undefined || !Object.hasOwn(WRITES, path)) {
    return null;
  }
  const input = (body ?? {}) as Body;
  const change = WRITES[path].change(input);
  // `String()` is the plugin's own `z.coerce.string()`, which runs after the before-hook sees the raw body.
  return change && { userId: String(input.userId), change, permissions: WRITES[path].permissions(input) };
}

/**
 * A usable station manager: a default-organization membership that justifies the admin flag, the flag itself (which is
 * what the admin plugin checks), and no ban in force.
 */
const isUsableStationManager = (account: OrgMemberAccount, now: number): boolean =>
  grantsAdminFlag(account.memberRole) && account.userRole === 'admin' && !isBanInForce(account, now);

/**
 * Refuse a write that would take the default organization from having a usable station manager to having none.
 * `accounts` is the organization's memberships before the write. With no usable station manager to begin with there is
 * nothing to lose, so nothing is refused.
 */
export function assertStationManagerRemains(
  path: string | undefined,
  body: unknown,
  accounts: readonly OrgMemberAccount[],
  now = Date.now()
): void {
  const write = stationManagerWrite(path, body);
  if (!write) {
    return;
  }

  const managers = accounts.filter((account) => isUsableStationManager(account, now));
  const survives = managers.some((account) => {
    if (account.userId !== write.userId) {
      return true;
    }
    const after = write.change(account);
    return after !== null && isUsableStationManager(after, now);
  });

  if (managers.length > 0 && !survives) {
    throw new APIError('BAD_REQUEST', {
      code: 'LAST_STATION_MANAGER',
      // The web client's roster toast shows this message as it is.
      message: "This is the station's last station manager. Make someone else a station manager first.",
    });
  }
}
