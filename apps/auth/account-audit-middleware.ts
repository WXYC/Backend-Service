/**
 * The account-audit Express decorator (BS#2537, parent epic #2534).
 * `adminPrefixAuditMiddleware()` covers the `/auth/admin` prefix (action
 * classified per-request from the path); `mountPublicAccountAudit(app)` /
 * `mountAuthenticatedAccountAudit(app)` each register ONE `/auth` layer
 * dispatching through a prebuilt `Map<path, mount middleware>` covering the
 * public/authenticated halves of `FLAT_MOUNTS` respectively (simplify pass,
 * code review BS#2537 PR #2545 follow-up — collapses what used to be one
 * `app.use` per `FlatMount`, ~20 Express layers, into two). All three call
 * `recordAccountAuditEvent` fire-and-forget from `res.on('finish'|'close')`,
 * after the response is already sent — the write cannot be awaited by the
 * request path because there is nothing left to fail closed against
 * (parent epic decision 2/7).
 *
 * EMPIRICAL FINDING (BS#2553): the `res.locals` subject-hint pattern
 * `STATION_SIGNUP_ACTOR_LOCAL` uses (`apps/auth/app.ts`) does NOT reach a
 * better-auth plugin route (organization `remove-member`/`update-member-role`/
 * `invite-member`, admin `create-user`) — confirmed by reading the actual
 * request path, not assuming it. `toNodeHandler(auth)`
 * (`node_modules/better-call/dist/node.mjs`) is
 * `async (req, res) => setResponse(res, await handler(getRequest({ request: req })))`.
 * `getRequest` (`.../adapters/node/request.mjs`) builds a brand-new standard
 * `Request` from the raw Node `req` and returns it — no reference to `res`
 * is ever created. `handler(...)` — better-auth's whole plugin/route/hook
 * pipeline, including `hooks.before`/`hooks.after` — runs on that `Request`
 * alone and never receives `res`; `res` surfaces again only in
 * `setResponse`, called AFTER `handler` already returned, purely to stream
 * the finished response back. So there is no `res` for a plugin route or
 * its hooks to write `res.locals` onto. (`STATION_SIGNUP_ADMIN_PREFIX`'s
 * hand-written router in `app.ts` never goes through `toNodeHandler` and
 * keeps the real `res` throughout — why the gate pattern works there.)
 *
 * Fallback: a `'response-user-id'` subject strategy (see `SubjectStrategy`
 * in `audit-coverage.js`) reads the subject id out of the operation's own
 * JSON response body, which this middleware already captures (widened here
 * to also capture on 2xx, not just >=400 for `errorCode`) — no `res.locals`,
 * no extra DB read, and no race against `organization/remove-member`
 * deleting its own `auth_member` row before a post-finish lookup could run.
 */
import { eq } from 'drizzle-orm';
import type { Express, NextFunction, Request, Response } from 'express';
import { auth, capabilityTurn, deriveStationSignupIpHash, type CapabilityTurnContext } from '@wxyc/authentication';
import { db, recordAccountAuditEvent, user } from '@wxyc/database';
import { fromNodeHeaders } from 'better-auth/node';
import { onAccountAuditError } from './account-audit-error.js';
import {
  ADMIN_ACTIONS,
  ADMIN_PREFIX,
  FLAT_MOUNTS,
  classifyFlatMountAction,
  type FlatMount,
  type SubjectStrategy,
} from './audit-coverage.js';
import { realIpFromRequest } from './rate-limit-key.js';

/** Cap for an ERROR body (>=400), captured for `errorCode` extraction — sized for a tiny better-auth `{ message, code }` payload. */
const MAX_ERROR_BODY_CAPTURE_BYTES = 4096;
/**
 * L1 (code review PR #2596): separate, larger cap for a `captureBodyOn2xx`
 * mount's SUCCESS body — the whole created user row (`admin/create-user`,
 * `admin/provision-user`), incl. `image` (a URL, possibly a data URI). The
 * 4KB error cap doesn't transfer: a >4KB 2xx body used to truncate mid-JSON,
 * `JSON.parse` threw, and the subject came back NULL — reintroducing this
 * PR's own defect through the capture cap instead of the extraction logic.
 */
const MAX_2XX_BODY_CAPTURE_BYTES = 16384;

/** better-auth's own `generateId()` default (shared/authentication/src/auth.definition.ts's `generateId(32)` call) is a 32-char a-zA-Z0-9 string. */
const BETTER_AUTH_ID_LENGTH = 32;

/**
 * Coarse shape guard (L3, code review BS#2537 PR #2545), not a format
 * validator: a body-supplied `userId` is caller-controlled input, and
 * `subject_user_id` must never carry PII (the same constraint AC#3 enforces
 * for `forget-password`'s email lookup). Rejects anything containing '@'
 * (an email slipped into the wrong field) or implausibly long for a real
 * better-auth id, without trying to validate the id actually exists.
 */
const isPlausibleUserId = (value: string): boolean =>
  value.length > 0 && value.length <= BETTER_AUTH_ID_LENGTH && !value.includes('@');

/** Best-effort, per decision 12: a string `userId` field where the body has one, else NULL. */
const extractBodyUserId = (req: Request): string | null => {
  const value = (req.body as Record<string, unknown> | undefined)?.userId;
  return typeof value === 'string' && isPlausibleUserId(value) ? value : null;
};

