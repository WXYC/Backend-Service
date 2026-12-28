/**
 * The shared catalog matcher's flat-first query path (WXYC/Backend-Service#3741), unit half: which words it keeps,
 * which SQL it emits, and that the flag-off SQL is the unchanged pre-#3741 shape. What the SQL *returns* — level
 * order, weakest word, the short-word rule, the rotation dedup — is pinned against Postgres in
 * tests/integration/library-query-shared-matcher.spec.js, because a rendered string cannot say what a predicate matches.
 */
import { jest } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { db } from '../../mocks/database.mock';
import { renderSql } from '../../utils/render-sql';

jest.mock('../../../apps/backend/services/library.service', () => ({
  searchLibraryByTrigramBoth: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
  runCatalogTrackSearchCascade: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
  // No guess unless a test gives the builder a statement to stand for it.
  trigramGuessRanks: jest.fn(),
}));

// No record is accented unless a test says so: the read is a statement of its own, which would shift every count here.
const readAccentedRecords = jest.fn<() => Promise<(typed: string) => string | undefined>>();
readAccentedRecords.mockResolvedValue(() => undefined);
jest.mock('../../../apps/backend/services/library-accented-records.service', () => ({
  readAccentedRecords: () => readAccentedRecords(),
}));

type SpanLike = { setAttribute: jest.Mock; setAttributes: jest.Mock };
type SpanOpts = { name: string; op: string; attributes?: Record<string, unknown> };
const spanInstance: SpanLike = { setAttribute: jest.fn(), setAttributes: jest.fn() };
jest.mock('@sentry/node', () => ({
  startSpan: <T>(_opts: SpanOpts, callback: (span: SpanLike) => T | Promise<T>): Promise<T> =>
    Promise.resolve(callback(spanInstance)),
  getActiveSpan: () => spanInstance,
}));

import { isPlainTextQuery, searchLibrary } from '../../../apps/backend/services/library-search.service';
import {
  runCatalogTrackSearchCascade,
  searchLibraryByTrigramBoth,
  trigramGuessRanks,
} from '../../../apps/backend/services/library.service';
import { buildAliasHitsCte } from '../../../apps/backend/utils/alias-hits';
import { normalizeQueryWords, planBranches } from '../../../apps/backend/services/library-shared-matcher.service';
import { CATALOG_TRACK_PARSER_CONFIG, parseSearchQuery } from '../../../apps/backend/services/search-parser.service';
import { resetConfig as resetSharedMatcherConfig } from '../../../apps/backend/config/catalogSharedMatcher';
import { resetConfig as resetAliasConfig } from '../../../apps/backend/config/catalogSearchAlias';
import { resetConfig as resetTrackIndexConfig } from '../../../apps/backend/config/catalogTrackIndexMatch';
import { shouldCaptureExpressError } from '../../../apps/backend/middleware/sentryErrorFilter';

const execute = db.execute as unknown as jest.Mock<(query: unknown) => Promise<unknown[]>>;
const BASE = { page: 0, limit: 20, sort: 'album', order: 'asc' } as const;
const occurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

/**
 * Runs `searchLibrary` with every `db.execute` answering `[]` and returns each rendered statement, in call order. It
 * asks for the second page, where the matcher's empty page is followed by its count statement.
 */
async function statementsFor(q: string, overrides: Partial<Parameters<typeof searchLibrary>[0]> = {}) {
  execute.mockReset();
  execute.mockResolvedValue([]);
  await searchLibrary({ ...BASE, page: 1, q, ...overrides });
  return execute.mock.calls.map((call) => renderSql(call[0]));
}

/** Answers `validateEnumFilters`' read of the known genre and format names. */
const knownEnums = () =>
  db.select.mockReturnValue({
    from: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([{ name: 'Rock' }, { name: 'cd' }]),
  });

