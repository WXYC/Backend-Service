/**
 * The track hints (`matched_via`) of the shared catalog matcher's track levels, against Postgres: which tracks a result
 * names, in what order, and which results carry none.
 *
 * Most query words here are made up, so that no other spec's records answer them. Results are read through this spec's
 * own records only.
 */
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');
const { getTestDb } = require('../utils/db');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const CD = 1;

const CONTRACT = YAML.parse(fs.readFileSync(path.join(__dirname, '../../node_modules/@wxyc/shared/api.yaml'), 'utf8'))
  .components.schemas;

// Each artist's name variants.
const ARTISTS = {
  'Orb Hint Probe': [],
  'Stereolab Hint Probe': [],
  'Various Artists Hint Probe': [],
  'Cat Power Hint Probe': ['zhalvary', 'zhorbit'],
  'Upsetters Hint Probe': [],
};

const t = (title, position = null, ...artist_credits) => ({ title, position, artist_credits });

// [key, artist, album, source, tracks]
const RECORDS = [
  [
    'uforb',
    'Orb Hint Probe',
    'Zh Adventures',
    'override',
    [t('O.O.B.E.', 'A1'), t('Towers of Dub', 'B1'), t('Blue Room', 'B2')],
  ],
  [
    'credits',
    'Various Artists Hint Probe',
    'Zh Duets',
    'compilation',
    [t('Zhcredit', 'A1', 'Juana Molina', 'Jessica Pratt')],
  ],
  [
    'positions',
    'Various Artists Hint Probe',
    'Zh Numbers',
    'compilation',
    // Stored as the writer sorts them: as text, with none last.
    [t('Zhpos Ten', 'A10'), t('Zhpos Two', 'A2'), t('Zhpos Bare')],
  ],
  [
    'releaseOrder',
    'Stereolab Hint Probe',
    'Zh Sides',
    'album_metadata',
    [t('Zhside Bare'), t('Zhside Late', 'B1'), t('Zhside Early', 'A1')],
  ],
  [
    'mostWords',
    'Stereolab Hint Probe',
    'Zh Pairs',
    'override',
    [t('Zhone alone', '1'), t('Zhtwo alone', '2'), t('Zhone and Zhtwo', '3'), t('Neither', '4')],
  ],
  [
    'capped',
    'Stereolab Hint Probe',
    'Zh Many',
    'override',
    Array.from({ length: 12 }, (_, i) => t(`Zhmany ${i + 1}`, String(i + 1))),
  ],
  [
    'repeats',
    'Various Artists Hint Probe',
    'Zh Repeats',
    'compilation',
    [t('Zhsame', null, 'Juana Molina'), t('Zhsame', null, 'Juana Molina'), t('Zhsame', null, 'Cat Power')],
  ],
  ['byName', 'Stereolab Hint Probe', 'Zhtitle', 'override', [t('Zhtitle Reprise', '1')]],
  ['negated', 'Stereolab Hint Probe', 'Zh Not', 'override', [t('Zhkept', '1'), t('Zhdropped', '2')]],
  ['shortWord', 'Stereolab Hint Probe', 'Zh Short', 'override', [t('Zhpath to', '1'), t('Toward', '2')]],
  ['accent', 'Stereolab Hint Probe', 'Zh Accent', 'override', [t('(Zhablók)', '1')]],
  ['creditOnly', 'Various Artists Hint Probe', 'Zh Guests', 'compilation', [t('Untitled', '1', 'Zhguest')]],
  ['aliasAndTrack', 'Cat Power Hint Probe', 'Zh Moon', 'override', [t('Zhalvary', '1')]],
  // One word in the album title and another in one track, after tracks credited with the title's word.
  [
    'explains',
    'Various Artists Hint Probe',
    'Zhstomp Zhdeco',
    'compilation',
    [t('Zhbaby', '1', 'Zhdeco Force'), t('Zhtamale', '2', 'Zhdeco Force'), t('Zhonion Town', '3', 'Cat Power')],
  ],
  // Two words in the album title: a track may repeat them or hold the word they lack.
  [
    'goodTimes',
    'Various Artists Hint Probe',
    'Zhgood Zhtimes',
    'compilation',
    [t('Zhgood Zhtimes Reprise', '1'), t('Zhshoes', '2'), t('Zhgood Zhshoes', '3')],
  ],
  // One track holds more of the query's words, the other more of those the title lacks.
  [
    'lackingCount',
    'Various Artists Hint Probe',
    'Zhalpha Zhbeta',
    'compilation',
    [t('Zhalpha Zhbeta Zhgamma', '1'), t('Zhgamma Zhdelta', '2')],
  ],
  // The names hold one word inside a longer word of the title and another in the label alone.
  [
    'labelled',
    'Stereolab Hint Probe',
    'Megazhfoo',
    'override',
    [t('Zhfoo One', '1'), t('Zhbarlabel Two', '2'), t('Zhlacking Three', '3')],
  ],
  // The text search reads the word as two, so the track holds it though its text does not.
  ['split', 'Stereolab Hint Probe', 'Zh Split', 'override', [t('Zhleft Zhright', '1')]],
  ['orLeft', 'Stereolab Hint Probe', 'Zh Either', 'override', [t('Zhorleft', '1')]],
  ['orRight', 'Stereolab Hint Probe', 'Zh Or', 'override', [t('Zhorright', '1')]],
  ['unquoted', 'Stereolab Hint Probe', 'Zh Unquote', 'override', [t('Zhquoted Zhbare', '1')]],
  // "he" ends a title or a credit and "s" starts the next credit: `he's` crosses the two only.
  [
    'seam',
    'Various Artists Hint Probe',
    'Zh Seam',
    'compilation',
    [t('Zhsaid he', '1', 'Sun Zhra'), t('Zhother', '2', 'Zhasked he', 'Stereolab'), t('Zhgone', '3')],
  ],
  // The text search would take the bracketed words for a tag, and drop them.
  ['bracket', 'Stereolab Hint Probe', 'Zh Bracket', 'override', [t('Zhlead <Zhinside> Tail', '1')]],
  // Every track is credited to the record's artist, so each holds the artist's name.
  [
    'doubleSeven',
    'Upsetters Hint Probe',
    'Double Seven',
    'override',
    [t('Kentucky Skank', '1', 'Upsetters'), t('Jungle Lion', '2', 'Upsetters'), t('In The Iaah', '3', 'Upsetters')],
  ],
  [
    'compilation',
    'Various Artists Hint Probe',
    'Zh Radio Picks',
    'compilation',
    [
      t('la paradoja', '1', 'Juana Molina'),
      t('Back, Baby', '2', 'Jessica Pratt'),
      t('In a Sentimental Mood', '3', 'Duke Ellington', 'John Coltrane'),
      t('uno es \u00e1rbol', '4', 'Juana Molina'),
    ],
  ],
  // More tracks holding a word the names lack than are listed, after two credited tracks that hold none.
  [
    'cappedCredits',
    'Stereolab Hint Probe',
    'Zh Margerine',
    'override',
    [
      t('Cybele Reverie', '1', 'Stereolab'),
      t('Percolator', '2', 'Stereolab'),
      ...Array.from({ length: 12 }, (_, i) => t(`Miss Modular ${i + 1}`, String(i + 3), 'Stereolab')),
    ],
  ],
  // Found by its variant and by a compilation credit, and by no name or track level.
  ['fallback', 'Cat Power Hint Probe', 'Zh Fallback', null, []],
];

