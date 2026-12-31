/**
 * The shared catalog matcher's fallback chain on both endpoints: fuzzy, then compilation, then LML, run through the
 * real `library.service` so that only the database and LML are stubbed. What the statements return is pinned against
 * Postgres in tests/integration/library-shared-matcher-parity.spec.js.
 */
import { jest } from '@jest/globals';
import { db } from '../../mocks/database.mock';
import { renderSql } from '../../utils/render-sql';

const mockLookupBySong = jest.fn<() => Promise<unknown>>();
jest.mock('@wxyc/lml-client', () => ({
  ...jest.requireActual<object>('@wxyc/lml-client'),
  lookupBySong: mockLookupBySong,
}));
const mockCapture = jest.fn<(message: unknown) => void>();
jest.mock('../../../apps/backend/utils/posthog', () => ({
  getServicesPostHogClient: () => ({ capture: mockCapture }),
}));
// No record is accented: the read is a statement of its own, which would shift every statement counted here.
jest.mock('../../../apps/backend/services/library-accented-records.service', () => ({
  readAccentedRecords: () => Promise.resolve(() => undefined),
}));
jest.mock('../../../apps/backend/services/library-artist-name-assertion.service', () => ({
  checkLibraryArtistNameHealth: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

import { searchLibrary, searchLibraryViewRows } from '../../../apps/backend/services/library-search.service';
import { __resetTrackSearchCacheForTests } from '../../../apps/backend/services/library.service';
import { resetConfig as resetSharedMatcherConfig } from '../../../apps/backend/config/catalogSharedMatcher';
import { resetConfig as resetAliasConfig } from '../../../apps/backend/config/catalogSearchAlias';
import { resetConfig as resetTrackSearchConfig } from '../../../apps/backend/config/catalogTrackSearch';
import { resetConfig as resetTrackIndexConfig } from '../../../apps/backend/config/catalogTrackIndexMatch';
import { resetConfig as resetSongTitleTypoConfig } from '../../../apps/backend/config/catalogSongTitleTypoMatch';

const execute = db.execute as unknown as jest.Mock<(query: unknown) => Promise<unknown[]>>;

type Step =
  | 'match'
  | 'view-only'
  | 'fuzzy'
  | 'time-limit'
  | 'threshold'
  | 'titles'
  | 'title-rows'
  | 'songs'
  | 'score'
  | 'compilation'
  | 'view'
  | 'count';
const stepOf = (statement: string): Step => {
  if (statement.includes('pg_trgm.similarity_threshold')) {
    return 'threshold';
  }
  if (statement.includes("set_config('statement_timeout'")) {
    return 'time-limit';
  }
  if (statement.includes('fix_title')) {
    return 'titles';
  }
  if (statement.includes('AS word_row')) {
    return 'songs';
  }
  if (statement.includes('jsonb_to_recordset') && statement.includes('AS t(id int, song int, text text)')) {
    return 'score';
  }
  if (statement.includes('cta_track_title')) return 'compilation';
  if (statement.includes('MATERIALIZED')) return 'match';
  if (statement.includes('array_position') && statement.includes('album_rank')) {
    return 'title-rows';
  }
  if (statement.includes('AS album_score') && statement.includes('album_rank')) return 'fuzzy';
  if (statement.includes('AS "bandcamp_id"')) return 'view-only';
  return statement.includes('AS total') ? 'count' : 'view';
};

const row = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  add_date: '2024-01-15',
  album_title: `Album ${id}`,
  artist_name: 'Stereolab',
  plays: 0,
  genre_name: 'Rock',
  format_name: 'cd',
  rotation_bin: null,
  on_streaming: true,
  legacy_release_id: null,
  ...overrides,
});

let found: Partial<Record<Step, object[]>>;

/** A text the scoring statement is given: a name of record `id`, or with `song` one of that song's two. */
type ScoredText = { id: number; song: number | null; text: string | null };
/**
 * The scoring statement's answer: each text it was given, folded only to lower case, with the score that `scores` holds
 * for that text, else for its record.
 */
const scoreRows = (statement: string, scores: { id?: number; text?: string; score: number }[]) =>
  (JSON.parse(/(\[\{.*\}\])/.exec(statement)[1]) as ScoredText[]).map(({ id, song, text }) => ({
    id,
    song,
    folded: text?.toLowerCase() ?? null,
    score: (scores.find((entry) => entry.text === text) ?? scores.find((entry) => entry.id === id))?.score ?? 0,
    typed: 'back babby',
  }));
const answerTo = (query: unknown): object[] => {
  const statement = renderSql(query);
  const step = stepOf(statement);
  const rows = found[step] ?? [];
  return step === 'score' ? scoreRows(statement, rows as { id?: number; score: number }[]) : rows;
};
const statements = () => execute.mock.calls.map((call) => renderSql(call[0]).replace(/\s+/g, ' '));
const steps = () => [...statements().map(stepOf), ...(mockLookupBySong.mock.calls.length > 0 ? ['lml' as const] : [])];
const statementOf = (step: Step) => statements().find((statement) => stepOf(statement) === step) ?? '';

const modern = async (q: string, overrides: Record<string, unknown> = {}) =>
  (await searchLibrary({ q, page: 0, limit: 5, sort: 'relevance', order: 'asc', ...overrides })).results;
const classic = (q: string) => searchLibraryViewRows(q);
const ENDPOINTS = [
  ['GET /library/query', modern],
  ['GET /library/', classic],
] as const;

const FLAGS = [
  'CATALOG_SHARED_MATCHER_ENABLED',
  'CATALOG_SEARCH_ALIAS_ENABLED',
  'CATALOG_TRACK_SEARCH_CTA_ENABLED',
  'CATALOG_TRACK_SEARCH_DISCOGS_ENABLED',
  'CATALOG_TRACK_INDEX_MATCH_ENABLED',
  'CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED',
] as const;
const original = FLAGS.map((flag) => process.env[flag]);
const resetAll = () => {
  resetSharedMatcherConfig();
  resetAliasConfig();
  resetTrackSearchConfig();
  resetTrackIndexConfig();
  resetSongTitleTypoConfig();
};

beforeEach(() => {
  process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
  process.env.CATALOG_TRACK_SEARCH_CTA_ENABLED = 'true';
  process.env.CATALOG_TRACK_SEARCH_DISCOGS_ENABLED = 'true';
  delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
  delete process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;
  delete process.env.CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED;
  resetAll();
  __resetTrackSearchCacheForTests();
  found = {};
  execute.mockReset();
  execute.mockImplementation((query) => Promise.resolve(answerTo(query)));
  mockLookupBySong.mockReset();
  mockLookupBySong.mockResolvedValue({ results: [] });
  mockCapture.mockReset();
  db.select.mockReturnValue({
    from: jest.fn(() => ({ where: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]) })),
  });
});

