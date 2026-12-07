import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { heldStationManagerTurn } from './capability-turn';
import {
  STATION_MANAGER_WRITE_PATHS,
  assertStationManagerRemains,
  stationManagerWrite,
  type Caller,
  type OrgMemberAccount,
  type Permissions,
} from './last-station-manager';

export interface ProtectedAccountGuardDeps {
  /** Every membership of the organization with this slug, with its account's admin flag and ban. */
  selectOrgAccounts: (orgSlug: string) => Promise<OrgMemberAccount[]>;
}

/**
 * The slice of the `betterAuth()` instance the guard needs. `getSession` is the full session pipeline, so a bearer
 * caller resolves as it does for the routes (see capability-assign-plugin.ts). `userHasPermission` and `hasPermission`
 * are the admin and organization plugins' own permission checks.
 */
export interface GuardAuth {
  api: {
    getSession: (input: { headers: Headers }) => Promise<{
      user?: SessionUser | null;
      session?: { activeOrganizationId?: string | null } | null;
    } | null>;
    userHasPermission: (input: {
      body: { userId: string; role?: string; permissions: Permissions };
    }) => Promise<{ success: boolean }>;
    hasPermission: (input: {
      headers: Headers;
      body: { organizationId?: string; permissions: Permissions };
    }) => Promise<{ success: boolean }>;
  };
}

/**
 * The whole guard runs while the request holds the station-wide turn, which is never released from a stuck holder, so it
 * must end, and within what a waiter will itself put up with (5s). The 5s `statement_timeout` covers a slow query but
 * not a wait for a pool connection or a dead socket. One deadline covers the caller lookup, the permission questions and
 * the organization read together, so two slow steps cannot hold the turn for twice that.
 */
const GUARD_DEADLINE_MS = 5_000;
/** The caller lookup's own share of the deadline. A stall there is not a refusal, and the read still needs time. */
const CALLER_LOOKUP_MS = 2_000;

/** A deadline that rejects once, and a `within` that races any step against it. Call `clear` when the guard ends. */
const startDeadline = () => {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`station manager guard gave no answer in ${GUARD_DEADLINE_MS}ms`)),
      GUARD_DEADLINE_MS
    );
  });
  expired.catch(() => undefined);
  return {
    within: <T>(step: Promise<T>): Promise<T> => Promise.race([step, expired]),
    clear: () => clearTimeout(timer),
  };
};

type Write = NonNullable<ReturnType<typeof stationManagerWrite>>;
type SessionUser = { id: string; role?: string | null };

const adminPluginRefuses = (auth: GuardAuth, caller: SessionUser, permissions: Permissions): Promise<boolean> => {
  const questions = Object.entries(permissions).flatMap(([resource, actions]) =>
    actions.map((action) => ({ [resource]: [action] }))
  );
  return new Promise<boolean>((resolve) => {
    let pending = questions.length;
    const settle = (refused: boolean) => {
      if (refused) {
        resolve(true);
      } else if (--pending === 0) {
        resolve(false);
      }
    };
    for (const question of questions) {
      (async () =>
        auth.api.userHasPermission({
          body: { userId: caller.id, ...(caller.role && { role: caller.role }), permissions: question },
        }))().then(
        (answer) => settle(answer?.success === false),
        () => settle(false)
      );
    }
  });
};

/** The codes with which the organization plugin turns this caller away outright, as the guarded route itself would. */
const ORGANIZATION_REFUSALS = ['USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION', 'NO_ACTIVE_ORGANIZATION'];

const organizationPluginRefuses = async (auth: GuardAuth, headers: Headers, write: Write): Promise<boolean> => {
  const { organizationId } = write.input;
  const named = typeof organizationId === 'string' && organizationId ? { organizationId } : {};
  try {
    const answer = await auth.api.hasPermission({ headers, body: { ...named, permissions: write.orgPermissions! } });
    return !write.creatorMayPass && answer?.success === false;
  } catch (error) {
    return ORGANIZATION_REFUSALS.includes((error as { body?: { code?: string } } | undefined)?.body?.code ?? '');
  }
};

