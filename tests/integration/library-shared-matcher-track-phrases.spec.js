/**
 * The shared catalog matcher's `track:` field and quoted terms in song titles, against Postgres, on both endpoints.
 * Records are read through this spec's own ids only, since some of the words are real ones.
 */
// The repo-wide `drizzle-orm` manual mock is auto-applied; the compiled bundle needs the real one.
jest.unmock('drizzle-orm');

const path = require('path');
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

// The job's own write, so that `search_doc` is what it builds.
const { writeTrackRows } = require(path.join(__dirname, '../../jobs/library-track-index/dist/query.cjs'));

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const CD = 1;

const song = (title, ...artist_credits) => ({ title, position: null, artist_credits });

// key: [artist, album, tracks]. A title under its own key is searched for exactly as stored.
const RECORDS = {
  upsetters: ['The Upsetters', 'Double Seven', [song('Kentucky Skank'), song('Jungle Lion'), song('Cow Thief Skank')]],
  apart: ['Cat Power', 'Zq Apart', [song('Jungle Fever'), song('Lion Heart')]],
  reversed: ['Jessica Pratt', 'Zq Reversed', [song('Lion Jungle')]],
  longer: ['Jessica Pratt', 'Zq Longer', [song('The Jungle Lion Returns')]],
  named: ['Jungle Lion', 'Zq Named', [song('Zqother')]],
  titled: ['Stereolab', 'Jungle Lion Sessions'],
  credit: ['Nilüfer Yanya', 'Zq Credit', [song('Zqsong', 'Juana Molina', 'Zqsecond Credit')]],
  accented: ['Stereolab', 'Zq Accented', [song('Zqbête Noire')]],
  apostrophe: ['Stereolab', 'Zq Apostrophe', [song("Zqrock 'n' Roll")]],
  dotted: ['Stereolab', 'Zq Dotted', [song('Zq D.O.A.')]],
  slash: ['Stereolab', 'Zq Slash', [song('Zq AC/DC Bag')]],
  spaced: ['Stereolab', 'Zq Spaced', [song('Zqsp AC DC')]],
  hyphen: ['Stereolab', 'Zq Hyphen', [song('Zqhy Rock-n-Roll')]],
  unhyphened: ['Stereolab', 'Zq Unhyphened', [song('Zqun Rock N Roll')]],
  half: ['Stereolab', 'Zq Half', [song('Zqhalf 8½')]],
  eight: ['Stereolab', 'Zq Eight', [song('Zqhalf 8 Miles')]],
  halfAlone: ['Stereolab', 'Zq Half Alone', [song('½')]],
  bangs: ['Stereolab', 'Zq Bangs', [song('!!!'), song('Zqplain')]],
  bangsCredit: ['Stereolab', 'Zq Bangs Credit', [song('Zqplain Two', '?!')]],
  marks: ['Stereolab', 'Zq Marks', [song('"Zqheroes"')]],
  tag: ['Stereolab', 'Zq Tag', [song('Zqlt <Zqtag> Song')]],
  ampersand: ['Stereolab', 'Zq Ampersand', [song('Zqampa & Zqampo')]],
  ampersandName: ['Zqnrock & Zqnroll', 'Zq Ampersand Name'],
  bangsName: ['!!!', 'Zq Louden'],
  angled: ['Stereolab', 'Zq Angled', [song('<Zqinterlude>')]],
  variantOne: ['Zqvariant Holder', 'Zq Variant One'],
  variantTwo: ['Zqvariant Holder', 'Zq Variant Two'],
  variantSong: ['Stereolab', 'Zq Variant Song', [song('Zeddie Lockjawz Davisz')]],
  // Found by the quoted words in a track only; and by the same words apart, in a name.
  retryTrack: ['Cat Power', 'Zq Retry Track', [song('Zqfiled Song'), song('Zqalpha Zqbeta')]],
  retryName: ['Zqalpha Zqfiled Zqbeta', 'Zq Retry Name'],
};

