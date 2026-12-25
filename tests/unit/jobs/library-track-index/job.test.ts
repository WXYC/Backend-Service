/**
 * jobs/library-track-index (BS#3752): the dry run that pages the catalog's
 * legacy ids through LML's pinned-tracklists route and reports counts.
 *
 * The real LML client runs against a stubbed `fetch`, and `db.select` is backed
 * by a small in-memory `library` table that applies the query's own projection,
 * filters, order and limit, so sending the wrong column changes what LML gets.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { db, closeDatabaseConnection } from '@wxyc/database';
import * as lmlClient from '@wxyc/lml-client';
import { main } from '../../../../jobs/library-track-index/job';
import { loadLegacyIdPage } from '../../../../jobs/library-track-index/query';

interface Row {
  id: number;
  legacy_release_id: number;
  discogs_unavailable: boolean;
}

type Condition = { and?: (Condition | undefined)[]; eq?: [string, unknown]; gt?: [string, number] };

const column = (ref: string) => ref.replace('library.', '') as keyof Row;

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
  throw new Error(`unexpected condition ${JSON.stringify(condition)}`);
};

let table: Row[] = [];

const select = (fields: Record<string, string>) => {
  let rows = [...table];
  const chain = {
    from: () => chain,
    where: (condition: Condition) => {
      rows = rows.filter((row) => matches(row, condition));
      return chain;
    },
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
  // No test needs ten pages: a cursor that does not advance fails here instead of spinning.
  if (fetchMock.mock.calls.length > 10) {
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
  process.env.LIBRARY_METADATA_URL = 'http://lml.test:8000';
  process.env.LIBRARY_TRACK_INDEX_REFRESH_ENABLED = 'true';
  process.exitCode = undefined;
  fetchMock.mockImplementation(answer);
  global.fetch = fetchMock;
  (db.select as jest.Mock).mockImplementation(select);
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

describe('library-track-index gates', () => {
  it.each([undefined, '', 'false', 'TRUE', '1'])(
    'does nothing and exits 0 when the enable flag is %j',
    async (value) => {
      table = rows(3);
      if (value === undefined) {
        delete process.env.LIBRARY_TRACK_INDEX_REFRESH_ENABLED;
      } else {
        process.env.LIBRARY_TRACK_INDEX_REFRESH_ENABLED = value;
      }

      await main(['--dry-run']);

      expect(line('disabled')?.message).toMatch(/LIBRARY_TRACK_INDEX_REFRESH_ENABLED/);
      expect(db.select).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(0);
    }
  );

  it.each([[[]], [['--execute']], [['--dryrun']], [['--dry-run', '--execute']]])(
    'refuses %j, saying that nothing was written',
    async (args) => {
      table = rows(3);

      await main(args);

      expect(line('failed')?.message).toMatch(/no write mode.*nothing was written/);
      expect(db.select).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    }
  );
});

describe('library-track-index deploy pieces', () => {
  const root = resolve(__dirname, '../../../..');

  it('is a one-shot job with a root Dockerfile and no schedule, so the deploy arms no crontab', () => {
    const manifest = JSON.parse(readFileSync(resolve(root, 'jobs/library-track-index/package.json'), 'utf8')) as Record<
      string,
      unknown
    >;

    expect(manifest['job-type']).toBe('one-shot');
    expect(manifest).not.toHaveProperty('cron-schedule');
    expect(existsSync(resolve(root, 'Dockerfile.library-track-index'))).toBe(true);
  });
});
