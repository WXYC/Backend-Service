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
  ['moon', 'Cat Power', 'Moon Pix', null, null],
  // Filed under Cat Power, but the flat `library.artist_name` has drifted from the artist row.
  ['drift', 'Cat Power', 'You Are Free', 'Matador', null, 'Chan Marshall'],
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

// [rule, query, expected probes in result order, how the flag-on id set is meant to differ from the flag-off one]
const SYNTAX_CASES = [
  ['artist:', 'artist:stereolab', ['dots', 'transient']],
  ['album:', 'album:eureka', ['eureka']],
  ['a quoted field term is whole-value', 'label:"drag city"', ['eureka', 'love']],
  ['a quoted bare term is whole-value', '"Juana Molina"', ['doga', 'son']],
  ['a field-only query with no match', 'artist:autechre', []],
  ['a quoted field term does not match part of a value', 'artist:"stereo"', []],
  ['a field term mixed with a word', 'juana label:domino', ['son']],
  ['NOT a quoted field term', 'Stereolab NOT artist:"Cat Power"', ['dots', 'transient']],
  ['OR field terms', 'Stereolab OR artist:Cat artist:Power', ['dots', 'moon', 'transient'], { onlyOff: ['drift'] }],
  ['AND binds tighter than OR', 'eureka OR juana son', ['eureka', 'son', 'doga']],
  ['an OR query ranks by its best branch', 'olina OR son', ['son', 'doga']],
  ['a word repeated across OR branches', 'juana doga OR juana son', ['doga', 'son']],
  ['a negated word does not affect rank', 'stereo NOT loops', ['total', 'transient', 'back']],
  ['a field term does not affect rank', 'stereo NOT artist:"Stereo Total"', ['dots', 'transient', 'back']],
  ['a word and its negation', 'eureka NOT eureka', []],
  [
    'NOT inside one OR branch does not exclude from another',
    'stereo OR juana NOT loops',
    ['doga', 'total', 'son', 'dots', 'transient', 'back'],
  ],
  [
    'a NOT-only branch beside a word branch',
    'transient OR NOT artist:Stereolab',
    ['back', 'doga', 'eureka', 'moon', 'total', 'love', 'son', 'transient', 'drift'],
  ],
  ['a branch of ignored words is removed', 'Stereolab OR &', ['dots', 'transient']],
  ['only NOT terms', 'NOT artist:Stereolab', ['back', 'doga', 'eureka', 'moon', 'total', 'love', 'son', 'drift']],
  [
    'NOT a word keeps a record with no label',
    'NOT sonamos',
    ['back', 'dots', 'eureka', 'moon', 'total', 'love', 'son', 'transient', 'drift'],
  ],
  [
    'NOT label: keeps a record with no label',
    'NOT label:city',
    ['back', 'doga', 'dots', 'moon', 'total', 'son', 'transient', 'drift'],
  ],
  ['artist: reads the flat artist name', 'artist:"chan marshall"', ['drift'], { onlyOn: ['drift'] }],
  ['a word also finds the alternate artist name', 'presley OR eureka', ['back', 'eureka'], { onlyOn: ['back'] }],
  [
    'NOT a word also excludes by alternate artist name',
    'NOT presley',
    ['doga', 'dots', 'eureka', 'moon', 'total', 'love', 'son', 'transient', 'drift'],
    { onlyOff: ['back'] },
  ],
  [
    'NOT a two-letter word excludes whole words and word starts only',
    'NOT on',
    ['back', 'doga', 'dots', 'eureka', 'moon', 'total', 'son', 'transient', 'drift'],
    { onlyOn: ['doga', 'dots', 'moon', 'son'] },
  ],
];

describe('shared catalog matcher (CATALOG_SHARED_MATCHER_ENABLED)', () => {
  const sql = getTestDb();
  const artistIds = {};
  const ids = {};
  let answers;
  let syntaxOn;
  let syntaxOff;

  const insertRecord = async (artist, genre, album, label, alternate, codeNumber, flatArtist = artist) => {
    const [row] = await sql.unsafe(
      `INSERT INTO "${SCHEMA}".library
         (artist_id, genre_id, format_id, album_title, label, alternate_artist_name, code_number, artist_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [artistIds[artist], genre, CD, album, label, alternate, codeNumber, flatArtist]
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
    for (const [index, [key, artist, album, label, alternate, flatArtist]] of PROBES.entries()) {
      ids[key] = await insertRecord(artist, ROCK, album, label, alternate, index + 1, flatArtist);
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
    const search = (batch, flag) =>
      runTsxDriver('tests/utils/run-shared-matcher-search.ts', [JSON.stringify(batch)], {
        marker: 'SEARCH_RESULT',
        timeoutMs: 60000,
        env: { CATALOG_SHARED_MATCHER_ENABLED: flag },
      });
    // The limit is above the table's size, so a NOT-only query returns every probe it keeps.
    const syntax = SYNTAX_CASES.map(([, q]) => ({ q, limit: 100000 }));
    answers = search(queries, 'true');
    syntaxOn = search(syntax, 'true');
    syntaxOff = search(syntax, 'false');
  }, 200000);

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

  test.each(SYNTAX_CASES.map(([rule, q, expected, differs], index) => [rule, q, expected, differs, index]))(
    '%s: %j',
    (_rule, _q, expected, differs, index) => {
      const on = probeKeys(syntaxOn[index]);
      const off = probeKeys(syntaxOff[index]);

      expect(on).toEqual(expected);
      for (const answer of [syntaxOn[index], syntaxOff[index]]) expect(answer.total).toBe(answer.rows.length);
      expect({
        onlyOn: on.filter((key) => !off.includes(key)).sort(),
        onlyOff: off.filter((key) => !on.includes(key)).sort(),
      }).toEqual({ onlyOn: [], onlyOff: [], ...differs });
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
