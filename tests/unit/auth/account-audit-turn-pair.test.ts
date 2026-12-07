/**
 * The ordered pair of turns an audited request can hold (BS#3821, step of BS#3820): an optional
 * station-wide turn on one fixed key, always taken first, then the per-subject turn BS#3717 added.
 * The cases are test fixtures, registered here before the middleware module builds its dispatch maps: a
 * subject-less flat mount, an admin action with both turns, and one with only the subject turn (since
 * BS#3822 every production action that diffs capabilities also takes the station-wide turn).
 *
 * Requests are driven like the BS#3717 suite drives them: the audit middleware runs, and when it
 * calls `next()` the handler is entered through `holdTurnAcross`, as at the production mount. A
 * handler ends when the test opens its gate.
 */
import { jest } from '@jest/globals';
import type { NextFunction, Request, Response } from 'express';

import { useSpyReporter } from '../../utils/observability';

const reporter = useSpyReporter();

import {
  auth,
  capabilityTurn,
  heldCapabilityTurnSubject,
  heldStationManagerTurn,
} from '../../mocks/authentication.mock';
import { db, recordAccountAuditEvent } from '../../mocks/database.mock';
import { ADMIN_ACTIONS, FLAT_MOUNTS, type AdminAction, type FlatMount } from '../../../apps/auth/audit-coverage';

const PAIR_PATH = '/admin/turn-pair-fixture';
const SUBJECT_ONLY_PATH = '/admin/turn-subject-only-fixture';
const FLAT_PATH = '/turn-pair-flat-fixture';
const SUBJECT = 'dj-pair-subject';

const STATION_CONFLICT = {
  code: 'STATION_TURN_CONFLICT',
  message: 'Another change to the station managers is in progress',
};
const SUBJECT_CONFLICT = { code: 'CONFLICT', message: 'Another update for this user is in progress' };

type Middleware = (req: Request, res: Response, next: NextFunction) => void;
let adminAudit: () => Middleware;
let dispatchAuthenticated: Middleware;
let holdTurnAcross: typeof import('../../../apps/auth/account-audit-middleware').holdTurnAcross;

beforeAll(async () => {
  (ADMIN_ACTIONS as Map<string, AdminAction>).set(PAIR_PATH, {
    action: 'admin.turn-pair',
    diffCapabilities: true,
    stationManagerTurn: true,
  });
  (ADMIN_ACTIONS as Map<string, AdminAction>).set(SUBJECT_ONLY_PATH, {
    action: 'admin.turn-subject-only',
    diffCapabilities: true,
  });
  (FLAT_MOUNTS as FlatMount[]).push({
    path: FLAT_PATH,
    action: 'turn-pair.flat',
    resolveActor: true,
    subject: 'actor',
    stationManagerTurn: true,
  });
  const middleware = await import('../../../apps/auth/account-audit-middleware');
  holdTurnAcross = middleware.holdTurnAcross;
  adminAudit = middleware.adminPrefixAuditMiddleware as () => Middleware;
  const registered: Middleware[] = [];
  middleware.mountAuthenticatedAccountAudit({ use: (_path: string, mw: Middleware) => registered.push(mw) } as never);
  dispatchAuthenticated = registered[0];
});

afterAll(() => {
  (ADMIN_ACTIONS as Map<string, AdminAction>).delete(PAIR_PATH);
  (ADMIN_ACTIONS as Map<string, AdminAction>).delete(SUBJECT_ONLY_PATH);
  (FLAT_MOUNTS as FlatMount[]).splice(
    FLAT_MOUNTS.findIndex((m) => m.path === FLAT_PATH),
    1
  );
});

const sessions: Record<string, string> = { 'bearer-1': 'manager-1', 'bearer-2': 'manager-2', 'bearer-3': 'manager-3' };
const bearerOf = (headers: unknown): string => {
  const h = headers as Record<string, string> & { get?: (name: string) => string | null };
  return h.authorization ?? h.get?.('authorization') ?? '';
};

const flush = () => new Promise((r) => setImmediate(r));
const settleRequests = async (): Promise<void> => {
  for (let attempt = 0; attempt < 10; attempt++) {
    await flush();
  }
};

/** Every request's `finishHandler`, so a test that leaves a handler running does not leak its turn into the next test. */
const openHandlers: Array<() => void> = [];

type Kind = 'flat' | 'pair' | 'subject-only' | 'create-user';

