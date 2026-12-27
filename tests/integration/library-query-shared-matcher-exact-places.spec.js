/**
 * The shared catalog matcher's first page under `relevance`: records named exactly as the query take their places
 * before any are reserved for alias and track matches, and every record stays on exactly one page.
 *
 * Every query word here is made up, so that no other spec's records or variants answer these queries.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const CD = 1;

// Each group of records answers one word, held exactly by `exact` of them.
const GROUPS = [
  { word: 'klemvo', exact: 0 },
  { word: 'drubix', exact: 3 },
  { word: 'fozzin', exact: 41 },
  { word: 'quergh', exact: 45 },
  { word: 'vlimsa', exact: 50 },
  { word: 'hoprak', exact: 60 },
];
// The other records of each group: names that only start with the word, then alias and track matches.
const PARTIAL = 50;
const ALIAS = 8;
const TRACK = 8;

const SIZES = [50, 5];

// The alias and track flags: which other families a query has.
const MIXES = {
  both: { aliases: true, tracks: true },
  aliases: { aliases: true, tracks: false },
  tracks: { aliases: false, tracks: true },
  neither: { aliases: false, tracks: false },
};

// The first page's [names, aliases, tracks] on a page of 50, by mix, for each number of exact names. On a page of 5
// no place is reserved, so the names take all of it.
const ON_FIFTY = {
  0: { both: [40, 5, 5], aliases: [45, 5, 0], tracks: [45, 0, 5], neither: [50, 0, 0] },
  3: { both: [40, 5, 5], aliases: [45, 5, 0], tracks: [45, 0, 5], neither: [50, 0, 0] },
  41: { both: [41, 5, 4], aliases: [45, 5, 0], tracks: [45, 0, 5], neither: [50, 0, 0] },
  45: { both: [45, 3, 2], aliases: [45, 5, 0], tracks: [45, 0, 5], neither: [50, 0, 0] },
  50: { both: [50, 0, 0], aliases: [50, 0, 0], tracks: [50, 0, 0], neither: [50, 0, 0] },
  60: { both: [50, 0, 0], aliases: [50, 0, 0], tracks: [50, 0, 0], neither: [50, 0, 0] },
};

const CASES = GROUPS.flatMap(({ word, exact }) =>
  Object.keys(MIXES).flatMap((mix) => SIZES.map((size) => [exact, mix, size, word]))
);

const sizeOf = (exact, mix) => exact + PARTIAL + (MIXES[mix].aliases ? ALIAS : 0) + (MIXES[mix].tracks ? TRACK : 0);

describe('shared catalog matcher exact names on the first page', () => {
  const sql = getTestDb();
  const artistIds = [];
  const albumIds = [];
  // The family of each record inserted, by id.
  const families = new Map();
  // Each case's pages, in order.
  const walks = new Map();

  const insertArtist = async (name) => {
    const [row] = await sql.unsafe(
      `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
       VALUES ($1, $1, 'ZQ') RETURNING id`,
      [name]
    );
    artistIds.push(row.id);
    await sql.unsafe(
      `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
       VALUES ($1, $2, $3)`,
      [row.id, ROCK, 2100 + artistIds.length]
    );
    return { id: row.id, name };
  };

  const insertRecords = async (family, artist, titles) => {
    const rows = await sql.unsafe(
      `INSERT INTO "${SCHEMA}".library (artist_id, genre_id, format_id, album_title, code_number, artist_name)
       SELECT $1, $2, $3, title, 600 + position, $4 FROM unnest($5::text[]) WITH ORDINALITY AS t(title, position)
       RETURNING id`,
      [artist.id, ROCK, CD, artist.name, titles]
    );
    for (const { id } of rows) {
      albumIds.push(id);
      families.set(id, family);
    }
    return rows.map((row) => row.id);
  };

  const titles = (count, title) => Array.from({ length: count }, (_, i) => title(i));

  beforeAll(async () => {
    const names = await insertArtist('Juana Molina Places Probe');
    const tracks = await insertArtist('Jessica Pratt Places Probe');
    for (const { word, exact } of GROUPS) {
      const alias = await insertArtist(`Cat Power Places Probe ${exact}`);
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artist_search_alias
           (artist_id, source, variant, method, confidence, last_verified_at)
         VALUES ($1, 'discogs_name_variation', $2, 'probe', 1, now())`,
        [alias.id, `${word}s`]
      );
      // Every third exact title equals the word only once punctuation is ignored.
      if (exact > 0) {
        await insertRecords(
          'exact',
          names,
          titles(exact, (i) => (i % 3 === 2 ? `${word}!` : word))
        );
      }
      await insertRecords(
        'partial',
        names,
        titles(PARTIAL, (i) => `${word} Nights ${i}`)
      );
      await insertRecords(
        'alias',
        alias,
        titles(ALIAS, (i) => `Moon ${i}`)
      );
      const tracked = await insertRecords(
        'track',
        tracks,
        titles(TRACK, (i) => `Signs ${i}`)
      );
      for (const id of tracked) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".library_track_index (library_id, search_doc)
           VALUES ($1, to_tsvector('simple', $2))`,
          [id, word]
        );
      }
    }

    for (const [mix, flags] of Object.entries(MIXES)) {
      const cases = CASES.filter(([, of]) => of === mix);
      const queries = cases.flatMap(([exact, , size, word]) =>
        Array.from({ length: Math.ceil(sizeOf(exact, mix) / size) }, (_, page) => ({ q: word, limit: size, page }))
      );
      const { answers } = runTsxDriver(
        'tests/utils/run-shared-matcher-alias-search.ts',
        [JSON.stringify({ queries })],
        {
          marker: 'SEARCH_RESULT',
          timeoutMs: 240000,
          env: {
            CATALOG_SHARED_MATCHER_ENABLED: 'true',
            CATALOG_SEARCH_ALIAS_ENABLED: String(flags.aliases),
            CATALOG_TRACK_INDEX_MATCH_ENABLED: String(flags.tracks),
            CATALOG_TRACK_SEARCH_CTA_ENABLED: 'true',
            CATALOG_TRACK_SEARCH_DISCOGS_ENABLED: 'false',
          },
        }
      );
      let next = 0;
      for (const [exact, , size] of cases) {
        const count = Math.ceil(sizeOf(exact, mix) / size);
        walks.set(`${exact} ${mix} ${size}`, answers.slice(next, next + count));
        next += count;
      }
    }
  }, 900000);

  afterAll(async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artist_search_alias WHERE artist_id IN ${sql(artistIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artistIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artistIds)}`;
  });

  test.each(CASES)('%i exact names, %s, page of %i: the first page', (exact, mix, size) => {
    const [first] = walks.get(`${exact} ${mix} ${size}`);
    const held = first.rows.map((row) => families.get(row.id));
    const count = (...of) => held.filter((family) => of.includes(family)).length;

    expect(count('exact')).toBe(Math.min(exact, size));
    expect([count('exact', 'partial'), count('alias'), count('track')]).toEqual(
      size === 5 ? [5, 0, 0] : ON_FIFTY[exact][mix]
    );
  });

  test.each(CASES)('%i exact names, %s, page of %i: every record once', (exact, mix, size) => {
    const pages = walks.get(`${exact} ${mix} ${size}`);
    const ids = pages.flatMap((page) => page.rows.map((row) => row.id));
    const total = sizeOf(exact, mix);

    expect(ids).toHaveLength(total);
    expect(new Set(ids).size).toBe(total);
    expect(pages.map((page) => page.total)).toEqual(pages.map(() => total));
  });
});