describe('shared catalog matcher', () => {
  const originalFlag = process.env.CATALOG_SHARED_MATCHER_ENABLED;
  const originalAlias = process.env.CATALOG_SEARCH_ALIAS_ENABLED;
  const originalTracks = process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;

  beforeEach(() => {
    delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
    delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
    delete process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;
    resetSharedMatcherConfig();
    resetAliasConfig();
    resetTrackIndexConfig();
  });

  afterAll(() => {
    if (originalFlag === undefined) delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
    else process.env.CATALOG_SHARED_MATCHER_ENABLED = originalFlag;
    if (originalAlias === undefined) delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
    else process.env.CATALOG_SEARCH_ALIAS_ENABLED = originalAlias;
    if (originalTracks === undefined) delete process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;
    else process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED = originalTracks;
    resetSharedMatcherConfig();
    resetAliasConfig();
    resetTrackIndexConfig();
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

    it.each([0, 1])('answers page %i from one statement, which carries total and found', async (page) => {
      execute.mockReset();
      execute.mockResolvedValueOnce([{ id: 1, page_total: 3, page_found: 3 }]).mockResolvedValue([]);
      const result = await searchLibrary({ ...BASE, page, q: 'Juana Molina' });

      expect(execute).toHaveBeenCalledTimes(1);
      expect(result.total).toBe(3);
    });

    it.each([
      [0, 1, 0],
      [1, 2, 3],
    ])('counts an empty page %i with %i statement(s)', async (page, statements, total) => {
      execute.mockReset();
      execute.mockResolvedValueOnce([]).mockResolvedValue([{ total: 3, found: 3 }]);
      const result = await searchLibrary({ ...BASE, page, q: 'artist:Stereolab' });

      expect(execute).toHaveBeenCalledTimes(statements);
      expect(result.total).toBe(total);
    });

    it.each([
      ['with several families', 'Juana', 'name_count + alias_count + song_count AS page_total'],
      ['with one', 'artist:Juana', 'COUNT(*) OVER ()::int AS page_total'],
    ])('%s, the page statement counts the records', async (_label, q, fragment) => {
      process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED = 'true';
      resetTrackIndexConfig();
      const [data] = await statementsFor(q);

      expect(data.replace(/\s+/g, ' ')).toContain(fragment);
    });

    it('builds a MATERIALIZED match CTE ranked by the weakest word', async () => {
      const [data] = await statementsFor('Juana Molina');

      expect(data).toContain('matched AS MATERIALIZED');
      expect(data).toContain('GREATEST(');
    });

    it('emits whole-word, prefix and substring terms for every name column of every word', async () => {
      const [data, count] = await statementsFor('Juana Molina');

      for (const sql of [data, count]) {
        // one read of `library` per word, the level from a CASE
        expect(occurrences(sql, 'WHERE library.search_doc @@')).toBe(2);
        expect(occurrences(sql, 'THEN 1 WHEN library.search_doc @@')).toBe(2);
        expect(sql).not.toContain('GROUP BY');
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
      expect(occurrences(data, 'WHERE library.search_doc @@')).toBe(2);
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

    it.each([
      ['of', 0],
      ['it', 0],
      // two characters, punctuation included
      ['a.', 0],
      ['o)))', 4],
      ["a's", 4],
      ['R&B', 4],
      ['++t', 4],
    ])('a short word %j gets %i substring terms', async (word, terms) => {
      const [data] = await statementsFor(`${word} Jessica`);

      expect(occurrences(data, `ILIKE %${word}% ESCAPE`)).toBe(terms);
    });

    it.each([
      // the longest run of ASCII punctuation
      ['o)))', '%)))%'],
      ['+a++', '%++%'],
      ["k's", "%'%"],
      ['b%_', '%\\%\\_%'],
      // not the circled letter beside it, which case mapping may change
      ['vⓐ)', '%)%'],
    ])('a short word %j is first looked for by its punctuation, case-sensitively', async (word, run) => {
      const [data] = await statementsFor(word);

      for (const column of ['artist_name', 'album_title', 'label', 'alternate_artist_name']) {
        expect(data).toContain(`library.${column} LIKE ${run} ESCAPE`);
      }
    });

    it.each(["O'Rourke", 'ⓐⓑⓒ', 'Jessica'])('%j gets no punctuation test', async (word) => {
      const [data] = await statementsFor(word);

      expect(data).not.toMatch(/ LIKE /);
    });

    it.each(['o))) Sunn', 'of o)))', 'Sunn o))) OR o)))'])(
      '%j reads a short word by joining the chain, never through an array of its ids',
      async (q) => {
        const [data] = await statementsFor(q);

        // `= ANY` over the ids of a common word is checked one by one for every record
        expect(data).not.toContain('ANY(ARRAY(');
      }
    );

    it('chains the words of a branch, longest first, each reading only what the ones before it hold', async () => {
      const [data] = await statementsFor('of Stereolab Dots');
      const reads = [...data.matchAll(/to_tsquery\('simple', ('\w+':\*)\)/g)].map((match) => match[1]);

      expect([...new Set(reads)]).toEqual(["'Stereolab':*", "'Dots':*", "'of':*"]);
      expect(data.replace(/\s+/g, ' ')).toMatch(/GREATEST\(w0\.level, CASE[^]*INNER JOIN w0 ON w0\.id = library\.id/);
      expect(data.replace(/\s+/g, ' ')).toMatch(/INNER JOIN w1 ON w1\.id = library\.id/);
    });

    it.each(['NOT &', '& OR -'])('a query of operators and ignored words (%j) behaves as an empty query', async (q) => {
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

    it('counts and pages only records that hold the genre membership the view joins', async () => {
      const statements = await statementsFor('Juana Molina');

      for (const sql of statements.slice(0, 2)) {
        expect(sql).toContain('genre_artist_crossreference.genre_id = library.genre_id');
      }
    });

    it('runs the fallbacks, and never the view query, when the match finds nothing', async () => {
      const statements = await statementsFor('Juana Molina');

      // the page and count statements only
      expect(statements).toHaveLength(2);
      for (const sql of statements) expect(sql).toContain('matched AS MATERIALIZED');
      expect(searchLibraryByTrigramBoth).toHaveBeenCalled();
    });

    it.each<[string, Partial<Parameters<typeof searchLibrary>[0]>]>([
      ['no filter', {}],
      ['on_streaming', { on_streaming: true }],
      ['missing', { missing: true }],
      ['genres', { genres: ['Rock'] }],
      ['formats', { formats: ['cd'] }],
      ['rotation_bins', { rotation_bins: ['H'] }],
    ])('does not route an empty query with %s through the matcher', async (_label, overrides) => {
      knownEnums();
      const calls = async () => {
        execute.mockReset();
        execute.mockResolvedValue([]);
        await searchLibrary({ ...BASE, q: '', ...overrides });
        return JSON.stringify(execute.mock.calls);
      };
      const flagOn = await calls();
      delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
      resetSharedMatcherConfig();

      expect(flagOn).toBe(await calls());
      expect(flagOn).not.toContain('MATERIALIZED');
    });
  });

  describe('flag on, filters and sorts', () => {
    beforeEach(() => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
      resetSharedMatcherConfig();
      knownEnums();
    });

    // The matcher's data and count statements only: the fallback view query's `inArray` has no SQL text in the mock.
    const flat = async (overrides: object, q = 'Juana') => {
      execute.mockReset();
      execute.mockResolvedValue([]);
      await searchLibrary({ ...BASE, page: 1, q, ...overrides });
      return execute.mock.calls.slice(0, 2).map((call) => renderSql(call[0]).replace(/\s+/g, ' '));
    };
    const missing =
      'library.date_lost IS NOT NULL AND (library.date_found IS NULL OR library.date_found < library.date_lost)';
    const active = '(rotation.kill_date IS NULL OR rotation.kill_date > CURRENT_DATE)';

    it.each([
      [{ on_streaming: true }, 'library.on_streaming = true'],
      [{ on_streaming: false }, 'library.on_streaming = false'],
      [{ missing: true }, `AND ${missing}`],
      [{ missing: false }, `NOT (${missing})`],
      [{ genres: ['Rock'] }, 'library.genre_id IN (SELECT genres.id FROM WHERE genres.genre_name IN (Rock))'],
      [{ formats: ['cd'] }, 'library.format_id IN (SELECT format.id FROM WHERE format.format_name IN (cd))'],
      [
        { rotation_bins: ['H', 'S'] },
        `EXISTS (SELECT 1 FROM WHERE rotation.album_id = library.id AND rotation.rotation_bin IN (H, S) AND ${active})`,
      ],
    ])('%j bounds the page and the count with %s', async (overrides, predicate) => {
      for (const q of ['Juana', 'artist:Juana', 'NOT artist:Juana']) {
        const [data, count] = await flat(overrides, q);

        expect(data.slice(0, data.indexOf('LIMIT'))).toContain(predicate);
        expect(count).toContain(predicate);
        // outside the match, which is what NOT-only and field-only queries are
        expect(count.indexOf(predicate)).toBeGreaterThan(count.indexOf('SELECT COUNT(*)'));
      }
    });

    it('re-applies rotation_bins to the page join, before DISTINCT ON collapses the bins', async () => {
      const [data] = await flat({ rotation_bins: ['S'] });
      const [unfiltered] = await flat({});

      expect(data).toContain('WHERE library_artist_view.rotation_bin IN (S) ) AS raw ORDER BY id ASC');
      expect(unfiltered).not.toContain('library_artist_view.rotation_bin IN');
    });

    const artistName =
      'COALESCE(library.artist_name, (SELECT artists.artist_name FROM WHERE artists.id = library.artist_id))';
    const plays = 'COALESCE(album_plays.plays, 0)';

    it.each([
      ['artist', 'asc', artistName, 'library.album_title'],
      ['artist', 'desc', artistName, 'library.album_title'],
      ['album', 'asc', 'library.album_title', artistName],
      ['album', 'desc', 'library.album_title', artistName],
      ['plays', 'asc', plays, artistName],
      ['plays', 'desc', plays, artistName],
      ['date', 'asc', 'library.add_date', artistName],
      ['date', 'desc', 'library.add_date', artistName],
    ])('sort=%s order=%s orders within a level, on both sides of the page', async (sort, order, primary, secondary) => {
      const [data, count] = await flat({ sort, order });
      const direction = order.toUpperCase();

      expect(data).toContain(`${primary} AS page_primary, ${secondary} AS page_secondary`);
      expect(data).toContain(
        `ORDER BY page_level ASC, page_primary ${direction}, page_secondary ASC, page_id ASC LIMIT`
      );
      expect(data).toContain(`ORDER BY page_level ASC, page_primary ${direction}, page_secondary ASC, id ASC`);
      const join = 'LEFT JOIN ON album_plays.album_id = library.id';
      expect(data.includes(join)).toBe(sort === 'plays');
      expect(count).not.toContain('album_plays');
    });
  });

  describe('flag on, accented records', () => {
    beforeEach(() => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
      resetSharedMatcherConfig();
      knownEnums();
    });

    const only = 'library.id = ANY({1,2}::int[])';

    it.each(['Stereolab', 'artist:Stereolab', 'NOT "Juana Molina"', '!!!'])(
      '%j folds the stored names of the accented records alone',
      async (q) => {
        readAccentedRecords.mockResolvedValueOnce(() => '{1,2}');
        const [data] = await statementsFor(q);
        const statement = data.replace(/\s+/g, ' ');

        expect(statement).toContain(only);
        expect(statement).toContain('"fold_artist_name"(library.');
      }
    );

    it.each(['Stereolab', 'artist:Stereolab', '!!!'])(
      '%j folds no name when no accented record can hold it',
      async (q) => {
        const [data] = await statementsFor(q);

        expect(data).not.toContain('fold_artist_name');
        expect(data).not.toContain('::int[]');
      }
    );
  });

  describe('flag on, query syntax', () => {
    beforeEach(() => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
      resetSharedMatcherConfig();
    });

    const wordCtes = (sql: string): number => sql.match(/\bw\d+ AS MATERIALIZED/g)?.length ?? 0;
    const term = (column: string, pattern: string) => `library.${column} ILIKE ${pattern} ESCAPE '\\'`;
    // What a text with a character outside ASCII is also compared as.
    const foldOf = (text: string) =>
      `translate(replace(replace(replace(normalize("wxyc_schema"."fold_artist_name"(${text}::text), NFC), 'ß', 'ss'), 'æ', 'ae'), 'œ', 'oe'), 'øłđ', 'old')`;
    const spellings = (text: string) => (/^[ -~\t\n\r]*$/.test(text) ? [text] : [text, foldOf(text)]);
    const flat = async (q: string) => (await statementsFor(q))[0].replace(/\s+/g, ' ');
    // A quoted term's test of one column: the trigram narrowing, then the words of the name against those of the value.
    const asWords = (text: string) =>
      `' ' || NULLIF(btrim(regexp_replace(lower(normalize(${text}, NFC)), '[^[:alnum:]]+', ' ', 'g')), '') || ' '`;
    const quoted = (columns: string[], value: string) =>
      [
        ...columns.map((column) => term(column, value)),
        ...columns.map(
          (column) =>
            `(${term(column, `%${value.split(' ').join('%')}%`)} AND strpos(${asWords(`library.${column}`)}, ${asWords(`${value}::text`)}) > 0)`
        ),
      ].join(' OR ');
    const everyName = ['artist_name', 'album_title', 'label', 'alternate_artist_name'];

    it.each([
      ['"to be"', true],
      ['"o)))"', true],
      ['"to love"', false],
      ['"té"', false],
      ['to be', false],
    ])('%j tests the names as filed by regular expression first: %s', async (q, tested) => {
      expect(/library\.artist_name ~\*/.test(await flat(q))).toBe(tested);
    });

    it.each([
      ['artist:Stereolab', `(${term('artist_name', '%Stereolab%')})`],
      ['album:Aluminum', `(${term('album_title', '%Aluminum%')})`],
      ['label:Sonamos', `(${term('label', '%Sonamos%')})`],
      ['artist:"Cat Power"', `(${quoted(['artist_name'], 'Cat Power')})`],
      ['artist:!!!', `(${term('artist_name', '%!!!%')})`],
      ['label:50%', `(${term('label', '%50\\%%')} OR library.label ~* (^|[^[:alnum:]])50([^[:alnum:]]|$))`],
      ['NOT artist:Stereolab', `(${term('artist_name', '%Stereolab%')}) IS NOT TRUE`],
      ['NOT label:Sonamos', `(${term('label', '%Sonamos%')}) IS NOT TRUE`],
      ['NOT "Juana Molina"', `(${quoted(everyName, 'Juana Molina')}) IS NOT TRUE`],
    ])('%j alone matches on library by %s, at one level', async (q, predicate) => {
      const data = await flat(q);

      expect(data).toContain(`matched AS MATERIALIZED (SELECT library.id, 1 AS level FROM WHERE ${predicate})`);
      expect(wordCtes(data)).toBe(0);
      expect(data.indexOf('library_artist_view')).toBeGreaterThan(data.indexOf('LIMIT'));
    });

    describe('a bare field word with punctuation', () => {
      const wholeWords = (column: string, ...words: string[]) =>
        spellings(`(^|[^[:alnum:]])${words.join('[^[:alnum:]]+')}([^[:alnum:]]|$)`)
          .map((pattern) => `library.${column} ~* ${pattern}`)
          .join(' OR ');
      const terms = (column: string, pattern: string) =>
        spellings(pattern)
          .map((spelling) => term(column, spelling))
          .join(' OR ');

      it.each([
        ['artist:You!', 'artist_name', 'You!', ['You']],
        ['album:You!', 'album_title', 'You!', ['You']],
        ['label:You!', 'label', 'You!', ['You']],
        ['artist:Ping-Pong', 'artist_name', 'Ping-Pong', ['Ping', 'Pong']],
        ["album:Don't", 'album_title', "Don't", ['Don', 't']],
        ['album:Don’t', 'album_title', 'Don’t', ['Don', 't']],
        ['label:(Nilüfer),', 'label', '(Nilüfer),', ['Nilüfer']],
      ])('%j also matches its letters and digits as whole words', async (q, column, value, words) => {
        const data = await flat(q);

        expect(data).toContain(`WHERE (${terms(column, `%${value}%`)} OR ${wholeWords(column, ...words)}))`);
      });

      it.each(['artist:Nilüfer', 'artist:!!!', 'artist:"You!"', '"You!"', 'NOT artist:You!', 'NOT label:Ping-Pong'])(
        '%j keeps the substring or whole-value test alone',
        async (q) => {
          expect(await flat(q)).not.toContain('~*');
        }
      );

      // U+FE0F, which an emoji carries, is a combining mark: invisible, and no letter or digit.
      it('leaves out a run of combining marks only', async () => {
        const value = 'You!\u2764\ufe0f';

        expect(await flat(`artist:${value}`)).toContain(
          `WHERE (${terms('artist_name', `%${value}%`)} OR ${wholeWords('artist_name', 'You')}))`
        );
      });

      const letters = (runs: number) => Array<string>(runs).fill('a').join('-');

      it.each([
        ['64 characters', `${'a'.repeat(62)}-b`, true],
        ['65 characters', `${'a'.repeat(63)}-b`, false],
        ['16 runs', letters(16), true],
        ['17 runs', letters(17), false],
      ])('adds the whole-word test up to its cap: %s', async (_label, value, added) => {
        const data = await flat(`label:${value}`);

        expect(data.includes('~*')).toBe(added);
        expect(data).toContain(term('label', `%${value}%`));
      });

      it('keeps artist:You! and artist:You as two terms', async () => {
        const data = await flat('artist:You! artist:You');

        expect(data).toContain(
          `WHERE (${term('artist_name', '%You!%')} OR ${wholeWords('artist_name', 'You')}) ` +
            `AND (${term('artist_name', '%You%')}))`
        );
      });

      it('adds nothing with the flag off', async () => {
        delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
        resetSharedMatcherConfig();

        expect((await statementsFor('artist:You!')).join(' ')).not.toContain('~*');
      });
    });

    it.each([
      [
        'Stereolab artist:Cat',
        1,
        'SELECT w0.id, w0.level FROM w0 INNER JOIN ON library.id = w0.id ' + `WHERE (${term('artist_name', '%Cat%')}))`,
      ],
      [
        'Stereolab NOT artist:"Cat Power"',
        1,
        'SELECT w0.id, w0.level FROM w0 INNER JOIN ON library.id = w0.id ' +
          `WHERE (${quoted(['artist_name'], 'Cat Power')}) IS NOT TRUE)`,
      ],
      [
        'Stereolab NOT Transient',
        2,
        'SELECT w0.id, w0.level FROM w0 INNER JOIN ON library.id = w0.id ' +
          'WHERE NOT EXISTS (SELECT 1 FROM w1 WHERE w1.id = library.id))',
      ],
      [
        'Stereolab OR Juana Molina',
        3,
        'matched AS MATERIALIZED (SELECT id, MIN(level) AS level FROM (' +
          'SELECT w0.id, w0.level FROM w0 UNION ALL SELECT w2.id, w2.level FROM w2) AS branches GROUP BY id)',
      ],
      [
        'Stereolab OR artist:Cat artist:Power',
        1,
        'SELECT w0.id, w0.level FROM w0 UNION ALL SELECT library.id, 1 AS level FROM ' +
          `WHERE (${term('artist_name', '%Cat%')}) AND (${term('artist_name', '%Power%')})`,
      ],
      // branches starting with the same word share its CTE
      ['juana doga OR Juana son', 3, 'SELECT w1.id, w1.level FROM w1 UNION ALL SELECT w2.id, w2.level FROM w2'],
      // an excluded word is read among the records holding the branch's words
      ['Orb NOT Orb', 2, 'WHERE NOT EXISTS (SELECT 1 FROM w1 WHERE w1.id = library.id))'],
      // lowercase operators are plain words
      ['Stereolab or not', 3, 'matched AS MATERIALIZED (SELECT w2.id, w2.level FROM w2)'],
    ])('%j builds %i word CTEs', async (q, words, fragment) => {
      const data = await flat(q);

      expect(wordCtes(data)).toBe(words);
      expect(data).toContain(fragment);
    });

    it.each([
      ['Stereolab OR &', 'Stereolab'],
      ['& OR Stereolab', 'Stereolab'],
      ['OR Stereolab', 'Stereolab'],
      ['Stereolab NOT &', 'Stereolab'],
      ['Stereolab NOT Cat NOT cat', 'Stereolab NOT Cat'],
    ])('%j matches with the SQL of %j', async (q, equivalent) => {
      // The data and count statements only: whether a view query follows an empty match depends on the raw query.
      const matching = async (query: string) => (await statementsFor(query)).slice(0, 2);

      expect(await matching(q)).toEqual(await matching(equivalent));
    });

    it.each([
      ['a no-break space', '\u00a0'],
      ['a tab', '\t'],
    ])('keeps a negated value holding %s as one exclusion of the whole value', async (_label, space) => {
      const data = await flat(`Pratt NOT Back${space}Baby`);

      expect(wordCtes(data)).toBe(1);
      // A no-break space is outside ASCII, so that value is also compared folded.
      const tests = spellings(`%Back${space}Baby%`).flatMap((pattern) =>
        ['artist_name', 'album_title', 'label'].map((column) => term(column, pattern))
      );
      expect(data).toContain(`(${tests.join(' OR ')}) IS NOT TRUE`.replace(/\s+/g, ' '));
    });

    it('treats a query left with only ignored words as an empty one', async () => {
      expect(await flat('NOT & OR -')).not.toContain('MATERIALIZED');
    });

    it.each<[string, boolean, boolean]>([
      // [query, reaches fuzzy, reaches compilation and LML]
      ['Autechre', true, true],
      ['one two three four five six seven', true, false],
      ['Stereolab OR Autechre', false, false],
      ['Stereolab NOT Transient', false, false],
      ['artist:Autechre', false, false],
      ['"Juana Molina"', false, false],
    ])('%j never takes the view query when it matches nothing', async (q, fuzzy, cascade) => {
      for (const aliases of ['false', 'true']) {
        process.env.CATALOG_SEARCH_ALIAS_ENABLED = aliases;
        resetAliasConfig();
        jest.mocked(searchLibraryByTrigramBoth).mockClear();
        jest.mocked(runCatalogTrackSearchCascade).mockClear();

        const statements = await statementsFor(q);

        expect(statements).toHaveLength(2);
        for (const sql of statements) expect(sql).toContain('matched AS MATERIALIZED');
        expect(jest.mocked(searchLibraryByTrigramBoth).mock.calls).toHaveLength(fuzzy ? 1 : 0);
        expect(jest.mocked(runCatalogTrackSearchCascade).mock.calls).toHaveLength(cascade ? 1 : 0);
      }
    });
  });

  describe('flag on, alias family', () => {
    beforeEach(() => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
      resetSharedMatcherConfig();
      process.env.CATALOG_SEARCH_ALIAS_ENABLED = 'true';
      resetAliasConfig();
    });

    const compared = (sql: string) => [...new Set([...sql.matchAll(/asa\.variant % (.*?) AND/g)].map((m) => m[1]))];

    it.each([
      ['Juana Molina', ['Juana Molina']],
      ['Juana Juana & Molina', ['Juana Molina']],
      ['Juana Molina OR Stereolab NOT Cat', ['Juana Molina', 'Stereolab']],
      ['Stereolab artist:Cat "Moon Pix"', ['Stereolab']],
      ['artist:Cat OR Stereolab', ['Stereolab']],
      ['Stereolab OR NOT Cat', ['Stereolab']],
      ['NOT Stereolab', []],
      ['artist:Stereolab', []],
      ['"Cat Power"', []],
      ['!!!', []],
    ])("%j compares variants with each OR branch's positive bare words: %j", async (q, texts) => {
      const [data, count] = await statementsFor(q);

      expect(compared(data)).toEqual(texts);
      expect(compared(count)).toEqual(texts);
    });

    it.each([
      ['Juana & Molina', true],
      ['!!!', true],
      ['Juana OR Molina', false],
      ['Juana NOT Molina', false],
      ['Juana label:Sonamos', false],
    ])('%j is looked up as a whole variant: %s', async (q, wholly) => {
      const [data] = await statementsFor(q, { sort: 'relevance' });

      expect(data.includes(`lower(asa.variant) = lower(${q})`)).toBe(wholly);
    });

    // Both places that ask whether a variant is the typed query: the records it brings in, and the variant reported.
    const wholeVariant = async (q: string) => {
      const [data] = await statementsFor(q, { sort: 'relevance' });
      const statement = data.replace(/\s+/g, ' ');
      return [
        statement.match(/variant_exact AS MATERIALIZED \((.*?)\), candidates AS/)?.[1],
        statement.match(/LEFT JOIN LATERAL \((.*?)\) AS hint/)?.[1].trim(),
      ];
    };

    it('compares variants with a query without an accent as typed alone', async () => {
      const test = "asa.variant ILIKE Juana ESCAPE '\\' AND lower(asa.variant) = lower(Juana)";

      expect(await wholeVariant('Juana')).toEqual([
        `SELECT library.id FROM WHERE library.artist_id IN (SELECT asa.artist_id FROM asa WHERE ${test})`,
        'SELECT GREATEST(similarity(asa.variant, Juana), similarity(asa.variant, Juana)) AS alias_max_sim, ' +
          'asa.variant AS alias_matched_variant, asa.source AS alias_matched_source FROM asa ' +
          'WHERE page.page_level IS NULL AND asa.artist_id = library_artist_view.artist_id ' +
          `AND ((asa.variant % Juana AND similarity(asa.variant, Juana) >= 0.4) OR (${test})) ` +
          'ORDER BY alias_max_sim DESC, asa.variant ASC LIMIT 1',
      ]);
    });

    it('also compares variants with the fold of an accented query', async () => {
      const [exact, hint] = await wholeVariant('Múm');

      for (const statement of [exact, hint]) {
        expect(statement).toContain("asa.variant ILIKE Múm ESCAPE '\\' AND lower(asa.variant) = lower(Múm)");
        expect(statement).toContain('"fold_artist_name"(Múm::text)');
      }
      expect(hint).toMatch(/GREATEST\(.*similarity\(asa\.variant, translate\(.*\) AS alias_max_sim/);
      // A variant equal to the text as typed is reported ahead of one equal only to its fold, which scores the same.
      expect(hint).toContain('ORDER BY lower(asa.variant) IN (lower(Múm)) DESC, alias_max_sim DESC, asa.variant ASC');
    });

    it.each(['NOT Stereolab', 'artist:Stereolab', '"Cat Power"'])('%j reads no alias table', async (q) => {
      for (const sql of await statementsFor(q)) expect(sql).not.toContain('asa.');
    });

    it.each(['Juana Molina', '!!!', 'Juana NOT Molina'])('with aliases off, %j reads no alias table', async (q) => {
      delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
      resetAliasConfig();

      for (const sql of (await statementsFor(q, { sort: 'relevance' })).slice(0, 2)) {
        expect(sql).not.toContain('asa.');
        expect(sql).not.toContain('page_turn');
      }
    });

    it.each([
      ['a name match stops them', { total: 3, found: 1 }, 0],
      ['alias records alone do not', { total: 3, found: 0 }, 1],
    ])('%s', async (_label, { total, found }, runs) => {
      const cascade = jest.mocked(runCatalogTrackSearchCascade);
      cascade.mockClear();
      execute.mockReset();
      // `total` rows on the page, so the fallbacks' merge needs no second read
      const rows = Array.from({ length: total }, (_, id) => ({
        id,
        page_family: 1,
        page_total: total,
        page_found: found,
      }));
      execute.mockResolvedValueOnce(rows).mockResolvedValue([]);
      const result = await searchLibrary({ ...BASE, q: 'Stereolab' });

      expect(cascade).toHaveBeenCalledTimes(runs);
      expect(result.total).toBe(3);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it('keeps buildAliasHitsCte, which the other two call sites use, as it was', () => {
      expect(renderSql(buildAliasHitsCte('Juana', 0.4)).replace(/\s+/g, ' ')).toBe(
        'WITH alias_hits AS ( SELECT asa.artist_id, MAX(similarity(asa.variant, Juana)) AS max_sim, ' +
          '(array_agg(asa.variant ORDER BY similarity(asa.variant, Juana) DESC))[1] AS matched_variant, ' +
          '(array_agg(asa.source ORDER BY similarity(asa.variant, Juana) DESC))[1] AS matched_source ' +
          'FROM asa WHERE asa.variant % Juana AND similarity(asa.variant, Juana) >= 0.4 GROUP BY asa.artist_id )'
      );
    });
  });

  describe('flag on, sort=relevance', () => {
    beforeEach(() => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
      resetSharedMatcherConfig();
    });

    const run = async (q: string, order: 'asc' | 'desc' = 'asc') =>
      (await statementsFor(q, { sort: 'relevance', order })).map((s) => s.replace(/\s+/g, ' '));
    // Below level 3: this word starts a word of the names, and so did those before it.
    const score = (query: string) =>
      `CASE WHEN library.search_doc @@ to_tsquery('simple', 'Juana':*) AND w0.level < 3 THEN ts_rank(library.search_doc, to_tsquery('simple', ${query})) ELSE 0 END`;

    it('gives a word one read with the ranks and one without, where OR branches need both', async () => {
      const [data] = await run('Molina Juana OR Molina');

      expect(data.match(/\bw\d+ AS MATERIALIZED/g)).toHaveLength(3);
      expect(data).toContain('SELECT w2.id, w2.level, w2.exact_score, w2.album_score FROM w2');
    });

    it("ranks all of a branch's words as whole words and as word starts, and scores level 3 zero", async () => {
      const [data] = await run('Juana Molina');

      expect(data).toContain(`${score("'Juana' & 'Molina'")} AS exact_score`);
      expect(data).toContain(`${score("'Juana':* & 'Molina':*")} AS album_score`);
      // computed where the last word's names are read, so matched does not go back to library
      expect(data).toContain(
        'matched AS MATERIALIZED (SELECT w1.id, w1.level, w1.exact_score, w1.album_score FROM w1)'
      );
    });

    it('orders by level, exact score, text score, plays and id, with the same keys on both sides of the page', async () => {
      const [data] = await run('Juana Molina');
      const keys = 'ORDER BY page_name_group ASC, page_level ASC, page_exact DESC, page_album DESC, page_plays DESC';

      expect(data).toContain(
        'matched.exact_score AS page_exact, matched.album_score AS page_album, COALESCE(album_plays.plays, 0) AS page_plays'
      );
      expect(data).toContain(`${keys}, page_id ASC LIMIT`);
      expect(data).toContain(`${keys}, id ASC`);
      expect(data).toContain('LEFT JOIN ON album_plays.album_id = library.id');
    });

    it('ignores order', async () => {
      expect(await run('Juana Molina', 'desc')).toEqual(await run('Juana Molina', 'asc'));
    });

    it('computes no score for the count', async () => {
      const [, count] = await run('Juana Molina');

      expect(count).not.toContain('ts_rank');
      expect(count).not.toContain('album_plays');
    });

    it.each(['artist', 'album', 'plays', 'date'] as const)('computes no score for sort=%s', async (sort) => {
      for (const sql of await statementsFor('Juana Molina', { sort })) {
        expect(sql).not.toContain('ts_rank');
        expect(sql).not.toContain('exact_score');
      }
    });

    it("takes a record's highest score over the OR branches it matches", async () => {
      const [data] = await run('Stereolab OR Juana Molina');

      expect(data).toContain(
        'SELECT id, MIN(level) AS level, MAX(exact_score) AS exact_score, MAX(album_score) AS album_score FROM ('
      );
      expect(data).toContain("to_tsquery('simple', 'Stereolab')");
      expect(data).toContain("to_tsquery('simple', 'Juana' & 'Molina')");
    });

    it.each(['artist:stereolab', 'NOT "Juana Molina"', 'NOT artist:stereolab'])(
      '%j has no bare word, so every record scores 0',
      async (q) => {
        const [data] = await run(q);

        expect(data).toContain('SELECT library.id, 1 AS level, 0 AS exact_score, 0 AS album_score FROM');
        expect(data).not.toContain('ts_rank');
      }
    );

    it('leaves field, quoted and negated terms out of the scores', async () => {
      const [data] = await run('Pratt NOT love label:Drag "Back Baby"');

      expect(data.match(/to_tsquery\('simple', [^)]*\)\) ELSE/g)).toEqual([
        "to_tsquery('simple', 'Pratt')) ELSE",
        "to_tsquery('simple', 'Pratt':*)) ELSE",
      ]);
    });

    it.each(['', 'NOT &', '& OR -'])('%j takes the view query, by plays then id, for either order', async (q) => {
      for (const order of ['asc', 'desc'] as const) {
        const [data, count] = await run(q, order);

        expect(data).toContain('AS deduped ORDER BY plays DESC, id ASC LIMIT');
        expect(data).not.toContain('MATERIALIZED');
        expect(count).not.toContain('MATERIALIZED');
      }
    });

    describe('names equal to the whole query', () => {
      const group = 'page_name_group ASC, page_level ASC, page_exact DESC';
      const loose = (text: string) => `NULLIF(regexp_replace(lower(${text}), '[[:punct:][:space:]]+', '', 'g'), '')`;
      const names = ['library.artist_name', 'library.album_title', 'library.alternate_artist_name'];

      it('groups every level by the stored names against the whole query, ahead of the level on both sides of the page', async () => {
        const [data] = await run('  Hall & Oates ');
        const query = 'Hall & Oates::text';
        // A name is normalized only when it starts as the query does: every level is compared, so this is what
        // keeps a broad query from normalizing three names per record.
        // Every character that is not a letter or digit is escaped: which ones count as punctuation, and so were
        // already removed, depends on the collation.
        const escaped = `regexp_replace(left(${loose(query)}, 8), '([^[:alnum:]])', '\\\\\\1', 'g')`;
        const startsLike = `'^[[:punct:][:space:]]*' || regexp_replace(${escaped}, '(\\\\?.)', '\\1[[:punct:][:space:]]*', 'g')`;
        const candidate = (name: string) => `CASE WHEN lower(${name}) ~ (${startsLike}) THEN ${loose(name)} END`;

        expect(data).toContain(
          `CASE WHEN lower(${query}) IN (${names.map((n) => `lower(${n})`).join(', ')}) THEN 1 ` +
            `WHEN ${loose(query)} IN (${names.map(candidate).join(', ')}) THEN 2 ELSE 3 END AS page_name_group`
        );
        expect(occurrences(data, group)).toBe(2);
      });

      it('binds the query text rather than splicing it into the statement', async () => {
        execute.mockReset();
        execute.mockResolvedValue([]);
        await searchLibrary({ ...BASE, q: "Jim O'Rourke", sort: 'relevance' });

        const bound = JSON.stringify(execute.mock.calls[0]);
        expect(bound).toContain(`"values":["Jim O'Rourke"]`);
      });

      it.each(['Juana AND Molina', 'Juana Molina &'])('%j is bare words, so its whole text is compared', async (q) => {
        const [data] = await run(q);

        expect(data).toContain(`lower(${q}::text)`);
        expect(data).toContain(group);
      });

      it('compares names with all the typed words when the term limit cuts the match to the latest 16', async () => {
        const typed = Array.from({ length: 17 }, (_, i) => `word${i + 1}`).join(' ');
        const [data] = await run(typed);

        expect(data).toContain(`lower(${typed}::text)`);
        expect(data).not.toContain("to_tsquery('simple', 'word1')");
        expect(data).toContain("to_tsquery('simple', 'word17')");
      });

      it.each([
        '"Juana Molina"',
        'artist:"Juana Molina"',
        'Juana "DOGA"',
        'Juana OR "Stereolab"',
        'Stereolab OR artist:"Cat Power"',
      ])('%j compares names with its quoted terms, ahead of the level', async (q) => {
        const [data] = await run(q);

        expect(data).toContain('matched.name_group');
        expect(data).toContain('AS page_name_group');
        // Bare words beside the quoted term, such as a name filed with quote marks: the typed text is compared too.
        expect(data.includes('WHEN 1 THEN -1 WHEN 2 THEN 0 ELSE matched.name_group END')).toBe(q === 'Juana "DOGA"');
        expect(data).toContain('ORDER BY page_name_group ASC, page_level ASC');
      });

      it.each(['artist:stereolab', 'NOT "Juana Molina"', 'Juana label:Sonamos', 'Juana NOT Son', 'Juana OR Stereolab'])(
        '%j is more than bare words and quotes no name, so no name is compared',
        async (q) => {
          const [data] = await run(q);

          expect(data).not.toContain('page_name_group');
        }
      );

      it('compares names for the page only, not for the count or a column sort', async () => {
        const [, count] = await run('Juana Molina');
        const sorted = await statementsFor('Juana Molina', { sort: 'album' });

        for (const sql of [count, ...sorted]) {
          expect(sql).not.toContain('page_name_group');
          expect(sql).not.toContain('regexp_replace');
        }
      });
    });
  });

  describe('flag on, a query with no letter or digit', () => {
    beforeEach(() => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
      resetSharedMatcherConfig();
    });

    const flat = async (q: string, overrides: object = { sort: 'relevance' }) =>
      (await statementsFor(q, overrides)).map((s) => s.replace(/\s+/g, ' '));
    const anyName = (pattern: string) =>
      `(${['artist_name', 'album_title', 'label', 'alternate_artist_name']
        .map(
          (column) =>
            `(library.${column} LIKE ${pattern} ESCAPE '\\') AND library.${column} ILIKE ${pattern} ESCAPE '\\'`
        )
        .join(' OR ')})`;

    it.each([
      ['!!!', ['%!!!%']],
      ['?', ['%?%']],
      ['( )', ['%(%', '%)%']],
      ['% _', ['%\\%%', '%\\_%']],
      ['\\', ['%\\\\%']],
    ])('%j finds each token as a substring of the four names', async (q, patterns) => {
      const [data, count] = await flat(q);
      const where = `FROM WHERE ${patterns.map(anyName).join(' AND ')})`;

      expect(data).toContain(`SELECT library.id, 1 AS level, 0 AS exact_score, 0 AS album_score ${where}`);
      expect(count).toContain(`SELECT library.id, 1 AS level ${where}`);
      expect(data).not.toContain('@@');
    });

    it('compares names with the whole typed text, ahead of plays', async () => {
      const [data] = await flat(' ( ) ');

      expect(data).toContain('lower(( )::text)');
      expect(data).toContain('ORDER BY page_name_group ASC, page_level ASC');
    });

    it('matches the same records under a column sort', async () => {
      const [data] = await flat('!!!', { sort: 'album' });

      expect(data).toContain(anyName('%!!!%'));
      expect(data).toContain('matched AS MATERIALIZED');
      expect(data).not.toContain('page_name_group');
    });

    it('cuts to the latest 16 tokens instead of refusing', async () => {
      const marks = [...'!#$&*+,-./:;<=>?@'];
      const [data] = await flat(marks.join(' '));

      expect(marks).toHaveLength(17);
      expect(data).not.toContain('ILIKE %!% ESCAPE');
      expect(data).toContain('ILIKE %@% ESCAPE');
      expect(occurrences(data.slice(0, data.indexOf('page AS (')), 'library.label ILIKE')).toBe(16);
      expect(data).toContain(`lower(${marks.join(' ')}::text)`);
    });
  });

  describe('term limit', () => {
    const words = Array.from({ length: 17 }, (_, i) => `word${i + 1}`);
    const phrase = (count: number) => words.slice(0, count).join(' ');
    const theOr = (count: number) => Array<string>(count).fill('the').join(' OR ');
    const flagOn = () => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
      resetSharedMatcherConfig();
    };
    const refusal = {
      statusCode: 400,
      message: 'A search can have at most 16 words or terms. Shorten it and try again.',
    };

    beforeEach(flagOn);

    it.each([
      ['17 plain words', phrase(17), words.slice(1).join(' ')],
      ['17 plain words with AND', words.join(' AND '), words.slice(1).join(' ')],
      ['16 words beside repeats and ignored words', `${phrase(16)} & ${phrase(16)} -`, phrase(16)],
      ['one word typed 17 times', Array<string>(17).fill('Stereolab').join(' '), 'Stereolab'],
    ])('%s search as their latest 16 distinct words', async (_label, q, equivalent) => {
      expect(await statementsFor(q)).toEqual(await statementsFor(equivalent));
    });

    it('compares whole variants with everything typed, and similar ones with the kept words', async () => {
      process.env.CATALOG_SEARCH_ALIAS_ENABLED = 'true';
      resetAliasConfig();
      const [data] = await statementsFor(phrase(17));

      expect(data).toContain(`lower(asa.variant) = lower(${phrase(17)})`);
      expect(data).toContain(`asa.variant % ${words.slice(1).join(' ')} AND`);
    });

    it('keeps every word of a 16-word query', async () => {
      const [data] = await statementsFor(phrase(16));

      expect(data).toContain('ILIKE %word1% ESCAPE');
      expect(data).toContain('ILIKE %word16% ESCAPE');
    });

    // Each row: a kind of term that must not be dropped, and a query holding it plus `count - 1` plain words.
    const uncuttable: [string, (count: number) => string][] = [
      ['NOT', (count) => `${phrase(count - 1)} NOT Stereolab`],
      ['OR', (count) => `${phrase(count - 1)} OR Stereolab`],
      ['a field', (count) => `${phrase(count - 1)} artist:Stereolab`],
      ['a quoted', (count) => `${phrase(count - 1)} "Cat Power"`],
      [
        'only field',
        (count) =>
          words
            .slice(0, count)
            .map((w) => `artist:${w}`)
            .join(' '),
      ],
    ];

    it.each(uncuttable)('accepts 16 terms that include %s term', async (_label, q) => {
      await expect(statementsFor(q(16))).resolves.not.toHaveLength(0);
    });

    it.each(uncuttable)('refuses 17 terms that include %s term', async (_label, q) => {
      await expect(statementsFor(q(17))).rejects.toMatchObject(refusal);
    });

    it.each([
      ['`the` joined by OR 17 times', theOr(17)],
      ['a word counted once in each of two branches', `${phrase(8)} NOT Cat OR ${phrase(8)}`],
    ])('refuses %s', async (_label, q) => {
      await expect(statementsFor(q)).rejects.toMatchObject(refusal);
    });

    it.each([
      ['`the` joined by OR 16 times', theOr(16)],
      ['repeats and ignored words inside a branch', `${theOr(15)} OR Cat cat & NOT - NOT &`],
    ])('accepts %s', async (_label, q) => {
      await expect(statementsFor(q)).resolves.not.toHaveLength(0);
    });

    it.each([
      ['a field term repeated in another case', 'artist:Cat artist:CAT'],
      ['a quoted term repeated in another case', '"Cat Power" "cat power"'],
      ['a negated field term repeated', 'NOT label:Sonamos NOT label:sonamos'],
    ])('counts %s once within a branch', async (_label, repeated) => {
      const [data] = await statementsFor(`${phrase(15)} ${repeated}`);
      const [once] = await statementsFor(`${phrase(15)} ${repeated.slice(0, repeated.length / 2).trim()}`);

      expect(data).toBe(once);
    });

    it.each([
      ['another field', 'artist:Cat album:Cat'],
      ['another quoting', 'artist:Cat artist:"Cat"'],
      ['another negation', 'artist:Cat NOT artist:Cat'],
      ['a word both required and negated', 'Cat NOT Cat'],
    ])('keeps two terms apart by %s', async (_label, pair) => {
      await expect(statementsFor(`${phrase(15)} ${pair}`)).rejects.toMatchObject(refusal);
    });

    it('accepts a long title typed into one field row, whose repeated words count once', async () => {
      const title = 'The Album of the Soundtrack of the Trailer of the Film of Monty Python and the Holy Grail';
      const [data] = await statementsFor(
        title
          .split(' ')
          .map((word) => `album:${word}`)
          .join(' ')
      );

      // 18 words, 11 distinct
      expect(occurrences(data.slice(0, data.indexOf('LIMIT')), 'library.album_title ILIKE')).toBe(11);
    });

    // A cut query must not be joined to text and parsed again: these words would turn into syntax.
    it.each([
      ['an operator', 'stereolab\u00a0OR\u00a0dots', 'OR'],
      ['a field prefix', 'stereolab\tartist:dots', 'artist:dots'],
      ['an open quote', 'stereolab\u00a0"dots', '"dots'],
    ])('keeps a word that reads as %s a word after the cut', async (_label, joined, word) => {
      process.env.CATALOG_SEARCH_ALIAS_ENABLED = 'true';
      resetAliasConfig();

      const statements = await statementsFor(`${phrase(15)} ${joined}`);

      // More words than the fallbacks take, so the flat path's answer is final.
      expect(statements).toHaveLength(2);
      expect(statements[0]).not.toContain('AS branches');
      const kept = [...words.slice(0, 15), ...joined.split(/\s+/)].slice(-16).join(' ');
      expect(statements[0]).toContain(`asa.variant % ${kept} AND`);
      expect(kept).toContain(word);
    });

    it('refuses before any database work, and as a client error that is not reported', async () => {
      execute.mockReset();
      db.select.mockClear();

      const error = await searchLibrary({ ...BASE, q: theOr(17), genres: ['Rock'] }).catch((e: Error) => e);

      expect(error).toMatchObject(refusal);
      expect(shouldCaptureExpressError(error as Error)).toBe(false);
      expect(db.select).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });

    it.each([
      ['17 plain words', phrase(17), 'word1'],
      ['17 terms with NOT', `${phrase(16)} NOT Stereolab`, 'word1'],
      ['`the` joined by OR 17 times', theOr(17), 'the'],
    ])('does nothing with the flag off: %s', async (_label, q, first) => {
      delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
      resetSharedMatcherConfig();
      const [data] = await statementsFor(q);

      expect(data).toContain(`ILIKE %${first}% ESCAPE`);
      expect(data).not.toContain('MATERIALIZED');
      expect(occurrences(data, 'library_artist_view.artist_name ILIKE')).toBe(
        q.match(/word\d+|the|Stereolab/g)?.length
      );
    });
  });

  describe('flag on, a mixed quoted query that matches nothing', () => {
    beforeEach(() => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
      resetSharedMatcherConfig();
    });

    /**
     * Answers each pass in turn with its counts: on the first page, its page statement with one row carrying them, or
     * no row when the pass holds nothing; past it, with no row, and then its count statement.
     */
    async function passes(
      q: string,
      counts: { total: number; found?: number }[],
      sort: 'album' | 'relevance' = 'album',
      page = 0
    ) {
      execute.mockReset();
      let passed = 0;
      execute.mockImplementation((query) => {
        if (renderSql(query).includes('AS total')) return Promise.resolve([counts[passed - 1] ?? { total: 0 }]);
        const { total, found = total } = counts[passed++] ?? { total: 0 };
        return Promise.resolve(page === 0 && total > 0 ? [{ page_total: total, page_found: found }] : []);
      });
      const answer = await searchLibrary({ ...BASE, q, sort, page });
      const statements = execute.mock.calls.map((call) => renderSql(call[0]).replace(/\s+/g, ' '));
      return { answer, statements, data: statements.filter((s) => !s.includes('AS total')) };
    }

    it.each([
      ['Eddie "Lockjaw" Davis', ['Eddie', 'Lockjaw', 'Davis']],
      ['cat "Moon Pix"', ['cat', 'Moon', 'Pix']],
      ['cat "moon OR artist:pix NOT"', ['cat', 'moon', 'OR', 'artist:pix', 'NOT']],
    ])('searches %j once more as bare words', async (q, words) => {
      const { answer, data } = await passes(q, [{ total: 0 }, { total: 3 }]);

      expect(data).toHaveLength(2);
      expect(answer.total).toBe(3);
      for (const word of words) {
        expect(data[1]).toContain(`to_tsquery('simple', '${word}')`);
      }
      expect(data[1]).not.toContain(`to_tsquery('simple', '"`);
      expect(data[1].match(/\bw\d+ AS MATERIALIZED/g)).toHaveLength(words.length);
    });

    it('compares exact names with the query as typed', async () => {
      const { data } = await passes('Eddie "Lockjaw" Davis', [{ total: 0 }, { total: 1 }], 'relevance');

      expect(data[1]).toContain('lower(Eddie "Lockjaw" Davis::text)');
    });

    it('keeps the first answer, and runs no fallback, when the second pass matches nothing either', async () => {
      const { answer, statements, data } = await passes('cat "Moon Pix"', [{ total: 0 }, { total: 0 }]);

      expect(data).toHaveLength(2);
      expect(statements).toHaveLength(2);
      expect(answer).toEqual({ results: [], total: 0 });
      expect(runCatalogTrackSearchCascade).not.toHaveBeenCalled();
    });

    it('is not stopped by alias records alone, and keeps them when the second pass names nothing', async () => {
      const { answer, data } = await passes('cat "Moon Pix"', [
        { total: 2, found: 0 },
        { total: 5, found: 0 },
      ]);

      expect(data).toHaveLength(2);
      expect(answer.total).toBe(2);
    });

    it.each([0, 1])(
      'keeps alias records the second pass finds when the first answer is empty (page %i)',
      async (page) => {
        const { answer, data } = await passes('cat "Moon Pix"', [{ total: 0 }, { total: 5, found: 0 }], 'album', page);

        expect(data).toHaveLength(2);
        expect(answer.total).toBe(5);
        expect(data[1]).toContain(`OFFSET ${page * BASE.limit}`);
      }
    );

    it('runs no second pass when the quoted values leave no word', async () => {
      const { answer, data } = await passes('" " \t " "', [{ total: 0 }]);

      expect(data).toHaveLength(1);
      expect(answer).toEqual({ results: [], total: 0 });
    });

    it.each(['"Lockjaw"', '"Guitars from Agadez Vol. 7', '  "The Mando Boys" '])(
      'also matches the text as typed, quote marks included, for one quoted term: %j',
      async (q) => {
        const { data } = await passes(q, [{ total: 1 }]);

        expect(data[0]).toContain(`ILIKE ${q.trim()} ESCAPE`);
      }
    );

    it.each(['album:"Moon Pix"', 'NOT "Moon Pix"', '"Moon" "Pix"', 'cat "Moon Pix"'])(
      'does not match the text as typed for %j',
      async (q) => {
        const { data } = await passes(q, [{ total: 1 }]);

        expect(data[0]).not.toContain(`ILIKE ${q} ESCAPE`);
      }
    );

    it.each([
      ['it matches', 'cat "Moon Pix"', 1],
      ['it is entirely quoted', '"Lockjaw"', 0],
      ['it has NOT', 'cat NOT "Moon Pix"', 0],
      ['it has OR', 'cat OR "Moon Pix"', 0],
      ['it has a field term', 'artist:Cat "Moon Pix" power', 0],
      ['it has a quoted field term', 'album:"Moon Pix" cat', 0],
    ])('searches once when %s: %j', async (_label, q, total) => {
      const { data } = await passes(q, [{ total }]);

      expect(data).toHaveLength(1);
    });

    it('cuts to the latest 16 words after the split, rather than refusing them', async () => {
      const words = Array.from({ length: 20 }, (_, i) => `word${i + 1}`);
      const { answer, data } = await passes(`"${words.join(' ')}" Stereolab`, [{ total: 0 }, { total: 1 }]);

      expect(answer.total).toBe(1);
      expect(data[1].match(/\bw\d+ AS MATERIALIZED/g)).toHaveLength(16);
      expect(data[1]).not.toContain(`to_tsquery('simple', 'word5')`);
      expect(data[1]).toContain(`to_tsquery('simple', 'word6')`);
    });
  });

  describe('flag on, track levels on', () => {
    beforeEach(() => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
      resetSharedMatcherConfig();
      process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED = 'true';
      resetTrackIndexConfig();
    });

    const flat = async (q: string, overrides: object = {}) =>
      (await statementsFor(q, overrides)).slice(0, 2).map((s) => s.replace(/\s+/g, ' '));
    const trackRead = (level: string, query: string) =>
      `SELECT library_track_index.library_id AS id, ${level} AS level FROM WHERE library_track_index.search_doc @@ to_tsquery('simple', ${query})`;
    const wholeOrStart = (word: string) =>
      `CASE WHEN library_track_index.search_doc @@ to_tsquery('simple', '${word}') THEN 4 ELSE 5 END`;

    /** A statement up to the page it chooses: what decides the records. */
    const membership = (sql: string) => sql.split('page AS (')[0];

    it('reads the track table once per word, on it alone, leaving out what the names hold', async () => {
      for (const sql of (await flat('Orb Towers')).map(membership)) {
        for (const word of ['Orb', 'Towers']) {
          expect(sql).toContain(wholeOrStart(word));
          expect(sql).toContain(
            `library_track_index.search_doc @@ to_tsquery('simple', '${word}':*) AND NOT EXISTS (SELECT 1 FROM w`
          );
        }
        expect(occurrences(sql, 'AND NOT EXISTS (SELECT 1 FROM w')).toBe(2);
        expect(sql).not.toContain('library_track_data');
        expect(sql).not.toContain('JOIN library_track_index');
      }
    });

    it.each([
      ['to', false],
      ['tow', true],
      // letters and digits are counted, not characters: `o)))` as a word start is every word starting with `o`
      ['o)))', false],
      ['R&B', false],
      ["a's", false],
      ['U.F.Orb', true],
    ])('%j matches a track word start: %s', async (word, starts) => {
      const [data] = await flat(word);
      const quoted = `'${word.replace(/'/g, "''")}'`;

      expect(data).toContain(
        starts
          ? `FROM WHERE library_track_index.search_doc @@ to_tsquery('simple', ${quoted}:*)`
          : trackRead('4', quoted)
      );
      expect(data.includes('THEN 4 ELSE 5 END AS level')).toBe(starts);
    });

    it.each(['!!!', '( )', 'artist:Stereolab', 'album:"Moon Pix"', 'NOT artist:Stereolab', 'NOT &', 'track:'])(
      '%j reads no track table',
      async (q) => {
        for (const sql of await statementsFor(q)) {
          expect(sql).not.toContain('library_track_index');
        }
      }
    );

    it('reads tracks for a quoted term as a phrase, in a CTE of its own beside the names', async () => {
      const [data] = await flat('"Jungle Lion"');

      expect(data).toContain('AS MATERIALIZED (SELECT library.id, 1 AS level FROM WHERE');
      expect(data).toContain(
        "SELECT library_track_index.library_id AS id, 4 AS level FROM WHERE library_track_index.search_doc @@ phraseto_tsquery('simple', Jungle Lion) AND NOT EXISTS (SELECT 1 FROM t0n"
      );
      expect(data).toContain('page_turn');
    });

    it.each(['AC/DC', 'd.o.a.', 'rock-n-roll'])(
      'searches %j in tracks as typed, and with its punctuation read as spaces',
      async (value) => {
        const [data] = await flat(`track:"${value}"`);

        expect(data).toContain(
          `(phraseto_tsquery('simple', ${value}) || phraseto_tsquery('simple', ${value.replace(/\W+/g, ' ').trim()}))`
        );
      }
    );

    it('reads only the track index for a track: word, with no names CTE', async () => {
      const [data] = await flat('track:jungle');

      expect(data).toContain(`${wholeOrStart('jungle')} AS level FROM WHERE`);
      expect(data).not.toContain('ILIKE');
      expect(data).toContain('page_turn');
    });

    it.each(['"!!!"', '"½"', 'Stereolab "&"', 'NOT "?!"'])(
      'reads no track table for %j, a quoted value the text search reads nothing of',
      async (q) => {
        const statements = (await flat(q)).join(' ');

        expect(statements).not.toContain('library_track_data');
        expect(statements).not.toContain('phraseto_tsquery');
      }
    );

    it.each([
      ['track:rock track:& track:roll', ['rock', 'roll']],
      ['rock track:½ NOT track:-', []],
      ["track:&amp; track:' album:x", ['x']],
      ['track:&', ['&']],
      ['track:& NOT track:-', ['&']],
      ['NOT track:&', []],
      ['track:8 track:"&"', ['8', '&']],
      ['track:"<Interlude>" track:x', ['<Interlude>', 'x']],
    ])('%j keeps the terms %j: an unread track: word only where nothing else is', (q, kept) => {
      const branches = planBranches(parseSearchQuery(q, CATALOG_TRACK_PARSER_CONFIG));

      expect(branches.flatMap((branch) => branch.terms.map((term) => term.value))).toEqual(kept);
    });

    it.each(['track:\u0301', 'Stereolab OR track:\u0301'])(
      'sends no tsquery for %j, whose word the accent fold leaves empty',
      async (q) => {
        const statements = (await flat(q)).join(' ');

        expect(statements).toContain("to_tsquery('simple', )");
        expect(statements).not.toContain("''");
      }
    );

    it('excludes by id, so that a record with no track data is kept', async () => {
      const [data] = await flat('Stereolab NOT track:jungle');

      expect(data).toContain('NOT EXISTS (SELECT 1 FROM t');
    });

    it('runs no fallback for a track: term, which is not plain text', async () => {
      execute.mockReset();
      execute.mockResolvedValue([]);
      await searchLibrary({ ...BASE, q: 'track:jungle' });

      expect(isPlainTextQuery(parseSearchQuery('track:jungle', CATALOG_TRACK_PARSER_CONFIG))).toBe(false);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(runCatalogTrackSearchCascade).not.toHaveBeenCalled();
    });

    it('counts each track: term toward the term limit', async () => {
      await expect(
        statementsFor('track:a '.concat(Array.from({ length: 16 }, (_, i) => `w${i}`).join(' ')))
      ).rejects.toThrow('at most 16');
    });

    it('parses track: as a bare word with the track flag off', async () => {
      delete process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;
      resetTrackIndexConfig();
      const [data] = await flat('track:jungle');

      expect(data).toContain("to_tsquery('simple', 'track:jungle')");
      expect(data).not.toContain('library_track');
    });

    it('reads tracks for an excluded word, with no track family when no word is required', async () => {
      const [data] = await flat('NOT live');

      expect(data).toContain("FROM WHERE library_track_index.search_doc @@ to_tsquery('simple', 'live':*)");
      expect(data).not.toContain('page_turn');
    });

    describe('with the closest-spelling guess', () => {
      const builder = jest.mocked(trigramGuessRanks);
      beforeEach(() => {
        builder.mockReset();
        builder.mockReturnValue(sql`SELECT id, guess_rank FROM stand_in`);
      });
      afterEach(() => builder.mockReset());

      it('reads it, in the page and count statements, only where a track matches and no record is on a name level', async () => {
        for (const statement of await flat('Stereolab')) {
          expect(statement).toMatch(
            /guess AS MATERIALIZED \(SELECT \* FROM \(SELECT id, guess_rank FROM stand_in\) AS ranks WHERE \(SELECT EXISTS \(.*matched\.level IS NOT NULL\) AND NOT EXISTS \(.*matched\.level <= 3\)\)\)/
          );
          expect(statement).toContain('FROM with_guess AS matched');
          // The gate reads the materialized matches alone, so the union over them is not built apart from the page.
          expect(statement.split('guess AS MATERIALIZED')[1].split('with_guess AS')[0]).not.toContain('candidates');
        }
      });

      it('gives the guesses a family and a first-page share of their own, after the one-song matches', async () => {
        const [data] = await flat('Stereolab');

        expect(data).toMatch(/CASE WHEN matched\.level IS NULL AND array_position\(.*\) IS NOT NULL THEN 2 ELSE/);
        expect(data).toContain('COUNT(*) FILTER (WHERE page_family = 2)::int AS guess_count');
        expect(data).toContain('name_count + alias_count + song_count + guess_count AS page_total');
        expect(data).toMatch(/WHEN 1 THEN .* WHEN 2 THEN LEAST\(guess_count,.* WHEN 3 THEN .* ELSE /);
      });

      it.each(['Stereolab', 'Stereolab Emperor'])(
        'for %j, looks up no record on a name level and reads no ranked row for the guesses when there are none',
        async (q) => {
          // Only `relevance` compares names, where the lookup is read a third time.
          const [data] = await flat(q, { sort: 'relevance' });
          const lookup = 'CASE WHEN matched.level <= 3 THEN NULL ELSE array_position(';

          expect(data).toContain(lookup);
          // The cheap level test comes before the lookup.
          expect(data).toContain(`matched.level > 3 OR ${lookup}`);
          expect(data).toMatch(
            /FROM ranked WHERE page_(family|side) = 2 AND \(SELECT EXISTS \(SELECT 1 FROM guess\)\)/
          );
        }
      );

      it.each([
        ['relevance', true],
        ['album', false],
      ] as const)(
        'lets an exact other name stop nothing, and under %s keeps its records out of the guess: %s',
        async (sort, excluded) => {
          process.env.CATALOG_SEARCH_ALIAS_ENABLED = 'true';
          resetAliasConfig();

          for (const statement of await flat('Stereolab', { sort })) {
            const guess = statement.split('guess AS MATERIALIZED')[1].split('candidates AS')[0];
            expect(guess).not.toContain('FROM variant_exact AS matched');
            expect(guess.includes('AND ranks.id NOT IN (SELECT id FROM variant_exact)')).toBe(excluded);
          }
        }
      );

      it('asks for as many guesses as the page holds, under the request filters', async () => {
        await flat('  Stereolab Emperor ', { limit: 7, on_streaming: true });

        expect(builder).toHaveBeenCalledWith('Stereolab Emperor', 7, expect.anything());
      });

      it.each(['"Stereolab"', 'artist:Stereolab', 'Orb OR Towers', 'Orb NOT towers', 'Orb "Jungle Lion"', 'z', '!!!'])(
        'builds none for %j',
        async (q) => {
          await flat(q);

          expect(builder).not.toHaveBeenCalled();
        }
      );

      it('builds none when missing records are asked for, or with the track index off', async () => {
        await flat('Stereolab', { missing: true });
        delete process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;
        resetTrackIndexConfig();
        await flat('Stereolab');

        expect(builder).not.toHaveBeenCalled();
      });
    });

    it('gives song matches their own family and first-page share, with or without aliases', async () => {
      const [data] = await flat('Stereolab');

      expect(data).toContain('CASE WHEN matched.level > 3 THEN 1 ELSE 0 END AS page_family');
      expect(data).toContain('COUNT(*) FILTER (WHERE page_family = 1)::int AS song_count');
      expect(data).toContain('WHERE page_family = 1');
      expect(data).not.toContain('asa.');
    });

    // One song term to a branch: the song that brought a record in holds it, so no track list is read to order.
    it.each(['Stereolab', 'Orb OR Towers', 'track:orb', '"Jungle Lion"', 'Orb NOT towers', 'artist:Stereolab orb'])(
      '%j takes every song match to be on one song, reading no track list',
      async (q) => {
        const [data] = await flat(q);

        expect(data).not.toContain('library_track_data');
        expect(data).not.toContain('one_songs');
        expect(data).toContain('AS song_count');
      }
    );

    it.each(['Orb Towers', 'Orb track:towers', 'Orb "Jungle Lion"', 'Orb OR Towers Dub'])(
      '%j reads track lists to find the one-song matches, in the page statement alone',
      async (q) => {
        const [data, count] = await flat(q);

        expect(data).toContain('jsonb_array_elements(library_track_data.tracks)');
        expect(data).toContain('one_songs AS MATERIALIZED');
        expect(data).toContain('page_side');
        expect(count).not.toContain('library_track_data');
      }
    );

    it('reads no track of a record with more than 200 songs', async () => {
      const [data] = await flat('Orb Towers');

      // The 201st element is absent. The test is on the row, ahead of everything that reads its tracks.
      expect(data).toContain(
        'WHERE library_track_data.library_id = c.page_id AND (library_track_data.tracks -> 200) IS NULL AND found.level IS NOT NULL'
      );
    });

    it('asks of a song only the words the artist name and album title do not hold', async () => {
      const [data] = await flat('Orb Towers');

      for (const word of ['Orb', 'Towers']) {
        expect(data).toContain(`library.search_doc @@ to_tsquery('simple', '${word}':*AB)`);
        expect(data).toContain(`(library.artist_name ILIKE %${word}% ESCAPE`);
      }
    });

    it('tests each OR branch a record matches, and takes the best', async () => {
      const [data] = await flat('Orb Towers OR Dub Step');

      expect(data).toContain('bit_or(branch) AS branches');
      expect(data).toContain('LEAST(CASE WHEN c.page_branches & 1 <> 0 THEN');
      expect(data).toContain('CASE WHEN c.page_branches & 2 <> 0 THEN');
    });

    it('carries no branch bits for one branch', async () => {
      const [data] = await flat('Orb Towers');

      expect(data).not.toContain('page_branches');
      expect(data).not.toContain('bit_or');
    });

    it.each(['Orb Towers', 'Orb OR Towers Dub'])('orders %j by no song with the track flag off', async (q) => {
      delete process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;
      resetTrackIndexConfig();
      const statements = (await flat(q)).join(' ');

      expect(statements).not.toContain('library_track');
      expect(statements).not.toContain('song_count');
      expect(statements).not.toContain('page_record');
    });

    it('compares names with the query for name matches only', async () => {
      const [data] = await flat('Stereolab', { sort: 'relevance' });

      expect(data).toContain('CASE WHEN matched.level > 3 THEN 3 ELSE CASE WHEN lower(');
    });

    it.each(['1', 'TRUE', 'false'])('is off for %j, emitting the SQL of the first flag alone', async (value) => {
      delete process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;
      resetTrackIndexConfig();
      const unset = await statementsFor('Juana Molina');
      process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED = value;
      resetTrackIndexConfig();

      expect(await statementsFor('Juana Molina')).toEqual(unset);
    });

    describe('track hints', () => {
      const pageRow = (id: number, page_level: number | null, page_named = true) => ({
        id,
        page_level,
        page_named,
        page_total: 1,
        page_found: page_named ? 1 : 0,
      });
      const hint = { source: 'override', title: 'Towers of Dub', position: 'B1', artist_credit: null };

      /** Runs `searchLibrary` with the page statement answering `page`, then the hint read answering `hints`. */
      async function search(q: string, page: object[], hints: object[] = []) {
        execute.mockReset();
        execute.mockResolvedValueOnce(page).mockResolvedValueOnce(hints).mockResolvedValue([]);
        const answer = await searchLibrary({ ...BASE, q });
        return { ...answer, statements: execute.mock.calls.map((call) => renderSql(call[0]).replace(/\s+/g, ' ')) };
      }

      it('reads the tracks of the rows matched on a track level, once, by the positive words', async () => {
        const page = [pageRow(1, 1), pageRow(2, 4), pageRow(3, 5), pageRow(4, null), pageRow(5, null, false)];
        const { statements } = await search('Orb Towers NOT live', page);

        expect(statements).toHaveLength(2);
        const [, read] = statements;
        expect(read).toContain('library_track_data');
        expect(read).not.toContain('library_track_index');
        expect(read).toContain("to_tsquery('simple', 'Orb':*)");
        expect(read).toContain("to_tsquery('simple', 'Towers':*)");
        expect(read).not.toContain("'live'");
        expect(read).toContain('library_track_data.library_id IN (2, 3, 4)');
      });

      it('tests a track text for a word before vectorizing it, by lexemes the database reads from the word', async () => {
        const { statements } = await search('Orb', [pageRow(2, 4)]);

        expect(statements[1]).toContain("unnest(tsvector_to_array(to_tsvector('simple', Orb)))");
        expect(statements[1]).toContain('strpos(folded, (SELECT lexeme');
      });

      it.each([
        ['override', 'discogs_release'],
        ['album_metadata', 'discogs_release'],
        ['compilation', 'cta'],
      ])('a %s row gives source %s, with title, credit and position only', async (source, wire) => {
        const { results } = await search('Towers', [pageRow(2, 4)], [{ ...hint, id: 2, source }]);

        expect(results[0].matched_via).toEqual([
          { title: 'Towers of Dub', position: 'B1', artist_credit: null, source: wire },
        ]);
      });

      it.each([
        ['names matched them all', [pageRow(1, 1), pageRow(2, 3)]],
        ['only an alias brought them in', [pageRow(1, null, false)]],
      ])('reads nothing when %s', async (_why, page) => {
        const { statements } = await search('Towers', page);

        expect(statements.join(' ')).not.toContain('library_track_data');
      });

      it('reads nothing with the track flag off', async () => {
        delete process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;
        resetTrackIndexConfig();
        const { statements, results } = await search('Towers', [pageRow(2, 4)]);

        expect(statements).toHaveLength(1);
        expect(results[0]).not.toHaveProperty('matched_via');
      });
    });

    it('has no effect without the first flag', async () => {
      delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
      resetSharedMatcherConfig();
      const on = await statementsFor('Juana Molina');
      delete process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;
      resetTrackIndexConfig();

      expect(on).toEqual(await statementsFor('Juana Molina'));
      expect(on.join(' ')).not.toContain('library_track_index');
    });
  });

  describe('flag off', () => {
    it.each(
      ['', 'Juana Molina', 'artist:Stereolab'].flatMap((q) => [
        [q, 'asc' as const],
        [q, 'desc' as const],
      ])
    )('sort=relevance with q=%j order=%s is exactly album asc', async (q, order) => {
      expect(await statementsFor(q, { sort: 'relevance', order })).toEqual(
        await statementsFor(q, { sort: 'album', order: 'asc' })
      );
    });

    it('keeps the pre-#3741 single SELECT over library_artist_view for a bare-word query', async () => {
      const [data, count, ...rest] = await statementsFor('Juana Molina', { page: 0 });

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

    it('keeps the view predicate for field, quoted, NOT and OR terms', async () => {
      const [data] = await statementsFor('Stereolab OR artist:Cat NOT label:"Sonamos"');

      const term = (column: string, pattern: string) => `library_artist_view.${column} ILIKE ${pattern} ESCAPE '\\'`;
      expect(data.replace(/\s+/g, ' ')).toContain(
        `WHERE ((${['artist_name', 'album_title', 'label'].map((c) => term(c, '%Stereolab%')).join(' OR ')}) ` +
          `OR ${term('artist_name', '%Cat%')} AND (${term('label', 'Sonamos')}) IS NOT TRUE) ) AS raw`
      );
      expect(data).not.toContain('MATERIALIZED');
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