interface Held {
  stationWide: boolean;
  subject: string | undefined;
}

/** A request through the audit middleware and a `holdTurnAcross`-wrapped handler that ends when `finishHandler` is called (at once unless `defer`). */
function request(
  kind: Kind,
  token: string,
  opts: { defer?: boolean; subject?: string; noSubject?: boolean; reject?: boolean } = {}
) {
  const listeners: Record<string, Array<() => void>> = {};
  const res = {
    statusCode: 200,
    writableFinished: false,
    write: jest.fn(() => true),
    end: jest.fn(() => res),
    on: jest.fn((event: string, cb: () => void) => {
      (listeners[event] ??= []).push(cb);
      return res;
    }),
    status: jest.fn((code: number) => {
      res.statusCode = code;
      return res;
    }),
    json: jest.fn(() => res.end()),
  } as unknown as Response & { json: jest.Mock };
  const triggerClose = () => listeners['close']?.forEach((cb) => cb());

  let finishHandler!: () => void;
  const gate = new Promise<void>((resolve) => (finishHandler = resolve));
  openHandlers.push(finishHandler);
  if (!opts.defer) {
    finishHandler();
  }
  const held: Held[] = [];
  const handler = jest.fn(async () => {
    held.push({ stationWide: heldStationManagerTurn(), subject: heldCapabilityTurnSubject() });
    await gate;
    if (opts.reject) {
      throw new Error('handler failed');
    }
    res.statusCode = 200;
  });
  const wrapped = holdTurnAcross(handler as never);
  const next = jest.fn(() => void wrapped({} as Request, res).catch(() => undefined));

  const headers = { authorization: token };
  const body = opts.noSubject ? { data: {} } : { userId: opts.subject ?? SUBJECT, data: {} };
  const base = { method: 'POST', headers, body } as Partial<Request>;
  if (kind === 'flat') {
    dispatchAuthenticated({ ...base, path: FLAT_PATH } as Request, res, next as NextFunction);
  } else {
    const path = {
      pair: '/turn-pair-fixture',
      'subject-only': '/turn-subject-only-fixture',
      'create-user': '/create-user',
    }[kind];
    adminAudit()({ ...base, baseUrl: '/auth/admin', path } as Request, res, next as NextFunction);
  }
  return { res, next, handler, held, finishHandler, triggerClose };
}

beforeEach(() => {
  reporter.captureException.mockClear();
  recordAccountAuditEvent.mockClear();
  auth.api.getSession = (({ headers }: { headers: unknown }) =>
    Promise.resolve(
      sessions[bearerOf(headers)] ? { user: { id: sessions[bearerOf(headers)] }, session: {} } : null
    )) as never;
  db._chain.limit.mockImplementation(() => Promise.resolve([{ capabilities: [] }]));
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
});
afterEach(async () => {
  openHandlers.splice(0).forEach((finish) => finish());
  await settleRequests();
  jest.clearAllTimers();
  jest.useRealTimers();
  db._chain.limit.mockReset();
  db._chain.limit.mockImplementation(() => db._chain);
});