/**
 * The one DB read this middleware performs directly: resolve a submitted
 * email to a user id for `forget-password`, so the email string itself never
 * lands in `account_audit_event` (AC#3). Errors are swallowed to NULL —
 * failing to resolve a subject must never affect the response or the write.
 *
 * M1 (code review BS#2547): lowercase + trim before the lookup, matching
 * better-auth's own normalization — every OTP/token handler does
 * `ctx.body.email.toLowerCase()` before calling `findUserByEmail`, and
 * `auth_user.email` is stored lowercase at create time, but the OTP arms'
 * request schemas are plain `z.string()` (not `z.email()`), so a mixed-case
 * submission (`DJ@wxyc.org`) reaches this handler unchanged. Without this,
 * `eq(user.email, email)` on the raw value misses the lowercase-stored row,
 * so a mixed-case OTP reset — which still succeeds, since better-auth
 * normalizes internally — writes an audit row with `subject_user_id` NULL.
 * Combined with the public-mount actor skip, that is a fully anonymous row
 * for a successful credential change: exactly what this trail exists to
 * prevent. Applies to every `email-lookup` mount, not just the OTP arms —
 * `forget-password` shares this helper and had the identical latent bug.
 *
 * Simplify-pass disposition (item 12, code review BS#2537 PR #2545 follow-up):
 * `lookup-email.ts`/`station-signup.ts` resolve a user by a non-email field
 * via `(await auth.$context).adapter.findOne({ model: 'user', where: [...] })`
 * rather than a raw drizzle select, and that pattern was considered here.
 * KEPT the raw select instead: the shared `tests/mocks/authentication.mock.ts`
 * `auth` double has no `$context`, only `api.getSession` — switching this one
 * call site to `$context.adapter.findOne` would mean either adding `$context`
 * support to the shared mock (every other consumer of that mock would need
 * auditing for fallout) or giving this middleware's own test file a fully
 * local `jest.mock('@wxyc/authentication', ...)` factory that re-derives the
 * real re-exports (`deriveStationSignupIpHash`, per BS#1107) the shared mock
 * already provides. Both are disproportionate scaffolding for swapping one
 * already-tested, already-correct DB-access primitive with no behavior gain.
 */
const resolveUserIdByEmail = async (email: unknown): Promise<string | null> => {
  if (typeof email !== 'string' || email.length === 0) return null;
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0) return null;
  try {
    const rows = await db.select({ id: user.id }).from(user).where(eq(user.email, normalized)).limit(1);
    return rows[0]?.id ?? null;
  } catch (error) {
    onAccountAuditError(error);
    return null;
  }
};

/**
 * Reads the subject id out of the response body the middleware already
 * captured for this request (only non-empty when `captureBodyOn2xx` was set
 * — see `ClassifiedRequest`). `path` walks the parsed JSON: `['user', 'id']`
 * for admin/create-user, `['userId']` for organization/update-member-role,
 * `['member', 'userId']` for organization/remove-member — see the
 * `FLAT_MOUNTS`/`ADMIN_ACTIONS` entries in `audit-coverage.ts` for exactly
 * which better-auth response shape each path matches. Reuses
 * `isPlausibleUserId` — a malformed or attacker-shaped response is not
 * assumed to be a valid id just because it parsed.
 */
const subjectFromResponseBody = (path: readonly string[], capturedBody: readonly Buffer[]): string | null => {
  if (capturedBody.length === 0) return null;
  try {
    let cur: unknown = JSON.parse(Buffer.concat(capturedBody as Buffer[]).toString('utf8'));
    for (const key of path) {
      if (typeof cur !== 'object' || cur === null) return null;
      cur = (cur as Record<string, unknown>)[key];
    }
    return typeof cur === 'string' && isPlausibleUserId(cur) ? cur : null;
  } catch {
    return null;
  }
};

/**
 * Which `subjectFrom` strategy a `FlatMount`/`AdminAction` uses (BS#2553:
 * unified across both — previously `FlatMount` alone had this dispatch and
 * `adminPrefixAuditMiddleware` hard-coded `extractBodyUserId`). Selected
 * once per classified request rather than re-branching on `mount.action`
 * per request — for a `FlatMount` that's once at
 * `flatMountAuditMiddleware(mount)` construction time (simplify pass, item
 * 5); for an admin action it's once per `classify()` call, since one
 * `adminPrefixAuditMiddleware()` instance dispatches every admin action and
 * most of them still use the `'body-user-id'` default.
 */
function subjectStrategyFor(
  subject: SubjectStrategy,
  responsePath: readonly string[] | undefined
): (req: Request, actorId: string | null, capturedBody: readonly Buffer[]) => Promise<string | null> {
  switch (subject) {
    case 'email-lookup':
      return (req) => resolveUserIdByEmail((req.body as Record<string, unknown> | undefined)?.email);
    case 'actor':
      return (_req, actorId) => Promise.resolve(actorId);
    case 'body-user-id':
      return (req) => Promise.resolve(extractBodyUserId(req));
    case 'response-user-id':
      return (_req, _actorId, capturedBody) =>
        Promise.resolve(subjectFromResponseBody(responsePath ?? [], capturedBody));
  }
}

