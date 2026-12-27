import { jest } from '@jest/globals';
import { db } from '../../mocks/database.mock';

// BS#1885: an alias-only primary result set must not suppress the
// catalog-track-search cascade. These tests pin the new gate
// (`totalNonAlias` from the count query) and the merge-instead-of-replace
// behavior in `library-search.service.ts::searchLibrary`.
//
// Mocks `library.service`'s `runCatalogTrackSearchCascade` directly rather than extending
// `library-search-alias.test.ts` — that file already imports the *real*
// `library.service` for its Both-mode describes, and Jest's module mock
// registry is per-file, so a real and a mocked `library.service` can't
// coexist in one file.

const mockRunCatalogTrackSearchCascade = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]);

jest.mock('../../../apps/backend/services/library.service', () => ({
  searchLibraryByTrigramBoth: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
  runCatalogTrackSearchCascade: mockRunCatalogTrackSearchCascade,
}));

type SpanLike = { setAttribute: jest.Mock; setAttributes: jest.Mock };
type SpanOpts = { name: string; op: string; attributes?: Record<string, unknown> };
const spanInstance: SpanLike = { setAttribute: jest.fn(), setAttributes: jest.fn() };
const mockStartSpan = jest.fn(<T>(_opts: SpanOpts, callback: (span: SpanLike) => T | Promise<T>): Promise<T> =>
  Promise.resolve(callback(spanInstance))
);
jest.mock('@sentry/node', () => ({
  startSpan: <T>(opts: SpanOpts, callback: (span: SpanLike) => T | Promise<T>): Promise<T> =>
    mockStartSpan(opts, callback),
  getActiveSpan: () => spanInstance,
}));

import { searchLibrary } from '../../../apps/backend/services/library-search.service';
import { resetConfig as resetCatalogSearchAliasConfig } from '../../../apps/backend/config/catalogSearchAlias';
import { resetConfig as resetSharedMatcherConfig } from '../../../apps/backend/config/catalogSharedMatcher';

const PARAMS = {
  q: 'Thee Oh Sees',
  page: 0,
  limit: 25,
  sort: 'artist' as const,
  order: 'asc' as const,
};

const baseQueryRow = {
  id: 42,
  add_date: '2024-01-15',
  album_title: 'A Weird Exits',
  artist_name: 'OHSEES',
  code_letters: 'OH',
  code_number: 1,
  code_artist_number: 7,
  format_name: 'CD',
  genre_name: 'Rock',
  label: 'Castle Face',
  label_id: null,
  rotation_bin: null,
  plays: 7,
  on_streaming: true,
  album_artist: null,
};

function aliasRow(overrides: Partial<typeof baseQueryRow> & { id: number }, variant: string) {
  return {
    ...baseQueryRow,
    ...overrides,
    alias_max_sim: 0.4,
    alias_matched_variant: variant,
    alias_matched_source: 'discogs_name_variation',
  };
}

// Full LibraryArtistViewEntry shape a mocked `runCatalogTrackSearchCascade`
// resolves — mirrors `baseViewRow` in library-search-alias.test.ts.
function cascadeRow(overrides: Record<string, unknown> & { id: number }) {
  return {
    id: 99,
    code_letters: 'CS',
    code_artist_number: 1,
    code_number: 1,
    artist_name: 'Chiastic Slide Artist',
    alphabetical_name: 'Chiastic Slide Artist',
    album_title: 'Chiastic Slide',
    format_name: 'CD',
    genre_name: 'Electronic',
    rotation_bin: null,
    add_date: new Date('2024-02-01'),
    label: 'Warp Records',
    label_id: null,
    on_streaming: true,
    album_artist: null,
    plays: 3,
    artwork_url: null,
    artist_id: 8001,
    discogs_artist_id: null,
    musicbrainz_artist_id: null,
    wikidata_qid: null,
    spotify_artist_id: null,
    apple_music_artist_id: null,
    bandcamp_id: null,
    matched_via: [{ title: 'Nuane', artist_credit: null, position: '1', confidence: 0.95, source: 'discogs_master' }],
    ...overrides,
  };
}

