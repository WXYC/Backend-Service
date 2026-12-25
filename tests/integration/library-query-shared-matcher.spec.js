/**
 * WXYC/Backend-Service#3741: what the shared catalog matcher's flat-first path returns, against Postgres — level
 * order, the weakest word, the short-word rule, the rotation collapse, and a total that agrees with the pages. The
 * SQL it emits is pinned in tests/unit/services/library-shared-matcher.test.ts.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const UNFILED_GENRE = 6; // no probe artist holds a membership here
const CD = 1;

// [key, artist, album, label, alternate artist name]
const PROBES = [
  ['doga', 'Juana Molina', 'DOGA', 'Sonamos', null],
  ['son', 'Juana Molina', 'Son', 'Domino', null],
  ['love', 'Jessica Pratt', 'On Your Own Love Again', 'Drag City', null],
  ['back', 'Jessica Pratt', 'Back Baby', 'Stereo Recordings', 'Jessica Pratt & Tim Presley'],
  ['dots', 'Stereolab', 'Dots and Loops', 'Duophonic', null],
  ['transient', 'Stereolab', 'Transient Random-Noise Bursts', 'Elektra', null],
  ['total', 'Stereo Total', 'Musique Automatique', 'Bobsled', null],
  ['eureka', "Jim O'Rourke", 'Eureka', 'Drag City', null],
];

// [rule, query, expected `level:probe` in result order]
const CASES = [
  ['levels beat album order', 'stereo', ['1:total', '2:dots', '2:transient', '3:back']],
  ['whole word', 'juana', ['1:doga', '1:son']],
  ['start of word', 'molin', ['2:doga', '2:son']],
  ['inside a word', 'olina', ['3:doga', '3:son']],
  ['a label word is a substring match', 'sonamo', ['3:doga']],
  ['alternate artist name, whole word', 'presley', ['1:back']],
  ['alternate artist name, inside a word', 'resle', ['3:back']],
  ['weakest word decides the level', 'juana son', ['1:son', '3:doga']],
  ['every word must match, across fields', 'stereolab loops', ['1:dots']],
  ['a two-letter word matches a whole word only, never inside one or in a label', 'on', ['1:love']],
  ['a two-letter word matches a word start', 'pr', ['2:back', '2:love']],
  ['albums order records within a level', 'drag city', ['3:eureka', '3:love']],
  ['repeated words and punctuation are ignored', 'juana & DOGA Juana', ['1:doga']],
  ['an apostrophe is text', "o'rourke", ['1:eureka']],
  ['a backslash and tsquery operators are text', 'eureka\\ (eureka|', ['3:eureka']],
  ['a hyphenated word', 'random-noise', ['1:transient']],
];

describe('shared catalog matcher (CATALOG_SHARED_MATCHER_ENABLED)', () => {
  const sql = getTestDb();
  const artistIds = {};
  const ids = {};
  let answers;

  const insertRecord = async (artist, genre, album, label, alternate, codeNumber) => {
    const [row] = await sql.unsafe(
      `INSERT INTO "${SCHEMA}".library
         (artist_id, genre_id, format_id, album_title, label, alternate_artist_name, code_number, artist_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [artistIds[artist], genre, CD, album, label, alternate, codeNumber, artist]
    );
    return row.id;
  };

  const probeKeys = (answer) => {
    const byId = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
    return answer.rows.map((row) => byId.get(row.id)).filter(Boolean);
  };

  beforeAll(async () => {
    for (const [index, artist] of [...new Set(PROBES.map((p) => p[1]))].entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
         VALUES ($1, $1, 'ZQ') RETURNING id`,
        [artist]
      );
      artistIds[artist] = row.id;
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES ($1, $2, $3)`,
        [row.id, ROCK, 741 + index]
      );
    }
    for (const [index, [key, artist, album, label, alternate]] of PROBES.entries()) {
      ids[key] = await insertRecord(artist, ROCK, album, label, alternate, index + 1);
    }
    // A record the view's membership join drops; the match and the count must drop it too.
    ids.unfiled = await insertRecord('Juana Molina', UNFILED_GENRE, 'Segundo', 'Domino', null, 90);
    // Two active rotation rows, so the view join returns this record twice.
    for (const bin of ['S', 'H']) {
      await sql.unsafe(`INSERT INTO "${SCHEMA}".rotation (album_id, rotation_bin) VALUES ($1, $2)`, [ids.doga, bin]);
    }

    const queries = [
      ...CASES.map(([, q]) => ({ q })),
      { q: 'stereo', limit: 2 },
      { q: 'stereo', limit: 2, page: 1 },
      { q: 'stereo', limit: 2, page: 500 },
    ];
    answers = runTsxDriver('tests/utils/run-shared-matcher-search.ts', [JSON.stringify(queries)], {
      marker: 'SEARCH_RESULT',
      timeoutMs: 60000,
      env: { CATALOG_SHARED_MATCHER_ENABLED: 'true' },
    });
  }, 90000);

  afterAll(async () => {
    const albumIds = Object.values(ids);
    const artists = Object.values(artistIds);
    await sql`DELETE FROM ${sql(SCHEMA)}.rotation WHERE album_id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artists)}`;
  });

  test.each(CASES.map(([rule, q, expected], index) => [rule, q, expected, index]))(
    '%s: %j -> %j',
    (_rule, _q, expected, index) => {
      expect(probeKeys(answers[index])).toEqual(expected.map((entry) => entry.split(':')[1]));
    }
  );

  test('a record on two rotation bins appears once, showing the heavier bin', () => {
    const rows = answers[CASES.findIndex(([, q]) => q === 'juana')].rows.filter((row) => row.id === ids.doga);

    expect(rows).toEqual([{ id: ids.doga, rotation_bin: 'H' }]);
  });

  test('a record the view cannot show is left out of the total too', () => {
    const answer = answers[CASES.findIndex(([, q]) => q === 'juana')];

    expect(answer.rows.map((row) => row.id)).not.toContain(ids.unfiled);
    expect(answer.total).toBe(answer.rows.length);
  });

  test('pages walk the level order and every page reports the same total', () => {
    const all = answers[CASES.findIndex(([, q]) => q === 'stereo')];
    const [first, second, beyond] = answers.slice(CASES.length);

    expect(all.total).toBe(all.rows.length);
    expect([...first.rows, ...second.rows]).toEqual(all.rows.slice(0, 4));
    expect([first.total, second.total, beyond.total]).toEqual([all.total, all.total, all.total]);
    expect(beyond.rows).toEqual([]);
  });
});