describe('the station-wide turn on a flat mount with no subject', () => {
  it('runs the handler inside the station-wide turn, with no subject turn', async () => {
    const a = request('flat', 'bearer-1');
    await settleRequests();
    expect(a.handler).toHaveBeenCalledTimes(1);
    expect(a.held).toEqual([{ stationWide: true, subject: undefined }]);
    expect(a.res.statusCode).toBe(200);
  });

  it('runs one request at a time, and writes the first one audit row before the second runs', async () => {
    const a = request('flat', 'bearer-1', { defer: true });
    const b = request('flat', 'bearer-2');
    await settleRequests();
    expect(a.handler).toHaveBeenCalledTimes(1);
    expect(b.handler).not.toHaveBeenCalled();

    a.finishHandler();
    await settleRequests();
    expect(b.handler).toHaveBeenCalledTimes(1);
    expect(recordAccountAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'turn-pair.flat', actorUserId: 'manager-1', subjectUserId: 'manager-1' }),
      expect.anything()
    );
  });

  it('takes the turn only after the actor resolves: an unauthenticated caller is refused 401 and never queues', async () => {
    const a = request('flat', 'bearer-1', { defer: true });
    const anon = request('flat', 'no-such-token');
    await settleRequests();
    expect(anon.res.statusCode).toBe(401);
    expect(anon.next).not.toHaveBeenCalled();
    a.finishHandler();
    const c = request('flat', 'bearer-2');
    await settleRequests();
    expect(c.handler).toHaveBeenCalledTimes(1);
  });

  it('refuses with 500, and never queues, a caller whose session read failed', async () => {
    auth.api.getSession = (() => Promise.reject(new Error('db down'))) as never;
    const a = request('flat', 'bearer-1');
    await settleRequests();
    expect(a.res.statusCode).toBe(500);
    expect(a.next).not.toHaveBeenCalled();
    expect(reporter.captureException).toHaveBeenCalled();
  });

  it('never runs the handler of a request whose socket closed while it waited, and gives the turn on', async () => {
    const a = request('flat', 'bearer-1', { defer: true });
    const b = request('flat', 'bearer-2');
    const c = request('flat', 'bearer-3');
    await settleRequests();
    b.triggerClose();
    a.finishHandler();
    await settleRequests();
    expect(b.next).not.toHaveBeenCalled();
    expect(c.handler).toHaveBeenCalledTimes(1);
  });

  it('refuses with its own 409 code and message a request that waits past the limit, then lets the next one through', async () => {
    const a = request('flat', 'bearer-1', { defer: true });
    const b = request('flat', 'bearer-2');
    await settleRequests();
    jest.advanceTimersByTime(5_000);
    await settleRequests();
    expect(b.res.statusCode).toBe(409);
    expect(b.res.json).toHaveBeenCalledWith(STATION_CONFLICT);
    expect(STATION_CONFLICT.message).not.toBe(SUBJECT_CONFLICT.message);
    expect(b.handler).not.toHaveBeenCalled();

    const c = request('flat', 'bearer-3');
    a.finishHandler();
    await settleRequests();
    expect(c.handler).toHaveBeenCalledTimes(1);
  });
});

describe('the ordered pair: station-wide turn first, then the subject turn', () => {
  it('takes the station-wide turn before the subject turn: a request waiting for the station has not queued on its subject', async () => {
    const holder = request('flat', 'bearer-1', { defer: true });
    const pair = request('pair', 'bearer-2');
    const sameSubject = request('subject-only', 'bearer-3');
    await settleRequests();
    expect(pair.handler).not.toHaveBeenCalled();
    // The pair has not taken its subject turn, so a subject-only request for it is not queued behind it.
    expect(sameSubject.handler).toHaveBeenCalledTimes(1);

    holder.finishHandler();
    await settleRequests();
    expect(pair.handler).toHaveBeenCalledTimes(1);
    expect(pair.held).toEqual([{ stationWide: true, subject: SUBJECT }]);
  });

  it('holds only the station-wide turn, and reads no capabilities, when the body names no subject', async () => {
    db._chain.limit.mockClear();
    const a = request('pair', 'bearer-1', { noSubject: true });
    await settleRequests();
    expect(a.handler).toHaveBeenCalledTimes(1);
    expect(a.held).toEqual([{ stationWide: true, subject: undefined }]);
    expect(db._chain.limit).not.toHaveBeenCalled();
  });

  it('does not deadlock two requests that both want the pair, whichever subject they name', async () => {
    const a = request('pair', 'bearer-1', { defer: true });
    const b = request('pair', 'bearer-2', { defer: true });
    const c = request('pair', 'bearer-3', { defer: true, subject: 'dj-other-subject' });
    await settleRequests();
    expect(a.handler).toHaveBeenCalledTimes(1);
    expect(b.handler).not.toHaveBeenCalled();
    expect(c.handler).not.toHaveBeenCalled();

    a.finishHandler();
    await settleRequests();
    expect(b.handler).toHaveBeenCalledTimes(1);
    expect(c.handler).not.toHaveBeenCalled();

    b.finishHandler();
    await settleRequests();
    expect(c.handler).toHaveBeenCalledTimes(1);
    c.finishHandler();
    await settleRequests();
    expect(recordAccountAuditEvent).toHaveBeenCalledTimes(3);
  });

  it('does not deadlock a pair request against a subject-only holder and a station-only request queued around it', async () => {
    const subjectOnly = request('subject-only', 'bearer-1', { defer: true });
    const pair = request('pair', 'bearer-2');
    const stationOnly = request('flat', 'bearer-3');
    await settleRequests();
    expect(pair.handler).not.toHaveBeenCalled(); // holds the station turn, waits for the subject
    expect(stationOnly.handler).not.toHaveBeenCalled(); // waits for the station turn

    subjectOnly.finishHandler();
    await settleRequests();
    expect(pair.handler).toHaveBeenCalledTimes(1);
    expect(stationOnly.handler).toHaveBeenCalledTimes(1);
  });

  it('gives the station-wide turn back when the subject wait times out, and refuses with the subject message', async () => {
    const subjectHolder = request('subject-only', 'bearer-1', { defer: true });
    const pair = request('pair', 'bearer-2');
    await settleRequests();
    expect(pair.handler).not.toHaveBeenCalled();

    jest.advanceTimersByTime(5_000);
    await settleRequests();
    expect(pair.res.statusCode).toBe(409);
    expect(pair.res.json).toHaveBeenCalledWith(SUBJECT_CONFLICT);

    // The fixed key is free again while the subject holder is still running.
    const stationOnly = request('flat', 'bearer-3');
    await settleRequests();
    expect(stationOnly.handler).toHaveBeenCalledTimes(1);
    expect(subjectHolder.handler).toHaveBeenCalledTimes(1);
  });

  it('refuses with the station-wide 409 a pair request that cannot get the fixed key in time, before it queues on its subject', async () => {
    const holder = request('flat', 'bearer-1', { defer: true });
    const pair = request('pair', 'bearer-2');
    await settleRequests();
    jest.advanceTimersByTime(5_000);
    await settleRequests();
    expect(pair.res.json).toHaveBeenCalledWith(STATION_CONFLICT);

    const sameSubject = request('subject-only', 'bearer-3');
    await settleRequests();
    expect(sameSubject.handler).toHaveBeenCalledTimes(1);
    holder.finishHandler();
  });
});