function enableAlias(): void {
  process.env.CATALOG_SEARCH_ALIAS_ENABLED = 'true';
  resetCatalogSearchAliasConfig();
}

describe('searchLibrary — alias-only primary no longer suppresses the cascade (BS#1885)', () => {
  const originalFlag = process.env.CATALOG_SEARCH_ALIAS_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRunCatalogTrackSearchCascade.mockReset().mockResolvedValue([]);
    delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
    resetCatalogSearchAliasConfig();
    db.execute.mockReset();
  });

  afterAll(() => {
    if (originalFlag === undefined) delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
    else process.env.CATALOG_SEARCH_ALIAS_ENABLED = originalFlag;
    resetCatalogSearchAliasConfig();
  });

  it('case 1: alias-only primary — cascade runs and its row merges with the surviving alias rows', async () => {
    enableAlias();
    db.execute
      .mockResolvedValueOnce([
        aliasRow({ id: 43, artist_name: 'Duane Allman' }, 'Duane'),
        aliasRow({ id: 44, artist_name: 'Duane Pitre' }, 'Duane'),
      ])
      .mockResolvedValueOnce([{ total: 4, total_non_alias: 0 }]);
    mockRunCatalogTrackSearchCascade.mockResolvedValue([cascadeRow({ id: 99 })]);

    const { results, total } = await searchLibrary(PARAMS);

    expect(mockRunCatalogTrackSearchCascade).toHaveBeenCalledTimes(1);
    const cascadeHit = results.find((r) => r.id === 99);
    expect(cascadeHit).toBeDefined();
    expect(cascadeHit?.matched_via).toEqual(cascadeRow({ id: 99 }).matched_via);
    const aliasHits = results.filter((r) => r.id === 43 || r.id === 44);
    expect(aliasHits).toHaveLength(2);
    aliasHits.forEach((r) => expect(r.matched_via_alias).toBeDefined());
    // total (4) + added cascade rows not already present in the alias page (1)
    expect(total).toBe(5);
  });

  it('case 2: mixed primary (a non-alias row present) — cascade never runs', async () => {
    enableAlias();
    db.execute
      .mockResolvedValueOnce([
        { ...baseQueryRow, alias_max_sim: null, alias_matched_variant: null, alias_matched_source: null },
      ])
      .mockResolvedValueOnce([{ total: 1, total_non_alias: 1 }]);

    const { results, total } = await searchLibrary(PARAMS);

    expect(mockRunCatalogTrackSearchCascade).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    expect(total).toBe(1);
  });

  it('case 3: alias-only primary + cascade finds nothing — alias rows returned unchanged', async () => {
    enableAlias();
    db.execute
      .mockResolvedValueOnce([aliasRow({ id: 43, artist_name: 'Duane Allman' }, 'Duane')])
      .mockResolvedValueOnce([{ total: 1, total_non_alias: 0 }]);
    mockRunCatalogTrackSearchCascade.mockResolvedValue([]);

    const { results, total } = await searchLibrary(PARAMS);

    expect(mockRunCatalogTrackSearchCascade).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe(43);
    expect(results[0].matched_via_alias).toBeDefined();
    expect(total).toBe(1);
  });

  it('case 4: id collision — the cascade row and an alias row share an id and merge into one', async () => {
    enableAlias();
    db.execute
      .mockResolvedValueOnce([aliasRow({ id: 42, artist_name: 'OHSEES' }, 'Thee Oh Sees')])
      .mockResolvedValueOnce([{ total: 1, total_non_alias: 0 }]);
    mockRunCatalogTrackSearchCascade.mockResolvedValue([cascadeRow({ id: 42 })]);

    const { results, total } = await searchLibrary(PARAMS);

    expect(results).toHaveLength(1);
    expect(results[0].id).toBe(42);
    expect(results[0].matched_via).toEqual(cascadeRow({ id: 42 }).matched_via);
    expect(results[0].matched_via_alias).toEqual([
      { matched_variant: 'Thee Oh Sees', source: 'discogs_name_variation' },
    ]);
    // The colliding cascade row isn't a NEW row, so total isn't inflated.
    expect(total).toBe(1);
  });

  it('case 5: flag off — gate is byte-identical to pre-fix behavior, no total_non_alias in the SQL', async () => {
    db.execute.mockResolvedValueOnce([baseQueryRow]).mockResolvedValueOnce([{ total: 1 }]);

    const { results, total } = await searchLibrary(PARAMS);

    expect(mockRunCatalogTrackSearchCascade).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    expect(total).toBe(1);
    const countCall = db.execute.mock.calls[1]?.[0];
    expect(JSON.stringify(countCall ?? '')).not.toContain('total_non_alias');
  });

  it('case 5b: flag off + zero primary rows — cascade still runs on a genuine 0-hit (pre-fix behavior)', async () => {
    db.execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ total: 0 }]);
    mockRunCatalogTrackSearchCascade.mockResolvedValue([cascadeRow({ id: 99 })]);

    const { results, total } = await searchLibrary(PARAMS);

    expect(mockRunCatalogTrackSearchCascade).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe(99);
    expect(total).toBe(1);
  });
});

