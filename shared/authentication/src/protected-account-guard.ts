import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { heldStationManagerTurn } from './capability-turn';
import {
  STATION_MANAGER_WRITE_PATHS,
  assertStationManagerRemains,
  stationManagerWrite,
  type OrgMemberAccount,
  type Permissions,
} from './last-station-manager';

export interface ProtectedAccountGuardDeps {
  /** Every membership of the organization with this slug, with its account's admin flag and ban. */
  selectOrgAccounts: (orgSlug: string) => Promise<OrgMemberAccount[]>;
}

/**
 * The slice of the `betterAuth()` instance the guard needs. `getSession` is the full session pipeline, so a bearer
 * caller resolves as it does for the admin plugin (see capability-assign-plugin.ts), and `userHasPermission` is the
 * admin plugin's own permission check, built from the same options as the plugin's routes.
 */
export interface GuardAuth {
  api: {
    getSession: (input: { headers: Headers }) => Promise<{ user?: { id: string; role?: string | null } | null } | null>;
    userHasPermission: (input: {
      body: { userId: string; role?: string; permissions: Permissions };
    }) => Promise<{ success: boolean }>;
  };
}

/**
 * The read runs while the request holds the station-wide turn, which is never released from a stuck holder, so it must
 * end. The 5s `statement_timeout` covers a slow query but not a wait for a pool connection or a dead socket.
 */
const READ_TIMEOUT_MS = 5_000;

const withTimeout = async <T>(read: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`station manager read gave no answer in ${READ_TIMEOUT_MS}ms`)),
      READ_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/** Whether the admin plugin will refuse this caller for the permissions the request needs; `false` when unknown. */
const callerIsRefused = async (auth: GuardAuth, headers: Headers, permissions: Permissions): Promise<boolean> => {
  try {
    return await withTimeout(
      (async () => {
        const caller = (await auth.api.getSession({ headers }))?.user;
        if (!caller) {
          return false;
        }
        const answer = await auth.api.userHasPermission({
          body: { userId: caller.id, ...(caller.role && { role: caller.role }), permissions },
        });
        return answer?.success === false;
      })()
    );
  } catch {
    return false;
  }
};

/**
 * The BS#3822 last-station-manager rule as an inline better-auth plugin, over the routes in
 * `STATION_MANAGER_WRITE_PATHS`.
 *
 * The check reads the organization and the admin plugin then writes, so two concurrent requests could each remove one of
 * the last two station managers. A guarded write is therefore refused (400 `STATION_TURN_REQUIRED`) unless the request
 * holds the station-wide turn, which `stationManagerTurn` in apps/auth/audit-coverage.ts asks for: a route added without
 * the flag, or a direct `auth.api` call, fails closed. The hook only reads the turn and never takes one (the queue is
 * not re-entrant).
 *
 * A caller the admin plugin will refuse for the route (no `user:ban`, say) gets no verdict: the guard returns, and the
 * plugin's own 403 reaches the caller, so a caller without the permission learns nothing about who is the last station
 * manager. The permission comes from the plugin's own `userHasPermission`, never a role list kept here. Anything that
 * leaves the caller or the answer unknown (no session, a failed or slow lookup) is not a refusal, so the guard asserts.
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
            if (await callerIsRefused(getAuth(), headers, write.permissions)) {
              return;
            }
            const orgSlug = process.env.DEFAULT_ORG_SLUG;
            if (!orgSlug) {
              // Nothing requires the slug at boot (other features skip when it is unset), so this can happen in
              // production: fail closed, as a failed read does, rather than let every roster write through.
              console.error(
                'DEFAULT_ORG_SLUG is not set, refusing the write the last-station-manager check cannot make'
              );
              throw new Error('DEFAULT_ORG_SLUG is not set, so the last-station-manager check cannot run');
            }
            assertStationManagerRemains(ctx.path, ctx.body, await withTimeout(deps.selectOrgAccounts(orgSlug)));
          }),
        },
      ],
    },
  };
}
