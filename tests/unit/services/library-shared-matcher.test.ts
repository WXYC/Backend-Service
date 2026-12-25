/**
 * The shared catalog matcher's flat-first query path (WXYC/Backend-Service#3741), unit half: which words it keeps,
 * which SQL it emits, and that the flag-off SQL is the unchanged pre-#3741 shape. What the SQL *returns* — level
 * order, weakest word, the short-word rule, the rotation dedup — is pinned against Postgres in
 * tests/integration/library-query-shared-matcher.spec.js, because a rendered string cannot say what a predicate matches.
 */
import { jest } from '@jest/globals';
import { db } from '../../mocks/database.mock';
import { renderSql } from '../../utils/render-sql';

jest.mock('../../../apps/backend/services/library.service', () => ({
  runCatalogTrackSearchCascade: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
}));

type SpanLike = { setAttribute: jest.Mock; setAttributes: jest.Mock };
type SpanOpts = { name: string; op: string; attributes?: Record<string, unknown> };
const spanInstance: SpanLike = { setAttribute: jest.fn(), setAttributes: jest.fn() };
jest.mock('@sentry/node', () => ({
  startSpan: <T>(_opts: SpanOpts, callback: (span: SpanLike) => T | Promise<T>): Promise<T> =>
    Promise.resolve(callback(spanInstance)),
  getActiveSpan: () => spanInstance,
}));

import { searchLibrary } from '../../../apps/backend/services/library-search.service';
import { normalizeQueryWords } from '../../../apps/backend/services/library-shared-matcher.service';
import { resetConfig as resetSharedMatcherConfig } from '../../../apps/backend/config/catalogSharedMatcher';
import { resetConfig as resetAliasConfig } from '../../../apps/backend/config/catalogSearchAlias';

const execute = db.execute as unknown as jest.Mock<(query: unknown) => Promise<unknown[]>>;
const BASE = { page: 0, limit: 20, sort: 'album', order: 'asc' } as const;
const occurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

/** Runs `searchLibrary` with every `db.execute` answering `[]` and returns each rendered statement, in call order. */
async function statementsFor(q: string, overrides: Partial<Parameters<typeof searchLibrary>[0]> = {}) {
  execute.mockReset();
  execute.mockResolvedValue([]);
  await searchLibrary({ ...BASE, q, ...overrides });
  return execute.mock.calls.map((call) => renderSql(call[0]));
}

