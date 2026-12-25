/**
 * jobs/library-track-index (BS#3752, BS#3753): the run that pages the catalog's
 * legacy ids through LML's pinned-tracklists route, counts them, and writes the
 * track rows under `library.id`.
 *
 * The real LML client runs against a stubbed `fetch`. `db` is backed by small
 * in-memory tables: `db.select` applies the query's own projection, filters,
 * order and limit, so sending the wrong column changes what LML gets.
 * `db.insert` upserts only the columns the conflict clause names, and
 * `db.update` and `db.delete` touch only rows that exist, so writing under the
 * wrong id or leaving a column out of the update shows in the rows.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { db, closeDatabaseConnection } from '@wxyc/database';
import * as lmlClient from '@wxyc/lml-client';
import { main } from '../../../../jobs/library-track-index/job';
import { loadLegacyIdPage } from '../../../../jobs/library-track-index/query';
import { runWritePass } from '../../../../jobs/library-track-index/write';

interface Row {
  id: number;
  legacy_release_id: number;
  discogs_unavailable: boolean;
}

type Condition = {
  and?: (Condition | undefined)[];
  eq?: [string, unknown];
  gt?: [string, number];
  inArray?: [string, unknown[]];
  isNotNull?: string;
};

const column = (ref: string) => ref.slice(ref.indexOf('.') + 1) as keyof Row;

const matches = (row: Row, condition: Condition | undefined): boolean => {
  if (condition === undefined) {
    return true;
  }
  if (condition.and) {
    return condition.and.every((c) => matches(row, c));
  }
  if (condition.eq) {
    return row[column(condition.eq[0])] === condition.eq[1];
  }
  if (condition.gt) {
    return (row[column(condition.gt[0])] as number) > condition.gt[1];
  }
  if (condition.inArray) {
    return condition.inArray[1].includes(row[column(condition.inArray[0])]);
  }
  if (condition.isNotNull) {
    return row[column(condition.isNotNull)] != null;
  }
  throw new Error(`unexpected condition ${JSON.stringify(condition)}`);
};

let table: Row[] = [];

type Stored = Record<string, unknown>;
type TableName = 'library_track_data' | 'library_track_index';

let stored: Record<TableName, Map<number, Stored>>;
/** One entry per row an upsert wrote, in order. */
let writes: { table: TableName; library_id: number }[] = [];
/** One entry per row a delete removed, in order. */
let deletes: { table: TableName; library_id: number }[] = [];

const nameOf = (target: unknown) => column_table((target as { library_id: string }).library_id);
const column_table = (ref: string) => ref.slice(0, ref.indexOf('.')) as TableName;

const upsert = (target: unknown) => ({
  values: (values: Stored[]) => ({
    onConflictDoUpdate: ({ set }: { set: Stored }) => {
      const name = nameOf(target);
      for (const value of values) {
        const id = value.library_id as number;
        const old = stored[name].get(id);
        const updated = old && { ...old, ...Object.fromEntries(Object.keys(set).map((k) => [k, value[k]])) };
        stored[name].set(id, updated ?? value);
        writes.push({ table: name, library_id: id });
      }
      return Promise.resolve();
    },
  }),
});

const update = (target: unknown) => ({
  set: (values: Stored) => ({
    where: (condition: Condition) => {
      const name = nameOf(target);
      const changed: Stored[] = [];
      for (const [id, old] of stored[name]) {
        if (matches(old as unknown as Row, condition)) {
          stored[name].set(id, { ...old, ...values });
          writes.push({ table: name, library_id: id });
          changed.push({ library_id: id });
        }
      }
      return { returning: () => Promise.resolve(changed) };
    },
  }),
});

const remove = (target: unknown) => ({
  where: (condition: Condition) => {
    const name = nameOf(target);
    const gone: Stored[] = [];
    for (const [id, old] of stored[name]) {
      if (matches(old as unknown as Row, condition)) {
        stored[name].delete(id);
        deletes.push({ table: name, library_id: id });
        gone.push({ library_id: id });
      }
    }
    return Object.assign(Promise.resolve(), { returning: () => Promise.resolve(gone) });
  },
});

/** Restores both tables when the callback throws, as a real transaction would. */
const transaction = async (run: (tx: unknown) => Promise<unknown>) => {
  const before = {
    library_track_data: new Map(stored.library_track_data),
    library_track_index: new Map(stored.library_track_index),
  };
  const written = writes.length;
  const deleted = deletes.length;
  try {
    return await run(db);
  } catch (err) {
    stored = before;
    writes.length = written;
    deletes.length = deleted;
    throw err;
  }
};

