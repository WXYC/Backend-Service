/**
 * Controller-level behaviour for the operator-close pair (BS#2235).
 *
 * The permission tier lives in
 * `tests/unit/routes/flowsheet-operator-close-permissions.route.test.ts`; the
 * rendered query shape in
 * `tests/unit/services/flowsheet.getOpenShows.sql.test.ts`. This file covers
 * what the handlers do with their inputs.
 */
import { jest } from '@jest/globals';

jest.mock('../../../apps/backend/services/flowsheet.service', () =>
  jest
    .requireActual<typeof import('../../mocks/flowsheet-service.mock')>('../../mocks/flowsheet-service.mock')
    .createFlowsheetServiceMock()
);

jest.mock('async-mutex', () => ({
  Mutex: jest.fn().mockImplementation(() => ({
    acquire: jest.fn().mockResolvedValue(jest.fn()),
  })),
}));

// SSE broadcast seam (BS#2621): a completed force-end pushes a liveFs
// `refetch`. Same mock shape as tests/unit/routes/internal.route.test.ts.
const mockBroadcast = jest.fn();
jest.mock('../../../apps/backend/utils/serverEvents', () => ({
  Topics: { liveFs: 'live-fs-topic' },
  FsEvents: { refetch: 'refetch' },
  serverEventsMgr: { broadcast: mockBroadcast },
}));

import { resetFlowsheetServiceMock } from '../../mocks/flowsheet-service.mock';
import * as flowsheetService from '../../../apps/backend/services/flowsheet.service';
import { getOpenShows, forceEndShow } from '../../../apps/backend/controllers/flowsheet.controller';
import WxycError from '../../../apps/backend/utils/error';
import type { Request, Response, NextFunction } from 'express';

function createMockRes() {
  const statusMock = jest.fn();
  const jsonMock = jest.fn();
  const res: Partial<Response> = {};
  statusMock.mockReturnValue(res);
  jsonMock.mockReturnValue(res);
  res.status = statusMock as unknown as Response['status'];
  res.json = jsonMock as unknown as Response['json'];
  return { res: res as Response, statusMock, jsonMock };
}

const next = jest.fn() as unknown as NextFunction;

const END_INSTANT = new Date('2026-08-20T18:46:20.000Z');
const service = flowsheetService as unknown as ReturnType<
  typeof import('../../mocks/flowsheet-service.mock').createFlowsheetServiceMock
>;
const {
  getOpenShows: mockGetOpenShows,
  getShowById: mockGetShowById,
  endShow: mockEndShow,
  getLatestShow: mockGetLatestShow,
  isLatestEntryShowEnd: mockIsLatestEntryShowEnd,
  resolveShowEndInstant: mockResolveShowEndInstant,
} = service;

const makeReq = (query: Record<string, string> = {}, params: Record<string, string> = {}, body?: unknown) =>
  ({ query, params, body }) as unknown as Request;

beforeEach(() => resetFlowsheetServiceMock(service, END_INSTANT));