/**
 * The subject's `capabilities` right now, or NULL when the id is unresolvable
 * or the read fails (BS#3473). Never rejects: a failed read must not hold up
 * the real handler or the audit row, so a NULL on either side skips the diff.
 */
const readCapabilities = async (userId: string | null): Promise<string[] | null> => {
  if (userId === null) {
    return null;
  }
  try {
    const rows = await db.select({ capabilities: user.capabilities }).from(user).where(eq(user.id, userId)).limit(1);
    return rows[0]?.capabilities ?? null;
  } catch (error) {
    onAccountAuditError(error);
    return null;
  }
};

/** One `capability.grant.<name>` / `capability.revoke.<name>` action per set difference; a reorder is no change. */
const capabilityChangeActions = (before: readonly string[], after: readonly string[]): string[] => [
  ...after.filter((name) => !before.includes(name)).map((name) => `capability.grant.${name}`),
  ...before.filter((name) => !after.includes(name)).map((name) => `capability.revoke.${name}`),
];

/**
 * BS#3717: the tail of each subject's queue of capability-writing requests. Two
 * requests that diff one subject's `capabilities` concurrently each read the
 * other's write in their after-state, so one would record a grant for a
 * capability the other assigned, under its own actor. The actor column itself
 * is per-request and cannot cross; the shared state is the subject's row. A
 * request that has an actor takes its turn before its before-read and holds it
 * across the awaited auth handler (`holdTurnAcross`, mounted where the handler
 * is), then writes its audit rows and gives the turn back, on every path. A
 * request that cannot get its turn within CAPABILITY_TURN_WAIT_MS is refused
 * with 409 and never writes. A holder that outlives CAPABILITY_TURN_HOLD_MAX_MS
 * is reported to error tracking and keeps the turn, so later requests on that
 * subject get 409 until it ends. Only `diffCapabilities: true` actions queue
 * per subject.
 * BS#3821: an action flagged `stationManagerTurn` also (or instead) holds one
 * fixed station-wide turn, `STATION_TURN_KEY`, taken after the actor resolves
 * and always BEFORE the subject turn, so two requests wanting both queue on the
 * fixed key first and cannot deadlock. A subject-wait timeout gives the fixed
 * key back. A station-wide wait past CAPABILITY_TURN_WAIT_MS is refused 409
 * `STATION_TURN_CONFLICT`; the worst case for a request wanting both is two
 * waits, about 10s. The queue is in-process and not re-entrant: production runs
 * one auth container (`node dist/app.js`, no clustering), and code that runs
 * inside the handler must not take either turn (it reads `heldStationManagerTurn`).
 * A holder of the fixed key that never finishes is reported once at the hold limit (with its own
 * "station-wide" text) and never released, so every flagged request is refused 409 until the
 * process restarts: the blast radius is the whole station, not one subject.
 */
const CAPABILITY_TURN_WAIT_MS = 5_000; // the 5s statement_timeout: a healthy holder is done well inside it
const CAPABILITY_TURN_HOLD_MAX_MS = 15_000; // report-only: a turn held this long is stuck, but it is not released
/** '@' is rejected by `isPlausibleUserId`, so no subject id can collide with this key. */
const STATION_TURN_KEY = '@station-managers';
const capabilityTurns = new Map<string, Promise<void>>();

const takeCapabilityTurn = (subjectId: string): { granted: Promise<boolean>; giveBack: () => void } => {
  const previous = capabilityTurns.get(subjectId) ?? Promise.resolve();
  let pass!: () => void;
  const mine = new Promise<void>((resolve) => (pass = resolve));
  const tail = previous.then(() => mine);
  capabilityTurns.set(subjectId, tail);
  void tail.then(() => capabilityTurns.get(subjectId) === tail && capabilityTurns.delete(subjectId));
  let holdTimer: NodeJS.Timeout | undefined;
  const giveBack = (): void => {
    clearTimeout(holdTimer);
    pass();
  };
  const granted = new Promise<boolean>((resolve) => {
    let timedOut = false;
    const waitTimer = setTimeout(() => {
      timedOut = true;
      void previous.then(giveBack); // keep the chain intact: pass our slot on once the predecessor is done
      resolve(false);
    }, CAPABILITY_TURN_WAIT_MS);
    void previous.then(() => {
      if (timedOut) {
        return;
      }
      clearTimeout(waitTimer);
      holdTimer = setTimeout(
        () =>
          onAccountAuditError(
            new Error(
              `${subjectId === STATION_TURN_KEY ? 'station-wide capability turn' : 'capability turn for a subject'} held over ${CAPABILITY_TURN_HOLD_MAX_MS}ms`
            )
          ),
        CAPABILITY_TURN_HOLD_MAX_MS
      );
      holdTimer.unref();
      resolve(true);
    });
  });
  return { granted, giveBack };
};

/** What the audit middleware keeps for a request that holds a turn, for `holdTurnAcross` to call. */
interface TurnHolder {
  /** The turns this request holds: the handler runs inside `capabilityTurn` naming them. */
  context: CapabilityTurnContext;
  /** False when the turn was already given back (the socket closed first): the handler must not run. */
  enter: () => boolean;
  /** The handler returned or threw: write the audit rows, then give the turn back. Never rejects. */
  ended: (failed: boolean) => Promise<void>;
}
const turnHolders = new WeakMap<Response, TurnHolder>();