afterAll(() => {
  FLAGS.forEach((flag, i) => {
    if (original[i] === undefined) delete process.env[flag];
    else process.env[flag] = original[i];
  });
  resetAll();
});

// A matcher row lacks the view-only columns.
const matched = [row(1, { page_total: 1, page_found: 1, legacy_release_id: undefined })];
const compiled = [row(3, { cta_track_title: 'Call Your Name', cta_artist_name: 'Juana Molina', library_rank: 1 })];

describe.each(ENDPOINTS)('the fallback chain on %s', (endpoint, search) => {
  const readsViewOnly = endpoint === 'GET /library/' ? ['view-only'] : [];

  it.each<[string, Partial<Record<Step, object[]>>, number[], string[]]>([
    ['a level finds something', { match: matched }, [1], ['match', ...readsViewOnly]],
    ['fuzzy finds something', { fuzzy: [row(2, { album_rank: 1 })] }, [2], ['match', 'fuzzy']],
    ['only a compilation credit does', { compilation: compiled }, [3], ['match', 'fuzzy', 'compilation']],
    ['nothing does', {}, [], ['match', 'fuzzy', 'compilation', 'lml']],
  ])('when %s, runs no further step', async (_label, rows, ids, ran) => {
    found = rows;

    expect((await search('zorbolan')).map((result) => result.id)).toEqual(ids);
    expect(steps()).toEqual(ran);
  });

  it.each([
    '"Juana Molina"',
    'zorbolan "Juana Molina"',
    'artist:zorbolan',
    'zorbolan NOT quuxly',
    'zorbolan OR quuxly',
  ])('runs none of the three for %j', async (q) => {
    await search(q);

    expect(steps().filter((step) => step !== 'match')).toEqual([]);
  });

  it.each([
    ['one character has no spelling to compare', 'z', ['match']],
    ['punctuation only', '~^', ['match']],
    ['a short word is fuzzy only', 'zor', ['match', 'fuzzy']],
    ['seven words are fuzzy only', 'zorbolan quuxly vimble nack drossel prun wex', ['match', 'fuzzy']],
  ])('%s: %j', async (_label, q, ran) => {
    await search(q);

    expect(steps()).toEqual(ran);
  });

  it('never runs the view query for text that matches nothing', async () => {
    await search('of');

    expect(steps()).not.toContain('view');
    expect(steps()).not.toContain('count');
  });

  it('runs fuzzy when the matched rows are alias records alone', async () => {
    found = { match: [row(1, { page_total: 1, page_found: 0, page_family: 1 })], fuzzy: [row(2)] };

    expect((await search('zorbolan')).map((result) => result.id)).toEqual([2, 1]);
  });
});