describe('the pair gives back every turn it holds', () => {
  it('gives back both keys when the pair handler rejects', async () => {
    const pair = request('pair', 'bearer-1', { defer: true, reject: true });
    await settleRequests();
    expect(pair.handler).toHaveBeenCalledTimes(1);
    const stationOnly = request('flat', 'bearer-2');
    const subjectOnly = request('subject-only', 'bearer-3');
    await settleRequests();
    expect(stationOnly.handler).not.toHaveBeenCalled();
    expect(subjectOnly.handler).not.toHaveBeenCalled();

    pair.finishHandler();
    await settleRequests();
    expect(pair.res.statusCode).toBe(500);
    expect(stationOnly.handler).toHaveBeenCalledTimes(1);
    expect(subjectOnly.handler).toHaveBeenCalledTimes(1);
  });

  it('gives back the fixed key when the socket closes while the request holds it and waits on its subject', async () => {
    const subjectHolder = request('subject-only', 'bearer-1', { defer: true });
    const pair = request('pair', 'bearer-2');
    await settleRequests();
    expect(pair.handler).not.toHaveBeenCalled();

    pair.triggerClose();
    const stationOnly = request('flat', 'bearer-3');
    await settleRequests();
    expect(stationOnly.handler).toHaveBeenCalledTimes(1);

    subjectHolder.finishHandler();
    await settleRequests();
    expect(pair.next).not.toHaveBeenCalled();
    expect(pair.handler).not.toHaveBeenCalled();
  });

  it('gives back both keys when the socket closes after the pair handler was entered, once that handler ends', async () => {
    const pair = request('pair', 'bearer-1', { defer: true });
    await settleRequests();
    expect(pair.handler).toHaveBeenCalledTimes(1);
    const stationOnly = request('flat', 'bearer-2');
    const subjectOnly = request('subject-only', 'bearer-3');
    await settleRequests();

    pair.triggerClose();
    await settleRequests();
    expect(stationOnly.handler).not.toHaveBeenCalled(); // the turns span the awaited handler, not the socket
    expect(subjectOnly.handler).not.toHaveBeenCalled();

    pair.finishHandler();
    await settleRequests();
    expect(stationOnly.handler).toHaveBeenCalledTimes(1);
    expect(subjectOnly.handler).toHaveBeenCalledTimes(1);
  });

  it('does not queue on its subject when the socket closed while it waited for the fixed key', async () => {
    const stationHolder = request('flat', 'bearer-1', { defer: true });
    const subjectHolder = request('subject-only', 'bearer-2', { defer: true });
    const pair = request('pair', 'bearer-3');
    await settleRequests();
    pair.triggerClose();
    stationHolder.finishHandler();
    await settleRequests();

    // Had it queued on the subject, its wait would end here, in a 409 written to a closed response.
    jest.advanceTimersByTime(5_000);
    await settleRequests();
    expect(pair.res.status).not.toHaveBeenCalled();
    expect(pair.handler).not.toHaveBeenCalled();
    subjectHolder.finishHandler();
  });
});

