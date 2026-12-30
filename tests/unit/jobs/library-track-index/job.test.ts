/**
 * jobs/library-track-index (BS#3752, BS#3753): the run that pages the catalog's
 * records, asks LML's pinned-tracklists route about their legacy ids, counts the
 * answers, and writes the track rows under `library.id` from compilation rows
 * and pins.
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

/** The two source tables, which the job reads and never writes. */
let compilationRows: Stored[] = [];
let albumRows: Stored[] = [];
/** Pages of `library` read in the current test. */
let pageReads = 0;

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
    from: (source: { library_id?: string; album_id?: string }) => {
      const read =
        source.library_id === 'compilation_track_artist.library_id'
          ? compilationRows
          : source.album_id === 'album_metadata.album_id'
            ? albumRows
            : undefined;
      if (read) {
        return {
          where: (condition: Condition) =>
            Promise.resolve(read.filter((r) => matches(r as unknown as Row, condition)).map((r) => project(r))),
        };
      }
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
      ++pageReads > 100
        ? Promise.reject(new Error('the job is not advancing through the id set'))
        : Promise.resolve(
            rows
              .slice(0, n)
              .map((row) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, row[column(v)]])))
          ),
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
  compilationRows = [];
  albumRows = [];
  pageReads = 0;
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

    expect(await loadLegacyIdPage(null, 1000)).toEqual([row(12, 7), row(7, 12)]);
  });

  it('leaves out discogs_unavailable records and counts them', async () => {
    table = [row(1, 101), row(2, 102, true), row(3, 1_000_003)];

    await main(['--dry-run']);

    expect(sentIds()).toEqual([[101, 1_000_003]]);
    expect(line('finished')).toMatchObject({ ids_sent: 2, skipped_discogs_unavailable: 1 });
  });

  it('pages on from a flagged record that ends a page, reading it once', async () => {
    table = rows(1001);
    table[999] = { ...table[999], discogs_unavailable: true };

    await main(['--dry-run']);

    expect(sentIds().map((page) => page.length)).toEqual([999, 1]);
    expect(line('finished')).toMatchObject({ pages: 2, ids_sent: 1000, skipped_discogs_unavailable: 1 });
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
  expect(doc.sql.join('?')).toBe("ts_delete(to_tsvector('simple', ?), ?::text)");
  expect(doc.values[1]).toBe('xqzj');
  // The text goes through the accent fold, cast to `text`, on its way in.
  const folded = doc.values[0] as { sql: string[]; values: { values: unknown[] }[] };
  expect(folded.sql.join('?')).toContain('normalize(');
  return folded.values[1].values[0];
};

/** Titles and credits as the job hands them to `to_tsvector`, a gap word between each two. */
const gapped = (...texts: string[]) => texts.join(' xqzj ');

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
    ['tracks', album(), gapped('la paradoja', 'eras')],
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

  it.each<[string, ReturnType<typeof track>[], string]>([
    ['a title and the next', [track(1, 'la paradoja'), track(2, 'eras')], gapped('la paradoja', 'eras')],
    [
      'a title, its credits and the next title',
      [{ ...track(1, 'la paradoja'), artist_credits: ['Juana Molina', 'Cat Power'] }, track(2, 'eras')],
      gapped('la paradoja', 'Juana Molina', 'Cat Power', 'eras'),
    ],
    // A tag may hold spaces, so an unclosed one would swallow the gap word and close in a later title.
    ['angle brackets', [track(1, 'Make <Love'), track(2, 'me> eras')], gapped('Make  Love', 'me> eras')],
    ['two angle brackets in one title', [track(1, '<Make <Love'), track(2, 'eras')], gapped(' Make  Love', 'eras')],
    [
      // Repeats change no match and use up word positions.
      'the first of each repeated title and credit',
      [
        { ...track(1, 'eras'), artist_credits: ['Stereolab'] },
        { ...track(2, 'la paradoja'), artist_credits: ['Stereolab', 'eras'] },
        track(3, 'eras'),
      ],
      gapped('eras', 'Stereolab', 'la paradoja'),
    ],
  ])('keeps a gap between %s in search_doc', async (_name, tracks, text) => {
    pins = { 12: album({ tracks }) };

    await pass();

    expect(searchDoc(7)).toBe(text);
  });

  it.each(['Cybele x', 'Cybele xq', 'Cybele xqz'])('keeps the end of %s, which the cap did not cut', async (title) => {
    pins = { 12: album({ tracks: [track(1, title)] }) };

    await pass();

    expect(searchDoc(7)).toBe(title);
  });

  // The title is 500 characters or fewer, so long credits are what fill the cap.
  it.each([1, 2, 3])('never leaves %d bytes of the gap word at the cut', async (kept) => {
    const credit = 'a'.repeat(256 * 1024 - 'eras xqzj '.length - 1 - kept);
    pins = { 12: album({ tracks: [{ ...track(1, 'eras'), artist_credits: [credit, 'Stereolab'] }] }) };

    await pass();

    expect(searchDoc(7)).toBe(gapped('eras', credit));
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

/** `damage` lands after the counting pass, as the write pass asks for its page. */
const betweenPasses = (damage: () => void) => {
  fetchMock.mockImplementationOnce(answer).mockImplementationOnce((url, init) => {
    damage();
    return answer(url, init);
  });
};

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
    table[190] = { ...table[190], discogs_unavailable: true };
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

  it('writes, not deletes, a record that gets compilation rows during the run', async () => {
    await pass();
    delete pins[12];
    atRecheck(() => cta(7, 'Cybele'));

    await pass();

    expect(deletes).toEqual([]);
    expect(data(7)).toMatchObject({ source: 'compilation', discogs_release_id: null });
    expect(line('finished')).toMatchObject({ deleted: 0, held: 0, data_only: 0, written: 1 });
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

/** A `compilation_track_artist` row. */
const cta = (
  library_id: number,
  track_title: string | null,
  track_position: string | null = null,
  artist = 'Stereolab'
) =>
  compilationRows.push({
    library_id,
    id: compilationRows.length + 1,
    track_title,
    track_position,
    artist_name: artist,
  });

const uncompile = (library_id: number) => {
  compilationRows = compilationRows.filter((r) => r.library_id !== library_id);
};

const undescribe = (album_id: number) => {
  albumRows = albumRows.filter((r) => r.album_id !== album_id);
};

const describeAlbum = (album_id: number, ...titles: string[]) => {
  undescribe(album_id);
  albumRows.push({ album_id, tracklist: titles.map((title) => ({ title, position: 'A1', duration: '4:02' })) });
};

/** The `library.id`s asked for by each read of album metadata tracklists. */
const tracklistReads = () => {
  const reads: unknown[][] = [];
  (db.select as jest.Mock).mockImplementation((fields: Record<string, string>) => {
    const chain = select(fields);
    if (!Object.values(fields).includes('album_metadata.tracklist')) {
      return chain;
    }
    return {
      from: (source: { album_id: string }) => ({
        where: (condition: Condition) => {
          reads.push(condition.inArray?.[1] ?? []);
          return (chain.from(source) as { where: (c: Condition) => unknown }).where(condition);
        },
      }),
    };
  });
  return reads;
};

const titles = (id: number) => (data(id)?.tracks as { title: string }[] | undefined)?.map((t) => t.title);

const provenance = (id: number) => {
  const stored_ = data(id);
  return stored_ && [stored_.source, stored_.source_batch ?? null, stored_.discogs_release_id ?? null, titles(id)];
};

const flag = (id: number) => {
  table = table.map((r) => (r.id === id ? { ...r, discogs_unavailable: true } : r));
};

/** Every release number stored, which is what the next run's count floor compares against. */
const releases = () =>
  [...stored.library_track_data.values()].filter((r) => r.discogs_release_id != null).map((r) => r.library_id);

describe('library-track-index track sources', () => {
  /** Record n has library.id n and legacy id 5000 + (n - 1). */
  beforeEach(() => {
    table = rows(3);
  });

  /** A first run, which must succeed, over whatever is set up. */
  const firstRun = async () => {
    await run();
    expect(process.exitCode).toBe(0);
    fetchMock.mockClear();
  };

  /** Records 1-200 pinned, so a few lost pins stay inside the count floor, and record 201 with no pin. */
  const catalog = async (setUp: () => void) => {
    table = rows(201);
    pins = Object.fromEntries(table.slice(0, 200).map((r) => [r.legacy_release_id, album()]));
    setUp();
    await firstRun();
  };

  it('gives a record compilation rows, then its pin, then album metadata, then nothing', async () => {
    await catalog(() => {
      cta(1, 'Cybele', 'A1');
      describeAlbum(1, 'Back, Baby');
    });
    expect(provenance(1)).toEqual(['compilation', null, 55, ['Cybele']]);
    expect(searchDoc(1)).toBe(gapped('Cybele', 'Stereolab'));

    uncompile(1);
    await run();
    expect(provenance(1)).toEqual(['override', 'alex-l-2026', 55, ['la paradoja', 'eras']]);
    expect(searchDoc(1)).toBe(gapped('la paradoja', 'eras'));

    delete pins[5000];
    await run();
    expect(provenance(1)).toEqual(['album_metadata', null, null, ['Back, Baby']]);
    expect(searchDoc(1)).toBe('Back, Baby');
    expect(line('finished')).toMatchObject({ written: 1, deleted: 0, held: 0 });

    undescribe(1);
    await run();
    expect(data(1)).toBeUndefined();
    expect(stored.library_track_index.has(1)).toBe(false);
    expect(line('finished')).toMatchObject({ deleted: 1, held: 0 });
  });

  it('sends LML the unflagged legacy ids only, and gives each record its own pin', async () => {
    table = [row(1, 101), row(2, 102, true), row(3, 103)];
    pins = { 101: album({ discogs_release_id: 1 }), 102: album(), 103: album({ discogs_release_id: 3 }) };

    await run();

    expect(sentIds()).toEqual([
      [101, 103],
      [101, 103],
    ]);
    expect([1, 2, 3].map((id) => data(id)?.discogs_release_id)).toEqual([1, undefined, 3]);
    expect(line('counted')).toMatchObject({ ids_sent: 2, pins: 2, no_pin: 0, skipped_discogs_unavailable: 1 });
  });

  it.each([[[]], [['--dry-run']]])(
    'makes no LML call for a page of flagged records, with arguments %j',
    async (args) => {
      table = [...rows(1000).map((r) => ({ ...r, discogs_unavailable: true })), row(2000, 9000)];
      cta(1, 'Cybele');
      pins = { 9000: album() };

      await run(args);

      expect(
        sentIds()
          .flat()
          .every((id) => id === 9000)
      ).toBe(true);
      expect(sentIds()).toHaveLength(args.length === 0 ? 2 : 1);
      expect(line('finished')).toMatchObject({ pages: 2, ids_sent: 1, skipped_discogs_unavailable: 1000, no_pin: 0 });
      expect(process.exitCode).toBe(0);
    }
  );

  it('gives a flagged record its compilation rows and nothing from Discogs', async () => {
    table = [row(1, 5000, true), row(2, 5001, true), row(3, 5002)];
    cta(1, 'Cybele');
    describeAlbum(1, 'eras');
    describeAlbum(2, 'eras');
    pins = { 5000: album(), 5001: album(), 5002: album() };

    await run();

    expect(provenance(1)).toEqual(['compilation', null, null, ['Cybele']]);
    expect(data(2)).toBeUndefined();
  });

  it.each<[string, () => void]>([
    ['a healthy run', () => undefined],
    ['a count floor that refuses', () => unpin(2, 30)],
  ])('drops the Discogs rows of a newly flagged record on %s', async (_name, damage) => {
    table = rows(40);
    pins = Object.fromEntries(table.map((r) => [r.legacy_release_id, album()]));
    cta(3, 'Cybele');
    await firstRun();
    flag(1);
    flag(2);
    flag(3);
    damage();

    await run();

    expect([data(1), data(2)]).toEqual([undefined, undefined]);
    expect([stored.library_track_index.has(1), stored.library_track_index.has(2)]).toEqual([false, false]);
    expect(provenance(3)).toEqual(['compilation', null, null, ['Cybele']]);
    expect(lines.find((l) => l.step === 'write_page')).toBeDefined();
  });

  it('drops the Discogs rows of a flagged record on a first run', async () => {
    cta(3, 'Cybele');
    stored.library_track_data.set(1, { library_id: 1, source: 'override', fingerprint: 'x', discogs_release_id: null });
    flag(1);
    pins = { 5001: album() };

    await pass();

    expect(data(1)).toBeUndefined();
    expect(line('finished')).toMatchObject({ deleted: 1, held: 0 });
  });

  it('carries a compilation edit to the index on the next run', async () => {
    cta(1, 'Cybele', 'A1');
    pins = { 5001: album() };
    await firstRun();
    const before = data(1)?.fingerprint;
    cta(1, 'Cybele', 'A1', 'Cat Power');

    await pass();

    expect(data(1)?.fingerprint).not.toBe(before);
    expect(searchDoc(1)).toBe(gapped('Cybele', 'Stereolab', 'Cat Power'));
    expect(line('finished')).toMatchObject({ written: 1 });

    await pass();

    expect(writtenTables()).toEqual([]);
  });

  it('deletes both rows when compilation rows are all removed, although the count floor refuses', async () => {
    await catalog(() => cta(201, 'Cybele'));
    expect(stored.library_track_index.has(201)).toBe(true);
    uncompile(201);
    unpin(0, 11);

    await run();

    expect(data(201)).toBeUndefined();
    expect(stored.library_track_index.has(201)).toBe(false);
    expect(line('held')).toMatchObject({ deleted: 1, held: 11 });
    expect(process.exitCode).toBe(1);
  });

  it('writes edited compilation rows, although the count floor refuses', async () => {
    await catalog(() => cta(201, 'Cybele'));
    cta(201, 'eras');
    unpin(0, 11);

    await run();

    expect(provenance(201)).toEqual(['compilation', null, null, ['Cybele', 'eras']]);
  });

  it.each<[string, () => void]>([
    ['is removed', () => undescribe(201)],
    ['loses its titles', () => describeAlbum(201)],
    ['belongs to a newly flagged record', () => flag(201)],
    [
      'belongs to a record that gains a pin outside the cache',
      () => (pins[5200] = album({ in_cache: false, tracks: [] })),
    ],
  ])('deletes an album metadata row whose tracklist %s, although the count floor refuses', async (_name, change) => {
    await catalog(() => describeAlbum(201, 'eras'));
    expect(provenance(201)).toEqual(['album_metadata', null, null, ['eras']]);
    change();
    unpin(0, 11);

    await run();

    expect(data(201)).toBeUndefined();
    expect(stored.library_track_index.has(201)).toBe(false);
    expect(line('held')).toMatchObject({ deleted: 1, held: 11 });
    expect(process.exitCode).toBe(1);
  });

  it('writes a changed tracklist, although the count floor refuses', async () => {
    await catalog(() => describeAlbum(201, 'eras'));
    describeAlbum(201, 'Cybele');
    unpin(0, 11);

    await run();

    expect(provenance(201)).toEqual(['album_metadata', null, null, ['Cybele']]);
    expect(searchDoc(201)).toBe('Cybele');
  });

  it('writes and deletes album metadata rows on a first run, and counts none towards the floor', async () => {
    describeAlbum(1, 'eras');
    stored.library_track_data.set(2, { library_id: 2, source: 'album_metadata', fingerprint: 'x' });
    pins = { 5002: album() };

    await pass();

    expect(provenance(1)).toEqual(['album_metadata', null, null, ['eras']]);
    expect(data(2)).toBeUndefined();
    expect(releases()).toEqual([3]);
    expect(line('finished')).toMatchObject({ deleted: 1, held: 0 });
  });

  it.each<[string, () => void]>([
    ['the counting pass', () => unpin(0, 11)],
    ['the write pass', () => betweenPasses(() => unpin(0, 11))],
  ])('leaves a lost pin off album metadata when %s refuses, night after night', async (_name, damage) => {
    // The pinned records that will lose their pin have album metadata, and record 201's row already comes from it.
    // Record 2 is also a compilation whose rows are then removed.
    await catalog(() => {
      describeAlbum(201, 'eras');
      for (let id = 1; id <= 11; id++) {
        describeAlbum(id, 'Back, Baby');
      }
      cta(2, 'Cybele');
    });
    const baseline = releases();
    uncompile(2);
    damage();

    for (const night of [1, 2]) {
      await run();

      expect([night, releases()]).toEqual([night, baseline]);
      expect(line('held')).toMatchObject({ held: 11, deleted: 0 });
      expect(provenance(1)).toEqual(['override', 'alex-l-2026', 55, ['la paradoja', 'eras']]);
      expect(provenance(2)).toEqual(['override', null, 55, []]);
      expect(provenance(201)).toEqual(['album_metadata', null, null, ['eras']]);
      expect(process.exitCode).toBe(1);
    }
  });

  it('keeps the pin of a record with album metadata that gets its pin back during the run', async () => {
    await catalog(() => describeAlbum(1, 'eras'));
    delete pins[5000];
    fetchMock
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce((url, init) => {
        pins[5000] = album();
        return answer(url, init);
      });

    await run();

    expect(provenance(1)).toEqual(['override', 'alex-l-2026', 55, ['la paradoja', 'eras']]);
    expect(line('finished')).toMatchObject({ kept: 1, held: 0, deleted: 0, written: 0 });
  });

  it('counts a lost pin that album metadata would replace in --dry-run, but not as a delete', async () => {
    await catalog(() => {
      describeAlbum(1, 'eras');
      describeAlbum(201, 'eras');
    });
    undescribe(201);
    unpin(0, 2);

    await run(['--dry-run']);

    expect(line('finished')).toMatchObject({ removed_pins: 2, would_delete: 1 + 1, held: 0 });
  });

  /** Fails the second write page, after two counting pages and the first write page. */
  const failLatePage = () =>
    fetchMock
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(() => Promise.reject(new Error('socket hang up')));

  it('keeps album metadata tracks in place when a later page fails, the record gaining an empty tracklist', async () => {
    table = rows(1001);
    pins = Object.fromEntries(table.slice(1, 200).map((r) => [r.legacy_release_id, album()]));
    describeAlbum(1, 'eras');
    await firstRun();
    pins[5000] = album({ tracks: [] });
    failLatePage();

    await run();

    expect(process.exitCode).toBe(1);
    expect(provenance(1)).toEqual(['album_metadata', null, null, ['eras']]);

    await run();

    expect(provenance(1)).toEqual(['override', 'alex-l-2026', 55, []]);
    expect(searchDoc(1)).toBe('');
  });

  it('deletes an album metadata row only after the last page when the record gains a pin outside the cache', async () => {
    table = rows(1001);
    pins = Object.fromEntries(table.slice(1, 200).map((r) => [r.legacy_release_id, album()]));
    describeAlbum(1, 'eras');
    await firstRun();
    pins[5000] = album({ in_cache: false, tracks: [] });
    failLatePage();

    await run();

    expect(provenance(1)).toEqual(['album_metadata', null, null, ['eras']]);

    await run();

    expect(data(1)).toBeUndefined();
    expect(stored.library_track_index.has(1)).toBe(false);
  });

  it.each<[string, () => Promise<void>]>([
    ['the write pass', () => pass()],
    ['--dry-run', () => run(['--dry-run'])],
  ])('reads no tracklists for a page where every record has a pin, in %s', async (_name, go) => {
    pins = { 5000: album(), 5001: album({ tracks: [] }), 5002: album({ in_cache: false, tracks: [] }) };
    const reads = tracklistReads();

    await go();

    expect(reads).toEqual([]);
  });

  it('reads the tracklists only of records that can use one, once per page', async () => {
    table = [row(1, 5000), row(2, 5001, true), row(3, 5002), row(4, 5003), row(5, 5004)];
    cta(3, 'Cybele');
    pins = { 5000: album() };
    const reads = tracklistReads();

    await pass();

    expect(reads).toEqual([[4, 5]]);
  });

  it('keeps the release of a compilation row whose pin left the cache', async () => {
    cta(1, 'Cybele');
    pins = { 5000: album(), 5001: album() };
    await firstRun();
    pins[5000] = album({ in_cache: false, tracks: [] });
    cta(1, 'eras');

    await pass();

    expect(provenance(1)).toEqual(['compilation', null, 55, ['Cybele', 'eras']]);
  });

  it('empties the tracks of removed compilation rows when the pin is outside the cache, keeping the release', async () => {
    cta(1, 'Cybele');
    pins = { 5000: album(), 5001: album() };
    await firstRun();
    uncompile(1);
    pins[5000] = album({ in_cache: false, tracks: [] });

    await pass();

    expect(provenance(1)).toEqual(['override', 'alex-l-2026', 55, []]);
    expect(searchDoc(1)).toBe('');
    await pass();
    expect(writtenTables()).toEqual([]);
  });

  it.each<[string, () => void]>([
    ['the counting pass', () => unpin(0, 11)],
    ['the write pass', () => betweenPasses(() => unpin(0, 11))],
  ])('holds every lost pin when %s refuses, logs each, and holds it again the next night', async (_name, damage) => {
    // Records 1 and 2 are compilations, record 3 has its pin only.
    await catalog(() => {
      cta(1, 'Cybele');
      cta(2, 'Cybele');
    });
    const baseline = releases();
    uncompile(2);
    for (const id of [1, 2, 3]) {
      stored.library_track_index.delete(id);
    }
    damage();

    await run();

    const kept = lines.filter((l) => l.step === 'kept');
    const said = (id: number) => ({ ...kept.find((l) => l.library_id === id) });
    expect(
      kept.map((l) => [l.library_id, l.legacy_release_id, l.reason] as number[]).sort(([a], [b]) => a - b)
    ).toEqual(Array.from({ length: 11 }, (_, i) => [i + 1, 5000 + i, 'no_pin']));
    // Each line says what the run did: the page rebuilt record 1, record 2 was emptied, record 3 was not touched.
    expect([1, 2, 3].map((id) => [said(id).message, said(id).indexed])).toEqual([
      ['kept the stored release', undefined],
      ['kept the stored release', undefined],
      ['kept the stored tracks', false],
    ]);
    // Only the record with compilation tracks to remove is asked about again.
    expect(sentIds().slice(2)).toEqual([[5001]]);
    expect(line('held')).toMatchObject({ held: 11, kept: 11, deleted: 0 });
    expect(releases()).toEqual(baseline);
    expect(provenance(1)).toEqual(['compilation', null, 55, ['Cybele']]);
    expect(provenance(2)).toEqual(['override', null, 55, []]);
    expect(provenance(3)).toEqual(['override', 'alex-l-2026', 55, ['la paradoja', 'eras']]);

    // The same damage the next night: the baseline has not moved, so it is refused again.
    await run();

    expect(line('held')).toMatchObject({ held: 11, deleted: 0 });
    expect(releases()).toEqual(baseline);
    expect(process.exitCode).toBe(1);
  });

  it.each<[string, () => void]>([
    ['gone', () => delete pins[5000]],
    ['outside the cache', () => (pins[5000] = album({ in_cache: false, tracks: [] }))],
  ])('keeps removed compilation tracks in place when a later page fails, the pin %s', async (_name, damage) => {
    table = rows(1001);
    pins = Object.fromEntries(table.slice(0, 200).map((r) => [r.legacy_release_id, album()]));
    cta(1, 'Cybele');
    await firstRun();
    uncompile(1);
    damage();
    // Two counting pages and the first write page answer; the second write page fails.
    fetchMock
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(() => Promise.reject(new Error('socket hang up')));

    await run();

    expect(process.exitCode).toBe(1);
    expect(provenance(1)).toEqual(['compilation', null, 55, ['Cybele']]);
  });

  it('does not ask again about a row that is empty because the pinned tracklist is', async () => {
    pins = { 5000: album({ tracks: [] }) };
    await pass();
    fetchMock.mockClear();

    await pass();

    expect(sentIds()).toHaveLength(1);
  });

  it('deletes a record with removed compilation rows, a pin outside the cache and no stored release', async () => {
    cta(1, 'Cybele');
    await pass();
    uncompile(1);
    pins = { 5000: album({ in_cache: false, tracks: [] }) };

    await pass();

    expect(data(1)).toBeUndefined();
    expect(line('finished')).toMatchObject({ deleted: 1, kept: 0 });
  });

  it('keeps the release when a pin outside the cache goes between the page and the second visit', async () => {
    cta(1, 'Cybele');
    pins = { 5000: album() };
    await pass();
    uncompile(1);
    pins[5000] = album({ in_cache: false, tracks: [] });
    fetchMock.mockImplementationOnce(answer).mockImplementationOnce((url, init) => {
      delete pins[5000];
      return answer(url, init);
    });

    await pass();

    expect(provenance(1)).toEqual(['override', null, 55, []]);
    expect(line('finished')).toMatchObject({ held: 1, deleted: 0 });
  });

  it('moves every lost pin to its next source when the floors hold', async () => {
    await catalog(() => {
      cta(1, 'Cybele');
      cta(2, 'Cybele');
    });
    uncompile(2);
    unpin(0, 4);
    pins[5004] = album();

    await run();

    expect(provenance(1)).toEqual(['compilation', null, null, ['Cybele']]);
    expect([data(2), data(3), data(4)]).toEqual([undefined, undefined, undefined]);
    expect(line('finished')).toMatchObject({ deleted: 3, held: 0, kept: 0, data_only: 1, written: 0 });
    expect(process.exitCode).toBe(0);
  });

  it('leaves a lost pin until after the last page, so a failed page moves nothing', async () => {
    table = rows(1001);
    pins = { 5000: album(), 5001: album(), 6000: album() };
    cta(1, 'Cybele');
    await run();
    fetchMock.mockClear();
    delete pins[5000];
    delete pins[5001];
    fetchMock
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(() => Promise.reject(new Error('socket hang up')));

    await run();

    expect(releases()).toEqual([1, 2, 1001]);
    expect(data(2)).toMatchObject({ source: 'override' });
    expect(process.exitCode).toBe(1);
  });

  it('writes no compilation rows and drops no flagged row below the pass floor', async () => {
    pins = { 5001: album({ tracks: [] }) };
    stored.library_track_data.set(3, { library_id: 3, source: 'override', fingerprint: 'x', discogs_release_id: 55 });
    flag(3);
    cta(1, 'Cybele');

    await run();

    expect([...writes, ...deletes]).toEqual([]);
    expect(line('failed')?.message).toMatch(/pass floor/);
  });

  it.each<[string, () => void, () => void]>([
    ['whose flag is cleared', () => flag(1), () => (table[0] = row(1, 5000))],
    ['that is flagged', () => uncompile(1), () => flag(1)],
  ])('leaves for the next run a record %s during the run', async (_name, before, during) => {
    cta(1, 'Cybele');
    pins = { 5001: album() };
    await firstRun();
    stored.library_track_data.set(1, { ...data(1), source: 'override' });
    compilationRows = [];
    before();
    fetchMock.mockImplementationOnce(answer).mockImplementationOnce((url, init) => {
      during();
      return answer(url, init);
    });
    // A third record with nothing left, so the second visit asks LML something.
    stored.library_track_data.set(3, { library_id: 3, source: 'compilation', fingerprint: 'x' });

    await pass();

    expect(data(1)).toBeDefined();
    expect(data(3)).toBeUndefined();
  });

  it('does not delete a record that another run gave an override row, when the floors refuse', async () => {
    await catalog(() => cta(201, 'Cybele'));
    uncompile(201);
    unpin(0, 11);
    // The counting pass, the write pass, then the second visit.
    fetchMock
      .mockImplementationOnce(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce((url, init) => {
        stored.library_track_data.set(201, { ...data(201), source: 'override', discogs_release_id: 55 });
        return answer(url, init);
      });

    await run();

    expect(sentIds()).toHaveLength(3);
    expect(data(201)).toMatchObject({ source: 'override', discogs_release_id: 55 });
    expect(deletes).toEqual([]);
  });

  /** Runs `change` as the transaction after the last page opens. */
  const atSecondVisit = (change: () => void) =>
    (db.transaction as jest.Mock).mockImplementationOnce((run_) => {
      change();
      return transaction(run_ as (tx: unknown) => Promise<unknown>);
    });

  it('reads the sources again inside the transaction that would delete', async () => {
    cta(1, 'Cybele');
    pins = { 5001: album() };
    await firstRun();
    compilationRows = [];
    atSecondVisit(() => cta(1, 'eras'));

    await pass();

    expect(titles(1)).toEqual(['eras']);
    expect(line('finished')).toMatchObject({ written: 1, deleted: 0 });
  });

  it('reads the tracklist again inside the transaction that would delete', async () => {
    describeAlbum(1, 'eras');
    pins = { 5001: album() };
    await firstRun();
    undescribe(1);
    atSecondVisit(() => describeAlbum(1, 'Cybele'));

    await pass();

    expect(titles(1)).toEqual(['Cybele']);
    expect(line('finished')).toMatchObject({ written: 1, deleted: 0 });
  });

  it.each<[string, Partial<NonNullable<Pin>>]>([
    ['with an empty tracklist', { tracks: [] }],
    ['outside the cache', { in_cache: false, tracks: [] }],
  ])('keeps album metadata rows when a pin %s is gone again by the second visit', async (_name, over) => {
    describeAlbum(1, 'eras');
    pins = { 5001: album(), 5002: album() };
    await pass();
    const index = stored.library_track_index.get(1);
    pins[5000] = album(over);
    fetchMock.mockImplementationOnce(answer).mockImplementationOnce((url, init) => {
      delete pins[5000];
      return answer(url, init);
    });
    const reads = tracklistReads();

    await pass();

    expect(provenance(1)).toEqual(['album_metadata', null, null, ['eras']]);
    expect(stored.library_track_index.get(1)).toBe(index);
    expect([...writes, ...deletes]).toEqual([]);
    // The page saw a pin, so only the second visit reads the tracklist.
    expect(reads).toEqual([[1]]);
  });

  it('reads the tracklist on the transaction it was given, not on the pool', async () => {
    describeAlbum(1, 'eras');
    pins = { 5001: album() };
    await firstRun();
    undescribe(1);
    const inTransaction = jest.fn(select);
    (db.transaction as jest.Mock).mockImplementationOnce((run_) =>
      (run_ as (tx: unknown) => Promise<unknown>)({ ...db, select: inTransaction, transaction })
    );

    await pass();

    expect(inTransaction.mock.calls.filter(([fields]) => 'tracklist' in fields)).toHaveLength(1);
    expect(data(1)).toBeUndefined();
  });

  it('counts a record deleted from the library before the second visit, and writes nothing for it', async () => {
    cta(1, 'Cybele');
    pins = { 5001: album() };
    await firstRun();
    compilationRows = [];
    atSecondVisit(() => (table = table.filter((r) => r.id !== 1)));

    await pass();

    expect(line('finished')).toMatchObject({ record_gone: 1, deleted: 0, written: 0 });
    expect(writtenTables()).toEqual([]);
  });

  it('cuts titles and search text from compilation rows too', async () => {
    cta(1, 'a'.repeat(501));
    for (let i = 0; i < 1200; i++) {
      cta(2, 'eras', 'A1', `${i} ${'Stereolab '.repeat(25)}`);
    }
    pins = { 9999: album() };
    table.push(row(4, 9999));

    await run();

    expect(titles(1)).toEqual(['a'.repeat(500)]);
    expect(Buffer.byteLength(searchDoc(2) as string)).toBe(256 * 1024);
    expect(line('text_capped')).toMatchObject({ library_id: 2 });
  });

  it('reads each source once per page', async () => {
    table = rows(1001);
    pins = { 5000: album() };
    (db.select as jest.Mock).mockClear();

    await run();

    const reads = (column: string) =>
      (db.select as jest.Mock).mock.calls.filter(([fields]) => Object.values(fields as object).includes(column)).length;
    expect(reads('compilation_track_artist.track_title')).toBe(2);
    expect(reads('library_track_data.fingerprint')).toBe(2);
  });

  // Lost pins start at record 1. Record 201 loses its compilation rows and record 40 is flagged.
  // Record 1 moves to its compilation rows, so of the lost pins only 2, 3 and 4 are deletes.
  it.each([
    ['both floors hold', 0, { count_floor_holds: true, removed_pins: 4, would_delete: 3 + 2, held: 0 }],
    ['the count floor refuses', 7, { count_floor_holds: false, removed_pins: 11, would_delete: 2, held: 11 }],
  ])('--dry-run counts what would be deleted and held when %s', async (_name, more, report) => {
    await catalog(() => {
      cta(1, 'Cybele');
      cta(201, 'Cybele');
      // No pin and no compilation rows: it holds no row, so there is nothing to delete.
      table.push(row(202, 9999));
    });
    uncompile(201);
    flag(40);
    unpin(0, 4);
    unpin(4, more);

    await run(['--dry-run']);

    expect([...writes, ...deletes]).toEqual([]);
    expect(line('finished')).toMatchObject(report);
  });
});

describe('library-track-index typo lists', () => {
  const TYPO_TABLES = /library_song_title|library_song_word|library_search_text/;
  /** Every statement the run put to the database that names one of the four lists. */
  const typoStatements = () =>
    [db.execute, db.insert, db.update, db.delete, db.select]
      .flatMap((call) => (call as jest.Mock).mock.calls)
      .map(([statement]) => JSON.stringify(statement))
      .filter((text) => TYPO_TABLES.test(text));
  const writing = () => typoStatements().filter((text) => /INSERT|DELETE|UPDATE|ANALYZE/.test(text));

  const setSwitch = (value: string | undefined) => {
    if (value === undefined) {
      delete process.env.LIBRARY_TRACK_INDEX_TYPO_LISTS_ENABLED;
    } else {
      process.env.LIBRARY_TRACK_INDEX_TYPO_LISTS_ENABLED = value;
    }
  };

  /** What each list statement answers with. */
  let found = { added: 0, removed: 0, changed: 0 };

  beforeEach(() => {
    table = rows(3);
    pins = { 5000: album(), 5001: album(), 5002: album() };
    found = { added: 0, removed: 0, changed: 0 };
    (db.execute as jest.Mock).mockImplementation(() => Promise.resolve([found]));
    setSwitch('true');
  });

  it.each(
    [undefined, '', 'false', 'TRUE', '1'].flatMap((value): [string | undefined, string[]][] => [
      [value, []],
      [value, ['--dry-run']],
    ])
  )('names none of the four tables when the switch is %j, with arguments %j', async (value, args) => {
    setSwitch(value);

    await run(args);

    expect(typoStatements()).toEqual([]);
    expect(line('finished')).not.toHaveProperty('typo_lists');
    expect(process.exitCode).toBe(0);
  });

  it('brings each of the four tables in line after the writes, one statement each', async () => {
    let storedWhenFirstListed: number | undefined;
    (db.execute as jest.Mock).mockImplementation((statement) => {
      if (TYPO_TABLES.test(JSON.stringify(statement))) {
        storedWhenFirstListed ??= stored.library_track_data.size;
      }
      return Promise.resolve([found]);
    });

    await run();

    expect(storedWhenFirstListed).toBe(3);
    expect(typoStatements()).toHaveLength(4);
    expect(line('finished')).toMatchObject({
      typo_lists: {
        library_song_title_record: found,
        library_song_title: found,
        library_song_word: found,
        library_search_text: found,
      },
    });
  });

  it.each([
    ['a row was added', { added: 1, removed: 0, changed: 0 }, 4],
    ['a row was removed', { added: 0, removed: 1, changed: 0 }, 4],
    ['a row was changed', { added: 0, removed: 0, changed: 1 }, 4],
    ['nothing differed', { added: 0, removed: 0, changed: 0 }, 0],
  ])('analyzes the lists when %s', async (_name, counts, analyzed) => {
    found = counts;

    await run();

    const analyze = typoStatements().filter((text) => text.includes('ANALYZE'));
    expect(analyze).toHaveLength(analyzed > 0 ? 1 : 0);
  });

  it('only counts on a dry run, per table', async () => {
    found = { added: 5, removed: 2, changed: 1 };

    await run(['--dry-run']);

    expect(typoStatements()).toHaveLength(4);
    expect(writing()).toEqual([]);
    expect(line('finished')).toMatchObject({ typo_lists: { library_search_text: found } });
  });

  it('touches none of the four tables when the pass floor refuses the run', async () => {
    pins = { 5000: album({ tracks: [] }), 5001: album(), 5002: album() };

    await run();

    expect(typoStatements()).toEqual([]);
    expect(line('failed')?.message).toMatch(/pass floor/);
    expect(process.exitCode).toBe(1);
  });

  it('still brings them in line when the count floor holds deletes and the run exits 1', async () => {
    await run();
    jest.clearAllMocks();
    delete pins[5000];

    await run();

    expect(typoStatements()).toHaveLength(4);
    expect(line('failed')?.message).toMatch(/count floor/);
    expect(process.exitCode).toBe(1);
  });

  it('exits 1 when a list statement fails, and still analyzes the lists already changed', async () => {
    found = { added: 1, removed: 0, changed: 0 };
    let listed = 0;
    (db.execute as jest.Mock).mockImplementation((statement) => {
      const text = JSON.stringify(statement);
      if (TYPO_TABLES.test(text) && !text.includes('ANALYZE') && ++listed === 3) {
        return Promise.reject(new Error('disk full'));
      }
      return Promise.resolve([found]);
    });

    await run();

    expect(line('failed')?.message).toMatch(/disk full/);
    expect(typoStatements().filter((text) => text.includes('ANALYZE'))).toHaveLength(1);
    expect(process.exitCode).toBe(1);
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
