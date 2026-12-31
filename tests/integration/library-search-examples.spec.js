/**
 * `GET /library/search-examples`, and the set it builds, against Postgres.
 *
 * Over HTTP only the shape is checked: the server's matcher flags are off, and its set of the day may already be built.
 * The set itself is built by a child process with the flags on, at a time in 2041, so that the only plays in its window
 * are this spec's. Every name is made up, so that no other record answers its searches.
 */
const crypto = require('crypto');
const request = require('supertest')(`${process.env.TEST_HOST}:${process.env.PORT}`);
const { getTestDb } = require('../utils/db');
const { createAuthRequest } = require('../utils/test_helpers');
const { runTsxDriver } = require('../utils/run-tsx-driver');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const ROCK = 11;
const CD = 1;

// 6:00 AM Eastern is 11:00 UTC on these days.
const DAY = '2041-03-05';
const NEXT_DAY = '2041-03-06';
const NOWS = [`${DAY}T17:00:00Z`, `${NEXT_DAY}T17:00:00Z`];
const IN_BOTH_WINDOWS = '2041-03-01T17:00:00Z';
const AFTER_CUTOFF = `${DAY}T11:01:00Z`;

const PER_PARITY = 12;

/** Which days an artist id or label name may be used on, as the service decides it. */
const parity = (key) => crypto.createHash('sha256').update(String(key)).digest()[0] % 2;
const DAY_PARITY = (Date.parse(`${DAY}T00:00:00Z`) / 86400000) % 2;
const letters = (i) => String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26));
// Two labels for each day, so that each holds enough records to pass.
const labelWords = Array.from({ length: 40 }, (_, i) => `zxlabel${letters(i)}`);
const LABELS = [0, 1].flatMap((wanted) => labelWords.filter((word) => parity(word) === wanted).slice(0, 2));