/**
 * BS#3717: wraps the better-auth node handler at its mount. For a request that holds a
 * capability turn (BS#3821: a subject's, the station-wide one, or both), the turns span exactly
 * this awaited call: the handler's promise settles when better-call has finished with the request, whether or not the
 * socket is still open. Then the audit rows are written with the final status and the
 * turns are given back, on every path (resolve, reject, throw). A request whose turn was
 * already given back (its socket closed before the handler was reached) is not run.
 * The handler runs inside `capabilityTurn` naming the held turns, which the capability-assign guard
 * reads to refuse a capabilities write that does not hold its subject's turn. Any other request goes
 * straight to the handler, outside any turn context.
 */
export function holdTurnAcross<Args extends unknown[]>(
  handler: (req: Request, res: Response, ...rest: Args) => Promise<unknown>
) {
  return async (req: Request, res: Response, ...rest: Args): Promise<void> => {
    const holder = turnHolders.get(res);
    if (!holder) {
      await handler(req, res, ...rest);
      return;
    }
    turnHolders.delete(res);
    if (!holder.enter()) {
      return;
    }
    // better-call's node adapter, from 1.4.7 on, hands a thrown error to the `next` it is given and resolves
    // instead of rejecting; Express writes the 500 only after this call settles. An error handed on counts as a failure.
    let handedOnError = false;
    const args = rest.map((arg) =>
      typeof arg === 'function'
        ? (error?: unknown, ...more: unknown[]) => {
            if (error !== undefined && error !== 'route' && error !== 'router') {
              handedOnError = true;
            }
            return (arg as (...params: unknown[]) => unknown)(error, ...more);
          }
        : arg
    ) as Args;
    let failed = true;
    try {
      await capabilityTurn.run(holder.context, () => handler(req, res, ...args));
      failed = handedOnError;
    } finally {
      await holder.ended(failed);
    }
  };
}

const ipHashOf = (req: Request): string | null => deriveStationSignupIpHash(realIpFromRequest(req));

/**
 * M4 (code review PR #2596): derives BOTH per-mount capture/gate flags from
 * `subject` in ONE place, reused by `adminPrefixAuditMiddleware` and
 * `flatMountAuditMiddleware` — previously each independently computed
 * `subject === 'response-user-id'` for `captureBodyOn2xx`, a duplication a
 * future strategy could update at one call site and silently miss the
 * other. Single-derivation is the substantive hardening here, not a new
 * assertion — the scoping itself (e.g. `/admin/list-users`' full-user-list
 * 2xx body never buffered) isn't observable through the public surface.
 */
function subjectPolicyFor(subject: SubjectStrategy): { captureBodyOn2xx: boolean; gateSubjectTo2xx: boolean } {
  return {
    captureBodyOn2xx: subject === 'response-user-id',
    gateSubjectTo2xx: subject === 'email-lookup',
  };
}

interface ClassifiedRequest {
  action: string;
  includeGet: boolean;
  serializeSessionRead: boolean;
  /** Gated per `gateSubjectTo2xx` below (plus decision 12's public-mount DoS-amplifier guard) — see `finishOnce`. Receives the response body `capture()` already recorded (empty unless `captureBodyOn2xx` is set). */
  subjectFrom: (req: Request, actorId: string | null, capturedBody: readonly Buffer[]) => Promise<string | null>;
  /** True only for a `'response-user-id'` mount/action — widens `capture()` to also record 2xx bytes (every other mount/action only ever captures >=400 bodies, for `errorCode`). */
  captureBodyOn2xx: boolean;
  /**
   * M2 (code review PR #2596): true only for `'email-lookup'` — forces the
   * 2xx-only subject gate even when `resolveActor: true`, which the pre-fix
   * gate exempted unconditionally. `resolveActor: true` only means this
   * middleware calls `getSession` on every request through the mount's
   * path — there is no auth check ahead of this dispatcher, so it says
   * nothing about whether the caller is actually authenticated.
   * `organization/invite-member` is the first `email-lookup` mount with
   * `resolveActor: true`: without this flag, an unauthenticated caller
   * looping a guessed email costs one extra `auth_user` SELECT per request
   * on every outcome including the 401 — a path absent from `app.ts`'s
   * `rateLimitedPaths` too. Every other strategy keeps the pre-fix
   * behavior, where an already-paid `getSession` read makes one more
   * lookup unremarkable.
   */
  gateSubjectTo2xx: boolean;
  /** BS#3473: read the body-supplied subject's `capabilities` before the handler runs and diff after a 2xx. */
  diffCapabilities?: true | 'created';
  /** BS#3821: hold the station-wide turn, taken after the actor resolves and before any subject turn. */
  stationManagerTurn?: true;
}

interface ResolvedMount {
  /**
   * Called once per request (item 6, code review BS#2537 PR #2545
   * follow-up — replaces three independent `action`/`includeGet`/`isKnown`
   * callbacks that each recomputed the canonical path). Returns `null` when
   * this request isn't a known/audited action at all — the M2 skip-before-
   * any-work gate for `adminPrefixAuditMiddleware`; every `FlatMount`
   * request is trivially known, since it's mounted at its own literal path.
   */
  classify: (req: Request) => ClassifiedRequest | null;
  resolveActor: boolean;
}

