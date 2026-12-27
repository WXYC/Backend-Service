/**
 * What `sort=relevance` returns, against Postgres: level first, then names equal to a query of bare words, exact-word
 * rank, word-start rank, plays and id.
 * The SQL it emits is pinned in tests/unit/services/library-shared-matcher.test.ts.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const CD = 1;
const JAZZ = 7;

// [key, artist, album, plays]. Insertion order is id order.
const PROBES = [
  ['signs', 'Jessica Pratt', 'Quiet Signs', 0],
  ['prattle', 'Jessica Pratt', 'Prattle', 0],
  ['pitch', 'Jessica Pratt', 'Here in the Pitch', 4],
  ['back', 'Jessica Pratt', 'Back Baby', 0],
  ['crowd', 'Prattle Prattville', 'Pratt', 0],
  ['title', 'Chuquimamani-Condori', 'Pratt', 9],
  ['start', 'Prattville', 'Edits', 9],
  ['middle', 'Spratt', 'Call Your Name', 20],
  ['partial', 'Juana Molina', 'Hotdoga', 0],
  ['neither', 'Juanaza Molinaz', 'Hotdoga', 2],
  ['both', 'Cat Power', 'Stereolab', 6],
  ['second', 'Juana Molina', 'Stereolab', 9],
  ['dots', 'Stereolab', 'Dots and Loops', 5],
];

// `prattle` ties `pitch` on the exact-word rank and beats it on the word-start rank; `crowd` beats `pitch` on the
// word-start rank and loses to it on the exact-word one. `crowd` and `title` are albums named exactly `Pratt`.
const PRATT = ['prattle', 'pitch', 'signs', 'back', 'crowd', 'title', 'start', 'middle'];
const NAMED_PRATT_FIRST = ['crowd', 'title', 'prattle', 'pitch', 'signs', 'back', 'start', 'middle'];

// [rule, query, expected probes in result order]
const CASES = [
  [
    'exact name, then start of word, then mid-word; scores beat plays, plays then id break ties',
    'pratt',
    NAMED_PRATT_FIRST,
  ],
  ['a level-3 record scores 0 even when some words are whole', 'juana molina doga', ['neither', 'partial']],
  ['an OR query takes the highest score over its branches', 'stereolab OR cat', ['both', 'dots', 'second']],
  ['a field-only query orders by plays, then id', 'artist:"Jessica Pratt"', ['pitch', 'signs', 'prattle', 'back']],
  ['a negated word adds nothing to the scores', 'pratt NOT quiet', PRATT.filter((key) => key !== 'signs')],
];

describe('GET /library/query sort=relevance', () => {
  const sql = getTestDb();
  const artistIds = {};
  const ids = {};
  let on;
  let onDesc;
  let pages;
  let empty;
  let off;

  const search = (batch, flag, env = {}) =>
    runTsxDriver('tests/utils/run-shared-matcher-search.ts', [JSON.stringify(batch)], {
      marker: 'SEARCH_RESULT',
      timeoutMs: 120000,
      env: { CATALOG_SHARED_MATCHER_ENABLED: flag, ...env },
    });

  const probeKeys = (answer) => {
    const byId = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
    return answer.rows.map((row) => byId.get(row.id)).filter(Boolean);
  };

  beforeAll(async () => {
    for (const [index, artist] of [...new Set(PROBES.map((p) => p[1]))].entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
         VALUES ($1, $1, 'ZR') RETURNING id`,
        [artist]
      );
      artistIds[artist] = row.id;
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES ($1, $2, $3)`,
        [row.id, ROCK, 861 + index]
      );
    }
    for (const [index, [key, artist, album, plays]] of PROBES.entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".library (artist_id, genre_id, format_id, album_title, code_number, artist_name)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [artistIds[artist], ROCK, CD, album, index + 1, artist]
      );
      ids[key] = row.id;
      for (let play = 0; play < plays; play++) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".flowsheet (album_id, entry_type, play_order, artist_name, album_title, track_title)
           VALUES ($1, 'track', $2, 'Juana Molina', 'probe', 'probe')`,
          [row.id, 9500 + play]
        );
      }
    }
    await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);

    const relevance = (q, extra) => ({ q, sort: 'relevance', limit: 100000, ...extra });
    on = search(
      CASES.map(([, q]) => relevance(q)),
      'true'
    );
    onDesc = search(
      CASES.map(([, q]) => relevance(q, { order: 'desc' })),
      'true'
    );
    pages = search(
      [0, 1, 2].map((page) => relevance('pratt', { limit: 3, page })),
      'true'
    );
    empty = search([relevance(''), relevance('', { order: 'desc' })], 'true');
    off = search(
      ['pratt', ''].flatMap((q) => [
        { q, sort: 'album', order: 'asc', limit: 100000 },
        relevance(q),
        relevance(q, { order: 'desc' }),
      ]),
      'false'
    );
  }, 500000);

  afterAll(async () => {
    const albumIds = Object.values(ids);
    const artists = Object.values(artistIds);
    await sql`DELETE FROM ${sql(SCHEMA)}.flowsheet WHERE album_id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artists)}`;
    await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);
  });

  test.each(CASES.map(([rule, q, expected], index) => [rule, q, expected, index]))(
    '%s: %j',
    (_rule, _q, expected, index) => {
      expect(probeKeys(on[index])).toEqual(expected);
      expect(on[index].total).toBe(on[index].rows.length);
      expect(onDesc[index]).toEqual(on[index]);
    }
  );

  describe('track-fallback rows, found only through compilation_track_artist', () => {
    // In id order.
    const CREDITED = ['signs', 'pitch', 'title', 'dots'];
    const BY_PLAYS = ['title', 'dots', 'pitch', 'signs'];
    const counts = { signs: 0, pitch: 4, title: 9, dots: 5 };
    let fallback;
    let exact;
    let similar;

    beforeAll(async () => {
      for (const key of CREDITED) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".compilation_track_artist (library_id, artist_name, track_title)
           VALUES ($1, 'Juana Molina', 'Zanzibar Drift')`,
          [ids[key]]
        );
      }
      const batch = ['asc', 'desc'].map((order) => ({ q: 'zanzibar drift', sort: 'relevance', order }));
      fallback = search(batch, 'true', { CATALOG_TRACK_SEARCH_CTA_ENABLED: 'true' });
      const withAliases = { CATALOG_TRACK_SEARCH_CTA_ENABLED: 'true', CATALOG_SEARCH_ALIAS_ENABLED: 'true' };
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artist_search_alias (artist_id, source, variant, method, confidence, last_verified_at)
         VALUES ($1, 'discogs_name_variation', 'Zanzibar Drift', 'probe', 1, now())`,
        [artistIds['Juana Molina']]
      );
      exact = search(batch, 'true', withAliases);
      // Close enough to match, but no longer the query itself.
      await sql`UPDATE ${sql(SCHEMA)}.artist_search_alias SET variant = 'Zanzibar Drifts'
                WHERE artist_id = ${artistIds['Juana Molina']}`;
      similar = search(batch, 'true', withAliases);
    }, 400000);

    afterAll(async () => {
      await sql`DELETE FROM ${sql(SCHEMA)}.artist_search_alias WHERE artist_id = ${artistIds['Juana Molina']}`;
    });

    test.each([0, 1])('come back by plays, highest first, then id (order %#)', (index) => {
      expect(probeKeys(fallback[index])).toEqual(BY_PLAYS);
      expect(fallback[index].rows.map((row) => row.plays)).toEqual(BY_PLAYS.map((key) => counts[key]));
    });

    test.each([0, 1])("follow an exact variant's records, keeping that order (order %#)", (index) => {
      expect(probeKeys(exact[index])).toEqual(['second', 'partial', ...BY_PLAYS]);
    });

    test.each([0, 1])('keep that order ahead of the records of a similar variant (order %#)', (index) => {
      expect(probeKeys(similar[index])).toEqual([...BY_PLAYS, 'second', 'partial']);
    });
  });

  describe('with filters, over two pages', () => {
    // [rule, filters, expected `pratt` results, in relevance order]
    const FILTERS = [
      ['rotation_bins, one record on two of them', { rotation_bins: ['S', 'H'] }, ['crowd', 'pitch', 'middle']],
      ['missing=true', { missing: true }, ['title', 'prattle', 'middle']],
      ['missing=false', { missing: false }, ['crowd', 'pitch', 'signs', 'back', 'start']],
      ['a genre', { genres: ['Jazz'] }, ['title', 'back', 'middle']],
    ];
    // `[key, rotation_bin, days from today to kill_date]`; `title` is killed today, so it is no longer in rotation.
    const BINS = [
      ['pitch', 'S', null],
      ['pitch', 'H', null],
      ['crowd', 'S', 1000],
      ['middle', 'H', null],
      ['title', 'S', 0],
      ['prattle', 'M', null],
    ];
    let whole;
    let filtered;

    beforeAll(async () => {
      for (const [key, bin, days] of BINS) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".rotation (album_id, rotation_bin, kill_date)
           VALUES ($1, $2, CURRENT_DATE + $3::int)`,
          [ids[key], bin, days]
        );
      }
      // `signs` was lost and then found, so it is not missing.
      for (const key of ['prattle', 'title', 'middle', 'signs']) {
        await sql.unsafe(`UPDATE "${SCHEMA}".library SET date_lost = '2021-01-01', date_found = $2 WHERE id = $1`, [
          ids[key],
          key === 'signs' ? '2022-01-01' : null,
        ]);
      }
      for (const [index, key] of ['back', 'title', 'middle'].entries()) {
        const artistId = artistIds[PROBES.find((p) => p[0] === key)[1]];
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
           VALUES ($1, $2, $3)`,
          [artistId, JAZZ, 861 + index]
        );
        await sql.unsafe(`UPDATE "${SCHEMA}".library SET genre_id = $2 WHERE id = $1`, [ids[key], JAZZ]);
      }
      // Other records may match `pratt` too, so the pages are sized and checked against the whole filtered list.
      const relevance = (extra) => ({ q: 'pratt', sort: 'relevance', limit: 100000, ...extra });
      whole = search(
        FILTERS.map(([, filters]) => relevance(filters)),
        'true'
      );
      const batch = FILTERS.flatMap(([, filters], index) =>
        [0, 1].map((page) => relevance({ limit: Math.ceil(whole[index].total / 2), page, ...filters }))
      );
      filtered = search(batch, 'true');
    }, 200000);

    afterAll(async () => {
      await sql`DELETE FROM ${sql(SCHEMA)}.rotation WHERE album_id IN ${sql(Object.values(ids))}`;
    });

    test.each(FILTERS.map(([rule, , expected], index) => [rule, expected, index]))('%s', (_rule, expected, index) => {
      const all = whole[index];
      const answered = filtered.slice(index * 2, index * 2 + 2);

      expect(probeKeys(all)).toEqual(expected);
      expect(answered.flatMap((page) => page.rows)).toEqual(all.rows);
      expect([all, ...answered].map((page) => page.total)).toEqual(Array(3).fill(all.rows.length));
    });

    test('the record on two bins shows the heavier one', () => {
      expect(whole[0].rows.filter((row) => row.id === ids.pitch)).toEqual([{ id: ids.pitch, rotation_bin: 'H' }]);
    });
  });

  test('pages are consecutive slices with one total', () => {
    const all = on[0];

    expect(pages.flatMap((page) => page.rows)).toEqual(all.rows.slice(0, 9));
    expect(pages.map((page) => page.total)).toEqual([all.total, all.total, all.total]);
  });

  test('an empty query orders by plays, then id, for either order', () => {
    const byPlays = [...PROBES].sort((a, b) => b[3] - a[3]).map(([key]) => key);

    expect(probeKeys(empty[0])).toEqual(byPlays);
    expect(empty[1]).toEqual(empty[0]);
  });

  test.each([
    ['pratt', 0],
    ['', 3],
  ])('with the flag off, %j answers as album asc, for either order', (_q, index) => {
    const [album, relevance, relevanceDesc] = off.slice(index, index + 3);

    expect(probeKeys(album).length).toBeGreaterThan(1);
    expect(relevance).toEqual(album);
    expect(relevanceDesc).toEqual(album);
  });
});