describe.each(ENDPOINTS)('the closest-spelling guess with the track index read, on %s', (endpoint, search) => {
  const readsViewOnly = endpoint === 'GET /library/' ? ['view-only'] : [];
  // The guess the matcher's own statement holds, placed there when only songs match.
  const holdsGuess = () => /\bguess AS MATERIALIZED\b/.test(statementOf('match'));

  beforeEach(() => {
    process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED = 'true';
    resetAll();
  });

  it('runs no later step for a search that has song matches, the outside lookup above all', async () => {
    found = { match: [row(1, { page_total: 1, page_found: 1, page_level: 4, legacy_release_id: undefined })] };

    await search('zorbolan quuxly');

    expect(holdsGuess()).toBe(true);
    expect(steps()).toEqual(['match', ...readsViewOnly]);
    expect(mockLookupBySong).not.toHaveBeenCalled();
  });

  it('runs the whole chain when nothing matches', async () => {
    await search('zorbolan');

    expect(steps()).toEqual(['match', 'fuzzy', 'compilation', 'lml']);
  });

  it.each([
    '"Juana Molina"',
    'zorbolan "Juana Molina"',
    'artist:zorbolan',
    'zorbolan NOT quuxly',
    'zorbolan OR quuxly',
    'z',
    '~^',
  ])('puts no guess in the statement for %j', async (q) => {
    await search(q);

    expect(statementOf('match')).not.toBe('');
    expect(holdsGuess()).toBe(false);
  });

  it('puts no guess in the statement with the track index off', async () => {
    delete process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;
    resetAll();

    await search('zorbolan');

    expect(statementOf('match')).not.toBe('');
    expect(holdsGuess()).toBe(false);
  });
});

describe('the fuzzy step', () => {
  it('adds no alias rows of its own, and breaks a tie by plays before id, ahead of the limit', async () => {
    process.env.CATALOG_SEARCH_ALIAS_ENABLED = 'true';
    resetAliasConfig();

    await modern('zorbolan');

    expect(statementOf('fuzzy')).not.toContain('alias_hits');
    expect(statementOf('fuzzy')).toMatch(
      /DENSE_RANK\(\) OVER \(ORDER BY GREATEST\(.*\) DESC, COALESCE\(.*plays.*, 0\) DESC, .*id.* ASC\) AS album_rank/
    );
    expect(statementOf('fuzzy')).toContain('ORDER BY album_score DESC, album_plays_count DESC, id ASC');
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['genres', { genres: ['Rock'] }, 'genres.genre_name IN (Rock)'],
    ['formats', { formats: ['cd'] }, 'format.format_name IN (cd)'],
    ['rotation_bins', { rotation_bins: ['H'] }, 'AND rotation.rotation_bin IN (H)'],
    ['on_streaming', { on_streaming: false }, 'library.on_streaming = false'],
    ['missing=false', { missing: false }, 'NOT (library.date_lost IS NOT NULL'],
  ])('filters fuzzy and compilation in SQL by %s', async (_label, filter, predicate) => {
    db.select.mockReturnValue({
      from: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([{ name: 'Rock' }, { name: 'cd' }]),
    });

    await modern('zorbolan', filter);

    expect(statementOf('fuzzy')).toContain(predicate);
    expect(statementOf('compilation')).toContain(predicate);
  });

  it('is skipped, with the rest of the chain, when only missing records are asked for', async () => {
    await modern('zorbolan', { missing: true });

    expect(steps()).toEqual(['match']);
  });

  it('matches spelling against the latest 16 words of a longer query', async () => {
    const words = Array.from({ length: 17 }, (_, i) => `word${i + 1}`);

    await modern(words.join(' '));

    expect(statementOf('fuzzy')).toContain(words.slice(1).join(' '));
    expect(statementOf('fuzzy')).not.toContain(words.join(' '));
  });

  // The search returns closest first: the first has the fewest plays and the last title.
  const closestFirst = [
    row(9, { album_title: 'Zed', album_plays_count: 1, album_score: 0.9 }),
    row(4, { album_title: 'Aluminum Tunes', album_plays_count: 50, album_score: 0.4 }),
  ];

  it.each<[string, string, number[]]>([
    ['relevance', 'asc', [9, 4]],
    ['relevance', 'desc', [9, 4]],
    ['album', 'asc', [4, 9]],
    ['plays', 'desc', [4, 9]],
    ['plays', 'asc', [9, 4]],
  ])('orders its rows under sort=%s, order=%s, by the album_plays count', async (sort, order, ids) => {
    found = { fuzzy: closestFirst };

    const results = await modern('zorbolan', { sort, order });

    expect(results.map((result) => result.id)).toEqual(ids);
    expect(results.map((result) => result.plays)).toEqual(ids.map((id) => (id === 9 ? 1 : 50)));
    expect(results[0]).not.toHaveProperty('album_score');
  });
});