// [rule, q, record, expected hints as [title, position, artist_credit]]
const CASES = [
  ['words split across a name and a track', 'Orb Towers', 'uforb', [['Towers of Dub', 'B1', null]]],
  ['two credits make one hint naming both', 'zhcredit', 'credits', [['Zhcredit', 'A1', 'Juana Molina, Jessica Pratt']]],
  [
    'compilation positions compare numbers as numbers, with none last',
    'zhpos',
    'positions',
    [
      ['Zhpos Two', 'A2', null],
      ['Zhpos Ten', 'A10', null],
      ['Zhpos Bare', null, null],
    ],
  ],
  [
    'pinned tracks keep their stored order, with none last',
    'zhside',
    'releaseOrder',
    [
      ['Zhside Late', 'B1', null],
      ['Zhside Early', 'A1', null],
      ['Zhside Bare', null, null],
    ],
  ],
  [
    'the tracks holding the most words come first',
    'zhone zhtwo',
    'mostWords',
    [
      ['Zhone and Zhtwo', '3', null],
      ['Zhone alone', '1', null],
      ['Zhtwo alone', '2', null],
    ],
  ],
  ['at most ten', 'zhmany', 'capped', Array.from({ length: 10 }, (_, i) => [`Zhmany ${i + 1}`, `${i + 1}`, null])],
  [
    'only the track with a word the names lack is listed, though earlier ones hold another word',
    'zhdeco zhonion',
    'explains',
    [['Zhonion Town', '3', 'Cat Power']],
  ],
  [
    'a word the names lack counts before all the words held, which then settle ties',
    'zhgood zhtimes zhshoes',
    'goodTimes',
    [
      ['Zhgood Zhshoes', '3', null],
      ['Zhshoes', '2', null],
    ],
  ],
  [
    'the track holding more of the words the names lack comes first',
    'zhalpha zhbeta zhgamma zhdelta',
    'lackingCount',
    [
      ['Zhgamma Zhdelta', '2', null],
      ['Zhalpha Zhbeta Zhgamma', '1', null],
    ],
  ],
  [
    'the names hold a word as the match reads them, inside a word or in the label',
    'zhfoo zhbarlabel zhlacking',
    'labelled',
    [['Zhlacking Three', '3', null]],
  ],
  ['a word does not match across a title and a credit, or two credits', "he's", 'seam', null],
  ['nor beside a word of letters alone', "he's zhgone", 'seam', [['Zhgone', '3', null]]],
  ['a bracket is read as a space', 'zhinside', 'bracket', [['Zhlead <Zhinside> Tail', '1', null]]],
  ['a word the search splits is still found', 'zhleft;zhright', 'split', [['Zhleft Zhright', '1', null]]],
  ['the first OR branch', 'zhorleft OR zhorright', 'orLeft', [['Zhorleft', '1', null]]],
  ['a later OR branch', 'zhorleft OR zhorright', 'orRight', [['Zhorright', '1', null]]],
  ['a query retried without its quotes', '"zhquoted" zhbare', 'unquoted', [['Zhquoted Zhbare', '1', null]]],
  [
    'one title and credit show once',
    'zhsame',
    'repeats',
    [
      ['Zhsame', null, 'Juana Molina'],
      ['Zhsame', null, 'Cat Power'],
    ],
  ],
  ['a record its names alone match has none', 'zhtitle', 'byName', null],
  ['a negated word gives none', 'zhkept NOT zhabsent', 'negated', [['Zhkept', '1', null]]],
  ['a two-letter word names whole words only', 'zhpath to', 'shortWord', [['Zhpath to', '1', null]]],
  ['case, accents and punctuation are ignored', 'ZHABlok', 'accent', [['(Zhablók)', '1', null]]],
  ['a credit counts as the index counts it', 'zhguest', 'creditOnly', [['Untitled', '1', 'Zhguest']]],
  ['an alias record a track matches too', 'zhalvary', 'aliasAndTrack', [['Zhalvary', '1', null]]],
  [
    'an artist and a song title list that song alone',
    'upsetters jungle lion',
    'doubleSeven',
    [['Jungle Lion', '2', 'Upsetters']],
  ],
  ['a song title alone', 'jungle lion', 'doubleSeven', [['Jungle Lion', '2', 'Upsetters']]],
  [
    "a compilation searched by a credited artist lists that artist's tracks",
    'juana molina',
    'compilation',
    [
      ['la paradoja', '1', 'Juana Molina'],
      ['uno es \u00e1rbol', '4', 'Juana Molina'],
    ],
  ],
  [
    'two tracks each explaining a word are both listed, the one explaining more first',
    'upsetters jungle lion kentucky',
    'doubleSeven',
    [
      ['Jungle Lion', '2', 'Upsetters'],
      ['Kentucky Skank', '1', 'Upsetters'],
    ],
  ],
  [
    'at most ten of the tracks that explain the match',
    'stereolab modular',
    'cappedCredits',
    Array.from({ length: 10 }, (_, i) => [`Miss Modular ${i + 1}`, `${i + 3}`, 'Stereolab']),
  ],
];

