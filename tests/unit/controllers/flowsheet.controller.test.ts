import { jest } from '@jest/globals';
import type { Request, Response, NextFunction } from 'express';

// Mock Sentry
const mockCaptureException = jest.fn();
const mockCaptureMessage = jest.fn();
jest.mock('@sentry/node', () => ({ captureException: mockCaptureException, captureMessage: mockCaptureMessage }));

// SSE broadcast seam (BS#2621 / BS#2515): the mutation handlers push a liveFs
// `refetch` after commits the CDC insert/update bridges don't carry. Same mock
// shape as tests/unit/routes/internal.route.test.ts.
const mockBroadcast = jest.fn();
jest.mock('../../../apps/backend/utils/serverEvents', () => ({
  Topics: { liveFs: 'live-fs-topic' },
  FsEvents: { refetch: 'refetch' },
  serverEventsMgr: { broadcast: mockBroadcast },
}));

// Mock the service module
const mockGetEntriesByPage = jest.fn<() => Promise<unknown[]>>();
const mockGetEntryCount = jest.fn<() => Promise<number>>();
const mockGetEntriesByShow = jest.fn<() => Promise<unknown[]>>();
const mockGetEntriesByRange = jest.fn<() => Promise<unknown[]>>();
const mockGetNShows = jest.fn<() => Promise<unknown[]>>();
const mockGetShowMetadata = jest.fn<() => Promise<Record<string, unknown>>>();
// BS#2399: the archive walk (`previous_show_id` / `next_show_id`). Defaults to
// "no neighbours" so every getShowInfo test that isn't about the walk sees the
// ends-of-the-archive shape without arranging one.
const mockGetAdjacentShowIds = jest
  .fn<() => Promise<{ previous_show_id: number | null; next_show_id: number | null }>>()
  .mockResolvedValue({ previous_show_id: null, next_show_id: null });
const mockTransformToV2 = jest.fn((entry: unknown) => ({ ...(entry as Record<string, unknown>), v2: true }));
// BS#1607: the feed paths call attachUpcomingShows before projecting to V2.
// It's a no-op passthrough here (the enrichment logic is unit-tested in
// tests/unit/services/flowsheet.attachUpcomingShows.test.ts); returning the
// same array keeps these controller tests focused on the HTTP wiring.
const mockAttachUpcomingShows = jest.fn((entries: unknown[]) => Promise.resolve(entries));
// BS#1870: the same feed paths also call attachCriticReviews (batched
// critic-review attach, album-critic-reviews slice / ADR 0012), wired at the
// same 5 call sites as attachUpcomingShows. No-op passthrough for the same
// reason — the enrichment logic itself is unit-tested in
// tests/unit/services/flowsheet.attachCriticReviews.test.ts.
const mockAttachCriticReviews = jest.fn((entries: unknown[]) => Promise.resolve(entries));
const mockAddTrack = jest.fn<() => Promise<Record<string, unknown>>>();
const mockAddHourlyBreakpoint = jest.fn<() => Promise<{ entry: Record<string, unknown>; created: boolean }>>();
// Auto-create hour breakpoints: "nothing filled" default so every addEntry
// test not specifically about the fill behavior sees today's single-insert
// shape — and, since BS#2621, no fill-triggered refetch broadcast.
const mockFillMissingHourlyBreakpoints = jest.fn<() => Promise<number>>().mockResolvedValue(0);
const mockGetLatestShow = jest.fn<() => Promise<Record<string, unknown> | null>>();
const mockGetOnAir = jest.fn<() => Promise<Record<string, unknown> | null>>();
const mockGetRangeShowsByIds = jest.fn<(ids: number[]) => Promise<Record<string, unknown>[]>>();
const mockGetOnAirDJs = jest.fn<() => Promise<Array<{ id: string | null; dj_name: string | null }>>>();
const mockGetAlbumFromDB = jest.fn<() => Promise<Record<string, unknown>>>();
const mockResolveDjNameForShow = jest.fn<() => Promise<string | null>>();
const mockUpdateEntry = jest.fn<() => Promise<Record<string, unknown>>>();
const mockRemoveTrack = jest.fn<() => Promise<Record<string, unknown>>>();
const mockChangeOrder = jest.fn<() => Promise<Record<string, unknown>>>();
const mockStartShow = jest.fn<() => Promise<Record<string, unknown>>>();
const mockAddDJToShow = jest.fn<() => Promise<Record<string, unknown>>>();
const mockEndShow = jest.fn<() => Promise<Record<string, unknown>>>();
const mockServiceLeaveShow = jest.fn<() => Promise<Record<string, unknown>>>();
// BS#1861 (b): joinShow's belt-and-braces "newest entry is show_end" check.
// Defaults to the pre-existing behavior (show open per end_time) so every
// joinShow test not specifically about this guard is unaffected. Arm (c) has
// no mock here any more: BS#2405 narrowed it to `dj_id ===
// current_show.primary_dj_id`, a pure comparison on the fixture, and retired
// the `isDjAlreadyActiveOnShow` service read it used to make.
const mockIsLatestEntryShowEnd = jest.fn<() => Promise<boolean>>().mockResolvedValue(false);
// BS#2065: opportunistic end_time backfill under the (b) guard. Defaults to
// "closed nothing" so unrelated joinShow tests are unaffected.
const mockCloseShowFromTerminalShowEndMarker = jest.fn<() => Promise<number>>().mockResolvedValue(0);

jest.mock('../../../apps/backend/services/flowsheet.service', () => ({
  getEntriesByPage: mockGetEntriesByPage,
  getEntryCount: mockGetEntryCount,
  getEntriesByShow: mockGetEntriesByShow,
  getEntriesByRange: mockGetEntriesByRange,
  getNShows: mockGetNShows,
  getShowMetadata: mockGetShowMetadata,
  getAdjacentShowIds: mockGetAdjacentShowIds,
  transformToV2: mockTransformToV2,
  attachUpcomingShows: mockAttachUpcomingShows,
  attachCriticReviews: mockAttachCriticReviews,
  addTrack: mockAddTrack,
  findLibraryReleasesByText: jest.fn<() => Promise<number[]>>().mockResolvedValue([]),
  addHourlyBreakpoint: mockAddHourlyBreakpoint,
  fillMissingHourlyBreakpoints: mockFillMissingHourlyBreakpoints,
  getLatestShow: mockGetLatestShow,
  getOnAir: mockGetOnAir,
  getRangeShowsByIds: mockGetRangeShowsByIds,
  getOnAirDJs: mockGetOnAirDJs,
  getAlbumFromDB: mockGetAlbumFromDB,
  resolveDjNameForShow: mockResolveDjNameForShow,
  updateEntry: mockUpdateEntry,
  removeTrack: mockRemoveTrack,
  changeOrder: mockChangeOrder,
  startShow: mockStartShow,
  addDJToShow: mockAddDJToShow,
  endShow: mockEndShow,
  leaveShow: mockServiceLeaveShow,
  isLatestEntryShowEnd: mockIsLatestEntryShowEnd,
  closeShowFromTerminalShowEndMarker: mockCloseShowFromTerminalShowEndMarker,
}));

// The real `assertSpecialtyTaggable` runs, so the bad-`specialty_id` tables below exercise the production guard; only
// the public-ref read is stubbed, and the catalog lookup beneath the guard is the db mock's `.limit()` (see beforeEach).
jest.mock('../../../apps/backend/services/specialty-shows.service', () => ({
  ...jest.requireActual<Record<string, unknown>>('../../../apps/backend/services/specialty-shows.service'),
  getSpecialtyShowRef: jest.fn(),
}));

// flowsheet-projection is intentionally NOT mocked — the controller boundary
// runs the real allow-list projector so these tests observe the actual
// client-facing payload (BS#1513).

import {
  getEntries,
  getLatest,
  getShowInfo,
  getDJList,
  addEntry,
  updateEntry,
  deleteEntry,
  changeOrder,
  joinShow,
  leaveShow,
} from '../../../apps/backend/controllers/flowsheet.controller';
import { db } from '@wxyc/database';
import WxycError from '../../../apps/backend/utils/error';
import { nearestStationHour } from '../../../apps/backend/utils/breakpoint-generator';
import { INTERNAL_FLOWSHEET_COLUMNS, makeFullFlowsheetRow } from '../../fixtures/flowsheet-row.fixture';

// Helper to create mock Express req/res/next
const createMockReq = (query: Record<string, string> = {}): Partial<Request> => ({
  query,
});

const createMockRes = () => {
  const res: Partial<Response> = {};
  res.locals = {} as Response['locals'];
  res.status = jest.fn().mockReturnValue(res) as unknown as Response['status'];
  res.json = jest.fn().mockReturnValue(res) as unknown as Response['json'];
  res.send = jest.fn().mockReturnValue(res) as unknown as Response['send'];
  res.end = jest.fn().mockReturnValue(res) as unknown as Response['end'];
  return res;
};

const createMockEntry = (id: number) => ({
  id,
  show_id: 1,
  entry_type: 'track',
  play_order: id,
  add_time: new Date(),
});

