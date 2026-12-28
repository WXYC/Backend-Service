/**
 * One-song matches on the shared catalog matcher, against Postgres: a record with one song (its title and credits)
 * holding every word its artist name and album title do not ranks behind the name matches and ahead of the alias
 * matches and of the song matches whose words are spread over several songs.
 *
 * Most query words here are made up, so that no other spec's records answer them. Results are read through this spec's
 * own records only.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const CD = 1;
const EVERYTHING = 100000;

// Each artist's name variants.
const ARTISTS = {
  'The Upsetters Onesong': [],
  'Various Artists Onesong': [],
  'Stereolab Onesong': [],
  'Juana Molina Onesong': [],
  'Jessica Pratt Onesong': ['jungle lyon'],
  'Cat Power Onesong': ['fribblex gronks'],
  'Nilüfer Yanya Onesong': ['plonk wibbles'],
  'Hermanos Gutiérrez Onesong': ['grelv skanks'],
  'Chuquimamani-Condori Onesong': ['brindle skerries'],
};

const many = (count, of) => Array.from({ length: count }, (_, i) => of(i, String(i).padStart(2, '0')));
const song = (title, ...artist_credits) => ({ title, position: null, artist_credits });
const record = (artist, key, album, titles = [], traits = {}) => [
  key,
  artist,
  album,
  { ...traits, tracks: titles.map((title) => (typeof title === 'string' ? song(title) : title)) },
];

const [UPSETTERS, VARIOUS, STEREOLAB, JUANA, JESSICA, CAT, NILUFER, HERMANOS, CHUQUI] = Object.keys(ARTISTS);

// A track list of `count` songs, the last of them holding the query's words.
const listOf = (count) => [...many(count - 1, (i) => `Ostinato ${i}`), 'Brindle Skerry'];

// A record whose stored track list is not the shape the job writes. Its index still holds the words.
const unreadable = (key, album, stored) => [key, VARIOUS, album, { tracks: [], stored, indexed: 'Vexil Krumb' }];
const badCredits = (artist_credits) => ({ title: 'Vexil Krumb', position: null, artist_credits });

// [key, artist, album, traits]. Ties in plays go by id, which is this order.
const RECORDS = [
  record(JESSICA, 'jungleAlias', 'Quiet Signs'),
  record(VARIOUS, 'jungleSpread', 'Zz Spread', ['Jungle Fever', 'Lion Heart'], { plays: 3 }),
  record(UPSETTERS, 'doubleSeven', 'Double Seven', ['Kentucky Skank', 'Jungle Lion', 'Cow Thief Skank']),

  // Whole words and word starts, on one song and spread.
  record(VARIOUS, 'vSpreadStart', 'Vd', ['Vrombek', 'Lioness'], { plays: 6 }),
  record(VARIOUS, 'vSpreadWhole', 'Vc', ['Vrombek', 'Lion'], { plays: 4 }),
  record(JUANA, 'vStart', 'Vb', ['Vrombek Lioness'], { plays: 2 }),
  record(JUANA, 'vWhole', 'Va', ['Vrombek Lion']),
  record(JUANA, 'vWholePlayed', 'Ve', ['Lion of Vrombek'], { plays: 1 }),

  // A title and a credit of one song, or of two.
  record(VARIOUS, 'zSpread', 'Za', [song('Zorvak', 'Stereolab'), song('Untitled', 'Juana Molina')], { plays: 5 }),
  record(VARIOUS, 'zCredit', 'Zb', [song('Zorvak Morning', 'Juana Molina'), song('Untitled', 'Stereolab')]),

  // Words the record's own names hold need not be on the song; a word only the label holds must be.
  record(STEREOLAB, 'qSpread', 'Dots Again', ['Quimbat', 'Morrow'], { plays: 5 }),
  record(STEREOLAB, 'qOne', 'Dots', ['Quimbat Morrow']),
  record(VARIOUS, 'qLabel', 'Qlabel', ['Dots', 'Quimbat Morrow'], { label: 'Dots' }),

  // An OR branch whose NOT term leaves a record out does not count its song.
  record(VARIOUS, 'mOtherBranch', 'Ma', ['Dorple Flane', 'Gronkle', 'Mlorb'], { plays: 9 }),
  record(JUANA, 'mFirstBranch', 'Mb', ['Dorple Flane']),
  record(JUANA, 'mSecondBranch', 'Mc', ['Gronkle Mlorb']),

  // An alias record that one song matches too.
  record(JUANA, 'fSong', 'Fa', ['Fribblex Gronk']),
  record(CAT, 'fBoth', 'Fb', ['Gronk Fribblex']),
  record(CAT, 'fAliasOnly', 'Fc'),
  record(CAT, 'fAliasSpread', 'Fd', ['Fribblex', 'Gronk']),
  record(VARIOUS, 'fSpread', 'Fe', ['Fribblex', 'Gronk']),

  // Names fill the page: 30 names, 2 one-song, 3 alias and 3 spread records.
  ...many(30, (i, n) => record(STEREOLAB, `pName${i}`, `Plonk Wibble ${n}`)),
  ...many(2, (i) => record(JUANA, `pOne${i}`, `Pa${i}`, ['Plonk Wibble'])),
  ...many(3, (i) => record(NILUFER, `pAlias${i}`, `Pb${i}`)),
  ...many(3, (i) => record(VARIOUS, `pSpread${i}`, `Pc${i}`, ['Plonk', 'Wibble'], { plays: 5 })),

  // More one-song matches than a small page, whole words and word starts, with the other song families behind them.
  ...many(6, (i) => record(VARIOUS, `gSpread${i}`, `Gs${i}`, ['Grelv', 'Skank'], { plays: 3 })),
  ...many(5, (i) => record(JUANA, `gStart${i}`, `Gb${i}`, ['Grelvan Skank'], { plays: 7 })),
  ...many(7, (i) => record(JUANA, `gWhole${i}`, `Ga${i}`, ['Grelv Skank'])),
  record(HERMANOS, 'gBoth', 'Gc', ['Skank Grelv']),
  record(HERMANOS, 'gAliasOnly', 'Gd'),
  record(HERMANOS, 'gAliasSpread', 'Ge', ['Grelv', 'Skank']),

  // Words of one or two letters and digits match whole words only. Each spread record holds its two words on two songs,
  // and also has a title holding both only inside a longer word or number.
  record(VARIOUS, 'sToSpread', 'Ha', ['Quorl To', 'Be Mine', 'Tobe Obtuse']),
  record(JUANA, 'sToOne', 'Hb', ['To Be Quorl']),
  record(VARIOUS, 'sStSpread', 'Ja', ['St Louis', 'Ti Amo', 'Last Tide']),
  record(JUANA, 'sStOne', 'Jb', ['St. Ti']),
  record(VARIOUS, 'sAccentSpread', 'La', ['Né Vu', 'Ti Amo', 'Anetie']),
  record(JUANA, 'sAccentOne', 'Lb', ['Né Ti']),
  record(VARIOUS, 'sDigitSpread', 'Ma', ['Zimbel', '3 Cheers', '13 Zimbel']),
  record(JUANA, 'sDigitOne', 'Mb', ['Zimbel 3']),
  // The text search reads `+2x` as the number `+2` and the word `x`, so a word can follow a digit directly.
  record(VARIOUS, 'sNumberSpread', 'Na', ['Frazzit', 'X Offender']),
  record(JUANA, 'sNumberOne', 'Nb', ['Frazzit +2x']),

  // No one-song match where the track list cannot be read, though a title in it holds both words.
  unreadable('kListObject', 'Ka', song('Vexil Krumb')),
  unreadable('kListText', 'Kb', 'Vexil Krumb'),
  unreadable('kCreditsNull', 'Kc', [badCredits(null)]),
  unreadable('kCreditsText', 'Kd', [badCredits('Stereolab')]),
  unreadable('kCreditsObject', 'Ke', [badCredits({ name: 'Stereolab' })]),
  unreadable('kCreditsNumber', 'Kf', [badCredits(7)]),
  unreadable('kBesideGood', 'Kg', [song('Vexil Krumb'), { ...badCredits(null), title: 'Untitled' }]),
  record(VARIOUS, 'kSpread', 'Kh', ['Vexil', 'Krumb']),
  record(JUANA, 'kOne', 'Ki', ['Vexil Krumb']),

  // A list of 200 songs is read for a one-song match, and one of 201 is not.
  record(JUANA, 'lShort', 'Ra', ['Brindle Skerry'], { plays: 1 }),
  record(VARIOUS, 'l200', 'Rb', listOf(200)),
  record(CHUQUI, 'lBoth201', 'Rc', listOf(201)),
  record(CHUQUI, 'lAliasOnly', 'Rd'),
  record(VARIOUS, 'l201', 'Re', listOf(201), { plays: 3 }),
  record(VARIOUS, 'lSpread', 'Rf', ['Brindle', 'Skerry'], { plays: 6 }),
  // The album holds one word, so the index alone settles that one song holds the other, however long the list.
  record(VARIOUS, 'lTitle201', 'Skerry Rg', listOf(201)),
];

const UNREADABLE = [
  'kListObject',
  'kListText',
  'kCreditsNull',
  'kCreditsText',
  'kCreditsObject',
  'kCreditsNumber',
  'kBesideGood',
];

const keysOf = (prefix, count) => many(count, (i) => `${prefix}${i}`);
const V_ONE = ['vWholePlayed', 'vWhole', 'vStart'];
const V_SPREAD = ['vSpreadWhole', 'vSpreadStart'];
const PLONK = [...keysOf('pName', 30), ...keysOf('pOne', 2), ...keysOf('pAlias', 3), ...keysOf('pSpread', 3)];
const GRELV = [
  ...keysOf('gWhole', 7),
  'gBoth',
  ...keysOf('gStart', 5),
  'gAliasOnly',
  'gAliasSpread',
  ...keysOf('gSpread', 6),
];

// [rule, params, expected record keys in order]
const CASES = [
  [
    'one song holding both words beats another name and a more played record with them on two songs',
    { q: 'jungle lion' },
    ['doubleSeven', 'jungleAlias', 'jungleSpread'],
  ],
  ['whole words first, then word starts, then the spread records', { q: 'vrombek lion' }, [...V_ONE, ...V_SPREAD]],
  [
    'a chosen sort orders within each group',
    { q: 'vrombek lion', sort: 'album' },
    ['vWhole', 'vWholePlayed', 'vStart', ...V_SPREAD],
  ],
  [
    'descending too',
    { q: 'vrombek lion', sort: 'album', order: 'desc' },
    ['vWholePlayed', 'vWhole', 'vStart', ...V_SPREAD],
  ],
  ['a credit and a title of one song', { q: 'zorvak molina' }, ['zCredit', 'zSpread']],
  [
    // No name holds all three words, so the artist's other records follow as closest-spelling guesses.
    "the artist's words need not be on the song",
    { q: 'stereolab quimbat morrow' },
    ['qOne', 'qSpread', ...keysOf('pName', 30)],
  ],
  ["nor the album's, but the label's must", { q: 'dots quimbat morrow' }, ['qOne', 'qSpread', 'qLabel']],
  [
    'a record matched by another name and by one song is a one-song match',
    { q: 'fribblex gronk', sort: 'album' },
    ['fSong', 'fBoth', 'fAliasOnly', 'fAliasSpread', 'fSpread'],
  ],
  [
    'every song match of one word is a one-song match',
    { q: 'fribblex', sort: 'album' },
    ['fSong', 'fBoth', 'fAliasSpread', 'fSpread', 'fAliasOnly'],
  ],
  [
    'a one-song match of either OR branch',
    { q: 'vrombek lion OR zorvak molina' },
    ['vWholePlayed', 'vWhole', 'zCredit', 'vStart', 'zSpread', ...V_SPREAD],
  ],
  [
    'only of a branch the record matches',
    { q: 'dorple flane NOT mlorb OR gronkle mlorb' },
    ['mFirstBranch', 'mSecondBranch', 'mOtherBranch'],
  ],
  ['a quoted term is on the same song as the bare words', { q: '"vrombek" lion' }, [...V_ONE, ...V_SPREAD]],
  ['so is a track: term', { q: 'track:vrombek lion' }, [...V_ONE, ...V_SPREAD]],
  [
    'names fill the page: one-song matches take the song places first, ten on the page',
    { q: 'plonk wibble', sort: 'album', limit: 10 },
    [...keysOf('pName', 8), 'pOne0', 'pAlias0'],
  ],
  [
    'twenty on the page',
    { q: 'plonk wibble', sort: 'album', limit: 20 },
    [...keysOf('pName', 16), 'pOne0', 'pOne1', 'pAlias0', 'pAlias1'],
  ],
  [
    'the place they leave goes to the spread records',
    { q: 'plonk wibble', sort: 'album', limit: 30 },
    [...keysOf('pName', 24), 'pOne0', 'pOne1', ...keysOf('pAlias', 3), 'pSpread0'],
  ],
  [
    'page two holds the rest of each group in the same order',
    { q: 'plonk wibble', sort: 'album', limit: 20, page: 1 },
    [...keysOf('pName', 30).slice(16), 'pAlias2', ...keysOf('pSpread', 3)],
  ],
  ['more one-song matches than the page', { q: 'grelv skank', sort: 'album', limit: 5 }, keysOf('gWhole', 5)],
  [
    'the next page goes from whole words to word starts',
    { q: 'grelv skank', sort: 'album', limit: 5, page: 1 },
    ['gWhole5', 'gWhole6', 'gBoth', 'gStart0', 'gStart1'],
  ],
  ['all in order', { q: 'grelv skank', sort: 'album' }, GRELV],

  ['two short words on one song', { q: 'to be', sort: 'album' }, ['sToOne', 'sToSpread']],
  ['inside longer words they are not on a song', { q: 'st ti', sort: 'album' }, ['sStOne', 'sStSpread']],
  ['a short word with an accent', { q: 'né ti', sort: 'album' }, ['sAccentOne', 'sAccentSpread']],
  ['a one-digit word', { q: 'zimbel 3', sort: 'album' }, ['sDigitOne', 'sDigitSpread']],
  ['a short word straight after a digit', { q: 'frazzit x', sort: 'album' }, ['sNumberOne', 'sNumberSpread']],

  [
    'a track list that cannot be read makes no one-song match and fails no search',
    { q: 'vexil krumb', sort: 'album' },
    ['kOne', ...UNREADABLE, 'kSpread'],
  ],
  [
    'with one word the index settles it, so no list is read to order them',
    { q: 'vexil', sort: 'album' },
    [...UNREADABLE, 'kSpread', 'kOne'],
  ],

  [
    'a record with 200 songs is a one-song match, and one with 201 keeps the place it had',
    { q: 'brindle skerry', sort: 'album' },
    ['lShort', 'l200', 'lTitle201', 'lBoth201', 'lAliasOnly', 'l201', 'lSpread'],
  ],
  [
    'under relevance too',
    { q: 'brindle skerry' },
    ['lShort', 'l200', 'lTitle201', 'lBoth201', 'lAliasOnly', 'lSpread', 'l201'],
  ],
  [
    'the long records page with the groups they stay in',
    { q: 'brindle skerry', sort: 'album', limit: 3, page: 1 },
    ['lBoth201', 'lAliasOnly', 'l201'],
  ],
  [
    'with one word no list is read, so its length does not matter',
    { q: 'brindle', sort: 'album' },
    ['lShort', 'l200', 'lBoth201', 'l201', 'lSpread', 'lTitle201', 'lAliasOnly'],
  ],
];

const TOTALS = { 'plonk wibble': PLONK.length, 'grelv skank': GRELV.length, 'brindle skerry': 7 };
const SIZES = [5, 9, 10, 20, 50];
const SORTS = ['relevance', 'artist', 'album', 'plays', 'date'];
const WALKS = ['plonk wibble', 'grelv skank'].flatMap((q) =>
  SORTS.flatMap((sort) => SIZES.map((limit) => [q, sort, limit]))
);
// The group a record of a walk is in: names, one-song matches, alias matches, spread matches.
const groupOf = (key) =>
  ['pName', /^(pOne|gWhole|gBoth|gStart)/, /^(pAlias|gAlias)/, /^(pSpread|gSpread)/].findIndex((of) => key.match(of));

const CLASSIC = [
  'jungle lion',
  'vrombek lion',
  'plonk wibble',
  'vrombek lion OR zorvak molina',
  'grelv skank',
  'brindle skerry',
];

describe('shared catalog matcher one-song matches', () => {
  const sql = getTestDb();
  const artistIds = {};
  const ids = {};
  let answers;
  let walked;
  let classic;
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
         VALUES ($1, $1, 'QS') RETURNING id`,
        [name]
      );
      artistIds[name] = row.id;
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES ($1, $2, $3)`,
        [row.id, ROCK, 2300 + index]
      );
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
        `INSERT INTO "${SCHEMA}".library (artist_id, genre_id, format_id, album_title, code_number, artist_name, label)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [artistIds[artist], ROCK, CD, album, 800 + index, artist, traits.label ?? null]
      );
      ids[key] = row.id;
      const stored = traits.stored ?? (traits.tracks.length > 0 ? traits.tracks : undefined);
      if (stored !== undefined) {
        await sql`INSERT INTO ${sql(SCHEMA)}.library_track_data (library_id, source, tracks, fingerprint)
          VALUES (${row.id}, 'compilation', ${sql.json(stored)}, 'probe')`;
        // As `jobs/library-track-index` builds it: accent folded, with a gap word between titles and credits that is
        // deleted from the vector.
        const pieces = traits.indexed
          ? [traits.indexed]
          : [...new Set(traits.tracks.flatMap((track) => [track.title, ...track.artist_credits]))];
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".library_track_index (library_id, search_doc)
           VALUES ($1, ts_delete(to_tsvector('simple', "${SCHEMA}".fold_artist_name($2)), 'xqzj'::text))`,
          [row.id, pieces.join(' xqzj ')]
        );
      }
      for (let play = 0; play < (traits.plays ?? 0); play++) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".flowsheet (album_id, entry_type, play_order, artist_name, album_title, track_title)
           VALUES ($1, 'track', $2, 'Juana Molina', 'probe', 'probe')`,
          [row.id, 9600 + play]
        );
      }
    }
    await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);

    const params = (query) => ({ limit: query.limit ?? EVERYTHING, ...query });
    answers = run(CASES.map(([, query]) => params(query)));
    walked = run(
      WALKS.flatMap(([q, sort, limit]) =>
        Array.from({ length: Math.ceil(TOTALS[q] / limit) }, (_, page) => ({ q, sort, limit, page }))
      )
    );
    classic = run(
      CLASSIC.flatMap((q) =>
        [10, 100].flatMap((limit) => [
          { q, limit },
          { q, limit, view: true },
        ])
      )
    );
    off = run(
      ['jungle lion', 'plonk wibble', 'fribblex gronk'].map((q) => ({ q, limit: EVERYTHING, sort: 'album' })),
      { CATALOG_TRACK_INDEX_MATCH_ENABLED: 'false' }
    );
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
    (_rule, query, expected, index) => {
      expect(keys(answers[index])).toEqual(expected);
      if (TOTALS[query.q]) {
        expect(answers[index].total).toBe(TOTALS[query.q]);
      }
    }
  );

  test('a track with unreadable credits still hints its title, and an unreadable list hints nothing', () => {
    const { rows } = answers[CASES.findIndex(([, query]) => query.q === 'vexil krumb')];
    const hintOf = (key) => rows.find((row) => row.id === ids[key]).hints;

    expect(hintOf('kCreditsText')).toEqual([expect.objectContaining({ title: 'Vexil Krumb', artist_credit: null })]);
    expect(hintOf('kListObject')).toBeNull();
  });

  test('a one-song match that another name also finds still says so', () => {
    const { rows } = answers[CASES.findIndex(([, query]) => query.q === 'fribblex gronk')];

    expect(rows.find((row) => row.id === ids.fBoth).alias).toBe('fribblex gronks');
    expect(rows.find((row) => row.id === ids.fSong).alias).toBeNull();
  });

  test.each(WALKS.map(([q, sort, limit], index) => [q, sort, limit, index]))(
    '%s sort=%s limit=%i: the pages repeat and drop no record, under one total',
    (q, _sort, limit, index) => {
      const all = q === 'plonk wibble' ? PLONK : GRELV;
      const start = WALKS.slice(0, index).reduce((sum, [of, , size]) => sum + Math.ceil(TOTALS[of] / size), 0);
      const pages = walked.slice(start, start + Math.ceil(all.length / limit));
      const rows = pages.flatMap(keys);

      expect([...rows].sort()).toEqual([...all].sort());
      expect(pages.map((page) => page.total)).toEqual(pages.map(() => all.length));
      // The first page's groups are in order, and after it each group's rest follows in order.
      const groups = rows.map(groupOf);
      for (const part of [groups.slice(0, limit), groups.slice(limit)]) {
        expect(part).toEqual([...part].sort());
      }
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

  test('with the track flag off, songs match nothing and order nothing', () => {
    const [jungle, plonk, fribblex] = off;

    expect(keys(jungle)).toEqual(['jungleAlias']);
    expect(keys(plonk)).toEqual([...keysOf('pName', 30), ...keysOf('pAlias', 3)]);
    expect(keys(fribblex)).toEqual(['fBoth', 'fAliasOnly', 'fAliasSpread']);
  });
});
