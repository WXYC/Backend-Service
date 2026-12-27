/**
 * `GET /library/`'s entry to the shared catalog matcher: the `library_artist_view` row it builds, the columns it adds
 * to the query, and the answers it gives where `GET /library/query` would browse. What the matcher returns is pinned
 * against Postgres in tests/integration/library-shared-matcher-parity.spec.js.
 */
import { jest } from '@jest/globals';
import { db } from '../../mocks/database.mock';
import { renderSql } from '../../utils/render-sql';

jest.mock('../../../apps/backend/services/library.service', () => ({
  searchLibraryByTrigramBoth: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
  runCatalogTrackSearchCascade: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
}));
// No record is accented: the read is a statement of its own, which would shift every statement counted here.
jest.mock('../../../apps/backend/services/library-accented-records.service', () => ({
  readAccentedRecords: () => Promise.resolve(() => undefined),
}));
jest.mock('../../../apps/backend/services/library-artist-name-assertion.service', () => ({
  checkLibraryArtistNameHealth: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

import { searchLibrary, searchLibraryViewRows } from '../../../apps/backend/services/library-search.service';
import { runCatalogTrackSearchCascade } from '../../../apps/backend/services/library.service';
import { resetConfig as resetSharedMatcherConfig } from '../../../apps/backend/config/catalogSharedMatcher';

const execute = db.execute as unknown as jest.Mock<(query: unknown) => Promise<unknown[]>>;
const cascade = runCatalogTrackSearchCascade as unknown as jest.Mock<() => Promise<unknown[]>>;

/** The columns `GET /library/query` does not carry. */
const VIEW_ONLY = [
  'alphabetical_name',
  'legacy_release_id',
  'discogs_artist_id',
  'musicbrainz_artist_id',
  'wikidata_qid',
  'spotify_artist_id',
  'apple_music_artist_id',
  'bandcamp_id',
];

/** A matcher row as the flat path selects it, with its paging columns: none of the view-only columns. */
const RAW = {
  id: 7,
  add_date: '2020-01-01 00:00:00+00',
  album_title: 'DOGA',
  artist_name: null,
  artist_id: 3,
  code_letters: 'MO',
  code_number: 1,
  code_artist_number: 2,
  code_comp_letter: null,
  code_volume_letters: null,
  format_name: 'cd',
  genre_name: 'Rock',
  genre_id: 11,
  label: null,
  label_id: null,
  rotation_bin: null,
  card_id: null,
  card_bin: null,
  card_number: null,
  card_name: null,
  urls: ['https://example.org/doga'],
  plays: 4,
  on_streaming: null,
  album_artist: null,
  artwork_url: null,
  discogs_unavailable: false,
  discogs_unavailable_note: null,
  last_discogs_recheck_at: null,
  page_id: 7,
  page_level: 1,
  page_exact: 0.1,
  page_album: 0.1,
  page_plays: 4,
  // Every page row carries the counts.
  page_total: 1,
  page_found: 1,
};

const { urls: _urls, page_id, page_level, page_exact, page_album, page_plays, ...rest } = RAW;
const { page_total, page_found, ...named } = rest;
/** What the read for the page's view-only columns answers. */
const VIEW_ONLY_ROW = {
  id: 7,
  alphabetical_name: 'Molina, Juana',
  legacy_release_id: 41,
  discogs_artist_id: 5,
  musicbrainz_artist_id: 'mbid',
  wikidata_qid: 'Q1',
  spotify_artist_id: 'spotify',
  apple_music_artist_id: 'apple',
  bandcamp_id: 'bandcamp',
};

/** `GET /library/`'s own queries hand the serializer a `Date`, which it writes in ISO form. */
const VIEW_ROW = { ...named, ...VIEW_ONLY_ROW, add_date: new Date(RAW.add_date) };

/** Answers each data statement with `rows` and each count with their number. */
/** Only the read of the view-only columns selects this and not the match's columns. */
const VIEW_ONLY_READ = 'AS "bandcamp_id"';
const answerWith = (rows: object[]) =>
  execute.mockImplementation((query) => {
    const statement = renderSql(query);
    if (statement.includes('AS total')) return Promise.resolve([{ total: rows.length }]);
    return Promise.resolve(statement.includes(VIEW_ONLY_READ) ? [VIEW_ONLY_ROW] : rows);
  });
const statements = () => execute.mock.calls.map((call) => renderSql(call[0]).replace(/\s+/g, ' '));

describe('searchLibraryViewRows', () => {
  const originalFlag = process.env.CATALOG_SHARED_MATCHER_ENABLED;

  beforeEach(() => {
    process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
    resetSharedMatcherConfig();
    execute.mockReset();
    cascade.mockReset();
    cascade.mockResolvedValue([]);
    answerWith([RAW]);
  });

  afterAll(() => {
    if (originalFlag === undefined) delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
    else process.env.CATALOG_SHARED_MATCHER_ENABLED = originalFlag;
    resetSharedMatcherConfig();
  });

  it('returns view rows: every field by name, NULLs kept, no urls and no paging column', async () => {
    expect(await searchLibraryViewRows('doga')).toStrictEqual([VIEW_ROW]);
  });

  it('reads the recheck time as a Date too', async () => {
    answerWith([{ ...RAW, last_discogs_recheck_at: '2021-02-03 04:05:06+00' }]);

    expect((await searchLibraryViewRows('doga'))[0].last_discogs_recheck_at).toEqual(new Date('2021-02-03T04:05:06Z'));
  });

  it('carries the alias hint as matched_via_alias', async () => {
    answerWith([{ ...RAW, alias_max_sim: 1, alias_matched_variant: 'JM', alias_matched_source: 'manual' }]);

    expect(await searchLibraryViewRows('jm')).toStrictEqual([
      { ...VIEW_ROW, matched_via_alias: [{ matched_variant: 'JM', source: 'manual' }] },
    ]);
  });

  it.each([
    [undefined, 'LIMIT 5 OFFSET 0'],
    [50, 'LIMIT 50 OFFSET 0'],
  ])('asks for the first page of n=%j, ranked by relevance', async (n, page) => {
    await searchLibraryViewRows('doga', n);

    expect(statements()[0]).toContain(page);
    expect(statements()[0]).toContain('page_name_group ASC, page_level ASC');
  });

  it('passes on_streaming to the match', async () => {
    await searchLibraryViewRows('doga', 5, false);

    expect(statements()[0]).toContain('library.on_streaming = false');
  });

  it('matches with the statements GET /library/query runs, then reads the view-only columns for the page', async () => {
    await searchLibraryViewRows('doga');
    const view = statements();
    execute.mockClear();
    const { results } = await searchLibrary({ q: 'doga', page: 0, limit: 5, sort: 'relevance', order: 'asc' });
    const modern = statements();

    expect(view.slice(0, modern.length)).toEqual(modern);
    expect(view).toHaveLength(modern.length + 1);
    for (const column of VIEW_ONLY) {
      expect(view[modern.length]).toContain(`AS "${column}"`);
      expect(results[0]).not.toHaveProperty(column);
    }
    expect(view[modern.length]).toContain('IN (7)');
  });

  it('sends a view-only column as null when the record is gone by the time it is read', async () => {
    execute.mockImplementation((query) => {
      const statement = renderSql(query);
      if (statement.includes('AS total')) return Promise.resolve([{ total: 1 }]);
      return Promise.resolve(statement.includes(VIEW_ONLY_READ) ? [] : [RAW]);
    });

    const [row] = await searchLibraryViewRows('doga');

    expect(VIEW_ONLY.map((column) => row[column as keyof typeof row])).toEqual(VIEW_ONLY.map(() => null));
  });

  it("keeps a fallback row's shape, with its album_plays count", async () => {
    answerWith([]);
    db.select.mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([{ album_id: VIEW_ROW.id, plays: 9 }]),
      }),
    });
    // A fallback row is selected whole, so a NULL in it is a value, not a column left out.
    const matched_via = [{ source: 'cta', track_title: 'la paradoja' }];
    const fallback = { ...VIEW_ROW, legacy_release_id: null, plays: 0, matched_via };
    cascade.mockResolvedValue([{ ...fallback }]);

    expect(await searchLibraryViewRows('paradoja')).toStrictEqual([{ ...fallback, plays: 9 }]);
  });

  it('reads the view-only columns of a matcher row the fallback also found', async () => {
    execute.mockImplementation((query) => {
      const statement = renderSql(query);
      // An exact variant's record: in the first family, and not a name match.
      const variant = { ...RAW, page_family: 0, page_found: 0 };
      return Promise.resolve(statement.includes(VIEW_ONLY_READ) ? [VIEW_ONLY_ROW] : [variant]);
    });
    db.select.mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
      }),
    });
    const matched_via = [{ source: 'cta', track_title: 'la paradoja' }];
    cascade.mockResolvedValue([{ ...VIEW_ROW, matched_via }]);

    expect(await searchLibraryViewRows('paradoja')).toStrictEqual([{ ...VIEW_ROW, matched_via }]);
  });

  it.each(['NOT &', '""', 'AND', 'NOT'])('answers %j, which leaves no term, with nothing and no query', async (q) => {
    expect(await searchLibraryViewRows(q)).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('matches punctuation as substrings rather than browsing', async () => {
    await searchLibraryViewRows('&');

    expect(statements()[0]).toContain('library.artist_name ILIKE %&%');
  });

  it('refuses over 16 terms with NOT, and cuts 17 bare words', async () => {
    const words = Array.from({ length: 17 }, (_, i) => `word${i + 1}`).join(' ');

    await expect(searchLibraryViewRows(`${words} NOT cat`)).rejects.toMatchObject({ statusCode: 400 });
    await expect(searchLibraryViewRows(words)).resolves.toHaveLength(1);
  });
});