describe('GET /flowsheet/open-shows — query parameters', () => {
  it('defaults to the 7-day window and the default limit when neither is given', async () => {
    const { res, statusMock, jsonMock } = createMockRes();

    await getOpenShows(makeReq(), res, next);

    expect(mockGetOpenShows).toHaveBeenCalledWith(168, 100);
    expect(statusMock).toHaveBeenCalledWith(200);
    expect(jsonMock).toHaveBeenCalledWith({ shows: [], total_in_window: 0, older_open_show_count: 0 });
  });

  it('passes a valid window_hours through', async () => {
    const { res } = createMockRes();
    await getOpenShows(makeReq({ window_hours: '24' }), res, next);
    expect(mockGetOpenShows).toHaveBeenCalledWith(24, 100);
  });

  it('passes a valid limit through', async () => {
    const { res } = createMockRes();
    await getOpenShows(makeReq({ limit: '25' }), res, next);
    expect(mockGetOpenShows).toHaveBeenCalledWith(168, 25);
  });

  // parseInt('24h') is 24. An operator who types a unit should be told, not
  // silently handed a window they did not ask for.
  it.each(['24h', '', ' ', '-1', '2.5', 'all', '0x10', '0'])('rejects window_hours=%p with 400', async (raw) => {
    const { res } = createMockRes();

    await expect(getOpenShows(makeReq({ window_hours: raw }), res, next)).rejects.toThrow(WxycError);
    expect(mockGetOpenShows).not.toHaveBeenCalled();
  });

  // Only `limit`'s own bounds — both parameters share one parser, and its
  // malformed-input handling is covered by the window_hours battery above.
  it.each(['0', '501'])('rejects limit=%p with 400', async (raw) => {
    const { res } = createMockRes();

    await expect(getOpenShows(makeReq({ limit: raw }), res, next)).rejects.toThrow(WxycError);
    expect(mockGetOpenShows).not.toHaveBeenCalled();
  });

  it('rejects a window past the ceiling', async () => {
    const { res } = createMockRes();

    await expect(getOpenShows(makeReq({ window_hours: '262801' }), res, next)).rejects.toThrow(
      'window_hours must be between 1 and 262800'
    );
    expect(mockGetOpenShows).not.toHaveBeenCalled();
  });

  /**
   * The ceiling has to REACH the backlog. The first cut was 8,760 (one year),
   * which made `older_open_show_count` a number describing rows no legal
   * request could ever list — production's open shows start in 2006.
   */
  it('accepts a window wide enough to reach a 2006 show', async () => {
    const hoursBackTo2006 = 20 * 365 * 24;
    const { res } = createMockRes();

    await getOpenShows(makeReq({ window_hours: String(hoursBackTo2006) }), res, next);

    expect(mockGetOpenShows).toHaveBeenCalledWith(hoursBackTo2006, 100);
  });
});