function auditMiddleware(resolve: ResolvedMount) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'OPTIONS' || req.method === 'HEAD') return next();
    const classified = resolve.classify(req);
    if (!classified) return next();
    if (req.method === 'GET' && !classified.includeGet) return next();

    const { action, captureBodyOn2xx } = classified;

    const capturedBody: Buffer[] = [];
    let capturedBytes = 0;
    const capture = (chunk: unknown): void => {
      // Normally only an error body is captured (for `errorCode`
      // extraction below). `captureBodyOn2xx` widens this to a 2xx body
      // too, for the one class of mount whose `subjectFrom` strategy is
      // `'response-user-id'` — see this file's header comment. L1: the two
      // branches get DIFFERENT caps (see MAX_2XX_BODY_CAPTURE_BYTES's doc
      // comment) — an error body and a 2xx success body are different
      // shapes with different realistic sizes.
      const is2xxCapture = captureBodyOn2xx && res.statusCode < 300;
      const shouldCapture = res.statusCode >= 400 || is2xxCapture;
      if (!shouldCapture) return;
      const cap = is2xxCapture ? MAX_2XX_BODY_CAPTURE_BYTES : MAX_ERROR_BODY_CAPTURE_BYTES;
      if (capturedBytes >= cap) return;
      // HIGH 2 (code review BS#2537 PR #2545): better-call's setResponse
      // pumps `response.body.getReader()` values into res.write(value) as
      // plain Uint8Array chunks — Buffer.isBuffer is false for those.
      // Buffer IS a Uint8Array subclass, so this two-arm ternary already
      // produces identical bytes for a real Buffer as the generic view
      // branch would (item 10 simplify pass) — string is the only shape
      // that needs its own conversion. A non-Buffer view can be a slice of
      // a larger shared ArrayBuffer, so Buffer.from respects its own
      // byteOffset/byteLength rather than assuming it owns the whole
      // underlying buffer.
      if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) return;
      let buf: Buffer =
        typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      // L2: truncate the chunk that crosses the cap rather than only
      // checking it beforehand — without this, a single chunk arriving
      // near the boundary could push capturedBytes past the cap.
      const remaining = cap - capturedBytes;
      if (buf.length > remaining) buf = buf.subarray(0, remaining);
      capturedBody.push(buf);
      capturedBytes += buf.length;
    };
    // better-call's node adapter (the layer toNodeHandler(auth) delegates
    // to) writes response bodies via raw res.write/res.end — never
    // res.json, which funnels into res.end anyway and needs no separate
    // wrap. Typed via Parameters<> rather than `any` so the wrap stays
    // type-checked against Express's own overloads. capture() already
    // no-ops on anything that isn't a string or Uint8Array, so res.end's
    // wrapper needs no separate `args[0] !== undefined` guard (item 10) —
    // that covers both the no-body `res.end()` form and the callback-only
    // `res.end(callback)` form, where args[0] is a function.
    // BS#3717: a diffing action holds its turn across the awaited handler (see holdTurnAcross).
    let handlerEntered = false;
    let handlerEnded = false;
    let giveBackTurn = (): void => undefined;
    const origWrite = res.write.bind(res);
    res.write = ((...args: Parameters<Response['write']>) => {
      capture(args[0]);
      return origWrite(...args);
    }) as Response['write'];
    const origEnd = res.end.bind(res);
    res.end = ((...args: Parameters<Response['end']>) => {
      capture(args[0]);
      return origEnd(...args);
    }) as Response['end'];

    // Item 11 (simplify pass): a plain hoisted flag next to actorId/
    // impersonatorId rather than an IIFE-scoped closure — finishOnce is a
    // simple closure over this function's own locals.
    let logged = false;
    let actorId: string | null = null;
    let impersonatorId: string | null = null;

    // Item 8 (simplify pass): the session lookup starts here, BEFORE
    // next() — not awaited here, so the real handler is never serialized
    // behind it — and is awaited inside finishOnce, right before subject
    // resolution. `.catch` is attached immediately so a rejection can never
    // produce an unhandled rejection regardless of whether finishOnce ever
    // runs (an aborted request that never fires 'finish' still lets this
    // promise settle quietly). Do NOT assign actorId/impersonatorId on
    // resolve without awaiting in finishOnce — that would race the finish
    // event on whichever of getSession vs the real handler finishes first.
    //
    // AVAILABILITY TRADE vs CORRECTNESS CARVE-OUT (MEDIUM 1, code review
    // BS#2537 PR #2545, second round). The concurrent shape above trades a
    // small correctness risk for latency: on MOST actions, running
    // getSession and the real handler in parallel is safe because nothing
    // the handler does can invalidate what getSession is reading. But a
    // HANDFUL of actions can destroy the very session row this read is
    // resolving — `delete-user`, `admin/stop-impersonating`,
    // `admin/remove-user`, `admin/revoke-user-session(s)` — and for those,
    // running concurrently risks the handler deleting the session between
    // getSession's read and its response, recording `actor_user_id=NULL`
    // (and, for `delete-user`, whose subject strategy is `'actor'`, ALSO
    // `subject_user_id=NULL`) on exactly the rows that matter forensically
    // most: a fully anonymous audit row for a session-destroying action.
    // `classified.serializeSessionRead` (set via `AdminAction`/`FlatMount`
    // in audit-coverage.ts) restores the PRE-REFACTOR shape — next() gated
    // on the session read — for exactly those actions, and only those;
    // every other action keeps the concurrent, lower-latency path.
    // BS#3473: the before-read must land before the handler can change the row,
    // so for a diffing action it (not the session read) gates next().
    // A created user has no row yet (BS#3570), so its before-state is empty.
    let sessionReadFailed = false;
    const sessionPromise: Promise<void> | null = resolve.resolveActor
      ? auth.api
          // BS#3859: the request may be refused below this mount, so the audit read writes no session refresh.
          .getSession({ headers: fromNodeHeaders(req.headers), query: { disableRefresh: true } })
          .then((session) => {
            actorId = session?.user?.id ?? null;
            impersonatorId =
              (session?.session as { impersonatedBy?: string | null } | undefined)?.impersonatedBy ?? null;
          })
          .catch((error: unknown) => {
            sessionReadFailed = true;
            onAccountAuditError(error);
          })
      : null;

    // BS#3717: an update of an existing subject waits for its turn, but only once the
    // session names an actor (an unauthenticated caller never enqueues and is refused
    // 401), and only for a bounded time (else 409). Neither refusal runs the handler.
    let admitted = true;
    let closed = false;
    let turnReleased = false;
    const refusalMessages: Record<string, string> = {
      CONFLICT: 'Another update for this user is in progress',
      STATION_TURN_CONFLICT: 'Another change to the station managers is in progress',
      UNAUTHORIZED: 'Unauthorized',
      INTERNAL_SERVER_ERROR: 'Internal server error',
    };
    const refuse = (status: number, code: string): void => {
      admitted = false;
      res.status(status).json({ code, message: refusalMessages[code] });
    };
    const subjectId = classified.diffCapabilities === true ? extractBodyUserId(req) : null;
    // One wait on one key; the give-back accumulates so a later refusal returns every turn already held.
    const takeTurn = async (key: string, conflictCode: string): Promise<boolean> => {
      const turn = takeCapabilityTurn(key);
      const previousGiveBack = giveBackTurn;
      giveBackTurn = () => {
        turnReleased = true;
        turn.giveBack();
        previousGiveBack();
      };
      if (await turn.granted) {
        return true;
      }
      giveBackTurn = previousGiveBack; // the timed-out turn passes itself on
      refuse(409, conflictCode);
      return false;
    };
    // Resolves true when the request may go on holding whatever turns it needs (maybe none); false when refused or aborted.
    // The station-wide turn is taken first, then the subject's: every request orders the pair the same way.
    const takeTurns = async (): Promise<boolean> => {
      await sessionPromise;
      if (sessionReadFailed) {
        refuse(500, 'INTERNAL_SERVER_ERROR');
        return false;
      }
      if (actorId === null) {
        refuse(401, 'UNAUTHORIZED');
        return false;
      }
      const stationWide = classified.stationManagerTurn === true;
      if (!stationWide && subjectId === null) {
        return true;
      }
      // Aborted while queued: give the turns back without running the handler (and without queueing for more).
      const abortedWhileQueued = (): boolean => {
        if (closed) {
          admitted = false;
          giveBackTurn();
        }
        return closed;
      };
      if (stationWide && !(await takeTurn(STATION_TURN_KEY, 'STATION_TURN_CONFLICT'))) {
        return false;
      }
      if (stationWide && abortedWhileQueued()) {
        return false;
      }
      if (subjectId !== null && !(await takeTurn(subjectId, 'CONFLICT'))) {
        return false;
      }
      if (abortedWhileQueued()) {
        return false;
      }
      turnHolders.set(res, {
        context: { ...(subjectId !== null && { subjectId }), ...(stationWide && { stationWide }) },
        enter: () => {
          if (turnReleased) {
            return false;
          }
          handlerEntered = true;
          return true;
        },
        ended: async (failed) => {
          if (failed && !res.headersSent) {
            res.statusCode = 500;
          }
          handlerEnded = true;
          await finishOnce();
        },
      });
      return true;
    };
    // 'created' never queued before and still does not: only `true` or the station-wide flag takes turns.
    const turnsTaken = classified.diffCapabilities === true || classified.stationManagerTurn ? takeTurns() : null;
    const capabilitiesBefore = !classified.diffCapabilities
      ? null
      : classified.diffCapabilities === 'created'
        ? Promise.resolve<string[] | null>([])
        : // A station-wide request whose body names no subject has no row to read: readCapabilities(null) is null.
          (turnsTaken as Promise<boolean>).then((taken) => (taken ? readCapabilities(subjectId) : null));

    const finishOnce = async (): Promise<void> => {
      if (logged) return;
      logged = true;
      try {
        await writeAuditRows();
      } finally {
        giveBackTurn();
      }
    };

    const writeAuditRows = async (): Promise<void> => {
      // M1 (code review BS#2537 PR #2545): Node's default res.statusCode
      // is 200 before any status is ever set, so a 'close' that fires
      // WITHOUT a prior 'finish' (the request aborted mid-flight — client
      // disconnect, etc.) would otherwise fabricate an outcome=200 row
      // and wrongly satisfy the public-mount 2xx subject-resolution gate
      // below for a request that never actually completed.
      // res.writableFinished is Node's own signal that 'finish' genuinely
      // fired (true immediately before 'finish' is emitted) — skip the
      // row entirely when it's false rather than guess at, or invent a
      // sentinel for, an outcome the request never reached. `outcome` is
      // documented as "raw HTTP status", so a synthetic value (e.g. a
      // 499-style convention) would misrepresent what the column means.
      // BS#3717: a handler that has ended counts too: its response is complete
      // even if the socket closed before 'finish'.
      if (!res.writableFinished && !handlerEnded) return;

      // Item 9 (simplify pass): computed here, after the writableFinished
      // guard above, so an aborted request never pays for it.
      const ipHash = ipHashOf(req);

      let errorCode: string | null = null;
      if (res.statusCode >= 400 && capturedBody.length > 0) {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(capturedBody).toString('utf8'));
          const code = (parsed as { code?: unknown } | null)?.code;
          if (typeof code === 'string') errorCode = code;
        } catch {
          /* not JSON, or truncated at the 4KB cap — no code, not an error */
        }
      }

      try {
        if (sessionPromise) await sessionPromise;

        // Public mounts (resolveActor:false) gate subject resolution to
        // 2xx — the finish handler fires on 429s too, and an ungated
        // lookup would hand a distributed brute force one DB read per
        // throttled attempt. M2: `classified.gateSubjectTo2xx` (set only for
        // `'email-lookup'`) forces that same 2xx-only gate even when
        // `resolveActor` is true — see `ClassifiedRequest.gateSubjectTo2xx`'s
        // doc comment for why `resolveActor: true` doesn't mean "reached by
        // an authenticated caller" here.
        const subjectGateOpen = res.statusCode < 300 || (resolve.resolveActor && !classified.gateSubjectTo2xx);
        const subjectUserId = subjectGateOpen ? await classified.subjectFrom(req, actorId, capturedBody) : null;

        const event = {
          action,
          actorUserId: actorId,
          impersonatorUserId: impersonatorId,
          subjectUserId,
          outcome: res.statusCode,
          errorCode,
          ipHash,
          source: 'http',
        } as const;
        await recordAccountAuditEvent(event, { onError: onAccountAuditError });

        if (capabilitiesBefore && res.statusCode < 300) {
          const [before, after] = [await capabilitiesBefore, await readCapabilities(subjectUserId)];
          for (const changeAction of before && after ? capabilityChangeActions(before, after) : []) {
            await recordAccountAuditEvent({ ...event, action: changeAction }, { onError: onAccountAuditError });
          }
        }
      } catch (error) {
        onAccountAuditError(error);
      }
    };
    // finishOnce is async (item 8: it awaits sessionPromise/subjectFrom); .on()
    // types its listener as returning void, so wrap with `void` at the call
    // site rather than typing finishOnce itself as non-async.
    // Once the awaited handler is running, only its completion writes the rows and gives the turn back.
    res.on('finish', () => {
      if (!handlerEntered) {
        void finishOnce();
      }
    });
    res.on('close', () => {
      closed = true;
      if (!handlerEntered) {
        void finishOnce();
      }
    });

    // Both gates apply when an action sets both flags (BS#3570); neither rejects.
    const gates = [capabilitiesBefore, turnsTaken, classified.serializeSessionRead ? sessionPromise : null].filter(
      (gate) => gate !== null
    );
    if (gates.length > 0) {
      void Promise.all(gates).finally(() => {
        if (admitted && !(closed && turnHolders.has(res))) {
          next();
        } else {
          // Refused, or the socket closed during the before-read: the handler never runs.
          giveBackTurn();
        }
      });
    } else {
      next();
    }
  };
}