/**
 * BS#2018 Fix 1, merge-path half. The SQL `ORDER BY` tier (pinned in
 * `library-search-alias.test.ts`) only orders rows the primary query returns.
 * When the cascade fires, `sortAlbumRows` re-sorts cascade rows spliced
 * together with the alias rows in memory — and that sort has to apply the
 * SAME tier, or a fuzzy alias-noise row whose artist name happens to sort
 * first lands above the cascade's real answer on page 0.
 *
 * The two sorts agree on a tier key both can compute: "alias-only", i.e.
 * `matched_via_alias` present AND `matched_via` absent. `alias_max_sim` is
 * deliberately NOT part of the ordering — it never reaches the wire shape, so
 * the in-memory sort could not reproduce it and the two halves would drift.
 */
describe('searchLibrary — alias-only rows sort after real matches in the merge (BS#2018)', () => {
  const originalFlag = process.env.CATALOG_SEARCH_ALIAS_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRunCatalogTrackSearchCascade.mockReset().mockResolvedValue([]);
    delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
    resetCatalogSearchAliasConfig();
    db.execute.mockReset();
  });

  afterAll(() => {
    if (originalFlag === undefined) delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
    else process.env.CATALOG_SEARCH_ALIAS_ENABLED = originalFlag;
    resetCatalogSearchAliasConfig();
  });

  it('demotes an alias-only row that would otherwise sort ahead of the cascade hit', async () => {
    enableAlias();
    // 'Bill Monroe' sorts before 'Chiastic Slide Artist' on artist ASC, so
    // pre-fix the noise row led the page. Two of them, to prove the tier
    // moves the whole group rather than just the first row.
    db.execute
      .mockResolvedValueOnce([
        aliasRow({ id: 43, artist_name: 'Bill Monroe', album_title: 'Bluegrass Ramble' }, 'Monore'),
        aliasRow({ id: 44, artist_name: 'Bill Monroe', album_title: "Can't You Hear Me Callin'" }, 'Monore'),
      ])
      .mockResolvedValueOnce([{ total: 2, total_non_alias: 0 }]);
    mockRunCatalogTrackSearchCascade.mockResolvedValue([cascadeRow({ id: 99 })]);

    const { results } = await searchLibrary(PARAMS);

    expect(results.map((r) => r.id)).toEqual([99, 43, 44]);
    expect(results[0].matched_via).toBeDefined();
    expect(results[0].matched_via_alias).toBeUndefined();
  });

  it('keeps the caller sort intact WITHIN the alias tier', async () => {
    enableAlias();
    db.execute
      .mockResolvedValueOnce([
        aliasRow({ id: 43, artist_name: 'Zither Ensemble' }, 'Monore'),
        aliasRow({ id: 44, artist_name: 'Bill Monroe' }, 'Monore'),
      ])
      .mockResolvedValueOnce([{ total: 2, total_non_alias: 0 }]);
    mockRunCatalogTrackSearchCascade.mockResolvedValue([cascadeRow({ id: 99 })]);

    const { results } = await searchLibrary({ ...PARAMS, sort: 'artist', order: 'asc' });

    // Cascade first (tier), then the alias rows in artist_name order.
    expect(results.map((r) => r.id)).toEqual([99, 44, 43]);
  });

  it('order=desc flips the sort inside each tier but not the tier itself', async () => {
    enableAlias();
    db.execute
      .mockResolvedValueOnce([
        aliasRow({ id: 43, artist_name: 'Zither Ensemble' }, 'Monore'),
        aliasRow({ id: 44, artist_name: 'Bill Monroe' }, 'Monore'),
      ])
      .mockResolvedValueOnce([{ total: 2, total_non_alias: 0 }]);
    mockRunCatalogTrackSearchCascade.mockResolvedValue([cascadeRow({ id: 99 })]);

    const { results } = await searchLibrary({ ...PARAMS, sort: 'artist', order: 'desc' });

    // 'Chiastic Slide Artist' sorts below both alias artists on desc, so this
    // case only passes if the tier — not the name — decides the leader.
    expect(results.map((r) => r.id)).toEqual([99, 43, 44]);
  });

  it('a cascade row carrying an alias hint is NOT demoted (it matched for real)', async () => {
    enableAlias();
    // Id collision: the cascade resolved id 42 for real, and the alias branch
    // also hit it. `matched_via_alias` gets carried onto the cascade row for
    // the UI — that must not read as "alias-only" to the sort.
    db.execute
      .mockResolvedValueOnce([aliasRow({ id: 42, artist_name: 'Zither Ensemble' }, 'Monore')])
      .mockResolvedValueOnce([{ total: 2, total_non_alias: 0 }]);
    mockRunCatalogTrackSearchCascade.mockResolvedValue([
      cascadeRow({ id: 42, artist_name: 'Zither Ensemble' }),
      cascadeRow({ id: 99 }),
    ]);

    const { results } = await searchLibrary(PARAMS);

    const merged = results.find((r) => r.id === 42);
    expect(merged?.matched_via).toBeDefined();
    expect(merged?.matched_via_alias).toBeDefined();
    // Both rows matched for real, so ordinary artist_name ASC applies:
    // 'Chiastic Slide Artist' (99) before 'Zither Ensemble' (42).
    expect(results.map((r) => r.id)).toEqual([99, 42]);
  });

  it('a colliding cascade row with NO matched_via is still not demoted', async () => {
    enableAlias();
    // `searchLibraryByTrackUncachedOrThrow` only sets `matched_via` when LML
    // returned a non-empty hint list (library.service.ts), so a genuine
    // Track-2 row can arrive bare. Inferring "alias-only" from the absence of
    // `matched_via` therefore misreads a real cascade answer as noise — the
    // tier has to be told which rows came from the cascade, not guess.
    db.execute
      .mockResolvedValueOnce([
        aliasRow({ id: 42, artist_name: 'Zither Ensemble' }, 'Monore'),
        aliasRow({ id: 43, artist_name: 'Bill Monroe' }, 'Monore'),
      ])
      .mockResolvedValueOnce([{ total: 2, total_non_alias: 0 }]);
    mockRunCatalogTrackSearchCascade.mockResolvedValue([
      cascadeRow({ id: 42, artist_name: 'Zither Ensemble', matched_via: undefined }),
    ]);

    const { results } = await searchLibrary(PARAMS);

    // Row 42 is the cascade's real answer (it just carries no hint list) and
    // must lead, even though 'Bill Monroe' sorts first by name. Demoting it
    // would put the alias noise above the answer the cascade exists to find.
    expect(results.map((r) => r.id)).toEqual([42, 43]);
    expect(results[0].matched_via).toBeUndefined();
    expect(results[0].matched_via_alias).toBeDefined();
  });

  it('pure-cascade page (no alias rows at all) is unaffected by the tier', async () => {
    enableAlias();
    db.execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ total: 0, total_non_alias: 0 }]);
    mockRunCatalogTrackSearchCascade.mockResolvedValue([
      cascadeRow({ id: 99, artist_name: 'Zither Ensemble' }),
      cascadeRow({ id: 98, artist_name: 'Bill Monroe' }),
    ]);

    const { results } = await searchLibrary(PARAMS);

    expect(results.map((r) => r.id)).toEqual([98, 99]);
  });
});