describe('shared catalog matcher track hints', () => {
  const sql = getTestDb();
  const artistIds = {};
  const ids = {};
  let answers;
  let fallback;
  let views;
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

  const rowOf = (answer, key) => answer.rows.find((row) => row.id === ids[key]);
  const shown = (hints) => hints?.map((hint) => [hint.title, hint.position, hint.artist_credit]) ?? null;

  beforeAll(async () => {
    for (const [index, [name, variants]] of Object.entries(ARTISTS).entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
         VALUES ($1, $1, 'QJ') RETURNING id`,
        [name]
      );
      artistIds[name] = row.id;
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES ($1, $2, $3)`,
        [row.id, ROCK, 2100 + index]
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
    for (const [index, [key, artist, album, source, tracks]] of RECORDS.entries()) {
      const [row] = await sql.unsafe(
        `INSERT INTO "${SCHEMA}".library (artist_id, genre_id, format_id, album_title, code_number, artist_name, label)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [artistIds[artist], ROCK, CD, album, 700 + index, artist, key === 'labelled' ? 'Zhbarlabel' : null]
      );
      ids[key] = row.id;
      if (!source) continue;
      await sql`INSERT INTO ${sql(SCHEMA)}.library_track_data (library_id, source, tracks, fingerprint)
        VALUES (${row.id}, ${source}, ${sql.json(tracks)}, 'probe')`;
      // Titles and credits space joined, with no gap between them and `<` blanked: as a record indexed with no gap is.
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".library_track_index (library_id, search_doc)
         VALUES ($1, to_tsvector('simple', "${SCHEMA}".fold_artist_name($2)))`,
        [
          row.id,
          tracks
            .flatMap((track) => [track.title, ...track.artist_credits])
            .join(' ')
            .replaceAll('<', ' '),
        ]
      );
    }
    await sql.unsafe(
      `INSERT INTO "${SCHEMA}".compilation_track_artist (library_id, artist_name, track_title)
       VALUES ($1, 'Juana Molina', 'zhorbit')`,
      [ids.fallback]
    );

    [fallback, views, ...answers] = run([
      { q: 'zhorbit' },
      { q: 'Orb Towers', view: true },
      ...CASES.map(([, q]) => ({ q })),
    ]);
    off = run([{ q: 'Orb Towers' }, { q: 'zhalvary' }], { CATALOG_TRACK_INDEX_MATCH_ENABLED: 'false' });
  }, 600000);

  afterAll(async () => {
    const albumIds = Object.values(ids);
    const artists = Object.values(artistIds);
    await sql`DELETE FROM ${sql(SCHEMA)}.compilation_track_artist WHERE library_id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(albumIds)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artist_search_alias WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artists)}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artists)}`;
  });

  test.each(CASES.map((testCase, index) => [...testCase, index]))('%s: %j', (_rule, _q, key, expected, index) => {
    const row = rowOf(answers[index], key);

    expect(row).toBeDefined();
    expect(shown(row.hints)).toEqual(expected);
  });

  test.each([
    ['uforb', 'Orb Towers', 'discogs_release'],
    ['releaseOrder', 'zhside', 'discogs_release'],
    ['positions', 'zhpos', 'cta'],
  ])('%s: the source follows the stored source', (key, q, source) => {
    const { hints } = rowOf(answers[CASES.findIndex(([, query]) => query === q)], key);

    expect(new Set(hints.map((hint) => hint.source))).toEqual(new Set([source]));
  });

  test('every hint fits the contract, with title, credit, position and source only', () => {
    const hints = [...answers, views].flatMap((answer) => answer.rows.flatMap((row) => row.hints ?? []));
    const { properties, required } = CONTRACT.TrackMatchHint;

    expect(hints.length).toBeGreaterThan(0);
    for (const hint of hints) {
      expect(Object.keys(hint).sort()).toEqual(['artist_credit', 'position', 'source', 'title']);
      expect(Object.keys(properties)).toEqual(expect.arrayContaining(Object.keys(hint)));
      expect(Object.keys(hint)).toEqual(expect.arrayContaining(required));
      expect(CONTRACT.TrackMatchSource.enum).toContain(hint.source);
      expect(typeof hint.title).toBe('string');
    }
  });

  test('a matcher record the compilation fallback finds keeps the fallback hint, once', () => {
    expect(rowOf(fallback, 'fallback').hints.map((hint) => [hint.title, hint.source])).toEqual([['zhorbit', 'cta']]);
    expect(fallback.rows.filter((row) => row.id === ids.fallback)).toHaveLength(1);
  });

  test("GET /library/'s search sends the hints, beside its view-only columns", () => {
    const view = views.views.find((row) => row.id === ids.uforb);

    expect(shown(view.matched_via)).toEqual([['Towers of Dub', 'B1', null]]);
    for (const column of [
      'alphabetical_name',
      'legacy_release_id',
      'discogs_artist_id',
      'musicbrainz_artist_id',
      'wikidata_qid',
      'spotify_artist_id',
      'apple_music_artist_id',
      'bandcamp_id',
    ]) {
      expect(view).toHaveProperty(column);
    }
  });

  test("when the record's names hold every word, every track holding one is listed", () => {
    const hints = runTsxDriver(
      'tests/utils/run-track-hints.ts',
      [JSON.stringify({ ids: [ids.doubleSeven], words: ['upsetters', 'double'] })],
      { marker: 'HINTS_RESULT', timeoutMs: 240000 }
    );

    expect(shown(hints[ids.doubleSeven])).toEqual([
      ['Kentucky Skank', '1', 'Upsetters'],
      ['Jungle Lion', '2', 'Upsetters'],
      ['In The Iaah', '3', 'Upsetters'],
    ]);
  });

  test('with the track flag off, no record has a track hint', () => {
    expect(off.flatMap((answer) => answer.rows.filter((row) => row.id !== ids.fallback && row.hints))).toEqual([]);
  });
});
