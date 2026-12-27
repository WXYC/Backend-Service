/**
 * The shared catalog matcher's second pass for a mixed quoted query, against Postgres: names filed with quote marks
 * inside them are found, and a quoted query that matches something, or is entirely quoted, keeps its first answer. A single quoted term is
 * also matched with its marks, which finds names filed wholly in them.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const CD = 1;

// [key, artist, album]
const PROBES = [
  ['quartet', 'Eddie Lockjaw Davis Quartet', 'Hearin Lockjaw'],
  ['filed', 'Eddie "Lockjaw" Davis', 'Cookbook'],
  ['moon', 'Cat Power', 'Moon Pix'],
  ['first', 'Stereolab Zzqt', 'Aluminum Tunes'],
  ['second', 'Stereolab Zzqt', 'Dots and Loops'],
  ['wrapped', 'Probe Mando Zzqt', '"The Zzqt Mando Boys"'],
  ['opened', 'Probe Agadez Zzqt', '"Guitars from Zzqt Agadez Vol. 7'],
  ['nickTitle', 'Zora Vale Zzqt Trio', 'Zzqnick'],
  ['nickApart', 'Zora Zzqnick Vale', 'Sessions'],
  ['nick', 'Zora "Zzqnick" Vale', 'Cookbook'],
];

// [probe whose artist holds it, variant]
const VARIANT = ['first', 'Zorbo "Quux" Blatt'];

// [rule, flag, query, expected probes in result order]
const CASES = [
  ['finds a name filed with quote marks, exact name first', 'true', 'Eddie "Lockjaw" Davis', ['filed', 'quartet']],
  [
    'a name equal to all that is typed leads one equal to the quoted part',
    'true',
    'Zora "Zzqnick" Vale',
    ['nick', 'nickApart', 'nickTitle'],
  ],
  ['an entirely quoted query is one phrase', 'true', '"Lockjaw Davis"', ['quartet', 'filed']],
  ['a quoted word is found wherever it is filed', 'true', '"Lockjaw"', ['quartet', 'filed']],
  ['finds a title filed wholly in quote marks', 'true', '"The Zzqt Mando Boys"', ['wrapped']],
  ['finds a title filed with only an opening mark', 'true', '"Guitars from Zzqt Agadez Vol. 7', ['opened']],
  ['a mixed query that matches keeps its quoted term', 'true', 'cat "Moon Pix"', ['moon']],
  ['flag off is unchanged', 'false', 'Eddie "Lockjaw" Davis', []],
  ['finds a variant filed with quote marks', 'true', VARIANT[1], ['first', 'second']],
  ['finds the later pages of such a variant', 'true', VARIANT[1], ['second'], { page: 1, limit: 1 }],
  ['answers quoted blanks around a tab with nothing', 'true', '" " \t " "', []],
];

describe('shared catalog matcher, quote marks inside names', () => {
  const sql = getTestDb();
  const artistIds = [];
  const ids = {};
  const answers = {};

  beforeAll(async () => {
    const byArtist = new Map();
    for (const [key, artist, album] of PROBES) {
      if (!byArtist.has(artist)) byArtist.set(artist, []);
      byArtist.get(artist).push([key, album]);
    }
    for (const [index, [artist, records]] of [...byArtist].entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
         VALUES ($1, $1, 'ZP') RETURNING id`,
        [artist]
      );
      artistIds.push(row.id);
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES ($1, $2, $3)`,
        [row.id, ROCK, 1900 + index]
      );
      for (const [position, [key, album]] of records.entries()) {
        const [record] = await sql.unsafe(
          `INSERT INTO "${SCHEMA}".library (artist_id, genre_id, format_id, album_title, code_number, artist_name)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [row.id, ROCK, CD, album, position + 1, artist]
        );
        ids[key] = record.id;
        if (key === VARIANT[0]) {
          await sql.unsafe(
            `INSERT INTO "${SCHEMA}".artist_search_alias (artist_id, variant, source, method, confidence, last_verified_at)
             VALUES ($1, $2, 'discogs_name_variation', 'name_variation', 0.9, now())`,
            [row.id, VARIANT[1]]
          );
        }
      }
    }
    for (const flag of ['true', 'false']) {
      const cases = CASES.filter(([, caseFlag]) => caseFlag === flag);
      const results = runTsxDriver(
        'tests/utils/run-shared-matcher-search.ts',
        [JSON.stringify(cases.map(([, , q, , params]) => ({ q, sort: 'relevance', ...params })))],
        {
          marker: 'SEARCH_RESULT',
          timeoutMs: 120000,
          env: { CATALOG_SHARED_MATCHER_ENABLED: flag, CATALOG_SEARCH_ALIAS_ENABLED: flag },
        }
      );
      cases.forEach(([rule], index) => (answers[rule] = results[index]));
    }
  }, 300000);

  afterAll(async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.artist_search_alias WHERE artist_id IN ${sql(artistIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(Object.values(ids))}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artistIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artistIds)}`;
  });

  test.each(CASES)('%s (flag %s): %j', (rule, _flag, _q, expected) => {
    const byId = new Map(Object.entries(ids).map(([key, id]) => [id, key]));

    expect(answers[rule].rows.map((row) => byId.get(row.id)).filter(Boolean)).toEqual(expected);
  });
});
