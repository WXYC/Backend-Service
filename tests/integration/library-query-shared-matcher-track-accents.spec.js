/**
 * Accents in the shared catalog matcher's track levels, against Postgres: song titles and credits match whichever
 * spelling is typed and whichever is stored, on both searches. `search_doc` is written by the statements of
 * `jobs/library-track-index`, so rebuild it after editing that job.
 *
 * The query words are made up, so that no other spec's records answer them.
 */

// The repo-wide `drizzle-orm` manual mock is auto-applied; the compiled bundle needs the real one.
jest.unmock('drizzle-orm');

const path = require('path');
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const { writeTrackRows } = require(path.join(__dirname, '../../jobs/library-track-index/dist/query.cjs'));

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const CD = 1;
const ARTIST = 'Stereolab Accent Probe';

const t = (title, ...artist_credits) => ({ title, position: '1', artist_credits });
const decomposed = (text) => text.normalize('NFD');

// [key, album, track]
const RECORDS = [
  ['accentedTitle', 'Zq One', t('Zhcorazón')],
  ['plainTitle', 'Zq Two', t('Zhcancion')],
  ['accentedCredit', 'Zq Three', t('Untitled', 'Zhrubén Probe')],
  ['plainCredit', 'Zq Four', t('Untitled', 'Zhjoao Probe')],
  ['decomposedTitle', 'Zq Five', t(decomposed('Zhniño'))],
  ['decomposedCredit', 'Zq Six', t('Untitled', decomposed('Zhtormé'))],
  ['strokes', 'Zq Seven', t('Zhsøren Zhłodz Zhđak Zhstraße Zhænima Zhœuvre')],
  ['unstroked', 'Zq Eight', t('Zhmorke Zhlukasz Zhdorde Zhweiss Zhaether Zhoeil')],
  ['kana', 'Zq Nine', t('Zhがぎぐ')],
  ['excludedAccented', 'Zhgronk One', t('Zhmañana')],
  ['excludedPlain', 'Zhgronk Two', t('Zhmanana')],
  ['kept', 'Zhgronk Three', t('Zhtarde')],
  ['path', 'Zq Ten', t('Zhpath tó')],
];

// [rule, q, record, the matched title or credit as stored]
const CASES = [
  ['a plain word, an accented title', 'zhcorazon', 'accentedTitle'],
  ['an accented word, a plain title', 'Zhcanción', 'plainTitle'],
  ['a plain word, an accented credit', 'zhruben', 'accentedCredit'],
  ['an accented word, a plain credit', 'Zhjoão', 'plainCredit'],
  ['a capital accented word', 'ZHCORAZÓN', 'accentedTitle'],
  ['a decomposed word, a plain title', decomposed('zhcanción'), 'plainTitle'],
  ['a decomposed word, a composed title', decomposed('zhcorazón'), 'accentedTitle'],
  ['a composed word, a decomposed title', 'zhniño', 'decomposedTitle'],
  ['a plain word, a decomposed title', 'zhnino', 'decomposedTitle'],
  ['a plain word, a decomposed credit', 'zhtorme', 'decomposedCredit'],
  ['the start of a word', 'zhcoraz', 'accentedTitle'],
  ...['zhsoren', 'zhlodz', 'zhdak', 'zhstrasse', 'zhaenima', 'zhoeuvre'].map((word) => [
    'a plain spelling of a letter with no decomposition',
    word,
    'strokes',
  ]),
  ...['zhmørke', 'zhłukasz', 'zhđorde', 'zhweiß', 'zhæther', 'zhœil'].map((word) => [
    'a letter with no decomposition, a plain title',
    word,
    'unstroked',
  ]),
  ['a script whose marks are not accents', 'zhがぎ', 'kana'],
  ['a two-letter word still names whole words', 'zhpath to', 'path'],
];

describe('shared catalog matcher track accents', () => {
  const sql = getTestDb();
  const ids = {};
  let artistId;
  let answers;
  let views;
  let excluded;

  const run = (queries) =>
    runTsxDriver('tests/utils/run-shared-matcher-alias-search.ts', [JSON.stringify({ queries })], {
      marker: 'SEARCH_RESULT',
      timeoutMs: 240000,
      env: { CATALOG_SHARED_MATCHER_ENABLED: 'true', CATALOG_TRACK_INDEX_MATCH_ENABLED: 'true' },
    }).answers;

  const found = (answer) => Object.keys(ids).filter((key) => answer.rows.some((row) => row.id === ids[key]));
  const shown = (answer, key) => {
    const hints = answer.rows.find((row) => row.id === ids[key])?.hints;
    return hints?.map(({ title, artist_credit }) => [title, artist_credit]) ?? null;
  };
  const stored = (key) => {
    const [, , { title, artist_credits }] = RECORDS.find(([record]) => record === key);
    return [[title, artist_credits.join(', ') || null]];
  };

  beforeAll(async () => {
    const [artist] = await sql.unsafe(
      `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
       VALUES ($1, $1, 'QK') RETURNING id`,
      [ARTIST]
    );
    artistId = artist.id;
    await sql.unsafe(
      `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
       VALUES ($1, $2, 2300)`,
      [artistId, ROCK]
    );
    for (const [index, [key, album]] of RECORDS.entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".library (artist_id, genre_id, format_id, album_title, code_number, artist_name)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [artistId, ROCK, CD, album, 800 + index, ARTIST]
      );
      ids[key] = row.id;
    }
    await writeTrackRows(
      RECORDS.map(([key, , track]) => ({
        library_id: ids[key],
        source: 'compilation',
        source_batch: null,
        discogs_release_id: null,
        tracks: [track],
        fingerprint: 'probe',
      })),
      []
    );

    const queries = CASES.map(([, q]) => ({ q }));
    const all = run([
      ...queries,
      ...queries.map((query) => ({ ...query, view: true })),
      { q: 'zhgronk NOT zhmanana' },
      { q: 'zhgronk NOT zhmañana' },
    ]);
    answers = all.slice(0, CASES.length);
    views = all.slice(CASES.length, CASES.length * 2);
    excluded = all.slice(CASES.length * 2);
  }, 600000);

  afterAll(async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(Object.values(ids))}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id = ${artistId}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id = ${artistId}`;
  });

  const rows = CASES.map((testCase, index) => [...testCase, index]);

  test.each(rows)('%s: %j finds %s and shows the stored spelling', (_rule, _q, key, index) => {
    expect(found(answers[index])).toContain(key);
    expect(shown(answers[index], key)).toEqual(stored(key));
  });

  test.each(rows)('%s, on GET /library/: %j finds %s', (_rule, _q, key, index) => {
    expect(found(views[index])).toContain(key);
    expect(shown(views[index], key)).toEqual(stored(key));
  });

  test.each([
    ['plain', 0],
    ['accented', 1],
  ])('a %s NOT word excludes both spellings', (_spelling, index) => {
    expect(found(excluded[index])).toEqual(['kept']);
  });
});