describe('a turn held past the hold limit is reported, never released, and the report names which turn', () => {
  const reported = (): string[] => reporter.captureException.mock.calls.map(([error]) => (error as Error).message);

  it('reports a stuck station-wide turn as the station-wide turn, and keeps refusing the station', async () => {
    const stuck = request('flat', 'bearer-1', { defer: true });
    await settleRequests();
    jest.advanceTimersByTime(15_000);
    await settleRequests();
    expect(reported()).toEqual(['station-wide capability turn held over 15000ms']);

    const later = request('flat', 'bearer-2');
    await settleRequests();
    jest.advanceTimersByTime(5_000);
    await settleRequests();
    expect(later.res.json).toHaveBeenCalledWith(STATION_CONFLICT);
    stuck.finishHandler();
  });

  it('keeps the per-subject report text exactly as before', async () => {
    const stuck = request('subject-only', 'bearer-1', { defer: true });
    await settleRequests();
    jest.advanceTimersByTime(15_000);
    await settleRequests();
    expect(reported()).toEqual(['capability turn for a subject held over 15000ms']);
    stuck.finishHandler();
  });
});

describe('a flat mount that does not resolve an actor cannot carry the station-wide turn', () => {
  it('is a type error to register one', () => {
    const mount: FlatMount = {
      path: '/public-fixture',
      action: 'public.fixture',
      resolveActor: false,
      subject: 'actor',
      // @ts-expect-error a mount with no actor would be refused 401 on every request
      stationManagerTurn: true,
    };
    expect(mount.stationManagerTurn).toBe(true);
  });
});

describe('without the flag, the two existing branches behave as before', () => {
  it('a subject-only action takes only the subject turn, and a held station-wide turn does not delay it', async () => {
    const station = request('flat', 'bearer-1', { defer: true });
    const update = request('subject-only', 'bearer-2');
    await settleRequests();
    expect(update.handler).toHaveBeenCalledTimes(1);
    expect(update.held).toEqual([{ stationWide: false, subject: SUBJECT }]);
    station.finishHandler();
  });

  it('a subject-only action still serializes calls on one subject and refuses the late one with the subject message', async () => {
    const a = request('subject-only', 'bearer-1', { defer: true });
    const b = request('subject-only', 'bearer-2');
    await settleRequests();
    expect(b.handler).not.toHaveBeenCalled();
    jest.advanceTimersByTime(5_000);
    await settleRequests();
    expect(b.res.statusCode).toBe(409);
    expect(b.res.json).toHaveBeenCalledWith(SUBJECT_CONFLICT);
    a.finishHandler();
  });

  it("admin/create-user ('created') is not refused 401 for an unauthenticated caller, as before", async () => {
    const create = request('create-user', 'no-such-token');
    await settleRequests();
    expect(create.res.status).not.toHaveBeenCalledWith(401);
    expect(create.handler).toHaveBeenCalledTimes(1);
    expect(create.held).toEqual([{ stationWide: false, subject: undefined }]);
  });

  it("admin/create-user ('created') takes no turn at all", async () => {
    const station = request('flat', 'bearer-1', { defer: true });
    const create = request('create-user', 'bearer-2');
    await settleRequests();
    expect(create.handler).toHaveBeenCalledTimes(1);
    expect(create.held).toEqual([{ stationWide: false, subject: undefined }]);
    station.finishHandler();
  });
});

describe('the plugin-facing read of the station-wide turn', () => {
  it('is false outside a turn and for a subject-only turn, and true inside a station-wide one', () => {
    expect(heldStationManagerTurn()).toBe(false);
    expect(capabilityTurn.run({ subjectId: 'dj-1' }, () => heldStationManagerTurn())).toBe(false);
    expect(capabilityTurn.run({ stationWide: true }, () => heldStationManagerTurn())).toBe(true);
    expect(capabilityTurn.run({ stationWide: true, subjectId: 'dj-1' }, () => heldCapabilityTurnSubject())).toBe(
      'dj-1'
    );
  });
});
