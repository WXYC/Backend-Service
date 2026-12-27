/**
 * Accents in the shared catalog matcher's names, against Postgres: an artist name, album title, label or alternate
 * artist name matches whichever spelling is typed and whichever is filed, on both searches, with song matching off and
 * on. The words are prefixed with `zn` so that no other spec's records answer them.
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

const decomposed = (text) => text.normalize('NFD');

// key: { artist, album, label, alt }
const RECORDS = {
  plainArtist: { artist: 'Znhermanos Gutierrez' },
  accentedArtist: { artist: 'Znrokia Traoré' },
  plainAlbum: { album: 'Znballet Mecanique' },
  accentedAlbum: { album: 'Znla Bête' },
  plainLabel: { label: 'Znsonamos Discografica' },
  accentedLabel: { label: 'Znmúsica' },
  plainAlternate: { alt: 'Znmel Torme' },
  accentedAlternate: { alt: 'Znjoão Gilberto' },
  stroke: { artist: 'Znsøren' },
  unstroked: { artist: 'Znmorke' },
  storedDecomposed: { artist: decomposed('Znhüsker') },
  plainPunctuated: { album: 'Znping Pong' },
  // The tokenizer splits this at the slash as filed, and keeps its fold as one word.
  accentedSlash: { album: 'Znnoche/Águila' },
  accentedPunctuated: { album: 'Znchá-Chá' },
  // What `NOT` keeps and drops, among records that all hold `znnot`.
  notAccented: { album: 'Znnot Mécanique' },
  notPlain: { album: 'Znnot Mecanique' },
  notKept: { album: 'Znnot Tarde' },
  // The order under `relevance`.
  orderAccented: { artist: 'Znorden Gutiérrez' },
  orderPlain: { artist: 'Znorden Gutierrez' },
  orderPunctuated: { artist: 'Znorden Gutiérrez!' },
  orderLonger: { artist: 'Znorden Gutierrez Trio' },
  // Named as the query, while a compilation holds both words in its songs.
  named: { artist: 'Znlos Panchós' },
  compilation: { artist: 'Various Artists', album: 'Znvarious' },
  // Only starts as the other name `Znpum` does, so it ranks after that artist's records.
  longerName: { album: 'Znpúmbles' },
};

// Each filed under a name that holds none of the query words, so only the artist's other names bring it in.
// key: the other names of its artist
const OTHER_NAMES = {
  // The accented one is merely similar to the query, and must not be reported ahead of the one that is it.
  otherHusker: ['Qvusker Du', 'Qvüsker Düo'],
  otherMum: ['Znpum'],
  // Each filed both ways: the variant reported is the one typed.
  otherTwin: ['Qzum', 'Qzúm'],
  otherStrokeTwin: ['Wxmorke Dag', 'Wxmørke Dag'],
  otherLongTwin: ['Vbromquist Halvard', 'Vbrömquist Halvard'],
};

// [rule, q, what it finds in order, as [record, the other name reported]]
const OTHER_NAME_CASES = [
  ['an accented name, a plain other name', 'Qvüsker Dü', [['otherHusker', 'Qvusker Du']]],
  [
    'a short accented name, a plain other name',
    'Znpúm',
    [
      ['otherMum', 'Znpum'],
      ['longerName', null],
    ],
  ],
  [
    'a decomposed name, a plain other name',
    decomposed('Znpúm'),
    [
      ['otherMum', 'Znpum'],
      ['longerName', null],
    ],
  ],
  ['a quoted name, which other names do not answer', '"Znpúm"', []],
  ['an accented name, filed both ways', 'Qzúm', [['otherTwin', 'Qzúm']]],
  // Long enough that similarity finds the composed variant, which is not equal to the text as typed.
  [
    'a decomposed accented name, filed both ways',
    'Vbrömquist Halvard'.normalize('NFD'),
    [['otherLongTwin', 'Vbrömquist Halvard']],
  ],
  ['the plain name, filed both ways', 'Qzum', [['otherTwin', 'Qzum']]],
  ['a letter with no decomposition, filed both ways', 'Wxmørke Dag', [['otherStrokeTwin', 'Wxmørke Dag']]],
];

// [rule, q, the records it finds]
const CASES = [
  ['an accented word, a plain artist', 'Znhermanos Gutiérrez', ['plainArtist']],
  ['a plain word, an accented artist', 'znrokia traore', ['accentedArtist']],
  ['an accented word, a plain album', 'Znballet Mécanique', ['plainAlbum']],
  ['a plain word, an accented album', 'znla bete', ['accentedAlbum']],
  ['an accented word, a plain label', 'Znsonamos Discográfica', ['plainLabel']],
  ['a plain word, an accented label', 'znmusica', ['accentedLabel']],
  ['an accented word, a plain alternate name', 'Znmel Tormé', ['plainAlternate']],
  ['a plain word, an accented alternate name', 'znjoao gilberto', ['accentedAlternate']],
  ['an accented word, the same accented album', 'Znla Bête', ['accentedAlbum']],
  ['another accent than the one filed', 'Znla Bète', ['accentedAlbum']],
  ['a capital accented word', 'ZNBALLET MÉCANIQUE', ['plainAlbum']],
  ['a decomposed word, a plain name', decomposed('Znmel Tormé'), ['plainAlternate']],
  ['a decomposed word, a composed name', decomposed('Znrokia Traoré'), ['accentedArtist']],
  ['a plain word, a decomposed name', 'znhusker', ['storedDecomposed']],
  ['a composed word, a decomposed name', 'Znhüsker', ['storedDecomposed']],
  ['the start of a word, an accented name', 'znmusi', ['accentedLabel']],
  ['the start of an accented word, a plain name', 'Znball Mecán', ['plainAlbum']],
  ['inside a word, an accented name', 'nmusic', ['accentedLabel']],
  ['inside a word, an accented word', 'nsonamós', ['plainLabel']],
  ['a name with a slash, typed as filed', 'Znnoche/Águila', ['accentedSlash']],
  ['a name with a slash, typed plain', 'znnoche/aguila', ['accentedSlash']],
  ['a word after the slash, typed as filed', 'Águila Znnoche', ['accentedSlash']],
  ['a word after the slash, typed plain', 'aguila znnoche', ['accentedSlash']],
  ['a plain spelling of a letter with no decomposition', 'znsoren', ['stroke']],
  ['a letter with no decomposition, a plain name', 'Znmørke', ['unstroked']],
  ['a field term, an accented name', 'artist:traore', ['accentedArtist']],
  ['an accented field term, a plain name', 'album:Mécanique album:Znballet', ['plainAlbum']],
  ['a plain label term', 'label:znmusica', ['accentedLabel']],
  ['a punctuated field word, a plain name', 'album:Znping-Póng', ['plainPunctuated']],
  ['a punctuated field word, an accented name', 'album:zncha-cha', ['accentedPunctuated']],
  ['a quoted name, filed plain', '"Znhermanos Gutiérrez"', ['plainArtist']],
  ['a quoted name, filed accented', '"znrokia traore"', ['accentedArtist']],
  ['a quoted name, filed accented and typed as filed', '"Znrokia Traoré"', ['accentedArtist']],
  ['a plain NOT word', 'znnot NOT mecanique', ['notKept']],
  ['an accented NOT word', 'znnot NOT mécanique', ['notKept']],
  ['a quoted NOT term', 'znnot NOT "znnot mecanique"', ['notKept']],
  ['an accented NOT field term', 'znnot NOT album:Mécanique', ['notKept']],
];

const FLAGS = { 'song matching off': 'false', 'song matching on': 'true' };

const PLACES = 'znplaces ole';

describe('shared catalog matcher name accents', () => {
  const sql = getTestDb();
  const ids = {};
  const placesIds = [];
  const artistIds = [];
  const results = {};

  const run = (queries, env) =>
    runTsxDriver('tests/utils/run-shared-matcher-alias-search.ts', [JSON.stringify({ queries })], {
      marker: 'SEARCH_RESULT',
      timeoutMs: 240000,
      env: { CATALOG_SHARED_MATCHER_ENABLED: 'true', ...env },
    }).answers;

  const keys = (answer) => {
    const byId = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
    return answer.rows.map((row) => byId.get(row.id)).filter(Boolean);
  };

  const insertArtist = async (name, code) => {
    const [artist] = await sql.unsafe(
      `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
       VALUES ($1, $1, 'QN') RETURNING id`,
      [name]
    );
    artistIds.push(artist.id);
    await sql.unsafe(
      `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
       VALUES ($1, $2, $3)`,
      [artist.id, ROCK, code]
    );
    return artist.id;
  };

  let number = 0;
  const insertRecord = async (artistId, { artist = 'Juana Molina', album = 'Zz', label = null, alt = null }) => {
    const [row] = await sql.unsafe(
      `INSERT INTO "${SCHEMA}".library
         (artist_id, genre_id, format_id, code_number, artist_name, album_title, label, alternate_artist_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [artistId, ROCK, CD, 1200 + number++, artist, album, label, alt]
    );
    return row.id;
  };

  const ORDERS = [
    ['Znorden Gutiérrez', ['orderAccented'], ['orderPlain', 'orderPunctuated'], ['orderLonger']],
    ['znorden gutierrez', ['orderPlain'], ['orderAccented', 'orderPunctuated'], ['orderLonger']],
  ];

  beforeAll(async () => {
    const artistId = await insertArtist('Juana Molina Accent Probe', 2400);
    for (const [key, record] of Object.entries(RECORDS)) {
      ids[key] = await insertRecord(artistId, record);
    }
    await writeTrackRows(
      [
        {
          library_id: ids.compilation,
          source: 'compilation',
          source_batch: null,
          discogs_release_id: null,
          tracks: [{ title: 'Znlos Panchos', position: '1', artist_credits: [] }],
          fingerprint: 'probe',
        },
      ],
      []
    );

    // Ten records named as the query once accents are ignored, more than a page of 10 leaves after its reserved places.
    for (let i = 0; i < 10; i++) {
      placesIds.push(await insertRecord(artistId, { album: 'Znplaces Olé' }));
    }
    const aliased = await insertArtist('Cat Power Accent Probe', 2401);
    await sql.unsafe(
      `INSERT INTO "${SCHEMA}".artist_search_alias (artist_id, source, variant, method, confidence, last_verified_at)
       VALUES ($1, 'discogs_name_variation', 'znplaces oles', 'probe', 1, now())`,
      [aliased]
    );
    for (let i = 0; i < 2; i++) {
      await insertRecord(aliased, { artist: 'Cat Power', album: 'Moon Pix' });
    }

    for (const [index, [key, variants]] of Object.entries(OTHER_NAMES).entries()) {
      const other = await insertArtist(`Jessica Pratt Accent Probe ${index}`, 2402 + index);
      for (const variant of variants) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".artist_search_alias (artist_id, source, variant, method, confidence, last_verified_at)
           VALUES ($1, 'discogs_name_variation', $2, 'probe', 1, now())`,
          [other, variant]
        );
      }
      ids[key] = await insertRecord(other, { artist: 'Jessica Pratt', album: 'Zz Other Name' });
    }

    const queries = CASES.map(([, q]) => ({ q }));
    const otherNameQueries = OTHER_NAME_CASES.map(([, q]) => ({ q }));
    for (const [name, tracks] of Object.entries(FLAGS)) {
      const answers = run(
        [
          ...queries,
          ...queries.map((query) => ({ ...query, view: true })),
          ...ORDERS.map(([q]) => ({ q })),
          ...ORDERS.map(([q]) => ({ q, view: true })),
          { q: 'Znlos Panchos' },
          { q: 'Znlos Pànchos' },
          { q: PLACES, limit: 10 },
          ...otherNameQueries,
          ...otherNameQueries.map((query) => ({ ...query, view: true })),
        ],
        { CATALOG_TRACK_INDEX_MATCH_ENABLED: tracks, CATALOG_SEARCH_ALIAS_ENABLED: 'true' }
      );
      const take = (count) => answers.splice(0, count);
      results[name] = {
        searches: [take(CASES.length), take(CASES.length)],
        orders: [take(ORDERS.length), take(ORDERS.length)],
        named: take(2),
        places: take(1)[0],
        otherNames: [take(OTHER_NAME_CASES.length), take(OTHER_NAME_CASES.length)],
      };
    }
  }, 600000);

  afterAll(async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE artist_id IN ${sql(artistIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artist_search_alias WHERE artist_id IN ${sql(artistIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artistIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artistIds)}`;
  });

  describe.each(Object.keys(FLAGS))('with %s', (flags) => {
    describe.each([
      ['GET /library/query', 0],
      ['GET /library/', 1],
    ])('on %s', (_endpoint, endpoint) => {
      test.each(CASES.map((testCase, index) => [...testCase, index]))('%s: %j', (_rule, _q, expected, index) => {
        expect(keys(results[flags].searches[endpoint][index]).sort()).toEqual([...expected].sort());
      });

      test.each(ORDERS.map((order, index) => [order[0], index]))(
        '%j: the typed spelling, then its variants, then the rest',
        (_q, index) => {
          const [, ...groups] = ORDERS[index];
          const found = keys(results[flags].orders[endpoint][index]);
          let next = 0;
          for (const group of groups) {
            expect(found.slice(next, next + group.length).sort()).toEqual([...group].sort());
            next += group.length;
          }
          expect(found).toHaveLength(next);
        }
      );

      test.each(OTHER_NAME_CASES.map((testCase, index) => [...testCase, index]))(
        '%s: %j',
        (_rule, _q, expected, index) => {
          const answer = results[flags].otherNames[endpoint][index];
          const aliases = answer.rows.map((row) => row.alias);
          expect(keys(answer).map((key, i) => [key, aliases[i]])).toEqual(expected);
        }
      );
    });

    test('a record named as the query comes before a compilation that holds it in its songs', () => {
      const songs = flags === 'song matching on' ? ['compilation'] : [];
      for (const answer of results[flags].named) {
        expect(keys(answer)).toEqual(['named', ...songs]);
      }
    });

    test('accent variants of the query take their first-page places before any are reserved', () => {
      const { rows, total } = results[flags].places;
      expect(total).toBe(12);
      expect(rows.map((row) => row.id).sort()).toEqual([...placesIds].sort());
    });
  });

  test('a record added or renamed is found without a restart', () => {
    const answer = runTsxDriver('tests/utils/run-accented-records.ts', [String(ids.plainAlbum), 'Znballet Mecanique'], {
      marker: 'ACCENTED_RESULT',
      timeoutMs: 120000,
    });
    expect(answer).toEqual([false, true, true, false]);
  });
});