const select = (fields: Record<string, string>) => {
  let rows = [...table];
  // A column of `library_track_index` in a data row's projection comes from the left join.
  const project = (row: Stored) =>
    Object.fromEntries(
      Object.entries(fields).map(([k, v]) => {
        const source =
          column_table(v) === 'library_track_index' ? stored.library_track_index.get(row.library_id as number) : row;
        return [k, source?.[column(v)] ?? null];
      })
    );
  const chain = {
    from: (source: { library_id?: string }) => {
      if (source.library_id === 'library_track_data.library_id') {
        const data = [...stored.library_track_data.values()] as unknown as Row[];
        const joined = {
          leftJoin: () => joined,
          where: (condition: Condition) => {
            const found = data.filter((row) => matches(row, condition));
            return Promise.resolve(
              'total' in fields ? [{ total: found.length }] : found.map((row) => project({ ...row }))
            );
          },
        };
        return joined;
      }
      return chain;
    },
    where: (condition: Condition) => {
      rows = rows.filter((row) => matches(row, condition));
      return chain;
    },
    for: () =>
      Promise.resolve(
        rows.map((row) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, row[column(v)]])))
      ),
    orderBy: (order: { asc: string }) => {
      rows.sort((a, b) => Number(a[column(order.asc)]) - Number(b[column(order.asc)]));
      return chain;
    },
    limit: (n: number) =>
      Promise.resolve(
        rows.slice(0, n).map((row) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, row[column(v)]])))
      ),
    // The count query is awaited without a limit.
    then: (resolve: (value: unknown) => unknown) => resolve([{ total: rows.length }]),
  };
  return chain;
};

const row = (id: number, legacy_release_id: number, discogs_unavailable = false): Row => ({
  id,
  legacy_release_id,
  discogs_unavailable,
});

const rows = (n: number) => Array.from({ length: n }, (_, i) => row(i + 1, 5000 + i));

const track = (sequence: number, title: string) => ({ sequence, position: `A${sequence}`, title, artist_credits: [] });

const pin = (in_cache: boolean, titles: string[] = []) => ({
  discogs_release_id: 55,
  source: 'alex-l-2026',
  in_cache,
  tracks: titles.map((title, i) => track(i + 1, title)),
});

/** legacy id -> pin; an unlisted id has none. */
let pins: Record<number, ReturnType<typeof pin>> = {};

const requestedIds = (init?: RequestInit) =>
  (JSON.parse(init?.body as string) as { legacy_release_ids: number[] }).legacy_release_ids;

const answer = (_url: unknown, init?: RequestInit) => {
  // No test needs a hundred pages: a cursor that does not advance fails here instead of spinning.
  if (fetchMock.mock.calls.length > 100) {
    return Promise.reject(new Error('the job is not advancing through the id set'));
  }
  const results = requestedIds(init).map((id) => ({ legacy_release_id: id, pin: pins[id] ?? null }));
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ results }) } as unknown as Response);
};

const fetchMock = jest.fn(answer);
const originalFetch = global.fetch;
const originalEnv = { ...process.env };

let lines: Record<string, unknown>[] = [];

const sentIds = () => fetchMock.mock.calls.map(([, init]) => requestedIds(init));

const line = (step: string) => lines.find((l) => l.step === step);

beforeEach(() => {
  table = [];
  pins = {};
  lines = [];
  stored = { library_track_data: new Map(), library_track_index: new Map() };
  writes = [];
  deletes = [];
  process.env.LIBRARY_METADATA_URL = 'http://lml.test:8000';
  process.env.LIBRARY_TRACK_INDEX_REFRESH_ENABLED = 'true';
  process.exitCode = undefined;
  fetchMock.mockImplementation(answer);
  global.fetch = fetchMock;
  (db.select as jest.Mock).mockImplementation(select);
  (db.insert as jest.Mock).mockImplementation(upsert);
  (db.update as jest.Mock).mockImplementation(update);
  (db.delete as jest.Mock).mockImplementation(remove);
  (db.transaction as jest.Mock).mockImplementation(transaction);
  (db.execute as jest.Mock).mockImplementation(() => Promise.resolve([]));
  const capture = (chunk: string | Uint8Array) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8');
    if (text.startsWith('{')) {
      lines.push(JSON.parse(text) as Record<string, unknown>);
    }
    return true;
  };
  jest.spyOn(process.stdout, 'write').mockImplementation(capture);
  jest.spyOn(process.stderr, 'write').mockImplementation(capture);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  global.fetch = originalFetch;
  process.env = { ...originalEnv };
  process.exitCode = 0;
});

