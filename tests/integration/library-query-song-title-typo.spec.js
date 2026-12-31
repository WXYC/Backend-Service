/**
 * Correcting a mistyped song title in the shared catalog matcher's closest-spelling step, against Postgres. The four
 * typo lists are filled by `jobs/library-track-index`'s own code, so that the fold and the word rules are the job's.
 *
 * Other specs' records may answer too, so results are read through this spec's own records.
 */
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const JAZZ = 7;
const CD = 1;
const VINYL = 2;

// [key, artist, album, titles, traits]
const RECORDS = [
  ['pratt', 'Jessica Pratt', 'On Your Own Love Again', ['Back, Baby', 'Strange Melody'], { streaming: true }],
  // The same song on a record the Rock and CD filters leave out.
  ['prattSingle', 'Jessica Pratt', 'Quiet Signs', ['Back, Baby'], { genre: JAZZ, format: VINYL, streaming: false }],
  ['tomato', 'Stereolab', 'Emperor Tomato Ketchup', ['Metronomic Underground', "Cybele's Reverie"]],
  ['ectoplasm', 'Stereolab', 'Refried Ectoplasm', ['French Disko']],
  ['moonPix', 'Cat Power', 'Moon Pix', ['Cross Bones Style', 'Colors and the Kids']],
  [
    'duke',
    'Duke Ellington & John Coltrane',
    'Duke Ellington & John Coltrane',
    ['In a Sentimental Mood'],
    { genre: JAZZ },
  ],
  ['doga', 'Juana Molina', 'DOGA', ['la paradoja'], { source: 'album_metadata' }],
  ['maria', 'Hermanos Gutiérrez', 'El Bueno y el Malo', ['María También']],
  ['ptah', 'Alice Coltrane', 'Ptah, the El Daoud', ['Blue Nile'], { genre: JAZZ }],
  // The same song again, filed Rock, so that the word correction holds it past the filter.
  ['nileRock', 'Cat Power', 'Jukebox', ['Blue Nile']],
  // A title 0.58 similar to "blue nlie", under the strong threshold.
  ['lie', 'Chuquimamani-Condori', 'Edits', ['Blue Lie'], { format: VINYL }],
  // A name spelled like a mistyped title of another record, holding no song.
  ['decoy', 'Stereolab', 'Cross Bone Stylus', []],
  // A song named much like the album of `ectoplasm`, and less like a mistyping of it.
  ['likeNamed', 'Cat Power', 'You Are Free', ['Refried Ectoplasm Theme']],
  // Each holds both words of "love song" in two songs, so the word correction finds a full page of them.
  ...[1, 2, 3, 4, 5, 6].map((n) => [
    `scattered${n}`,
    'Stereolab',
    `Sound-Dust ${n}`,
    [`Love Tunnel ${n}`, `Song Cycle ${n}`],
  ]),
  ['loveSong', 'Jessica Pratt', 'Here in the Pitch', ['Love Song']],
  // A song closer to "cta power" than the artist "Cat Power" is, that leaves the mistyped word out.
  ['powerSong', 'Stereolab', 'Dots and Loops', ['Power']],
  // Name guesses for "coltrane sentimental mod" that hold none of its song.
  ['coltrane', 'John Coltrane', 'Coltrane', []],
  ['coltraneSound', 'John Coltrane', 'Coltrane Sound', []],
  // Its song holds "moon" only inside a longer word.
  ['moonshiner', 'Cat Power', 'Moon', ['Moonshiner']],
  // Holds every word of "coltrane sentimental mod", over its names and two songs.
  ['giant', 'John Coltrane', 'Giant Steps', ['Sentimental Journey', 'Mood Indigo']],
];

// [typed, record, the song named]
const TYPOS = [
  ['back babby', 'pratt', 'Back, Baby'],
  ['strange melodie', 'pratt', 'Strange Melody'],
  ['french diskko', 'ectoplasm', 'French Disko'],
  ['metronomic undergound', 'tomato', 'Metronomic Underground'],
  ['cybeles reveree', 'tomato', "Cybele's Reverie"],
  ['cross bones stile', 'moonPix', 'Cross Bones Style'],
  ['colors and teh kids', 'moonPix', 'Colors and the Kids'],
  ['in a sentimental mod', 'duke', 'In a Sentimental Mood'],
  ['la paradoha', 'doga', 'la paradoja'],
  ['maria tambein', 'maria', 'María También'],
  ['blue nlie', 'ptah', 'Blue Nile'],
];

