/**
 * `POST /flowsheet` with `show_id` (BS#2701), at the controller: which path a request takes, what is skipped for a late
 * entry, and the one push it sends. Authorization and placement run against real Postgres in
 * tests/integration/flowsheet-late-show-edits.spec.js.
 */
import { jest } from '@jest/globals';
import type { Request, Response } from 'express';

const show = { id: 5, end_time: null };
const row = { id: 9, show_id: 5, entry_type: 'track' };
const service = {
  getLatestShow: jest.fn<() => Promise<unknown>>(),
  authorizeNamedShow: jest.fn<(...a: unknown[]) => Promise<unknown>>(),
  addEntryToNamedShow: jest.fn<(...a: unknown[]) => Promise<unknown>>(),
  addTrack: jest.fn<(...a: unknown[]) => Promise<unknown>>(),
  addHourlyBreakpoint: jest.fn<(...a: unknown[]) => Promise<unknown>>(),
  fillMissingHourlyBreakpoints: jest.fn<(...a: unknown[]) => Promise<number>>(),
  resolveDjNameForShow: jest.fn<(...a: unknown[]) => Promise<string>>(),
  findLibraryReleasesByText: jest.fn<(...a: unknown[]) => Promise<unknown[]>>(),
};
jest.mock('../../../apps/backend/services/flowsheet.service', () => service);
const mockBroadcast = jest.fn();
jest.mock('../../../apps/backend/utils/serverEvents', () => ({
  serverEventsMgr: { broadcast: mockBroadcast },
  Topics: { liveFs: 'live-fs-topic' },
  FsEvents: { refetch: 'refetch' },
}));

import { addEntry } from '../../../apps/backend/controllers/flowsheet.controller';
import WxycError from '../../../apps/backend/utils/error';
import { nearestStationHour } from '../../../apps/backend/utils/breakpoint-generator';

const TRACK = { artist_name: 'Juana Molina', album_title: 'DOGA', track_title: 'la paradoja', record_label: 'Sonamos' };
const BREAKPOINT = { message: '2:00 PM Breakpoint', entry_type: 'breakpoint' };

const send = async (body: object) => {
  const res = { locals: {}, status: jest.fn().mockReturnThis(), json: jest.fn(), send: jest.fn() };
  const req = { auth: { id: 'dj-a' }, body } as unknown as Request;
  await addEntry(req, res as unknown as Response, jest.fn());
  return res;
};
const sources = () =>
  mockBroadcast.mock.calls.map(([, event]) => (event as { payload: { source: string } }).payload.source);