describe('library-track-index --dry-run', () => {
  it('sends library.legacy_release_id, never library.id', async () => {
    // Record 7 carries card 12, and 12 is also the library.id of another record.
    table = [row(7, 12), row(12, 40)];

    await main(['--dry-run']);

    expect(sentIds()).toEqual([[12, 40]]);
  });

  // Each record's legacy id is the other's library.id, so a swap in either direction changes a pair or the request.
  it('pairs each legacy id with its own record library.id', async () => {
    table = [row(12, 7), row(7, 12)];

    expect(await loadLegacyIdPage(null, 1000)).toEqual([
      { id: 12, legacy_release_id: 7 },
      { id: 7, legacy_release_id: 12 },
    ]);
  });

  it('leaves out discogs_unavailable records and counts them', async () => {
    table = [row(1, 101), row(2, 102, true), row(3, 1_000_003)];

    await main(['--dry-run']);

    expect(sentIds()).toEqual([[101, 1_000_003]]);
    expect(line('finished')).toMatchObject({ ids_sent: 2, skipped_discogs_unavailable: 1 });
  });

  it.each([
    [0, []],
    [1000, [1000]],
    [1001, [1000, 1]],
    [2500, [1000, 1000, 500]],
  ])('pages %i ids in legacy id order, each once, as %j', async (n, sizes) => {
    table = rows(n).reverse();

    await main(['--dry-run']);

    expect(sentIds().map((page) => page.length)).toEqual(sizes);
    expect(sentIds().flat()).toEqual(rows(n).map((r) => r.legacy_release_id));
    expect(line('finished')).toMatchObject({ ids_sent: n, pages: sizes.length });
    expect(process.exitCode).toBe(0);
  });

  it('reports what LML returned, by kind of pin', async () => {
    table = rows(6);
    pins = {
      5000: pin(true, ['la paradoja', 'eras']),
      5001: pin(true, ['Back, Baby']),
      5002: pin(true),
      5003: pin(false),
    };

    await main(['--dry-run']);

    expect(line('finished')).toMatchObject({
      ids_sent: 6,
      pages: 1,
      pins: 4,
      pins_with_tracks: 2,
      pins_without_tracks: 1,
      pins_outside_cache: 1,
      no_pin: 2,
      skipped_discogs_unavailable: 0,
      tracks: 3,
    });
  });

  it('labels each call library-track-index, so it gets the class 5 timeout', async () => {
    const getPinnedTracklists = jest.spyOn(lmlClient, 'getPinnedTracklists');
    table = rows(2);

    await main(['--dry-run']);

    expect(getPinnedTracklists).toHaveBeenCalledWith([5000, 5001], { caller: 'library-track-index' });
  });

  it('writes nothing and sends no budget header', async () => {
    table = rows(1);

    await main(['--dry-run']);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://lml.test:8000/api/v1/identity/pinned-tracklists');
    expect(init?.headers).not.toHaveProperty('X-Caller-Budget-Ms');
    for (const write of [db.insert, db.update, db.delete, db.execute, db.transaction]) {
      expect(write).not.toHaveBeenCalled();
    }
    expect(line('finished')?.message).toMatch(/nothing was written/);
    expect(closeDatabaseConnection).toHaveBeenCalled();
  });

  it.each([503, 500, 401])('ends the run on a %i from LML, with a logged error and exit 1', async (status) => {
    table = rows(2500);
    fetchMock.mockImplementationOnce(answer).mockImplementation(() =>
      Promise.resolve({
        ok: false,
        status,
        statusText: 'nope',
        text: () => Promise.resolve(''),
      } as unknown as Response)
    );

    await main(['--dry-run']);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(line('failed')).toMatchObject({ level: 'error' });
    expect(line('finished')).toBeUndefined();
    expect(process.exitCode).toBe(1);
    expect(closeDatabaseConnection).toHaveBeenCalled();
  });

  it('ends the run with exit 1 when the database read fails, logging the cause', async () => {
    (db.select as jest.Mock).mockImplementation(() => {
      throw new Error('Failed query: select', { cause: new Error('connection refused') });
    });

    await main(['--dry-run']);

    expect(line('failed')?.message).toMatch(/Failed query: select \[cause: connection refused\]/);
    expect(process.exitCode).toBe(1);
  });
});

type Pin = ReturnType<typeof pin> | null;

const album = (over: Partial<NonNullable<Pin>> = {}) => ({ ...pin(true, ['la paradoja', 'eras']), ...over });

const run = async (args: string[] = []) => {
  writes.length = 0;
  deletes.length = 0;
  lines = [];
  process.exitCode = undefined;
  await main(args);
};

/** A counting pass that passes both floors, so a test of the row rules needs no healthy majority around them. */
const HEALTHY = { pins: 100, pins_with_tracks: 100, pins_outside_cache: 0 };

const lookup = (ids: number[]) => lmlClient.getPinnedTracklists(ids);

/** The write pass alone, its counts logged as the `finished` line. */
const pass = async (pageSize = 1000) => {
  writes.length = 0;
  deletes.length = 0;
  lines = [];
  const log = (level: string, step: string, message: string, extra: Record<string, unknown> = {}) => {
    lines.push({ level, step, message, ...extra });
  };
  const counts = await runWritePass(lookup, pageSize, log, HEALTHY);
  lines.push({ step: 'finished', ...counts });
};

const writtenTables = () => writes.map((w) => w.table).sort();

const data = (id: number) => stored.library_track_data.get(id);

/** The text bound into the `to_tsvector` call that built a record's `search_doc`. */
const searchDoc = (id: number) => {
  const doc = stored.library_track_index.get(id)?.search_doc as { sql: string[]; values: unknown[] };
  expect(doc.sql.join('?')).toBe("to_tsvector('simple', ?)");
  return doc.values[0];
};