describe('shared catalog matcher', () => {
  const originalFlag = process.env.CATALOG_SHARED_MATCHER_ENABLED;
  const originalAlias = process.env.CATALOG_SEARCH_ALIAS_ENABLED;

  beforeEach(() => {
    delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
    delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
    resetSharedMatcherConfig();
    resetAliasConfig();
  });

  afterAll(() => {
    if (originalFlag === undefined) delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
    else process.env.CATALOG_SHARED_MATCHER_ENABLED = originalFlag;
    if (originalAlias === undefined) delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
    else process.env.CATALOG_SEARCH_ALIAS_ENABLED = originalAlias;
    resetSharedMatcherConfig();
    resetAliasConfig();
  });

  describe('normalizeQueryWords', () => {
    it.each([
      ['Juana Molina', ['Juana', 'Molina']],
      ['  Jessica   Pratt ', ['Jessica', 'Pratt']],
      ['the the', ['the']],
      ['The the THE', ['The']],
      ['Orb & Towers', ['Orb', 'Towers']],
      ['Stereolab - Transient / Random', ['Stereolab', 'Transient', 'Random']],
      ['& - /', []],
      ['!!! ???', []],
      ['', []],
    ])('%j keeps %j', (q, expected) => {
      expect(normalizeQueryWords(q)).toEqual(expected);
    });
  });

  describe('flag on, bare-word query', () => {
    beforeEach(() => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
      resetSharedMatcherConfig();
    });

    it('runs one data statement and one count statement, and stops there when the match found rows', async () => {
      execute.mockReset();
      execute
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ total: 3 }])
        .mockResolvedValue([]);
      const result = await searchLibrary({ ...BASE, q: 'Juana Molina' });

      expect(execute).toHaveBeenCalledTimes(2);
      expect(result.total).toBe(3);
    });

    it('builds a MATERIALIZED match CTE ranked by the weakest word', async () => {
      const [data] = await statementsFor('Juana Molina');

      expect(data).toContain('matched AS MATERIALIZED');
      expect(data).toContain('GREATEST(');
    });

    it('emits whole-word, prefix and substring terms for every name column of every word', async () => {
      const [data, count] = await statementsFor('Juana Molina');

      for (const sql of [data, count]) {
        // two words x (whole-word + prefix) tsquery terms on library.search_doc
        expect(occurrences(sql, 'library.search_doc @@')).toBe(4);
        // two words x four name columns
        expect(occurrences(sql, 'ILIKE %Juana% ESCAPE')).toBe(4);
        expect(occurrences(sql, 'ILIKE %Molina% ESCAPE')).toBe(4);
      }
      expect(data).toContain('library.artist_name ILIKE');
      expect(data).toContain('library.album_title ILIKE');
      expect(data).toContain('library.label ILIKE');
      expect(data).toContain('library.alternate_artist_name ILIKE');
    });

    it('skips the substring term for a word of one or two letters', async () => {
      const [data] = await statementsFor('Ty Jessica');

      expect(occurrences(data, 'ILIKE %Ty% ESCAPE')).toBe(0);
      expect(occurrences(data, 'ILIKE %Jessica% ESCAPE')).toBe(4);
      // the short word still matches as a whole word and as a prefix
      expect(occurrences(data, 'library.search_doc @@')).toBe(4);
    });

    it.each([
      ['a repeated word counts once', 'Cat Power cat', 'Cat Power'],
      ['a word with no letter or digit is dropped', 'Orb & Towers', 'Orb Towers'],
    ])('%s', async (_label, q, equivalent) => {
      const [data, count] = await statementsFor(q);
      const [expectedData, expectedCount] = await statementsFor(equivalent);

      expect(data).toBe(expectedData);
      expect(count).toBe(expectedCount);
    });

    it.each(['& - /', '!!! ???'])('a query of only ignored words (%j) behaves as an empty query', async (q) => {
      const [data, count] = await statementsFor(q);

      expect(data).not.toContain('MATERIALIZED');
      expect(data).not.toContain('@@');
      expect(data).not.toContain('ILIKE');
      expect(count).not.toContain('@@');
    });

    it('reads neither track table', async () => {
      const [data, count] = await statementsFor('Juana Molina');

      for (const sql of [data, count]) {
        expect(sql).not.toContain('library_track_index');
        expect(sql).not.toContain('library_track_data');
      }
    });

    it('filters, sorts and counts on library and joins the view for the page only', async () => {
      const [data, count] = await statementsFor('Juana Molina');

      expect(count).not.toContain('library_artist_view');
      expect(data.indexOf('LIMIT')).toBeGreaterThan(-1);
      expect(data.indexOf('library_artist_view')).toBeGreaterThan(data.indexOf('LIMIT'));
    });

    it('keeps DISTINCT ON (id) with the rotation-bin dedup ordinal through the page join', async () => {
      const [data] = await statementsFor('Juana Molina');

      expect(occurrences(data, 'DISTINCT ON (id)')).toBe(1);
      expect(data).toMatch(/ORDER BY id ASC, CASE[^]*rotation_bin[^]*END ASC/);
    });

    it('orders by level, then album order', async () => {
      const [data] = await statementsFor('Juana Molina');

      expect(data).toContain(
        'ORDER BY matched.level ASC, library.album_title ASC, library.artist_name ASC, library.id ASC'
      );
      expect(data).toContain('ORDER BY page_level ASC, page_album ASC, page_artist ASC, id ASC');
    });

    it('counts and pages only records that hold the genre membership the view joins', async () => {
      const statements = await statementsFor('Juana Molina');

      for (const sql of statements.slice(0, 2)) {
        expect(sql).toContain('genre_artist_crossreference.genre_id = library.genre_id');
      }
    });

    it.each([
      ['sort=artist', { sort: 'artist' }],
      ['sort=plays', { sort: 'plays' }],
      ['sort=date', { sort: 'date' }],
      ['order=desc', { order: 'desc' }],
      ['on_streaming', { on_streaming: true }],
      ['missing=false', { missing: false }],
      ['missing=true', { missing: true }],
      ['genres', { genres: ['Rock'] }],
      ['formats', { formats: ['cd'] }],
      ['rotation_bins', { rotation_bins: ['H'] }],
    ] as const)('keeps a request with %s on the view query, unchanged', async (_label, overrides) => {
      // `validateEnumFilters` reads the known genre and format names.
      db.select.mockReturnValue({
        from: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([{ name: 'Rock' }, { name: 'cd' }]),
      });
      // Compares the unrendered statements: the drizzle mock's `inArray` has no SQL text.
      const callsFor = async () => {
        execute.mockReset();
        execute.mockResolvedValue([]);
        await searchLibrary({ ...BASE, q: 'Juana Molina', ...(overrides as object) });
        return JSON.stringify(execute.mock.calls);
      };
      const flagOn = await callsFor();
      delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
      resetSharedMatcherConfig();

      expect(flagOn).toBe(await callsFor());
      expect(flagOn).not.toContain('MATERIALIZED');
    });

    it('falls through to the unchanged query path when the match finds nothing', async () => {
      const statements = await statementsFor('Juana Molina');
      const flagOff = await (async () => {
        delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
        resetSharedMatcherConfig();
        return statementsFor('Juana Molina');
      })();

      // shared data + count, then exactly the statements the flag-off path runs
      expect(statements).toHaveLength(2 + flagOff.length);
      expect(statements.slice(2)).toEqual(flagOff);
    });

    it.each([
      ['a field-prefixed query', 'artist:Stereolab'],
      ['a quoted term', '"Juana Molina"'],
      ['a NOT term', 'Stereolab NOT Transient'],
      ['an OR query', 'Stereolab OR Autechre'],
      ['an empty query', ''],
    ])('does not route %s through the matcher', async (_label, q) => {
      const flagOn = await statementsFor(q);
      delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
      resetSharedMatcherConfig();
      const flagOff = await statementsFor(q);

      expect(flagOn).toEqual(flagOff);
      expect(flagOn.join('\n')).not.toContain('MATERIALIZED');
    });
  });

  describe('flag off', () => {
    it('keeps the pre-#3741 single SELECT over library_artist_view for a bare-word query', async () => {
      const [data, count, ...rest] = await statementsFor('Juana Molina');

      expect(rest).toEqual([]);
      expect(data).not.toContain('MATERIALIZED');
      expect(data).not.toContain('matched');
      expect(data).not.toContain('library.search_doc');
      // the all-field ILIKE over the view's three columns, once per word
      expect(occurrences(data, 'ILIKE %Juana% ESCAPE')).toBe(3);
      // Everything after the projection, to the byte: predicate, rotation dedup, order and page.
      const term = (column: string, word: string) => `library_artist_view.${column} ILIKE %${word}% ESCAPE '\\'`;
      const predicate = ['Juana', 'Molina']
        .map((word) => `(${['artist_name', 'album_title', 'label'].map((c) => term(c, word)).join(' OR ')})`)
        .join(' AND ');
      expect(data.replace(/\s+/g, ' ')).toContain(
        `FROM LEFT JOIN ON album_plays.album_id = library_artist_view.id WHERE (${predicate}) ) AS raw ` +
          "ORDER BY id ASC, CASE rotation_bin WHEN 'H' THEN 1 WHEN 'M' THEN 2 WHEN 'L' THEN 3 WHEN 'S' THEN 4 ELSE 5 END ASC " +
          ') AS deduped ORDER BY album_title ASC, artist_name ASC, id ASC LIMIT 20 OFFSET 0'
      );
      expect(count).toContain('SELECT COUNT(*)::int AS total FROM (');
    });

    it('is not changed by unrelated values of the flag variable', async () => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = '1';
      resetSharedMatcherConfig();
      const withJunk = await statementsFor('Juana Molina');
      delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
      resetSharedMatcherConfig();

      expect(withJunk).toEqual(await statementsFor('Juana Molina'));
    });
  });
});
