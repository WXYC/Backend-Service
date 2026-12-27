/**
 * WXYC/Backend-Service#3741: what the shared catalog matcher's flat-first path returns, against Postgres — level
 * order, the weakest word, the short-word rule, the rotation collapse, filters and sorts, and a total that agrees
 * with the pages. The SQL it emits is pinned in tests/unit/services/library-shared-matcher.test.ts.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const UNFILED_GENRE = 6; // no probe artist holds a membership here
const CD = 1;
const JAZZ = 7;
const VINYL = 2;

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

// What filters and sorts read. `added` is a day of January 2020, `lost`/`found` set `date_lost`/`date_found`, and
// `bins` are `[rotation_bin, kill_date]` rows. `unfiled` is outside the genre membership and matches most filters.
const TRAITS = {
  doga: { added: 1, plays: 1, onStreaming: true, bins: [['S'], ['H']] },
  son: { added: 2, lost: '2021-01-01' },
  love: { added: 3 },
  back: { added: 4, plays: 3, bins: [['M', '2999-01-01']] },
  dots: { added: 5, onStreaming: true, format: VINYL, bins: [['S']] },
  transient: { added: 6, plays: 2, lost: '2021-01-01', found: '2022-01-01' },
  total: { added: 7, onStreaming: false, genre: JAZZ },
  eureka: { added: 8, lost: '2022-01-01', found: '2021-01-01' },
  moon: { added: 8, onStreaming: false, bins: [['M', '2000-01-01']] },
  drift: { added: 10, plays: 2, onStreaming: true, bins: [['S']] },
  unfiled: { added: 11, plays: 4, onStreaming: true, lost: '2021-01-01', bins: [['S']] },
};

// Bare-word queries for the filter and sort rows. The first matches total, doga and son on level 1, dots and
// transient on level 2, and back on level 3.
const BARE = 'stereo OR juana';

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
  // The longer word is read first, so its level has to be carried past the shorter word's better one.
  ['a longer word that is the weaker match decides the level', 'olina son', ['3:doga', '3:son']],
  ['every word must match, across fields', 'stereolab loops', ['1:dots']],
  ['a two-letter word matches a whole word only, never inside one or in a label', 'on', ['1:love']],
  ['a two-letter word matches a word start', 'pr', ['2:back', '2:love']],
  ['albums order records within a level', 'drag city', ['3:eureka', '3:love']],
  ['repeated words and punctuation are ignored', 'juana & DOGA Juana', ['1:doga']],
  ['an apostrophe is text', "o'rourke", ['1:eureka']],
  ['a backslash and tsquery operators are text', 'eureka\\ (eureka|', ['1:eureka']],
  ['a hyphenated word', 'random-noise', ['1:transient']],
];

// [rule, query, expected probes in result order, how the flag-on id set is meant to differ from the flag-off one]
const SYNTAX_CASES = [
  ['artist:', 'artist:stereolab', ['dots', 'transient']],
  ['album:', 'album:eureka', ['eureka']],
  ['a quoted field term is whole-value', 'label:"drag city"', ['eureka', 'love']],
  ['a quoted bare term is whole-value', '"Juana Molina"', ['doga', 'son']],
  ['a field-only query with no match', 'artist:autechre', []],
  ['a quoted field term matches whole words of a value', 'artist:"stereo"', ['total'], { onlyOn: ['total'] }],
  ['a quoted field term does not match part of a word', 'artist:"stere"', []],
  ['a field term mixed with a word', 'juana label:domino', ['son']],
  ['NOT a quoted field term', 'Stereolab NOT artist:"Cat Power"', ['dots', 'transient']],
  ['OR field terms', 'Stereolab OR artist:Cat artist:Power', ['dots', 'moon', 'transient'], { onlyOff: ['drift'] }],
  ['AND binds tighter than OR', 'eureka OR juana son', ['eureka', 'son', 'doga']],
  ['an OR query ranks by its best branch', 'olina OR son', ['son', 'doga']],
  ['a word repeated across OR branches', 'juana doga OR juana son', ['doga', 'son']],
  // `molina` is the last word of one branch and not of the other, so only one of its reads carries the ranks.
  ['a word ranked in one OR branch alone', 'molina juana OR molina', ['doga', 'son'], {}, { sort: 'relevance' }],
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
  ['on_streaming=true, bare', BARE, ['doga', 'dots'], {}, { on_streaming: true }],
  ['on_streaming=true, field-only', 'album:o', ['doga', 'dots', 'drift'], {}, { on_streaming: true }],
  [
    'on_streaming=false, NOT label: and a record with no label',
    'NOT label:city',
    ['moon', 'total'],
    {},
    { on_streaming: false },
  ],
  ['missing=true, bare', BARE, ['son'], {}, { missing: true }],
  ['missing=false, bare', BARE, ['doga', 'total', 'dots', 'transient', 'back'], {}, { missing: false }],
  ['missing=true, field-only', 'album:o', ['son'], {}, { missing: true }],
  ['missing=true, NOT-only', 'NOT artist:Stereolab', ['eureka', 'son'], {}, { missing: true }],
  [
    'missing=false, NOT a word and a record with no label',
    'NOT sonamos',
    ['back', 'dots', 'moon', 'total', 'love', 'transient', 'drift'],
    {},
    { missing: false },
  ],
  ['genres, bare', BARE, ['total'], {}, { genres: ['Jazz'] }],
  ['two genres, bare', BARE, ['doga', 'total', 'son', 'dots', 'transient', 'back'], {}, { genres: ['Jazz', 'Rock'] }],
  ['genres, field-only', 'album:o', ['total'], {}, { genres: ['Jazz'] }],
  ['genres, NOT-only', 'NOT label:city', ['total'], {}, { genres: ['Jazz'] }],
  ['genres leave out a record outside the membership', 'label:domino', [], {}, { genres: ['Hiphop'] }],
  ['formats, bare', BARE, ['dots'], {}, { formats: ['vinyl'] }],
  ['formats, field-only', 'album:o', ['dots'], {}, { formats: ['vinyl'] }],
  ['formats, NOT-only', 'NOT artist:"Stereo Total"', ['dots'], {}, { formats: ['vinyl'] }],
  ['rotation_bins, bare', BARE, ['doga', 'dots'], {}, { rotation_bins: ['S'] }],
  ['rotation_bins, two bins, bare', BARE, ['doga', 'back'], {}, { rotation_bins: ['H', 'M'] }],
  ['rotation_bins, field-only', 'album:o', ['doga', 'dots', 'drift'], {}, { rotation_bins: ['S'] }],
  ['rotation_bins skip a killed row, NOT-only', 'NOT label:sonamos', ['back'], {}, { rotation_bins: ['M'] }],
  [
    'filters combine, under a sort',
    'album:o',
    ['drift', 'dots', 'doga'],
    {},
    { on_streaming: true, rotation_bins: ['S'], sort: 'date', order: 'desc' },
  ],
  [
    'sort=artist order=asc keeps levels, bare',
    BARE,
    ['doga', 'son', 'total', 'dots', 'transient', 'back'],
    {},
    { sort: 'artist', order: 'asc' },
  ],
  [
    'sort=artist order=desc keeps levels, bare',
    BARE,
    ['total', 'doga', 'son', 'dots', 'transient', 'back'],
    {},
    { sort: 'artist', order: 'desc' },
  ],
  [
    'sort=album order=asc keeps levels, bare',
    BARE,
    ['doga', 'total', 'son', 'dots', 'transient', 'back'],
    {},
    { sort: 'album', order: 'asc' },
  ],
  [
    'sort=album order=desc keeps levels, bare',
    BARE,
    ['son', 'total', 'doga', 'transient', 'dots', 'back'],
    {},
    { sort: 'album', order: 'desc' },
  ],
  [
    'sort=plays order=asc keeps levels, bare',
    BARE,
    ['son', 'total', 'doga', 'dots', 'transient', 'back'],
    {},
    { sort: 'plays', order: 'asc' },
  ],
  [
    'sort=plays order=desc keeps levels, bare',
    BARE,
    ['doga', 'son', 'total', 'transient', 'dots', 'back'],
    {},
    { sort: 'plays', order: 'desc' },
  ],
  [
    'sort=date order=asc keeps levels, bare',
    BARE,
    ['doga', 'son', 'total', 'dots', 'transient', 'back'],
    {},
    { sort: 'date', order: 'asc' },
  ],
  [
    'sort=date order=desc keeps levels, bare',
    BARE,
    ['total', 'son', 'doga', 'transient', 'dots', 'back'],
    {},
    { sort: 'date', order: 'desc' },
  ],
  [
    'the artist sort reads the flat artist name, NOT-only',
    'NOT artist:"Stereo Total"',
    ['dots', 'transient', 'doga', 'son', 'eureka', 'back', 'love', 'drift', 'moon'],
    {},
    { sort: 'artist', order: 'desc' },
  ],
];

// Queries with no bare word put every record on one level, so each sort must give the flag-off order exactly.
const ONE_LEVEL_QUERIES = ['album:o', 'NOT artist:Stereolab', 'NOT sonamos', 'NOT label:city'];
const PARITY_CASES = ONE_LEVEL_QUERIES.flatMap((q) =>
  ['artist', 'album', 'plays', 'date'].flatMap((sort) => ['asc', 'desc'].map((order) => [q, sort, order]))
);

describe('shared catalog matcher (CATALOG_SHARED_MATCHER_ENABLED)', () => {
  const sql = getTestDb();
  const artistIds = {};
  const ids = {};
  let answers;
  let syntaxOn;
  let syntaxOff;
  let parityOn;
  let parityOff;

  const search = (batch, flag) =>
    runTsxDriver('tests/utils/run-shared-matcher-search.ts', [JSON.stringify(batch)], {
      marker: 'SEARCH_RESULT',
      timeoutMs: 120000,
      env: { CATALOG_SHARED_MATCHER_ENABLED: flag },
    });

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
    await sql.unsafe(
      `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
       VALUES ($1, $2, 1)`,
      [artistIds['Stereo Total'], JAZZ]
    );
    for (const [key, trait] of Object.entries(TRAITS)) {
      const { added, plays = 0, onStreaming = null, lost = null, found = null, bins = [] } = trait;
      await sql.unsafe(
        `UPDATE "${SCHEMA}".library SET add_date = $2, on_streaming = $3, date_lost = $4, date_found = $5,
           genre_id = COALESCE($6, genre_id), format_id = COALESCE($7, format_id) WHERE id = $1`,
        [
          ids[key],
          `2020-01-${String(added).padStart(2, '0')}`,
          onStreaming,
          lost,
          found,
          trait.genre ?? null,
          trait.format ?? null,
        ]
      );
      // doga's two active rows make the view join return that record twice.
      for (const [bin, killDate = null] of bins) {
        await sql.unsafe(`INSERT INTO "${SCHEMA}".rotation (album_id, rotation_bin, kill_date) VALUES ($1, $2, $3)`, [
          ids[key],
          bin,
          killDate,
        ]);
      }
      for (let play = 0; play < plays; play++) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".flowsheet (album_id, entry_type, play_order, artist_name, album_title, track_title)
           VALUES ($1, 'track', $2, 'Juana Molina', 'probe', 'probe')`,
          [ids[key], 9300 + play]
        );
      }
    }
    await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);

    // A limit above the table's size keeps every match on the one page, whatever other specs leave behind.
    const queries = [
      ...CASES.map(([, q]) => ({ q, levels: true, limit: 100000 })),
      { q: 'stereo', limit: 2 },
      { q: 'stereo', limit: 2, page: 1 },
      { q: 'stereo', limit: 2, page: 500 },
      { q: BARE, sort: 'plays', order: 'desc' },
      { q: BARE, sort: 'plays', order: 'desc', limit: 4 },
      { q: BARE, sort: 'plays', order: 'desc', limit: 4, page: 1 },
      { q: 'juana', rotation_bins: ['S'], limit: 100000 },
    ];
    // The limit is above the table's size, so a NOT-only query returns every probe it keeps.
    const syntax = SYNTAX_CASES.map(([, q, , , params]) => ({ q, limit: 100000, ...params }));
    const parity = PARITY_CASES.map(([q, sort, order]) => ({ q, sort, order, limit: 100000 }));
    answers = search(queries, 'true');
    syntaxOn = search(syntax, 'true');
    syntaxOff = search(syntax, 'false');
    parityOn = search(parity, 'true');
    parityOff = search(parity, 'false');
  }, 500000);

  afterAll(async () => {
    const albumIds = Object.values(ids);
    const artists = Object.values(artistIds);
    await sql`DELETE FROM ${sql(SCHEMA)}.flowsheet WHERE album_id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.rotation WHERE album_id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artists)}`;
    await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);
  });

  test.each(CASES.map(([rule, q, expected], index) => [rule, q, expected, index]))(
    '%s: %j -> %j',
    (_rule, _q, expected, index) => {
      const { levels } = answers[index];

      expect(probeKeys(answers[index]).map((key) => `${levels[ids[key]]}:${key}`)).toEqual(expected);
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

  test.each(PARITY_CASES.map(([q, sort, order], index) => [q, sort, order, index]))(
    '%j sort=%s order=%s gives the flag-off order',
    (_q, sort, _order, index) => {
      // The artist sort reads the flat name, so the drifted record moves; its place is pinned in the table above.
      const ordered = (answer) => probeKeys(answer).filter((key) => sort !== 'artist' || key !== 'drift');

      expect(ordered(parityOn[index])).toEqual(ordered(parityOff[index]));
      expect(ordered(parityOn[index]).length).toBeGreaterThan(1);
      expect(parityOn[index].total).toBe(parityOff[index].total);
    }
  );

  test('pages under a sort are consecutive slices with one total', () => {
    const [all, first, second] = answers.slice(CASES.length + 3);

    expect([...first.rows, ...second.rows]).toEqual(all.rows.slice(0, 8));
    expect([first.total, second.total]).toEqual([all.total, all.total]);
  });

  test('a record filtered by a rotation bin shows that bin, not a heavier one', () => {
    const answer = answers[CASES.length + 6];

    expect(answer.rows.filter((row) => row.id === ids.doga)).toEqual([{ id: ids.doga, rotation_bin: 'S' }]);
  });

  describe('a record whose flat artist name is not filled in', () => {
    let on;
    let off;

    beforeAll(async () => {
      ids.unnamed = await insertRecord('Jessica Pratt', ROCK, 'Quiet Signs', 'Mexican Summer', null, 91, null);
      const queries = ['asc', 'desc'].map((order) => ({
        q: 'NOT artist:Stereolab',
        sort: 'artist',
        order,
        limit: 100000,
      }));
      on = search(queries, 'true');
      off = search(queries, 'false');
    }, 200000);

    test.each(['asc', 'desc'])('sorts by the artist name, order=%s, as with the flag off', (order) => {
      const index = order === 'asc' ? 0 : 1;
      const ordered = (answer) => probeKeys(answer).filter((key) => key !== 'drift');

      expect(ordered(on[index])).toContain('unnamed');
      expect(ordered(on[index])).toEqual(ordered(off[index]));
    });
  });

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

  // Declared last: these records would otherwise turn up in the tables above.
  describe('relevance puts names equal to the whole query first on the top level', () => {
    // Eighteen different words: a search matches on the latest 16 and compares names with all 18.
    const LONG_TITLE =
      'Music From The Station Library Collected Over Many Long Nights By Volunteers Who Never Wanted To Stop Listening';
    // [key, artist, album, alternate artist name, plays]. Each well-played record would lead on plays alone.
    const RECORDS = [
      ['tunes', 'Stereolab', 'Aluminum Tunes', null, 0],
      ['tunesMore', 'Stereolab', 'Aluminum Tunes Revisited', null, 6],
      ['gutierrez', 'Hermanos Gutiérrez', 'El Bueno y el Malo', null, 1],
      ['gutierrezPlayed', 'Hermanos Gutiérrez', 'Sonido Cósmico', null, 2],
      ['gutierrezBand', 'Hermanos Gutiérrez Band', 'Hoy Como Ayer', null, 6],
      ['yanya', 'Cat Power', 'Speed Trials', 'Nilüfer Yanya', 0],
      ['yanyaBand', 'Cat Power', 'Speed Trials Live', 'Nilüfer Yanya Band', 6],
      ['tPlusPlus', 'T++', 'Wireless', null, 0],
      ['justT', 'Jessica Pratt', 'T', null, 2],
      ['tBird', 'Jessica Pratt', 'T Bird', null, 6],
      ['hotBare', 'Juana Molina', 'Hot', null, 0],
      ['hotBang', 'Juana Molina', 'Hot!', null, 1],
      ['hotRats', 'Juana Molina', 'Hot Rats', null, 6],
      ['filed', 'Godspeed You Black Emperor!', 'Yanqui U.X.O.', null, 1],
      ['titled', 'Stereo Total', 'Godspeed You! Black Emperor', null, 0],
      // The words are its artist name, so it ties `filed` on both ranks and leads on plays without the second group.
      ['tribute', 'Godspeed You Black Emperor Tribute', 'Slow Riot', null, 6],
      ['pingPong', 'Stereolab', 'Ping-Pong', null, 0],
      ['pingPongMore', 'Stereolab', 'Ping Pong Variations', null, 6],
      ['look', 'Cat Power', 'Don’t Look Back', null, 0],
      ['lookMore', 'Cat Power', "Don't Look Back Again", null, 6],
      ['mount', 'Cat Power', 'Mount Eerie - & - Friends', null, 0],
      ['mountMore', 'Cat Power', 'Mount Eerie Friends Again', null, 6],
      ['long', 'Stereolab', LONG_TITLE, null, 0],
      ['longMore', 'Stereolab', `${LONG_TITLE} Again`, null, 6],
      ['bangs', '!!!', '!!!', null, 0],
      ['questions', '???', '???', null, 6],
    ];

    // [rule, query, the keys that lead the results, in order]
    const RELEVANCE = [
      ['an album title', 'aluminum tunes', ['tunes', 'tunesMore']],
      [
        'an artist name, in any case, then the present keys',
        'HERMANOS GUTIÉRREZ',
        ['gutierrezPlayed', 'gutierrez', 'gutierrezBand'],
      ],
      ['an alternate artist name', 'nilüfer yanya', ['yanya', 'yanyaBand']],
      ['a name with punctuation, then the same name without it', 'T++', ['tPlusPlus', 'justT']],
      ['exact, then equal without punctuation, then the rest', 'hot', ['hotBare', 'hotBang', 'hotRats']],
      ['punctuation in the query counts for the first group', 'hot!', ['hotBang', 'hotBare', 'hotRats']],
      ['punctuation in different places', 'Godspeed You! Black Emperor', ['titled', 'filed', 'tribute']],
      ['several punctuation marks and spaces in a row', 'mount eerie friends', ['mount', 'mountMore']],
      ['a hyphen typed as a space', 'ping pong', ['pingPong', 'pingPongMore']],
      ['a curly apostrophe typed straight', "don't look back", ['look', 'lookMore']],
      ['a name with more words than the term limit', LONG_TITLE, ['long', 'longMore']],
      ['a NOT term leaves the present keys alone', 'hot NOT zzz', ['hotRats', 'hotBang', 'hotBare']],
      ['a field term leaves the present keys alone', 'hot artist:Juana', ['hotRats', 'hotBang', 'hotBare']],
      ['an OR query leaves the present keys alone', 'hot OR zzz', ['hotRats', 'hotBang', 'hotBare']],
    ];

    const names = {};
    const namedKeys = (answer) => {
      const byId = new Map(Object.entries(names).map(([key, id]) => [id, key]));
      return answer.rows.map((row) => byId.get(row.id)).filter(Boolean);
    };
    let relevance;
    let byPlays;
    let empty;

    beforeAll(async () => {
      let playOrder = 9500;
      for (const [index, [key, artist, album, alternate, plays]] of RECORDS.entries()) {
        if (!artistIds[artist]) {
          const [row] = await sql.unsafe(
            `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
             VALUES ($1, $1, 'ZQ') RETURNING id`,
            [artist]
          );
          artistIds[artist] = row.id;
          await sql.unsafe(
            `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
             VALUES ($1, $2, $3)`,
            [row.id, ROCK, 800 + index]
          );
        }
        names[key] = await insertRecord(artist, ROCK, album, null, alternate, 100 + index);
        ids[`named:${key}`] = names[key];
        for (let play = 0; play < plays; play++) {
          await sql.unsafe(
            `INSERT INTO "${SCHEMA}".flowsheet (album_id, entry_type, play_order, artist_name, album_title, track_title)
             VALUES ($1, 'track', $2, 'Juana Molina', 'probe', 'probe')`,
            [names[key], playOrder++]
          );
        }
      }
      await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);

      // Both sorts must hold every match, or other specs' records push different ones off each page.
      const queries = RELEVANCE.map(([, q]) => ({ q, sort: 'relevance', limit: 100000 }));
      relevance = search(queries, 'true');
      byPlays = search(
        RELEVANCE.map(([, q]) => ({ q, sort: 'plays', order: 'desc', limit: 100000 })),
        'true'
      );
      empty = search(
        [
          { q: '', sort: 'relevance' },
          { q: 'hot', sort: 'relevance', limit: 1 },
          { q: 'hot', sort: 'relevance', limit: 1, page: 1 },
        ],
        'true'
      );
    }, 300000);

    test.each(RELEVANCE.map(([rule, q, expected], index) => [rule, q, expected, index]))(
      '%s: %j -> %j',
      (_rule, _q, expected, index) => {
        expect(namedKeys(relevance[index]).slice(0, expected.length)).toEqual(expected);
      }
    );

    test('the name groups change neither the records nor the total', () => {
      for (const [index] of RELEVANCE.entries()) {
        expect(namedKeys(relevance[index]).sort()).toEqual(namedKeys(byPlays[index]).sort());
        expect(relevance[index].total).toBe(byPlays[index].total);
      }
    });

    test('a column sort ignores the name groups', () => {
      const hot = RELEVANCE.findIndex(([, q]) => q === 'hot!');

      expect(namedKeys(byPlays[hot])).toEqual(['hotRats', 'hotBang', 'hotBare']);
    });

    test('pages are consecutive slices of the grouped order', () => {
      const all = relevance[RELEVANCE.findIndex(([, q]) => q === 'hot')];
      const [, first, second] = empty;

      expect([...first.rows, ...second.rows]).toEqual(all.rows.slice(0, 2));
    });
  });

  describe('punctuation-only queries, short words with punctuation, and name groups above level 1', () => {
    // [key, artist, album, label, alternate artist name, plays]. Each well-played record would lead on plays alone.
    const RECORDS = [
      ['chk', 'Chk Chk Chk', 'Louden Up Now', null, '!!!', 0],
      ['enough', 'Cat Power', 'Enough!!!', null, null, 6],
      ['bangLabel', 'Juana Molina', 'Wed 21', '!!!', null, 3],
      ['alice', 'Sir Alice', '?', null, null, 0],
      ['why', 'Stereolab', 'Why?', null, null, 4],
      ['parens', 'Sigur Ros', '( )', null, null, 0],
      ['mars', 'Stereolab', 'Mars (Audiac) Quintet', null, null, 5],
      ['halfParen', 'Jessica Pratt', 'Half (', null, null, 7],
      ['percent', 'Juana Molina', '100% Halo', null, null, 0],
      ['sunno', 'Sunno)))', 'Black One', null, null, 0],
      ['superman', 'Sunn', 'O Superman', null, null, 6],
      ['sunny', 'King Sunny Ade', 'Juju Music', null, null, 5],
      ['sofa', 'Jessica Pratt', "Sofa's Edge", null, null, 0],
      ['profit', 'Cat Power', 'Profit Margins', null, null, 0],
      // No query below matches it, and it leads the browse page's plays order.
      ['decoy', 'Cat Power', 'Moon Pix Decoy', null, null, 20],
      ['tapes', 'Cat Power', 'The Stereo Lab Tapes', null, null, 9],
    ];

    // [rule, query, the block's records that match, in order, params]
    const CASES_3892 = [
      ['an alternate name leads, then titles and labels by plays', '!!!', ['chk', 'enough', 'bangLabel']],
      ['an album title equal to the query leads', '?', ['alice', 'why']],
      ['every token is found, and the whole text is compared', '( )', ['parens', 'mars']],
      ['a LIKE wildcard is text', '%', ['percent']],
      ['a column sort ignores the name groups', '!!!', ['enough', 'bangLabel', 'chk'], { sort: 'plays' }],
      ['a short word with punctuation matches inside a name', 'sunn o)))', ['sunno', 'superman']],
      ['an apostrophe counts toward the three characters', "a's", ['sofa']],
      ['a column sort keeps the levels', 'sunn o)))', ['superman', 'sunno'], { sort: 'plays' }],
      ['a plain two-letter word matches nothing inside a word', 'of', []],
      ['a name equal apart from spacing leads from level 3', 'stereo lab', ['mars', 'why', 'tapes']],
    ];

    const names = {};
    let answers;
    let browse;

    beforeAll(async () => {
      let playOrder = 9700;
      for (const [index, [key, artist, album, label, alternate, plays]] of RECORDS.entries()) {
        if (!artistIds[artist]) {
          const [row] = await sql.unsafe(
            `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
             VALUES ($1, $1, 'ZQ') RETURNING id`,
            [artist]
          );
          artistIds[artist] = row.id;
          await sql.unsafe(
            `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
             VALUES ($1, $2, $3)`,
            [row.id, ROCK, 900 + index]
          );
        }
        names[key] = await insertRecord(artist, ROCK, album, label, alternate, 200 + index);
        ids[`punct:${key}`] = names[key];
        for (let play = 0; play < plays; play++) {
          await sql.unsafe(
            `INSERT INTO "${SCHEMA}".flowsheet (album_id, entry_type, play_order, artist_name, album_title, track_title)
             VALUES ($1, 'track', $2, 'Juana Molina', 'probe', 'probe')`,
            [names[key], playOrder++]
          );
        }
      }
      await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);
      // Other specs' records share the table and may match too: the limit keeps every match on the one page.
      const queries = CASES_3892.map(([, q, , params]) => ({ q, sort: 'relevance', order: 'desc', ...params }));
      // The browse page is asked for its total only.
      [browse, ...answers] = search(
        [{ q: '', limit: 1 }, ...queries.map((query) => ({ ...query, limit: 100000 }))],
        'true'
      );
    }, 300000);

    test.each(CASES_3892.map(([rule, q, expected], index) => [rule, q, expected, index]))(
      '%s: %j -> %j',
      (_rule, _q, expected, index) => {
        const byId = new Map(Object.entries(names).map(([key, id]) => [id, key]));
        const found = answers[index].rows.map((row) => byId.get(row.id)).filter(Boolean);

        expect(found).toEqual(expected);
        // Never the browse page, which holds every record.
        expect(answers[index].total).toBeLessThan(browse.total);
      }
    );
  });

  // Declared after the relevance records, and read by key, so neither set turns up in the other's answers.
  describe('a field word ignores punctuation differences', () => {
    // [key, the value of the searched field]. `null` leaves the column empty.
    const VALUES = [
      ['inner', 'Godspeed You! Black Emperor'],
      ['filed', 'Godspeed You Black Emperor!'],
      ['bayou', 'Godspeed Bayou Black Emperor'],
      ['hyphen', 'Ping-Pong Orchestra'],
      ['spaced', 'Ping Pong Orchestra'],
      ['straight', "Don't Look Back"],
      ['curly', 'Don’t Look Back'],
      ['accented', 'Nilüfer Yanya'],
      ['seventeen', 'a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p-q'],
      ['empty', null],
    ];
    const ALL = VALUES.map(([key]) => key);
    const without = (keys, ...left) => keys.filter((key) => !left.includes(key));

    // [rule, the query for a field prefix, expected keys]
    const RULES = [
      ['punctuation the filed name lacks', (f) => `${f}Godspeed ${f}You! ${f}Black ${f}Emperor`, ['inner', 'filed']],
      // A plain `You` still matches inside "Bayou".
      [
        'punctuation the filed name has',
        (f) => `${f}Godspeed ${f}You ${f}Black ${f}Emperor!`,
        ['inner', 'filed', 'bayou'],
      ],
      ['whole words only', (f) => `${f}You!`, ['inner', 'filed']],
      ['a hyphen, filed or typed', (f) => `${f}Ping-Pong`, ['hyphen', 'spaced']],
      ['a straight apostrophe', (f) => `${f}Don't`, ['straight', 'curly']],
      ['a curly apostrophe', (f) => `${f}Don’t`, ['straight', 'curly']],
      ['an accented name', (f) => `${f}(NILÜFER-yanya),`, ['accented']],
      ['an emoji with an invisible variation selector', (f) => `${f}You!\u2764\ufe0f`, ['inner', 'filed']],
      ['16 runs, the most compared as whole words', (f) => `${f}a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p`, ['seventeen']],
      ['17 runs match as typed only', (f) => `${f}a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q`, []],
      ['17 runs as typed', (f) => `${f}a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p-q`, ['seventeen']],
      ['still part of a longer word', (f) => `${f}ng-Po`, ['hyphen']],
      ['an apostrophe left out is another word', (f) => `${f}Dont`, []],
      ['every term must hold', (f) => `${f}You! ${f}Yanya`, []],
      ['a quoted term is its words together', (f) => `${f}"Godspeed You! Black Emperor"`, ['inner', 'filed']],
      ['a negated term excludes the typed substring only', (f) => `NOT ${f}You!`, without(ALL, 'inner')],
    ];
    // An album title is never empty.
    const FIELDS = ['artist', 'album', 'label'];
    const valuesFor = (field) => (field === 'album' ? VALUES.filter(([, value]) => value !== null) : VALUES);
    const ROWS = FIELDS.flatMap((field) => {
      const keys = valuesFor(field).map(([key]) => key);
      return RULES.map(([rule, query, expected]) => [
        field,
        rule,
        query(`${field}:`),
        expected.filter((key) => keys.includes(key)),
      ]);
    });

    const punctuated = {};
    let on;
    let off;

    beforeAll(async () => {
      let codeNumber = 200;
      for (const field of FIELDS) {
        for (const [key, value] of valuesFor(field)) {
          const id = await insertRecord(
            'Stereolab',
            ROCK,
            field === 'album' ? value : 'Aluminum Tunes',
            field === 'label' ? value : null,
            null,
            codeNumber++,
            field === 'artist' ? value : 'Stereolab'
          );
          punctuated[`${field}:${key}`] = id;
          ids[`punctuated:${field}:${key}`] = id;
        }
      }
      on = search(
        ROWS.map(([, , q]) => ({ q, limit: 100000 })),
        'true'
      );
      off = search([{ q: 'album:You!', limit: 100000 }], 'false');
    }, 300000);

    const found = (field, answer) => {
      const returned = new Set(answer.rows.map((row) => row.id));
      return valuesFor(field)
        .map(([key]) => key)
        .filter((key) => returned.has(punctuated[`${field}:${key}`]));
    };

    test.each(ROWS.map(([field, rule, q, expected], index) => [field, rule, q, expected, index]))(
      '%s, %s: %j -> %j',
      (field, _rule, _q, expected, index) => {
        expect(found(field, on[index])).toEqual(expected);
        expect(on[index].total).toBe(on[index].rows.length);
      }
    );

    test('the flag-off search still wants the punctuation as typed', () => {
      expect(found('album', off[0])).toEqual(['inner']);
    });
  });

  // The short-word shortcuts (a case-sensitive punctuation test, and scanning only what a longer word matched) must
  // give the records and levels of the plain four-column ILIKE.
  describe('the shortcuts for short words with punctuation keep every record and level', () => {
    // [key, album, label, alternate artist name]; the artist is Stereolab, and a NULL label is the usual case.
    const RECORDS = [
      ['inside', "Mark's Jigsaw", null, null],
      ['upper', "MARK'S OTHER", null, null],
      ['spaced', 'K S Jigsaw', null, null],
      ['inLabel', 'Jigsaw Plain', "Ok's", null],
      ['inAlternate', 'Jigsaw Two', null, "Zik's Band"],
      ['runs', 'Jigsaw q+xad++c+', null, null],
      ['wild', 'Jigsaw Qad%_\\W', null, null],
      ['circled', 'Jigsaw XVⒶ)', null, null],
      ['bare', 'Jigsaw Ks', null, null],
    ];

    // [rule, query, expected `level:probe`, sorted]
    const SHORTCUT_CASES = [
      [
        'every column, either case, and a level from search_doc alone',
        "k's",
        ['1:spaced', '3:inAlternate', '3:inLabel', '3:inside', '3:upper'],
      ],
      ['beside a longer word', "jigsaw k's", ['1:spaced', '3:inAlternate', '3:inLabel', '3:inside']],
      ['typed before the longer word', "k's jigsaw", ['1:spaced', '3:inAlternate', '3:inLabel', '3:inside']],
      ['excluded beside a longer word', "jigsaw NOT k's", ['1:bare', '1:circled', '1:runs', '1:wild']],
      [
        'an OR branch without the longer word',
        "jigsaw k's OR k's",
        ['1:spaced', '3:inAlternate', '3:inLabel', '3:inside', '3:upper'],
      ],
      [
        'two OR branches with different longer words',
        "jigsaw k's OR other k's",
        ['1:spaced', '3:inAlternate', '3:inLabel', '3:inside', '3:upper'],
      ],
      ['several punctuation runs', 'jigsaw d++c+', ['3:runs']],
      ['several punctuation runs in the wrong order', 'jigsaw d+c++', []],
      ['a LIKE wildcard in the word', 'jigsaw d%_', ['3:wild']],
      ['a backslash in the word', 'jigsaw d%_\\', ['3:wild']],
      // Typed as stored: whether `ILIKE` folds a circled letter depends on the database's locale.
      ['a symbol beside the punctuation run', 'jigsaw vⒶ)', ['3:circled']],
      ['punctuation only', '%_\\', ['1:wild']],
    ];

    const names = {};
    let answers;

    beforeAll(async () => {
      for (const [index, [key, album, label, alternate]] of RECORDS.entries()) {
        names[key] = await insertRecord('Stereolab', ROCK, album, label, alternate, 300 + index);
        ids[`short:${key}`] = names[key];
      }
      answers = search(
        SHORTCUT_CASES.map(([, q]) => ({ q, levels: true, limit: 100000 })),
        'true'
      );
    }, 300000);

    test.each(SHORTCUT_CASES.map(([rule, q, expected], index) => [rule, q, expected, index]))(
      '%s: %j -> %j',
      (_rule, _q, expected, index) => {
        const { levels } = answers[index];
        const found = Object.entries(names)
          .filter(([, id]) => id in levels)
          .map(([key, id]) => `${levels[id]}:${key}`);

        expect(found.sort()).toEqual(expected);
      }
    );
  });
});