describe('closest_spelling on GET /library/query', () => {
  const answer = (q: string, overrides: Record<string, unknown> = {}) =>
    searchLibrary({ q, page: 0, limit: 1, sort: 'relevance', order: 'asc', ...overrides });
  const closest = [row(2, { album_rank: 1 }), row(4, { album_rank: 2 })];

  it.each([
    [0, [2]],
    [1, [4]],
  ])('is true on page %i of the closest-spelling rows', async (page, ids) => {
    found = { fuzzy: closest };

    const { results, closest_spelling } = await answer('sterolab', { page });

    expect(results.map((result) => result.id)).toEqual(ids);
    expect(closest_spelling).toBe(true);
  });

  it('is true when alias records are listed with the closest spellings', async () => {
    process.env.CATALOG_SEARCH_ALIAS_ENABLED = 'true';
    resetAliasConfig();
    found = { match: [row(1, { page_total: 1, page_found: 0, page_family: 1 })], fuzzy: [row(2)] };

    expect((await answer('sterolab', { limit: 5 })).closest_spelling).toBe(true);
  });

  it.each<[string, string, Partial<Record<Step, object[]>>, number[]]>([
    ['a real match', 'stereolab', { match: matched, fuzzy: closest }, [1]],
    ['a compilation-credit answer', 'sterolab', { compilation: compiled }, [3]],
    ['a fielded misspelling', 'artist:sterolab', { fuzzy: closest }, []],
    ['a search nothing answers', 'sterolab', {}, []],
  ])('is absent for %s', async (_label, q, rows, ids) => {
    found = rows;

    const result = await answer(q);

    expect(result.results.map(({ id }) => id)).toEqual(ids);
    expect(result).not.toHaveProperty('closest_spelling');
  });

  it('is absent when close spellings are listed after song matches', async () => {
    process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED = 'true';
    resetAll();
    found = {
      match: [row(1, { page_total: 2, page_found: 1, page_level: 4 }), row(2, { page_total: 2, page_found: 1 })],
    };

    expect(await answer('sterolab', { limit: 5 })).not.toHaveProperty('closest_spelling');
  });

  it('is absent with the shared matcher off', async () => {
    delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
    resetAll();

    expect(await answer('sterolab')).not.toHaveProperty('closest_spelling');
  });
});

