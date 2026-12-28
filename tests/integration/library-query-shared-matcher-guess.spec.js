/**
 * The closest-spelling guess beside song matches on the shared catalog matcher, against Postgres. With the track index
 * read, only a name match stops the guess: the page is then the one-song matches, the guesses, the records of another
 * name and the other song matches, each record once.
 *
 * Most query words here are made up, so that no other spec's records answer them or look like them. Results are read
 * through this spec's own records only.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const JAZZ = 7;
const CD = 1;
const EVERYTHING = 100000;

const many = (count, of) => Array.from({ length: count }, (_, i) => of(i, String(i).padStart(2, '0')));
const keysOf = (prefix, count) => many(count, (i) => `${prefix}${i}`);

// Each artist's name variants.
const ARTISTS = {
  // Filed without "The", or otherwise a small slip from what is typed.
  'Vimbrel Upsetters': [],
  Skrundle: [],
  'Morvint Grebbler': [],
  Vemberly: [],
  'Quibblet Sonics': [],
  'Quibblet Sonic': ['thee quibblet sonics'],
  'Grobbin Welt': [],
  'Plimsole Crabs': [],
  'Mubbles Krane': [],
  Zimblatts: [],
  Frimmels: [],
  Drubbins: [],
  // Artists whose records hold songs, or are found by another name.
  'Various Artists Guess': [],
  'Stereolab Guess': [],
  'Juana Molina Guess': [],
  'Jessica Pratt Guess': [],
  'Cat Power Guess': ['thee quibblet sonicz'],
  'Cat Power Krane': ['thee mubbles krane'],
  'Nilüfer Yanya Guess': ['the frimmels'],
  'Nilüfer Yanya Crabs': ['thee plimsole crabs'],
  'Hermanos Gutiérrez Guess': ['the drubbins'],
};

const record = (artist, key, album, titles = [], traits = {}) => [key, artist, album, { ...traits, titles }];

const VARIOUS = 'Various Artists Guess';
const JUANA = 'Juana Molina Guess';
const JESSICA = 'Jessica Pratt Guess';
const CAT = 'Cat Power Guess';
const NILUFER = 'Nilüfer Yanya Guess';

// [key, artist, album, traits]. Ties in plays go by id, which is this order.
const RECORDS = [
  // The issue's case: the artist is filed without "The", and another record's separate songs hold the words.
  record('Vimbrel Upsetters', 'vuSecond', 'Nights G'),
  record('Vimbrel Upsetters', 'vuFirst', 'Nights F', [], { plays: 2 }),
  record(JESSICA, 'vuSpread', 'Zz Spread', ['Ostinato, The', 'Vimbrel Rag', 'Upsetters Skank']),

  // The other kinds of slip: a note in brackets, a missing apostrophe and a one-letter misspelling.
  record('Skrundle', 'skr', 'Nights H'),
  record(JESSICA, 'skrSpread', 'Zz Skr', ['With You', 'Skrundle Dub']),
  record('Stereolab Guess', 'frunky', 'Lets Get Frunky'),
  record(JESSICA, 'frunkySpread', 'Zz Fru', ["Let's Dance", 'Get Up', 'Frunky Town']),
  record('Morvint Grebbler', 'morvint', 'Nights J'),
  record(JESSICA, 'morvintSpread', 'Zz Mor', ['Morvint Air', 'Grebler Dub']),

  // One word, so the song that brought a record in holds it.
  record('Vemberly', 'vemGuess', 'Nights K'),
  record('Vemberly', 'vemBoth', 'Vemberly Nights', ['Vemberli']),
  record(JUANA, 'vemOne', 'Zz Vem', ['Vemberli'], { plays: 5 }),

  // Every family, and a record in two of them.
  record('Quibblet Sonics', 'qsA', 'Nights C', [], { plays: 3 }),
  record('Quibblet Sonics', 'qsB', 'Nights A', [], { plays: 1 }),
  record('Quibblet Sonics', 'qsCredit', 'Nights D', ['Rag for The Road']),
  record('Quibblet Sonics', 'qsC', 'Nights B'),
  record('Quibblet Sonics', 'qsJazz', 'Nights E', [], { genre: JAZZ }),
  record(JUANA, 'quibOne', 'Zz One', ['The Quibblet Sonics Groove'], { plays: 5 }),
  record('Quibblet Sonic', 'quibAliasGuess', 'Nights L', [], { plays: 1 }),
  record('Stereolab Guess', 'quibSpreadGuess', 'Quiblet Sonics', ['The Ostinato', 'Quibblet Air', 'Sonics Dub']),
  record(CAT, 'quibAlias', 'Nights M'),
  record(VARIOUS, 'quibSpread', 'Zz Quib', ['The Ostinato', 'Quibblet Air', 'Sonics Dub']),

  // A name holds every word: no guess.
  record('Zimblatts', 'zimGuess', 'Nights N'),
  record(JESSICA, 'zimName', 'The Zimblatts Reunion'),
  record(VARIOUS, 'zimSpread', 'Zz Zim', ['The Ostinato', 'Zimblatts Dub']),

  // Another name that is exactly the typed text counts as a name.
  record(NILUFER, 'frimAlias', 'Nights P'),
  record('Frimmels', 'frimGuess', 'Nights Q'),
  record(VARIOUS, 'frimSpread', 'Zz Frim', ['The Ostinato', 'Frimmels Dub']),
  // With no song match the guess runs behind it, as it did.
  record('Hermanos Gutiérrez Guess', 'drubAlias', 'Nights R'),
  record('Drubbins', 'drubGuess', 'Nights S'),

  // More one-song matches than a small page, among them a record that is also a guess.
  record('Grobbin Welt', 'gwBoth', 'Nights T', ['Rag for The Road']),
  ...many(2, (i) => record('Grobbin Welt', `gwGuess${i}`, `Nights U${i}`)),
  ...many(8, (i) => record(JUANA, `gwOne${i}`, `Gw${i}`, ['The Grobbin Welt Groove'], { plays: 3 })),

  // Paging: 2 one-song, 6 guesses, 3 of another name and 4 spread records.
  ...many(2, (i) => record(JUANA, `pcOne${i}`, `Pa${i}`, ['The Plimsole Crabs'])),
  ...many(6, (i) => record('Plimsole Crabs', `pcGuess${i}`, `Pb${i}`)),
  ...many(3, (i) => record('Nilüfer Yanya Crabs', `pcAlias${i}`, `Pc${i}`)),
  ...many(4, (i) => record(VARIOUS, `pcSpread${i}`, `Pd${i}`, ['The Ostinato', 'Plimsole Air', 'Crabs Dub'])),

  // No one-song match: the places kept on the first page.
  ...many(10, (i) => record('Mubbles Krane', `mkGuess${i}`, `Ma${i}`)),
  ...many(2, (i) => record('Cat Power Krane', `mkAlias${i}`, `Mb${i}`)),
  ...many(3, (i) => record(VARIOUS, `mkSpread${i}`, `Mc${i}`, ['The Ostinato', 'Mubbles Air', 'Krane Dub'])),
];

const QUIB = 'The Quibblet Sonics';
const QUIB_GUESSES = ['qsA', 'qsB', 'qsC', 'qsJazz', 'quibAliasGuess', 'quibSpreadGuess'];
// What a query over those words holds when it gets no guess.
const QUIB_WITHOUT_GUESS = ['quibOne', 'qsCredit', 'quibAliasGuess', 'quibAlias', 'quibSpreadGuess', 'quibSpread'];

const PLIMSOLE = 'The Plimsole Crabs';
const MUBBLES = 'The Mubbles Krane';
const GROBBIN = 'The Grobbin Welt';

// [rule, params, expected record keys in order]
const CASES = [
  [
    'an artist filed without "The" is guessed ahead of a record whose separate songs hold the words',
    { q: 'The Vimbrel Upsetters' },
    ['vuFirst', 'vuSecond', 'vuSpread'],
  ],
  ['a note in brackets', { q: '(with) Skrundle' }, ['skr', 'skrSpread']],
  ['a missing apostrophe', { q: "Let's Get Frunky" }, ['frunky', 'frunkySpread']],
  ['a one-letter misspelling', { q: 'Morvint Grebler' }, ['morvint', 'morvintSpread']],
  ['with one word, the one-song matches stay ahead', { q: 'Vemberli' }, ['vemOne', 'vemBoth', 'vemGuess']],
  [
    'one-song matches, then guesses closest first, then other names, then other song matches',
    { q: QUIB },
    ['quibOne', 'qsCredit', ...QUIB_GUESSES, 'quibAlias', 'quibSpread'],
  ],
  [
    'a chosen sort orders within each group',
    { q: QUIB, sort: 'album' },
    [
      'qsCredit',
      'quibOne',
      'qsB',
      'qsC',
      'qsA',
      'qsJazz',
      'quibAliasGuess',
      'quibSpreadGuess',
      'quibAlias',
      'quibSpread',
    ],
  ],
  [
    'descending too',
    { q: QUIB, sort: 'album', order: 'desc' },
    [
      'quibOne',
      'qsCredit',
      'quibSpreadGuess',
      'quibAliasGuess',
      'qsJazz',
      'qsA',
      'qsC',
      'qsB',
      'quibAlias',
      'quibSpread',
    ],
  ],
  [
    'the filters bound the guesses',
    { q: QUIB, genres: ['Rock'] },
    ['quibOne', 'qsCredit', 'qsA', 'qsB', 'qsC', 'quibAliasGuess', 'quibSpreadGuess', 'quibAlias', 'quibSpread'],
  ],
  ['no guess for missing records', { q: QUIB, missing: true }, []],
  ['no guess for a quoted term', { q: `"${QUIB}"` }, ['quibOne']],
  ['no guess for a field term', { q: 'artist:quibblet The' }, ['qsCredit']],
  ['no guess with NOT', { q: `${QUIB} NOT zzzq` }, QUIB_WITHOUT_GUESS],
  ['no guess with OR', { q: `${QUIB} OR zzzq` }, QUIB_WITHOUT_GUESS],
  ['a name match stops the guess', { q: 'The Zimblatts' }, ['zimName', 'zimSpread']],
  ['another name that is exactly the typed text stops it too', { q: 'the frimmels' }, ['frimAlias', 'frimSpread']],
  ['with no song match the guess still runs behind such a name', { q: 'the drubbins' }, ['drubAlias', 'drubGuess']],
  ['and keeps its place under a column sort', { q: 'the drubbins', sort: 'album' }, ['drubGuess', 'drubAlias']],
  [
    'the places kept for another name and for songs stay, behind the guesses',
    { q: MUBBLES, sort: 'album', limit: 10 },
    [...keysOf('mkGuess', 8), 'mkAlias0', 'mkSpread0'],
  ],
  [
    'page two holds the rest of each group in the same order',
    { q: MUBBLES, sort: 'album', limit: 10, page: 1 },
    ['mkGuess8', 'mkGuess9', 'mkAlias1', 'mkSpread1', 'mkSpread2'],
  ],
  [
    'one-song matches take the song places first',
    { q: PLIMSOLE, sort: 'album', limit: 10 },
    [...keysOf('pcOne', 2), ...keysOf('pcGuess', 6), ...keysOf('pcAlias', 2)],
  ],
  [
    'page two with both song matches and guesses',
    { q: PLIMSOLE, sort: 'album', limit: 10, page: 1 },
    ['pcAlias2', ...keysOf('pcSpread', 4)],
  ],
  ['a page past the end is empty', { q: PLIMSOLE, limit: 10, page: 5 }, []],
];

const sizeOfFamily = (prefix, count) => keysOf(prefix, count);
// The records of each walked query, by family: one-song matches, guesses, other names, other song matches. The guess
// returns no more than the page holds, so its family depends on the page size.
const FAMILIES = {
  [PLIMSOLE]: (limit) => [
    sizeOfFamily('pcOne', 2),
    sizeOfFamily('pcGuess', Math.min(6, limit)),
    sizeOfFamily('pcAlias', 3),
    sizeOfFamily('pcSpread', 4),
  ],
  [MUBBLES]: (limit) => [
    [],
    sizeOfFamily('mkGuess', Math.min(10, limit)),
    sizeOfFamily('mkAlias', 2),
    sizeOfFamily('mkSpread', 3),
  ],
  // `gwBoth` holds the lowest id, so it is guessed at every page size, and it ranks last of the one-song matches.
  [GROBBIN]: () => [[...sizeOfFamily('gwOne', 8), 'gwBoth'], sizeOfFamily('gwGuess', 2), [], []],
};
const SIZES = [5, 9, 10, 20, 50];
const SORTS = ['relevance', 'artist', 'album', 'plays', 'date'];
const WALKS = Object.keys(FAMILIES).flatMap((q) => SORTS.flatMap((sort) => SIZES.map((limit) => [q, sort, limit])));
const pagesOf = ([q, , limit]) => Math.ceil(FAMILIES[q](limit).flat().length / limit);

// [page size, names, aliases, tracks, exact, one-song matches, guesses] and the places of the first four and of the
// guesses.
const SHARES = [
  [
    [10, 0, 2, 3, 0, 0, 10],
    [0, 1, 1, 0, 8],
  ],
  [
    [10, 0, 3, 4, 0, 2, 6],
    [0, 2, 0, 2, 6],
  ],
  [
    [10, 0, 0, 0, 0, 0, 4],
    [0, 0, 0, 0, 4],
  ],
  [
    [10, 0, 2, 0, 0, 20, 5],
    [0, 1, 0, 9, 0],
  ],
  [
    [50, 0, 40, 100, 0, 2, 50],
    [0, 5, 3, 2, 40],
  ],
  [
    [5, 0, 9, 9, 0, 1, 5],
    [0, 0, 0, 1, 4],
  ],
];

const CLASSIC = [
  'The Vimbrel Upsetters',
  QUIB,
  'The Zimblatts',
  'the frimmels',
  MUBBLES,
  PLIMSOLE,
  GROBBIN,
  '(with) Skrundle',
  'Vemberli',
];

const OFF = ['The Vimbrel Upsetters', QUIB, 'Vemberli'];

describe('shared catalog matcher closest-spelling guess beside song matches', () => {
  const sql = getTestDb();
  const artistIds = {};
  const ids = {};
  let answers;
  let shares;
  let walked;
  let classic;
  let off;

  const run = (input, env) =>
    runTsxDriver('tests/utils/run-shared-matcher-alias-search.ts', [JSON.stringify(input)], {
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
    });

  // This spec's records only, in the answer's order.
  const keys = (answer) => {
    const byId = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
    return answer.rows.map((row) => byId.get(row.id)).filter(Boolean);
  };
  const answerTo = (q) => answers[CASES.findIndex(([, query]) => query.q === q && Object.keys(query).length === 1)];

  beforeAll(async () => {
    for (const [index, [name, variants]] of Object.entries(ARTISTS).entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
         VALUES ($1, $1, 'QG') RETURNING id`,
        [name]
      );
      artistIds[name] = row.id;
      for (const genre of [ROCK, JAZZ]) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
           VALUES ($1, $2, $3)`,
          [row.id, genre, 2500 + index]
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
    for (const [index, [key, artist, album, traits]] of RECORDS.entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".library (artist_id, genre_id, format_id, album_title, code_number, artist_name)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [artistIds[artist], traits.genre ?? ROCK, CD, album, 900 + index, artist]
      );
      ids[key] = row.id;
      if (traits.titles.length > 0) {
        const tracks = traits.titles.map((title) => ({ title, position: null, artist_credits: [] }));
        await sql`INSERT INTO ${sql(SCHEMA)}.library_track_data (library_id, source, tracks, fingerprint)
          VALUES (${row.id}, 'compilation', ${sql.json(tracks)}, 'probe')`;
        // As `jobs/library-track-index` builds it, with a gap word between titles that is deleted from the vector.
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".library_track_index (library_id, search_doc)
           VALUES ($1, ts_delete(to_tsvector('simple', "${SCHEMA}".fold_artist_name($2)), 'xqzj'::text))`,
          [row.id, traits.titles.join(' xqzj ')]
        );
      }
      for (let play = 0; play < (traits.plays ?? 0); play++) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".flowsheet (album_id, entry_type, play_order, artist_name, album_title, track_title)
           VALUES ($1, 'track', $2, 'Juana Molina', 'probe', 'probe')`,
          [row.id, 9800 + play]
        );
      }
    }
    await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);

    const params = (query) => ({ limit: query.limit ?? EVERYTHING, ...query });
    ({ answers, shares } = run({
      queries: CASES.map(([, query]) => params(query)),
      shares: SHARES.map(([counts]) => counts),
    }));
    walked = run({
      queries: WALKS.flatMap((walk) => {
        const [q, sort, limit] = walk;
        return Array.from({ length: pagesOf(walk) }, (_, page) => ({ q, sort, limit, page }));
      }),
    }).answers;
    classic = run({
      queries: CLASSIC.flatMap((q) =>
        [10, 100].flatMap((limit) => [
          { q, limit },
          { q, limit, view: true },
        ])
      ),
    }).answers;
    off = run(
      { queries: OFF.map((q) => ({ q, limit: EVERYTHING })) },
      { CATALOG_TRACK_INDEX_MATCH_ENABLED: 'false' }
    ).answers;
  }, 600000);

  afterAll(async () => {
    const albumIds = Object.values(ids);
    const artists = Object.values(artistIds);
    await sql`DELETE FROM ${sql(SCHEMA)}.flowsheet WHERE album_id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artist_search_alias WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artists)}`;
    await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);
  });

  test.each(CASES.map(([rule, query, expected], index) => [rule, query, expected, index]))(
    '%s: %j',
    (_rule, _query, expected, index) => {
      expect(keys(answers[index])).toEqual(expected);
    }
  );

  test.each([
    ['The Vimbrel Upsetters', 3],
    [QUIB, 10],
    ['The Zimblatts', 2],
  ])('the total of %j counts each record once', (q, total) => {
    expect(answerTo(q).total).toBe(total);
  });

  test('a page past the end still counts the guesses', () => {
    expect(answers[CASES.findIndex(([, query]) => query.page === 5)].total).toBe(15);
  });

  test('a guess that another name also finds still says so, and one that songs hold keeps its tracks', () => {
    const rowOf = (key) => answerTo(QUIB).rows.find((row) => row.id === ids[key]);

    expect(rowOf('quibAliasGuess').alias).toBe('thee quibblet sonics');
    expect(rowOf('quibSpreadGuess').hints).not.toBeNull();
    expect(rowOf('qsA').hints).toBeNull();
    expect(rowOf('qsA').alias).toBeNull();
  });

  test.each(WALKS.map(([q, sort, limit], index) => [q, sort, limit, index]))(
    '%s sort=%s limit=%i: the pages repeat and drop no record, under one total',
    (q, _sort, limit, index) => {
      const families = FAMILIES[q](limit);
      const all = families.flat();
      const start = WALKS.slice(0, index).reduce((sum, walk) => sum + pagesOf(walk), 0);
      const pages = walked.slice(start, start + pagesOf(WALKS[index]));
      const rows = pages.flatMap(keys);

      expect([...rows].sort()).toEqual([...all].sort());
      expect(pages.map((page) => page.total)).toEqual(pages.map(() => all.length));
      // The first page's groups are in order, and after it each group's rest follows in order.
      const groups = rows.map((key) => families.findIndex((family) => family.includes(key)));
      for (const part of [groups.slice(0, limit), groups.slice(limit)]) {
        expect(part).toEqual([...part].sort());
      }
    }
  );

  test.each(SHARES.map(([counts, places], index) => [counts, places, index]))(
    'first-page places of %j are %j',
    (_counts, places, index) => {
      expect(shares[index]).toEqual(places);
    }
  );

  test.each(CLASSIC.flatMap((q) => [10, 100].map((limit) => [q, limit])).map((row, index) => [...row, index]))(
    'GET /library/ answers %j, limit %i, as GET /library/query does',
    (_q, _limit, index) => {
      const [modern, view] = classic.slice(index * 2, index * 2 + 2);

      expect(keys(view).length).toBeGreaterThan(0);
      expect(view.rows.map((row) => row.id)).toEqual(modern.rows.map((row) => row.id));
    }
  );

  test('with the track flag off, songs match nothing and the guess runs as it did', () => {
    const [vimbrel, quib, vemberli] = off;

    expect(keys(vimbrel)).toEqual(['vuFirst', 'vuSecond']);
    expect(keys(quib)).toEqual([
      'qsA',
      'qsB',
      'qsCredit',
      'qsC',
      'qsJazz',
      'quibAliasGuess',
      'quibSpreadGuess',
      'quibAlias',
    ]);
    expect(keys(vemberli)).toEqual(['vemGuess', 'vemBoth']);
  });
});