const UPSETTERS = ['upsetters'];
const SONG = ['upsetters', 'longer'];
const BOTH_WORDS = ['upsetters', 'apart', 'reversed', 'longer'];

// Values the text search reads nothing of. A quote mark opens a value that runs to the end, so it is typed last.
const UNREAD = [
  ['&', '&'],
  ['½', '½'],
  ['an apostrophe', "'"],
  ['a hyphen', '-'],
  ['an HTML entity', '&amp;'],
  ['a lone quote mark', '"'],
];

// Characters with no letter or digit that draw nothing on their own. The accent fold strips some of them entirely.
const INVISIBLE = [
  ['a combining acute', '\u0301'],
  ['two combining marks', '\u0300\u036f'],
  ['a voiced sound mark', '\u3099'],
  ['a Hebrew point', '\u05b0'],
  ['an enclosing keycap', '\u20e3'],
  ['a variation selector', '\ufe0f'],
  ['a zero-width space', '\u200b'],
  ['a zero-width joiner', '\u200d'],
  ['a word joiner', '\u2060'],
  ['a soft hyphen', '\u00ad'],
];

// [what, q, the records found, or null where only an answer is asked for]
const ANSWERED = INVISIBLE.flatMap(([what, mark]) => [
  [`${what} alone`, `track:${mark}`, []],
  [`${what} quoted`, `track:"${mark}"`, []],
  [`${what} beside words`, `track:zqampa track:zqampo track:${mark}`, ['ampersand']],
  [`${what} as a branch`, `track:zqampa OR track:${mark}`, ['ampersand']],
  [`${what} as a branch beside a bare word`, `zqampa OR track:${mark}`, ['ampersand']],
  [`NOT ${what} beside words`, `track:zqampa NOT track:${mark}`, ['ampersand']],
  [`NOT ${what} alone`, `NOT track:${mark}`, null],
  [`${what} as a bare word`, mark, null],
  [`${what} as a bare word beside words`, `zqampa ${mark}`, null],
]);