describe('searchLibrary — play counts on fallback rows', () => {
  const originalMatcher = process.env.CATALOG_SHARED_MATCHER_ENABLED;
  const originalAlias = process.env.CATALOG_SEARCH_ALIAS_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
    delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
    resetSharedMatcherConfig();
    resetCatalogSearchAliasConfig();
    db.execute.mockReset();
    (db.execute as unknown as jest.Mock<() => Promise<unknown[]>>).mockResolvedValue([]);
    db.select.mockReset();
  });

  afterAll(() => {
    if (originalMatcher === undefined) {
      delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
    } else {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = originalMatcher;
    }
    if (originalAlias === undefined) {
      delete process.env.CATALOG_SEARCH_ALIAS_ENABLED;
    } else {
      process.env.CATALOG_SEARCH_ALIAS_ENABLED = originalAlias;
    }
    resetSharedMatcherConfig();
    resetCatalogSearchAliasConfig();
  });

  // The cascade's rows carry `library.plays`, which is always 0: the counts come from `album_plays`.
  const cascadeFinds = (...ids: number[]) =>
    mockRunCatalogTrackSearchCascade.mockResolvedValue(ids.map((id) => cascadeRow({ id, plays: 0 })));
  const albumPlays = (counts: { album_id: number; plays: number }[]) =>
    db.select.mockReturnValue({
      from: jest.fn(() => ({ where: jest.fn<() => Promise<unknown[]>>().mockResolvedValue(counts) })),
    });

  it.each(['asc', 'desc'] as const)('sorts by album_plays, highest first, then id, with order=%s', async (order) => {
    cascadeFinds(5, 4, 3, 2, 1);
    albumPlays([
      { album_id: 1, plays: 2 },
      { album_id: 2, plays: 9 },
      { album_id: 3, plays: 2 },
    ]);

    const { results } = await searchLibrary({ ...PARAMS, sort: 'relevance', order });

    expect(results.map((r) => [r.id, r.plays])).toEqual([
      [2, 9],
      [1, 2],
      [3, 2],
      [4, 0],
      [5, 0],
    ]);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  // `library.plays` as the cascade's rows carry it, set to disagree with `album_plays` below.
  const cascadeFindsStale = () =>
    mockRunCatalogTrackSearchCascade.mockResolvedValue([
      cascadeRow({ id: 2, plays: 0 }),
      cascadeRow({ id: 1, plays: 5 }),
    ]);

  it.each([
    ['desc', [2, 1], [9, 0]],
    ['asc', [1, 2], [0, 9]],
  ] as const)('sorts fallback rows by album_plays under sort=plays, order=%s', async (order, ids, plays) => {
    cascadeFindsStale();
    albumPlays([{ album_id: 2, plays: 9 }]);

    const { results } = await searchLibrary({ ...PARAMS, sort: 'plays', order });

    expect(results.map((r) => r.id)).toEqual(ids);
    expect(results.map((r) => r.plays)).toEqual(plays);
  });

  it.each(['artist', 'album', 'date'] as const)('sends the album_plays count under sort=%s', async (sort) => {
    cascadeFindsStale();
    albumPlays([{ album_id: 2, plays: 9 }]);

    const { results } = await searchLibrary({ ...PARAMS, sort });

    expect(Object.fromEntries(results.map((r) => [r.id, r.plays]))).toEqual({ 1: 0, 2: 9 });
  });

  it.each(['relevance', 'artist', 'plays'] as const)(
    'reads no play counts for fallback rows with the flag off and sort=%s',
    async (sort) => {
      process.env.CATALOG_SHARED_MATCHER_ENABLED = 'false';
      resetSharedMatcherConfig();
      cascadeFindsStale();
      albumPlays([{ album_id: 2, plays: 9 }]);

      const { results } = await searchLibrary({ ...PARAMS, sort });

      expect(Object.fromEntries(results.map((r) => [r.id, r.plays]))).toEqual({ 1: 5, 2: 0 });
      expect(db.select).not.toHaveBeenCalled();
    }
  );
});
