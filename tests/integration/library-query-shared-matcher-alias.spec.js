/**
 * The alias family on the shared catalog matcher's flat-first path, against Postgres: which records it holds, where
 * they sort, and how the first page reserves room for them.
 *
 * Every query word here is made up, so that no other spec's records or variants answer these queries.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const JAZZ = 7;
const CD = 1;
const VINYL = 2;

// Artists, each under a name no query below matches, with their variants.
const ARTISTS = {
  names: ['Juana Molina Probe', []],
  // Exactly the query `qvzorb`, and exactly the punctuation-only query `~^~`.
  exact: ['Cat Power Probe', ['Qvzorb', '~^~']],
  mivlo: ['Jessica Pratt Trio Probe', ['Mivlo']],
  near: ['Jessica Pratt Probe', ['qvzorbs', 'wubzeks', 'hreffles', 'zindle vorpa']],
  stereolab: ['Stereolab Probe', ['qvzorbs']],
  track: ['Hermanos Gutiérrez Probe', []],
  trackExact: ['Nilüfer Yanya Probe', ['gribnak']],
  trackNear: ['Buck Meek Probe', ['gribnaks']],
  longTitle: ['Anne Gillis Probe', []],
};

// [key, artist, album, label, traits]. Albums are lettered so that the album sort is plain.
const RECORDS = [
  ['equal', 'names', 'Qvzorb'],
  ['word', 'names', 'Aa Qvzorb Nights'],
  ['start', 'names', 'Ab Qvzorbital'],
  ['inside', 'names', 'Ac Anqvzorb'],
  ['exactA', 'exact', 'Ba Moon'],
  ['exactB', 'exact', 'Bb Sun'],
  ['nearA', 'near', 'Ca Signs'],
  ['nearB', 'near', 'Cb Lovo)))', 'Drag City', { genre: JAZZ, format: VINYL, lost: true, bin: 'S' }],
  ['nearC', 'stereolab', 'Cc Loops', 'Duophonic'],
  // Twelve names against the three records of the `wubzeks` variant above.
  ...Array.from({ length: 12 }, (_, i) => [`n${i}`, 'names', `Wubzek ${String.fromCharCode(65 + i)}`]),
  ['only', 'names', 'Tmoxa'],
  ['mivloWord', 'names', 'Ad Mivlo Sessions'],
  ['mivloStart', 'names', 'Ae Mivlonic'],
  // Its own title starts with `mivlo`, and its artist has that exact variant.
  ['mivloBoth', 'mivlo', 'Bc Mivloish'],
  ['mivloOnly', 'mivlo', 'Bd Quiet'],
  ['cta', 'track', 'Da Compilation'],
  ['gribExact', 'trackExact', 'Db First'],
  ['gribNearA', 'trackNear', 'Dc Second'],
  ['gribNearB', 'trackNear', 'Dd Third'],
];

const NEAR = ['nearA', 'nearB', 'nearC'];
const NAMES_12 = Array.from({ length: 12 }, (_, i) => `n${i}`);

// [rule, params, expected record keys, total when it is not the number of keys]
const CASES = [
  [
    'exact variants sit between whole words and word starts',
    { q: 'qvzorb' },
    ['equal', 'word', 'exactA', 'exactB', 'start', 'inside', ...NEAR],
  ],
  [
    'a record matching by its own name and by an exact variant takes the better place, once',
    { q: 'mivlo' },
    ['mivloWord', 'mivloBoth', 'mivloOnly', 'mivloStart'],
  ],
  [
    'on a page of five the exact variants hold their places',
    { q: 'QVZORB', limit: 5 },
    ['equal', 'word', 'exactA', 'exactB', 'start'],
    9,
  ],
  [
    'under a column sort exact variants stay in the alias family',
    { q: 'qvzorb', sort: 'album' },
    ['word', 'equal', 'start', 'inside', 'exactA', 'exactB', ...NEAR],
  ],
  [
    'a descending sort keeps the families',
    { q: 'qvzorb', sort: 'album', order: 'desc' },
    ['equal', 'word', 'start', 'inside', 'nearC', 'nearB', 'nearA', 'exactB', 'exactA'],
  ],
  [
    'an excluded artist has a matching variant and does not appear',
    { q: 'qvzorb NOT stereolab', sort: 'album' },
    ['word', 'equal', 'start', 'inside', 'exactA', 'exactB', 'nearA', 'nearB'],
  ],
  [
    'an excluded short punctuated word bounds alias records too',
    { q: 'qvzorb NOT o)))', sort: 'album' },
    ['word', 'equal', 'start', 'inside', 'exactA', 'exactB', 'nearA', 'nearC'],
  ],
  ['a field term bounds alias records', { q: 'qvzorb label:duophonic' }, ['nearC']],
  ['a quoted term bounds alias records', { q: 'qvzorb "Duophonic"' }, ['nearC']],
  ['each OR branch has its own alias text', { q: 'tmoxa OR hreffle' }, ['only', 'nearA', 'nearB']],
  ['a genre bounds alias records', { q: 'hreffle', genres: ['Jazz'] }, ['nearB']],
  ['a format bounds alias records', { q: 'hreffle', formats: ['cd'] }, ['nearA']],
  ['a rotation bin bounds alias records', { q: 'hreffle', rotation_bins: ['S'] }, ['nearB']],
  ['the missing state bounds alias records', { q: 'hreffle', missing: false }, ['nearA']],
  ['reordered words are not exact', { q: 'vorpa zindle' }, ['nearA', 'nearB']],
  ['a query with no letter or digit finds an exact variant', { q: '~^~' }, ['exactA', 'exactB']],
  ['and finds it under a column sort', { q: '~^~', sort: 'album' }, ['exactA', 'exactB']],

  // The reserve: N is the name count and A the alias count.
  [
    'N below n - ka: every name, then every alias',
    { q: 'qvzorb', sort: 'album', limit: 10 },
    ['word', 'equal', 'start', 'inside', 'exactA', 'exactB', ...NEAR],
  ],
  ['A = 0', { q: 'tmoxa', limit: 10 }, ['only']],
  ['N = 0', { q: 'hreffle', limit: 10 }, ['nearA', 'nearB']],
  [
    'a full first page keeps one place in ten',
    { q: 'wubzek', sort: 'album', limit: 10 },
    [...NAMES_12.slice(0, 9), 'nearA'],
    14,
  ],
  [
    'then the other names and aliases',
    { q: 'wubzek', sort: 'album', limit: 10, page: 1 },
    [...NAMES_12.slice(9), 'nearB'],
    14,
  ],
  ['under ten, no place is kept', { q: 'wubzek', sort: 'album', limit: 9 }, NAMES_12.slice(0, 9), 14],
  [
    'and the aliases follow the last name',
    { q: 'wubzek', sort: 'album', limit: 9, page: 1 },
    [...NAMES_12.slice(9), 'nearA', 'nearB'],
    14,
  ],
  ['a page past the end', { q: 'wubzek', sort: 'album', limit: 9, page: 2 }, [], 14],

  // The fallbacks: `gribnak` is a track title on `cta` and a variant of two artists, and no name holds it.
  [
    'an alias-only answer still runs the fallbacks: exact, fallback, other aliases',
    { q: 'gribnak' },
    ['gribExact', 'cta', 'gribNearA', 'gribNearB'],
  ],
  ['their first page', { q: 'gribnak', limit: 2 }, ['gribExact', 'cta'], 4],
  ['their second page', { q: 'gribnak', limit: 2, page: 1 }, ['gribNearA', 'gribNearB'], 4],
  [
    'under a column sort the fallback rows lead the alias rows',
    { q: 'gribnak', sort: 'album' },
    ['cta', 'gribExact', 'gribNearA', 'gribNearB'],
  ],
  ['a name match stops the fallbacks', { q: 'tmoxa', limit: 20 }, ['only']],
];

const PAGED = ['qvzorb', 'wubzek', 'gribnak'].flatMap((q) =>
  ['relevance', 'album'].flatMap((sort) => [3, 4, 10].map((limit) => [q, sort, limit]))
);

describe('shared catalog matcher alias family', () => {
  const sql = getTestDb();
  const artistIds = {};
  const ids = {};
  let answers;
  let pages;
  let wholes;
  let off;

  const run = (input, env) =>
    runTsxDriver('tests/utils/run-shared-matcher-alias-search.ts', [JSON.stringify(input)], {
      marker: 'SEARCH_RESULT',
      timeoutMs: 180000,
      env: {
        CATALOG_SHARED_MATCHER_ENABLED: 'true',
        CATALOG_SEARCH_ALIAS_ENABLED: 'true',
        CATALOG_TRACK_SEARCH_CTA_ENABLED: 'true',
        CATALOG_TRACK_SEARCH_DISCOGS_ENABLED: 'false',
        ...env,
      },
    });

  const keys = (answer) => {
    const byId = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
    return answer.rows.map((row) => byId.get(row.id));
  };

  beforeAll(async () => {
    for (const [index, [key, [name, variants]]] of Object.entries(ARTISTS).entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
         VALUES ($1, $1, 'ZV') RETURNING id`,
        [name]
      );
      artistIds[key] = row.id;
      for (const genre of [ROCK, JAZZ]) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
           VALUES ($1, $2, $3)`,
          [row.id, genre, 1700 + index]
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
    for (const [index, [key, artist, album, label = null, traits = {}]] of RECORDS.entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".library
           (artist_id, genre_id, format_id, album_title, label, code_number, artist_name, date_lost)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [
          artistIds[artist],
          traits.genre ?? ROCK,
          traits.format ?? CD,
          album,
          label,
          300 + index,
          ARTISTS[artist][0],
          traits.lost ? '2021-01-01' : null,
        ]
      );
      ids[key] = row.id;
      if (traits.bin) {
        await sql.unsafe(`INSERT INTO "${SCHEMA}".rotation (album_id, rotation_bin) VALUES ($1, $2)`, [
          row.id,
          traits.bin,
        ]);
      }
    }
    // A track title for the fallbacks, and one on a name match's word that must never be reached.
    for (const title of ['gribnak', 'tmoxa']) {
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".compilation_track_artist (library_id, artist_name, track_title)
         VALUES ($1, 'Juana Molina', $2)`,
        [ids.cta, title]
      );
    }

    const queries = CASES.map(([, params]) => params);
    answers = run({ queries }).answers;
    pages = run({
      queries: PAGED.flatMap(([q, sort, limit]) =>
        Array.from({ length: Math.ceil(14 / limit) }, (_, page) => ({ q, sort, limit, page }))
      ),
    }).answers;
    wholes = run({ queries: PAGED.map(([q, sort, limit]) => ({ q, sort, limit: 100 })) }).answers;
    off = run({ queries: [{ q: 'qvzorb' }, { q: 'hreffle' }] }, { CATALOG_SEARCH_ALIAS_ENABLED: 'false' }).answers;
  }, 600000);

  afterAll(async () => {
    const albumIds = Object.values(ids);
    const artists = Object.values(artistIds);
    await sql`DELETE FROM ${sql(SCHEMA)}.compilation_track_artist WHERE library_id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.rotation WHERE album_id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artist_search_alias WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artists)}`;
  });

  test.each(CASES.map(([rule, params, expected, total], index) => [rule, params, expected, total, index]))(
    '%s: %j',
    (_rule, _params, expected, total, index) => {
      expect(keys(answers[index])).toEqual(expected);
      expect(answers[index].total).toBe(total ?? expected.length);
    }
  );

  test.each(PAGED.map(([q, sort, limit], index) => [q, sort, limit, index]))(
    '%j sort=%s limit=%i: the pages repeat and drop no record, under one total',
    (_q, _sort, limit, index) => {
      const start = PAGED.slice(0, index).reduce((sum, [, , size]) => sum + Math.ceil(14 / size), 0);
      const walked = pages.slice(start, start + Math.ceil(14 / limit));
      const rows = walked.flatMap(keys);

      expect(new Set(rows).size).toBe(rows.length);
      expect([...rows].sort()).toEqual(keys(wholes[index]).sort());
      expect(walked.map((page) => page.total)).toEqual(walked.map(() => rows.length));
    }
  );

  test('alias rows carry the variant that brought them in, and name matches carry none', () => {
    const { rows } = answers[0];

    expect(rows.map((row) => row.alias)).toEqual([
      null,
      null,
      'Qvzorb',
      'Qvzorb',
      null,
      null,
      'qvzorbs',
      'qvzorbs',
      'qvzorbs',
    ]);
  });

  test('a fallback row keeps its matched track', () => {
    const index = CASES.findIndex(([, params]) => params.q === 'gribnak');

    expect(answers[index].rows.map((row) => row.track)).toEqual([null, 'gribnak', null, null]);
  });

  test('with aliases off there are no alias records', () => {
    expect(keys(off[0])).toEqual(['equal', 'word', 'start', 'inside']);
    expect(off[1]).toEqual({ total: 0, rows: [] });
  });

  // [rule, page size, names, aliases, tracks, the first page's share of each, exact names (0 when left out)]
  const SHARES = [
    ['the worked case', 50, 10, 20, 30, [10, 20, 20]],
    ['names fill the page', 50, 100, 20, 30, [40, 5, 5]],
    ['a small alias count is not counted twice', 50, 100, 2, 30, [43, 2, 5]],
    ['N below n - ka', 50, 30, 20, 0, [30, 20, 0]],
    ['A = 0', 50, 100, 0, 0, [50, 0, 0]],
    ['n under 10', 9, 100, 5, 5, [9, 0, 0]],
    ['N = 0', 25, 0, 100, 100, [0, 23, 2]],
    ['empty', 50, 0, 0, 0, [0, 0, 0]],
    ['few exact names keep five and five', 50, 100, 20, 30, [40, 5, 5], 40],
    ['exact names come before the reserves', 50, 100, 20, 30, [44, 3, 3], 44],
    ['an odd place goes to aliases', 50, 100, 20, 30, [49, 1, 0], 49],
    ['with no alias, tracks take what is left', 50, 100, 0, 30, [47, 0, 3], 47],
    ['with no track, aliases take what is left', 50, 100, 20, 0, [47, 3, 0], 47],
    ['one track leaves the rest to aliases', 50, 100, 20, 1, [44, 5, 1], 44],
    ['more exact names than the page', 50, 100, 20, 30, [50, 0, 0], 60],
  ];

  // [rule, page size, names, aliases, other song matches, one-song matches, the shares of names, aliases, the other
  // songs and the one-song matches]
  const ONE_SONG_SHARES = [
    ['one-song matches take the places kept for songs', 50, 100, 20, 30, 10, [40, 5, 0, 5]],
    ['other songs take what one-song matches leave of them', 50, 100, 20, 30, 2, [40, 5, 3, 2]],
    ['places the names leave go to one-song matches first', 50, 10, 20, 30, 15, [10, 20, 5, 15]],
    ['one-song matches leave the alias places', 50, 10, 20, 30, 100, [10, 5, 0, 35]],
    ['with no song match, aliases keep their places', 50, 100, 20, 0, 0, [45, 5, 0, 0]],
  ];

  describe('first-page shares', () => {
    let shares;

    beforeAll(() => {
      shares = run({
        shares: [
          ...SHARES.map(([, ...row]) => [...row.slice(0, 4), row[5] ?? 0]),
          ...ONE_SONG_SHARES.map(([, pageSize, names, aliases, tracks, ones]) => [
            pageSize,
            names,
            aliases,
            tracks,
            0,
            ones,
          ]),
        ],
      }).shares;
    }, 200000);

    test.each(
      [...SHARES.map((row) => [row[0], row[5]]), ...ONE_SONG_SHARES.map((row) => [row[0], row[6]])].map(
        (row, index) => [...row, index]
      )
    )('%s: %j', (_rule, expected, index) => {
      expect(shares[index]).toEqual(expected);
    });
  });
});