type CallerAnswer = Caller & { refused: boolean };

const lookUpCaller = async (auth: GuardAuth, headers: Headers, write: Write): Promise<CallerAnswer> => {
  const session = await auth.api.getSession({ headers });
  const user = session?.user;
  if (!user) {
    return { refused: false };
  }
  const refused = write.orgPermissions
    ? await organizationPluginRefuses(auth, headers, write)
    : !!write.permissions && (await adminPluginRefuses(auth, user, write.permissions));
  return { refused, userId: user.id, activeOrganizationId: session.session?.activeOrganizationId };
};

/**
 * Who is calling, and whether the route's own plugin will refuse them; `refused` is `false` when unknown. The admin
 * plugin refuses when any one permission fails, so each is asked separately. A question that throws or never answers is
 * not a refusal, and a lookup that outlives its share of the deadline is not one either, and resolves no caller.
 */
const identifyCaller = async (auth: GuardAuth, headers: Headers, write: Write): Promise<CallerAnswer> => {
  let timer: NodeJS.Timeout | undefined;
  const stalled = new Promise<CallerAnswer>((resolve) => {
    timer = setTimeout(() => resolve({ refused: false }), CALLER_LOOKUP_MS);
  });
  try {
    return await Promise.race([lookUpCaller(auth, headers, write), stalled]);
  } catch {
    return { refused: false };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The last-station-manager rule (BS#3822, BS#3823) as an inline better-auth plugin, over the routes in
 * `STATION_MANAGER_WRITE_PATHS`.
 *
 * The check reads the organization and the route then writes, so two concurrent requests could each remove one of
 * the last two station managers. A guarded write is therefore refused (400 `STATION_TURN_REQUIRED`) unless the request
 * holds the station-wide turn, which `stationManagerTurn` in apps/auth/audit-coverage.ts asks for: a route added without
 * the flag, or a direct `auth.api` call, fails closed. The hook only reads the turn and never takes one (the queue is
 * not re-entrant).
 *
 * A caller the route's own plugin will refuse gets no verdict: the guard returns and the plugin's refusal reaches them,
 * so they learn nothing about who is the last station manager. The answer comes from the plugins' own checks, never a
 * role list kept here. Anything that leaves the caller or the answer unknown is not a refusal, so the guard asserts.
 * `/organization/update-member-role` turns away only non-members: that route lets the creator role past a "no".
 */
export function protectedAccountGuardPlugin(
  getAuth: () => GuardAuth,
  deps: ProtectedAccountGuardDeps
): BetterAuthPlugin {
  return {
    id: 'protected-account-guard',
    hooks: {
      before: [
        {
          matcher: (ctx) => STATION_MANAGER_WRITE_PATHS.includes(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            const write = stationManagerWrite(ctx.path, ctx.body);
            if (!write) {
              return;
            }
            if (!heldStationManagerTurn()) {
              throw new APIError('BAD_REQUEST', {
                code: 'STATION_TURN_REQUIRED',
                message:
                  'A change that could affect the station managers must hold the station-wide turn, and this request does not.',
              });
            }
            const headers = ctx.request?.headers ?? ctx.headers ?? new Headers();
            const deadline = startDeadline();
            try {
              const caller = await identifyCaller(getAuth(), headers, write);
              if (caller.refused) {
                return;
              }
              const orgSlug = process.env.DEFAULT_ORG_SLUG;
              if (!orgSlug) {
                // Nothing requires the slug at boot (other features skip when it is unset), so this can happen in
                // production: fail closed, as a failed read does, rather than let every roster write through.
                console.error(
                  'DEFAULT_ORG_SLUG is not set on the auth service: refusing a role, ban, membership or removal write because the last-station-manager check cannot run without it'
                );
                throw new Error('DEFAULT_ORG_SLUG is not set, so the last-station-manager check cannot run');
              }
              const accounts = await deadline.within(deps.selectOrgAccounts(orgSlug));
              assertStationManagerRemains(ctx.path, ctx.body, accounts, undefined, caller);
            } finally {
              deadline.clear();
            }
          }),
        },
      ],
    },
  };
}