describe.each(ENDPOINTS)('corrected song titles on %s', (endpoint, search) => {
  const enable = (flag: string | null = 'true', trackIndex = 'true') => {
    process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED = trackIndex;
    if (flag === null) {
      delete process.env.CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED;
    } else {
      process.env.CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED = flag;
    }
    resetAll();
  };
  /** The one row of the ranking statement: records in order, each through word correction or not. */
  const ranking = (records: [id: number, word: boolean][], wordRan = false) => [
    {
      word_ran: wordRan,
      titles: ['back, baby'],
      alternatives: wordRan ? ['back', 'baby'] : null,
      records: records.length > 0 ? records.map(([id, word]) => ({ id, word })) : null,
    },
  ];
  const hint = (id: number) => ({
    id,
    source: 'discogs_release',
    title: 'Back, Baby',
    position: 'A1',
    artist_credit: null,
  });
  const wireHint = { title: 'Back, Baby', position: 'A1', artist_credit: null, source: 'discogs_release' };
  const typoTables = /library_song_title|library_song_word|library_search_text/;
  const songsRead = () => statementOf('songs');
  const events = () =>
    mockCapture.mock.calls
      .map(([message]) => message as { event: string; properties: Record<string, unknown> })
      .filter(({ event }) => event === 'catalog_search_song_title_typo');

  it.each<[string, string | null, string]>([
    ['unset', null, 'true'],
    ['1', '1', 'true'],
    ['TRUE', 'TRUE', 'true'],
    ['on, but the track index off', 'true', 'false'],
  ])("issues exactly today's statements with the flag %s", async (_label, flag, trackIndex) => {
    enable(null, trackIndex);
    await search('back babby');
    const today = statements();
    execute.mockClear();
    __resetTrackSearchCacheForTests();

    enable(flag, trackIndex);
    found = { titles: ranking([[2, false]]) };
    await search('back babby');

    expect(statements()).toEqual(today);
    expect(statements().filter((statement) => typoTables.test(statement))).toEqual([]);
  });

  it('lists the records after the name guess finds nothing, and runs no later step', async () => {
    enable();
    found = { titles: ranking([[2, false]]), 'title-rows': [row(2)], songs: [hint(2)] };

    const results = await search('back babby');

    expect(results).toEqual([expect.objectContaining({ id: 2, matched_via: [wireHint] })]);
    expect(steps().filter((step) => step !== 'view-only')).toEqual([
      'match',
      'fuzzy',
      'time-limit',
      'threshold',
      'titles',
      'title-rows',
      'time-limit',
      'songs',
      'time-limit',
      'score',
    ]);
  });

  it('sets the threshold for its own transaction, never the session', async () => {
    enable();

    await search('back babby');

    expect(statementOf('threshold')).toContain("set_config('pg_trgm.similarity_threshold', '0.5', true)");
    expect(db.transaction).toHaveBeenCalled();
  });

  /** The scoring statement's answer. */
  const scored = (scores: Record<number, number>) =>
    Object.entries(scores).map(([id, score]) => ({ id: Number(id), score }));
  const names = (...ids: number[]) => ids.map((id, i) => row(id, { album_rank: i + 1 }));

  it.each<[string, Record<number, number>, number[]]>([
    ['every corrected title is closer', { 4: 0.3, 5: 0.2, 2: 0.9, 6: 0.8 }, [2, 6, 4, 5]],
    ['every name guess is closer', { 4: 0.9, 5: 0.8, 2: 0.3, 6: 0.2 }, [4, 5, 2, 6]],
    ['the two kinds alternate', { 4: 0.6, 5: 0.4, 2: 0.7, 6: 0.5 }, [2, 4, 6, 5]],
    ['a later name guess is closest', { 4: 0.3, 5: 0.9, 2: 0.5, 6: 0.4 }, [5, 2, 6, 4]],
    ['all tie: name guesses first, each kind in its own order', { 4: 0.5, 5: 0.5, 2: 0.5, 6: 0.5 }, [4, 5, 2, 6]],
  ])('lists name guesses and corrected titles as one list, closest first: %s', async (_label, scores, ids) => {
    enable();
    found = {
      fuzzy: names(4, 5),
      titles: ranking([
        [2, false],
        [6, false],
      ]),
      'title-rows': [row(2), row(6)],
      songs: [hint(2), hint(6)],
      score: scored(scores),
    };

    const results = await search('back babby');

    expect(results.map(({ id }) => id)).toEqual(ids);
    expect(results.find(({ id }) => id === 2)).toHaveProperty('matched_via', [wireHint]);
    expect(results.find(({ id }) => id === 4)).not.toHaveProperty('matched_via');
  });

  it('lists a record found both ways once, scored on its names and songs, with its songs', async () => {
    enable();
    found = {
      fuzzy: names(4, 5),
      titles: ranking([
        [5, false],
        [2, false],
      ]),
      'title-rows': [row(5), row(2)],
      songs: [hint(5), hint(2)],
      score: scored({ 4: 0.6, 5: 0.9, 2: 0.3 }),
    };

    const results = await search('back babby');

    expect(results.map(({ id }) => id)).toEqual([5, 4, 2]);
    expect(results[0]).toHaveProperty('matched_via', [wireHint]);
    // Both sides are folded the same way, and each text is scored by itself.
    expect(statementOf('score').match(/fold_artist_name/g)).toHaveLength(2);
    expect(statementOf('score')).toContain('similarity(t.folded, q.folded)');
    const texts = JSON.parse(/(\[\{.*\}\])/.exec(statementOf('score'))[1]) as { id: number; text: string | null }[];
    expect(texts.filter(({ id }) => id === 5).map(({ text }) => text)).toEqual([
      'Stereolab',
      'Album 5',
      'Back, Baby',
      null,
    ]);
  });

  /** A matched song of record `id`, by title. */
  const song = (id: number, title: string) => ({ ...hint(id), title });

  it.each<[string, object[], number[], number[]]>([
    ['a song that leaves a typed word out does not count', [song(2, 'Back')], [4, 2], [2]],
    ['a song with every typed word counts', [song(2, 'Back, Baby')], [2, 4], [2]],
    ['one of two songs is enough', [song(2, 'Back'), song(2, 'Back, Baby')], [2, 4], [2]],
  ])('%s', async (_label, songs, ids, named) => {
    enable();
    found = {
      fuzzy: names(4),
      titles: ranking([[2, false]]),
      'title-rows': [row(2, { artist_name: 'Juana Molina' })],
      songs,
      score: [
        { id: 4, score: 0.4 },
        { id: 2, score: 0.5 },
      ],
    };

    const results = await search('back babby');

    expect(results.map(({ id }) => id)).toEqual(ids);
    expect(results.filter((result) => 'matched_via' in result).map(({ id }) => id)).toEqual(named);
  });

  /** A song the read returns for the ranking alone. */
  const unnamed = (id: number, title: string) => ({ ...song(id, title), ranking_only: true });

  it('ranks a record by a song read for the ranking alone, and names none of those', async () => {
    enable();
    found = {
      fuzzy: names(4),
      titles: ranking([
        [2, true],
        [6, true],
      ]),
      'title-rows': [row(2), row(6)],
      songs: [unnamed(2, 'Back, Baby'), song(6, 'Back, Baby'), unnamed(6, 'Baby Back')],
      score: [
        { id: 4, score: 0.4 },
        { id: 2, score: 0.5 },
        { id: 6, score: 0.6 },
      ],
    };

    const results = await search('back babby');

    expect(results.map(({ id }) => id)).toEqual([6, 2, 4]);
    expect(results[0]).toHaveProperty('matched_via', [wireHint]);
    expect(results[1]).not.toHaveProperty('matched_via');
  });

  it('orders the records with no song that counts without the songs read for the ranking alone', async () => {
    enable();
    found = {
      titles: ranking([
        [2, true],
        [6, true],
      ]),
      'title-rows': [row(2), row(6)],
      songs: [unnamed(2, 'Back'), song(6, 'Baby')],
      score: [
        { text: 'Back', score: 0.9 },
        { id: 2, score: 0.1 },
        { id: 6, score: 0.5 },
      ],
    };

    expect((await search('back babby')).map(({ id }) => id)).toEqual([6, 2]);
  });

  it('counts the words of the record names toward a song', async () => {
    enable();
    found = {
      fuzzy: names(4),
      titles: ranking([[2, false]]),
      'title-rows': [row(2, { artist_name: 'Back Yard' })],
      songs: [song(2, 'Baby')],
      score: [
        { id: 4, score: 0.4 },
        { id: 2, score: 0.5 },
      ],
    };

    expect((await search('back babby')).map(({ id }) => id)).toEqual([2, 4]);
  });

  it('scores a record on the songs that count, and a name guess on its names', async () => {
    enable();
    found = {
      fuzzy: names(4, 5),
      titles: ranking([
        [4, false],
        [2, false],
      ]),
      'title-rows': [row(4), row(2)],
      songs: [song(4, 'Back'), song(2, 'Back, Baby'), song(2, 'Babby')],
      // The songs that leave a word out score highest, and neither lifts its record.
      score: [
        { text: 'Back', score: 0.9 },
        { text: 'Babby', score: 0.9 },
        { text: 'Back, Baby', score: 0.5 },
        { id: 4, score: 0.4 },
        { id: 5, score: 0.6 },
        { id: 2, score: 0.1 },
      ],
    };

    expect((await search('back babby')).map(({ id }) => id)).toEqual([5, 2, 4]);
  });

  it.each<[string, number[], number[]]>([
    ['after every name guess', [4], [6, 4, 7, 2]],
    ['as the answer when there is no name guess', [], [6, 7, 2]],
  ])('lists records with no song that counts by their score, %s', async (_label, guesses, ids) => {
    enable();
    found = {
      fuzzy: names(...guesses),
      titles: ranking([
        [2, false],
        [7, false],
        [6, false],
      ]),
      'title-rows': [row(2), row(7), row(6)],
      songs: [song(2, 'Back'), song(6, 'Back, Baby')],
      score: [
        { id: 4, score: 0.1 },
        { id: 2, score: 0.8 },
        { id: 6, score: 0.2 },
        { id: 7, score: 0.9 },
      ],
    };

    expect((await search('back babby')).map(({ id }) => id)).toEqual(ids);
  });

  it('runs when the name guess fills the page, and cuts the page after the merge', async () => {
    enable();
    found = {
      fuzzy: names(1, 2, 3, 4, 5),
      titles: ranking([[9, false]]),
      'title-rows': [row(9)],
      songs: [hint(9)],
      score: scored({ 1: 0.5, 2: 0.45, 3: 0.4, 4: 0.35, 5: 0.3, 9: 0.8 }),
    };

    const results = await search('back babby');

    expect(results.map(({ id }) => id)).toEqual([9, 1, 2, 3, 4]);
    expect(events()).toEqual([
      expect.objectContaining({ properties: expect.objectContaining({ outcome: 'ok', title_rows: 1 }) }),
    ]);
  });

  it('limits each correction, and not the two together, so that every record found is scored', async () => {
    enable();

    await search('back babby');

    const statement = statementOf('titles');
    const together = statement.slice(statement.indexOf('ranked AS ('), statement.indexOf('SELECT (SELECT need'));
    expect(together).toContain('UNION ALL');
    expect(together).not.toContain('LIMIT');
    expect(statement.match(/ORDER BY pos LIMIT/g)).toHaveLength(2);
  });

  it('scores every song the step matched, and names at most ten', async () => {
    enable();
    const songs = Array.from({ length: 12 }, (_, i) => ({ ...hint(2), title: `Back, Baby ${i + 1}` }));
    found = { titles: ranking([[2, true]], true), 'title-rows': [row(2)], songs };

    const [result] = await search('back babby');

    expect(statementOf('songs')).not.toContain('LIMIT');
    expect(statementOf('score')).toContain('Back, Baby 12');
    expect((result as { matched_via?: unknown[] }).matched_via).toHaveLength(10);
  });

  it('goes on to the later steps when it finds no record', async () => {
    enable();
    found = { titles: ranking([], true), compilation: compiled };

    expect((await search('xqzvbn')).map(({ id }) => id)).toEqual([3]);
    expect(steps().filter((step) => step !== 'view-only')).toEqual([
      'match',
      'fuzzy',
      'time-limit',
      'threshold',
      'titles',
      'compilation',
    ]);
  });

  it.each(['"back babby"', 'track:babby', 'back OR babby', 'back NOT babby', 'z', '~^'])(
    'gets no records from the step for %j',
    async (q) => {
      enable();

      await search(q);

      expect(statements().filter((statement) => typoTables.test(statement))).toEqual([]);
    }
  );

  /** The statement of a step fails, as one past its time limit does. The error carries the typed text. */
  const failing = (step: Step) =>
    execute.mockImplementation((query) => {
      const at = stepOf(renderSql(query));
      return at === step
        ? Promise.reject(
            Object.assign(new Error('Failed query: params: back babby'), {
              name: 'DrizzleQueryError',
              cause: { code: '57014' },
            })
          )
        : Promise.resolve(answerTo(query));
    });

  it.each<[Step, string]>([
    ['time-limit', 'ok'],
    ['threshold', 'ok'],
    ['titles', 'ok'],
    ['title-rows', 'ok'],
    ['songs', 'error'],
    ['score', 'ok'],
  ])('answers as with the flag off when the %s statement fails', async (step, hintsOutcome) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    for (const rows of [{ fuzzy: [row(4, { album_rank: 1 })] }, { compilation: compiled }]) {
      found = { ...rows, titles: ranking([[2, false]]), 'title-rows': [row(2)], songs: [hint(2)] };
      execute.mockImplementation((query) => Promise.resolve(answerTo(query)));
      enable(null);
      execute.mockClear();
      __resetTrackSearchCacheForTests();
      const off = await search('back babby');
      const offSteps = steps();
      execute.mockClear();
      mockCapture.mockClear();
      __resetTrackSearchCacheForTests();

      enable();
      failing(step);

      expect(await search('back babby')).toEqual(off);
      // Every step that runs without it still runs.
      expect(steps().filter((ran) => offSteps.includes(ran))).toEqual(offSteps);
      expect(events()).toEqual([
        expect.objectContaining({
          properties: expect.objectContaining({
            outcome: 'error',
            hints_outcome: hintsOutcome,
            word_rows: 0,
            title_rows: 0,
          }),
        }),
      ]);
    }
    expect(warn.mock.calls.flat().join(' ')).toContain('57014');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('babby');
    warn.mockRestore();
  });

  it('limits the time of its own statements, and edits no long word', async () => {
    enable();

    await search('back babby');

    expect(statementOf('time-limit')).toContain("set_config('statement_timeout', '1000', true)");
    expect(statementOf('titles')).toContain('length(w) BETWEEN 3 AND 32');
  });

  it('sends one event with counts and no text', async () => {
    enable();
    found = {
      titles: ranking(
        [
          [2, true],
          [6, false],
          [7, false],
        ],
        true
      ),
      'title-rows': [row(2), row(6), row(7)],
    };

    await search('back babby');

    expect(events()).toEqual([
      {
        distinctId: 'backend',
        event: 'catalog_search_song_title_typo',
        properties: {
          endpoint: endpoint === 'GET /library/' ? 'library' : 'query',
          word_count: 2,
          outcome: 'ok',
          hints_outcome: 'ok',
          word_correction: true,
          word_rows: 1,
          title_rows: 2,
          $process_person_profile: false,
        },
      },
    ]);
    expect(songsRead()).toContain('AS word_row');
  });
});