// [rule, params]: none of these gets a record from the step.
const NOTHING = [
  ['nonsense', { q: 'xqzvbn' }],
  ['nonsense of two words', { q: 'plorbish grendak' }],
  ['a fielded term', { q: 'track:babby' }],
  ['a quoted term', { q: '"back babby"' }],
  ['OR', { q: 'babby OR melodie' }],
  ['NOT', { q: 'back babby NOT zzzq' }],
  ['missing records', { q: 'back babby', missing: true }],
  ['a genre that excludes the records', { q: 'strange melodie', genres: ['Jazz'] }],
  ['a format that excludes it', { q: 'strange melodie', formats: ['vinyl'] }],
  ['a rotation bin it is not in', { q: 'strange melodie', rotation_bins: ['H'] }],
  ['a streaming filter that excludes it', { q: 'strange melodie', on_streaming: false }],
];

// [rule, params, record]: the filter is applied ahead of the limit.
const FILTERED = [
  ['genre', { q: 'back babby', genres: ['Jazz'], limit: 1 }, 'prattSingle'],
  ['format', { q: 'back babby', formats: ['vinyl'], limit: 1 }, 'prattSingle'],
  ['streaming', { q: 'back babby', on_streaming: false, limit: 1 }, 'prattSingle'],
  ['genre, word correction', { q: 'blue nlie', genres: ['Jazz'], limit: 1 }, 'ptah'],
  // The excluded record ranks first: unfiltered, it would take the only place.
  // The format filter leaves out `lie`, whose title is closer.
  [
    'genre, word correction, excluding the first',
    { q: 'blue nlie', genres: ['Rock'], formats: ['cd'], limit: 1 },
    'nileRock',
  ],
];

// Song-title corrections against the name guess "Cat Power": [rule, typed, the guess listed, the corrected record's
// artist, its song, the ids in order]. The guess is record 1.
const COVERAGE = [
  ['a song that leaves a typed word out', 'cta power', true, 'Stereolab', 'Power', [1, 2]],
  [
    "a song whose missing word is in its record's names",
    'sterolab french disko',
    true,
    'Stereolab',
    'French Disko',
    [2, 1],
  ],
  [
    'a record with no song that counts, last',
    'been searching walter gibbons',
    true,
    'Stereolab',
    'Been Searching',
    [1, 2],
  ],
  ['such a record, with no name guess', 'been searching walter gibbons', false, 'Stereolab', 'Been Searching', [2]],
];

// [rule, album, the corrected words, the songs that show the record, the songs that only rank it], the record read as one
// of the word correction.
const DUKE = 'Duke Ellington & John Coltrane';
const SONG_READS = [
  ['a song holding every word', DUKE, ['sentimental', 'mood'], ['In a Sentimental Mood'], []],
  [
    "a song holding the words its record's names lack",
    DUKE,
    ['coltrane', 'sentimental'],
    [],
    ['In a Sentimental Mood'],
  ],
  ["no song, where the record's names hold every word", DUKE, ['coltrane', 'duke'], [], []],
  ['no song holding a word only inside a longer one', 'Moon', ['cat', 'moon'], [], []],
  ['no song, where a word is in neither', DUKE, ['coltrane', 'sentimental', 'journey'], [], []],
];

// [side folded, typed, the stored song, the other record's album]: the album is closer only if that side keeps its
// accents.
const ACCENTED = [
  ['stored text', 'maria tambein', 'María También', 'Maria'],
  // Unfolded, this shares with the song only the first letter of each word, so initials are closer.
  ['typed text', 'márïá támbíén', 'Maria Tambien', 'M T'],
];

const FIVE_COMMON_WORDS = 'love baby blue kids mood';