describe('addEntry with show_id (BS#2701)', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    service.getLatestShow.mockResolvedValue(show);
    service.authorizeNamedShow.mockResolvedValue(show);
    service.addEntryToNamedShow.mockResolvedValue({ entry: row, created: true, late: false, filled: 0 });
    service.addTrack.mockResolvedValue(row);
    service.addHourlyBreakpoint.mockResolvedValue({ entry: row, created: true });
    service.fillMissingHourlyBreakpoints.mockResolvedValue(0);
    service.resolveDjNameForShow.mockResolvedValue('dj a');
    service.findLibraryReleasesByText.mockResolvedValue([]);
  });

  const unwritten = () => {
    expect(service.fillMissingHourlyBreakpoints).not.toHaveBeenCalled();
    expect(service.addTrack).not.toHaveBeenCalled();
    expect(service.addEntryToNamedShow).not.toHaveBeenCalled();
  };

  test.each([
    ['a track', TRACK, 'addTrack'],
    ['a breakpoint', BREAKPOINT, 'addHourlyBreakpoint'],
  ] as const)('omitted, %s goes to the open show through the plain insert', async (_name, body, insert) => {
    await send(body);

    expect(service[insert]).toHaveBeenCalledWith(expect.objectContaining({ show_id: 5 }));
    expect(service.authorizeNamedShow).not.toHaveBeenCalled();
    expect(service.addEntryToNamedShow).not.toHaveBeenCalled();
  });

  test('named, it is written by the gated insert as the caller, into the named show', async () => {
    const res = await send({ ...TRACK, show_id: 5 });

    const caller = { id: 'dj-a', canManageFlowsheet: false };
    expect(service.authorizeNamedShow).toHaveBeenCalledWith({ show_id: 5 }, caller);
    expect(service.addEntryToNamedShow).toHaveBeenCalledWith(
      expect.objectContaining({ show_id: 5, track_title: 'la paradoja' }),
      caller,
      { show, now: expect.any(Date), callerMarksCurrentHour: false }
    );
    expect(service.getLatestShow).not.toHaveBeenCalled();
    expect(service.addTrack).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  test.each([
    ['a track', TRACK, undefined],
    ['a marker', { message: 'forged', entry_type: 'show_end' }, 'show_end'],
  ])('%s is authorized as what it is before anything is written', async (_name, body, entry_type) => {
    await send({ ...body, show_id: 5 });

    expect(service.authorizeNamedShow).toHaveBeenCalledWith({ show_id: 5, entry_type }, expect.anything());
  });

  // The show can end after the authorization, so only the write says whether the entry is late and what it filled.
  test.each([
    ['a late entry', { late: true }, ['late-add']],
    ['a track on the open show', {}, []],
    ['a track, after missed hours', { filled: 2 }, ['hourly-fill']],
    ['a marker row, after missed hours', { filled: 2, entry: { ...row, entry_type: 'talkset' } }, ['marker-add']],
    ['an hour already marked, after missed hours', { filled: 1, created: false }, ['hourly-fill']],
    ['an hour already marked', { created: false }, []],
  ])('%s is announced by what the write committed, and nothing is filled outside it', async (_name, result, pushed) => {
    service.addEntryToNamedShow.mockResolvedValue({ entry: row, created: true, late: false, filled: 0, ...result });

    await send({ ...TRACK, show_id: 5 });

    expect(service.fillMissingHourlyBreakpoints).not.toHaveBeenCalled();
    expect(sources()).toEqual(pushed);
  });

  test('the write fills up to the same instant the breakpoint row is stamped from (BS#2567)', async () => {
    await send({ ...BREAKPOINT, show_id: 5 });

    const [entry, , fill] = service.addEntryToNamedShow.mock.calls[0] as [
      { radio_hour: Date },
      unknown,
      { now: Date; callerMarksCurrentHour: boolean },
    ];
    expect(fill.callerMarksCurrentHour).toBe(true);
    expect(entry.radio_hour).toEqual(nearestStationHour(fill.now));
  });

  test.each([
    ['refused by the write', TRACK, new WxycError('no', 400)],
    ['refused for a missing field', { artist_name: 'Juana Molina' }, undefined],
  ])('an add %s sends no refetch, because its markers never committed', async (_name, body, refusal) => {
    if (refusal) {
      service.addEntryToNamedShow.mockRejectedValue(refusal);
    }

    await expect(send({ ...body, show_id: 5 })).rejects.toMatchObject({ statusCode: 400 });

    expect(service.fillMissingHourlyBreakpoints).not.toHaveBeenCalled();
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  test('a refusal comes before the hourly fill and any write', async () => {
    service.authorizeNamedShow.mockRejectedValue(new WxycError('no', 403, { code: 'closed_show' }));

    await expect(send({ ...TRACK, show_id: 5 })).rejects.toMatchObject({ statusCode: 403, code: 'closed_show' });

    unwritten();
  });

  test.each([[null], ['5'], [0], [2 ** 31]])(
    'show_id %p is a 400 and never falls back to the open show',
    async (id) => {
      await expect(send({ ...TRACK, show_id: id })).rejects.toMatchObject({ statusCode: 400 });

      unwritten();
      expect(service.getLatestShow).not.toHaveBeenCalled();
    }
  );
});