describe('corrected song titles on a later page', () => {
  it('scores the whole list again, so that pages agree, and sends no event', async () => {
    process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED = 'true';
    process.env.CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED = 'true';
    resetAll();
    found = {
      titles: [
        {
          word_ran: false,
          titles: ['back, baby'],
          alternatives: null,
          records: [
            { id: 21, word: false },
            { id: 22, word: false },
          ],
        },
      ],
      'title-rows': [row(21), row(22)],
    };

    const { results, closest_spelling } = await searchLibrary({
      q: 'back babby',
      page: 1,
      limit: 2,
      sort: 'relevance',
      order: 'asc',
    });

    // The chain's answer holds no more than one page.
    expect(results).toEqual([]);
    expect(closest_spelling).toBe(true);
    expect(steps()).toContain('score');
    expect(mockCapture).not.toHaveBeenCalled();
  });
});

describe('a merged list longer than the page', () => {
  it.each([
    [0, [9, 1, 2, 3, 4]],
    [1, []],
  ])('is cut to one page after the merge: page %i', async (page, ids) => {
    process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED = 'true';
    process.env.CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED = 'true';
    resetAll();
    found = {
      fuzzy: [1, 2, 3, 4, 5].map((id) => row(id, { album_rank: id })),
      titles: [{ word_ran: false, titles: ['back, baby'], alternatives: null, records: [{ id: 9, word: false }] }],
      'title-rows': [row(9)],
      songs: [
        {
          id: 9,
          source: 'discogs_release',
          title: 'Back, Baby',
          position: 'A1',
          artist_credit: null,
        },
      ],
      score: [1, 2, 3, 4, 5, 9].map((id) => ({ id, score: id === 9 ? 0.8 : 0.5 - id / 100 })),
    };

    const { results, total } = await searchLibrary({
      q: 'back babby',
      page,
      limit: 5,
      sort: 'relevance',
      order: 'asc',
    });

    expect(results.map(({ id }) => id)).toEqual(ids);
    expect(total).toBe(5);
  });
});