describe('POST /flowsheet/shows/:id/force-end', () => {
  const endInstant = END_INSTANT;

  it('reuses endShow with the show’s own end instant and responds with the finalized show', async () => {
    const openShow = { id: 1951164, primary_dj_id: 'dj-1', end_time: null };
    const finalized = { ...openShow, end_time: endInstant };
    mockGetShowById.mockResolvedValue(openShow);
    mockEndShow.mockResolvedValue(finalized);

    const { res, statusMock, jsonMock } = createMockRes();
    await forceEndShow(makeReq({}, { id: '1951164' }), res, next);

    // Not a reimplementation: the same call the 2026-08-20 remediation made,
    // so markers, show_djs deactivation and the tubafrenzy sign-off follow one
    // implementation shared with POST /flowsheet/end.
    //
    // `endedAt` is what makes that reuse safe for an OLD show. Stamping now()
    // would give a 2006 show an interval overlapping every archive day since,
    // and put its show_end marker at the top of the live flowsheet — see
    // EndShowOptions in flowsheet.service.
    expect(mockResolveShowEndInstant).toHaveBeenCalledWith(openShow);
    expect(mockEndShow).toHaveBeenCalledWith(openShow, endInstant);
    expect(statusMock).toHaveBeenCalledWith(200);
    expect(jsonMock).toHaveBeenCalledWith(finalized);
  });

  // The endpoint's reason to exist: closing a show the caller has no
  // relationship to, including one whose primary DJ is NULL (BS#2093 — the
  // entire legacy cohort).
  it('closes a show with a NULL primary_dj_id', async () => {
    const orphan = { id: 74840, primary_dj_id: null, end_time: null };
    mockGetShowById.mockResolvedValue(orphan);
    mockEndShow.mockResolvedValue({ ...orphan, end_time: endInstant });

    const { res, statusMock } = createMockRes();
    await forceEndShow(makeReq({}, { id: '74840' }), res, next);

    expect(mockEndShow).toHaveBeenCalledWith(orphan, endInstant);
    expect(statusMock).toHaveBeenCalledWith(200);
  });

  /**
   * The server-side half of `is_current`. Deliberately NOT unconditional: the
   * 2026-08-20 stuck show WAS `max(shows.id)` for the whole nine hours it hung,
   * so a blanket refusal would veto the exact case this endpoint was built for.
   * What it stops is a mistyped id, or an operator acting on a list fetched
   * before a new show signed on.
   */
  it('409s when the target is the current on-air show', async () => {
    const live = { id: 1951168, primary_dj_id: 'dj-1', end_time: null };
    mockGetShowById.mockResolvedValue(live);
    mockGetLatestShow.mockResolvedValue(live);

    const { res } = createMockRes();

    await expect(forceEndShow(makeReq({}, { id: '1951168' }), res, next)).rejects.toThrow('current on-air show');
    expect(mockEndShow).not.toHaveBeenCalled();
  });

  /**
   * The carve-out that keeps the guard from blocking its own cohort. A show
   * whose `show_end` marker landed but whose `end_time` was never stamped (the
   * lost-webhook residue BS#2065 identified) holds `max(shows.id)` while being
   * demonstrably over. `jobs/legacy-mirror-reconcile` paid for this correction
   * once (BS#2068) before BS#2403 removed it; a bare `id === max(id)` test
   * would 409 exactly the show `GET /flowsheet/open-shows` flags for closing.
   */
  it('does not 409 a max(id) show whose terminal entry is already a show_end marker', async () => {
    const orphaned = { id: 1951168, primary_dj_id: null, end_time: null };
    mockGetShowById.mockResolvedValue(orphaned);
    mockGetLatestShow.mockResolvedValue(orphaned);
    mockIsLatestEntryShowEnd.mockResolvedValue(true);
    mockEndShow.mockResolvedValue({ ...orphaned, end_time: endInstant });

    const { res, statusMock } = createMockRes();
    await forceEndShow(makeReq({}, { id: '1951168' }), res, next);

    expect(statusMock).toHaveBeenCalledWith(200);
    expect(mockEndShow).toHaveBeenCalledWith(orphaned, endInstant);
  });

  it('ends the current on-air show when force=true is passed explicitly', async () => {
    const live = { id: 1951164, primary_dj_id: 'dj-1', end_time: null };
    mockGetShowById.mockResolvedValue(live);
    mockGetLatestShow.mockResolvedValue(live);
    mockEndShow.mockResolvedValue({ ...live, end_time: endInstant });

    const { res, statusMock } = createMockRes();
    await forceEndShow(makeReq({ force: 'true' }, { id: '1951164' }), res, next);

    expect(mockEndShow).toHaveBeenCalled();
    expect(statusMock).toHaveBeenCalledWith(200);
    // force=true waives the confirmation and nothing else — the end instant is
    // still derived, never replaced by now().
    expect(mockResolveShowEndInstant).toHaveBeenCalledWith(live);
  });

  it('does not treat force=1 or force=yes as confirmation', async () => {
    const live = { id: 7, primary_dj_id: 'dj-1', end_time: null };
    mockGetShowById.mockResolvedValue(live);
    mockGetLatestShow.mockResolvedValue(live);

    for (const force of ['1', 'yes', 'TRUE', '']) {
      const { res } = createMockRes();
      await expect(forceEndShow(makeReq({ force }, { id: '7' }), res, next)).rejects.toThrow('current on-air show');
    }
    expect(mockEndShow).not.toHaveBeenCalled();
  });

  it('404s an id that matches no show', async () => {
    mockGetShowById.mockResolvedValue(undefined);

    const { res } = createMockRes();

    await expect(forceEndShow(makeReq({}, { id: '999999999' }), res, next)).rejects.toThrow(
      'Not Found: no show with that id'
    );
    expect(mockEndShow).not.toHaveBeenCalled();
  });

  // The fast path. The real guarantee against a duplicate show_end marker is
  // endShow's compare-and-set on `end_time IS NULL`, exercised in
  // tests/unit/services/flowsheet.endShow.test.ts.
  it('400s an already-ended show without calling endShow', async () => {
    mockGetShowById.mockResolvedValue({ id: 5, primary_dj_id: 'dj-1', end_time: new Date() });

    const { res } = createMockRes();

    await expect(forceEndShow(makeReq({}, { id: '5' }), res, next)).rejects.toThrow(
      'Bad Request: show is already ended'
    );
    expect(mockEndShow).not.toHaveBeenCalled();
  });

  it.each(['abc', '1.5', '-3', '', ' 5'])('400s a non-integer id %p without touching the database', async (id) => {
    const { res } = createMockRes();

    await expect(forceEndShow(makeReq({}, { id }), res, next)).rejects.toThrow('show id must be a positive integer');
    expect(mockGetShowById).not.toHaveBeenCalled();
  });

  /**
   * `endShow` commits a `show_end` marker (plus a `dj_leave` per remaining
   * co-host), none of which the CDC bridges carry — the insert bridge is
   * track-scoped and a marker row is permanently `pending`, so it can never
   * satisfy the update bridge's terminal-status gate (BS#2621).
   *
   * Scoped to the show live reads resolve to. That is the case worth pushing:
   * afterwards `POST /flowsheet` starts failing for whoever is on air, so a
   * stale client is actively misleading. It is also the rare one — this
   * endpoint exists (BS#2235) to drain an open-show backlog reaching back to
   * 2006, and closing a 2006 show changes nothing on any live view. An
   * ungated emit would fan a full-flowsheet fetch to every connected client
   * once per drained show.
   */
  describe('live-fs refetch (BS#2621)', () => {
    it('broadcasts exactly one refetch when the forced close is the current on-air show', async () => {
      const openShow = { id: 1951164, primary_dj_id: 'dj-1', end_time: null };
      mockGetShowById.mockResolvedValue(openShow);
      mockGetLatestShow.mockResolvedValue(openShow);
      mockEndShow.mockResolvedValue({ ...openShow, end_time: endInstant });

      const { res } = createMockRes();
      await forceEndShow(makeReq({ force: 'true' }, { id: '1951164' }), res, next);

      expect(mockBroadcast).toHaveBeenCalledTimes(1);
      expect(mockBroadcast).toHaveBeenCalledWith('live-fs-topic', {
        type: 'refetch',
        payload: { source: 'show-transition' },
      });
    });

    // The terminal-marker carve-out reaches the same close without `?force`
    // (the lost-webhook cohort BS#2065 detects): still the current show, so
    // still worth pushing.
    it('broadcasts when the current show is closed through the terminal-marker carve-out', async () => {
      const openShow = { id: 1951164, primary_dj_id: 'dj-1', end_time: null };
      mockGetShowById.mockResolvedValue(openShow);
      mockGetLatestShow.mockResolvedValue(openShow);
      mockIsLatestEntryShowEnd.mockResolvedValue(true);
      mockEndShow.mockResolvedValue({ ...openShow, end_time: endInstant });

      const { res } = createMockRes();
      await forceEndShow(makeReq({}, { id: '1951164' }), res, next);

      expect(mockBroadcast).toHaveBeenCalledTimes(1);
    });

    // The backlog-drain case. The close commits, but no live view renders a
    // show that stopped in 2006, so no client is asked to re-fetch.
    it('broadcasts nothing when the forced close is a historical show, not the current one', async () => {
      const staleShow = { id: 1234, primary_dj_id: null, end_time: null };
      mockGetShowById.mockResolvedValue(staleShow);
      mockGetLatestShow.mockResolvedValue({ id: 1951164, primary_dj_id: 'dj-1', end_time: null });
      mockEndShow.mockResolvedValue({ ...staleShow, end_time: endInstant });

      const { res } = createMockRes();
      await forceEndShow(makeReq({}, { id: '1234' }), res, next);

      expect(mockEndShow).toHaveBeenCalled();
      expect(mockBroadcast).not.toHaveBeenCalled();
    });

    // The shape this endpoint was built for, post-BS#2233: a show hangs open,
    // the next DJ goes live and starts a NEW show, so the abandoned one is no
    // longer `max(shows.id)` — but its entries are an hour old, so the
    // `show_end` marker the close writes lands near the head of the global
    // `add_time DESC` feed and therefore on every client's first page. "Not
    // current" is not the same as "not visible".
    it.each<[string, number]>([
      ['an hour ago', 60 * 60 * 1000],
      ['twenty-three hours ago', 23 * 60 * 60 * 1000],
    ])('broadcasts when a non-current abandoned show is closed at an instant %s', async (_name, agoMs) => {
      const abandoned = { id: 1951160, primary_dj_id: 'dj-9', end_time: null };
      const recentInstant = new Date(Date.now() - agoMs);
      mockGetShowById.mockResolvedValue(abandoned);
      mockGetLatestShow.mockResolvedValue({ id: 1951164, primary_dj_id: 'dj-1', end_time: null });
      mockResolveShowEndInstant.mockResolvedValue(recentInstant);
      mockEndShow.mockResolvedValue({ ...abandoned, end_time: recentInstant });

      const { res } = createMockRes();
      await forceEndShow(makeReq({}, { id: '1951160' }), res, next);

      expect(mockBroadcast).toHaveBeenCalledTimes(1);
      expect(mockBroadcast).toHaveBeenCalledWith('live-fs-topic', {
        type: 'refetch',
        payload: { source: 'show-transition' },
      });
    });

    // Every refusal path: nothing committed, so nothing to reconcile. The
    // `endShow`-throws case needs no arrangement of its own — the emit sits
    // after that await, so a rejection skips it by construction.
    it.each<[string, () => void, Record<string, string>, Record<string, string>, unknown]>([
      ['a non-integer id (400)', () => {}, {}, { id: 'abc' }, undefined],
      [
        'an id matching no show (404)',
        () => {
          mockGetShowById.mockResolvedValue(undefined);
        },
        {},
        { id: '999999999' },
        undefined,
      ],
      [
        'an already-ended show (400)',
        () => {
          mockGetShowById.mockResolvedValue({ id: 5, primary_dj_id: 'dj-1', end_time: new Date() });
        },
        {},
        { id: '5' },
        undefined,
      ],
      [
        'the unforced current on-air show (409)',
        () => {
          const live = { id: 1951168, primary_dj_id: 'dj-1', end_time: null };
          mockGetShowById.mockResolvedValue(live);
          mockGetLatestShow.mockResolvedValue(live);
        },
        {},
        { id: '1951168' },
        undefined,
      ],
      [
        'an ended_at below the floor (400)',
        () => {
          const openShow = {
            id: 1951164,
            primary_dj_id: 'dj-1',
            start_time: new Date('2026-08-20T18:00:00.000Z'),
            end_time: null,
          };
          mockGetShowById.mockResolvedValue(openShow);
        },
        {},
        { id: '1951164' },
        { ended_at: '2026-08-20T18:10:00.000Z' },
      ],
    ])('broadcasts nothing on %s', async (_name, arrange, query, params, body) => {
      arrange();
      const { res } = createMockRes();

      await expect(forceEndShow(makeReq(query, params, body), res, next)).rejects.toBeInstanceOf(WxycError);

      expect(mockEndShow).not.toHaveBeenCalled();
      expect(mockBroadcast).not.toHaveBeenCalled();
    });
  });
});

