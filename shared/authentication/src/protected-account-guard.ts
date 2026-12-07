import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { heldStationManagerTurn } from './capability-turn';
import {
  STATION_MANAGER_WRITE_PATHS,
  assertStationManagerRemains,
  stationManagerWrite,
  type OrgMemberAccount,
} from './last-station-manager';

export interface ProtectedAccountGuardDeps {
  /** Every membership of the organization with this slug, with its account's admin flag and ban. */
  selectOrgAccounts: (orgSlug: string) => Promise<OrgMemberAccount[]>;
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
 * The caller's session is not consulted: the rule is the same for every caller, and the admin plugin's own session and
 * permission checks still run after it.
 */
export function protectedAccountGuardPlugin(deps: ProtectedAccountGuardDeps): BetterAuthPlugin {
  return {
    id: 'protected-account-guard',
    hooks: {
      before: [
        {
          matcher: (ctx) => STATION_MANAGER_WRITE_PATHS.includes(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            if (!stationManagerWrite(ctx.path, ctx.body)) return;
            if (!heldStationManagerTurn()) {
              throw new APIError('BAD_REQUEST', {
                code: 'STATION_TURN_REQUIRED',
                message:
                  'A change that could affect the station managers must hold the station-wide turn, and this request does not.',
              });
            }
            const orgSlug = process.env.DEFAULT_ORG_SLUG;
            if (!orgSlug) {
              console.warn('DEFAULT_ORG_SLUG is not set, skipping the last-station-manager check');
              return;
            }
            assertStationManagerRemains(ctx.path, ctx.body, await withTimeout(deps.selectOrgAccounts(orgSlug)));
          }),
        },
      ],
    },
  };
}