// [rule, q, the records found, in any order]
const CASES = [
  ['two words of a song', 'jungle lion', ['upsetters', 'apart', 'reversed', 'longer', 'named', 'titled']],
  // No name holds all three words, so the records spelled like them follow the song match as guesses.
  ['a song and its artist', 'jungle lion upsetters', [...UPSETTERS, 'named', 'titled']],
  ['track: a whole title or a part of one', 'track:"jungle lion"', SONG],
  ['track: words, on any tracks', 'track:jungle track:lion', BOTH_WORDS],
  ['track: alone', 'track:jungle', BOTH_WORDS],
  ['track: the start of a word', 'track:jung', BOTH_WORDS],
  ['track: never inside a word', 'track:ungle', []],
  ['track: with a bare word', 'track:lion upsetters', UPSETTERS],
  ['a quoted term in a name or a title', '"jungle lion"', ['upsetters', 'longer', 'named', 'titled']],
  ['the same words in another order', 'track:"lion jungle"', ['reversed']],
  ['a quoted term never crosses two titles', '"fever lion"', []],
  ['track: never crosses two titles', 'track:"fever lion"', []],
  ['nor a title and its credit', 'track:"zqsong juana"', []],
  ['nor two credits', '"molina zqsecond"', []],
  ['a quoted credit', '"juana molina"', ['credit']],
  ['track: a quoted credit', 'track:"juana molina"', ['credit']],
  ['NOT a quoted song', 'jungle NOT track:"jungle lion"', ['apart', 'reversed', 'named', 'titled']],
  ['NOT a quoted term excludes titles and names', 'jungle NOT "jungle lion"', ['apart', 'reversed']],
  ['NOT a track word keeps a record with no track rows', 'jungle NOT track:lion', ['named', 'titled']],
  ['track: beside artist:', 'track:lion artist:upsetters', UPSETTERS],
  ['track: beside album:', 'track:"jungle lion" album:double', UPSETTERS],
  ['OR with a track: term', 'artist:"jungle lion" OR track:"lion jungle"', ['named', 'reversed']],
  ['OR with a bare word', 'stereolab upsetters OR track:"lion jungle"', ['reversed']],
  ['an empty track: is no term', 'upsetters track:', UPSETTERS],
  ['an empty quoted track: is no term', 'upsetters track:""', UPSETTERS],
  ['accents folded', 'track:"zqbete noire"', ['accented']],
  ['an apostrophe for a space', 'track:"zqrock n roll"', ['apostrophe']],
  ['a curly apostrophe', 'track:"zqrock ’n’ roll"', ['apostrophe']],
  ['part of a title with dots', 'track:"d.o.a."', ['dotted']],
  ['dots are one word to the track index', 'track:"d o a"', []],
  ['part of a title with a slash', 'track:"ac/dc"', ['slash', 'spaced']],
  ['a slash typed for a space', 'track:"zqsp ac/dc"', ['spaced']],
  ['a slash filed is one word to the track index', 'track:"zq ac dc bag"', []],
  ['a hyphen typed for a space', 'track:"zqun rock-n-roll"', ['unhyphened']],
  ['a space typed for a hyphen', 'track:"rock n roll"', ['hyphen', 'unhyphened']],
  ['a space for a hyphen, not with a word before it', 'track:"zqhy rock n roll"', []],
  // The text search drops `½`, so a title of the digit alone is found too.
  ['a fraction is not read by the track index', 'track:"zqhalf 8½"', ['half', 'eight']],
  ['a title in angle brackets, quoted', '"<Zqinterlude>"', ['angled']],
  ['track: a title in angle brackets, quoted', 'track:"<Zqinterlude>"', ['angled']],
  ['NOT a title in angle brackets', 'zqinterlude NOT "<Zqinterlude>"', []],
  ['NOT track: a title in angle brackets, quoted', 'zqinterlude NOT track:"<Zqinterlude>"', []],
  ['a quoted value of punctuation reads names only', '"!!!"', ['bangsName']],
  ['track: a quoted value of punctuation has no name to read', 'track:"!!!"', []],
  ['a quoted mark between words, the words in a track', 'zqampa "&" zqampo', ['ampersand']],
  ['a quoted mark between words, the words in a name', 'zqnrock "&" zqnroll', ['ampersandName']],
  ...UNREAD.flatMap(([what, mark]) => [
    [`track: ${what} beside words is ignored`, `track:zqampa track:zqampo track:${mark}`, ['ampersand']],
    [`NOT track: ${what} excludes nothing`, `track:zqampa NOT track:${mark}`, ['ampersand']],
  ]),
  ['track: a mark between words, as the DJ site sends a row', 'track:Zqampa track:& track:Zqampo', ['ampersand']],
  ['track: a mark beside a bare word', 'zqampa track:&', ['ampersand']],
  ['track: a mark beside a field', 'track:& album:"zq ampersand"', ['ampersand', 'ampersandName']],
  ['a branch of a mark alone adds nothing', 'track:zqampa OR track:&', ['ampersand']],
  ['track: a mark alone finds nothing', 'track:&', []],
  ['track: marks alone find nothing', 'track:& track:-', []],
];

// Every title, typed exactly as stored. One with quote marks in it cannot be typed inside quote marks.
const TITLES = Object.entries(RECORDS).flatMap(([key, [, , tracks = []]]) =>
  tracks.filter((t) => !t.title.includes('"') && /[\p{L}0-9]/u.test(t.title)).map((t) => [t.title, key])
);
const AS_STORED = [
  ...TITLES.flatMap(([title, key]) => [
    ['track:', `track:"${title}"`, key],
    ['quoted', `"${title}"`, key],
  ]),
  ['bare words', '"Zqheroes"', 'marks'],
  ['bare words', 'Zq D.O.A.', 'dotted'],
];

