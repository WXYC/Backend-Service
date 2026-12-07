import { AsyncLocalStorage } from 'node:async_hooks';

/** The turns the current request holds: its per-subject turn and/or the one station-wide turn. */
export interface CapabilityTurnContext {
  /** The subject whose per-subject turn the request holds; absent for a request with no subject. */
  subjectId?: string;
  /** True when the request holds the station-wide turn (the `stationManagerTurn` flag in apps/auth/audit-coverage.ts). */
  stationWide?: true;
}

/**
 * Which turns the running request holds, if any. `holdTurnAcross` (apps/auth/account-audit-middleware.ts)
 * runs the better-auth handler inside `capabilityTurn.run({ subjectId, stationWide }, ...)` for a request that holds
 * a turn; the capability-assign guard reads the subject with `heldCapabilityTurnSubject()` and refuses a
 * capabilities write to a subject whose turn the request does not hold, and a plugin asks
 * `heldStationManagerTurn()` whether the request holds the station-wide turn. A reader only reads: it never takes
 * a turn.
 *
 * Kept on `globalThis` so that a second copy of this module (the app bundle and a workspace package's own build)
 * shares the one store.
 */
const KEY = Symbol.for('wxyc.capabilityTurn');
const holder = globalThis as unknown as Record<symbol, AsyncLocalStorage<CapabilityTurnContext> | undefined>;
export const capabilityTurn: AsyncLocalStorage<CapabilityTurnContext> = (holder[KEY] ??=
  new AsyncLocalStorage<CapabilityTurnContext>());

/** The subject id the current async context holds the turn for, or `undefined` outside a turn. */
export const heldCapabilityTurnSubject = (): string | undefined => capabilityTurn.getStore()?.subjectId;

/** Whether the current async context holds the station-wide turn, which is taken before any subject turn. */
export const heldStationManagerTurn = (): boolean => capabilityTurn.getStore()?.stationWide === true;
