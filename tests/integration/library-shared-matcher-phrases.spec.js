/**
 * The shared catalog matcher's quoted terms, against Postgres, on both endpoints: the words match together and in
 * order anywhere in one name, and names equal to the quoted text come first. Made-up words are prefixed with `zq` so
 * that no other spec's records answer them. A name filed in quote marks leads when it is typed with them.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const CD = 1;

// key: { artist, album, label, alt, plays }. Records are inserted in this order, so ties are broken in it.
const RECORDS = {
  whole: { artist: 'Zqjungle Lion' },
  start: { album: 'Zqjungle Lion Dub' },
  middle: { label: 'Big Zqjungle Lion Records' },
  end: { alt: 'Upsetters Zqjungle Lion' },
  reversed: { album: 'Lion Zqjungle Dub' },
  apart: { album: 'Zqjungle Dub Lion' },
  spans: { artist: 'Zqspan Zqjungle', album: 'Lion Zqtail' },
  longer: { album: 'Zqjungle Lions' },
  loveMore: { album: 'Zqlove Supreme' },
  lovely: { album: 'Zqlovely Day' },
  loveAlbum: { album: 'Zqlove' },
  loveArtist: { artist: 'Zqlove' },
  accented: { album: 'La Zqbête Noire' },
  plain: { album: 'La Zqbete Blanche' },
  slash: { artist: 'Zqac/Dc', album: 'Back in Black' },
  dotted: { album: 'The Best of Z.Q.M. Volume 2' },
  apostrophe: { artist: 'D’Zqangelo', album: 'Voodoo' },
  sunn: { artist: 'Zqsunn O)))', album: 'Black One' },
  bangs: { artist: '!!!', album: 'Louden Up Now Zq' },
  bangsInside: { album: 'Zqmyth !!! Takes' },
  liveFiled: { album: '"Zqlive"' },
  liveMore: { album: 'Zqlive at the Station' },
  pingMore: { album: 'Zqping Pong Variations' },
  pingHyphen: { album: 'Zqping-Pong' },
  pingExact: { album: 'Zqping Pong' },
  labelled: { album: 'On Your Own Love Again', label: 'Zqdrag City' },
  shortWords: { album: 'Zq-By Night' },
  shortApart: { album: 'By Zq Night' },
  shortJoined: { album: 'Zqby Night' },
};

// One name filed in quote marks in each column, among records named without them that have more plays.
const COLUMN_WORDS = { album: 'Zqencore', artist: 'Zqencoreartist', label: 'Zqencorelabel' };
const PLAIN = {};
for (const [column, word] of Object.entries(COLUMN_WORDS)) {
  PLAIN[column] = [1, 2, 3].map((n) => `${column}Plain${n}`);
  for (const key of PLAIN[column]) {
    RECORDS[key] = { [column]: word, plays: 2 };
  }
  RECORDS[`${column}Filed`] = { [column]: `"${word}"` };
}

const JUNGLE = ['whole', 'start', 'middle', 'end'];

// [rule, q, the records found, in any order]
const CASES = [
  ['the whole name, the start, the middle and the end', '"zqjungle lion"', JUNGLE],
  ['words in the wrong order', '"lion zqjungle"', ['reversed']],
  ['two of the words, in order', '"zqjungle dub"', ['reversed', 'apart']],
  ['words apart', '"back black"', []],
  ['a phrase across the artist and the album', '"zqspan zqjungle lion"', []],
  ['the last word is a whole word too', '"zqjungle lio"', []],
  ['the first word is a whole word too', '"qjungle lion"', []],
  ['one word', '"zqlove"', ['loveMore', 'loveAlbum', 'loveArtist']],
  ['a plain term, an accented name', '"zqbete noire"', ['accented']],
  ['an accented term, a plain name', '"la zqbête blanche"', ['plain']],
  ['an accented term, part of a plain name', '"zqbête blanche"', ['plain']],
  ['an accented field term, part of a plain name', 'album:"zqbête blanche"', ['plain']],
  ['NOT an accented term, part of a plain name', 'zqbete NOT "zqbête blanche"', ['accented']],
  ['NOT an accented field term, part of a plain name', 'zqbete NOT album:"zqbête blanche"', ['accented']],
  ['words of one or two characters', '"zq by"', ['shortWords']],
  ['words of one or two characters, punctuated as typed', '"zq, by"', ['shortWords']],
  ['part of a name with a slash', '"zqac/dc"', ['slash']],
  ['a space for a slash', '"zqac dc"', ['slash']],
  ['letters with dots, inside a name', '"z.q.m. volume"', ['dotted']],
  ['a straight apostrophe for a curly one', '"d\'zqangelo"', ['apostrophe']],
  ['punctuation at the end of a name', '"zqsunn o)))"', ['sunn']],
  ['only punctuation is the whole name', '"!!!"', ['bangs']],
  ['a name filed in quote marks', '"Zqlive"', ['liveFiled', 'liveMore']],
  ['part of a label', '"zqdrag city"', ['labelled']],
  ['a field', 'artist:"zqjungle lion"', ['whole']],
  ['another field', 'album:"zqjungle lion"', ['start']],
  ['the label field', 'label:"zqjungle lion"', ['middle']],
  ['either side of OR', '"zqjungle lion" OR "zqbete noire"', [...JUNGLE, 'accented']],
  ['NOT', 'zqjungle NOT "zqjungle lion"', ['reversed', 'apart', 'spans', 'longer']],
  [
    'NOT a field',
    'zqjungle NOT artist:"zqjungle lion"',
    ['start', 'middle', 'end', 'reversed', 'apart', 'spans', 'longer'],
  ],
  ['beside a bare word', 'records "zqjungle lion"', ['middle']],
];

// [rule, q, what leads the results, in order; each inner list in any order]
const ORDERS = [
  ['records by or titled exactly the term lead', '"zqlove"', [['loveAlbum', 'loveArtist'], ['loveMore']]],
  [
    'the exact name, then equal apart from punctuation, then the rest',
    '"zqping pong"',
    [['pingExact'], ['pingHyphen'], ['pingMore']],
  ],
  ['the same for a field', 'album:"zqping pong"', [['pingExact'], ['pingHyphen'], ['pingMore']]],
  ['either side of OR', '"zqlove" OR "zqjungle lion"', [['loveAlbum', 'loveArtist', 'whole']]],
  ['beside a bare word', 'zqping "zqping pong"', [['pingExact'], ['pingHyphen'], ['pingMore']]],
  ...Object.entries(COLUMN_WORDS).map(([column, word]) => [
    `a ${column} filed in quote marks leads when typed that way`,
    `"${word.toLowerCase()}"`,
    [[`${column}Filed`], PLAIN[column]],
  ]),
  ['typed without quote marks, the plain names lead', 'zqencore', [PLAIN.album, ['albumFiled']]],
  ['curly quote marks are part of a bare word', '“zqencore”', [PLAIN.album, ['albumFiled']]],
  ['a field term does not take the marks as typed', 'album:"zqencore"', [PLAIN.album, ['albumFiled']]],
];

const ENDPOINTS = {
  'GET /library': (q, n) => ({ path: '/library', query: { artist_name: q, album_title: q, n: String(n) } }),
  'GET /library/query': (q, limit) => ({ path: '/library/query', query: { q, limit: String(limit) } }),
};

// Both pages of one such answer, on the endpoint that has pages.
const PAGES = [0, 1].map((page) => ({
  path: '/library/query',
  query: { q: '"zqencore"', limit: '2', page: String(page) },
}));

// The queries each endpoint is asked, and how many rows each wants.
const QUERIES = [
  ...CASES.map(([, q]) => [q, 100]),
  ...ORDERS.map(([, q]) => [q, 100]),
  ['"zqlove"', 2], // exact names take the first page's places
];

describe('shared catalog matcher, quoted phrases', () => {
  const sql = getTestDb();
  const ids = {};
  const artistIds = [];
  const found = {};
  let pages;

  beforeAll(async () => {
    let number = 0;
    for (const [key, { artist = 'Juana Molina', album = 'Zz', label = null, alt = null, plays = 0 }] of Object.entries(
      RECORDS
    )) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
         VALUES ($1, $1, 'QP') RETURNING id`,
        [artist]
      );
      artistIds.push(row.id);
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES ($1, $2, $3)`,
        [row.id, ROCK, 2600 + number]
      );
      const [record] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".library
           (artist_id, genre_id, format_id, code_number, artist_name, album_title, label, alternate_artist_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [row.id, ROCK, CD, 1 + number++, artist, album, label, alt]
      );
      ids[key] = record.id;
      for (let play = 0; play < plays; play++) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".flowsheet (album_id, entry_type, play_order, artist_name, album_title, track_title)
           VALUES ($1, 'track', $2, $3, $4, 'la paradoja')`,
          [record.id, 9600 + play, artist, album]
        );
      }
    }
    await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);

    const byId = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
    const requests = Object.values(ENDPOINTS).flatMap((request) => QUERIES.map(([q, limit]) => request(q, limit)));
    requests.push(...PAGES);
    const answers = runTsxDriver('tests/utils/run-catalog-http.ts', [JSON.stringify(requests)], {
      marker: 'HTTP_RESULT',
      timeoutMs: 240000,
      env: { CATALOG_SHARED_MATCHER_ENABLED: 'true', AUTH_BYPASS: 'true', NODE_ENV: 'test' },
    });
    Object.keys(ENDPOINTS).forEach((endpoint, e) => {
      found[endpoint] = QUERIES.map((_, i) => {
        const { status, body } = answers[e * QUERIES.length + i];
        if (status !== 200) {
          throw new Error(`${endpoint} ${QUERIES[i][0]}: ${status} ${JSON.stringify(body)}`);
        }
        return (Array.isArray(body) ? body : body.results).map((row) => byId.get(row.id)).filter(Boolean);
      });
    });
    pages = answers.slice(-PAGES.length).map(({ body }) => ({
      total: body.total,
      keys: body.results.map((row) => byId.get(row.id)),
    }));
  }, 300000);

  afterAll(async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.flowsheet WHERE album_id IN ${sql(Object.values(ids))}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(Object.values(ids))}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artistIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artistIds)}`;
  });

  test('total and paging agree when the quoted name comes first', () => {
    const [first, second] = pages;

    expect([first.total, second.total]).toEqual([4, 4]);
    expect(first.keys[0]).toBe('albumFiled');
    expect([...first.keys, ...second.keys].sort()).toEqual([...PLAIN.album, 'albumFiled'].sort());
  });

  describe.each(Object.keys(ENDPOINTS))('%s', (endpoint) => {
    test.each(CASES.map(([rule, q, expected], index) => [rule, q, expected, index]))(
      '%s: %j',
      (_rule, _q, expected, index) => {
        expect([...found[endpoint][index]].sort()).toEqual([...expected].sort());
      }
    );

    test.each(ORDERS.map(([rule, q, groups], index) => [rule, q, groups, CASES.length + index]))(
      '%s: %j',
      (_rule, _q, groups, index) => {
        const rows = [...found[endpoint][index]];
        for (const group of groups) {
          expect(rows.splice(0, group.length).sort()).toEqual([...group].sort());
        }
      }
    );

    test('exact names take the first page places', () => {
      expect([...found[endpoint][QUERIES.length - 1]].sort()).toEqual(['loveAlbum', 'loveArtist']);
    });
  });
});
