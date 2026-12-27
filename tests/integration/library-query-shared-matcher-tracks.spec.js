/**
 * The track levels of the shared catalog matcher (CATALOG_TRACK_INDEX_MATCH_ENABLED), against Postgres: which records
 * a track title brings in, at which level, and where the song matches sit across pages. A query of one word puts it on
 * one song of every song match, so each is a one-song match, ahead of the alias records
 * (`library-query-shared-matcher-one-song.spec.js` covers queries of more words).
 *
 * Most query words here are made up, so that no other spec's records answer them. The acceptance queries use real
 * words, and are read through this spec's own records only.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const JAZZ = 7;
const UNFILED_GENRE = 6; // no probe artist holds a membership here
const CD = 1;
const VINYL = 2;
// Above the table's size, so that no other spec's rows can push one of these off a page.
const EVERYTHING = 100000;

// Each artist's name variants.
const ARTISTS = {
  'Dr. John': [],
  'Duke Ellington & John Coltrane': [],
  'The Orb': [],
  'The Upsetters': [],
  'Keith Hudson Probe': [],
  'Stereolab Probe': [],
  'Various Artists Probe': [],
  'Juana Molina Probe': [],
  // Similar to `wobblex`, `fribblex` and `gribbon`, and exactly `plonkit`.
  'Cat Power Probe': ['wobblexs'],
  'Jessica Pratt Probe': ['fribblexs'],
  'Hermanos Gutiérrez Probe': ['plonkit'],
  'Nilüfer Yanya Probe': ['gribbonx'],
};

const many = (count, of) => Array.from({ length: count }, (_, i) => of(i, String(i).padStart(2, '0')));
const track = (artist, key, album, title, traits = {}) => [key, artist, album, { tracks: title, ...traits }];

// [key, artist, album, traits]
const RECORDS = [
  ['mood', 'Dr. John', 'In a Sentimental Mood'],
  track('Duke Ellington & John Coltrane', 'ellington', 'Ellington and Coltrane', 'In a Sentimental Mood Big Nick'),
  track('The Orb', 'uforb', 'U.F.Orb', 'O.O.B.E. Towers of Dub Blue Room'),
  track('The Upsetters', 'doubleSeven', 'Double Seven', 'Kentucky Skank Jungle Lion Cow Thief Skank'),
  ['dynamite', 'Keith Hudson Probe', '200% Dynamite'],
  track('Stereolab Probe', 'path', 'Zz First', 'Path to Zorvak'),
  track('Stereolab Probe', 'towers', 'Zz Second', 'Zorvak Towers'),
  track('Various Artists Probe', 'compilation', 'Zz Compiled', 'Cat Power Vrombek'),
  ['orName', 'Juana Molina Probe', 'Qxname'],
  track('Juana Molina Probe', 'orTrack', 'Zz Other', 'Qxtrack'),
  track('Stereolab Probe', 'nameAndTrack', 'Zz Qxboth', 'Qxboth Reprise'),
  ['liveNone', 'Stereolab Probe', 'Gronk Studio'],
  track('Stereolab Probe', 'liveTrack', 'Gronk Sessions', 'Grelv at the Station'),

  // Filters and genre membership bound track rows: every one of these holds `splonge` in its tracks only.
  track('Juana Molina Probe', 'plain', 'Fa', 'Splonge'),
  track('Juana Molina Probe', 'jazz', 'Fb', 'Splonge', { genre: JAZZ, format: VINYL, bin: 'S' }),
  track('Juana Molina Probe', 'lost', 'Fc', 'Splonge', { lost: true, onStreaming: true }),
  track('Juana Molina Probe', 'unfiled', 'Fd', 'Splonge', { genre: UNFILED_GENRE }),

  // A short word scanned only among the records of a longer word that matches in tracks alone.
  track('Stereolab Probe', 'sunnInside', 'Vrimbo)))', 'Zimbrat'),
  track('Stereolab Probe', 'sunnOutside', 'Vrimbo', 'Zimbrat'),

  // A track match that a variant brings in too: an alias match, which still stops the fallbacks.
  track('Nilüfer Yanya Probe', 'aliasAndTrack', 'Zz Both', 'Gribbon'),

  // Order within the track family: a whole word ahead of a word start, then plays.
  track('Juana Molina Probe', 'start', 'Ga', 'Brontides'),
  track('Juana Molina Probe', 'wholeQuiet', 'Gb', 'Bronti'),
  track('Juana Molina Probe', 'wholePlayed', 'Gc', 'Bronti', { plays: 2 }),

  // The worked case: 10 names, 20 aliases, 30 tracks.
  ...many(10, (i, n) => [`wName${i}`, 'Stereolab Probe', `Wobblex ${n}`]),
  ...many(20, (i, n) => [`wAlias${i}`, 'Cat Power Probe', `Wa ${n}`]),
  ...many(30, (i, n) => track('Juana Molina Probe', `wTrack${i}`, `Wt ${n}`, 'Wobblex')),

  // 30 names, 3 aliases (one also a track match), 4 tracks.
  ...many(30, (i, n) => [`fName${i}`, 'Stereolab Probe', `Fribblex ${n}`]),
  ['fAlias0', 'Jessica Pratt Probe', 'Ha'],
  track('Jessica Pratt Probe', 'fAliasTrack', 'Hb', 'Fribblex'),
  ['fAlias2', 'Jessica Pratt Probe', 'Hc'],
  ...many(4, (i, n) => track('Juana Molina Probe', `fTrack${i}`, `Ft ${n}`, 'Fribblex')),

  // Twelve names against two track records, so fewer tracks than the reserve of a page of fifty.
  ...many(12, (i, n) => [`qName${i}`, 'Stereolab Probe', `Quimbat ${n}`]),
  ...many(2, (i, n) => track('Juana Molina Probe', `qTrack${i}`, `Qt ${n}`, 'Quimbat')),

  // An exact variant that is also a track match, beside a track match of another artist.
  track('Hermanos Gutiérrez Probe', 'exactTrack', 'Ia', 'Plonkit'),
  ['exactOnly', 'Hermanos Gutiérrez Probe', 'Ib'],
  ['exactName', 'Juana Molina Probe', 'Plonkit'],
  ['exactStart', 'Juana Molina Probe', 'Plonkitty'],
  track('Juana Molina Probe', 'trackOnly', 'Ic', 'Plonkit'),
];

const keysOf = (prefix, count) => many(count, (i) => `${prefix}${i}`);
const FRIBBLE = [...keysOf('fName', 30), 'fAlias0', 'fAliasTrack', 'fAlias2', ...keysOf('fTrack', 4)];

// [rule, params, expected record keys in order]
const CASES = [
  ['a name beats a track', { q: 'In a Sentimental Mood' }, ['mood', 'ellington']],
  ['words split across a name and a track', { q: 'Orb Towers' }, ['uforb']],
  ['a track title', { q: 'jungle lion' }, ['doubleSeven']],
  ['a track title and its artist', { q: 'jungle lion upsetters' }, ['doubleSeven']],
  ['a two-letter word matches a whole track word', { q: 'zorvak to' }, ['path']],
  ['a three-letter word matches a track word start', { q: 'zorvak tow' }, ['towers']],
  ['NOT reads tracks', { q: 'gronk NOT grelv' }, ['liveNone']],
  // The page shows a record once however often it was counted, so the total is what tells.
  ['a word in both the title and a track is one name match', { q: 'qxboth', limit: 50 }, ['nameAndTrack']],
  ['one OR branch on a name, one on a track', { q: 'qxname OR qxtrack', sort: 'album' }, ['orName', 'orTrack']],
  ['the genre membership bounds tracks', { q: 'splonge', sort: 'album' }, ['plain', 'jazz', 'lost']],
  ['a genre filter', { q: 'splonge', genres: ['Jazz'] }, ['jazz']],
  ['a format filter', { q: 'splonge', formats: ['vinyl'] }, ['jazz']],
  ['a rotation filter', { q: 'splonge', rotation_bins: ['S'] }, ['jazz']],
  ['the missing filter', { q: 'splonge', missing: true }, ['lost']],
  ['the streaming filter', { q: 'splonge', on_streaming: true }, ['lost']],
  ['a short word beside a word found in tracks', { q: 'zimbrat o)))' }, ['sunnInside']],
  ['an alias record that a track also matches', { q: 'gribbon' }, ['aliasAndTrack']],
  ['within the track family: level, plays, id', { q: 'bronti' }, ['wholePlayed', 'wholeQuiet', 'start']],
  ['a column sort orders within a level', { q: 'bronti', sort: 'album' }, ['wholeQuiet', 'wholePlayed', 'start']],
  ['descending too', { q: 'bronti', sort: 'album', order: 'desc' }, ['wholePlayed', 'wholeQuiet', 'start']],
  [
    'an exact variant counts with the names, and a track match of it with them',
    { q: 'plonkit' },
    ['exactName', 'exactTrack', 'exactOnly', 'exactStart', 'trackOnly'],
  ],
  [
    'under a column sort its track match is a one-song match, ahead of the alias records',
    { q: 'plonkit', sort: 'album' },
    ['exactName', 'exactStart', 'exactTrack', 'trackOnly', 'exactOnly'],
  ],
  [
    'the worked case: page one',
    { q: 'wobblex', sort: 'album', limit: 50 },
    [...keysOf('wName', 10), ...keysOf('wTrack', 30), ...keysOf('wAlias', 10)],
  ],
  ['the worked case: page two', { q: 'wobblex', sort: 'album', limit: 50, page: 1 }, keysOf('wAlias', 20).slice(10)],
  [
    'names fill the page but for one place in ten each',
    { q: 'fribblex', sort: 'album', limit: 10 },
    [...keysOf('fName', 8), 'fTrack0', 'fAlias0'],
  ],
  [
    'two places in ten of twenty-five',
    { q: 'fribblex', sort: 'album', limit: 25 },
    [...keysOf('fName', 21), 'fTrack0', 'fTrack1', 'fAlias0', 'fAlias2'],
  ],
  ['under ten, no place is kept', { q: 'fribblex', sort: 'album', limit: 9 }, keysOf('fName', 9)],
  [
    'fewer tracks than the reserve keep only as many places',
    { q: 'quimbat', sort: 'album', limit: 30 },
    [...keysOf('qName', 12), ...keysOf('qTrack', 2)],
  ],
];
const TOTALS = {
  qxboth: 1,
  wobblex: 60,
  fribblex: FRIBBLE.length,
};

const SIZES = [5, 9, 10, 25, 50];
const SORTS = ['relevance', 'artist', 'album', 'plays', 'date'];
const WALKS = SORTS.flatMap((sort) => SIZES.map((limit) => [sort, limit]));

describe('shared catalog matcher track levels', () => {
  const sql = getTestDb();
  const artistIds = {};
  const ids = {};
  let answers;
  let walked;
  let off;

  const run = (queries, env) =>
    runTsxDriver('tests/utils/run-shared-matcher-alias-search.ts', [JSON.stringify({ queries })], {
      marker: 'SEARCH_RESULT',
      timeoutMs: 240000,
      env: {
        CATALOG_SHARED_MATCHER_ENABLED: 'true',
        CATALOG_SEARCH_ALIAS_ENABLED: 'true',
        CATALOG_TRACK_INDEX_MATCH_ENABLED: 'true',
        CATALOG_TRACK_SEARCH_CTA_ENABLED: 'true',
        CATALOG_TRACK_SEARCH_DISCOGS_ENABLED: 'false',
        ...env,
      },
    }).answers;

  // This spec's records only, in the answer's order.
  const keys = (answer) => {
    const byId = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
    return answer.rows.map((row) => byId.get(row.id)).filter(Boolean);
  };

  beforeAll(async () => {
    for (const [index, [name, variants]] of Object.entries(ARTISTS).entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
         VALUES ($1, $1, 'ZK') RETURNING id`,
        [name]
      );
      artistIds[name] = row.id;
      for (const genre of [ROCK, JAZZ]) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
           VALUES ($1, $2, $3)`,
          [row.id, genre, 1900 + index]
        );
      }
      for (const variant of variants) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".artist_search_alias
             (artist_id, source, variant, method, confidence, last_verified_at)
           VALUES ($1, 'discogs_name_variation', $2, 'probe', 1, now())`,
          [row.id, variant]
        );
      }
    }
    for (const [index, [key, artist, album, traits = {}]] of RECORDS.entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".library
           (artist_id, genre_id, format_id, album_title, code_number, artist_name, date_lost, on_streaming)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [
          artistIds[artist],
          traits.genre ?? ROCK,
          traits.format ?? CD,
          album,
          500 + index,
          artist,
          traits.lost ? '2021-01-01' : null,
          traits.onStreaming ?? null,
        ]
      );
      ids[key] = row.id;
      if (traits.tracks) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".library_track_index (library_id, search_doc)
           VALUES ($1, to_tsvector('simple', $2))`,
          [row.id, traits.tracks]
        );
      }
      if (traits.bin) {
        await sql.unsafe(`INSERT INTO "${SCHEMA}".rotation (album_id, rotation_bin) VALUES ($1, $2)`, [
          row.id,
          traits.bin,
        ]);
      }
      for (let play = 0; play < (traits.plays ?? 0); play++) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".flowsheet (album_id, entry_type, play_order, artist_name, album_title, track_title)
           VALUES ($1, 'track', $2, 'Juana Molina', 'probe', 'probe')`,
          [row.id, 9400 + play]
        );
      }
    }
    await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);
    // A compilation credit the fallbacks would return for `splonge`, on a record the track index does not hold it for.
    await sql.unsafe(
      `INSERT INTO "${SCHEMA}".compilation_track_artist (library_id, artist_name, track_title)
       VALUES ($1, 'Juana Molina', 'splonge'), ($1, 'Juana Molina', 'gribbon')`,
      [ids.mood]
    );

    const params = (query) => ({ limit: query.limit ?? EVERYTHING, ...query });
    answers = run(CASES.map(([, query]) => params(query)));
    walked = run(
      WALKS.flatMap(([sort, limit]) =>
        Array.from({ length: Math.ceil(FRIBBLE.length / limit) }, (_, page) => ({ q: 'fribblex', sort, limit, page }))
      )
    );
    off = run([{ q: 'Towers Dub' }, { q: 'splonge' }, { q: 'gronk NOT grelv', limit: EVERYTHING }], {
      CATALOG_TRACK_INDEX_MATCH_ENABLED: 'false',
    });
  }, 600000);

  afterAll(async () => {
    const albumIds = Object.values(ids);
    const artists = Object.values(artistIds);
    await sql`DELETE FROM ${sql(SCHEMA)}.compilation_track_artist WHERE library_id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.flowsheet WHERE album_id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.rotation WHERE album_id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artist_search_alias WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artists)}`;
    await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);
  });

  test.each(CASES.map(([rule, query, expected], index) => [rule, query, expected, index]))(
    '%s: %j',
    (_rule, query, expected, index) => {
      expect(keys(answers[index])).toEqual(expected);
      if (query.limit) {
        expect(answers[index].total).toBe(TOTALS[query.q] ?? 14);
      }
    }
  );

  test('a record matched by a track credit keeps its filed artist', () => {
    const index = CASES.findIndex(([, query]) => query.q === 'zorvak to');

    expect(answers[index].rows.map((row) => row.artist)).toEqual(['Stereolab Probe']);
    const credit = run([{ q: 'vrombek' }])[0];
    expect(credit.rows.map((row) => [row.id, row.artist])).toEqual([[ids.compilation, 'Various Artists Probe']]);
  }, 200000);

  test('a track match stops the fallbacks', () => {
    const index = CASES.findIndex(([, query]) => query.q === 'splonge');

    expect(keys(answers[index])).not.toContain('mood');
  });

  test('only an alias record found by a variant carries it', () => {
    const index = CASES.findIndex(([rule]) => rule === 'two places in ten of twenty-five');
    const variants = answers[index].rows.filter((row) => row.alias).map((row) => row.id);

    expect(variants).toEqual([ids.fAlias0, ids.fAlias2]);
  });

  test.each(WALKS.map(([sort, limit], index) => [sort, limit, index]))(
    'sort=%s limit=%i: the pages repeat and drop no record, under one total',
    (_sort, limit, index) => {
      const start = WALKS.slice(0, index).reduce((sum, [, size]) => sum + Math.ceil(FRIBBLE.length / size), 0);
      const pages = walked.slice(start, start + Math.ceil(FRIBBLE.length / limit));
      const rows = pages.flatMap(keys);
      const families = rows.map((key) => key.replace(/\d+$/, '').replace('AliasTrack', 'Track'));
      const reserve = Math.floor(limit / 10);
      const first = families.slice(0, limit);

      expect([...rows].sort()).toEqual([...FRIBBLE].sort());
      expect(pages.map((page) => page.total)).toEqual(pages.map(() => FRIBBLE.length));
      if (limit < FRIBBLE.length) {
        expect(first.filter((family) => family === 'fTrack')).toHaveLength(Math.min(reserve, 5));
      }
      // Within a page the families are in order, and after the first page each is contiguous.
      const order = ['fName', 'fTrack', 'fAlias'];
      for (const part of [first, families.slice(limit)]) {
        expect(part).toEqual([...part].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
      }
    }
  );

  test('with the track flag off, tracks match nothing', () => {
    const [towers, splonge, not] = off;

    expect(keys(towers)).toEqual([]);
    // Found by the fallback's compilation credit instead.
    expect(keys(splonge)).toEqual(['mood']);
    expect(keys(not).sort()).toEqual(['liveNone', 'liveTrack']);
  });
});