describe('the compilation step', () => {
  it('chooses its rows by plays, then id, before the limit', async () => {
    await modern('zorbolan');

    expect(statementOf('compilation')).toMatch(
      /DENSE_RANK\(\) OVER \(ORDER BY COALESCE\(.*plays.*, 0\) DESC, .*id.*\) AS library_rank/
    );
  });
});

describe('the LML fallback event', () => {
  /** LML names these records, and the catalog holds each one. */
  const lmlFinds = (ids: number[], overrides: Record<number, Record<string, unknown>> = {}) => {
    mockLookupBySong.mockResolvedValue({ results: ids.map((id) => ({ library_item: { id } })) });
    db.select.mockImplementation((projection: Record<string, unknown>) => {
      const rows =
        'library_id' in projection || 'album_id' in projection
          ? []
          : ids.map((id) => row(id, { legacy_release_id: id, ...overrides[id] }));
      const chain = {
        from: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        limit: () => chain,
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(rows).then(resolve),
      };
      return chain;
    });
  };
  const event = (properties: Record<string, unknown>) => ({
    distinctId: 'backend',
    event: 'catalog_search_lml_fallback',
    properties: {
      endpoint: 'query',
      returned_rows: false,
      row_count: 0,
      new_row_count: 0,
      word_count: 1,
      failed: false,
      cache_hit: false,
      $process_person_profile: false,
      ...properties,
    },
  });
  const events = () => mockCapture.mock.calls.map(([message]) => message);

  it.each([
    ['query', modern],
    ['library', classic],
  ] as const)('is sent once from %s, with counts and no query text', async (endpoint, search) => {
    lmlFinds([7, 8]);

    await search('zorbolan quuxly');

    expect(events()).toEqual([event({ endpoint, returned_rows: true, row_count: 2, new_row_count: 2, word_count: 2 })]);
  });

  it('is sent when LML finds nothing', async () => {
    await modern('zorbolan');

    expect(events()).toEqual([event({})]);
  });

  it.each<[string, Partial<Record<Step, object[]>>]>([
    ['a level', { match: matched }],
    ['fuzzy', { fuzzy: [row(2)] }],
    ['a compilation credit', { compilation: compiled }],
  ])('is not sent when %s finds rows', async (_label, rows) => {
    found = rows;

    await modern('zorbolan');

    expect(events()).toEqual([]);
  });

  it.each([
    ['the shared matcher', 'CATALOG_SHARED_MATCHER_ENABLED', 1],
    ['LML track search', 'CATALOG_TRACK_SEARCH_DISCOGS_ENABLED', 0],
  ])('is not sent with %s off', async (_label, flag, lookups) => {
    process.env[flag] = 'false';
    resetAll();

    await modern('zorbolan');

    expect(mockLookupBySong).toHaveBeenCalledTimes(lookups);
    expect(events()).toEqual([]);
  });

  it('says when the answer came from the cache', async () => {
    lmlFinds([7]);

    await modern('zorbolan');
    await modern('zorbolan');

    const counts = { returned_rows: true, row_count: 1, new_row_count: 1 };
    expect(mockLookupBySong).toHaveBeenCalledTimes(1);
    expect(events()).toEqual([event(counts), event({ ...counts, cache_hit: true })]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['throws', () => Promise.reject(new Error('LML unavailable'))],
    ['times out', () => Promise.resolve({ results: [], timeout: true })],
    ['replies degraded', () => Promise.resolve({ results: [], degraded: true, degraded_reason: 'deadline_exceeded' })],
    ['is not asked, its breaker open', () => Promise.resolve({ results: [], outcome: 'shed_breaker_open' })],
  ])('says it failed when LML %s, and the response is unchanged', async (_label, reply) => {
    mockLookupBySong.mockImplementation(reply);

    expect(await modern('zorbolan')).toEqual([]);
    expect(events()).toEqual([event({ failed: true })]);
  });

  it('is not sent for a later page', async () => {
    lmlFinds([7]);

    await modern('zorbolan', { page: 1 });

    expect(mockLookupBySong).toHaveBeenCalledTimes(1);
    expect(events()).toEqual([]);
  });

  it('does not count as new a record an alias also matched', async () => {
    process.env.CATALOG_SEARCH_ALIAS_ENABLED = 'true';
    resetAliasConfig();
    found = { match: [row(7, { page_total: 1, page_found: 0, page_family: 1 })] };
    lmlFinds([7, 8]);

    expect((await modern('zorbolan')).map((result) => result.id)).toEqual([7, 8]);
    expect(events()).toEqual([event({ returned_rows: true, row_count: 2, new_row_count: 1 })]);
  });

  it('does not count as new a row the filters drop', async () => {
    lmlFinds([7, 8], { 8: { on_streaming: false } });

    await modern('zorbolan', { on_streaming: true });

    expect(events()).toEqual([event({ returned_rows: true, row_count: 2, new_row_count: 1 })]);
  });

  it('never changes the response, even when the capture throws', async () => {
    lmlFinds([7]);
    mockCapture.mockImplementation(() => {
      throw new Error('PostHog down');
    });

    expect((await modern('zorbolan')).map((result) => result.id)).toEqual([7]);
    expect(mockCapture).toHaveBeenCalledTimes(1);
  });
});