describe('flowsheet.controller', () => {
  let mockNext: NextFunction;

  beforeEach(() => {
    jest.clearAllMocks();
    // The real `assertSpecialtyTaggable` finds every program taggable unless a test queues an empty catalog read.
    (db as unknown as { _chain: { limit: jest.Mock<() => Promise<unknown>> } })._chain.limit.mockResolvedValue([
      { id: 1 },
    ]);
    mockNext = jest.fn();
    // `clearAllMocks` clears calls but keeps implementations, so a default set
    // at declaration would leak the last test's override forward. Re-arming it
    // here gives every test the ordinary "the hour was not yet marked" outcome
    // and keeps per-test overrides local. Without it, any test that merely
    // posts a breakpoint to exercise something else (entry-type inference,
    // `callerMarksCurrentHour`) would destructure `undefined`.
    mockGetRangeShowsByIds.mockResolvedValue([]);
    mockAddHourlyBreakpoint.mockResolvedValue({
      entry: { id: 1, show_id: 1, entry_type: 'breakpoint', add_time: new Date() },
      created: true,
    });
  });

  describe('getEntries', () => {
    it('returns paginated entries with defaults (page=0, limit=30)', async () => {
      const entries = [createMockEntry(1), createMockEntry(2)];
      mockGetEntriesByPage.mockResolvedValue(entries);
      mockGetEntryCount.mockResolvedValue(2);
      mockGetOnAir.mockResolvedValue(null);

      const req = createMockReq();
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(mockGetEntriesByPage).toHaveBeenCalledWith(0, 30);
      expect(mockGetEntryCount).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        entries: entries.map((e) => ({ ...e, v2: true })),
        total: 2,
        page: 0,
        limit: 30,
        totalPages: 1,
        on_air: null,
        shows: [],
      });
    });

    // on_air (BS on-air-banner fix): the default paginated branch carries the
    // current on-air DJ so clients render the banner without scanning the
    // fetched entry window for a show_start marker. An OnAirInfo object means a
    // named DJ is live; JSON null means confirmed automation ("Auto DJ").
    it('includes on_air with the DJ name when a DJ is live', async () => {
      mockGetEntriesByPage.mockResolvedValue([createMockEntry(1)]);
      mockGetEntryCount.mockResolvedValue(1);
      mockGetOnAir.mockResolvedValue({ dj_name: 'DJ MONSTER', show_id: 9, show_name: null, specialty: null });

      const req = createMockReq();
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(mockGetOnAir).toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ on_air: { dj_name: 'DJ MONSTER', show_id: 9, show_name: null, specialty: null } })
      );
    });

    it('passes the open show id, title and specialty ref through for a tagged show', async () => {
      const on_air = {
        dj_name: 'DJ HOUNDSTOOTH',
        show_id: 41,
        show_name: 'Boom Hour',
        specialty: { id: 7, slug: 'sonic-boom', name: 'Sonic Boom' },
      };
      mockGetEntriesByPage.mockResolvedValue([createMockEntry(1)]);
      mockGetEntryCount.mockResolvedValue(1);
      mockGetOnAir.mockResolvedValue(on_air);

      const res = createMockRes();

      await getEntries(createMockReq() as Request, res as Response, mockNext);

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ on_air }));
    });

    it('sets on_air to null when the station is on automation', async () => {
      mockGetEntriesByPage.mockResolvedValue([createMockEntry(1)]);
      mockGetEntryCount.mockResolvedValue(1);
      mockGetOnAir.mockResolvedValue(null);

      const req = createMockReq();
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ on_air: null }));
    });

    // The banner is auxiliary: if getOnAirDJName rejects, the field is omitted
    // (clients decode absent → unknown → hide banner) and the playlist read still
    // succeeds — a banner-query failure must not 500 the whole endpoint.
    it('omits on_air and still returns the playlist when getOnAirDJName throws', async () => {
      const entries = [createMockEntry(1), createMockEntry(2)];
      mockGetEntriesByPage.mockResolvedValue(entries);
      mockGetEntryCount.mockResolvedValue(2);
      mockGetOnAir.mockRejectedValue(new Error('shows lookup failed'));

      const req = createMockReq();
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(200);
      const body = (res.json as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
      expect(body).not.toHaveProperty('on_air');
      expect(body).toMatchObject({ total: 2, page: 0, limit: 30, totalPages: 1 });
      expect(mockNext).not.toHaveBeenCalled();
      // the failure is reported, not silently swallowed
      expect(mockCaptureException).toHaveBeenCalled();
    });

    // BS#3461: the default branch carries `shows`, the FlowsheetRangeShow rows for the page's distinct show_ids plus
    // the open show, from ONE batched read so a client can draw per-show headers without a second request.
    describe('shows (BS#3461)', () => {
      const rangeShow = (id: number, specialty: Record<string, unknown> | null) => ({
        id,
        show_name: specialty ? 'Boom Hour' : null,
        dj_name: 'DJ HOUNDSTOOTH',
        specialty_id: specialty ? 7 : null,
        specialty,
        start_time: new Date('2026-10-01T04:00:00Z'),
        end_time: null,
      });
      const tagged = { id: 7, slug: 'sonic-boom', name: 'Sonic Boom', short_name: 'Sonic Boom', logs_playcuts: true };
      const entryIn = (id: number, show_id: number) => ({ ...createMockEntry(id), show_id });
      const idsRead = () => [...mockGetRangeShowsByIds.mock.calls[0][0]].sort((a, b) => a - b);

      it('reads each referenced show once and returns the rows, tagged and freeform alike', async () => {
        mockGetEntriesByPage.mockResolvedValue([entryIn(1, 3), entryIn(2, 3), entryIn(3, 4)]);
        mockGetEntryCount.mockResolvedValue(3);
        mockGetOnAir.mockResolvedValue(null);
        const rows = [rangeShow(3, tagged), rangeShow(4, null)];
        mockGetRangeShowsByIds.mockResolvedValue(rows);
        const res = createMockRes();

        await getEntries(createMockReq() as Request, res as Response, mockNext);

        expect(mockGetRangeShowsByIds).toHaveBeenCalledTimes(1);
        expect(idsRead()).toEqual([3, 4]);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ shows: rows }));
      });

      it('adds the open show to the read, deduplicated, when none of its rows is on the page', async () => {
        mockGetEntriesByPage.mockResolvedValue([entryIn(1, 3), entryIn(2, 4)]);
        mockGetEntryCount.mockResolvedValue(2);
        mockGetOnAir.mockResolvedValue({ dj_name: 'DJ HOUNDSTOOTH', show_id: 9, show_name: null, specialty: null });

        await getEntries(createMockReq() as Request, createMockRes() as Response, mockNext);
        expect(idsRead()).toEqual([3, 4, 9]);

        mockGetRangeShowsByIds.mockClear();
        mockGetOnAir.mockResolvedValue({ dj_name: 'DJ HOUNDSTOOTH', show_id: 4, show_name: null, specialty: null });

        await getEntries(createMockReq() as Request, createMockRes() as Response, mockNext);
        expect(idsRead()).toEqual([3, 4]);
      });

      it('reads only the page shows when on_air is absent because its lookup failed', async () => {
        mockGetEntriesByPage.mockResolvedValue([entryIn(1, 3)]);
        mockGetEntryCount.mockResolvedValue(1);
        mockGetOnAir.mockRejectedValue(new Error('shows lookup failed'));

        await getEntries(createMockReq() as Request, createMockRes() as Response, mockNext);

        expect(idsRead()).toEqual([3]);
      });

      it('skips the read and returns an empty shows array when there is nothing to resolve', async () => {
        mockGetEntriesByPage.mockResolvedValue([]);
        mockGetEntryCount.mockResolvedValue(0);
        mockGetOnAir.mockResolvedValue(null);
        const res = createMockRes();

        await getEntries(createMockReq() as Request, res as Response, mockNext);

        expect(mockGetRangeShowsByIds).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ shows: [] }));
      });

      it('omits shows, still returns entries, and reports the error when the read throws', async () => {
        mockGetEntriesByPage.mockResolvedValue([entryIn(1, 3)]);
        mockGetEntryCount.mockResolvedValue(1);
        mockGetOnAir.mockResolvedValue(null);
        mockGetRangeShowsByIds.mockRejectedValue(new Error('shows read failed'));
        const res = createMockRes();

        await getEntries(createMockReq() as Request, res as Response, mockNext);

        expect(res.status).toHaveBeenCalledWith(200);
        const body = (res.json as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
        expect(body).not.toHaveProperty('shows');
        expect(body.entries).toHaveLength(1);
        expect(mockCaptureException).toHaveBeenCalled();
        expect(mockNext).not.toHaveBeenCalled();
      });
    });

    // on_air rides only on the default paginated branch (the branch the iOS app
    // polls). The shows_limit branch returns a bare array, so it must neither
    // compute nor emit on_air — locking in that "default branch only" decision.
    it('does not compute on_air on the shows_limit branch', async () => {
      mockGetNShows.mockResolvedValue([{ id: 1 }]);
      mockGetEntriesByShow.mockResolvedValue([createMockEntry(1)]);

      const req = createMockReq({ shows_limit: '1' });
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(mockGetOnAir).not.toHaveBeenCalled();
      const body = (res.json as jest.Mock).mock.calls[0][0];
      expect(Array.isArray(body)).toBe(true);
    });

    // BS#1870: the shows_limit branch is one of the 5 attachCriticReviews
    // call sites (mirrors attachUpcomingShows's BS#1607 wiring).
    it('attaches critic reviews on the shows_limit branch', async () => {
      const entries = [createMockEntry(1)];
      mockGetNShows.mockResolvedValue([{ id: 1 }]);
      mockGetEntriesByShow.mockResolvedValue(entries);

      const req = createMockReq({ shows_limit: '1' });
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(mockAttachCriticReviews).toHaveBeenCalledWith(entries);
    });

    // Sentry BACKEND-SERVICE-2T / BS#1864: the shows_limit branch shares the
    // same unguarded `.map(transformToV2)` shape as the other getEntries
    // branches — the shared projectEntriesV2 guard drops the nullish slot and
    // captures the anomaly rather than 500ing or silently swallowing it.
    it('omits a nullish entry from the shows_limit projected array and captures the anomaly', async () => {
      const validEntry = createMockEntry(1);
      mockGetNShows.mockResolvedValue([{ id: 1 }]);
      mockGetEntriesByShow.mockResolvedValue([validEntry, undefined] as unknown[]);

      const req = createMockReq({ shows_limit: '1' });
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([{ ...validEntry, v2: true }]);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    });

    // BS#1110: non-numeric start_id/end_id used to flow straight into
    // parseInt arithmetic (yielding NaN), pass the MAX_ITEMS check, and blow up
    // downstream as a Postgres "invalid input syntax for type integer: NaN"
    // 500. These must 400 with a message naming the bad parameter instead.
    describe('range mode validation (BS#1110)', () => {
      it('rejects a non-numeric start_id with 400 naming start_id', async () => {
        const req = createMockReq({ start_id: 'abc', end_id: '150' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(
          'start_id must be a valid integer'
        );
        expect(mockGetEntriesByRange).not.toHaveBeenCalled();
      });

      it('rejects a non-numeric end_id with 400 naming end_id', async () => {
        const req = createMockReq({ start_id: '100', end_id: 'def' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(
          'end_id must be a valid integer'
        );
        expect(mockGetEntriesByRange).not.toHaveBeenCalled();
      });

      it('rejects when both start_id and end_id are non-numeric', async () => {
        const req = createMockReq({ start_id: 'abc', end_id: 'def' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toBeInstanceOf(WxycError);
        expect(mockGetEntriesByRange).not.toHaveBeenCalled();
      });

      it('rejects end_id < start_id with 400', async () => {
        const req = createMockReq({ start_id: '100', end_id: '50' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(
          'end_id must not be less than start_id'
        );
        expect(mockGetEntriesByRange).not.toHaveBeenCalled();
      });

      it('accepts a valid numeric range', async () => {
        mockGetEntriesByRange.mockResolvedValue([createMockEntry(100)]);

        const req = createMockReq({ start_id: '100', end_id: '105' });
        const res = createMockRes();

        await getEntries(req as Request, res as Response, mockNext);

        expect(mockGetEntriesByRange).toHaveBeenCalledWith(100, 105);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      // BS#1870: the range branch is one of the 5 attachCriticReviews call sites.
      it('attaches critic reviews on the range branch', async () => {
        const entries = [createMockEntry(100)];
        mockGetEntriesByRange.mockResolvedValue(entries);

        const req = createMockReq({ start_id: '100', end_id: '105' });
        const res = createMockRes();

        await getEntries(req as Request, res as Response, mockNext);

        expect(mockAttachCriticReviews).toHaveBeenCalledWith(entries);
      });

      // Sentry BACKEND-SERVICE-2T / BS#1864: the range branch shares the same
      // unguarded `.map(transformToV2)` shape as the default branch — the
      // shared projectEntriesV2 guard drops the nullish slot and captures it.
      it('omits a nullish entry from the range-mode projected array and captures the anomaly', async () => {
        const validEntry = createMockEntry(100);
        mockGetEntriesByRange.mockResolvedValue([validEntry, undefined] as unknown[]);

        const req = createMockReq({ start_id: '100', end_id: '105' });
        const res = createMockRes();

        await getEntries(req as Request, res as Response, mockNext);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith([{ ...validEntry, v2: true }]);
        expect(mockCaptureException).toHaveBeenCalledTimes(1);
      });
    });

    // BS#1800 (follow-up to BS#1110 / PR #1788): start_id/end_id values that
    // parse as valid JS integers but exceed the flowsheet.id int4 column's
    // range used to sail past the Number.isInteger guard and reach Postgres,
    // which raised "value out of range for type integer" as an unhandled 500.
    // These must 400 with a message naming the bad parameter, same as the
    // NaN case above.
    describe('range mode int4-bounds validation (BS#1800)', () => {
      it('rejects a start_id above INT4_MAX with 400 naming start_id', async () => {
        const req = createMockReq({ start_id: '2200000000', end_id: '2200000100' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(
          'start_id must be within the valid integer range'
        );
        expect(mockGetEntriesByRange).not.toHaveBeenCalled();
      });

      it('rejects an end_id above INT4_MAX with 400 naming end_id', async () => {
        const req = createMockReq({ start_id: '100', end_id: '2200000100' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(
          'end_id must be within the valid integer range'
        );
        expect(mockGetEntriesByRange).not.toHaveBeenCalled();
      });

      it('rejects a negative start_id with 400', async () => {
        const req = createMockReq({ start_id: '-1', end_id: '105' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(
          'start_id must be within the valid integer range'
        );
        expect(mockGetEntriesByRange).not.toHaveBeenCalled();
      });

      it('rejects a negative end_id with 400', async () => {
        const req = createMockReq({ start_id: '100', end_id: '-5' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(
          'end_id must be within the valid integer range'
        );
        expect(mockGetEntriesByRange).not.toHaveBeenCalled();
      });

      it('rejects with a WxycError (400) rather than throwing an unhandled error', async () => {
        const req = createMockReq({ start_id: '2200000000', end_id: '2200000100' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toBeInstanceOf(WxycError);
        expect(mockGetEntriesByRange).not.toHaveBeenCalled();
      });

      it('still accepts a normal in-range request (no regression)', async () => {
        mockGetEntriesByRange.mockResolvedValue([createMockEntry(100)]);

        const req = createMockReq({ start_id: '100', end_id: '105' });
        const res = createMockRes();

        await getEntries(req as Request, res as Response, mockNext);

        expect(mockGetEntriesByRange).toHaveBeenCalledWith(100, 105);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('accepts start_id/end_id exactly at INT4_MAX and 0 boundaries', async () => {
        mockGetEntriesByRange.mockResolvedValue([createMockEntry(0)]);

        const req = createMockReq({ start_id: '0', end_id: '5' });
        const res = createMockRes();

        await getEntries(req as Request, res as Response, mockNext);

        expect(mockGetEntriesByRange).toHaveBeenCalledWith(0, 5);
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    it('calculates offset from page and limit', async () => {
      mockGetEntriesByPage.mockResolvedValue([]);
      mockGetEntryCount.mockResolvedValue(100);

      const req = createMockReq({ page: '3', limit: '10' });
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(mockGetEntriesByPage).toHaveBeenCalledWith(30, 10);
    });

    it('calculates totalPages correctly', async () => {
      mockGetEntriesByPage.mockResolvedValue([]);
      mockGetEntryCount.mockResolvedValue(25);

      const req = createMockReq({ limit: '10' });
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ totalPages: 3 }));
    });

    it('returns totalPages=0 when no entries exist', async () => {
      mockGetEntriesByPage.mockResolvedValue([]);
      mockGetEntryCount.mockResolvedValue(0);

      const req = createMockReq();
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ entries: [], total: 0, totalPages: 0 }));
    });

    it('transforms each entry through transformToV2', async () => {
      const entries = [createMockEntry(1), createMockEntry(2), createMockEntry(3)];
      mockGetEntriesByPage.mockResolvedValue(entries);
      mockGetEntryCount.mockResolvedValue(3);

      const req = createMockReq();
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(mockTransformToV2).toHaveBeenCalledTimes(3);
      expect(mockTransformToV2).toHaveBeenCalledWith(entries[0], 0, entries);
      expect(mockTransformToV2).toHaveBeenCalledWith(entries[1], 1, entries);
      expect(mockTransformToV2).toHaveBeenCalledWith(entries[2], 2, entries);
    });

    // BS#1870: the default paginated branch (the one the iOS app polls) must
    // attach critic reviews alongside upcoming shows before projecting to V2.
    it('attaches critic reviews before projecting to V2', async () => {
      const entries = [createMockEntry(1)];
      mockGetEntriesByPage.mockResolvedValue(entries);
      mockGetEntryCount.mockResolvedValue(1);
      mockGetOnAir.mockResolvedValue(null);

      const req = createMockReq();
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(mockAttachCriticReviews).toHaveBeenCalledWith(entries);
    });

    // Sentry BACKEND-SERVICE-2T / BS#1864: this is the higher-traffic branch
    // (dj-site's 60s poll + the iOS app) that shares the same unguarded
    // `.map(transformToV2)` deref as getLatest. A nullish element must be
    // dropped from the projected array rather than throwing; the shared
    // projectEntriesV2 guard captures the anomaly so the drop isn't silent.
    it('omits a nullish entry from the projected entries array and captures the anomaly', async () => {
      const validEntry = createMockEntry(1);
      const entries = [validEntry, undefined] as unknown[];
      mockGetEntriesByPage.mockResolvedValue(entries);
      mockGetEntryCount.mockResolvedValue(2);
      mockGetOnAir.mockResolvedValue(null);

      const req = createMockReq();
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(200);
      const body = (res.json as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
      expect(body.entries).toEqual([{ ...validEntry, v2: true }]);
      expect(mockTransformToV2).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    });

    // A dense page (the normal case) must NOT emit the BS#1864 anomaly signal —
    // otherwise the capture is noise and can't be alerted on.
    it('does not capture when the page has no nullish entries', async () => {
      const entries = [createMockEntry(1), createMockEntry(2)];
      mockGetEntriesByPage.mockResolvedValue(entries);
      mockGetEntryCount.mockResolvedValue(2);
      mockGetOnAir.mockResolvedValue(null);

      const req = createMockReq();
      const res = createMockRes();

      await getEntries(req as Request, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    describe('validation', () => {
      it.each([
        ['abc', 'limit must be a positive number'],
        ['0', 'limit must be a positive number'],
        ['-1', 'limit must be a positive number'],
      ])('rejects limit=%s with WxycError', async (limit, expectedMessage) => {
        const req = createMockReq({ limit });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(expectedMessage);
        expect(mockGetEntriesByPage).not.toHaveBeenCalled();
      });

      it('rejects limit exceeding MAX_ITEMS (200)', async () => {
        const req = createMockReq({ limit: '201' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(
          'Requested too many entries'
        );
      });

      it('accepts limit=200 (exactly MAX_ITEMS)', async () => {
        mockGetEntriesByPage.mockResolvedValue([]);
        mockGetEntryCount.mockResolvedValue(0);

        const req = createMockReq({ limit: '200' });
        const res = createMockRes();

        await getEntries(req as Request, res as Response, mockNext);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(mockGetEntriesByPage).toHaveBeenCalledWith(0, 200);
      });

      it.each([
        ['abc', 'page must be a non-negative number'],
        ['-1', 'page must be a non-negative number'],
      ])('rejects page=%s with WxycError', async (page, expectedMessage) => {
        const req = createMockReq({ page });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(expectedMessage);
        expect(mockGetEntriesByPage).not.toHaveBeenCalled();
      });

      it('accepts page=0', async () => {
        mockGetEntriesByPage.mockResolvedValue([]);
        mockGetEntryCount.mockResolvedValue(0);

        const req = createMockReq({ page: '0' });
        const res = createMockRes();

        await getEntries(req as Request, res as Response, mockNext);

        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    // BS#1960: `getEntriesByPage`'s deferred-join rewrite fixed the deep-OFFSET
    // 500 (Postgres was paying the 3-LEFT-JOIN cost for every discarded row,
    // ~11ms/row, hitting the 5s statement_timeout past an offset of ~450-500).
    // This guard is a separate cost/DoS ceiling on top of that fix — see
    // MAX_OFFSET in flowsheet.controller.ts — so an absurd page*limit fails
    // fast with a 400 instead of ever reaching the query. BS#2133 lowered
    // MAX_OFFSET from 50,000 to 20,000 (measured cache cliff between 20,000
    // and 30,000 once getEntriesByPage's ORDER BY changed to
    // `add_time DESC, id DESC` — see that constant's comment).
    describe('deep-offset guard (BS#1960)', () => {
      it('rejects an offset (page * limit) exceeding MAX_OFFSET with 400', async () => {
        // page 201 * limit 100 = offset 20,100 > MAX_OFFSET (20,000).
        const req = createMockReq({ page: '201', limit: '100' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(
          'Requested page depth too large'
        );
        expect(mockGetEntriesByPage).not.toHaveBeenCalled();
      });

      it('rejects with a WxycError (400), not an unhandled error', async () => {
        const req = createMockReq({ page: '201', limit: '100' });
        const res = createMockRes();

        await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toBeInstanceOf(WxycError);
      });

      it('accepts an offset exactly at MAX_OFFSET (page 200 * limit 100 = 20,000)', async () => {
        mockGetEntriesByPage.mockResolvedValue([]);
        mockGetEntryCount.mockResolvedValue(0);
        mockGetOnAir.mockResolvedValue(null);

        const req = createMockReq({ page: '200', limit: '100' });
        const res = createMockRes();

        await getEntries(req as Request, res as Response, mockNext);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(mockGetEntriesByPage).toHaveBeenCalledWith(20000, 100);
      });

      // The acceptance floor this cap must clear: a UI paginator walking to
      // page 50 at the default-ish limit=100 (offset 5,000) must stay green.
      it('accepts page=50&limit=100 (offset 5,000) — the deep-paging acceptance case', async () => {
        const entries = [createMockEntry(1)];
        mockGetEntriesByPage.mockResolvedValue(entries);
        mockGetEntryCount.mockResolvedValue(10000);
        mockGetOnAir.mockResolvedValue(null);

        const req = createMockReq({ page: '50', limit: '100' });
        const res = createMockRes();

        await getEntries(req as Request, res as Response, mockNext);

        expect(mockGetEntriesByPage).toHaveBeenCalledWith(5000, 100);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ entries: entries.map((e) => ({ ...e, v2: true })), page: 50, limit: 100 })
        );
      });
    });

    it('rejects with error on service failure', async () => {
      const error = new Error('DB connection failed');
      mockGetEntriesByPage.mockRejectedValue(error);

      const req = createMockReq();
      const res = createMockRes();

      await expect(getEntries(req as Request, res as Response, mockNext)).rejects.toThrow(error);
    });
  });

  describe('getLatest', () => {
    it('returns the latest entry transformed to V2', async () => {
      const entry = createMockEntry(42);
      mockGetEntriesByPage.mockResolvedValue([entry]);

      const req = createMockReq();
      const res = createMockRes();

      await getLatest(req as Request, res as Response, mockNext);

      expect(mockGetEntriesByPage).toHaveBeenCalledWith(0, 1);
      expect(mockTransformToV2).toHaveBeenCalledWith(entry);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ ...entry, v2: true });
      // BS#1870: getLatest is one of the 5 attachCriticReviews call sites.
      expect(mockAttachCriticReviews).toHaveBeenCalledWith([entry]);
    });

    it('returns 204 with no body when no entries exist', async () => {
      mockGetEntriesByPage.mockResolvedValue([]);

      const req = createMockReq();
      const res = createMockRes();

      await getLatest(req as Request, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.end).toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
      expect(mockTransformToV2).not.toHaveBeenCalled();
      // An ordinary empty flowsheet is not an anomaly — it must not emit the
      // BS#1864 signal, or the capture becomes un-alertable noise.
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    // Sentry BACKEND-SERVICE-2T / BS#1864: a transient nullish entries[0] must
    // degrade to the same 204 the empty-array case already returns, rather
    // than throwing inside transformToV2's unguarded `.entry_type` deref — but
    // unlike the genuinely-empty case above, the nullish head IS an anomaly and
    // is captured so it doesn't hide behind the 204.
    it('returns 204 without throwing when entries[0] is nullish, and captures the anomaly', async () => {
      mockGetEntriesByPage.mockResolvedValue([undefined] as unknown[]);

      const req = createMockReq();
      const res = createMockRes();

      await getLatest(req as Request, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.end).toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
      expect(mockTransformToV2).not.toHaveBeenCalled();
      expect(mockAttachUpcomingShows).not.toHaveBeenCalled();
      expect(mockAttachCriticReviews).not.toHaveBeenCalled();
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    });

    it('rejects with error on service failure', async () => {
      const error = new Error('DB timeout');
      mockGetEntriesByPage.mockRejectedValue(error);

      const req = createMockReq();
      const res = createMockRes();

      await expect(getLatest(req as Request, res as Response, mockNext)).rejects.toThrow(error);
    });
  });

  describe('getDJList (GET /flowsheet/djs-on-air)', () => {
    it('responds 200 with the on-air DJ list from getOnAirDJs (a legacy DJ carries a null id)', async () => {
      const djs = [{ id: null, dj_name: 'DJ MONSTER' }];
      mockGetOnAirDJs.mockResolvedValue(djs);

      const req = createMockReq();
      const res = createMockRes();

      await getDJList(req as Request, res as Response, mockNext);

      expect(mockGetOnAirDJs).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(djs);
    });

    it('responds 200 with an empty array when off air', async () => {
      mockGetOnAirDJs.mockResolvedValue([]);

      const req = createMockReq();
      const res = createMockRes();

      await getDJList(req as Request, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
    });
  });

  describe('getShowInfo', () => {
    const SHOW_START_TIME = new Date('2026-09-07T10:00:00.000Z');
    const mockShowMetadata = {
      id: 1,
      start_time: SHOW_START_TIME,
      specialty_show_name: '',
      show_djs: [{ id: '1', dj_name: 'DJ Test' }],
    };
    /** The ends-of-the-archive default every test below inherits. */
    const noNeighbours = { previous_show_id: null, next_show_id: null };

    it('returns show metadata with V2-transformed entries', async () => {
      const entries = [createMockEntry(1), createMockEntry(2)];
      mockGetShowMetadata.mockResolvedValue(mockShowMetadata);
      mockGetEntriesByShow.mockResolvedValue(entries);

      const req = createMockReq({ show_id: '1' });
      const res = createMockRes();

      await getShowInfo(req as Request, res as Response, mockNext);

      expect(mockGetShowMetadata).toHaveBeenCalledWith(1);
      expect(mockGetEntriesByShow).toHaveBeenCalledWith(1);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        ...mockShowMetadata,
        ...noNeighbours,
        entries: entries.map((e) => ({ ...e, v2: true })),
      });
      // BS#1870: getShowInfo is one of the 5 attachCriticReviews call sites.
      expect(mockAttachCriticReviews).toHaveBeenCalledWith(entries);
    });

    // Sentry BACKEND-SERVICE-2T / BS#1864: getShowInfo shares the same
    // unguarded `.map(transformToV2)` shape as getEntries — the shared
    // projectEntriesV2 guard drops the nullish slot and captures the anomaly.
    it('omits a nullish entry from the projected entries array and captures the anomaly', async () => {
      const validEntry = createMockEntry(1);
      mockGetShowMetadata.mockResolvedValue(mockShowMetadata);
      mockGetEntriesByShow.mockResolvedValue([validEntry, undefined] as unknown[]);

      const req = createMockReq({ show_id: '1' });
      const res = createMockRes();

      await getShowInfo(req as Request, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        ...mockShowMetadata,
        ...noNeighbours,
        entries: [{ ...validEntry, v2: true }],
      });
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    });

    it('fetches show metadata and entries in parallel', async () => {
      const callOrder: string[] = [];
      mockGetShowMetadata.mockImplementation(() => {
        callOrder.push('metadata');
        return mockShowMetadata;
      });
      mockGetEntriesByShow.mockImplementation(() => {
        callOrder.push('entries');
        return [];
      });

      const req = createMockReq({ show_id: '1' });
      const res = createMockRes();

      await getShowInfo(req as Request, res as Response, mockNext);

      // Both should be called (Promise.all)
      expect(mockGetShowMetadata).toHaveBeenCalledWith(1);
      expect(mockGetEntriesByShow).toHaveBeenCalledWith(1);
    });

    // BS#2399. dj-site#1394's archive walk: the show view renders
    // "<< Previous Show" / "Next Show >>" straight off these two fields, so
    // they ride the same response as the entries rather than costing a second
    // round trip from the browser.
    it('carries the neighbouring show ids alongside the metadata', async () => {
      mockGetShowMetadata.mockResolvedValue(mockShowMetadata);
      mockGetEntriesByShow.mockResolvedValue([]);
      mockGetAdjacentShowIds.mockResolvedValue({ previous_show_id: 41, next_show_id: 43 });

      const req = createMockReq({ show_id: '1' });
      const res = createMockRes();

      await getShowInfo(req as Request, res as Response, mockNext);

      // Only the id: the pivot instant is read inside the statement, because a
      // JS-bound `start_time` truncates Postgres's microseconds and makes the
      // show its own "next".
      expect(mockGetAdjacentShowIds).toHaveBeenCalledWith(1);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ previous_show_id: 41, next_show_id: 43 }));
    });

    it.each([
      ['the oldest show', { previous_show_id: null, next_show_id: 2 }],
      ['the newest show', { previous_show_id: 72892, next_show_id: null }],
    ])('publishes a null neighbour at %s rather than a sentinel id', async (_end, neighbours) => {
      // tubafrenzy's `.orElse(0)` sent the oldest show's "Previous" link to
      // `radioShowID=0`, which threw. A null is the only thing a client can
      // render as a disabled control.
      mockGetShowMetadata.mockResolvedValue(mockShowMetadata);
      mockGetEntriesByShow.mockResolvedValue([]);
      mockGetAdjacentShowIds.mockResolvedValue(neighbours);

      const req = createMockReq({ show_id: '1' });
      const res = createMockRes();

      await getShowInfo(req as Request, res as Response, mockNext);

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining(neighbours));
    });

    it('does not walk the archive for a show that does not exist', async () => {
      // The walk needs the show's own `start_time` as its pivot, so it can only
      // run behind the 404 guard.
      mockGetShowMetadata.mockResolvedValue(undefined);
      mockGetEntriesByShow.mockResolvedValue([]);

      const req = createMockReq({ show_id: '999999999' });
      const res = createMockRes();

      await expect(getShowInfo(req as Request, res as Response, mockNext)).rejects.toThrow(WxycError);
      expect(mockGetAdjacentShowIds).not.toHaveBeenCalled();
    });

    it.each([['abc'], [undefined]])('throws WxycError for invalid show_id=%s', async (show_id) => {
      const query = show_id !== undefined ? { show_id } : {};
      const req = createMockReq(query);
      const res = createMockRes();

      await expect(getShowInfo(req as Request, res as Response, mockNext)).rejects.toThrow(
        'Missing or invalid show_id parameter'
      );
      expect(mockGetShowMetadata).not.toHaveBeenCalled();
      expect(mockGetEntriesByShow).not.toHaveBeenCalled();
    });

    it('throws 404 WxycError when getShowMetadata resolves undefined (unknown show_id)', async () => {
      mockGetShowMetadata.mockResolvedValue(undefined);
      mockGetEntriesByShow.mockResolvedValue([]);

      const req = createMockReq({ show_id: '999999999' });
      const res = createMockRes();

      await expect(getShowInfo(req as Request, res as Response, mockNext)).rejects.toThrow(WxycError);
      await expect(getShowInfo(req as Request, res as Response, mockNext)).rejects.toMatchObject({
        statusCode: 404,
      });
      expect(res.json).not.toHaveBeenCalled();
    });

    it('rejects with error on service failure', async () => {
      const error = new Error('Show not found');
      mockGetShowMetadata.mockRejectedValue(error);

      const req = createMockReq({ show_id: '1' });
      const res = createMockRes();

      await expect(getShowInfo(req as Request, res as Response, mockNext)).rejects.toThrow(error);
    });
  });

  describe('addEntry', () => {
    const activeShow = { id: 42, end_time: null };

    const createMockBodyReq = (body: Record<string, unknown>): Partial<Request> => ({
      body,
    });

    beforeEach(() => {
      mockGetLatestShow.mockResolvedValue(activeShow);
    });

    it.each([
      ['Talkset', undefined, 'talkset'],
      ['Talkset - DJ Speaking', undefined, 'talkset'],
      ['Breakpoint', undefined, 'breakpoint'],
      ['Breakpoint: Station ID', undefined, 'breakpoint'],
      ['PSA announcement', undefined, 'message'],
      ['Talkset', 'talkset', 'talkset'],
    ])('sets entry_type for message="%s", explicit=%s -> %s', async (message, entryType, expectedType) => {
      const completedEntry = {
        id: 1,
        show_id: activeShow.id,
        entry_type: expectedType,
        message,
        play_order: 1,
        add_time: new Date(),
      };
      mockAddTrack.mockResolvedValue(completedEntry);
      mockAddHourlyBreakpoint.mockResolvedValue({ entry: completedEntry, created: true });
      // A breakpoint claims an hour, so it routes through `addHourlyBreakpoint`
      // (BS#2569) while every other marker type keeps `addTrack`. The
      // inference under test here is identical either way — assert against
      // whichever writer the resolved type implies.
      const writer = expectedType === 'breakpoint' ? mockAddHourlyBreakpoint : mockAddTrack;

      const body: Record<string, unknown> = { message };
      if (entryType !== undefined) body.entry_type = entryType;
      const req = createMockBodyReq(body);
      const res = createMockRes();

      await addEntry(req as Request, res as Response, mockNext);

      expect(writer).toHaveBeenCalledWith(
        expect.objectContaining({
          entry_type: expectedType,
          message,
          show_id: activeShow.id,
        })
      );
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(completedEntry);
    });

    it('explicit entry_type takes precedence over message content inference', async () => {
      const message = 'Breakpoint: Station ID';
      const completedEntry = {
        id: 1,
        show_id: activeShow.id,
        entry_type: 'talkset',
        message,
        play_order: 1,
        add_time: new Date(),
      };
      mockAddTrack.mockResolvedValue(completedEntry);

      const req = createMockBodyReq({ message, entry_type: 'talkset' });
      const res = createMockRes();

      await addEntry(req as Request, res as Response, mockNext);

      expect(mockAddTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          entry_type: 'talkset',
          message,
          show_id: activeShow.id,
        })
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('falls through to free-form path when album_id is explicitly null (BS#933)', async () => {
      // BS#689 made the rotation dropdown LEFT JOIN library so unlinked
      // rotation rows (album_id IS NULL) become selectable; their dropdown
      // entries carry a NULL id. dj-site dispatches `album_id: null` along
      // with the rotation snapshot fields (artist_name / album_title /
      // record_label). Before the fix, the controller branched on
      // `body.album_id !== undefined` — `null !== undefined` was true, so
      // it called getAlbumFromDB(null), which returned undefined, and the
      // next line TypeErrored when it tried to set record_label on it.
      // The fix flips the predicate to `!= null` so null falls through to
      // the snapshot-fields branch.
      const completedEntry = {
        id: 3,
        show_id: activeShow.id,
        artist_name: 'Coupé Cloué',
        album_title: 'Maintenant ou Jamais',
        track_title: 'Manman',
        record_label: 'Mini Records',
        album_id: null,
        rotation_id: 99,
        play_order: 3,
        add_time: new Date(),
      };
      mockAddTrack.mockResolvedValue(completedEntry);

      const req = createMockBodyReq({
        artist_name: 'Coupé Cloué',
        album_title: 'Maintenant ou Jamais',
        track_title: 'Manman',
        record_label: 'Mini Records',
        album_id: null,
        rotation_id: 99,
      });
      const res = createMockRes();

      await addEntry(req as Request, res as Response, mockNext);

      // getAlbumFromDB must not be invoked — null album_id is not a library lookup.
      expect(mockGetAlbumFromDB).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(201);
      expect(mockAddTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          artist_name: 'Coupé Cloué',
          album_title: 'Maintenant ou Jamais',
          track_title: 'Manman',
          record_label: 'Mini Records',
          album_id: null,
          rotation_id: 99,
          show_id: activeShow.id,
        })
      );
    });

    it('degrades to snapshot-fields insert when a positive album_id is not found in library (BS#1680)', async () => {
      // BS#933 narrowed the lookup-branch predicate from `!== undefined` to
      // `!= null`, fixing the explicit-null case. A positive `album_id` that
      // doesn't match any `library.id` (deleted between dj-site picker fetch
      // and POST, or rotation→library FK desync) still slipped through and
      // produced a bare TypeError on the next line — captured as a 500 with
      // no Sentry exception, the signal at the root of BS#1271's POST
      // /flowsheet internal_error bursts. BS#1271 turned that into a clean
      // 404, but rejecting the whole entry was the wrong disposition: library
      // linkage is an enrichment annotation, not a precondition for
      // recording the play. BS#1680 flips the disposition — the entry is
      // still inserted, with the request's own snapshot fields and
      // album_id: null, and a Sentry warning records the desync.
      // Mock the not-found case explicitly: real `getAlbumFromDB` returns
      // `undefined` on no match (see library.service.test.ts:1759).
      mockGetAlbumFromDB.mockResolvedValue(undefined);

      const completedEntry = {
        id: 5,
        show_id: activeShow.id,
        artist_name: 'Chuquimamani-Condori',
        album_title: 'Edits',
        track_title: 'Crispy Duck',
        record_label: 'Duophonic',
        album_id: null,
        play_order: 5,
        add_time: new Date(),
      };
      mockAddTrack.mockResolvedValue(completedEntry);

      const req = createMockBodyReq({
        album_id: 9999,
        artist_name: 'Chuquimamani-Condori',
        album_title: 'Edits',
        track_title: 'Crispy Duck',
        record_label: 'Duophonic',
      });
      const res = createMockRes();

      await addEntry(req as Request, res as Response, mockNext);

      expect(mockGetAlbumFromDB).toHaveBeenCalledWith(9999);
      // The write must still happen, with album_id nulled out rather than
      // the not-found id propagating.
      expect(mockAddTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          artist_name: 'Chuquimamani-Condori',
          album_title: 'Edits',
          track_title: 'Crispy Duck',
          record_label: 'Duophonic',
          album_id: null,
          show_id: activeShow.id,
        })
      );
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(completedEntry);

      // The desync must stay visible for data-hygiene follow-up even though
      // the request itself succeeds.
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        expect.stringContaining('not found in library'),
        expect.objectContaining({
          level: 'warning',
          tags: expect.objectContaining({ tool: 'flowsheet' }),
          extra: expect.objectContaining({ album_id: 9999, show_id: activeShow.id }),
        })
      );
    });

    it('returns 400 when album lookup misses and required snapshot fields are also missing', async () => {
      // The snapshot-fields fallback still needs artist_name/album_title to
      // write a meaningful row; a malformed request that omits both (bypassing
      // the FSEntryRequestBody type contract) must fail cleanly rather than
      // attempt an insert with undefined columns.
      mockGetAlbumFromDB.mockResolvedValue(undefined);

      const req = createMockBodyReq({
        album_id: 9999,
        track_title: 'Crispy Duck',
        record_label: 'Duophonic',
      });
      const res = createMockRes();

      await expect(addEntry(req as Request, res as Response, mockNext)).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(mockAddTrack).not.toHaveBeenCalled();
      // The reject path never recorded the entry, so it must not claim a
      // degrade happened — no Sentry warning on this path.
      expect(mockCaptureMessage).not.toHaveBeenCalled();
    });

    it('passes segue field through for library-linked tracks (album_id provided)', async () => {
      const albumInfo = {
        artist_name: 'Stereolab',
        album_title: 'Aluminum Tunes',
        record_label: 'Duophonic',
        artist_id: 7,
      };
      mockGetAlbumFromDB.mockResolvedValue(albumInfo);
      const completedEntry = {
        id: 3,
        show_id: activeShow.id,
        artist_name: 'Stereolab',
        album_title: 'Aluminum Tunes',
        track_title: 'Crispy Duck',
        album_id: 20,
        segue: true,
        rotation_id: null,
        play_order: 3,
        add_time: new Date(),
      };
      mockAddTrack.mockResolvedValue(completedEntry);

      const req = createMockBodyReq({
        track_title: 'Crispy Duck',
        album_id: 20,
        segue: true,
      });
      const res = createMockRes();

      await addEntry(req as Request, res as Response, mockNext);

      expect(mockAddTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          segue: true,
          show_id: activeShow.id,
          album_id: 20,
        })
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('defaults segue to false for library-linked tracks when not provided', async () => {
      const albumInfo = {
        artist_name: 'Cat Power',
        album_title: 'Moon Pix',
        record_label: 'Matador Records',
        artist_id: 8,
      };
      mockGetAlbumFromDB.mockResolvedValue(albumInfo);
      const completedEntry = {
        id: 4,
        show_id: activeShow.id,
        artist_name: 'Cat Power',
        album_title: 'Moon Pix',
        track_title: 'Metal Heart',
        album_id: 25,
        segue: false,
        rotation_id: null,
        play_order: 4,
        add_time: new Date(),
      };
      mockAddTrack.mockResolvedValue(completedEntry);

      const req = createMockBodyReq({
        track_title: 'Metal Heart',
        album_id: 25,
      });
      const res = createMockRes();

      await addEntry(req as Request, res as Response, mockNext);

      expect(mockAddTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          segue: false,
          show_id: activeShow.id,
          album_id: 25,
        })
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('forwards track_position into NewFSEntry for the album_id branch (BS#943)', async () => {
      // The dj-site flowsheet picker (E6-6) calls /proxy/library/{id}/tracks
      // after a release is selected, then submits the chosen track with the
      // library `album_id` plus the Discogs `release_track.position` string
      // (e.g. "A1"). Schema/projection landed in BS#835; this pins the
      // controller wiring that lets the value reach the DB.
      const albumInfo = {
        artist_name: 'Autechre',
        album_title: 'Confield',
        record_label: 'Warp',
        artist_id: 5,
      };
      mockGetAlbumFromDB.mockResolvedValue(albumInfo);
      mockAddTrack.mockResolvedValue({
        id: 1,
        show_id: activeShow.id,
        artist_name: 'Autechre',
        album_title: 'Confield',
        track_title: 'VI Scose Poise',
        track_position: 'A1',
        album_id: 10,
        play_order: 1,
        add_time: new Date(),
      });

      const req = createMockBodyReq({
        track_title: 'VI Scose Poise',
        track_position: 'A1',
        album_id: 10,
      });
      const res = createMockRes();

      await addEntry(req as Request, res as Response, mockNext);

      expect(mockAddTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          album_id: 10,
          track_title: 'VI Scose Poise',
          track_position: 'A1',
          show_id: activeShow.id,
        })
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('forwards track_position into NewFSEntry for the free-form branch (BS#943)', async () => {
      // Free-form fallback: dj-site sends snapshot fields without album_id but
      // still carries a position the DJ entered or that survived from a
      // rotation-snapshot pick.
      mockAddTrack.mockResolvedValue({
        id: 2,
        show_id: activeShow.id,
        artist_name: 'Juana Molina',
        album_title: 'DOGA',
        track_title: 'la paradoja',
        track_position: 'B2',
        record_label: 'Sonamos',
        album_id: null,
        play_order: 2,
        add_time: new Date(),
      });

      const req = createMockBodyReq({
        artist_name: 'Juana Molina',
        album_title: 'DOGA',
        track_title: 'la paradoja',
        track_position: 'B2',
        record_label: 'Sonamos',
      });
      const res = createMockRes();

      await addEntry(req as Request, res as Response, mockNext);

      expect(mockGetAlbumFromDB).not.toHaveBeenCalled();
      expect(mockAddTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          artist_name: 'Juana Molina',
          track_title: 'la paradoja',
          track_position: 'B2',
          show_id: activeShow.id,
        })
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('does not forward track_position on the message-only branch (BS#943)', async () => {
      // Talkset/breakpoint/PSA rows are entry_type != 'track'; the column is
      // semantically track-only. Even if a malformed payload includes
      // track_position on a message entry, the controller should not pass it
      // through.
      mockAddTrack.mockResolvedValue({
        id: 3,
        show_id: activeShow.id,
        entry_type: 'talkset',
        message: 'Talkset',
        play_order: 3,
        add_time: new Date(),
      });

      const req = createMockBodyReq({
        message: 'Talkset',
        track_position: 'A1',
      });
      const res = createMockRes();

      await addEntry(req as Request, res as Response, mockNext);

      expect(mockAddTrack).toHaveBeenCalledWith(expect.not.objectContaining({ track_position: expect.anything() }));
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('does not set entry_type to message for track entries', async () => {
      const trackBody = {
        artist_name: 'Autechre',
        album_title: 'Confield',
        track_title: 'VI Scose Poise',
        record_label: 'Warp',
      };
      const completedEntry = {
        id: 2,
        show_id: activeShow.id,
        entry_type: 'track',
        ...trackBody,
        play_order: 2,
        add_time: new Date(),
      };
      mockAddTrack.mockResolvedValue(completedEntry);

      const req = createMockBodyReq(trackBody);
      const res = createMockRes();

      await addEntry(req as Request, res as Response, mockNext);

      expect(mockAddTrack).toHaveBeenCalledWith(
        expect.not.objectContaining({
          entry_type: 'message',
        })
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('fills missing hourly breakpoints for the active show, ahead of the requested entry', async () => {
      mockResolveDjNameForShow.mockResolvedValue('DJ Stardust');
      mockAddTrack.mockResolvedValue({
        id: 3,
        show_id: activeShow.id,
        entry_type: 'track',
        play_order: 3,
        add_time: new Date(),
      });

      const req = createMockBodyReq({
        artist_name: 'Stereolab',
        album_title: 'Aluminum Tunes',
        track_title: 'Pack Yr Romantic Mind',
      });
      const res = createMockRes();

      await addEntry(req as Request, res as Response, mockNext);

      expect(mockFillMissingHourlyBreakpoints).toHaveBeenCalledWith(activeShow, 'DJ Stardust', {
        now: expect.any(Date),
        callerMarksCurrentHour: false,
      });
      expect(mockFillMissingHourlyBreakpoints.mock.invocationCallOrder[0]).toBeLessThan(
        mockAddTrack.mock.invocationCallOrder[0]
      );
    });

    // The fill must know when the request is itself claiming an hour, or a DJ
    // pressing the breakpoint control at 7:05 PM gets the server's generated
    // "7:00 PM Breakpoint" AND their own — two rows from one click.
    it.each([
      ['an explicit breakpoint entry_type', { message: '7:00 PM Breakpoint', entry_type: 'breakpoint' }, true],
      ['a message inferred as a breakpoint', { message: '7:00 PM Breakpoint' }, true],
      ['an ordinary message', { message: 'PSA read' }, false],
    ])('flags %s as callerMarksCurrentHour=%s', async (_label, body, expected) => {
      mockResolveDjNameForShow.mockResolvedValue('DJ Stardust');
      mockAddTrack.mockResolvedValue({ id: 4, show_id: activeShow.id, add_time: new Date() });

      await addEntry(createMockBodyReq(body) as Request, createMockRes() as Response, mockNext);

      expect(mockFillMissingHourlyBreakpoints).toHaveBeenCalledWith(activeShow, 'DJ Stardust', {
        now: expect.any(Date),
        callerMarksCurrentHour: expected,
      });
    });

    // BS#2567: the message branch built its row from message/entry_type/
    // show_id/dj_name only, so a client-submitted breakpoint (dj-site's
    // manual hour-marker control) always landed with radio_hour NULL, and
    // every reader fell back to add_time -- wrong about half the time, since
    // a breakpoint is logged a minute either side of the hour it marks. The
    // fill above already resolves radio_hour for the breakpoints the SERVER
    // generates; this covers the client-submitted row it doesn't touch.
    describe('radio_hour on a client-submitted breakpoint (BS#2567)', () => {
      afterEach(() => {
        jest.useRealTimers();
        // `jest.clearAllMocks()` clears calls but keeps implementations, so the
        // one test below that makes the fill consume time has to hand the
        // module-level no-op default back.
        mockFillMissingHourlyBreakpoints.mockResolvedValue(undefined);
      });

      it('sets radio_hour to the nearest station hour for a resolved breakpoint entry_type', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-09-16T23:58:00.000Z'));
        mockAddHourlyBreakpoint.mockResolvedValue({
          entry: { id: 5, show_id: activeShow.id, add_time: new Date() },
          created: true,
        });

        const req = createMockBodyReq({ message: '12:00 AM Breakpoint', entry_type: 'breakpoint' });
        await addEntry(req as Request, createMockRes() as Response, mockNext);

        expect(mockAddHourlyBreakpoint).toHaveBeenCalledWith(
          expect.objectContaining({ radio_hour: new Date('2026-09-17T00:00:00.000Z') })
        );
      });

      // nearestStationHour rounds to the closest boundary rather than
      // flooring, so a marker either side of the hour resolves to the same
      // instant -- the acceptance criterion this pins.
      it.each([
        ['6:59:30, rounding up to the next hour', '2026-09-16T18:59:30.000Z', '2026-09-16T19:00:00.000Z'],
        ['7:00:30, rounding down to the same hour', '2026-09-16T19:00:30.000Z', '2026-09-16T19:00:00.000Z'],
      ])('a breakpoint logged at %s resolves to the hour it marks', async (_label, loggedAt, expectedHour) => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(loggedAt));
        mockAddHourlyBreakpoint.mockResolvedValue({
          entry: { id: 6, show_id: activeShow.id, add_time: new Date() },
          created: true,
        });

        await addEntry(
          createMockBodyReq({ message: '7:00 PM Breakpoint', entry_type: 'breakpoint' }) as Request,
          createMockRes() as Response,
          mockNext
        );

        expect(mockAddHourlyBreakpoint).toHaveBeenCalledWith(
          expect.objectContaining({ radio_hour: new Date(expectedHour) })
        );
      });

      it.each([
        ['talkset', { message: 'Talkset', entry_type: 'talkset' }],
        ['dj_join', { message: 'DJ Stardust joined the set!', entry_type: 'dj_join' }],
        ['a plain message (PSA)', { message: 'PSA read' }],
      ])('leaves radio_hour null for %s -- it does not stand for an hour', async (_label, body) => {
        mockAddTrack.mockResolvedValue({ id: 7, show_id: activeShow.id, add_time: new Date() });

        await addEntry(createMockBodyReq(body) as Request, createMockRes() as Response, mockNext);

        expect(mockAddTrack).toHaveBeenCalledWith(expect.objectContaining({ radio_hour: null }));
      });

      // The exact defect BS#2516 eliminated: tubafrenzy carried the working
      // hour in a hidden form field, and a stale tab replaying a week-old
      // value turned into 168 spurious breakpoints on one show. The hour
      // must come from the server clock, never from the request body.
      it('ignores a client-supplied radio_hour and derives the hour from the server clock', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-09-16T19:00:10.000Z'));
        mockAddHourlyBreakpoint.mockResolvedValue({
          entry: { id: 8, show_id: activeShow.id, add_time: new Date() },
          created: true,
        });

        const staleClientHour = '2026-08-01T00:00:00.000Z';
        const req = createMockBodyReq({
          message: '7:00 PM Breakpoint',
          entry_type: 'breakpoint',
          radio_hour: staleClientHour,
        });

        await addEntry(req as Request, createMockRes() as Response, mockNext);

        expect(mockAddHourlyBreakpoint).toHaveBeenCalledWith(
          expect.objectContaining({ radio_hour: new Date('2026-09-16T19:00:00.000Z') })
        );
        const [insertedEntry] = mockAddHourlyBreakpoint.mock.calls[0] as [Record<string, unknown>];
        expect(insertedEntry.radio_hour).not.toEqual(new Date(staleClientHour));
      });

      // The hand-off with the fill above, checkable for the first time now that
      // the caller's row carries a real hour. `fillMissingHourlyBreakpoints`
      // stops one millisecond below `nearestStationHour(now)` when the caller
      // is itself marking an hour, and this row claims exactly that hour — so
      // the two tile, with no shared hour and no gap, only while both read the
      // SAME instant.
      //
      // The fill mock burns 10ms here to stand in for the DB round-trip it
      // really costs, and the clock starts five milliseconds below :30. Two
      // separate `new Date()` reads would straddle the rounding boundary: the
      // fill would stop below 7:00 PM while the row claimed 8:00 PM, and the
      // 7:00 PM marker would be written by neither. A frozen clock cannot see
      // that, which is why the elapsed time is arranged rather than assumed.
      it('claims exactly the hour the fill stopped below, resolved from one shared instant', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-09-16T19:29:59.995Z'));
        mockFillMissingHourlyBreakpoints.mockImplementation(() => {
          jest.advanceTimersByTime(10);
          return Promise.resolve();
        });
        mockAddHourlyBreakpoint.mockResolvedValue({
          entry: { id: 9, show_id: activeShow.id, add_time: new Date() },
          created: true,
        });

        await addEntry(
          createMockBodyReq({ message: '7:00 PM Breakpoint', entry_type: 'breakpoint' }) as Request,
          createMockRes() as Response,
          mockNext
        );

        const [, , fillOptions] = mockFillMissingHourlyBreakpoints.mock.calls[0] as unknown as [
          unknown,
          unknown,
          { now: Date; callerMarksCurrentHour: boolean },
        ];
        const [insertedEntry] = mockAddHourlyBreakpoint.mock.calls[0] as [Record<string, unknown>];

        expect(fillOptions.callerMarksCurrentHour).toBe(true);
        expect(insertedEntry.radio_hour).toEqual(nearestStationHour(fillOptions.now));
        expect(insertedEntry.radio_hour).toEqual(new Date('2026-09-16T19:00:00.000Z'));
      });

      // BS#2569 follow-up. The index made an already-marked hour a 23505, and
      // a postgres error carries no `status`, so `errorHandler` answered a
      // bare 500 for an hour that was in fact already marked. The collision is
      // ordinary: the fill FLOORS, `nearestStationHour` ROUNDS, so a 2:05 PM
      // track and a 2:20 PM press land on the same hour.
      it('answers with the marker that already stands instead of failing the request', async () => {
        const existing = { id: 42, show_id: activeShow.id, entry_type: 'breakpoint', add_time: new Date() };
        mockAddHourlyBreakpoint.mockResolvedValue({ entry: existing, created: false });
        const res = createMockRes();

        await addEntry(
          createMockBodyReq({ message: '2:00 PM Breakpoint', entry_type: 'breakpoint' }) as Request,
          res as Response,
          mockNext
        );

        expect(mockNext).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(201);
      });

      // BS#2621's rule is "broadcast for the rows that committed, and only
      // those". A suppressed insert committed nothing, so it must not push a
      // `marker-add` — but the fill's own markers, written earlier in this
      // same request, still need theirs.
      it('pushes no marker-add for a row it did not commit, but still pushes the fill it did', async () => {
        mockFillMissingHourlyBreakpoints.mockResolvedValue(3);
        mockAddHourlyBreakpoint.mockResolvedValue({
          entry: { id: 42, show_id: activeShow.id, entry_type: 'breakpoint', add_time: new Date() },
          created: false,
        });

        await addEntry(
          createMockBodyReq({ message: '2:00 PM Breakpoint', entry_type: 'breakpoint' }) as Request,
          createMockRes() as Response,
          mockNext
        );

        expect(mockBroadcast).toHaveBeenCalledTimes(1);
        expect(mockBroadcast).toHaveBeenCalledWith('live-fs-topic', {
          type: 'refetch',
          payload: { source: 'hourly-fill' },
        });
      });

      it('pushes a single marker-add when the breakpoint really is new', async () => {
        mockFillMissingHourlyBreakpoints.mockResolvedValue(2);
        mockAddHourlyBreakpoint.mockResolvedValue({
          entry: { id: 43, show_id: activeShow.id, entry_type: 'breakpoint', add_time: new Date() },
          created: true,
        });

        await addEntry(
          createMockBodyReq({ message: '2:00 PM Breakpoint', entry_type: 'breakpoint' }) as Request,
          createMockRes() as Response,
          mockNext
        );

        // One emit covers the fill's rows too — never also an `hourly-fill`.
        expect(mockBroadcast).toHaveBeenCalledTimes(1);
        expect(mockBroadcast).toHaveBeenCalledWith('live-fs-topic', {
          type: 'refetch',
          payload: { source: 'marker-add' },
        });
      });
    });
  });

  describe('updateEntry', () => {
    it('forwards track_position from data into the service update payload (BS#943)', async () => {
      // Picker edit flow: user changes the track on an existing entry; the
      // PATCH body carries the new position. The service `updateEntry` does a
      // straight `db.update(flowsheet).set(data)`, so the controller only
      // needs the type widening — but we pin the contract here so a future
      // regression that strips fields shows up loudly.
      mockUpdateEntry.mockResolvedValue({
        id: 99,
        track_title: 'la paradoja',
        track_position: 'A2',
      });

      const req = {
        body: {
          entry_id: 99,
          data: {
            track_title: 'la paradoja',
            track_position: 'A2',
          },
        },
      } as unknown as Request;
      const res = createMockRes();

      await updateEntry(req, res as Response, mockNext);

      expect(mockUpdateEntry).toHaveBeenCalledWith(
        99,
        expect.objectContaining({ track_position: 'A2', track_title: 'la paradoja' }),
        { id: '', canManageFlowsheet: false }
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('strips internal columns from data before passing to the service (BS#1099)', async () => {
      // Mass-assignment guard: any `flowsheet:write` caller can send arbitrary
      // body keys today. Setting `metadata_status='enriched_match'` skips the
      // enrichment worker forever; `legacy_entry_id` reintroduces the BS#908
      // mirror loop; `show_id` reattaches the row to another show; `play_order`
      // collides with the per-show sequence (#693). The controller must drop
      // these fields before they reach `db.update().set()`.
      //
      // `album_id` and `rotation_id` are explicitly NOT on this list — they
      // are first-class FKs the picker writes (BS#1270). They're covered by
      // the dedicated positive test below.
      mockUpdateEntry.mockResolvedValue({ id: 99, track_title: 'ok' });

      const req = {
        body: {
          entry_id: 99,
          data: {
            track_title: 'ok',
            // The following keys are server-internal and must be stripped.
            metadata_status: 'enriched_match',
            legacy_entry_id: 9999999,
            legacy_release_id: 8888,
            show_id: 1,
            play_order: 0,
            linkage_source: 'manual',
            linkage_confidence: 0.99,
            linked_at: new Date(),
            metadata_attempt_at: new Date(),
            enriching_since: new Date(),
            dj_name: 'evil-dj',
            artwork_url: 'https://example.com/x.jpg',
            discogs_url: 'https://discogs.com/x',
            release_year: 1999,
          },
        },
      } as unknown as Request;
      const res = createMockRes();

      await updateEntry(req, res as Response, mockNext);

      expect(mockUpdateEntry).toHaveBeenCalledTimes(1);
      const passedData = (mockUpdateEntry as unknown as jest.Mock).mock.calls[0][1] as Record<string, unknown>;
      // Allowed field is forwarded.
      expect(passedData).toEqual(expect.objectContaining({ track_title: 'ok' }));
      // Each internal key is absent from the service argument.
      for (const internalKey of [
        'metadata_status',
        'legacy_entry_id',
        'legacy_release_id',
        'show_id',
        'play_order',
        'linkage_source',
        'linkage_confidence',
        'linked_at',
        'metadata_attempt_at',
        'enriching_since',
        'dj_name',
        'artwork_url',
        'discogs_url',
        'release_year',
      ]) {
        expect(passedData).not.toHaveProperty(internalKey);
      }
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('forwards album_id and rotation_id from data to the service (BS#1270)', async () => {
      // BS#1099 originally omitted `album_id` and `rotation_id` from the
      // controller allowlist, which silently stripped them from every
      // PATCH the dj-site rotation/library picker issued. This caused
      // rotation-listed but library-unlinked albums (Yenbett class) to
      // render without artwork on iOS / dj-site. Both are first-class FKs
      // the picker legitimately writes; restore them to the allowlist and
      // pin the contract here.
      mockUpdateEntry.mockResolvedValue({ id: 99, album_id: 42, rotation_id: 7 });

      const req = {
        body: {
          entry_id: 99,
          data: {
            album_id: 42,
            rotation_id: 7,
          },
        },
      } as unknown as Request;
      const res = createMockRes();

      await updateEntry(req, res as Response, mockNext);

      expect(mockUpdateEntry).toHaveBeenCalledTimes(1);
      expect(mockUpdateEntry).toHaveBeenCalledWith(99, expect.objectContaining({ album_id: 42, rotation_id: 7 }), {
        id: '',
        canManageFlowsheet: false,
      });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('forwards every UpdateRequestBody field that the client legitimately sets', async () => {
      // Anti-drift guard: the controller's pick list and the service-layer
      // pick list both have to stay in sync with `UpdateRequestBody`. If
      // either drops a documented field, this test catches it.
      mockUpdateEntry.mockResolvedValue({ id: 7 });

      const data = {
        artist_name: 'Juana Molina',
        album_title: 'DOGA',
        track_title: 'la paradoja',
        track_position: 'A1',
        record_label: 'Sonamos',
        label_id: 99,
        album_id: 100,
        rotation_id: 5,
        request_flag: true,
        segue: false,
        message: 'corrected DJ note',
      };

      const req = {
        body: { entry_id: 7, data },
      } as unknown as Request;
      const res = createMockRes();

      await updateEntry(req, res as Response, mockNext);

      expect(mockUpdateEntry).toHaveBeenCalledTimes(1);
      const passedData = (mockUpdateEntry as unknown as jest.Mock).mock.calls[0][1] as Record<string, unknown>;
      // Every field in `data` (= every field in UpdateRequestBody) reaches
      // the service. A drop here would silently break legitimate edits.
      for (const [key, value] of Object.entries(data)) {
        expect(passedData[key]).toEqual(value);
      }
    });
  });

  describe('addEntry with album_id: label_id follows the label text (BS#4008)', () => {
    const activeShow = { id: 42, end_time: null };

    beforeEach(() => {
      mockGetLatestShow.mockResolvedValue(activeShow);
      mockResolveDjNameForShow.mockResolvedValue('DJ Stardust');
      mockAddTrack.mockResolvedValue({ id: 1, show_id: activeShow.id, entry_type: 'track' });
    });

    it.each<[string, string | null, Record<string, unknown>, string | null, number | null]>([
      ['the same text', 'Sonamos', { record_label: 'Sonamos' }, 'Sonamos', 99],
      ['a difference of case only', 'Sonamos', { record_label: 'SONAMOS' }, 'SONAMOS', 99],
      ['a difference of outer spacing only', 'Sonamos', { record_label: '  Sonamos ' }, '  Sonamos ', 99],
      ['different text', 'Sonamos', { record_label: 'Drag City' }, 'Drag City', null],
      ['blank text', 'Sonamos', { record_label: '   ' }, '   ', null],
      ['empty text over an empty record label', '', { record_label: '' }, '', 99],
      ['empty text over a record with none', null, { record_label: '' }, '', 99],
      ['null over a record with none', null, { record_label: null }, null, 99],
      ['spaces over a record with none', null, { record_label: '   ' }, '   ', 99],
      ['null over a blank record label', '   ', { record_label: null }, null, 99],
      ['null over text', 'Sonamos', { record_label: null }, null, null],
      ['a number naming the same text', '4', { record_label: 4 }, 4 as unknown as string, 99],
      ['a number over other text', 'Sonamos', { record_label: 4 }, 4 as unknown as string, null],
      ['a number over a record with none', null, { record_label: 4 }, 4 as unknown as string, null],
      ['text for a record with none', null, { record_label: 'Sonamos' }, 'Sonamos', null],
      ['no record_label', 'Sonamos', {}, 'Sonamos', 99],
      [
        'different text with a label_id sent, which this path ignores',
        'Sonamos',
        { record_label: 'Drag City', label_id: 7 },
        'Drag City',
        null,
      ],
    ])('%s', async (_name, catalogLabel, sent, record_label, label_id) => {
      mockGetAlbumFromDB.mockResolvedValue({
        artist_name: 'Juana Molina',
        album_title: 'DOGA',
        record_label: catalogLabel,
        label_id: 99,
      });
      const req = { body: { album_id: 100, track_title: 'la paradoja', ...sent } } as unknown as Request;

      await addEntry(req, createMockRes() as Response, mockNext);

      expect(mockAddTrack).toHaveBeenCalledWith(expect.objectContaining({ record_label, label_id }));
    });
  });

  describe('addEntry free-form branch (BS#1099)', () => {
    const activeShow = { id: 42, end_time: null };

    beforeEach(() => {
      mockGetLatestShow.mockResolvedValue(activeShow);
      mockResolveDjNameForShow.mockResolvedValue('dj-real-name');
    });

    it('strips internal columns from body before constructing the insert payload', async () => {
      // The free-form POST branch (no album_id, no message) used to spread
      // `req.body` directly into the insert. A client with `flowsheet:write`
      // could set `metadata_status`, `legacy_entry_id`, etc. The controller
      // must construct the insert payload from named fields only.
      // No album_id in the body — that's the discriminator that picks this
      // branch over the (safe) album_id branch above.
      mockAddTrack.mockResolvedValue({ id: 1, show_id: activeShow.id });

      const req = {
        body: {
          // Required free-form fields:
          artist_name: 'Juana Molina',
          album_title: 'DOGA',
          track_title: 'la paradoja',
          record_label: 'Sonamos',
          // Server-internal columns the client must not be able to set:
          metadata_status: 'enriched_match',
          legacy_entry_id: 9999999,
          legacy_release_id: 8888,
          play_order: 0,
          linkage_source: 'manual',
          linkage_confidence: 0.99,
          linked_at: new Date(),
          metadata_attempt_at: new Date(),
          enriching_since: new Date(),
          dj_name: 'evil-dj',
          artwork_url: 'https://example.com/x.jpg',
          discogs_url: 'https://discogs.com/x',
          release_year: 1999,
        },
      } as unknown as Request;
      const res = createMockRes();

      await addEntry(req, res as Response, mockNext);

      expect(mockAddTrack).toHaveBeenCalledTimes(1);
      const passedEntry = (mockAddTrack as unknown as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
      // The server-controlled fields are overridden by the controller.
      expect(passedEntry.show_id).toBe(activeShow.id);
      expect(passedEntry.dj_name).toBe('dj-real-name');
      // Allowed fields pass through.
      expect(passedEntry.artist_name).toBe('Juana Molina');
      expect(passedEntry.album_title).toBe('DOGA');
      expect(passedEntry.track_title).toBe('la paradoja');
      expect(passedEntry.record_label).toBe('Sonamos');
      // Internal keys are absent from the service argument. `album_id` is
      // deliberately not in this list — in the free-form branch the
      // discriminator `body.album_id != null` already constrains it to
      // null/undefined, and the BS#933 snapshot path still passes
      // `album_id: null` through to preserve that semantic.
      for (const internalKey of [
        'metadata_status',
        'legacy_entry_id',
        'legacy_release_id',
        'play_order',
        'linkage_source',
        'linkage_confidence',
        'linked_at',
        'metadata_attempt_at',
        'enriching_since',
        'artwork_url',
        'discogs_url',
        'release_year',
      ]) {
        expect(passedEntry).not.toHaveProperty(internalKey);
      }
      expect(res.status).toHaveBeenCalledWith(201);
    });
  });

  describe('joinShow (BS#1098)', () => {
    it('rejects when body.dj_id does not match the authenticated user', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });

      const req = {
        auth: { id: 'caller-dj' },
        body: { dj_id: 'victim-dj', show_name: 'taking over your show' },
      } as unknown as Request;
      const res = createMockRes();

      await expect(joinShow(req, res as Response, mockNext)).rejects.toBeInstanceOf(WxycError);
      expect(mockStartShow).not.toHaveBeenCalled();
      expect(mockAddDJToShow).not.toHaveBeenCalled();
    });

    it('starts a new show when body.dj_id matches the caller and there is no active show', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
      mockStartShow.mockResolvedValue({ id: 42, primary_dj_id: 'caller-dj' });

      const req = {
        auth: { id: 'caller-dj' },
        body: { dj_id: 'caller-dj', show_name: 'My Show', specialty_id: 7 },
      } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      // 4th arg is dj_name_override (BS#1295) — undefined when absent on the body.
      expect(mockStartShow).toHaveBeenCalledWith('caller-dj', 'My Show', 7, undefined);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it.each([['abc'], [7.5], [0], [-3], [2 ** 31], [true]])(
      'rejects the non-integer specialty_id %p with 400 before any query or write (BS#3454)',
      async (bad) => {
        mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
        const req = {
          auth: { id: 'caller-dj' },
          body: { dj_id: 'caller-dj', show_name: 'My Show', specialty_id: bad },
        } as unknown as Request;

        await expect(joinShow(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({ statusCode: 400 });
        expect(mockStartShow).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['an unknown or retired specialty_id', { specialty_id: 99 }, 'specialty_not_taggable'],
      ['a non-integer specialty_id', { specialty_id: 'abc' }, undefined],
      ['a too-long dj_name_override', { dj_name_override: 'x'.repeat(256) }, undefined],
    ])('answers 400 with the right code for %s (BS#3670)', async (_name, extra, code) => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
      (db as unknown as { _chain: { limit: jest.Mock<() => Promise<unknown>> } })._chain.limit.mockResolvedValue([]);
      const req = {
        auth: { id: 'caller-dj' },
        body: { dj_id: 'caller-dj', show_name: 'My Show', ...extra },
      } as unknown as Request;

      await expect(joinShow(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({
        statusCode: 400,
        code,
      });
    });

    it('adds the caller to the active show as a co-host', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: null });
      mockAddDJToShow.mockResolvedValue({ show_dj: { id: 99, dj_id: 'caller-dj' }, joined: true });

      const req = {
        auth: { id: 'caller-dj' },
        body: { dj_id: 'caller-dj' },
      } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expect(mockAddDJToShow).toHaveBeenCalledWith('caller-dj', expect.objectContaining({ id: 1 }));
      expect(res.status).toHaveBeenCalledWith(200);
      // The bare ShowDJ, not the `{ show_dj, joined }` wrapper `addDJToShow` returns.
      expect(res.json).toHaveBeenCalledWith({ id: 99, dj_id: 'caller-dj' });
    });

    it('rejects when req.auth.id is missing entirely', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });

      const req = {
        body: { dj_id: 'some-dj' },
      } as unknown as Request;
      const res = createMockRes();

      await expect(joinShow(req, res as Response, mockNext)).rejects.toBeInstanceOf(WxycError);
      expect(mockStartShow).not.toHaveBeenCalled();
    });

    it('does not query isLatestEntryShowEnd when end_time already marks the show closed', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
      mockStartShow.mockResolvedValue({ id: 42, primary_dj_id: 'caller-dj' });

      const req = { auth: { id: 'caller-dj' }, body: { dj_id: 'caller-dj' } } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      // The extra check is only needed when end_time is still null — an
      // already-closed show doesn't need the belt-and-braces query.
      expect(mockIsLatestEntryShowEnd).not.toHaveBeenCalled();
      expect(mockStartShow).toHaveBeenCalled();
    });

    it('(b) starts a new show when the latest entry on an end_time-null show is show_end (BS#1861)', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 5, end_time: null });
      mockIsLatestEntryShowEnd.mockResolvedValueOnce(true);
      mockStartShow.mockResolvedValue({ id: 6, primary_dj_id: 'caller-dj' });

      const req = { auth: { id: 'caller-dj' }, body: { dj_id: 'caller-dj' } } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expect(mockIsLatestEntryShowEnd).toHaveBeenCalledWith(5);
      expect(mockStartShow).toHaveBeenCalled();
      expect(mockAddDJToShow).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('(BS#2065) backfills the missing end_time from the show_end marker before routing to a new show', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 5, end_time: null });
      mockIsLatestEntryShowEnd.mockResolvedValueOnce(true);
      mockStartShow.mockResolvedValue({ id: 6, primary_dj_id: 'caller-dj' });

      const req = { auth: { id: 'caller-dj' }, body: { dj_id: 'caller-dj' } } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expect(mockCloseShowFromTerminalShowEndMarker).toHaveBeenCalledWith(5);
      // The (b) guard's routing is unchanged by the backfill.
      expect(mockStartShow).toHaveBeenCalled();
      expect(mockAddDJToShow).not.toHaveBeenCalled();
    });

    it('(BS#2065) does NOT backfill when the show is open and its latest entry is not a show_end marker', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 8, end_time: null, primary_dj_id: 'someone-else' });
      mockAddDJToShow.mockResolvedValue({
        show_dj: { show_id: 8, dj_id: 'caller-dj', active: true },
        joined: true,
      });

      const req = { auth: { id: 'caller-dj' }, body: { dj_id: 'caller-dj' } } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expect(mockCloseShowFromTerminalShowEndMarker).not.toHaveBeenCalled();
      expect(mockAddDJToShow).toHaveBeenCalled();
    });

    it('(BS#2065) does NOT backfill an already-closed show (end_time non-null)', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
      mockStartShow.mockResolvedValue({ id: 42, primary_dj_id: 'caller-dj' });

      const req = { auth: { id: 'caller-dj' }, body: { dj_id: 'caller-dj' } } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expect(mockCloseShowFromTerminalShowEndMarker).not.toHaveBeenCalled();
    });

    // Re-pointed by BS#2405. This used to open a show owned by `someone-else`
    // and force `isDjAlreadyActiveOnShow` true, i.e. it pinned the no-op for a
    // CO-HOST — the reading that swallowed the intent contract and trapped a DJ
    // for 1h44m on 2026-09-08. BS#1861's own trace is the show's own DJ
    // double-pressing "Go Live", so the guard belongs on the OWNER: `dj_id ===
    // current_show.primary_dj_id`. The co-host converse (a 409 that reaches the
    // intent contract) lives in flowsheet.joinIntent.test.ts, which runs with
    // the takeover flag on; this file's flag is off, where a non-owner co-hosts
    // through the unchanged `addDJToShow` path instead (asserted two cases up).
    it('(c) no-ops when the caller OWNS the current show, instead of writing a duplicate dj_join (BS#1861)', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 7, end_time: null, primary_dj_id: 'caller-dj' });

      const req = { auth: { id: 'caller-dj' }, body: { dj_id: 'caller-dj' } } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expect(mockAddDJToShow).not.toHaveBeenCalled();
      expect(mockStartShow).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ show_id: 7, dj_id: 'caller-dj', active: true });
    });
  });

  describe('joinShow dj_name_override (BS#1295)', () => {
    it('forwards a trimmed dj_name_override to startShow when starting a new show', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
      mockStartShow.mockResolvedValue({ id: 42, primary_dj_id: 'caller-dj' });

      const req = {
        auth: { id: 'caller-dj' },
        body: { dj_id: 'caller-dj', show_name: 'My Show', specialty_id: 7, dj_name_override: 'Aubrey Hearst' },
      } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expect(mockStartShow).toHaveBeenCalledWith('caller-dj', 'My Show', 7, 'Aubrey Hearst');
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('passes undefined to startShow when dj_name_override is an empty string', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
      mockStartShow.mockResolvedValue({ id: 42, primary_dj_id: 'caller-dj' });

      const req = {
        auth: { id: 'caller-dj' },
        body: { dj_id: 'caller-dj', dj_name_override: '' },
      } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expect(mockStartShow).toHaveBeenCalledWith('caller-dj', undefined, undefined, undefined);
    });

    it('passes undefined to startShow when dj_name_override is whitespace-only', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
      mockStartShow.mockResolvedValue({ id: 42, primary_dj_id: 'caller-dj' });

      const req = {
        auth: { id: 'caller-dj' },
        body: { dj_id: 'caller-dj', dj_name_override: '   ' },
      } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expect(mockStartShow).toHaveBeenCalledWith('caller-dj', undefined, undefined, undefined);
    });

    it('rejects with 400 when the trimmed dj_name_override exceeds 255 chars', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
      const overflow = 'a'.repeat(256);

      const req = {
        auth: { id: 'caller-dj' },
        body: { dj_id: 'caller-dj', dj_name_override: overflow },
      } as unknown as Request;
      const res = createMockRes();

      await expect(joinShow(req, res as Response, mockNext)).rejects.toBeInstanceOf(WxycError);
      expect(mockStartShow).not.toHaveBeenCalled();
    });

    it('accepts exactly 255 chars at the boundary', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
      mockStartShow.mockResolvedValue({ id: 42, primary_dj_id: 'caller-dj' });
      const exactly255 = 'a'.repeat(255);

      const req = {
        auth: { id: 'caller-dj' },
        body: { dj_id: 'caller-dj', dj_name_override: exactly255 },
      } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expect(mockStartShow).toHaveBeenCalledWith('caller-dj', undefined, undefined, exactly255);
    });

    it.each([
      ['accepts exactly 255 astral code points (510 UTF-16 units)', 255, true],
      ['rejects 256 astral code points', 256, false],
    ])('dj_name_override bound counts code points: %s', async (_name, count, accepted) => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
      mockStartShow.mockResolvedValue({ id: 42, primary_dj_id: 'caller-dj' });
      const override = '😀'.repeat(count);
      const req = {
        auth: { id: 'caller-dj' },
        body: { dj_id: 'caller-dj', dj_name_override: override },
      } as unknown as Request;
      const res = createMockRes();

      if (accepted) {
        await joinShow(req, res as Response, mockNext);
        expect(mockStartShow).toHaveBeenCalledWith('caller-dj', undefined, undefined, override);
      } else {
        await expect(joinShow(req, res as Response, mockNext)).rejects.toMatchObject({
          message: 'Bad Request: dj_name_override must be 255 characters or fewer',
          statusCode: 400,
        });
        expect(mockStartShow).not.toHaveBeenCalled();
      }
    });

    it('does not forward dj_name_override when joining an existing show (co-host path)', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: null });
      mockAddDJToShow.mockResolvedValue({ show_dj: { id: 99, dj_id: 'caller-dj' }, joined: true });

      // Even if a client sends dj_name_override on a co-host /join, the
      // service contract treats it as ignored — there's no per-co-host
      // override path. Caller wired startShow only.
      const req = {
        auth: { id: 'caller-dj' },
        body: { dj_id: 'caller-dj', dj_name_override: 'Aubrey Hearst' },
      } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expect(mockStartShow).not.toHaveBeenCalled();
      expect(mockAddDJToShow).toHaveBeenCalled();
    });
  });

  describe('leaveShow (BS#1102)', () => {
    it('rejects when body.dj_id does not match the authenticated user', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: null, primary_dj_id: 'victim-primary' });

      const req = {
        auth: { id: 'guest-dj' },
        body: { dj_id: 'victim-primary' },
      } as unknown as Request;
      const res = createMockRes();

      await expect(leaveShow(req, res as Response, mockNext)).rejects.toBeInstanceOf(WxycError);
      expect(mockEndShow).not.toHaveBeenCalled();
      expect(mockServiceLeaveShow).not.toHaveBeenCalled();
    });

    it('rejects when a guest tries to kick a co-host (body.dj_id = other co-host)', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: null, primary_dj_id: 'primary-dj' });

      const req = {
        auth: { id: 'guest-dj' },
        body: { dj_id: 'other-cohost' },
      } as unknown as Request;
      const res = createMockRes();

      await expect(leaveShow(req, res as Response, mockNext)).rejects.toBeInstanceOf(WxycError);
      expect(mockServiceLeaveShow).not.toHaveBeenCalled();
    });

    it('ends the show when the caller is the primary DJ leaving', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: null, primary_dj_id: 'primary-dj' });
      mockEndShow.mockResolvedValue({ id: 1, end_time: new Date() });

      const req = {
        auth: { id: 'primary-dj' },
        body: { dj_id: 'primary-dj' },
      } as unknown as Request;
      const res = createMockRes();

      await leaveShow(req, res as Response, mockNext);

      expect(mockEndShow).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
      expect(mockServiceLeaveShow).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('removes a guest DJ when the caller is the guest leaving themselves', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: null, primary_dj_id: 'primary-dj' });
      mockServiceLeaveShow.mockResolvedValue({ id: 99, dj_id: 'guest-dj' });

      const req = {
        auth: { id: 'guest-dj' },
        body: { dj_id: 'guest-dj' },
      } as unknown as Request;
      const res = createMockRes();

      await leaveShow(req, res as Response, mockNext);

      expect(mockServiceLeaveShow).toHaveBeenCalledWith('guest-dj', expect.objectContaining({ id: 1 }));
      expect(mockEndShow).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  // Three mutation classes bypass the CDC insert/update bridges entirely —
  // deletes (BS#2515), marker rows and reorders (BS#2621) — so the handlers
  // push a liveFs `refetch` after the mutation commits. `payload.source` is a
  // telemetry-only label per the LiveFsRefetchEvent contract (clients must not
  // branch on it), so the exact strings here pin telemetry, not behavior.
  describe('live-fs refetch push coverage (BS#2621 / BS#2515)', () => {
    const activeShow = { id: 42, end_time: null };

    /** A row on the show live reads resolve to. */
    const currentShowEntry = (id: number) => ({ ...createMockEntry(id), show_id: activeShow.id });
    /** A row on the show that just ended — still on screen, because the feed is global. */
    const previousShowEntry = (id: number) => ({ ...createMockEntry(id), show_id: 41 });

    const expectSingleRefetch = (source: string) => {
      expect(mockBroadcast).toHaveBeenCalledTimes(1);
      expect(mockBroadcast).toHaveBeenCalledWith('live-fs-topic', {
        type: 'refetch',
        payload: { source },
      });
    };

    beforeEach(() => {
      mockGetLatestShow.mockResolvedValue(activeShow);
    });

    it('deleteEntry broadcasts one refetch after a committed delete', async () => {
      mockRemoveTrack.mockResolvedValue(currentShowEntry(7));

      const req = { body: { entry_id: 7 } } as unknown as Request;
      const res = createMockRes();

      await deleteEntry(req, res as Response, mockNext);

      expectSingleRefetch('delete');
    });

    // The row-keyed handlers are NOT scoped by show, and these pin why. The
    // flowsheet is a global chronological feed — `getEntriesByPage` orders by
    // `add_time DESC, id DESC` with no show filter — so right after a
    // handover a client still renders the outgoing show's trailing rows above
    // the new `show_start` marker. Scoping to the latest show would go silent
    // for rows visibly on screen, in the very window divergence is likeliest.
    it.each<[string, () => Promise<void>]>([
      [
        'deleteEntry on the outgoing show’s row',
        async () => {
          mockRemoveTrack.mockResolvedValue(previousShowEntry(20));
          const req = { body: { entry_id: 20 } } as unknown as Request;
          await deleteEntry(req, createMockRes() as Response, mockNext);
        },
      ],
      [
        'changeOrder on the outgoing show’s row',
        async () => {
          mockChangeOrder.mockResolvedValue(previousShowEntry(21));
          const req = { body: { entry_id: 21, new_position: 2 } } as unknown as Request;
          await changeOrder(req, createMockRes() as Response, mockNext);
        },
      ],
      [
        'updateEntry on the outgoing show’s marker row',
        async () => {
          mockUpdateEntry.mockResolvedValue({ ...previousShowEntry(22), entry_type: 'talkset' });
          const req = { body: { entry_id: 22, data: { message: 'fixed' } } } as unknown as Request;
          await updateEntry(req, createMockRes() as Response, mockNext);
        },
      ],
    ])('still broadcasts for %s', async (_name, run) => {
      await run();
      expect(mockBroadcast).toHaveBeenCalledTimes(1);
    });

    // No post-commit read stands between the mutation and the emit on any of
    // the three, so a `shows` blip cannot turn a committed delete into a 500
    // the DJ retries into a 404.
    it('deleteEntry reads nothing further after the row is removed', async () => {
      mockRemoveTrack.mockResolvedValue(currentShowEntry(24));

      await deleteEntry({ body: { entry_id: 24 } } as unknown as Request, createMockRes() as Response, mockNext);

      expect(mockGetLatestShow).not.toHaveBeenCalled();
      expectSingleRefetch('delete');
    });

    it('addEntry broadcasts one refetch for a marker row (message branch)', async () => {
      mockAddTrack.mockResolvedValue({ ...createMockEntry(8), entry_type: 'talkset', message: 'Talkset' });

      const req = { body: { message: 'Talkset' } } as unknown as Request;
      const res = createMockRes();

      await addEntry(req, res as Response, mockNext);

      expectSingleRefetch('marker-add');
    });

    // At most one refetch per request: a refetch is a full reconciliation
    // fetch, so the marker emit already covers the fill's rows and the fill
    // must not add a second.
    it('addEntry emits exactly one refetch when a marker add also triggered the hourly fill', async () => {
      mockFillMissingHourlyBreakpoints.mockResolvedValueOnce(3);
      mockAddTrack.mockResolvedValue({
        ...createMockEntry(9),
        entry_type: 'breakpoint',
        message: '7:00 PM Breakpoint',
      });

      const req = { body: { message: '7:00 PM Breakpoint', entry_type: 'breakpoint' } } as unknown as Request;
      const res = createMockRes();

      await addEntry(req, res as Response, mockNext);

      expectSingleRefetch('marker-add');
    });

    // `entry_type` on the request body is not runtime-validated, so a
    // `flowsheet:write` caller can post a message row typed `track`. That row
    // is a genuine track and rides the CDC insert bridge on its own, so the
    // marker push would make it the one row broadcast twice — the case "a
    // plain track add stays silent" exists to prevent. It falls back to the
    // fill-only push, which still owes the fill's markers their refetch.
    it('addEntry does not broadcast a marker-add for a message row the caller typed as a track', async () => {
      mockAddTrack.mockResolvedValue({ ...createMockEntry(16), entry_type: 'track', message: 'Talkset' });

      const req = { body: { message: 'Talkset', entry_type: 'track' } } as unknown as Request;
      const res = createMockRes();

      await addEntry(req, res as Response, mockNext);

      expect(mockBroadcast).not.toHaveBeenCalled();
    });

    // The mirror of the case above, and the reason the gate reads the
    // COMMITTED row rather than the request shape: `buildSnapshotFieldsEntry`
    // copies `body.entry_type` into the INSERT, so a track-shaped body with no
    // `message` can still commit a marker row. That row satisfies neither CDC
    // bridge — `matchTrackInsert` drops it, and it is permanently `pending` —
    // so routing on `body.message !== undefined` would leave it invisible.
    it.each<[string, Record<string, unknown>, () => void]>([
      [
        'no album_id (BS#933 snapshot route)',
        {
          artist_name: 'Jessica Pratt',
          album_title: 'On Your Own Love Again',
          track_title: 'Back, Baby',
          record_label: 'Drag City',
          entry_type: 'talkset',
        },
        () => {},
      ],
      [
        'an album_id that misses in library (BS#1680 degrade)',
        {
          album_id: 404,
          artist_name: 'Jessica Pratt',
          album_title: 'On Your Own Love Again',
          track_title: 'Back, Baby',
          record_label: 'Drag City',
          entry_type: 'talkset',
        },
        () => {
          mockGetAlbumFromDB.mockResolvedValue(undefined);
        },
      ],
    ])('addEntry broadcasts a marker-add for a messageless marker row committed via %s', async (_n, body, arrange) => {
      arrange();
      mockAddTrack.mockResolvedValue({ ...currentShowEntry(18), entry_type: 'talkset' });

      const req = { body } as unknown as Request;

      await addEntry(req, createMockRes() as Response, mockNext);

      expectSingleRefetch('marker-add');
    });

    it('addEntry still pushes the fill on a message row the caller typed as a track', async () => {
      mockFillMissingHourlyBreakpoints.mockResolvedValueOnce(2);
      mockAddTrack.mockResolvedValue({ ...createMockEntry(17), entry_type: 'track', message: 'Talkset' });

      const req = { body: { message: 'Talkset', entry_type: 'track' } } as unknown as Request;
      const res = createMockRes();

      await addEntry(req, res as Response, mockNext);

      expectSingleRefetch('hourly-fill');
    });

    // The rule at every emit site is "after a commit", not "after a 2xx". The
    // hourly fill commits its markers ahead of the body-shape checks — it
    // annotates the show, not this request — so a 400 on the caller's own row
    // leaves real rows written. Without a push they sit invisible until the
    // reconciliation poll, which is the divergence BS#2621 exists to close.
    it.each<[string, Record<string, unknown>, () => void]>([
      ['a missing track_title', {}, () => {}],
      [
        'a snapshot row missing album_title on the album_id-miss degrade (BS#1680)',
        { album_id: 404, artist_name: 'Jessica Pratt', track_title: 'Back, Baby', record_label: 'Drag City' },
        () => {
          mockGetAlbumFromDB.mockResolvedValue(undefined);
        },
      ],
      [
        'a snapshot row missing artist_name with no album_id (BS#933)',
        { album_title: 'On Your Own Love Again', track_title: 'Back, Baby', record_label: 'Drag City' },
        () => {},
      ],
    ])('addEntry pushes the committed fill when the request is then refused for %s', async (_name, body, arrange) => {
      arrange();
      mockFillMissingHourlyBreakpoints.mockResolvedValueOnce(2);

      const req = { body } as unknown as Request;

      await expect(addEntry(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({ statusCode: 400 });

      expectSingleRefetch('hourly-fill');
      expect(mockAddTrack).not.toHaveBeenCalled();
    });

    // The track row itself rides the CDC insert bridge; the refetch on a track
    // add exists only for the fill's auto-inserted markers, which that bridge
    // never carries. All three routes into the track insert behave alike.
    it.each<[string, Record<string, unknown>, () => void]>([
      [
        'free-form (no album_id)',
        {
          artist_name: 'Jessica Pratt',
          album_title: 'On Your Own Love Again',
          track_title: 'Back, Baby',
          record_label: 'Drag City',
        },
        () => {},
      ],
      [
        'library-linked (album_id found)',
        { album_id: 5, track_title: 'Back, Baby' },
        () => {
          mockGetAlbumFromDB.mockResolvedValue({
            artist_name: 'Jessica Pratt',
            album_title: 'On Your Own Love Again',
            record_label: 'Drag City',
          });
        },
      ],
      [
        'album_id-miss snapshot degrade (BS#1680)',
        {
          album_id: 404,
          artist_name: 'Jessica Pratt',
          album_title: 'On Your Own Love Again',
          track_title: 'Back, Baby',
          record_label: 'Drag City',
        },
        () => {
          mockGetAlbumFromDB.mockResolvedValue(undefined);
        },
      ],
    ])(
      'addEntry broadcasts one hourly-fill refetch on the %s track path when the fill inserted markers',
      async (_name, body, arrange) => {
        arrange();
        mockFillMissingHourlyBreakpoints.mockResolvedValueOnce(2);
        mockAddTrack.mockResolvedValue(createMockEntry(10));

        const req = { body } as unknown as Request;
        const res = createMockRes();

        await addEntry(req, res as Response, mockNext);

        expectSingleRefetch('hourly-fill');
      }
    );

    it('changeOrder broadcasts one refetch after a committed reorder', async () => {
      mockChangeOrder.mockResolvedValue(currentShowEntry(11));

      const req = { body: { entry_id: 11, new_position: 2 } } as unknown as Request;
      const res = createMockRes();

      await changeOrder(req, res as Response, mockNext);

      expectSingleRefetch('reorder');
    });

    // A marker row is permanently `pending` (the enrichment worker claims only
    // tracks), so it can never satisfy the update bridge's terminal-status
    // gate — editing a talkset's message reaches no client at all today.
    it.each(['talkset', 'breakpoint', 'message', 'show_start', 'dj_join'])(
      'updateEntry broadcasts one refetch when the updated row is a %s marker',
      async (entryType) => {
        mockUpdateEntry.mockResolvedValue({ ...currentShowEntry(13), entry_type: entryType });

        const req = { body: { entry_id: 13, data: { message: 'Talkset — corrected' } } } as unknown as Request;
        const res = createMockRes();

        await updateEntry(req, res as Response, mockNext);

        expectSingleRefetch('marker-update');
      }
    );

    // A co-host join pushes a refetch when `addDJToShow` inserted or
    // reactivated the membership row (`joined`), and nothing on a retried
    // press by an already-active co-host (BS#2633). `joined` tracks the
    // membership change, so a nameless DJ (no marker) still broadcasts.
    it('joinShow broadcasts one refetch on the co-host path when the DJ joined', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 8, end_time: null, primary_dj_id: 'someone-else' });
      mockAddDJToShow.mockResolvedValue({
        show_dj: { show_id: 8, dj_id: 'caller-dj', active: true },
        joined: true,
      });

      const req = { auth: { id: 'caller-dj' }, body: { dj_id: 'caller-dj' } } as unknown as Request;

      await joinShow(req, createMockRes() as Response, mockNext);

      expectSingleRefetch('show-transition');
    });

    it('joinShow broadcasts one refetch when starting a new show (show_start marker committed)', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
      mockStartShow.mockResolvedValue({ id: 42, primary_dj_id: 'caller-dj' });

      const req = { auth: { id: 'caller-dj' }, body: { dj_id: 'caller-dj' } } as unknown as Request;
      const res = createMockRes();

      await joinShow(req, res as Response, mockNext);

      expectSingleRefetch('show-transition');
    });

    it.each<[string, string, () => void]>([
      [
        'primary DJ (endShow commits show_end + co-host dj_leave markers)',
        'primary-dj',
        () => {
          mockEndShow.mockResolvedValue({ id: 1, end_time: new Date() });
        },
      ],
      [
        'guest DJ (dj_leave marker committed)',
        'guest-dj',
        () => {
          mockServiceLeaveShow.mockResolvedValue({ id: 99, dj_id: 'guest-dj' });
        },
      ],
    ])('leaveShow broadcasts one refetch when the caller is the %s', async (_name, djId, arrange) => {
      mockGetLatestShow.mockResolvedValue({ id: 1, end_time: null, primary_dj_id: 'primary-dj' });
      arrange();

      const req = { auth: { id: djId }, body: { dj_id: djId } } as unknown as Request;
      const res = createMockRes();

      await leaveShow(req, res as Response, mockNext);

      expectSingleRefetch('show-transition');
    });

    // The negative half: nothing committed (or nothing this channel needs), so
    // nothing broadcasts. `not.toHaveBeenCalled()` asserts no REFETCH
    // specifically — the CDC insert/update bridges live out of band in
    // services/metadata-broadcast, not behind this mock, so a track add's own
    // insert event is invisible here by construction.
    it.each<[string, () => Promise<void>]>([
      [
        'deleteEntry 404 (no row matched)',
        async () => {
          mockRemoveTrack.mockResolvedValue(undefined);
          const req = { body: { entry_id: 424242 } } as unknown as Request;
          await expect(deleteEntry(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({
            statusCode: 404,
          });
        },
      ],
      [
        'deleteEntry 400 (entry_id missing)',
        async () => {
          const req = { body: {} } as unknown as Request;
          await expect(deleteEntry(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({
            statusCode: 400,
          });
        },
      ],
      [
        'changeOrder 404 (row deleted mid-flight)',
        async () => {
          mockChangeOrder.mockResolvedValue(undefined);
          const req = { body: { entry_id: 424242, new_position: 2 } } as unknown as Request;
          await expect(changeOrder(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({
            statusCode: 404,
          });
        },
      ],
      [
        'changeOrder 400 (params missing)',
        async () => {
          const req = { body: {} } as unknown as Request;
          await expect(changeOrder(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({
            statusCode: 400,
          });
        },
      ],
      [
        'a track-only addEntry whose fill inserted zero markers',
        async () => {
          mockAddTrack.mockResolvedValue(createMockEntry(12));
          const req = {
            body: {
              artist_name: 'Stereolab',
              album_title: 'Aluminum Tunes',
              track_title: 'Pop Quiz',
              record_label: 'Drag City',
            },
          } as unknown as Request;
          await addEntry(req, createMockRes() as Response, mockNext);
        },
      ],
      [
        'addEntry 400 (no active show)',
        async () => {
          mockGetLatestShow.mockResolvedValue({ id: 1, end_time: new Date() });
          const req = { body: { message: 'Talkset' } } as unknown as Request;
          await expect(addEntry(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({
            statusCode: 400,
          });
        },
      ],
      // The refusal paths above the fill's counterpart: the same 400s, but
      // with nothing filled there is nothing committed to push for either.
      [
        'addEntry 400 (missing track_title) when the fill inserted zero markers',
        async () => {
          const req = { body: {} } as unknown as Request;
          await expect(addEntry(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({
            statusCode: 400,
          });
        },
      ],
      [
        'addEntry 400 (missing snapshot fields) when the fill inserted zero markers',
        async () => {
          const req = { body: { track_title: 'Back, Baby' } } as unknown as Request;
          await expect(addEntry(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({
            statusCode: 400,
          });
        },
      ],
      [
        'joinShow co-host retried press (addDJToShow joined=false, nothing committed)',
        async () => {
          mockGetLatestShow.mockResolvedValue({ id: 8, end_time: null, primary_dj_id: 'someone-else' });
          mockAddDJToShow.mockResolvedValue({
            show_dj: { show_id: 8, dj_id: 'caller-dj', active: true },
            joined: false,
          });
          const req = { auth: { id: 'caller-dj' }, body: { dj_id: 'caller-dj' } } as unknown as Request;
          await joinShow(req, createMockRes() as Response, mockNext);
        },
      ],
      [
        'joinShow owner retry no-op (zero writes, BS#1861 arm c)',
        async () => {
          mockGetLatestShow.mockResolvedValue({ id: 7, end_time: null, primary_dj_id: 'caller-dj' });
          const req = { auth: { id: 'caller-dj' }, body: { dj_id: 'caller-dj' } } as unknown as Request;
          await joinShow(req, createMockRes() as Response, mockNext);
        },
      ],
      // A track PATCH stays silent for the same reason a track add does: an
      // already-terminal row's UPDATE rides the CDC update bridge carrying the
      // edited columns (the trigger notifies the whole NEW row), and a
      // pending/enriching row's edit is carried by the enrichment's own
      // terminal UPDATE that follows.
      [
        'updateEntry on an enriched track row (rides the CDC update bridge)',
        async () => {
          mockUpdateEntry.mockResolvedValue({
            ...createMockEntry(14),
            entry_type: 'track',
            metadata_status: 'enriched_match',
          });
          const req = { body: { entry_id: 14, data: { track_title: 'la paradoja' } } } as unknown as Request;
          await updateEntry(req, createMockRes() as Response, mockNext);
        },
      ],
      [
        'updateEntry on a pending track row (the enrichment terminal update carries it)',
        async () => {
          mockUpdateEntry.mockResolvedValue({
            ...createMockEntry(15),
            entry_type: 'track',
            metadata_status: 'pending',
          });
          const req = { body: { entry_id: 15, data: { track_title: 'la paradoja' } } } as unknown as Request;
          await updateEntry(req, createMockRes() as Response, mockNext);
        },
      ],
      [
        'updateEntry 404 (UPDATE matched no row)',
        async () => {
          mockUpdateEntry.mockResolvedValue(undefined);
          const req = { body: { entry_id: 424242, data: { track_title: 'x' } } } as unknown as Request;
          await expect(updateEntry(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({
            statusCode: 404,
          });
        },
      ],
      [
        'updateEntry 400 (empty patch, rejected before the service runs)',
        async () => {
          const req = { body: { entry_id: 42, data: {} } } as unknown as Request;
          await expect(updateEntry(req, createMockRes() as Response, mockNext)).rejects.toMatchObject({
            statusCode: 400,
          });
        },
      ],
    ])('does not broadcast on %s', async (_name, run) => {
      await run();
      expect(mockBroadcast).not.toHaveBeenCalled();
    });
  });

  describe('does not leak internal flowsheet columns (BS#1513)', () => {
    // Fully-populated raw row + internal-column deny-list shared with the
    // projector and DJ-peek leak suites (tests/fixtures/flowsheet-row.fixture.ts)
    // so a new internal column is covered everywhere from one update site.
    const makeRawRow = () => makeFullFlowsheetRow() as unknown as Record<string, unknown>;

    const lastJsonPayload = (res: Partial<Response>) => {
      const calls = (res.json as unknown as jest.Mock).mock.calls;
      return calls[calls.length - 1][0] as Record<string, unknown>;
    };

    const expectProjected = (payload: Record<string, unknown>) => {
      for (const key of INTERNAL_FLOWSHEET_COLUMNS) {
        expect(payload).not.toHaveProperty(key);
      }
      // Client-facing fields survive.
      expect(payload).toMatchObject({
        id: 42,
        entry_type: 'track',
        artist_name: 'Juana Molina',
        track_title: 'la paradoja',
        artwork_url: 'https://example.com/art.jpg',
        // Client-facing per the FlowsheetEntryResponse SSOT (rationale in the
        // flowsheet-projection.ts module docstring).
        metadata_status: 'enriched_match',
      });
    };

    it('addEntry projects the raw insert row (message branch)', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 42, end_time: null });
      mockAddTrack.mockResolvedValue(makeRawRow());

      const req = { body: { message: 'Talkset' } } as unknown as Request;
      const res = createMockRes();

      await addEntry(req, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(201);
      expectProjected(lastJsonPayload(res));
    });

    it('addEntry projects the raw insert row (free-form track branch)', async () => {
      mockGetLatestShow.mockResolvedValue({ id: 42, end_time: null });
      mockResolveDjNameForShow.mockResolvedValue('DJ Test');
      mockAddTrack.mockResolvedValue(makeRawRow());

      const req = {
        body: {
          artist_name: 'Juana Molina',
          album_title: 'DOGA',
          track_title: 'la paradoja',
          record_label: 'Sonamos',
        },
      } as unknown as Request;
      const res = createMockRes();

      await addEntry(req, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(201);
      expectProjected(lastJsonPayload(res));
    });

    it('deleteEntry projects the raw deleted row', async () => {
      mockRemoveTrack.mockResolvedValue(makeRawRow());

      const req = { body: { entry_id: 42 } } as unknown as Request;
      const res = createMockRes();

      await deleteEntry(req, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(200);
      expectProjected(lastJsonPayload(res));
    });

    it('updateEntry projects the raw updated row', async () => {
      mockUpdateEntry.mockResolvedValue(makeRawRow());

      const req = { body: { entry_id: 42, data: { track_title: 'la paradoja' } } } as unknown as Request;
      const res = createMockRes();

      await updateEntry(req, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(200);
      expectProjected(lastJsonPayload(res));
    });

    it('changeOrder projects the raw reordered row', async () => {
      mockChangeOrder.mockResolvedValue(makeRawRow());

      const req = { body: { entry_id: 42, new_position: 3 } } as unknown as Request;
      const res = createMockRes();

      await changeOrder(req, res as Response, mockNext);

      expect(res.status).toHaveBeenCalledWith(200);
      expectProjected(lastJsonPayload(res));
    });

    describe('updateEntry rejects empty patches (PR #1532 review follow-up)', () => {
      // An empty (or fully-filtered) patch would reach drizzle's `.set({})`,
      // which throws `No values to set` — surfacing as a 500 for what is a
      // malformed request. The controller rejects it with a 400 before the
      // service runs.
      it.each([
        ['an empty data object', {}],
        ['data omitted entirely', undefined],
        ['data containing only non-updatable keys', { metadata_status: 'enriched_match', legacy_entry_id: 1 }],
      ])('400s on %s instead of letting drizzle 500', async (_name, data) => {
        const req = { body: { entry_id: 42, data } } as unknown as Request;
        const res = createMockRes();

        await expect(updateEntry(req, res as Response, mockNext)).rejects.toMatchObject({ statusCode: 400 });
        expect(mockUpdateEntry).not.toHaveBeenCalled();
        expect(res.json).not.toHaveBeenCalled();
      });
    });

    describe('404s cleanly when the target row is missing (PR #1532 review follow-up)', () => {
      // removeTrack / updateEntry / changeOrder return `.returning()[0]` /
      // a post-commit re-read — `undefined` when no row matches (double
      // delete, PATCH racing a delete, delete landing between changeOrder's
      // commit and its confirmation read). Pre-#1532 that serialized as a
      // misleading 200-with-empty-body; with the projection it would be a
      // bare TypeError -> 500 internal_error (the BS#1271 class). Pin the
      // clean 404 instead.
      it('deleteEntry throws 404 when removeTrack matches no row', async () => {
        mockRemoveTrack.mockResolvedValue(undefined);

        const req = { body: { entry_id: 424242 } } as unknown as Request;
        const res = createMockRes();

        await expect(deleteEntry(req, res as Response, mockNext)).rejects.toBeInstanceOf(WxycError);
        await expect(deleteEntry(req, res as Response, mockNext)).rejects.toMatchObject({ statusCode: 404 });
        expect(res.json).not.toHaveBeenCalled();
      });

      it('updateEntry throws 404 when the UPDATE matches no row', async () => {
        mockUpdateEntry.mockResolvedValue(undefined);

        const req = { body: { entry_id: 424242, data: { track_title: 'x' } } } as unknown as Request;
        const res = createMockRes();

        await expect(updateEntry(req, res as Response, mockNext)).rejects.toBeInstanceOf(WxycError);
        await expect(updateEntry(req, res as Response, mockNext)).rejects.toMatchObject({ statusCode: 404 });
        expect(res.json).not.toHaveBeenCalled();
      });

      it('changeOrder throws 404 when the confirmation read finds the row deleted mid-flight', async () => {
        mockChangeOrder.mockResolvedValue(undefined);

        const req = { body: { entry_id: 424242, new_position: 2 } } as unknown as Request;
        const res = createMockRes();

        await expect(changeOrder(req, res as Response, mockNext)).rejects.toBeInstanceOf(WxycError);
        await expect(changeOrder(req, res as Response, mockNext)).rejects.toMatchObject({ statusCode: 404 });
        expect(res.json).not.toHaveBeenCalled();
      });
    });
  });
});