/** `/auth/admin/*` — every non-GET request, plus the named PII-bulk-read GETs. Action is path-derived. */
export function adminPrefixAuditMiddleware() {
  // HIGH 1 (code review BS#2537 PR #2545): Express 5 strips the mount path
  // under `app.use('/auth/admin', middleware)` — a request to
  // /auth/admin/set-role arrives here with req.path === '/set-role' (and
  // req.baseUrl === '/auth/admin'), never '/admin/set-role'. This mount is
  // registered exactly once (app.ts), so ADMIN_PREFIX + req.path
  // reconstructs the bare canonical path audit-coverage.ts's tables key on.
  const canonicalPath = (req: Request): string => ADMIN_PREFIX + req.path;
  return auditMiddleware({
    // Item 6 (simplify pass): ONE ADMIN_ACTIONS.get per request, not three
    // independent lookups. A miss returns null — M2's skip-before-any-work
    // gate — so an unknown path can never mint an action string from
    // attacker-controlled path text (HIGH 1's other half of the fix).
    classify: (req) => {
      const known = ADMIN_ACTIONS.get(canonicalPath(req));
      if (!known) return null;
      // BS#2553: subject strategy resolved per matched action, not
      // hard-coded — most admin actions still default to 'body-user-id'
      // (`known.subject` omitted), only admin/create-user sets
      // 'response-user-id'. Recomputed per request rather than cached
      // per-path: this ONE middleware instance dispatches every admin
      // action, so there's no single per-mount closure to cache it on the
      // way `flatMountAuditMiddleware` does below.
      const subject = known.subject ?? 'body-user-id';
      return {
        action: known.action,
        includeGet: known.includeGet === true,
        serializeSessionRead: known.serializeSessionRead === true,
        diffCapabilities: known.diffCapabilities,
        stationManagerTurn: known.stationManagerTurn,
        subjectFrom: subjectStrategyFor(subject, known.responsePath),
        ...subjectPolicyFor(subject),
      };
    },
    resolveActor: true,
  });
}