const ENDPOINTS = {
  'GET /library': (q, n) => ({ path: '/library', query: { artist_name: q, album_title: q, n: String(n) } }),
  'GET /library/query': (q, limit) => ({ path: '/library/query', query: { q, limit: String(limit) } }),
};

// The answers whose order or hints are read: [name, q].
const NAMED = [
  ['ranked', '"jungle lion"'],
  ['bare beside quoted', 'jessica "jungle lion"'],
  ['bare beside track:', 'upsetters track:lion'],
  ['retry', 'zqfiled "zqalpha zqbeta"'],
  ['hint', 'track:"jungle lion"'],
  ['hint of a word', 'track:kentuck'],
  ['marks alone', 'track:&'],
  ['all of a marked row', 'track:zqampa track:& track:zqampo'],
];

// A name variant of the artist of `longer` and `reversed`: [q, the records its alias family holds].
const VARIANT = 'Zqvariantname';
const BY_VARIANT = [
  [`${VARIANT} track:"lion jungle"`, ['reversed']],
  [`${VARIANT} "lion jungle"`, ['reversed']],
  [`${VARIANT} NOT track:"lion jungle"`, ['longer']],
];

// A variant filed with quote marks: the second search finds its artist's two records, and the first only a song.
const QUOTED_VARIANT = 'Zeddie "Lockjawz" Davisz';
const VARIANT_PAGES = ['relevance', 'album'];

const PAGE_QUERIES = [
  { q: '"jungle lion"' },
  { q: 'track:jungle' },
  { q: 'upsetters OR track:jungle' },
  { q: '"jungle lion"', sort: 'album' },
  { q: 'track:jungle', sort: 'plays' },
];
const PAGES = [0, 1, 2, 3, 4, 5, 6, 7];