describe('shared catalog matcher song-title typo correction', () => {
  const sql = getTestDb();
  const artistIds = {};
  const ids = {};
  let modern;
  let classic;
  let plans;
  let leaked;
  let nothing;
  let filtered;
  let real;
  let classicGuess;
  let onePlace;
  let mistypedAlbum;
  let classicAlbum;
  let fullPage;
  let nextPage;
  let widerPage;
  let classicFullPage;
  let bothWays;
  let ranked;
  let timedOut;
  let off;
  let coverage;
  let split;
  let splitClassic;
  let splitPlace;
  let songReads;
  let omitted;
  let omittedClassic;
  let omittedPlace;
  let uncovered;

  const run = (input, env) =>
    runTsxDriver('tests/utils/run-song-title-typo-search.ts', [JSON.stringify(input)], {
      marker: 'SEARCH_RESULT',
      timeoutMs: 240000,
      env: {
        CATALOG_SHARED_MATCHER_ENABLED: 'true',
        CATALOG_TRACK_INDEX_MATCH_ENABLED: 'true',
        CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED: 'true',
        CATALOG_TRACK_SEARCH_CTA_ENABLED: 'true',
        CATALOG_TRACK_SEARCH_DISCOGS_ENABLED: 'false',
        ...env,
      },
    });

  const keyOf = (id) => Object.keys(ids).find((key) => ids[key] === id);
  const keys = (answer) => answer.rows.map((row) => keyOf(row.id)).filter(Boolean);
  const rowOf = (answer, key) => answer.rows.find((row) => row.id === ids[key]);

  beforeAll(async () => {
    for (const [index, name] of [...new Set(RECORDS.map(([, artist]) => artist))].entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
         VALUES ($1, $1, 'ST') RETURNING id`,
        [name]
      );
      artistIds[name] = row.id;
      for (const genre of [ROCK, JAZZ]) {
        await sql.unsafe(
          `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
           VALUES ($1, $2, $3)`,
          [row.id, genre, 2700 + index]
        );
      }
    }
    const tracks = [];
    for (const [index, [key, artist, album, titles, traits = {}]] of RECORDS.entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".library
           (artist_id, genre_id, format_id, album_title, code_number, artist_name, on_streaming)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [
          artistIds[artist],
          traits.genre ?? ROCK,
          traits.format ?? CD,
          album,
          700 + index,
          artist,
          traits.streaming ?? null,
        ]
      );
      ids[key] = row.id;
      if (titles.length > 0) {
        tracks.push({
          library_id: row.id,
          source: traits.source ?? 'compilation',
          source_batch: null,
          discogs_release_id: null,
          tracks: titles.map((title, i) => ({ title, position: `A${i + 1}`, artist_credits: [] })),
          fingerprint: 'probe',
        });
      }
    }

    const queries = TYPOS.map(([q]) => ({ q }));
    const answered = run({
      tracks,
      queries: [
        ...queries,
        ...queries.map((query) => ({ ...query, view: true })),
        ...NOTHING.map(([, query]) => query),
        ...FILTERED.map(([, query]) => query),
        { q: 'back baby' },
        { q: 'cross bones stile', view: true },
        { q: 'cross bones stile', limit: 1 },
        { q: 'refried ectoplazm' },
        { q: 'refried ectoplazm', view: true },
        { q: 'lovve songg' },
        { q: 'lovve songg', page: 1 },
        { q: 'lovve songg', limit: 10 },
        { q: 'lovve songg', view: true },
        { q: 'cros bonez style cat' },
        { q: 'cta power', limit: 20 },
        { q: 'cta power', view: true, limit: 20 },
        { q: 'cta power', limit: 1 },
        { q: 'coltrane sentimental mod', limit: 20 },
        { q: 'coltrane sentimental mod', view: true, limit: 20 },
        { q: 'coltrane sentimental mod', limit: 2 },
        { q: 'french diskko gibbons' },
      ],
      leak: 'cross bones stile',
      songReads: SONG_READS.map(([, album, alternatives]) => ({ album, alternatives })),
      closeness: [
        ...ACCENTED.map(([, q, title, album]) => ({
          q,
          names: [{ id: 1, artist_name: 'Stereolab', album_title: album }],
          corrected: [{ id: 2, artist_name: 'Hermanos Gutiérrez', album_title: 'El Bueno y el Malo' }],
          songs: [[2, [{ title, artist_credit: null }]]],
        })),
        ...COVERAGE.map(([, q, guessed, artist, title]) => ({
          q,
          names: guessed ? [{ id: 1, artist_name: 'Cat Power', album_title: 'Moon Pix' }] : [],
          corrected: [{ id: 2, artist_name: artist, album_title: 'Refried Ectoplasm' }],
          songs: [[2, [{ title, artist_credit: null }]]],
        })),
      ],
    });
    const answers = [...answered.answers];
    modern = answers.splice(0, TYPOS.length);
    classic = answers.splice(0, TYPOS.length);
    nothing = answers.splice(0, NOTHING.length);
    filtered = answers.splice(0, FILTERED.length);
    [real, classicGuess, onePlace, mistypedAlbum, classicAlbum] = answers.splice(0, 5);
    [fullPage, nextPage, widerPage, classicFullPage, bothWays] = answers.splice(0, 5);
    [omitted, omittedClassic, omittedPlace, split, splitClassic, splitPlace, uncovered] = answers;
    songReads = answered.songReads;
    leaked = answered.leaked;
    ranked = answered.ranked.slice(0, ACCENTED.length);
    coverage = answered.ranked.slice(ACCENTED.length);
    off = run({ queries }, { CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED: 'false' }).answers;

    // The title list, locked, holds the step's statement until its time limit. The connection's own limit is far longer.
    const guesses = { queries: [{ q: 'cross bones stile' }, { q: 'back babby' }] };
    await sql.begin(async (tx) => {
      await tx.unsafe(`LOCK TABLE "${SCHEMA}".library_song_title IN ACCESS EXCLUSIVE MODE`);
      const started = Date.now();
      const locked = run(guesses, { DB_STATEMENT_TIMEOUT_MS: '60000' });
      timedOut = { answers: locked.answers, elapsed: Date.now() - started };
    });
    timedOut.off = run(guesses, { CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED: 'false' }).answers;

    // A word list large enough that a plan reading it whole would show, with some of the typed words common.
    await sql.unsafe(`
      INSERT INTO "${SCHEMA}".library_song_word (word, records)
      SELECT 'qqfiller' || i, 1 FROM generate_series(1, 20000) AS i
      ON CONFLICT (word) DO NOTHING`);
    await sql.unsafe(`
      UPDATE "${SCHEMA}".library_song_word SET records = 60 WHERE word IN ('love', 'baby', 'blue', 'kids', 'mood')`);
    await sql.unsafe(`ANALYZE "${SCHEMA}".library_song_word`);
    ({ plans } = run({ explain: [...TYPOS.map(([q]) => q), FIVE_COMMON_WORDS] }));
  }, 600000);

  afterAll(async () => {
    const albumIds = Object.values(ids);
    const artists = Object.values(artistIds);
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artists)}`;
    // The lists were empty before this spec, and the job's code filled them for every record stored.
    for (const table of [
      'library_song_title_record',
      'library_song_title',
      'library_song_word',
      'library_search_text',
    ]) {
      await sql`DELETE FROM ${sql(SCHEMA)}.${sql(table)}`;
    }
  });

  test.each(TYPOS.map((typo, index) => [...typo, index]))(
    '%j finds %s in the first five and names %j',
    (_typed, record, title, index) => {
      const answer = modern[index];

      expect(answer.closest).toBe(true);
      expect(keys(answer).slice(0, 5)).toContain(record);
      expect(rowOf(answer, record).hints).toContainEqual(
        expect.objectContaining({ title, source: record === 'doga' ? 'discogs_release' : 'cta' })
      );
    }
  );

  test.each(TYPOS.map(([typed], index) => [typed, index]))(
    'GET /library/ answers %j with the same records and songs',
    (_typed, index) => {
      expect(classic[index].rows).toEqual(modern[index].rows);
    }
  );

  test.each(NOTHING.map(([rule, query], index) => [rule, query, index]))(
    'no record for %s: %j',
    (_rule, _query, index) => {
      expect(keys(nothing[index])).toEqual([]);
    }
  );

  test.each(FILTERED.map(([rule, query, record], index) => [rule, query, record, index]))(
    'the %s filter is applied ahead of the limit: %j',
    (_rule, _query, record, index) => {
      expect(keys(filtered[index])).toEqual([record]);
    }
  );

  test('a title typed correctly is a real match, not a close spelling', () => {
    expect(keys(real)).toContain('pratt');
    expect(real.closest).toBeFalsy();
  });

  test('a corrected title closer than a name guess is listed first, and the name guess names no song', () => {
    const answer = modern[TYPOS.findIndex(([typed]) => typed === 'cross bones stile')];

    expect(keys(answer)).toEqual(['moonPix', 'decoy']);
    expect(rowOf(answer, 'decoy').hints).toBeNull();
  });

  test('GET /library/ lists them in the same order', () => {
    expect(keys(classicGuess)).toEqual(['moonPix', 'decoy']);
  });

  test('a closer song title takes the place of a name guess that fills the page', () => {
    expect(keys(onePlace)).toEqual(['moonPix']);
  });

  test('a mistyped album title stays first above a record that only holds a like-named song', () => {
    expect(keys(mistypedAlbum)).toEqual(['ectoplasm', 'likeNamed']);
    expect(rowOf(mistypedAlbum, 'likeNamed').hints).toEqual([
      expect.objectContaining({ title: 'Refried Ectoplasm Theme' }),
    ]);
    expect(classicAlbum.rows).toEqual(mistypedAlbum.rows);
  });

  test('a record only the title correction found is scored when the word correction fills the page', () => {
    expect(keys(widerPage)[0]).toBe('loveSong');
    expect(keys(fullPage)[0]).toBe('loveSong');
    expect(classicFullPage.rows).toEqual(fullPage.rows);
  });

  test('the page limit applies to the merged list', () => {
    expect(fullPage.rows).toHaveLength(5);
    expect(fullPage.total).toBe(5);
    expect(nextPage.rows).toEqual([]);
  });

  test('a record both corrections found names the corrected title it holds', () => {
    expect(rowOf(bothWays, 'moonPix').hints).toEqual([expect.objectContaining({ title: 'Cross Bones Style' })]);
  });

  test.each(ACCENTED.map(([side, q, title], index) => [side, q, title, index]))(
    'closeness folds the %s: %j against %j',
    (_side, _q, _title, index) => {
      expect(ranked[index]).toEqual([2, 1]);
    }
  );

  test('a song that leaves the mistyped word out does not outrank the name guess that corrects it', () => {
    const answer = keys(omitted);

    // Every Cat Power record the name guess found comes first.
    expect(answer.slice(0, -1)).toContain('moonPix');
    expect(answer.at(-1)).toBe('powerSong');
    expect(rowOf(omitted, 'powerSong').hints).toEqual([expect.objectContaining({ title: 'Power' })]);
    expect(omittedClassic.rows).toEqual(omitted.rows);
    expect(keys(omittedPlace)).not.toContain('powerSong');
  });

  test("a song covering the typed words together with its record's artist ranks the record first", () => {
    expect(keys(split)[0]).toBe('duke');
    expect(keys(splitPlace)).toContain('duke');
    // The song only ranks the record: the response names none, as the word correction matched none.
    expect(rowOf(split, 'duke').hints).toBeNull();
    expect(splitClassic.rows).toEqual(split.rows);
  });

  test('a record whose words are spread over several songs still comes after the name guesses', () => {
    const answer = keys(split);

    expect(answer.indexOf('giant')).toBeGreaterThan(answer.indexOf('coltraneSound'));
    expect(keys(splitPlace)).not.toContain('giant');
  });

  test.each(SONG_READS.map(([rule, , words, shown, rankingOnly], index) => [rule, words, shown, rankingOnly, index]))(
    'the song read finds %s: %j',
    (_rule, _words, shown, rankingOnly, index) => {
      expect(songReads[index]).toEqual({ matched: shown, rankingOnly });
    }
  );

  test('a corrected title with a typed word left over still answers when there is no name guess', () => {
    expect(keys(uncovered)).toContain('ectoplasm');
  });

  test.each(COVERAGE.map(([rule, q, , , , order], index) => [rule, q, order, index]))(
    'ranks %s: %j as %j',
    (_rule, _q, order, index) => {
      expect(coverage[index]).toEqual(order);
    }
  );

  test('a step past its time limit leaves the answer the flag-off one', () => {
    expect(timedOut.answers).toEqual(timedOut.off);
    expect(keys(timedOut.answers[0])).toEqual(['decoy']);
    expect(timedOut.elapsed).toBeLessThan(30000);
  });

  test.each(TYPOS.map(([typed], index) => [typed, index]))('with the flag off %j names no song', (_typed, index) => {
    expect(off[index].rows.filter((row) => row.hints)).toEqual([]);
  });

  const planFor = (typed) => plans[[...TYPOS.map(([q]) => q), FIVE_COMMON_WORDS].indexOf(typed)];
  const wordBranch = (typed) => planFor(typed).filter((line) => line.includes('library_search_text'));

  test.each([...TYPOS.map(([q]) => q), FIVE_COMMON_WORDS])('the plan for %j never scans the word list', (typed) => {
    expect(planFor(typed).filter((line) => line.includes('Seq Scan on library_song_word'))).toEqual([]);
  });

  test('a strong title reads no row of the combined document', () => {
    expect(wordBranch('back babby').length).toBeGreaterThan(0);
    expect(wordBranch('back babby').filter((line) => !line.includes('never executed'))).toEqual([]);
  });

  test('a weak title does', () => {
    expect(wordBranch('blue nlie').some((line) => !line.includes('never executed'))).toBe(true);
  });

  test('the title threshold and the time limit stay with their transactions', () => {
    expect(leaked.connections).toBe(10);
    expect(leaked.thresholds).toEqual(['0.3']);
    expect(leaked.timeouts).toEqual(['5s']);
    expect(leaked.after).toEqual(leaked.before);
    expect(leaked.before).toContain(ids.decoy);
  });
});