/**
 * One exact `FlatMount` — the mount and its subject-resolution strategy.
 * BS#2551 (Option A): `classify` now goes through `classifyFlatMountAction`
 * instead of returning `mount.action` unconditionally, so a discriminated
 * mount (one path, several body-selected operations) can classify to null
 * for a value outside its audited set — the same "unknown → skip" shape M2's
 * admin-prefix gate already uses, applied here to a body field instead of a
 * path. A static mount (the overwhelming majority) is unaffected:
 * `classifyFlatMountAction` returns its constant `action` regardless of
 * `req.body`.
 */
function flatMountAuditMiddleware(mount: FlatMount) {
  // Resolved once per mount, not per request — every FlatMount's subject
  // strategy is static (unlike ADMIN_ACTIONS, where one middleware instance
  // dispatches many actions).
  const subjectFrom = subjectStrategyFor(mount.subject, mount.responsePath);
  const subjectPolicy = subjectPolicyFor(mount.subject);
  return auditMiddleware({
    classify: (req) => {
      const action = classifyFlatMountAction(mount, req.body);
      if (action === null) return null;
      return {
        action,
        includeGet: false, // every FlatMount is a POST-only mutation; a stray GET 404s unlogged.
        serializeSessionRead: mount.serializeSessionRead === true,
        stationManagerTurn: mount.stationManagerTurn,
        subjectFrom,
        ...subjectPolicy,
      };
    },
    resolveActor: mount.resolveActor,
  });
}