describe('shared catalog matcher, songs by phrase and track:', () => {
  const sql = getTestDb();
  const ids = {};
  const artistIds = {};
  const found = {};
  let off;
  let paged;
  let byVariant;
  let variantPages;
  let answered;

  const QUERIES = [...CASES.map(([, q]) => q), ...NAMED.map(([, q]) => q), ...AS_STORED.map(([, q]) => q)];

  const serve = (requests, env) =>
    runTsxDriver('tests/utils/run-catalog-http.ts', [JSON.stringify(requests)], {
      marker: 'HTTP_RESULT',
      timeoutMs: 240000,
      env: {
        CATALOG_SHARED_MATCHER_ENABLED: 'true',
        CATALOG_TRACK_INDEX_MATCH_ENABLED: 'true',
        AUTH_BYPASS: 'true',
        NODE_ENV: 'test',
        ...env,
      },
    });

  const ask = (requests, env) =>
    serve(requests, env).map(({ status, body }, i) => {
      if (status !== 200) {
        throw new Error(`${JSON.stringify(requests[i])}: ${status} ${JSON.stringify(body)}`);
      }
      return Array.isArray(body) ? { results: body } : body;
    });

  beforeAll(async () => {
    const byId = new Map();
    const tracked = [];
    for (const [index, [key, [artist, album, tracks]]] of Object.entries(RECORDS).entries()) {
      if (!artistIds[artist]) {
        const [row] = await sql.unsafe(
          `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
           VALUES ($1, $1, 'ZT') RETURNING id`,
          [artist]
        );
        artistIds[artist] = row.id;
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
           VALUES ($1, $2, $3)`,
          [row.id, ROCK, 2900 + index]
        );
      }
      const [record] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".library (artist_id, genre_id, format_id, code_number, artist_name, album_title)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [artistIds[artist], ROCK, CD, 700 + index, artist, album]
      );
      ids[key] = record.id;
      byId.set(record.id, key);
      if (tracks) tracked.push({ library_id: record.id, tracks });
    }
    await sql.unsafe(
      `INSERT INTO "${SCHEMA}".artist_search_alias (artist_id, variant, source, method, confidence, last_verified_at)
       VALUES ($1, $2, 'discogs_name_variation', 'name_variation', 0.9, now())`,
      [artistIds['Jessica Pratt'], VARIANT]
    );
    await sql.unsafe(
      `INSERT INTO "${SCHEMA}".artist_search_alias (artist_id, variant, source, method, confidence, last_verified_at)
       VALUES ($1, $2, 'discogs_name_variation', 'name_variation', 0.9, now())`,
      [artistIds['Zqvariant Holder'], QUOTED_VARIANT]
    );
    await writeTrackRows(
      tracked.map((row) => ({
        ...row,
        source: 'album_metadata',
        source_batch: null,
        discogs_release_id: null,
        fingerprint: String(row.library_id),
      })),
      []
    );

    const own = (answer) => ({
      ...answer,
      keys: answer.results.map((row) => byId.get(row.id)).filter(Boolean),
      hints: Object.fromEntries(
        answer.results.filter((row) => byId.has(row.id)).map((row) => [byId.get(row.id), row.matched_via])
      ),
    });
    const requests = Object.values(ENDPOINTS).flatMap((request) => QUERIES.map((q) => request(q, 100)));
    const answers = ask(requests).map(own);
    Object.keys(ENDPOINTS).forEach((endpoint, e) => {
      found[endpoint] = answers.slice(e * QUERIES.length, (e + 1) * QUERIES.length);
    });

    const pages = PAGE_QUERIES.flatMap((query) => [
      { path: '/library/query', query: { ...query, limit: '100' } },
      ...PAGES.map((page) => ({ path: '/library/query', query: { ...query, limit: '1', page: String(page) } })),
    ]);
    const walked = ask(pages);
    paged = PAGE_QUERIES.map((_, i) => walked.slice(i * (PAGES.length + 1), (i + 1) * (PAGES.length + 1)));

    byVariant = ask(
      BY_VARIANT.map(([q]) => ({ path: '/library/query', query: { q, limit: '100' } })),
      { CATALOG_SEARCH_ALIAS_ENABLED: 'true' }
    ).map(own);

    const variantWalk = ask(
      VARIANT_PAGES.flatMap((sort) =>
        PAGES.map((page) => ({
          path: '/library/query',
          query: { q: QUOTED_VARIANT, sort, limit: '1', page: String(page) },
        }))
      ),
      { CATALOG_SEARCH_ALIAS_ENABLED: 'true' }
    ).map(own);
    variantPages = VARIANT_PAGES.map((_, i) => variantWalk.slice(i * PAGES.length, (i + 1) * PAGES.length));

    // Their statuses are read by the tests, so that one failure does not fail every test here.
    answered = serve(Object.values(ENDPOINTS).flatMap((request) => ANSWERED.map(([, q]) => request(q, 100)))).map(
      ({ status, body }) => ({
        status,
        keys: status === 200 ? (Array.isArray(body) ? body : body.results).map((row) => byId.get(row.id)) : [],
      })
    );

    off = ask(
      ['track:jungle', '"jungle lion"'].map((q) => ({ path: '/library/query', query: { q, limit: '100' } })),
      { CATALOG_TRACK_INDEX_MATCH_ENABLED: 'false' }
    ).map(own);
  }, 600000);

  afterAll(async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.artist_search_alias WHERE artist_id IN ${sql(Object.values(artistIds))}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(Object.values(ids))}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(Object.values(artistIds))}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(Object.values(artistIds))}`;
  });

  describe.each(Object.keys(ENDPOINTS))('%s', (endpoint) => {
    const named = (name) => found[endpoint][CASES.length + NAMED.findIndex(([n]) => n === name)];

    test.each(CASES.map(([rule, q, expected], index) => [rule, q, expected, index]))(
      '%s: %j',
      (_rule, _q, expected, index) => {
        expect([...found[endpoint][index].keys].sort()).toEqual([...expected].sort());
      }
    );

    test.each(AS_STORED.map(([rule, q, key], index) => [rule, q, key, CASES.length + NAMED.length + index]))(
      'a title as stored, %s: %j',
      (_rule, _q, key, index) => {
        expect(found[endpoint][index].keys).toContain(key);
      }
    );

    test('names come before songs', () => {
      const { keys } = named('ranked');

      expect(keys.slice(0, 2).sort()).toEqual(['named', 'titled']);
      expect(keys.slice(2).sort()).toEqual(['longer', 'upsetters']);
    });

    test.each([
      ['bare beside quoted', 'longer'],
      ['bare beside track:', 'upsetters'],
    ])('%s: the song puts the record among the tracks, with its note', (name, key) => {
      expect(named(name).keys).toEqual([key]);
      expect(named(name).hints[key]).not.toBeUndefined();
    });

    test('a name found only by the second search is found', () => {
      expect(named('retry').keys).toEqual(['retryName', 'retryTrack']);
    });

    test.each([
      ['hint', 'upsetters', ['Jungle Lion']],
      ['hint of a word', 'upsetters', ['Kentucky Skank']],
      ['all of a marked row', 'ampersand', ['Zqampa & Zqampo']],
      ['ranked', 'longer', ['The Jungle Lion Returns']],
    ])('%s: the matched song', (name, key, titles) => {
      expect(named(name).hints[key].map((hint) => hint.title)).toEqual(titles);
    });

    test('a query of nothing but an unread track: word is answered with nothing, not the whole catalog', () => {
      expect(named('marks alone').results).toEqual([]);
    });

    test('a name match has no matched song', () => {
      expect(named('ranked').hints.named).toBeUndefined();
    });
  });

  describe.each(Object.keys(ENDPOINTS))('%s, a track: term of invisible characters', (endpoint) => {
    test.each(ANSWERED.map(([what, q, expected], index) => [what, q, expected, index]))(
      '%s: %j',
      (_what, _q, expected, index) => {
        const { status, keys } = answered[Object.keys(ENDPOINTS).indexOf(endpoint) * ANSWERED.length + index];

        expect(status).toBe(200);
        if (expected) {
          expect(keys.filter(Boolean)).toEqual(expected);
        }
      }
    );
  });

  test.each(BY_VARIANT.map(([q, expected], i) => [q, expected, i]))(
    "a variant's records pass the song terms: %j",
    (_q, expected, i) => {
      expect(byVariant[i].keys).toEqual(expected);
    }
  );

  test.each(PAGE_QUERIES.map((query, i) => [query, i]))(
    '%j: the pages repeat and drop no record, under one total',
    (_query, i) => {
      const [whole, ...pages] = paged[i];
      const rows = pages.flatMap((page) => page.results.map((row) => row.id));

      expect(whole.total).toBeLessThanOrEqual(PAGES.length);
      expect(rows).toHaveLength(whole.total);
      expect(rows.sort()).toEqual(whole.results.map((row) => row.id).sort());
      expect(pages.slice(0, whole.total).map((page) => page.total)).toEqual(Array(whole.total).fill(whole.total));
    }
  );

  test.each(VARIANT_PAGES.map((sort, i) => [sort, i]))(
    'sort=%s: one total on every page when a variant answers the second search',
    (_sort, i) => {
      const pages = variantPages[i];
      const { total } = pages[0];

      expect(pages.map((page) => page.total)).toEqual(pages.map(() => total));
      expect(pages.flatMap((page) => page.keys)).toEqual(expect.arrayContaining(['variantOne', 'variantTwo']));
      expect(pages.flatMap((page) => page.results)).toHaveLength(total);
    }
  );

  test('with the track flag off, track: is a word of the names and quotes read names only', () => {
    // `track:jungle` matches no name, so the closest spelling answers: names, never songs.
    expect(off[0].keys.filter((key) => BOTH_WORDS.includes(key))).toEqual([]);
    expect([...off[1].keys].sort()).toEqual(['named', 'titled']);
  });
});