const BOTH: TableName[] = ['library_track_data', 'library_track_index'];
const DATA: TableName[] = ['library_track_data'];

describe('library-track-index write pass', () => {
  beforeEach(() => {
    // Record 7 carries card 12, which is also the library.id of another record.
    table = [row(7, 12), row(12, 40)];
  });

  it('writes both rows under library.id, never under the legacy id sent to LML', async () => {
    pins = { 12: album() };

    await run();

    expect(sentIds()).toEqual([
      [12, 40],
      [12, 40],
    ]);
    expect([...stored.library_track_data.keys()]).toEqual([7]);
    expect([...stored.library_track_index.keys()]).toEqual([7]);
    expect(data(7)).toMatchObject({
      library_id: 7,
      source: 'override',
      source_batch: 'alex-l-2026',
      discogs_release_id: 55,
      tracks: [
        { title: 'la paradoja', position: 'A1', artist_credits: [] },
        { title: 'eras', position: 'A2', artist_credits: [] },
      ],
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(line('finished')).toMatchObject({ pins: 1, written: 1, data_only: 0, unchanged: 0, kept: 0, deleted: 0 });
    expect(process.exitCode).toBe(0);
  });

  const retitled = album({ tracks: [track(1, 'la paradoja'), track(2, 'Eras')] });
  const recredited = album({
    tracks: [track(1, 'la paradoja'), { ...track(2, 'eras'), artist_credits: ['Stereolab'] }],
  });
  const gone = null;
  const uncached = album({ in_cache: false, tracks: [] });
  const emptied = album({ tracks: [] });

  it.each<[string, Pin, Pin, TableName[], string]>([
    ['a new record', gone, album(), BOTH, 'written'],
    ['a changed title', album(), retitled, BOTH, 'written'],
    ['a changed credit', album(), recredited, BOTH, 'written'],
    ['an unchanged pin', album(), album(), [], 'unchanged'],
    ['a pin moved to another batch', album(), album({ source: 'md-user-1' }), DATA, 'data_only'],
    ['a pin moved to a release with the same tracks', album(), album({ discogs_release_id: 56 }), DATA, 'data_only'],
    ['a release outside the cache against a non-empty row', album(), uncached, [], 'kept'],
    ['an empty tracklist against a non-empty row', album(), emptied, [], 'kept'],
    ['a first sight of an empty tracklist', gone, emptied, BOTH, 'written'],
    ['an empty tracklist seen twice', emptied, emptied, [], 'unchanged'],
    ['an empty row whose release goes missing', emptied, uncached, [], 'none'],
    ['a first sight of a release outside the cache', gone, uncached, [], 'none'],
    ['a record that never had a pin', gone, gone, [], 'none'],
  ])('handles %s', async (_name, before, after, expected, count) => {
    pins = before ? { 12: before } : {};
    await pass();
    const old = data(7);
    pins = after ? { 12: after } : {};

    await pass();

    expect(writtenTables()).toEqual(expected);
    expect(line('finished')).toMatchObject(
      Object.fromEntries(['written', 'data_only', 'unchanged', 'kept'].map((k) => [k, k === count ? 1 : 0]))
    );
    if (expected.length === 0) {
      expect(data(7)).toBe(old);
    } else {
      expect(data(7)).toMatchObject({
        source_batch: after?.source,
        discogs_release_id: after?.discogs_release_id,
        tracks: after?.tracks.map(({ title, position, artist_credits }) => ({ title, position, artist_credits })),
      });
      // What was stored is what the next run compares against.
      await pass();
      expect(writtenTables()).toEqual([]);
    }
  });

  it.each([
    ['not_in_cache', uncached],
    ['empty_tracklist', emptied],
  ])('logs a kept row with the reason %s and both ids', async (reason, after) => {
    pins = { 12: album() };
    await pass();
    pins = after ? { 12: after } : {};

    await pass();

    expect(line('kept')).toMatchObject({ level: 'warn', library_id: 7, legacy_release_id: 12, reason });
  });

  it('updates a row whose stored source differs', async () => {
    pins = { 12: album() };
    await pass();
    stored.library_track_data.set(7, { ...data(7), source: 'album_metadata' });

    await pass();

    expect(writtenTables()).toEqual(DATA);
    expect(data(7)).toMatchObject({ source: 'override' });
  });

  it("rebuilds a missing pair of rows from a music director's pin", async () => {
    pins = { 12: album() };
    await pass();
    stored.library_track_data.delete(7);
    stored.library_track_index.delete(7);
    pins = { 12: album({ source: 'md-user-1', discogs_release_id: 99 }) };

    await pass();

    expect(writtenTables()).toEqual(BOTH);
    expect(data(7)).toMatchObject({ source_batch: 'md-user-1', discogs_release_id: 99 });
  });

  it.each<[string, Pin, string]>([
    ['tracks', album(), 'la paradoja eras'],
    ['an empty tracklist', album({ tracks: [] }), ''],
  ])('writes both rows again for a data row of %s with no index row', async (_name, current, text) => {
    pins = { 12: current };
    await pass();
    stored.library_track_index.delete(7);

    await pass();

    expect(writtenTables()).toEqual(BOTH);
    expect(searchDoc(7)).toBe(text);
    expect(line('finished')).toMatchObject({ written: 1, data_only: 0, unchanged: 0 });
  });

  it('leaves neither row when the pair is deleted before a data-only write, and rebuilds it next run', async () => {
    pins = { 12: album() };
    await pass();
    pins = { 12: album({ source: 'md-user-1' }) };
    (db.transaction as jest.Mock).mockImplementationOnce((run_) => {
      stored.library_track_data.delete(7);
      stored.library_track_index.delete(7);
      return transaction(run_ as (tx: unknown) => Promise<unknown>);
    });

    await pass();

    expect(stored.library_track_data.size + stored.library_track_index.size).toBe(0);
    expect(line('finished')).toMatchObject({ data_only: 0 });

    await pass();

    expect(writtenTables()).toEqual(BOTH);
    expect(data(7)).toMatchObject({ source_batch: 'md-user-1' });
  });

  it('builds search_doc from the titles and credits', async () => {
    pins = {
      12: album({ tracks: [{ ...track(1, 'la paradoja'), artist_credits: ['Juana Molina'] }, track(2, 'eras')] }),
    };

    await pass();

    expect(searchDoc(7)).toBe('la paradoja Juana Molina eras');
  });

  it.each([
    ['500 characters', 'a'.repeat(500), 'a'.repeat(500)],
    ['501 characters', 'a'.repeat(501), 'a'.repeat(500)],
    ['a 274,000 character title', 'a'.repeat(274_000), 'a'.repeat(500)],
    // Cutting by UTF-16 units would leave half a surrogate pair, which jsonb refuses.
    ['a pair straddling the cap', `${'a'.repeat(499)}\u{1F3B6}b`, `${'a'.repeat(499)}\u{1F3B6}`],
  ])('caps a title of %s', async (_name, title, capped) => {
    pins = { 12: album({ tracks: [track(1, title)] }) };

    await pass();

    expect(data(7)?.tracks).toEqual([{ title: capped, position: 'A1', artist_credits: [] }]);
    expect(searchDoc(7)).toBe(capped);
  });

  it('counts the whole id set before it writes anything', async () => {
    table = rows(1001);
    pins = { 5000: album(), 6000: album() };
    const fetchesAtWrite: number[] = [];
    (db.insert as jest.Mock).mockImplementation((target) => {
      fetchesAtWrite.push(fetchMock.mock.calls.length);
      return upsert(target);
    });

    await run();

    expect(sentIds().map((page) => page.length)).toEqual([1000, 1, 1000, 1]);
    // Two count pages and the first write page, then the second write page.
    expect(fetchesAtWrite).toEqual([3, 3, 4, 4]);
    expect(lines.filter((l) => l.step === 'counted' || l.step === 'finished').map((l) => l.step)).toEqual([
      'counted',
      'finished',
    ]);
    expect(line('counted')).toMatchObject({ pins: 2, pins_with_tracks: 2 });
  });

  it('writes nothing when the counting pass fails', async () => {
    table = rows(1001);
    pins = { 5000: album() };
    fetchMock.mockImplementationOnce(answer).mockImplementationOnce(() => Promise.reject(new Error('reset')));

    await run();

    expect(db.insert).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('keeps the committed pages, analyzes them and exits 1 when LML fails in the write pass', async () => {
    table = rows(1001);
    pins = { 5000: album(), 6000: album() };
    fetchMock
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(() => Promise.reject(new Error('socket hang up')));

    await run();

    expect([...stored.library_track_data.keys()]).toEqual([1]);
    expect([...stored.library_track_index.keys()]).toEqual([1]);
    expect(line('failed')?.message).toMatch(/socket hang up/);
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it.each(BOTH)('leaves a record with neither row when the %s write fails, and logs the cause', async (failing) => {
    pins = { 12: album() };
    (db.insert as jest.Mock).mockImplementation((target) => {
      if (nameOf(target) === failing) {
        throw new Error('Failed query: insert', { cause: new Error('deadlock detected') });
      }
      return upsert(target);
    });

    await run();

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(stored.library_track_data.size + stored.library_track_index.size).toBe(0);
    expect(line('failed')?.message).toMatch(/Failed query: insert \[cause: deadlock detected\]/);
    expect(db.execute).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('analyzes both tables after a run that wrote, and issues no write at all when nothing changed', async () => {
    pins = { 12: album() };
    await run();
    expect(db.execute).toHaveBeenCalledTimes(1);
    const [[statement]] = (db.execute as jest.Mock).mock.calls as [[{ sql: string[]; values: unknown[] }]];
    expect(statement.sql.join('?')).toBe('ANALYZE ?, ?');
    jest.clearAllMocks();

    await run();

    for (const write of [db.insert, db.update, db.delete, db.execute, db.transaction]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it('logs the run failure, not the ANALYZE failure that follows it', async () => {
    table = rows(1001);
    pins = { 5000: album() };
    fetchMock
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(() => Promise.reject(new Error('socket hang up')));
    (db.execute as jest.Mock).mockImplementation(() => Promise.reject(new Error('analyze refused')));

    await run();

    expect(line('analyze_failed')?.message).toMatch(/analyze refused/);
    expect(line('failed')?.message).toMatch(/socket hang up/);
    expect(process.exitCode).toBe(1);
  });
});

/** `n` records, every one pinned with tracks, already indexed. */
const indexed = async (n: number) => {
  table = rows(n);
  pins = Object.fromEntries(table.map((r) => [r.legacy_release_id, album()]));
  await run();
  fetchMock.mockClear();
};

const unpin = (from: number, count: number) => {
  for (let id = from; id < from + count; id++) {
    delete pins[5000 + id];
  }
};

const repin = (from: number, count: number, next: NonNullable<Pin>) => {
  for (let id = from; id < from + count; id++) {
    pins[5000 + id] = next;
  }
};

const sizes = () => [stored.library_track_data.size, stored.library_track_index.size];

describe('library-track-index floors', () => {
  // Record 200 (legacy id 5199) always has a changed title, so a test can tell whether the write pass ran.
  const retitle = () => {
    pins[5199] = album({ tracks: [track(1, 'Back, Baby')] });
  };

  it.each<[string, () => void, number, number]>([
    ['a healthy repeat run', () => unpin(0, 1), 1, 0],
    ['exactly 99% of pins with tracks', () => repin(0, 2, album({ tracks: [] })), 0, 0],
    ['exactly 95% of the previous pins', () => unpin(0, 10), 10, 0],
  ])('deletes on %s', async (_name, damage, deleted, held) => {
    await indexed(200);
    damage();
    retitle();

    await run();

    expect(line('finished')).toMatchObject({ deleted, held, written: 1 });
    expect(sizes()).toEqual([200 - deleted, 200 - deleted]);
    expect(process.exitCode).toBe(0);
  });

  it.each<[string, () => void]>([
    ['tracks mostly empty', () => repin(0, 150, album({ tracks: [] }))],
    ['many releases missing from the cache', () => repin(0, 100, album({ in_cache: false, tracks: [] }))],
    ['just under 99% of pins with tracks', () => repin(0, 3, album({ tracks: [] }))],
    ['no pins at all', () => (pins = {})],
  ])('writes and deletes nothing with %s, and fails', async (_name, damage) => {
    await indexed(200);
    retitle();
    damage();
    unpin(180, 1);

    await run();

    expect([...writes, ...deletes]).toEqual([]);
    expect(line('failed')?.message).toMatch(/pass floor.*nothing was written or deleted/);
    expect(process.exitCode).toBe(1);
  });

  it('still writes on a short pin count, holds the deletes and fails, naming the counts', async () => {
    await indexed(200);
    unpin(0, 11);
    retitle();

    await run();

    expect(deletes).toEqual([]);
    expect(writtenTables()).toEqual(BOTH);
    expect(sizes()).toEqual([200, 200]);
    expect(line('held')).toMatchObject({ held: 11, deleted: 0, written: 1, kept: 11 });
    expect(line('failed')?.message).toMatch(/count floor held 11 delete.*189.*200/);
    expect(line('finished')).toBeUndefined();
    expect(process.exitCode).toBe(1);
  });

  it('counts only pins in the cache towards the count floor', async () => {
    await indexed(200);
    unpin(0, 10);
    repin(10, 1, album({ in_cache: false, tracks: [] }));

    await run();

    expect(deletes).toEqual([]);
    expect(line('failed')?.message).toMatch(/count floor held 10 delete.*189 pins.*counting pass.*200/);
  });

  /** `damage` lands after the counting pass, as the write pass asks for its page. */
  const betweenPasses = (damage: () => void) => {
    fetchMock.mockImplementationOnce(answer).mockImplementationOnce((url, init) => {
      damage();
      return answer(url, init);
    });
  };

  it.each<[string, () => void, number]>([
    ['a handful of pins is removed', () => unpin(0, 3), 3],
    ['the pins fall to exactly 95%', () => unpin(0, 10), 10],
  ])('still deletes when %s between the passes', async (_name, damage, deleted) => {
    await indexed(200);
    betweenPasses(damage);

    await run();

    expect(line('finished')).toMatchObject({ deleted, held: 0 });
    expect(process.exitCode).toBe(0);
  });

  it.each<[string, () => void, number]>([
    ['pins are lost', () => unpin(0, 11), 11],
    ['every other pin is lost', () => (pins = {}), 199],
    ['releases leave the cache', () => (repin(0, 10, album({ in_cache: false, tracks: [] })), unpin(10, 1)), 1],
  ])('keeps the writes, holds the deletes and fails when %s between the passes', async (_name, damage, held) => {
    await indexed(200);
    pins[5199] = album({ tracks: [track(1, 'Back, Baby')] });
    betweenPasses(() => {
      damage();
      pins[5198] = album({ tracks: [track(1, 'eras')] });
    });

    await run();

    expect(deletes).toEqual([]);
    expect(writtenTables().length).toBeGreaterThan(0);
    expect(line('held')).toMatchObject({ held, deleted: 0 });
    expect(line('failed')?.message).toMatch(new RegExp(`count floor held ${held} delete.*write pass.*previous 200`));
    expect(process.exitCode).toBe(1);
  });

  it.each([[[]], [['--dry-run']]])('reads the stored rows of a page once, with arguments %j', async (args) => {
    await indexed(2);
    (db.select as jest.Mock).mockClear();

    await run(args);

    const reads = (db.select as jest.Mock).mock.calls.filter(([fields]) => 'fingerprint' in (fields as object));
    expect(reads).toHaveLength(1);
  });

  it('holds the deletes of a first run, which is not a failure', async () => {
    table = rows(2);
    pins = { 5000: album() };
    stored.library_track_data.set(2, { library_id: 2, source: 'override', discogs_release_id: null, fingerprint: 'x' });

    await run();

    expect(deletes).toEqual([]);
    expect(line('finished')).toMatchObject({ deleted: 0, held: 1, written: 1 });
    expect(process.exitCode).toBe(0);
  });

  it('deletes nothing when a late page fails', async () => {
    await indexed(1001);
    unpin(0, 1);
    fetchMock
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(() => Promise.reject(new Error('socket hang up')));

    await run();

    expect(deletes).toEqual([]);
    expect(sizes()).toEqual([1001, 1001]);
    expect(line('failed')?.message).toMatch(/socket hang up/);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    ['both floors hold', 1, { pass_floor_holds: true, count_floor_holds: true, would_delete: 1, held: 0 }],
    ['the count floor refuses', 11, { pass_floor_holds: true, count_floor_holds: false, would_delete: 0, held: 11 }],
  ])('--dry-run reports when %s, writes nothing and exits 0', async (_name, removed, report) => {
    await indexed(200);
    unpin(0, removed);

    await run(['--dry-run']);

    expect(line('finished')).toMatchObject({ ...report, previous_pins_in_cache: 200, pins_in_cache: 200 - removed });
    expect([...writes, ...deletes]).toEqual([]);
    expect(process.exitCode).toBe(0);
  });

  it('--dry-run reports a pass floor that refuses', async () => {
    await indexed(200);
    repin(0, 150, album({ tracks: [] }));
    unpin(150, 1);

    await run(['--dry-run']);

    expect(line('finished')).toMatchObject({ pass_floor_holds: false, would_delete: 0, held: 1 });
    expect(process.exitCode).toBe(0);
  });
});

describe('library-track-index deletes', () => {
  /** Pinned records nothing happens to, so one or two removals stay inside the count floor. */
  const bystanders = Array.from({ length: 40 }, (_, i) => row(100 + i, 1000 + i));
  const BYSTANDERS = bystanders.length;

  beforeEach(() => {
    table = [row(7, 12), row(12, 40), ...bystanders];
    pins = { 12: album(), 40: album(), ...Object.fromEntries(bystanders.map((r) => [r.legacy_release_id, album()])) };
  });

  it.each([
    ['tracks', album()],
    ['an empty tracklist', album({ tracks: [] })],
  ])('deletes both rows of a record with %s whose pin is gone, data first, then analyzes', async (_name, before) => {
    pins[12] = before;
    await pass();
    delete pins[12];
    jest.clearAllMocks();

    await pass();

    expect(deletes).toEqual([
      { table: 'library_track_data', library_id: 7 },
      { table: 'library_track_index', library_id: 7 },
    ]);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(line('finished')).toMatchObject({ deleted: 1, held: 0, kept: 0, unchanged: 1 + BYSTANDERS });
    expect(data(7)).toBeUndefined();
    expect(data(12)).toBeDefined();
  });

  it.each(['album_metadata', 'compilation'])('never deletes a row whose source is %s', async (source) => {
    await pass();
    stored.library_track_data.set(7, { ...data(7), source });
    delete pins[12];

    await pass();

    expect(deletes).toEqual([]);
    expect(line('finished')).toMatchObject({ deleted: 0, held: 0, kept: 1 });
  });

  /** Runs `change` as the delete-time lookup is made: after the counting page and the write page. */
  const atRecheck = (change: () => void) => {
    fetchMock.mockClear();
    fetchMock.mockImplementationOnce(answer).mockImplementationOnce((url, init) => {
      change();
      return answer(url, init);
    });
  };

  it('keeps a record that got a pin during the run', async () => {
    await pass();
    delete pins[12];
    atRecheck(() => (pins[12] = album()));

    await pass();

    expect(deletes).toEqual([]);
    expect(line('kept')).toMatchObject({ library_id: 7, legacy_release_id: 12, reason: 'pin_added' });
    expect(line('finished')).toMatchObject({ deleted: 0, held: 0, kept: 1 });
  });

  it('keeps the rows of a record flagged discogs_unavailable during the run', async () => {
    await pass();
    delete pins[12];
    atRecheck(() => (table[0] = row(7, 12, true)));

    await pass();

    expect(deletes).toEqual([]);
    expect(line('finished')).toMatchObject({ deleted: 0, held: 0 });
  });

  it('keeps a row whose source changes during the run', async () => {
    await pass();
    delete pins[12];
    atRecheck(() => stored.library_track_data.set(7, { ...data(7), source: 'compilation' }));

    await pass();

    expect(deletes).toEqual([]);
    expect(line('finished')).toMatchObject({ deleted: 0, held: 0 });
  });

  it('asks again for, and deletes, one batch at a time', async () => {
    await pass();
    delete pins[12];
    delete pins[40];
    fetchMock.mockClear();

    await pass(1);

    expect(sentIds()).toHaveLength(table.length + 2);
    expect(sentIds().slice(-2)).toEqual([[12], [40]]);
    expect(line('finished')).toMatchObject({ deleted: 2 });
  });

  it('skips and counts a record deleted between the read and the write', async () => {
    (db.transaction as jest.Mock).mockImplementationOnce((run_) => {
      table = table.filter((r) => r.id !== 7);
      return transaction(run_ as (tx: unknown) => Promise<unknown>);
    });

    await pass();

    expect(data(7)).toBeUndefined();
    expect(stored.library_track_index.has(7)).toBe(false);
    expect(sizes()).toEqual([1 + BYSTANDERS, 1 + BYSTANDERS]);
    expect(line('finished')).toMatchObject({ written: 1 + BYSTANDERS, record_gone: 1 });
  });

  it('writes nothing when every record of a page is gone', async () => {
    (db.transaction as jest.Mock).mockImplementationOnce((run_) => {
      table = [];
      return transaction(run_ as (tx: unknown) => Promise<unknown>);
    });

    await pass();

    expect(db.insert).not.toHaveBeenCalled();
    expect(line('finished')).toMatchObject({ written: 0, record_gone: 2 + BYSTANDERS });
  });

  it('cuts an oversize search text, keeps the tracks and logs the record', async () => {
    pins[12] = album({ tracks: [{ ...track(1, 'eras'), artist_credits: ['Stereolab '.repeat(30_000)] }] });

    await pass();

    expect(Buffer.byteLength(searchDoc(7) as string)).toBe(256 * 1024);
    expect((data(7)?.tracks as { artist_credits: string[] }[])[0].artist_credits[0]).toHaveLength(300_000);
    expect(line('text_capped')).toMatchObject({ level: 'warn', library_id: 7, legacy_release_id: 12 });
  });

  it.each([
    [false, { indexed: false }],
    [true, {}],
  ])('logs a kept record with an index row %s', async (hasIndexRow, field) => {
    await pass();
    if (!hasIndexRow) {
      stored.library_track_index.delete(7);
    }
    pins[12] = album({ in_cache: false, tracks: [] });

    await pass();

    const kept = line('kept');
    expect(kept).toMatchObject({ library_id: 7, ...field });
    expect('indexed' in (kept as object)).toBe(!hasIndexRow);
  });
});

describe('library-track-index gates', () => {
  it.each<[string | undefined, string[]]>(
    [undefined, '', 'false', 'TRUE', '1'].flatMap((value): [string | undefined, string[]][] => [
      [value, []],
      [value, ['--dry-run']],
    ])
  )('does nothing and exits 0 when the enable flag is %j, with arguments %j', async (value, args) => {
    table = rows(3);
    if (value === undefined) {
      delete process.env.LIBRARY_TRACK_INDEX_REFRESH_ENABLED;
    } else {
      process.env.LIBRARY_TRACK_INDEX_REFRESH_ENABLED = value;
    }

    await main(args);

    expect(line('disabled')?.message).toMatch(/LIBRARY_TRACK_INDEX_REFRESH_ENABLED.*nothing was read or written/);
    expect(db.select).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it.each([[['--execute']], [['--dryrun']], [['--dry-run', '--execute']], [['']]])(
    'refuses %j, saying that nothing was written',
    async (args) => {
      table = rows(3);

      await main(args);

      expect(line('failed')?.message).toMatch(/nothing was written/);
      expect(db.select).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    }
  );
});

describe('library-track-index deploy pieces', () => {
  const root = resolve(__dirname, '../../../..');

  it('is a nightly cron job with a root Dockerfile, so the deploy arms its crontab line', () => {
    const manifest = JSON.parse(readFileSync(resolve(root, 'jobs/library-track-index/package.json'), 'utf8')) as Record<
      string,
      unknown
    >;

    expect(manifest['job-type']).toBe('cron');
    expect(manifest['cron-schedule']).toBe('37 13 * * *');
    expect(manifest['cron-memory']).toBe('512m');
    expect(existsSync(resolve(root, 'Dockerfile.library-track-index'))).toBe(true);
  });
});