/**
 * Item 7 (simplify pass, code review BS#2537 PR #2545 follow-up): collapses
 * what used to be one `app.use('/auth${mount.path}', ...)` layer per
 * `FlatMount` (~20 Express layers total) into ONE layer per partition,
 * dispatching through a prebuilt path -> middleware Map. Built once at
 * module load, not per request.
 */
function buildDispatchMap(
  mounts: readonly FlatMount[]
): ReadonlyMap<string, ReturnType<typeof flatMountAuditMiddleware>> {
  return new Map(mounts.map((mount) => [mount.path, flatMountAuditMiddleware(mount)] as const));
}

const PUBLIC_FLAT_MOUNTS = buildDispatchMap(FLAT_MOUNTS.filter((m) => !m.resolveActor));
const AUTHENTICATED_FLAT_MOUNTS = buildDispatchMap(FLAT_MOUNTS.filter((m) => m.resolveActor));

function dispatchFlatMount(mounts: ReadonlyMap<string, ReturnType<typeof flatMountAuditMiddleware>>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    // Express 5 strips '/auth' under app.use('/auth', middleware), so
    // req.path here is e.g. '/reset-password' — exactly a FlatMount.path.
    // NOTED BEHAVIOR CHANGE (code review BS#2537 PR #2545 — corrected in the
    // second review round, which caught the original comment here
    // overclaiming "no recorded row changes"): this IS an exact match,
    // unlike the old per-mount app.use, which prefix-matched sub-paths on a
    // segment boundary. This DOES drop one row class: a non-GET request to
    // a 404-bound sub-path, case-variant, or double-slash variant of a
    // flat-mount path (e.g. POST /auth/delete-user/callback,
    // /auth/Delete-User, /auth/delete-user//) used to prefix-match under
    // the old app.use and get logged with outcome:404 once better-auth's
    // own router failed to resolve it — that row is gone now, since an
    // inexact path is a Map miss and falls straight to next(). Verified
    // harmless: better-auth 404s every one of these regardless of which
    // dispatch shape reaches it, so the row was never forensically
    // meaningful — an attacker (or a typo) minting noise against a FIXED,
    // already-known slug, not a probe of an unknown action. Losing it is a
    // net positive, consistent with M2's doctrine on the admin side (an
    // unrecognized path costs nothing rather than a getSession + INSERT).
    // GET requests to these same sub-paths were already unlogged either way
    // (flat mounts never include GET) — that part of the original claim
    // still holds; see the PR body for the full correction.
    const path = req.path.length > 1 && req.path.endsWith('/') ? req.path.slice(0, -1) : req.path;
    const mw = mounts.get(path);
    if (!mw) return next();
    mw(req, res, next);
  };
}

/** Registers ONE `/auth` layer dispatching the PUBLIC (resolveActor:false) half of FLAT_MOUNTS. Mount this ahead of the Express rate limiters (decision 11) — position is load-bearing, see app.ts. */
export function mountPublicAccountAudit(app: Express): void {
  app.use('/auth', dispatchFlatMount(PUBLIC_FLAT_MOUNTS));
}

/** Registers ONE `/auth` layer dispatching the AUTHENTICATED (resolveActor:true) half of FLAT_MOUNTS. Mount this after the Express rate limiters, ahead of the better-auth catch-all — position is load-bearing, see app.ts. */
export function mountAuthenticatedAccountAudit(app: Express): void {
  app.use('/auth', dispatchFlatMount(AUTHENTICATED_FLAT_MOUNTS));
}
