/**
 * With the shared catalog matcher on, `GET /library/` given one text in both fields and `GET /library/query` given it
 * as `q` return the same records in the same order, through the real routes. Also what `GET /library/` sends for a
 * record, and which of its requests the flag does not touch.
 *
 * To extend the parity table, add the records to `RECORDS` and a row to `PARITY`, or to `TRACK_PARITY` for one that
 * reads the track index.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const JAZZ = 7;
const CD = 1;

// The label of `emperor` holds the words that make its row of the table 16 words long.
const LONG_LABEL = 'Elektra Duophonic Ultra High Frequency Disks Warp Too Pure Drag City Sonamos';
const SIXTEEN_WORDS = `Stereolab Emperor Tomato Ketchup ${LONG_LABEL}`;

// [key, artist, album, label, traits]. Insertion order is id order, and deliberately not the order any table below
// expects, so that a result ordered by id alone fails.
const RECORDS = [
  ['doga', 'Juana Molina', 'DOGA', 'Sonamos', { onStreaming: true }],
  ['son', 'Juana Molina', 'Son', 'Domino', { onStreaming: false, bin: 'S' }],
  ['halo', 'Juana Molina', 'Halo', null, {}],
  ['aluminum', 'Stereolab', 'Aluminum Tunes', 'Duophonic', { plays: 1 }],
  ['dots', 'Stereolab', 'Dots and Loops', 'Duophonic', { onStreaming: true, plays: 3 }],
  ['emperor', 'Stereolab', 'Emperor Tomato Ketchup', LONG_LABEL, {}],
  ['moon', 'Cat Power', 'Moon Pix', 'Matador', {}],
  ['filed', 'Eddie "Lockjaw" Davis', 'Cookbook', 'Prestige', {}],
  ['bang', '!!!', 'Louden Up Now', 'Touch and Go', {}],
  ['mood', 'Duke Ellington & John Coltrane', 'In a Sentimental Mood', 'Impulse Records', {}],
  ['sessions', 'Chuquimamani-Condori', 'Qzafx Sessions', null, {}],
  ['drukqs', 'Aphex Twin', 'Drukqs', 'Warp', { plays: 2 }],
  ['syro', 'Aphex Twin', 'Syro', 'Warp', { plays: 1 }],
  ['ambient', 'Aphex Twin', 'Selected Ambient Works', 'Warp', {}],
  ['remixes', 'Chuquimamani-Condori', 'Qzafxs Remixes', null, {}],
  ['compilation', 'Jessica Pratt', 'On Your Own Love Again', 'Drag City', {}],
  // A record that names a word and holds it in a track too, beside one that holds it in a track only.
  ['trackOnly', 'Sessa', 'Estrela Acesa', null, { tracks: 'Qzvim' }],
  ['nameAndTrack', 'Sessa', 'Qzvim Parity', null, { tracks: 'Qzvim Reprise' }],
  // Ten names, one variant's record and two track matches, for a first page of ten.
  ['brindleAlias', 'Hermanos Gutiérrez', 'El Bueno Y El Malo', null, {}],
  ['brindleTrack0', 'Nilüfer Yanya', 'Painless', null, { tracks: 'Brindle' }],
  ['brindleTrack1', 'Nilüfer Yanya', 'Miss Universe', null, { tracks: 'Brindle' }],
  ...Array.from({ length: 10 }, (_, i) => [`brindleName${i}`, 'Sessa', `Brindle 0${i}`, null, {}]),
  // The fallbacks. `plorvaskit` is a misspelling closer to `Plorvaskt` than to `Plorvasco`.
  ['tieFirst', 'Plorvaskt', 'Ugni', null, {}],
  ['looser', 'Plorvasco', 'Ibex', null, { plays: 5 }],
  ['tieSecond', 'Plorvaskt', 'Ocelot', null, {}],
  ['tiePlayed', 'Plorvaskt', 'Yak', null, { plays: 2 }],
  ['nearRock', 'Anne Gillis', 'Drembulos', null, {}],
  ['farJazz', 'Buck Meek', 'Drembexo', null, { genre: JAZZ }],
  ['twoBins', 'Large Professor', 'Frumbolt', null, { bins: ['H', 'S'] }],
  ['lost', 'Large Professor', 'Frumbolts', null, { lost: true }],
  ['creditFirst', 'Jessica Pratt', 'Gannet', null, { credit: 'Wobblethorn Canticle' }],
  ['creditSecond', 'Jessica Pratt', 'Heron', null, { credit: 'Wobblethorn Canticle' }],
  ['creditPlayed', 'Jessica Pratt', 'Kestrel', null, { credit: 'Wobblethorn Canticle', plays: 5 }],
  ['creditBins', 'Jessica Pratt', 'Lapwing', null, { credit: 'Nizzlewick Rondo', bins: ['H', 'S'] }],
  ['creditLost', 'Jessica Pratt', 'Merlin', null, { credit: 'Nizzlewick Rondo', lost: true }],
  ['inWord', 'Anne Gillis', 'Gorvnak Hollow', null, {}],
];
const VARIANTS = [
  ['Aphex Twin', 'Qzafx'],
  ['Stereolab', 'Zorbolan Quuxly'],
  ['Hermanos Gutiérrez', 'Brindlex'],
];
const brindleNames = (count) => Array.from({ length: count }, (_, i) => `brindleName${i}`);

// [rule, text, expected probes in result order, request parameters]
const PARITY = [
  ['a word', 'stereolab', ['dots', 'aluminum', 'emperor']],
  ['a field term', 'artist:stereolab', ['dots', 'aluminum', 'emperor']],
  ['a quoted term', '"Juana Molina"', ['doga', 'son', 'halo']],
  ['NOT', 'juana NOT doga', ['son', 'halo']],
  ['OR', 'doga OR pix', ['doga', 'moon']],
  ['more than 6 words', 'stereolab emperor tomato ketchup elektra duophonic ultra', ['emperor']],
  ['a query cut at 16 words', `Zyzzyva ${SIXTEEN_WORDS}`, ['emperor']],
  ['punctuation only, a name', '!!!', ['bang']],
  ['punctuation only, inside a name', '&', ['mood']],
  ['a name filed with quote marks inside it', 'Eddie "Lockjaw" Davis', ['filed']],
  ['an entirely quoted part of such a name', '"Lockjaw"', ['filed']],
  ['a mixed quoted query that matches', 'cat "Moon Pix"', ['moon']],
  ['an exact variant, five results', 'qzafx', ['sessions', 'drukqs', 'syro', 'ambient', 'remixes'], { n: 5 }],
  ['a compilation credit, from the fallback', 'zanzibar quorum', ['compilation']],
  ['an exact variant that is also a compilation credit', 'zorbolan quuxly', ['dots', 'aluminum', 'emperor']],
  ['no match', 'qzxvnothing', []],
  ['two letters found only inside a word', 'vn', []],
  ['fuzzy: closest spelling, then plays, then id', 'plorvaskit', ['tiePlayed', 'tieFirst', 'tieSecond', 'looser']],
  ['a misspelled query of seven words', 'stereolab emperor tomatoe ketchup elektra duophonic ultra', ['emperor']],
  ['more compilation records than the page', 'wobblethorn canticle', ['creditPlayed', 'creditFirst'], { n: 2 }],
  ['on_streaming=true', 'juana', ['doga'], { on_streaming: 'true' }],
  ['on_streaming=false', 'juana', ['son'], { on_streaming: 'false' }],
];

// Filters and sorts `GET /library` does not take. `[rule, text, expected probes, request parameters]`
const MODERN_FALLBACK = [
  [
    'fuzzy rows follow a column sort',
    'plorvaskit',
    ['looser', 'tieSecond', 'tieFirst', 'tiePlayed'],
    { sort: 'album' },
  ],
  ['the closest spelling alone, unfiltered', 'drembulo', ['nearRock'], { n: 1 }],
  ['a genre filter applies before the limit', 'drembulo', ['farJazz'], { n: 1, genres: 'Jazz' }],
  ['fuzzy keeps a lost record by default', 'frumbult', ['twoBins', 'lost']],
  ['missing=false drops it', 'frumbult', ['twoBins'], { missing: 'false' }],
  ['compilation keeps a lost record by default', 'nizzlewick rondo', ['creditBins', 'creditLost']],
  ['missing=false drops that too', 'nizzlewick rondo', ['creditBins'], { missing: 'false' }],
];

// A record on the H and S bins, asked for by each. `[step, text, probe]`
const TWO_BINS = [
  ['fuzzy', 'frumbult', 'twoBins'],
  ['compilation', 'nizzlewick rondo', 'creditBins'],
].flatMap(([step, text, key]) => ['H', 'S'].map((bin) => [step, bin, text, key]));

// [rule, text, expected with the track index read, expected without it, request parameters]
const TRACK_PARITY = [
  ['a track title alone', 'qzvim reprise', ['nameAndTrack'], []],
  ['a match by name ahead of a match by track', 'qzvim', ['nameAndTrack', 'trackOnly'], ['nameAndTrack']],
  [
    'the first page keeps places for a variant and a track, the one-song match ahead of the variant',
    'brindle',
    [...brindleNames(8), 'brindleTrack0', 'brindleAlias'],
    [...brindleNames(9), 'brindleAlias'],
    { n: 10 },
  ],
];

// Requests the flag must not change. `[rule, path, query]`
const UNTOUCHED = [
  ['differing text', '/library', { artist_name: 'Stereolab', album_title: 'Dots and Loops' }],
  ['artist_name alone', '/library', { artist_name: 'Juana Molina' }],
  ['album_title alone', '/library', { album_title: 'Moon Pix' }],
  ['blank text', '/library', { artist_name: ' ', album_title: ' ' }],
  ['on_streaming alone', '/library', { on_streaming: 'false', n: '100' }],
  ['the request line, identical artist and title', '/library/search', { artist: 'Stereolab', title: 'Stereolab' }],
];

const classicGet = (text, { n = 100, ...filters } = {}) => ({
  path: '/library',
  query: { artist_name: text, album_title: text, n: String(n), ...filters },
});
const modernGet = (text, { n = 100, ...filters } = {}) => ({
  path: '/library/query',
  query: { q: text, sort: 'relevance', limit: String(n), ...filters },
});

describe('GET /library and GET /library/query on the shared catalog matcher', () => {
  const sql = getTestDb();
  const artistIds = {};
  const ids = {};
  let classic;
  let modern;
  let extraOn;
  let untouchedOn;
  let untouchedOff;
  let nullLabelOff;

  let tracksOn;
  let tracksOff;

  const get = (requests, flag, trackFlag = 'false') =>
    runTsxDriver('tests/utils/run-catalog-http.ts', [JSON.stringify(requests)], {
      marker: 'HTTP_RESULT',
      timeoutMs: 180000,
      env: {
        CATALOG_SHARED_MATCHER_ENABLED: flag,
        CATALOG_SEARCH_ALIAS_ENABLED: 'true',
        CATALOG_TRACK_INDEX_MATCH_ENABLED: trackFlag,
        CATALOG_TRACK_SEARCH_CTA_ENABLED: 'true',
        CATALOG_TRACK_SEARCH_DISCOGS_ENABLED: 'false',
        AUTH_BYPASS: 'true',
        NODE_ENV: 'test',
      },
    });

  const probeKeys = (rows) => {
    const byId = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
    return rows.map((row) => byId.get(row.id)).filter(Boolean);
  };
  const untouched = () => UNTOUCHED.map(([, path, query]) => ({ path, query }));

  beforeAll(async () => {
    for (const [index, artist] of [...new Set(RECORDS.map((record) => record[1]))].entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
         VALUES ($1, $1, 'ZW') RETURNING id`,
        [artist]
      );
      artistIds[artist] = row.id;
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES ($1, $2, $3)`,
        [row.id, ROCK, 2100 + index]
      );
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES ($1, $2, $3)`,
        [row.id, JAZZ, 2100 + index]
      );
    }
    for (const [artist, variant] of VARIANTS) {
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artist_search_alias
           (artist_id, source, variant, method, confidence, last_verified_at)
         VALUES ($1, 'discogs_name_variation', $2, 'probe', 1, now())`,
        [artistIds[artist], variant]
      );
    }
    for (const [index, [key, artist, album, label, traits]] of RECORDS.entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".library
           (artist_id, genre_id, format_id, album_title, label, code_number, artist_name, on_streaming)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [artistIds[artist], traits.genre ?? ROCK, CD, album, label, index + 1, artist, traits.onStreaming ?? null]
      );
      ids[key] = row.id;
      if (traits.tracks) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".library_track_index (library_id, search_doc)
           VALUES ($1, to_tsvector('simple', $2))`,
          [row.id, traits.tracks]
        );
      }
      for (const bin of traits.bins ?? (traits.bin ? [traits.bin] : [])) {
        await sql.unsafe(`INSERT INTO "${SCHEMA}".rotation (album_id, rotation_bin) VALUES ($1, $2)`, [row.id, bin]);
      }
      if (traits.lost) {
        await sql.unsafe(`UPDATE "${SCHEMA}".library SET date_lost = now() WHERE id = $1`, [row.id]);
      }
      if (traits.credit) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".compilation_track_artist (library_id, artist_name, track_title)
           VALUES ($1, 'Juana Molina', $2)`,
          [row.id, traits.credit]
        );
      }
      for (let play = 0; play < (traits.plays ?? 0); play++) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".flowsheet (album_id, entry_type, play_order, artist_name, album_title, track_title)
           VALUES ($1, 'track', $2, 'Juana Molina', 'probe', 'probe')`,
          [row.id, 9700 + play]
        );
      }
    }
    await sql.unsafe(
      `INSERT INTO "${SCHEMA}".compilation_track_artist (library_id, artist_name, track_title)
       VALUES ($1, 'Juana Molina', 'Zanzibar Quorum')`,
      [ids.compilation]
    );
    // One record of an exact variant's artist is also a compilation credit, so the fallback returns it too.
    await sql.unsafe(
      `INSERT INTO "${SCHEMA}".compilation_track_artist (library_id, artist_name, track_title)
       VALUES ($1, 'Stereolab', 'Zorbolan Quuxly')`,
      [ids.aluminum]
    );
    await sql.unsafe(`UPDATE "${SCHEMA}".library SET legacy_release_id = 990003747 WHERE id = $1`, [ids.aluminum]);
    await sql.unsafe(`UPDATE "${SCHEMA}".artists SET discogs_artist_id = 990003747 WHERE id = $1`, [
      artistIds.Stereolab,
    ]);
    await sql.unsafe(`REFRESH MATERIALIZED VIEW "${SCHEMA}".album_plays`);

    const requests = PARITY.flatMap(([, text, , params]) => [classicGet(text, params), modernGet(text, params)]);
    const extra = [
      classicGet('NOT &'),
      modernGet('NOT &'),
      classicGet(`${SIXTEEN_WORDS} NOT doga`),
      classicGet('halo'),
      classicGet('son'),
      classicGet('zorbolan quuxly'),
      classicGet('plorvaskit'),
      modernGet('plorvaskit'),
      ...MODERN_FALLBACK.map(([, text, , params]) => modernGet(text, params)),
      ...TWO_BINS.map(([, bin, text]) => modernGet(text, { rotation_bins: bin })),
    ];
    const answers = get([...requests, ...extra, ...untouched()], 'true');
    classic = PARITY.map((_, index) => answers[2 * index]);
    modern = PARITY.map((_, index) => answers[2 * index + 1]);
    extraOn = answers.slice(requests.length, requests.length + extra.length);
    untouchedOn = answers.slice(requests.length + extra.length);

    const trackRequests = TRACK_PARITY.flatMap(([, text, , , params]) => [
      classicGet(text, params),
      modernGet(text, params),
    ]);
    const pairs = (flat) => TRACK_PARITY.map((_, index) => ({ classic: flat[2 * index], modern: flat[2 * index + 1] }));
    tracksOn = pairs(get(trackRequests, 'true', 'true'));
    tracksOff = pairs(get(trackRequests, 'true'));

    const off = get(
      [...untouched(), ...['halo', 'son', 'zorbolan quuxly', 'plorvaskit'].map((text) => classicGet(text))],
      'false'
    );
    untouchedOff = off.slice(0, UNTOUCHED.length);
    nullLabelOff = off.slice(UNTOUCHED.length);
  }, 500000);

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

  test.each(PARITY.map(([rule, text, expected], index) => [rule, text, expected, index]))(
    'same records in the same order: %s (%j)',
    (_rule, _text, expected, index) => {
      expect([classic[index].status, modern[index].status]).toEqual([200, 200]);
      const classicIds = classic[index].body.map((row) => row.id);

      expect(classicIds).toEqual(modern[index].body.results.map((row) => row.id));
      expect(probeKeys(classic[index].body)).toEqual(expected);
    }
  );

  test.each(TRACK_PARITY.map(([rule, text, on, off], index) => [rule, text, on, off, index]))(
    'same records in the same order with the track index, and without it: %s (%j)',
    (_rule, _text, on, off, index) => {
      for (const [answer, expected] of [
        [tracksOn[index], on],
        [tracksOff[index], off],
      ]) {
        expect([answer.classic.status, answer.modern.status]).toEqual([200, 200]);
        expect(answer.classic.body.map((row) => row.id)).toEqual(answer.modern.body.results.map((row) => row.id));
        expect(probeKeys(answer.classic.body)).toEqual(expected);
      }
    }
  );

  test.each(MODERN_FALLBACK.map(([rule, text, expected], index) => [rule, text, expected, index]))(
    'on GET /library/query, %s (%j)',
    (_rule, _text, expected, index) => {
      const answer = extraOn[8 + index];

      expect(answer.status).toBe(200);
      expect(probeKeys(answer.body.results)).toEqual(expected);
    }
  );

  test.each(TWO_BINS.map(([step, bin, , key], index) => [step, bin, key, index]))(
    'a %s record on two bins is kept by the %s bin, and shows it',
    (_step, bin, key, index) => {
      const { results } = extraOn[8 + MODERN_FALLBACK.length + index].body;

      expect(results.find((row) => row.id === ids[key])?.rotation_bin).toBe(bin);
    }
  );

  test('a fuzzy row is whole on GET /library, and has no view-only column on GET /library/query', () => {
    const row = (rows) => rows.find((candidate) => candidate.id === ids.tiePlayed);
    const classicRow = row(extraOn[6].body);

    expect(Object.keys(classicRow).sort()).toEqual(Object.keys(row(nullLabelOff[3].body)).sort());
    expect(classicRow.plays).toBe(2);
    expect(row(extraOn[7].body.results)).not.toHaveProperty('legacy_release_id');
  });

  test('text that leaves no term returns nothing from GET /library, which has no browse page', () => {
    const [noTerm, browse] = extraOn;

    expect(noTerm).toEqual({ status: 200, body: [] });
    expect(browse.body.total).toBeGreaterThan(0);
  });

  test('more than 16 terms with NOT is a 400 on GET /library', () => {
    expect(extraOn[2].status).toBe(400);
    expect(extraOn[2].body.message).toContain('at most 16');
  });

  test.each([
    ['a record with a NULL label', 'halo', 0],
    ['a record in rotation', 'son', 1],
  ])('GET /library sends the same row with the flag on and off: %s', (_rule, key, index) => {
    const row = (answer) => answer.body.find((candidate) => candidate.id === ids[key]);
    const on = row(extraOn[3 + index]);
    const off = row(nullLabelOff[index]);

    expect(Object.keys(on).sort()).toEqual(Object.keys(off).sort());
    expect(Object.keys(on).filter((column) => column.startsWith('page_') || column === 'urls')).toEqual([]);
    // `plays` is the `album_plays` count with the matcher on; `library.plays` is not maintained.
    expect({ ...on, plays: 0 }).toEqual({ ...off, plays: 0 });
  });

  test('a record the fallback also found, among an exact variant, has every column it has with the flag off', () => {
    const tagged = (answer) => answer.body.find((row) => row.id === ids.aluminum);
    // `plays` is rewritten by the matcher, and the two searches need not tag a row alike. With the flag off this row
    // comes from the fallback, which writes `add_date` as Postgres does.
    const columns = ({ plays: _plays, matched_via: _track, matched_via_alias: _alias, add_date, ...row }) => ({
      ...row,
      add_date: new Date(add_date).getTime(),
    });
    const on = tagged(extraOn[5]);

    expect(on.matched_via).toBeDefined();
    expect(columns(on)).toEqual(columns(tagged(nullLabelOff[2])));
    expect(on).toMatchObject({ alphabetical_name: 'Stereolab', legacy_release_id: 990003747 });
    expect(on.reconciled_identity).toMatchObject({ discogs_artist_id: 990003747 });
  });

  test('a NULL label is null on GET /library with the flag on and off', () => {
    for (const answer of [extraOn[3], nullLabelOff[0]]) {
      expect(answer.body.find((row) => row.id === ids.halo).label).toBeNull();
    }
  });

  test.each(UNTOUCHED.map(([rule], index) => [rule, index]))('the flag does not change %s', (_rule, index) => {
    expect(untouchedOn[index].status).toBe(200);
    expect(untouchedOn[index]).toEqual(untouchedOff[index]);
  });
});