describe('GET /library/search-examples', () => {
  test('answers with a date and the examples', async () => {
    const auth = createAuthRequest(request, global.access_token);
    const response = await auth.get('/library/search-examples').expect(200);

    expect(response.body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(response.body.examples).toEqual(expect.any(Object));
  });

  test('requires a token', async () => {
    await request.get('/library/search-examples').expect(401);
  });
});

describe('the daily example searches', () => {
  const sql = getTestDb();
  const artistIds = [];
  const albumIds = [];
  const flowsheetIds = [];
  /** Names that no example may hold: their only play is one that does not count. */
  const excluded = [];
  let answers;
  let again;

  const addArtist = async (name, index, codeLetters) => {
    const [{ id }] = await sql`
      INSERT INTO ${sql(SCHEMA)}.artists (artist_name, alphabetical_name, code_letters)
      VALUES (${name}, ${name}, ${codeLetters}) RETURNING id`;
    artistIds.push(id);
    await sql`
      INSERT INTO ${sql(SCHEMA)}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
      VALUES (${id}, ${ROCK}, ${4100 + index})`;
    return id;
  };

  const addRecord = async (artistId, artistName, albumTitle, label, track, lost = null) => {
    const [{ id }] = await sql`
      INSERT INTO ${sql(SCHEMA)}.library
        (artist_id, genre_id, format_id, album_title, code_number, artist_name, label, date_lost)
      VALUES (${artistId}, ${ROCK}, ${CD}, ${albumTitle}, ${albumIds.length + 1}, ${artistName}, ${label}, ${lost})
      RETURNING id`;
    albumIds.push(id);
    if (track) {
      await sql`
        INSERT INTO ${sql(SCHEMA)}.library_track_data (library_id, source, tracks, fingerprint)
        VALUES (${id}, 'override', ${sql.json([{ title: track, position: '1', artist_credits: [] }])}, 'probe')`;
      await sql`
        INSERT INTO ${sql(SCHEMA)}.library_track_index (library_id, search_doc)
        VALUES (${id}, to_tsvector('simple', ${track.toLowerCase()}))`;
    }
    return id;
  };

  const addPlay = async (albumId, artist, album, track, addTime) => {
    const [{ id }] = await sql`
      INSERT INTO ${sql(SCHEMA)}.flowsheet
        (play_order, entry_type, artist_name, album_title, track_title, request_flag, segue, album_id, add_time)
      VALUES (98765, 'track', ${artist}, ${album}, ${track}, false, false, ${albumId}, ${addTime})
      RETURNING id`;
    flowsheetIds.push(id);
  };

  /** An artist with a played record and one that is not, so that NOT has something to leave out. */
  const seedArtist = async (index, overrides = {}) => {
    const code = letters(index);
    const name = `Zxa${code} Zxb${code}`;
    const { playedAt = IN_BOTH_WINDOWS, linked = true, lost = null, codeLetters = 'QX' } = overrides;
    const id = await addArtist(name, index, codeLetters);
    const label = `${LABELS[index % LABELS.length]} Records`;
    const album = `Zxharbor${code}`;
    const track = `Zxnimbus${code} Zxdawn`;
    const albumId = await addRecord(id, name, album, label, track, lost);
    await addRecord(id, name, `Zxother${code}`, label, null);
    if (playedAt) await addPlay(linked ? albumId : null, name, album, track, playedAt);
    return { id, name: name.toLowerCase(), code };
  };

  beforeAll(async () => {
    const counts = [0, 0];
    let index = 0;
    while (Math.min(...counts) < PER_PARITY) {
      const { id } = await seedArtist(index++);
      counts[parity(id)]++;
    }

    // One artist for each rule that keeps a play out, on each parity, so that eligibility alone keeps neither out.
    const rules = [
      { playedAt: AFTER_CUTOFF },
      { linked: false },
      { lost: '2040-01-01T00:00:00Z' },
      { codeLetters: 'V/A' },
    ];
    for (const rule of rules) {
      const wanted = rule.playedAt ? [DAY_PARITY] : [0, 1];
      while (wanted.length > 0) {
        const artist = await seedArtist(index, { ...rule, playedAt: null });
        const at = wanted.indexOf(parity(artist.id));
        if (at >= 0) {
          wanted.splice(at, 1);
          const albumId = albumIds[albumIds.length - 2];
          await addPlay(
            rule.linked === false ? null : albumId,
            artist.name,
            `Zxharbor${artist.code}`,
            `Zxnimbus${artist.code} Zxdawn`,
            rule.playedAt ?? IN_BOTH_WINDOWS
          );
          excluded.push(artist);
        }
        index++;
      }
    }

    const run = () =>
      runTsxDriver('tests/utils/run-search-examples.ts', [JSON.stringify(NOWS)], {
        marker: 'EXAMPLES_RESULT',
        timeoutMs: 240000,
        env: {
          CATALOG_SHARED_MATCHER_ENABLED: 'true',
          CATALOG_TRACK_INDEX_MATCH_ENABLED: 'true',
          CATALOG_SEARCH_ALIAS_ENABLED: 'false',
        },
      });
    answers = run();
    again = run();
  }, 600000);

  afterAll(async () => {
    if (flowsheetIds.length > 0) await sql`DELETE FROM ${sql(SCHEMA)}.flowsheet WHERE id IN ${sql(flowsheetIds)}`;
    if (albumIds.length > 0) await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(albumIds)}`;
    if (artistIds.length > 0) {
      await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(artistIds)}`;
      await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(artistIds)}`;
    }
  });

  test('has all five lines on both days', () => {
    expect(answers.map(({ date }) => date)).toEqual([DAY, NEXT_DAY]);
    for (const { examples } of answers) {
      expect(Object.keys(examples).sort()).toEqual(['either', 'label', 'phrase', 'song', 'without']);
    }
  });

  test('every text finds rows that are not close spellings', () => {
    for (const { found } of answers) {
      for (const answer of Object.values(found)) {
        expect(answer.rows).toBeGreaterThan(0);
        expect(answer.closestSpelling).toBe(false);
      }
    }
  });

  test('the two days share no artist or label', () => {
    // The two letters each made-up name, album and title is told apart by.
    const codes = ({ label, ...lines }) =>
      Object.values(lines).flatMap((text) => [...text.matchAll(/zx(?:a|b|harbor|other|nimbus)([a-z]{2})/g)]);
    const [first, second] = answers.map(({ examples }) => new Set(codes(examples).map((match) => match[1])));

    expect([...first].filter((code) => second.has(code))).toEqual([]);
    expect(answers[0].examples.label).not.toBe(answers[1].examples.label);
  });

  test('a second process gives the same sets', () => {
    expect(again).toEqual(answers);
  });

  test('uses no play after the cutoff, unlinked, of a lost record, or under a filing heading', () => {
    const texts = answers.flatMap(({ examples }) => Object.values(examples)).join(' ');

    for (const { name, code } of excluded) {
      expect(texts).not.toContain(name);
      expect(texts).not.toMatch(new RegExp(`zx(harbor|nimbus)${code}`));
    }
  });
});
