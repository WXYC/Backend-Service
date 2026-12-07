import { APIError } from 'better-auth/api';
import { grantsAdminFlag } from './admin-flag-sync';
import { isBanInForce } from './ban-in-force';

/** One default-organization membership with the account columns that decide whether it can act as station manager. */
export interface OrgMemberAccount {
  userId: string;
  memberId: string;
  organizationId: string;
  /** `/organization/remove-member` may name it instead of the member id. Never logged. */
  email: string;
  /** `auth_member.role` */
  memberRole: string;
  /** `auth_user.role`, the admin plugin's flag */
  userRole: string | null;
  banned: boolean | null;
  banExpires: Date | null;
}

/** The target account as the request would leave it; `null` means removed. */
type Change = (account: OrgMemberAccount) => OrgMemberAccount | null;
type Body = Partial<Record<'userId' | 'role' | 'data' | 'organizationId' | 'memberId' | 'memberIdOrEmail', unknown>>;
/** A permission statement, as the admin and organization plugins' permission checks take it. */
export type Permissions = Record<string, string[]>;
/** What the guard resolved about the caller; a field it could not resolve is absent. */
export type Caller = { userId?: string; activeOrganizationId?: string | null };

const dataOf = (body: Body): Record<string, unknown> => (body.data ?? {}) as Record<string, unknown>;

/** What the admin plugin persists for a `role` input: `parseRoles` joins an array with commas. */
const persistedRole = (role: unknown): string | null => {
  const joined = Array.isArray(role) ? role.join(',') : role;
  return typeof joined === 'string' ? joined : null;
};

/** One guarded route: what its own plugin checks, and whose account it changes. */
interface Write {
  /** The admin plugin permissions the route checks for this body (it answers 403 when the caller lacks any of them). */
  permissions?: (body: Body) => Permissions;
  orgPermissions?: Permissions;
  /** The route lets the creator role past a "no" from the organization plugin's check, so a "no" is not a refusal. */
  creatorMayPass?: true;
  /** The organization the route acts on; omitted for a route that is not scoped to one. */
  organization?: (body: Body, caller: Caller) => unknown;
  /** The affected account's user id, `undefined` when unresolvable; omitted on a route that is refused outright. */
  target?: (body: Body, accounts: readonly OrgMemberAccount[], caller: Caller) => string | undefined;
  /** The route's write, or `null` when this request writes nothing that decides usability. */
  change: (body: Body) => Change | null;
}

// `String()` is the admin plugin's own `z.coerce.string()`, which runs after the before-hook sees the raw body.
const bodyUserId = (body: Body) => String(body.userId);
const callerId = (_body: Body, _accounts: readonly OrgMemberAccount[], caller: Caller) => caller.userId;
const named = (body: Body) => body.organizationId;
const namedOrActive = (body: Body, caller: Caller) => body.organizationId || caller.activeOrganizationId;
const removed = (): Change => () => null;

const WRITES: Record<string, Write> = {
  '/admin/set-role': {
    permissions: () => ({ user: ['set-role'] }),
    target: bodyUserId,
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
    target: bodyUserId,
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
    target: bodyUserId,
    // Always a ban in force. better-auth can leave an already-lapsed expiry in place when no `banExpiresIn` is given, so
    // this over-refuses in that corner on purpose: it fails closed.
    change: () => (account) => ({ ...account, banned: true, banExpires: null }),
  },
  '/admin/remove-user': { permissions: () => ({ user: ['delete'] }), target: bodyUserId, change: removed },
  '/organization/update-member-role': {
    orgPermissions: { member: ['update'] },
    creatorMayPass: true,
    organization: namedOrActive,
    target: (body, accounts) => accounts.find((account) => account.memberId === body.memberId)?.userId,
    change: (body) => (account) => ({ ...account, memberRole: String(persistedRole(body.role)) }),
  },
  // As the plugin reads `memberIdOrEmail`: an email when it holds an "@", lowercased before the lookup.
  '/organization/remove-member': {
    orgPermissions: { member: ['delete'] },
    organization: namedOrActive,
    target: ({ memberIdOrEmail: key }, accounts) =>
      accounts.find((account) =>
        typeof key === 'string' && key.includes('@') ? account.email === key.toLowerCase() : account.memberId === key
      )?.userId,
    change: removed,
  },
  '/organization/leave': { organization: named, target: callerId, change: removed }, // both self-service: the caller's own
  '/delete-user': { target: callerId, change: removed },
  // Removes every membership of the organization, so it is refused outright for the default one.
  '/organization/delete': { orgPermissions: { organization: ['delete'] }, organization: named, change: removed },
  // A new slug orphans DEFAULT_ORG_SLUG, leaving no default organization: refused outright. Other fields pass.
  '/organization/update': {
    orgPermissions: { organization: ['update'] },
    organization: namedOrActive,
    change: (body) => {
      const { slug } = dataOf(body);
      return typeof slug === 'string' && slug !== process.env.DEFAULT_ORG_SLUG ? removed() : null;
    },
  },
};

/** The routes this rule covers (BS#3822, BS#3823). */
export const STATION_MANAGER_WRITE_PATHS: readonly string[] = Object.keys(WRITES);

/** The write a request would make, with the permissions it needs, or `null` when the rule does not apply to it. */
export function stationManagerWrite(path: string | undefined, body: unknown) {
  if (path === undefined || !Object.hasOwn(WRITES, path)) {
    return null;
  }
  const input = (body ?? {}) as Body;
  const { change, permissions, ...route } = WRITES[path];
  const write = change(input);
  return write && { ...route, input, change: write, permissions: permissions?.(input) };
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
 * nothing to lose, so nothing is refused, except on an outright-refused route or when the affected user is unknown.
 */
export function assertStationManagerRemains(
  path: string | undefined,
  body: unknown,
  accounts: readonly OrgMemberAccount[],
  now = Date.now(),
  caller: Caller = {}
): void {
  const write = stationManagerWrite(path, body);
  if (!write) {
    return;
  }

  if (write.organization) {
    // Only the default organization is covered (none can act on it with no memberships). Unknown means the default.
    const organizationId = write.organization(write.input, caller);
    const defaultOrganizationId = accounts[0]?.organizationId;
    if (!defaultOrganizationId || (typeof organizationId === 'string' && organizationId !== defaultOrganizationId)) {
      return;
    }
  }

  const userId = write.target?.(write.input, accounts, caller);
  const managers = accounts.filter((account) => isUsableStationManager(account, now));
  const survives = managers.some((account) => {
    if (account.userId !== userId) {
      return true;
    }
    const after = write.change(account);
    return after !== null && isUsableStationManager(after, now);
  });

  if (userId === undefined || (managers.length > 0 && !survives)) {
    throw new APIError('BAD_REQUEST', {
      code: 'LAST_STATION_MANAGER',
      // The web client's roster toast shows this message as it is.
      message: "This is the station's last station manager. Make someone else a station manager first.",
    });
  }
}