/**
 * The derived instant is the right default and the wrong answer often enough
 * to need an override: a DJ who stopped logging at 9pm and stayed on the air
 * until 11pm leaves a show whose flowsheet cannot say so. The operator can.
 *
 * Bounded on both ends, because both bounds protect a public read. The floor
 * is the DERIVED instant itself — `resolveShowEndInstant`, i.e. the show's last
 * logged entry floored at `start_time` — so the override can only ever move the
 * close later than the flowsheet's own answer, never earlier (BS#2315). Below
 * it, the `show_end` marker `endShow` stamps with that instant sorts BELOW
 * entries the show still owns in `getEntriesByPage`'s global `add_time DESC`
 * order, so the public flowsheet renders a show that signs off and keeps
 * playing. Above `now` produces a show that claims to have ended in the
 * future. See the controller docstring for what the range read does and does
 * not do here — less than BS#2315's own text claims.
 *
 * `resolveShowEndInstant` is mocked here, so the floor these tests exercise is
 * whatever the mock returns — END_INSTANT by default, which is 46 minutes after
 * `openShow.start_time`. That gap is the point: it separates the two floors the
 * endpoint used to conflate.
 */
describe('POST /flowsheet/shows/:id/force-end — operator-supplied ended_at', () => {
  const openShow = {
    id: 1951164,
    primary_dj_id: 'dj-1',
    start_time: new Date('2026-08-20T18:00:00.000Z'),
    end_time: null,
  };

  beforeEach(() => {
    mockGetShowById.mockResolvedValue(openShow);
    mockEndShow.mockResolvedValue({ ...openShow, end_time: END_INSTANT });
  });

  it('uses a supplied instant above the floor instead of the derived one', async () => {
    const operatorInstant = new Date('2026-08-20T23:30:00.000Z');
    const { res, statusMock } = createMockRes();

    await forceEndShow(makeReq({}, { id: '1951164' }, { ended_at: operatorInstant.toISOString() }), res, next);

    expect(mockEndShow).toHaveBeenCalledWith(openShow, operatorInstant);
    expect(statusMock).toHaveBeenCalledWith(200);
  });

  it('falls back to the derived instant when ended_at is absent', async () => {
    const { res } = createMockRes();

    await forceEndShow(makeReq({}, { id: '1951164' }, {}), res, next);

    expect(mockResolveShowEndInstant).toHaveBeenCalledWith(openShow);
    expect(mockEndShow).toHaveBeenCalledWith(openShow, END_INSTANT);
  });

  it('accepts an instant exactly at the floor', async () => {
    const { res } = createMockRes();

    await forceEndShow(makeReq({}, { id: '1951164' }, { ended_at: END_INSTANT.toISOString() }), res, next);

    expect(mockEndShow).toHaveBeenCalledWith(openShow, END_INSTANT);
  });

  /**
   * The defect BS#2315 fixes. 18:30 is inside `[start_time, now]` and was
   * accepted, closing a show at an instant 16 minutes before the last entry it
   * still owns.
   */
  it('400s an instant below the floor without closing the show', async () => {
    const { res } = createMockRes();

    await expect(
      forceEndShow(makeReq({}, { id: '1951164' }, { ended_at: '2026-08-20T18:30:00.000Z' }), res, next)
    ).rejects.toThrow(WxycError);
    expect(mockEndShow).not.toHaveBeenCalled();
  });

  // An operator who is told "too early" and not told how early has to bisect.
  it('names the floor in the rejection', async () => {
    const { res } = createMockRes();

    await expect(
      forceEndShow(makeReq({}, { id: '1951164' }, { ended_at: '2026-08-20T18:30:00.000Z' }), res, next)
    ).rejects.toThrow(END_INSTANT.toISOString());
  });

  /**
   * The instant alone does not say which floor it is, and the two mean
   * different things to the operator: "last logged entry" means split the show
   * first, "start_time" means the show logged nothing at all. Asserted in both
   * directions because the discriminator is a comparison that inverts
   * silently — flipped, it would tell every operator "start_time" while
   * quoting a last-entry instant, and the assertion above would still pass.
   */
  it('says the floor is the last logged entry when the show has one', async () => {
    const { res } = createMockRes();

    await expect(
      forceEndShow(makeReq({}, { id: '1951164' }, { ended_at: '2026-08-20T18:30:00.000Z' }), res, next)
    ).rejects.toThrow("the show's last logged entry");
  });

  /**
   * The second row is BS#3807: `resolveShowEndInstant` rounds a sub-millisecond
   * `start_time` UP to the next millisecond, while the `Show` the controller
   * holds carries it truncated. A floor 1 ms above `show.start_time` is still
   * the start_time floor, not a logged entry.
   */
  it.each([
    ['exactly', 0],
    ['rounded up to the next millisecond', 1],
  ])('says the floor is start_time when the show logged nothing (floor %s)', async (_label, offsetMs) => {
    mockResolveShowEndInstant.mockResolvedValue(new Date(openShow.start_time.getTime() + offsetMs));
    const { res } = createMockRes();

    await expect(
      forceEndShow(makeReq({}, { id: '1951164' }, { ended_at: '2026-08-20T17:59:59.000Z' }), res, next)
    ).rejects.toThrow("the show's start_time");
  });

  // The other side of the 1 ms allowance: a floor 2 ms above start_time is an entry.
  it('says the floor is the last logged entry when it is 2 ms above start_time', async () => {
    mockResolveShowEndInstant.mockResolvedValue(new Date(openShow.start_time.getTime() + 2));
    const { res } = createMockRes();
    const req = makeReq({}, { id: '1951164' }, { ended_at: '2026-08-20T17:59:59.000Z' });

    await expect(forceEndShow(req as unknown as Parameters<typeof forceEndShow>[0], res, next)).rejects.toThrow(
      "the show's last logged entry"
    );
  });

  /**
   * A show with nothing logged has no last-entry instant, so
   * `resolveShowEndInstant` returns `start_time` and the floor degrades to the
   * old bound. That is the one case where closing at `start_time` is honest.
   */
  it('accepts start_time on a show with no logged entries', async () => {
    mockResolveShowEndInstant.mockResolvedValue(openShow.start_time);
    const { res } = createMockRes();

    await forceEndShow(makeReq({}, { id: '1951164' }, { ended_at: openShow.start_time.toISOString() }), res, next);

    expect(mockEndShow).toHaveBeenCalledWith(openShow, openShow.start_time);
  });

  /**
   * BS#3807: the floor is the stored microsecond `start_time` rounded UP, but
   * every API response lists `start_time` truncated to the millisecond. An
   * operator who sends the listed `start_time` is 1 ms under the floor; that is
   * the truncation, not a mistyped date, so the show closes at the floor.
   */
  it('accepts the listed (truncated) start_time when the floor is start_time rounded up, and stamps the floor', async () => {
    const roundedUp = new Date(openShow.start_time.getTime() + 1);
    mockResolveShowEndInstant.mockResolvedValue(roundedUp);
    const { res } = createMockRes();

    const req = makeReq({}, { id: '1951164' }, { ended_at: openShow.start_time.toISOString() });
    await forceEndShow(req as unknown as Parameters<typeof forceEndShow>[0], res, next);

    expect(mockEndShow).toHaveBeenCalledWith(openShow, roundedUp);
  });

  it('400s an instant before start_time on a show with no logged entries', async () => {
    mockResolveShowEndInstant.mockResolvedValue(openShow.start_time);
    const { res } = createMockRes();

    await expect(
      forceEndShow(makeReq({}, { id: '1951164' }, { ended_at: '2026-08-20T17:59:59.000Z' }), res, next)
    ).rejects.toThrow(WxycError);
    expect(mockEndShow).not.toHaveBeenCalled();
  });

  it('400s an instant in the future without closing the show', async () => {
    const { res } = createMockRes();
    const future = new Date(Date.now() + 60_000).toISOString();

    await expect(forceEndShow(makeReq({}, { id: '1951164' }, { ended_at: future }), res, next)).rejects.toThrow(
      WxycError
    );
    expect(mockEndShow).not.toHaveBeenCalled();
  });

  it.each(['yesterday', '', '2026-13-45T00:00:00Z', 1_755_000_000_000])(
    '400s an unparseable ended_at %p',
    async (raw) => {
      const { res } = createMockRes();

      await expect(forceEndShow(makeReq({}, { id: '1951164' }, { ended_at: raw }), res, next)).rejects.toThrow(
        WxycError
      );
      expect(mockEndShow).not.toHaveBeenCalled();
    }
  );
});
