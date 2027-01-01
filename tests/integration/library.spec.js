const request = require('supertest')(`${process.env.TEST_HOST}:${process.env.PORT}`);
const { createAuthRequest, expectErrorContains, expectFields, expectArray } = require('../utils/test_helpers');
const { getTestDb } = require('../utils/db');

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';

/**
 * Real teardown for rotation rows a test created (BS#2109).
 *
 * `PATCH /library/rotation` (killRotation) only stamps `kill_date` — the row
 * survives, and `GET /library/rotation/uncatalogued` is deliberately not
 * kill_date-filtered, so a "cleaned up" row stays in the cataloging backlog
 * permanently and pollutes every later assertion about queue contents.
 * DELETE is the only teardown that actually removes it. The pool is shared
 * with the rest of the integration suite; do NOT close it here.
 */
async function deleteRotationRows(rotationIds) {
  const ids = rotationIds.filter((id) => typeof id === 'number');
  if (ids.length === 0) return;
  const sql = getTestDb();
  await sql`DELETE FROM ${sql(SCHEMA)}.rotation WHERE id IN ${sql(ids)}`;
}

/**
 * Genre-11 call letters whose contents the BS#2489 code-bucket browse tests
 * assert exactly. Any other test in this file that files an artist into
 * genre 11 must keep out of them (BS#3799).
 */
const BS2489_BROWSE_LETTERS = { bucket: 'ZQ', solo: 'ZS', empty: 'ZX' };

/**
 * Two call letters drawn from the clock, never one of the BS#2489 browse
 * buckets. A clock suffix that lands on one is reversed (`ZQ` -> `QZ`), which
 * no browse bucket is.
 */
function clockCodeLetters(now = Date.now()) {
  const suffix = now.toString(36).toUpperCase().slice(-2);
  return Object.values(BS2489_BROWSE_LETTERS).includes(suffix) ? `${suffix[1]}${suffix[0]}` : suffix;
}

/**
 * Library Endpoints Integration Tests
 *
 * Tests for:
 * - GET /library - Fuzzy search for albums
 * - POST /library - Add album to library
 * - GET /library/rotation - Get active rotations
 * - POST /library/rotation - Add album to rotation
 * - PATCH /library/rotation - Kill rotation entry
 * - POST /library/artists - Add artist
 * - GET /library/formats - Get all formats
 * - POST /library/formats - Add format
 * - GET /library/genres - Get all genres
 * - POST /library/genres - Add genre
 * - GET /library/info - Get album info
 */

describe('Library Catalog', () => {
  let auth;

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
  });

  describe('GET /library (Fuzzy Search)', () => {
    test('searches by artist name', async () => {
      const res = await auth.get('/library').query({ artist_name: 'Built to Spill' }).expect(200);

      expectArray(res);
      expect(res.body.length).toBeGreaterThan(0);
    });

    test('searches by album title', async () => {
      const res = await auth.get('/library').query({ album_title: 'Keep it Like a Secret' }).expect(200);

      expectArray(res);
      expect(res.body.length).toBeGreaterThan(0);
    });

    test('searches by both artist and album', async () => {
      const res = await auth
        .get('/library')
        .query({ artist_name: 'Built to Spill', album_title: 'Keep it' })
        .expect(200);

      expectArray(res);
    });

    test('limits results with n parameter', async () => {
      const res = await auth.get('/library').query({ artist_name: 'a', n: 3 }).expect(200);

      expectArray(res);
      expect(res.body.length).toBeLessThanOrEqual(3);
    });

    test('returns 400 when no search parameters provided', async () => {
      const res = await auth.get('/library').expect(400);

      expectErrorContains(res, 'Missing query parameter');
    });

    test('returns empty array when no results found', async () => {
      const res = await auth.get('/library').query({ artist_name: 'xyznonexistentartist123' }).expect(200);

      expectArray(res);
      expect(res.body.length).toBe(0);
    });

    test('code pair alone is not a query shape and returns 400', async () => {
      const res = await auth.get('/library').query({ code_letters: 'BUI', code_artist_number: '1' }).expect(400);

      expectErrorContains(res, 'Missing query parameter');
    });

    test('returns nested reconciled_identity (no flat external-ID columns)', async () => {
      const res = await auth.get('/library').query({ artist_name: 'Built to Spill' }).expect(200);

      expectArray(res);
      // Built to Spill is in the seed fixture, so an empty result here means a
      // schema/seed regression rather than a missing-shape test.
      expect(res.body.length).toBeGreaterThan(0);
      const row = res.body[0];
      expect(row).toHaveProperty('reconciled_identity');
      expect(row).not.toHaveProperty('discogs_artist_id');
      expect(row).not.toHaveProperty('musicbrainz_artist_id');
      expect(row).not.toHaveProperty('wikidata_qid');
      expect(row).not.toHaveProperty('spotify_artist_id');
      expect(row).not.toHaveProperty('apple_music_artist_id');
      expect(row).not.toHaveProperty('bandcamp_id');
    });
  });

  describe('POST /library (Add Album)', () => {
    test('adds album with existing artist_name', async () => {
      const res = await auth
        .post('/library')
        .send({
          album_title: `Test Album ${Date.now()}`,
          artist_name: 'Built to Spill',
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
        })
        .expect(201);

      expectFields(res.body, 'id', 'album_title');
      expect(res.body.album_title).toContain('Test Album');
    });

    // BS#2587: the server-assigned code_number is scoped to (artist_id,
    // genre_id), not just artist_id -- an artist with releases in two genres
    // has two independently-numbered shelves.
    //
    // `insertAlbum` itself never checks `genre_artist_crossreference` (it
    // will happily insert a `library` row against a genre the artist has no
    // membership in), and `addAlbum` only consults membership on the
    // `artist_name` branch, via `artistIdFromName`'s join to that table --
    // a request that supplies `artist_id` directly skips the check entirely.
    // So a library row filed under a genre with no matching crossreference
    // is reachable through a real Backend write path, not a hypothetical one.
    // `genre_artist_crossreference` itself has two writers:
    // `insertArtistWithGenreCrossreference` (one row per artist, reached from
    // TWO routes -- `addArtist` for `POST /library/artists`, and
    // `createLibraryFiling`'s create-artist arm for `POST /library/filings`,
    // which threads the caller's `tx`) and `jobs/library-etl/job.ts`'s
    // `ensureGenreArtistCrossref` (the legacy tubafrenzy import, upserted per
    // crossreference row on every run) -- the latter is what makes a
    // multi-genre artist (one `artist_id`, several crossreference rows) a
    // real, legacy-imported shape (see the `artist_genre_key` uniqueness note
    // a few tests down). The fixture seeds the second membership directly,
    // the same way that test does, rather than depending on the ETL job.
    test('auto-generates code_number scoped to the release genre, not the artist-wide max', async () => {
      const uniq = Date.now();
      const artist = await auth
        .post('/library/artists')
        .send({
          artist_name: `Post Genre Scope Artist ${uniq}`,
          code_letters: 'PG',
          genre_id: 11,
          code_number: 9500 + (uniq % 500),
        })
        .expect(201);

      const sql = getTestDb();
      await sql.unsafe(
        `INSERT INTO ${SCHEMA}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES (${artist.body.id}, 15, ${9000 + (uniq % 500)})`
      );

      try {
        const rock1 = await auth
          .post('/library')
          .send({
            album_title: `Post Genre Scope Rock 1 ${uniq}`,
            artist_id: artist.body.id,
            label: 'Test Label',
            genre_id: 11,
            format_id: 1,
          })
          .expect(201);
        expect(rock1.body.code_number).toBe(1);

        const rock2 = await auth
          .post('/library')
          .send({
            album_title: `Post Genre Scope Rock 2 ${uniq}`,
            artist_id: artist.body.id,
            label: 'Test Label',
            genre_id: 11,
            format_id: 1,
          })
          .expect(201);
        expect(rock2.body.code_number).toBe(2);

        // Same artist, already-established second genre (via the
        // crossreference seeded above): the shelf is empty, so this must
        // land at 1 -- a genre-blind generator would have proposed 3.
        const electronic1 = await auth
          .post('/library')
          .send({
            album_title: `Post Genre Scope Electronic 1 ${uniq}`,
            artist_id: artist.body.id,
            label: 'Test Label',
            genre_id: 15,
            format_id: 1,
          })
          .expect(201);
        expect(electronic1.body.code_number).toBe(1);
      } finally {
        await sql.unsafe(
          `DELETE FROM ${SCHEMA}.genre_artist_crossreference WHERE artist_id = ${artist.body.id} AND genre_id = 15`
        );
      }
    });

    // BS#1963: a Backend-sourced catalog add mints its own legacy_release_id
    // from a Postgres sequence floored at 1,000,000, above the tubafrenzy id
    // space (legacy max ~72,276), so the Backend-authored library.db producer
    // can emit a stored `legacy_release_id AS id` without colliding with the
    // legacy surrogate keys. The minted id must also resolve the same row
    // through the BS#1880 legacy-keyed front door (GET /library/info).
    test('mints legacy_release_id >= 1,000,000 on add and resolves via /library/info', async () => {
      const res = await auth
        .post('/library')
        .send({
          album_title: `Legacy Mint Test ${Date.now()}`,
          artist_name: 'Built to Spill',
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
        })
        .expect(201);

      expect(res.body).toHaveProperty('legacy_release_id');
      const minted = res.body.legacy_release_id;
      expect(typeof minted).toBe('number');
      expect(minted).toBeGreaterThanOrEqual(1000000);

      try {
        const info = await auth.get('/library/info').query({ legacy_release_id: minted }).expect(200);
        expect(info.body.id).toBe(res.body.id);
      } finally {
        // Clean up the row this test inserted (the pool is shared with the
        // rest of the integration suite; do NOT close it).
        const sql = getTestDb();
        await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id = ${res.body.id}`;
      }
    });

    test('returns 400 when album_title is missing', async () => {
      const res = await auth
        .post('/library')
        .send({
          artist_id: 1,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
        })
        .expect(400);

      expectErrorContains(res, 'Missing Parameters');
    });

    // BS#2410: `label` left the required set — `label_id` satisfies it too —
    // so the 400 here is for a body carrying neither.
    test('returns 400 when both label and label_id are missing', async () => {
      const res = await auth
        .post('/library')
        .send({
          album_title: 'Test Album',
          artist_id: 1,
          genre_id: 11,
          format_id: 1,
        })
        .expect(400);

      expectErrorContains(res, 'Missing Parameters');
    });

    test('returns 400 when genre_id is missing', async () => {
      const res = await auth
        .post('/library')
        .send({
          album_title: 'Test Album',
          artist_id: 1,
          label: 'Test Label',
          format_id: 1,
        })
        .expect(400);

      expectErrorContains(res, 'Missing Parameters');
    });

    test('returns 400 when format_id is missing', async () => {
      const res = await auth
        .post('/library')
        .send({
          album_title: 'Test Album',
          artist_id: 1,
          label: 'Test Label',
          genre_id: 11,
        })
        .expect(400);

      expectErrorContains(res, 'Missing Parameters');
    });

    test('returns 400 when neither artist_id nor artist_name provided', async () => {
      const res = await auth
        .post('/library')
        .send({
          album_title: 'Test Album',
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
        })
        .expect(400);

      expectErrorContains(res, 'Missing Parameters');
    });

    /**
     * BS#2410 item 3 — the release call code becomes operator-supplied.
     *
     * Before this, `addAlbum` overwrote `code_number` with
     * `generateAlbumCodeNumber(artist_id)` unconditionally, so a sent value
     * was discarded silently and the request succeeded with a server-assigned
     * number. The smallint bound is what makes the passthrough safe:
     * `library.code_number` is a Postgres smallint, so 40000 would otherwise
     * reach PG as SQLSTATE 22003 → 500.
     *
     * Rows are deleted in `afterAll` rather than left behind: the numbers
     * these tests pick sit far above the seeded catalog, and
     * `generateAlbumCodeNumber` is MAX+1 per artist, so a surviving row would
     * push every later add for the same artist into the same range.
     */
    describe('operator-supplied call code (BS#2410)', () => {
      const createdAlbumIds = [];

      const addAlbumBody = (overrides) => ({
        album_title: `Call Code ${Date.now()}${Math.random()}`,
        artist_name: 'Built to Spill',
        label: 'Test Label',
        genre_id: 11,
        format_id: 1,
        ...overrides,
      });

      afterAll(async () => {
        if (createdAlbumIds.length === 0) return;
        const sql = getTestDb();
        await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(createdAlbumIds)}`;
      });

      test('persists a client-supplied code_number and code_volume_letters', async () => {
        const res = await auth
          .post('/library')
          .send(addAlbumBody({ code_number: 12345, code_volume_letters: 'B' }))
          .expect(201);
        createdAlbumIds.push(res.body.id);

        const sql = getTestDb();
        const [row] = await sql`
          SELECT code_number, code_volume_letters FROM ${sql(SCHEMA)}.library WHERE id = ${res.body.id}
        `;
        expect(row.code_number).toBe(12345);
        expect(row.code_volume_letters).toBe('B');
      });

      test('falls back to the generated code_number when omitted, leaving volume letters NULL', async () => {
        const res = await auth.post('/library').send(addAlbumBody({})).expect(201);
        createdAlbumIds.push(res.body.id);

        const sql = getTestDb();
        const [row] = await sql`
          SELECT code_number, code_volume_letters FROM ${sql(SCHEMA)}.library WHERE id = ${res.body.id}
        `;
        expect(typeof row.code_number).toBe('number');
        expect(row.code_number).toBeGreaterThanOrEqual(1);
        expect(row.code_volume_letters).toBeNull();
      });

      // 32768 and 40000 are out of smallint range; 0 and -1 are out of the
      // call-number range. Every one of them was a silent no-op before this
      // ticket, not a 500 — the 500 only becomes reachable once the
      // passthrough above is wired.
      test.each([0, -1, 32768, 40000, 1.5])('rejects code_number %p with a 400', async (code_number) => {
        const res = await auth.post('/library').send(addAlbumBody({ code_number })).expect(400);
        expectErrorContains(res, 'code_number');
      });

      test('rejects code_volume_letters longer than the varchar(4) column', async () => {
        const res = await auth
          .post('/library')
          .send(addAlbumBody({ code_volume_letters: 'ABCDE' }))
          .expect(400);
        expectErrorContains(res, 'code_volume_letters');
      });
    });

    /**
     * BS#2410 item 3 / rotation-import plan D5 — `label_id` alone satisfies
     * the label requirement, with Backend resolving `labels.label_name` for
     * the denormalized `library.label` column rather than upserting a second
     * labels row. Before this, a body without `label` was rejected outright.
     */
    describe('label_id satisfies the label requirement (BS#2410)', () => {
      const createdAlbumIds = [];

      afterAll(async () => {
        if (createdAlbumIds.length === 0) return;
        const sql = getTestDb();
        await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(createdAlbumIds)}`;
      });

      test('creates a release from label_id alone and denormalizes the resolved name', async () => {
        const labelName = `Sonamos ${Date.now()}`;
        // Mint the labels row through the existing text path, then re-use its
        // id the way the import screen does — carrying the rotation row's
        // label_id with no label text at all.
        const seed = await auth
          .post('/library')
          .send({
            album_title: `Label Seed ${Date.now()}`,
            artist_name: 'Built to Spill',
            label: labelName,
            genre_id: 11,
            format_id: 1,
          })
          .expect(201);
        createdAlbumIds.push(seed.body.id);
        expect(seed.body.label_id).toEqual(expect.any(Number));

        const res = await auth
          .post('/library')
          .send({
            album_title: `Label Carry ${Date.now()}`,
            artist_name: 'Built to Spill',
            label_id: seed.body.label_id,
            genre_id: 11,
            format_id: 1,
          })
          .expect(201);
        createdAlbumIds.push(res.body.id);

        expect(res.body.label_id).toBe(seed.body.label_id);
        expect(res.body.label).toBe(labelName);

        const sql = getTestDb();
        const [row] = await sql`
          SELECT label, label_id FROM ${sql(SCHEMA)}.library WHERE id = ${res.body.id}
        `;
        expect(row.label).toBe(labelName);
        expect(row.label_id).toBe(seed.body.label_id);
      });

      test('rejects a dangling label_id with the established wording', async () => {
        const res = await auth
          .post('/library')
          .send({
            album_title: `Dangling Label ${Date.now()}`,
            artist_name: 'Built to Spill',
            label_id: 99999999,
            genre_id: 11,
            format_id: 1,
          })
          .expect(400);

        expectErrorContains(res, 'label_id does not reference an existing label');
      });
    });
  });
});

describe('Library Rotation', () => {
  let auth;

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
  });

  describe('GET /library/rotation', () => {
    test('returns rotation as an array', async () => {
      const res = await auth.get('/library/rotation').expect(200);

      expectArray(res);
    });

    test('rotation entries have expected fields', async () => {
      const res = await auth.get('/library/rotation').expect(200);

      if (res.body.length > 0) {
        expectFields(
          res.body[0],
          'id',
          'artist_name',
          'alphabetical_name',
          'album_title',
          'rotation_bin',
          'rotation_id'
        );
      }
    });

    test('rotation entries return nested reconciled_identity (no flat external-ID columns)', async () => {
      const res = await auth.get('/library/rotation').expect(200);

      if (res.body.length > 0) {
        const row = res.body[0];
        expect(row).toHaveProperty('reconciled_identity');
        expect(row).not.toHaveProperty('discogs_artist_id');
        expect(row).not.toHaveProperty('musicbrainz_artist_id');
        expect(row).not.toHaveProperty('wikidata_qid');
        expect(row).not.toHaveProperty('spotify_artist_id');
        expect(row).not.toHaveProperty('apple_music_artist_id');
        expect(row).not.toHaveProperty('bandcamp_id');
      }
    });

    // The shape fixture (tests/fixtures/shape.sql, BS#701) seeds 3 duplicate
    // active rotation groups + 2 NULL-album_id rows. The next two tests
    // assert the read-side fix for #694 (dedup) + #689 (NULL-album surface).

    test('collapses duplicate active rows per (album_id, rotation_bin) to one (#694)', async () => {
      const res = await auth.get('/library/rotation').expect(200);

      // Group fixture rotation rows by (album_id, rotation_bin) for the
      // shape-fixture albums (id range 7000-7099). Each group should
      // resolve to exactly one row in the response.
      const fixtureRows = res.body.filter((r) => r.id !== null && r.id >= 7000 && r.id < 7100);
      const groups = new Map();
      for (const row of fixtureRows) {
        const key = `${row.id}|${row.rotation_bin}`;
        groups.set(key, (groups.get(key) || 0) + 1);
      }
      for (const [key, count] of groups.entries()) {
        expect({ key, count }).toEqual({ key, count: 1 });
      }

      // Specifically: album 7000 in bin 'H' had 3 active rows in the
      // fixture; assert the response has exactly one entry with the
      // most-recent rotation_add_date.
      const album7000H = res.body.filter((r) => r.id === 7000 && r.rotation_bin === 'H');
      expect(album7000H).toHaveLength(1);
      expect(album7000H[0].rotation_add_date).toBe('2024-08-22');
    });

    test('surfaces rotation rows with NULL album_id using denormalized snapshot fields (#689)', async () => {
      const res = await auth.get('/library/rotation').expect(200);

      // The shape fixture seeds NULL-album rotation rows that all start
      // with 'Shape Fixture Orphan' in artist_name. After #862's hash-
      // partitioned dedup, the two rows in Orphan One's (artist, album,
      // bin) group collapse to one, leaving 2 distinct fixture orphans.
      const orphans = res.body.filter((r) => r.id === null);
      expect(orphans.length).toBeGreaterThanOrEqual(2);

      const fixtureOrphans = orphans.filter((r) => r.artist_name && r.artist_name.startsWith('Shape Fixture Orphan'));
      expect(fixtureOrphans).toHaveLength(2);

      const orphanOne = fixtureOrphans.find((r) => r.artist_name === 'Shape Fixture Orphan One');
      expect(orphanOne).toBeDefined();
      expect(orphanOne).toMatchObject({
        id: null,
        artist_name: 'Shape Fixture Orphan One',
        album_title: 'Shape Fixture Orphan Album One',
        rotation_bin: 'L',
      });

      const orphanTwo = fixtureOrphans.find((r) => r.artist_name === 'Shape Fixture Orphan Two');
      expect(orphanTwo).toBeDefined();
      expect(orphanTwo).toMatchObject({
        id: null,
        artist_name: 'Shape Fixture Orphan Two',
        album_title: 'Shape Fixture Orphan Album Two',
        rotation_bin: 'M',
      });
    });

    test('serves genre_id and code_volume_letters from library, null on an unlinked row (BS#2917)', async () => {
      const res = await auth.get('/library/rotation').expect(200);

      // Album 7000 is filed in genre 11 with no volume letter.
      const linked = res.body.find((r) => r.id === 7000 && r.rotation_bin === 'H');
      expect(linked).toMatchObject({ genre_id: 11, code_volume_letters: null });

      // A NULL-album rotation row has no library row to read either from.
      const orphan = res.body.find((r) => r.artist_name === 'Shape Fixture Orphan One');
      expect(orphan).toMatchObject({ id: null, genre_id: null, code_volume_letters: null });
    });

    test('returns library.artwork_url, null for unlinked rows, and withholds artwork when discogs_unavailable is true (BS#4019)', async () => {
      const sql = getTestDb();
      const [original] = await sql`
        SELECT artwork_url, discogs_unavailable, discogs_unavailable_note
        FROM ${sql(SCHEMA)}.library
        WHERE id = 7000
      `;
      const testArtworkUrl = 'https://i.discogs.com/bs4019-rotation-cover.jpg';
      const testNote = 'Promo CDr not on Discogs (BS#4019)';

      try {
        // 1. Catalogued row with cached artwork_url
        await sql`
          UPDATE ${sql(SCHEMA)}.library
          SET artwork_url = ${testArtworkUrl},
              discogs_unavailable = false,
              discogs_unavailable_note = NULL
          WHERE id = 7000
        `;

        for (const query of [{}, { status: 'all' }]) {
          const res = await auth.get('/library/rotation').query(query).expect(200);
          const linked = res.body.find((r) => r.id === 7000 && r.rotation_bin === 'H');
          expect(linked).toMatchObject({
            artwork_url: testArtworkUrl,
            discogsUnavailable: false,
          });
          expect(linked).not.toHaveProperty('discogsUnavailableNote');
          expect(linked).not.toHaveProperty('discogs_unavailable');

          // Unlinked row has artwork_url: null and omits discogsUnavailable.
          const orphan = res.body.find((r) => r.artist_name === 'Shape Fixture Orphan One');
          expect(orphan).toMatchObject({ id: null, artwork_url: null });
          expect(orphan).not.toHaveProperty('discogsUnavailable');
        }

        // 2. Catalogued row without artwork_url
        await sql`
          UPDATE ${sql(SCHEMA)}.library
          SET artwork_url = NULL
          WHERE id = 7000
        `;
        const noArtRes = await auth.get('/library/rotation').expect(200);
        const noArtLinked = noArtRes.body.find((r) => r.id === 7000 && r.rotation_bin === 'H');
        expect(noArtLinked).toMatchObject({
          artwork_url: null,
          discogsUnavailable: false,
        });

        // 3. MD-flagged discogs_unavailable row withholds artwork_url even if cached
        await sql`
          UPDATE ${sql(SCHEMA)}.library
          SET artwork_url = ${testArtworkUrl},
              discogs_unavailable = true,
              discogs_unavailable_note = ${testNote}
          WHERE id = 7000
        `;
        const flaggedRes = await auth.get('/library/rotation').expect(200);
        const flaggedLinked = flaggedRes.body.find((r) => r.id === 7000 && r.rotation_bin === 'H');
        expect(flaggedLinked).toMatchObject({
          artwork_url: null,
          discogsUnavailable: true,
          discogsUnavailableNote: testNote,
        });
      } finally {
        await sql`
          UPDATE ${sql(SCHEMA)}.library
          SET artwork_url = ${original.artwork_url},
              discogs_unavailable = ${original.discogs_unavailable},
              discogs_unavailable_note = ${original.discogs_unavailable_note}
          WHERE id = 7000
        `;
      }
    });

    test('collapses NULL-album rows sharing (artist, album, rotation_bin) to one (#862)', async () => {
      // The shape fixture seeds two NULL-album_id rotation rows (ids
      // 7007 and 7015) with identical artist/album/bin. The pre-#862
      // partition key was `coalesce(album_id, -id)`, which was unique
      // per row and let both survive DISTINCT ON; the hash partition
      // key collapses them to a single row. Pick the most-recently
      // added (rotation_add_date '2024-09-12' from row 7015) per the
      // ORDER BY add_date DESC, id ASC.
      const res = await auth.get('/library/rotation').expect(200);

      const orphanOneRows = res.body.filter(
        (r) => r.id === null && r.artist_name === 'Shape Fixture Orphan One' && r.rotation_bin === 'L'
      );
      expect(orphanOneRows).toHaveLength(1);
      expect(orphanOneRows[0].rotation_add_date).toBe('2024-09-12');
    });
  });

  describe('POST /library/rotation', () => {
    test('adds album to rotation', async () => {
      const res = await auth
        .post('/library/rotation')
        .send({
          album_id: 2,
          rotation_bin: 'M',
        })
        .expect(201);

      expectFields(res.body, 'id', 'album_id', 'rotation_bin');
      expect(res.body.album_id).toBe(2);
      expect(res.body.rotation_bin).toBe('M');

      // Clean up
      if (res.body.id) {
        await auth.patch('/library/rotation').send({ rotation_id: res.body.id });
      }
    });

    test('returns 400 when album_id is missing', async () => {
      const res = await auth
        .post('/library/rotation')
        .send({
          rotation_bin: 'M',
        })
        .expect(400);

      expectErrorContains(res, 'Missing Parameters');
    });

    test('returns 400 when rotation_bin is missing', async () => {
      const res = await auth
        .post('/library/rotation')
        .send({
          album_id: 2,
        })
        .expect(400);

      expectErrorContains(res, 'Missing Parameters');
    });

    // BS#1380 — pickAddRotationFields allowlist. A client that includes
    // server-derived (`discogs_release_id`, `discogs_release_id_source`,
    // `lml_identity_id`, `legacy_rotation_id`, `legacy_library_release_id`,
    // `tracklist_lookup_attempted_at`, `kill_date`) or ETL-only
    // (`add_date`, `artist_name`, `album_title`, `record_label`) fields
    // in the request body must not be able to set them through this
    // endpoint. Persisted row must reflect server defaults / NULL.
    test('allowlist drops client-supplied non-allowlisted fields', async () => {
      const res = await auth
        .post('/library/rotation')
        .send({
          album_id: 3,
          rotation_bin: 'L',
          // Forbidden fields the allowlist must drop.
          discogs_release_id: 999777,
          discogs_release_id_source: 'discogs_direct_backfill',
          lml_identity_id: 8888888,
          legacy_rotation_id: 555_000_001,
          legacy_library_release_id: 555_000_002,
          kill_date: '2027-01-01',
          artist_name: 'Forged Artist',
          album_title: 'Forged Album',
          record_label: 'Forged Label',
        })
        .expect(201);

      // Server-derived fields land NULL when library_identity has no row
      // (seed_db.sql ships no library_identity rows for album_id=3) and
      // operator-only fields stay NULL.
      expect(res.body.discogs_release_id).toBeNull();
      expect(res.body.lml_identity_id).toBeNull();
      expect(res.body.legacy_rotation_id).toBeNull();
      expect(res.body.legacy_library_release_id).toBeNull();
      expect(res.body.kill_date).toBeNull();
      // ETL-only denormalized snapshot fields stay NULL.
      expect(res.body.artist_name).toBeNull();
      expect(res.body.album_title).toBeNull();
      expect(res.body.record_label).toBeNull();
      // The two allowed fields land verbatim.
      expect(res.body.album_id).toBe(3);
      expect(res.body.rotation_bin).toBe('L');
      // discogs_release_id_source falls back to the column default
      // ('tubafrenzy_paste') when addToRotation doesn't supply
      // library_identity. This is acceptable today for the no-
      // library_identity path; the BS#1380 plan is honest about it
      // (the library_identity branch tags 'library_identity' explicitly,
      // the no-library_identity branch leaves the column default).
      expect(res.body.discogs_release_id_source).toBe('tubafrenzy_paste');

      // Clean up.
      if (res.body.id) {
        await auth.patch('/library/rotation').send({ rotation_id: res.body.id });
      }
    });
  });

  describe('PATCH /library/rotation (Kill Rotation)', () => {
    let testRotationId;

    beforeEach(async () => {
      const res = await auth.post('/library/rotation').send({
        album_id: 3,
        rotation_bin: 'L',
      });

      if (res.body && res.body.id) {
        testRotationId = res.body.id;
      }
    });

    test('kills rotation with default date', async () => {
      if (!testRotationId) {
        console.log('Skipping test - no rotation ID available');
        return;
      }

      const res = await auth.patch('/library/rotation').send({ rotation_id: testRotationId }).expect(200);

      expectFields(res.body, 'id', 'kill_date');
      expect(res.body.id).toBe(testRotationId);
    });

    test('kills rotation with specific date', async () => {
      const createRes = await auth.post('/library/rotation').send({
        album_id: 3,
        rotation_bin: 'H',
      });

      if (createRes.body && createRes.body.id) {
        const killDate = '2025-12-31';
        const res = await auth
          .patch('/library/rotation')
          .send({
            rotation_id: createRes.body.id,
            kill_date: killDate,
          })
          .expect(200);

        expect(res.body.kill_date).toBe(killDate);
      }
    });

    test('returns 400 when rotation_id is missing', async () => {
      const res = await auth.patch('/library/rotation').send({}).expect(400);

      expectErrorContains(res, 'Missing Parameter');
    });

    test('returns 400 with invalid date format', async () => {
      const res = await auth
        .patch('/library/rotation')
        .send({
          rotation_id: 1,
          kill_date: '12/31/2025',
        })
        .expect(400);

      expectErrorContains(res, 'Incorrect Date Format');
    });

    // BS#2113: the shared `isISODate` guard is calendar-validating, so a
    // well-formed-but-impossible date is a 400 here rather than a PG 22008
    // ("date/time field value out of range") surfacing as a 500.
    test('returns 400 for a well-formed but impossible kill_date', async () => {
      const res = await auth
        .patch('/library/rotation')
        .send({
          rotation_id: 1,
          kill_date: '2026-09-31',
        })
        .expect(400);

      expectErrorContains(res, 'Incorrect Date Format');
    });
  });

  // BS#2109: an uncatalogued rotation release — no album_id, represented by
  // the free-text artist_name/album_title pair (record_label optional).
  //
  // Teardown is a real DELETE, not `PATCH /library/rotation` (killRotation),
  // which only stamps `kill_date`. The uncatalogued queue is deliberately
  // NOT kill_date-filtered, so a killed row stays in it forever — "cleaning
  // up" with killRotation would leave every row these tests create in the
  // production-shaped backlog the suite then asserts against.
  describe('POST /library/rotation (uncatalogued release, BS#2109)', () => {
    const createdRotationIds = [];

    async function createUncatalogued(body) {
      const res = await auth.post('/library/rotation').send(body).expect(201);
      if (res.body.id) createdRotationIds.push(res.body.id);
      return res;
    }

    afterAll(async () => {
      await deleteRotationRows(createdRotationIds);
    });

    test('accepts a rotation release with no album_id when artist_name + album_title are supplied', async () => {
      const res = await createUncatalogued({
        rotation_bin: 'L',
        artist_name: 'Uncatalogued Test Artist',
        album_title: 'Uncatalogued Test Album',
        record_label: 'Uncatalogued Test Label',
      });

      expect(res.body.album_id).toBeNull();
      expect(res.body.rotation_bin).toBe('L');
      expect(res.body.artist_name).toBe('Uncatalogued Test Artist');
      expect(res.body.album_title).toBe('Uncatalogued Test Album');
      expect(res.body.record_label).toBe('Uncatalogued Test Label');
    });

    // The `selected?.id ?? null` client shape. An `=== undefined` guard took
    // the has-an-album_id branch on it, returned 201, and silently discarded
    // the artist and title — leaving a permanently un-catalogueable row.
    test('accepts an explicit album_id: null and keeps the free text', async () => {
      const res = await createUncatalogued({
        album_id: null,
        rotation_bin: 'L',
        artist_name: 'Explicit Null Artist',
        album_title: 'Explicit Null Album',
      });

      expect(res.body.album_id).toBeNull();
      expect(res.body.artist_name).toBe('Explicit Null Artist');
      expect(res.body.album_title).toBe('Explicit Null Album');
    });

    test('400s on album_id: null with no artist_name/album_title pair', async () => {
      const res = await auth.post('/library/rotation').send({ album_id: null, rotation_bin: 'L' }).expect(400);

      expectErrorContains(res, 'Missing Parameters');
    });

    // No `0` sentinel exists on rotation.album_id (it FKs library.id, a
    // serial starting at 1). Unguarded this dropped the free text, then
    // violated the FK into an opaque 500.
    test('400s on album_id: 0 instead of 500ing on the FK violation', async () => {
      const res = await auth
        .post('/library/rotation')
        .send({
          album_id: 0,
          rotation_bin: 'L',
          artist_name: 'Zero Album Id Artist',
          album_title: 'Zero Album Id Album',
        })
        .expect(400);

      expectErrorContains(res, 'album_id must be a positive integer');
    });

    test('still 400s when neither album_id nor an artist_name/album_title pair is given', async () => {
      const res = await auth
        .post('/library/rotation')
        .send({
          rotation_bin: 'M',
        })
        .expect(400);

      expectErrorContains(res, 'Missing Parameters');
    });

    test('400s when only artist_name is given without album_title', async () => {
      const res = await auth
        .post('/library/rotation')
        .send({
          rotation_bin: 'M',
          artist_name: 'Uncatalogued Test Artist',
        })
        .expect(400);

      expectErrorContains(res, 'Missing Parameters');
    });

    // varchar(128). Without the guard this was a PG 22001 → generic 500 with
    // no indication of which field overran.
    test('400s naming the field when album_title exceeds 128 characters', async () => {
      const res = await auth
        .post('/library/rotation')
        .send({
          rotation_bin: 'L',
          artist_name: 'Overlong Title Artist',
          album_title: 'x'.repeat(129),
        })
        .expect(400);

      expectErrorContains(res, 'album_title exceeds the 128-character limit');
    });

    // BS#2410: the pre-catalog FKs BS#2409 added, accepted on this branch
    // only. `pickAddRotationFields` drops them on a linked add, so a
    // catalogued row cannot be given a rotation-side copy of values the
    // library release already owns.
    test('accepts format_id and label_id on an uncatalogued add and persists both', async () => {
      const res = await createUncatalogued({
        rotation_bin: 'L',
        artist_name: 'Precatalog FK Artist',
        album_title: 'Precatalog FK Album',
        format_id: 1,
        label_id: 7000,
      });

      expect(res.body.format_id).toBe(1);
      expect(res.body.label_id).toBe(7000);

      const readBack = await auth.get(`/library/rotation/${res.body.id}`).expect(200);
      expect(readBack.body.format_id).toBe(1);
      expect(readBack.body.label_id).toBe(7000);
    });

    test('drops format_id and label_id when album_id is present, exactly like the trio', async () => {
      const res = await auth
        .post('/library/rotation')
        .send({ album_id: 3, rotation_bin: 'M', format_id: 1, label_id: 7000 })
        .expect(201);
      createdRotationIds.push(res.body.id);

      expect(res.body.album_id).toBe(3);
      expect(res.body.format_id).toBeNull();
      expect(res.body.label_id).toBeNull();
    });

    test('400s on a dangling format_id rather than 500ing on the FK', async () => {
      const res = await auth
        .post('/library/rotation')
        .send({
          rotation_bin: 'L',
          artist_name: 'Dangling Format Artist',
          album_title: 'Dangling Format Album',
          format_id: 4242424,
        })
        .expect(400);

      expectErrorContains(res, 'format_id does not reference an existing format');
    });

    test('400s on a dangling label_id with the established wording', async () => {
      const res = await auth
        .post('/library/rotation')
        .send({
          rotation_bin: 'L',
          artist_name: 'Dangling Label Artist',
          album_title: 'Dangling Label Album',
          label_id: 4242424,
        })
        .expect(400);

      expectErrorContains(res, 'label_id does not reference an existing label');
    });

    test('does not synchronously call LML / resolveIdentity when album_id is absent (no library_identity row to resolve)', async () => {
      // No library_identity hop is possible without an album_id — the
      // server-derived Discogs columns must stay at their defaults rather
      // than erroring.
      const res = await createUncatalogued({
        rotation_bin: 'S',
        artist_name: 'Uncatalogued Test Artist Two',
        album_title: 'Uncatalogued Test Album Two',
      });

      expect(res.body.discogs_release_id).toBeNull();
      expect(res.body.lml_identity_id).toBeNull();
    });
  });

  // BS#2109: the cataloging-backlog queue.
  describe('GET /library/rotation/uncatalogued', () => {
    test('returns an array of unlinked rows', async () => {
      const res = await auth.get('/library/rotation/uncatalogued').expect(200);

      expectArray(res);
      expect(res.body.length).toBeGreaterThan(0);
      for (const row of res.body) {
        expect(row.album_id).toBeNull();
      }
    });

    // The projection is explicit, not `select()`. `getRotationFromDB` doesn't
    // publish these columns either (see the sibling pin above on
    // GET /library/rotation), and WXYC/wxyc-shared#354 transcribes whatever
    // this returns into a published contract.
    test('publishes an explicit projection — no server-derived or external-ID columns', async () => {
      const res = await auth.get('/library/rotation/uncatalogued').expect(200);

      expect(res.body.length).toBeGreaterThan(0);
      const row = res.body[0];
      expect(Object.keys(row).sort()).toEqual([
        'add_date',
        'album_id',
        'album_title',
        'artist_name',
        'format_id',
        'id',
        'kill_date',
        'label_id',
        'record_label',
        'rotation_bin',
      ]);
    });

    test('honours an optional limit/offset window, and is unbounded without one', async () => {
      const all = await auth.get('/library/rotation/uncatalogued').expect(200);
      expect(all.body.length).toBeGreaterThan(1);

      const firstPage = await auth.get('/library/rotation/uncatalogued').query({ limit: 1 }).expect(200);
      expect(firstPage.body).toHaveLength(1);
      expect(firstPage.body[0].id).toBe(all.body[0].id);

      const secondPage = await auth.get('/library/rotation/uncatalogued').query({ limit: 1, offset: 1 }).expect(200);
      expect(secondPage.body).toHaveLength(1);
      expect(secondPage.body[0].id).toBe(all.body[1].id);
    });

    test('400s on a malformed limit', async () => {
      const res = await auth.get('/library/rotation/uncatalogued').query({ limit: '10abc' }).expect(400);

      expectErrorContains(res, 'limit must be an integer');
    });

    test('surfaces two same-artist/same-title unlinked rows BOTH — no DISTINCT ON collapse', async () => {
      // The shape fixture (tests/fixtures/shape.sql) seeds two NULL-album_id
      // rotation rows (ids 7007 and 7015) with identical artist/album/bin —
      // the exact pair getRotationFromDB's dropdown collapses to one (#862).
      // The uncatalogued queue must surface both: they're two distinct
      // physical promos a librarian has to catalogue separately.
      const res = await auth.get('/library/rotation/uncatalogued').expect(200);

      const orphanRows = res.body.filter(
        (r) => r.artist_name === 'Shape Fixture Orphan One' && r.album_title === 'Shape Fixture Orphan Album One'
      );
      expect(orphanRows.map((r) => r.id).sort((a, b) => a - b)).toEqual([7007, 7015]);
    });

    test('GET /library/rotation is untouched: response shape and dedup behavior are unaffected', async () => {
      // Pins the constraint from the issue: GET /library/rotation is not
      // modified by BS#2109. Re-asserts the pre-existing #862 collapse
      // behavior still holds on the dropdown endpoint.
      const res = await auth.get('/library/rotation').expect(200);

      const orphanOneRows = res.body.filter(
        (r) => r.id === null && r.artist_name === 'Shape Fixture Orphan One' && r.rotation_bin === 'L'
      );
      expect(orphanOneRows).toHaveLength(1);
      expect(orphanOneRows[0].rotation_add_date).toBe('2024-09-12');
    });
  });

  // BS#2410: the single-row rotation read the dj-site Import to Library
  // screen renders from, and re-reads before submitting (plan D8).
  describe('GET /library/rotation/:id', () => {
    // Shape-fixture rows: 7007 is unlinked (album_id NULL); 7000 is linked to
    // library release 7000. Both are fixture-owned, so this block reads only
    // and creates nothing to tear down — except where it needs pre-catalog
    // values on a LINKED row, which no fixture row carries.
    const UNLINKED_ROTATION_ID = 7007;
    const LINKED_ROTATION_ID = 7000;

    test('returns the row for an unlinked rotation id', async () => {
      const res = await auth.get(`/library/rotation/${UNLINKED_ROTATION_ID}`).expect(200);

      expect(res.body.id).toBe(UNLINKED_ROTATION_ID);
      expect(res.body.album_id).toBeNull();
      expect(res.body.artist_name).toBe('Shape Fixture Orphan One');
      expect(res.body.album_title).toBe('Shape Fixture Orphan Album One');
    });

    test('publishes the same explicit projection the queue and link responses do', async () => {
      const res = await auth.get(`/library/rotation/${UNLINKED_ROTATION_ID}`).expect(200);

      expect(Object.keys(res.body).sort()).toEqual([
        'add_date',
        'album_id',
        'album_title',
        'artist_name',
        'format_id',
        'id',
        'kill_date',
        'label_id',
        'record_label',
        'rotation_bin',
      ]);
    });

    // The queue read filters `album_id IS NULL`; this one must not. Answering
    // 404 for a linked row is what makes the staleness check unbuildable: it
    // would conflate "catalogued while I had the form open" with "deleted".
    test('answers for a LINKED row too, rather than 404ing it out of the backlog', async () => {
      const res = await auth.get(`/library/rotation/${LINKED_ROTATION_ID}`).expect(200);

      expect(res.body.id).toBe(LINKED_ROTATION_ID);
      expect(res.body.album_id).toBe(7000);
    });

    /**
     * The referent rule, end to end — the assertion this endpoint most needs.
     *
     * `format_id`/`label_id` here are the ROTATION row's own pre-catalog
     * fields. One endpoint over, `GET /library/rotation` publishes
     * `${library.label_id} AS label_id` from its join, directly beneath a
     * `COALESCE(library.label, rotation.record_label)` — so the same key name
     * already means the library release's label there, and copying that habit
     * here would hide exactly what the import screen exists to catalog.
     *
     * Set up as the adversarial case: a linked row whose own pre-catalog
     * fields are NULL, pointed at a library release that DOES carry a
     * `format_id` and a `label_id`. A COALESCE or a join would surface the
     * release's values; the correct answer is NULL.
     */
    test('a linked row returns its OWN pre-catalog fields, not those of the library release', async () => {
      const sql = getTestDb();

      // Read-only: the shape fixture already supplies the adversarial pair —
      // library 7000 carries format_id 1 and label_id 7000, while rotation
      // 7000 (linked to it) carries NULL for both. Asserting both halves here
      // rather than seeding them keeps the test from mutating shared fixture
      // state, and makes a fixture change that neuters the test fail loudly
      // instead of passing for the wrong reason (NULL === NULL).
      const [linkedRelease] = await sql`
        SELECT format_id, label_id FROM ${sql(SCHEMA)}.library WHERE id = 7000`;
      expect(linkedRelease.format_id).not.toBeNull();
      expect(linkedRelease.label_id).not.toBeNull();

      const [rotationRow] = await sql`
        SELECT format_id, label_id FROM ${sql(SCHEMA)}.rotation WHERE id = ${LINKED_ROTATION_ID}`;
      expect(rotationRow.format_id).toBeNull();
      expect(rotationRow.label_id).toBeNull();

      const res = await auth.get(`/library/rotation/${LINKED_ROTATION_ID}`).expect(200);

      expect(res.body.album_id).toBe(7000);
      expect(res.body.format_id).toBeNull();
      expect(res.body.label_id).toBeNull();

      // And the sibling list read really does mean the other thing, so the
      // divergence is pinned from both sides rather than asserted about one.
      // That endpoint is DISTINCT ON (album, bin)-collapsed, so whichever of
      // rotation 7000/7001/7002 survives the collapse is the row to check —
      // all three are linked to library 7000.
      const list = await auth.get('/library/rotation').expect(200);
      const listed = list.body.find((r) => [7000, 7001, 7002].includes(r.rotation_id));
      expect(listed).toBeDefined();
      expect(listed.label_id).toBe(linkedRelease.label_id);
    });

    test('404s for an id no rotation row carries', async () => {
      const res = await auth.get('/library/rotation/9999999').expect(404);
      expectErrorContains(res, 'Rotation entry not found');
    });

    // The literal sibling must still win: `uncatalogued` is one segment, the
    // same method, and would be captured as an id by a mis-ordered router.
    test('does not shadow GET /library/rotation/uncatalogued', async () => {
      const res = await auth.get('/library/rotation/uncatalogued').expect(200);

      expectArray(res);
      expect(res.body.length).toBeGreaterThan(0);
    });

    test.each(['abc', '42abc', '0', '-1', '1.5'])('400s on the malformed id %p', async (id) => {
      const res = await auth.get(`/library/rotation/${id}`).expect(400);
      expectErrorContains(res, 'Invalid rotation ID');
    });
  });

  // BS#2109: links an uncatalogued rotation row to a library release after
  // the fact (the "Import to Library" step of the tubafrenzy /wxycdb flow).
  describe('PATCH /library/rotation/:rotation_id/link', () => {
    const createdRotationIds = [];

    async function createUncataloguedRotation(overrides = {}) {
      const res = await auth
        .post('/library/rotation')
        .send({
          rotation_bin: 'L',
          artist_name: 'Link Test Artist',
          album_title: 'Link Test Album',
          ...overrides,
        })
        .expect(201);
      createdRotationIds.push(res.body.id);
      return res.body;
    }

    afterAll(async () => {
      await deleteRotationRows(createdRotationIds);
    });

    // Review round 3 finding 1: linking deliberately does NOT clear the
    // free-text snapshot — see `linkRotationToAlbum`'s doc for why
    // (clearing it stranded the tracklist picker with no self-heal path).
    test('links album_id and leaves artist_name/album_title/record_label untouched', async () => {
      const created = await createUncataloguedRotation({ record_label: 'Link Test Label' });

      const res = await auth.patch(`/library/rotation/${created.id}/link`).send({ album_id: 1 }).expect(200);

      expect(res.body.album_id).toBe(1);
      expect(res.body.artist_name).toBe('Link Test Artist');
      expect(res.body.album_title).toBe('Link Test Album');
      expect(res.body.record_label).toBe('Link Test Label');

      // Once album_id resolves, the row drops out of the uncatalogued queue
      // regardless of whether the snapshot columns are also populated — the
      // queue's predicate is `album_id IS NULL` alone.
      const reread = await auth.get('/library/rotation/uncatalogued').expect(200);
      expect(reread.body.find((r) => r.id === created.id)).toBeUndefined();
    });

    // Review round 3 finding 4: the link response is projected the same way
    // `GET /library/rotation/uncatalogued` is — not the raw `.returning()`
    // row, which would leak legacy_rotation_id, legacy_library_release_id,
    // discogs_release_id, discogs_release_id_source, lml_identity_id, and
    // the two attempt-at markers.
    test('link response is projected — no server-derived or external-ID columns', async () => {
      const created = await createUncataloguedRotation();

      const res = await auth.patch(`/library/rotation/${created.id}/link`).send({ album_id: 1 }).expect(200);

      expect(Object.keys(res.body).sort()).toEqual([
        'add_date',
        'album_id',
        'album_title',
        'artist_name',
        'format_id',
        'id',
        'kill_date',
        'label_id',
        'record_label',
        'rotation_bin',
      ]);
    });

    test('rejects double-linking', async () => {
      const created = await createUncataloguedRotation();
      await auth.patch(`/library/rotation/${created.id}/link`).send({ album_id: 1 }).expect(200);

      const res = await auth.patch(`/library/rotation/${created.id}/link`).send({ album_id: 2 }).expect(409);
      expectErrorContains(res, 'already linked');
    });

    test('404s when the rotation row does not exist', async () => {
      const res = await auth.patch('/library/rotation/9999999/link').send({ album_id: 1 }).expect(404);
      expectErrorContains(res, 'Rotation entry not found');
    });

    // `parseInt('42abc', 10)` is 42, so the pre-fix parse routed this at
    // whatever rotation row `42` happens to be.
    test('400s on a malformed rotation_id rather than coercing it', async () => {
      const created = await createUncataloguedRotation();

      const res = await auth.patch(`/library/rotation/${created.id}abc/link`).send({ album_id: 1 }).expect(400);
      expectErrorContains(res, 'positive integer');

      // The row it would have coerced to is untouched.
      const queue = await auth.get('/library/rotation/uncatalogued').expect(200);
      expect(queue.body.find((r) => r.id === created.id)).toBeDefined();
    });

    test('404s when the album does not exist', async () => {
      const created = await createUncataloguedRotation();

      const res = await auth.patch(`/library/rotation/${created.id}/link`).send({ album_id: 9999999 }).expect(404);
      expectErrorContains(res, 'Album not found');
    });

    test('400s when album_id is missing', async () => {
      const created = await createUncataloguedRotation();

      const res = await auth.patch(`/library/rotation/${created.id}/link`).send({}).expect(400);
      expectErrorContains(res, 'Missing Parameters');
    });

    /**
     * BS#2410 item 6 / plan D7 — link-time flowsheet resolution.
     *
     * tubafrenzy's `processImportToLibrary` had a third step Backend dropped:
     * after attaching the library release to the rotation row it retroactively
     * pointed that row's already-logged plays at the new release. Without it a
     * dj-site-era import is invisible to every scheduled repair forever —
     * `jobs/legacy-linkage-resolve` joins on legacy ids, and an import through
     * this endpoint mints a `legacy_release_id` no flowsheet row references.
     *
     * FK-keyed only, and deliberately so: only a play carrying this
     * `rotation_id` with a NULL `album_id` flips. A free-text play of the same
     * promo keeps its snapshot-match display path, and a play already pointing
     * at some other release is never repointed.
     */
    describe('flowsheet resolution (BS#2410, plan D7)', () => {
      const createdFlowsheetIds = [];
      let sql;

      beforeAll(() => {
        sql = getTestDb();
      });

      afterAll(async () => {
        if (createdFlowsheetIds.length > 0) {
          await sql`DELETE FROM ${sql(SCHEMA)}.flowsheet WHERE id = ANY(${createdFlowsheetIds})`;
        }
        // Pool is shared with the rest of the integration suite; do NOT close it.
      });

      /**
       * A play row, inserted straight into PG rather than through the flowsheet
       * endpoints — those require a live show and a DJ session, neither of which
       * this behavior depends on. `play_order` is NOT NULL with no default;
       * `show_id` is deliberately omitted (flowsheet permits NULL for entries
       * orphaned from a show), same as `enrichment-worker-claim.spec.js`.
       */
      async function insertPlay({ rotationId = null, albumId = null, suffix }) {
        const rows = await sql`
          INSERT INTO ${sql(SCHEMA)}.flowsheet
            (play_order, entry_type, artist_name, album_title, track_title, rotation_id, album_id)
          VALUES
            (99998, 'track', ${'link-flowsheet-test-artist-' + suffix}, 'Link Test Album',
             'Link Test Track', ${rotationId}, ${albumId})
          RETURNING id
        `;
        createdFlowsheetIds.push(rows[0].id);
        return rows[0].id;
      }

      const albumIdOf = async (flowsheetId) => {
        const rows = await sql`SELECT album_id FROM ${sql(SCHEMA)}.flowsheet WHERE id = ${flowsheetId}`;
        return rows[0].album_id;
      };

      test("links the rotation row's own NULL-album plays and nothing else", async () => {
        const created = await createUncataloguedRotation();

        const rotationPlay = await insertPlay({ rotationId: created.id, suffix: 'linked' });
        // Same promo played as free text: no rotation_id to key on, so it keeps
        // the snapshot-match display path rather than being repointed by guess.
        const freeTextPlay = await insertPlay({ suffix: 'freetext' });
        // Already resolved to a different release — the `album_id IS NULL`
        // guard is what keeps this from being overwritten.
        const alreadyLinkedPlay = await insertPlay({ rotationId: created.id, albumId: 2, suffix: 'already' });

        await auth.patch(`/library/rotation/${created.id}/link`).send({ album_id: 1 }).expect(200);

        expect(await albumIdOf(rotationPlay)).toBe(1);
        expect(await albumIdOf(freeTextPlay)).toBeNull();
        expect(await albumIdOf(alreadyLinkedPlay)).toBe(2);
      });

      // The guard that matters more than the happy path: `already_linked` is
      // reached on a row whose plays may still be unresolved, and flipping them
      // there would point them at an album this request never linked.
      test("a 409 already_linked leaves the rotation row's plays untouched", async () => {
        const created = await createUncataloguedRotation();
        await auth.patch(`/library/rotation/${created.id}/link`).send({ album_id: 1 }).expect(200);

        // Logged AFTER the first link, so the first link's UPDATE could not have
        // reached it — this row's NULL album_id is the second call's to flip.
        const play = await insertPlay({ rotationId: created.id, suffix: 'already-linked-outcome' });

        const res = await auth.patch(`/library/rotation/${created.id}/link`).send({ album_id: 2 }).expect(409);
        expectErrorContains(res, 'already linked');

        expect(await albumIdOf(play)).toBeNull();
      });

      test("a 404 album_not_found leaves the rotation row's plays untouched", async () => {
        const created = await createUncataloguedRotation();
        const play = await insertPlay({ rotationId: created.id, suffix: 'album-not-found' });

        await auth.patch(`/library/rotation/${created.id}/link`).send({ album_id: 9999999 }).expect(404);

        expect(await albumIdOf(play)).toBeNull();
      });
    });
  });

  // BS#2113: field-level rotation edit. `killRotation` above and this route
  // both delegate to the same `libraryService.updateRotation()` writer —
  // the "identical column writes for kill_date" pin lives at the unit level
  // (tests/unit/services/library.service.updateRotation.test.ts); this
  // block is the end-to-end wire-shape coverage.
  describe('PATCH /library/rotation/:id (Field-Level Update)', () => {
    // A CATALOGUED row (`album_id` set), created through the public POST.
    let testRotationId;
    // An UNCATALOGUED row (`album_id` NULL), inserted directly: on this
    // branch `POST /library/rotation` still requires `album_id`, and the
    // denormalized snapshot trio is only writable on a row without one.
    let uncataloguedRotationId;

    beforeEach(async () => {
      const res = await auth.post('/library/rotation').send({
        album_id: 3,
        rotation_bin: 'L',
      });

      // A failed setup must read as a failed setup. The old shape left
      // `testRotationId` undefined and every request below went to
      // `/library/rotation/undefined`, reporting as a validation failure.
      expect(res.status).toBe(201);
      expect(res.body.id).toEqual(expect.any(Number));
      testRotationId = res.body.id;

      const sql = getTestDb();
      const [row] = await sql`
        INSERT INTO ${sql(SCHEMA)}.rotation (album_id, rotation_bin, add_date, artist_name, album_title, record_label)
        VALUES (NULL, 'L', CURRENT_DATE, 'Csillagrablok', 'Promo Tape', 'self-released')
        RETURNING id`;
      uncataloguedRotationId = row.id;
    });

    afterEach(async () => {
      if (testRotationId) {
        await auth.patch('/library/rotation').send({ rotation_id: testRotationId });
        testRotationId = undefined;
      }
      if (uncataloguedRotationId) {
        const sql = getTestDb();
        await sql`DELETE FROM ${sql(SCHEMA)}.rotation WHERE id = ${uncataloguedRotationId}`;
        uncataloguedRotationId = undefined;
      }
    });

    test('updates the five text/date columns on an uncatalogued row, including kill_date, in one call', async () => {
      const res = await auth
        .patch(`/library/rotation/${uncataloguedRotationId}`)
        .send({
          artist_name: 'Chuquimamani-Condori',
          album_title: 'Edits',
          record_label: 'self-released',
          add_date: '2024-01-15',
          kill_date: '2024-06-01',
        })
        .expect(200);

      expect(res.body.id).toBe(uncataloguedRotationId);
      expect(res.body.artist_name).toBe('Chuquimamani-Condori');
      expect(res.body.album_title).toBe('Edits');
      expect(res.body.record_label).toBe('self-released');
      expect(res.body.add_date).toBe('2024-01-15');
      expect(res.body.kill_date).toBe('2024-06-01');
    });

    // Mirrors the `link response is projected` pin above. Without an explicit
    // key-set assertion, every other test here reads named fields only, so a
    // controller that returned `outcome.rotation` bare — leaking
    // `legacy_rotation_id`, `discogs_release_id`, `lml_identity_id` and the two
    // attempt-at markers — would keep all of them green. `toRotationRowSummary`
    // is applied by this caller precisely so that cannot happen; this is what
    // proves it stayed applied.
    test('update response is projected — no server-derived or external-ID columns', async () => {
      const res = await auth
        .patch(`/library/rotation/${uncataloguedRotationId}`)
        .send({ artist_name: 'Chuquimamani-Condori' })
        .expect(200);

      expect(Object.keys(res.body).sort()).toEqual([
        'add_date',
        'album_id',
        'album_title',
        'artist_name',
        'format_id',
        'id',
        'kill_date',
        'label_id',
        'record_label',
        'rotation_bin',
      ]);
    });

    test('true partial semantics — an artist_name-only edit leaves other fields untouched', async () => {
      await auth
        .patch(`/library/rotation/${uncataloguedRotationId}`)
        .send({ album_title: 'DOGA', record_label: 'Sonamos' })
        .expect(200);

      const res = await auth
        .patch(`/library/rotation/${uncataloguedRotationId}`)
        .send({ artist_name: 'Juana Molina' })
        .expect(200);

      expect(res.body.artist_name).toBe('Juana Molina');
      expect(res.body.album_title).toBe('DOGA');
      expect(res.body.record_label).toBe('Sonamos');
    });

    test('an explicit null kill_date clears the column', async () => {
      await auth.patch(`/library/rotation/${testRotationId}`).send({ kill_date: '2024-06-01' }).expect(200);

      const res = await auth.patch(`/library/rotation/${testRotationId}`).send({ kill_date: null }).expect(200);

      expect(res.body.kill_date).toBeNull();
    });

    // Every other assertion in this block reads the PATCH's own `.returning()`
    // row, which reports what landed in the COLUMN. `GET /library/rotation` is
    // the only rotation read path, and it projects the library join over the
    // rotation columns — so a write that is invisible there is invisible to
    // every client. Re-reading is what makes that shadowing observable.
    //
    // This asserts against the UNCATALOGUED row, not `testRotationId`, and the
    // reason is load-bearing. `getRotationFromDB` is
    // `SELECT DISTINCT ON (partitionKey, rotation_bin) … ORDER BY partitionKey,
    // rotation_bin, add_date DESC, id ASC`, where `partitionKey` is
    // `coalesce(album_id, -(abs(hashtext(lower(artist)||'|'||lower(album)))+1))`.
    // So only ONE row per (album, bin) survives the read, and `add_date` is the
    // tiebreak. `testRotationId` is created against the shared `album_id: 3`
    // fixture, whose (3, 'L') partition already has an occupant — it loses on
    // `id ASC` at equal `add_date`, and loses outright once its `add_date` is
    // pushed back. Asserting on it tests the dedup, not the write. The
    // uncatalogued row partitions on a hash of its own artist/album, which this
    // block creates and drops per test, so it owns its partition outright.
    //
    // The dedup is deliberate (it is the #862 fix for the bin selector showing
    // one release three times), so an MD editing `add_date` on one of several
    // same-(album, bin) rotation rows can change WHICH of them the dropdown
    // shows. That is the intended collapse, not a regression.
    test('a written add_date is visible on the GET /library/rotation read path', async () => {
      await auth.patch(`/library/rotation/${uncataloguedRotationId}`).send({ add_date: '2024-01-15' }).expect(200);

      const list = await auth.get('/library/rotation').expect(200);
      const row = list.body.find((r) => r.rotation_id === uncataloguedRotationId);

      expect(row).toBeDefined();
      expect(row.rotation_add_date).toBe('2024-01-15');
    });

    // BS#2080 invariant: a library-LINKED rotation row carries NULL
    // denormalized names. `getRotationFromDB` COALESCEs the library join over
    // these three, so the write would be echoed by `.returning()` and be
    // invisible on the read path — and a non-NULL snapshot on a linked row
    // makes the flowsheet rotation-badge arm (b) match unrelated free-text
    // entries. Rejected rather than accepted-and-shadowed.
    test('rejects the artist_name/album_title/record_label trio on a catalogued row', async () => {
      const res = await auth
        .patch(`/library/rotation/${testRotationId}`)
        .send({ artist_name: 'Chuquimamani-Condori', album_title: 'Edits' })
        .expect(409);

      expectErrorContains(res, 'linked to a library release');

      const sql = getTestDb();
      const [row] = await sql`
        SELECT artist_name, album_title FROM ${sql(SCHEMA)}.rotation WHERE id = ${testRotationId}`;
      expect(row.artist_name).toBeNull();
      expect(row.album_title).toBeNull();
    });

    // BS#2113 review finding 2: the 409's remedy is field-specific.
    // album_title/record_label really are editable via PATCH /library/:id;
    // artist_name is not — library.artist_name is derived from the linked
    // artists row, and no endpoint renames an artist.
    test('the 409 offers a real remedy for album_title/record_label but admits artist_name has none', async () => {
      const res = await auth
        .patch(`/library/rotation/${testRotationId}`)
        .send({ artist_name: 'Chuquimamani-Condori', album_title: 'Edits' })
        .expect(409);

      expectErrorContains(res, 'edit album_title via PATCH /library/3 instead');
      expectErrorContains(res, 'artist_name has no remedy here');
    });

    // BS#2113 review finding 4 (TOCTOU): the linked/unlinked precondition on
    // the snapshot trio is a compare-and-set against the row's CURRENT
    // `album_id`, not a value read earlier in the request. Re-link the
    // fixture row to a DIFFERENT catalogued release after the beforeEach
    // fixture already linked it to album 3 — the 409 must name the release
    // this write actually collided with (2), not the one the fixture
    // originally set up (3), proving the conflict is detected and reported
    // from the row's live state.
    test('a 409 on a linked row names the album it is linked to right now, not a stale value', async () => {
      const sql = getTestDb();
      await sql`UPDATE ${sql(SCHEMA)}.rotation SET album_id = 2 WHERE id = ${testRotationId}`;

      const res = await auth.patch(`/library/rotation/${testRotationId}`).send({ album_title: 'Edits' }).expect(409);

      expectErrorContains(res, 'album_id 2');

      const [row] = await sql`SELECT album_title FROM ${sql(SCHEMA)}.rotation WHERE id = ${testRotationId}`;
      expect(row.album_title).toBeNull();
    });

    // BS#2113 review finding 1: a snapshot edit invalidates the tracklist
    // picker's persisted "don't bother asking LML" marker in the same write,
    // so the picker re-attempts LML instead of trusting a stamp that
    // describes the release the row used to name.
    test('a snapshot edit resets tracklist_lookup_attempted_at to NULL', async () => {
      const sql = getTestDb();
      await sql`
        UPDATE ${sql(SCHEMA)}.rotation SET tracklist_lookup_attempted_at = NOW()
        WHERE id = ${uncataloguedRotationId}`;

      await auth.patch(`/library/rotation/${uncataloguedRotationId}`).send({ artist_name: 'Juana Molina' }).expect(200);

      const [row] = await sql`
        SELECT tracklist_lookup_attempted_at FROM ${sql(SCHEMA)}.rotation WHERE id = ${uncataloguedRotationId}`;
      expect(row.tracklist_lookup_attempted_at).toBeNull();
    });

    // Negative case for the same finding: an edit that never touches the
    // snapshot trio has nothing stale to invalidate, so the marker — and
    // whatever positive/negative picker verdict it protects — must survive.
    test('an add_date/kill_date-only edit leaves tracklist_lookup_attempted_at untouched', async () => {
      const sql = getTestDb();
      const [{ tracklist_lookup_attempted_at: stampedAt }] = await sql`
        UPDATE ${sql(SCHEMA)}.rotation SET tracklist_lookup_attempted_at = NOW()
        WHERE id = ${uncataloguedRotationId}
        RETURNING tracklist_lookup_attempted_at`;

      await auth.patch(`/library/rotation/${uncataloguedRotationId}`).send({ add_date: '2024-01-15' }).expect(200);

      const [row] = await sql`
        SELECT tracklist_lookup_attempted_at FROM ${sql(SCHEMA)}.rotation WHERE id = ${uncataloguedRotationId}`;
      expect(row.tracklist_lookup_attempted_at).not.toBeNull();
      expect(new Date(row.tracklist_lookup_attempted_at)).toEqual(new Date(stampedAt));
    });

    /**
     * BS#2410's non-optional regression test, and #2410's own acceptance
     * criterion.
     *
     * `format_id`/`label_id` are pre-catalog fields, so they travel the same
     * transactional, `album_id IS NULL`-guarded write the text trio does —
     * but they are NOT snapshot text, and `updateRotation` carries two
     * booleans rather than one precisely so this edit does not drag the
     * marker reset along. Repointing the old single `touchesSnapshot` flag at
     * the wider list is the natural-reading mistake, and it fails silently:
     * the response is identical either way, and the only symptom is that every
     * format-only edit re-arms the documented 22-second tier-3 LML cascade.
     */
    test.each([
      ['format_id', { format_id: 1 }],
      ['label_id', { label_id: 7000 }],
      ['both FKs', { format_id: 1, label_id: 7000 }],
    ])('a %s-only edit leaves tracklist_lookup_attempted_at untouched', async (_label, payload) => {
      const sql = getTestDb();
      const [{ tracklist_lookup_attempted_at: stampedAt }] = await sql`
        UPDATE ${sql(SCHEMA)}.rotation SET tracklist_lookup_attempted_at = NOW()
        WHERE id = ${uncataloguedRotationId}
        RETURNING tracklist_lookup_attempted_at`;

      await auth.patch(`/library/rotation/${uncataloguedRotationId}`).send(payload).expect(200);

      const [row] = await sql`
        SELECT tracklist_lookup_attempted_at, format_id, label_id
        FROM ${sql(SCHEMA)}.rotation WHERE id = ${uncataloguedRotationId}`;
      expect(row.tracklist_lookup_attempted_at).not.toBeNull();
      expect(new Date(row.tracklist_lookup_attempted_at)).toEqual(new Date(stampedAt));
      // The write itself landed — otherwise the marker would survive for the
      // uninteresting reason that nothing happened at all.
      for (const [field, value] of Object.entries(payload)) {
        expect(row[field]).toBe(value);
      }
    });

    // The other half of the split: bundling an FK WITH snapshot text still
    // resets the marker, because the trio is what the picker keys on.
    test('an edit bundling format_id with artist_name does reset the marker', async () => {
      const sql = getTestDb();
      await sql`
        UPDATE ${sql(SCHEMA)}.rotation SET tracklist_lookup_attempted_at = NOW()
        WHERE id = ${uncataloguedRotationId}`;

      await auth
        .patch(`/library/rotation/${uncataloguedRotationId}`)
        .send({ format_id: 1, artist_name: 'Juana Molina' })
        .expect(200);

      const [row] = await sql`
        SELECT tracklist_lookup_attempted_at FROM ${sql(SCHEMA)}.rotation WHERE id = ${uncataloguedRotationId}`;
      expect(row.tracklist_lookup_attempted_at).toBeNull();
    });

    test('the FKs come back on the wire and can be cleared with an explicit null', async () => {
      const set = await auth
        .patch(`/library/rotation/${uncataloguedRotationId}`)
        .send({ format_id: 1, label_id: 7000 })
        .expect(200);
      expect(set.body.format_id).toBe(1);
      expect(set.body.label_id).toBe(7000);

      const cleared = await auth
        .patch(`/library/rotation/${uncataloguedRotationId}`)
        .send({ format_id: null, label_id: null })
        .expect(200);
      expect(cleared.body.format_id).toBeNull();
      expect(cleared.body.label_id).toBeNull();
    });

    // Without the pre-write existence check these are PG 23503 → opaque 500s
    // naming no field.
    test('400s on a dangling format_id rather than 500ing on the FK', async () => {
      const res = await auth
        .patch(`/library/rotation/${uncataloguedRotationId}`)
        .send({ format_id: 4242424 })
        .expect(400);

      expectErrorContains(res, 'format_id does not reference an existing format');
    });

    test('400s on a dangling label_id with the established wording', async () => {
      const res = await auth
        .patch(`/library/rotation/${uncataloguedRotationId}`)
        .send({ label_id: 4242424 })
        .expect(400);

      expectErrorContains(res, 'label_id does not reference an existing label');
    });

    // The asymmetry BS#2410 closes: `record_label: 'X'` already 409'd on a
    // linked row while `label_id: 7` would have written a rotation-side copy
    // of a value the library release owns.
    test('rejects format_id/label_id on a catalogued row, same as the text trio', async () => {
      const res = await auth
        .patch(`/library/rotation/${testRotationId}`)
        .send({ format_id: 1, label_id: 7000 })
        .expect(409);

      expectErrorContains(res, 'linked to a library release');
      expectErrorContains(res, 'edit format_id, label_id via PATCH /library/3 instead');

      const sql = getTestDb();
      const [row] = await sql`
        SELECT format_id, label_id FROM ${sql(SCHEMA)}.rotation WHERE id = ${testRotationId}`;
      expect(row.format_id).toBeNull();
      expect(row.label_id).toBeNull();
    });

    // `format` (the JSP's free-text name) stays a 400, now pointing the caller
    // at `format_id`. Removing the rejection would turn it into a silent
    // 200-no-write.
    test('still rejects the free-text `format` field, pointing at format_id', async () => {
      const res = await auth.patch(`/library/rotation/${testRotationId}`).send({ format: 'LP' }).expect(400);

      expectErrorContains(res, 'no rotation column exists');
      expectErrorContains(res, 'format_id');
    });

    test('add_date and kill_date stay editable on a catalogued row', async () => {
      const res = await auth
        .patch(`/library/rotation/${testRotationId}`)
        .send({ add_date: '2024-02-01', kill_date: '2024-07-01' })
        .expect(200);

      expect(res.body.add_date).toBe('2024-02-01');
      expect(res.body.kill_date).toBe('2024-07-01');
    });

    test('rejects alphabetical_name, format, and format_size — no column exists', async () => {
      const res = await auth
        .patch(`/library/rotation/${testRotationId}`)
        .send({ alphabetical_name: 'Molina, Juana', format: 'LP', format_size: '12"' })
        .expect(400);

      expectErrorContains(res, 'no rotation column exists');
    });

    test('returns 400 when no updatable field is provided', async () => {
      const res = await auth.patch(`/library/rotation/${testRotationId}`).send({}).expect(400);

      expectErrorContains(res, 'provide at least one of');
    });

    test('returns 400 with invalid date format', async () => {
      const res = await auth.patch(`/library/rotation/${testRotationId}`).send({ add_date: '01/15/2024' }).expect(400);

      expectErrorContains(res, 'Incorrect Date Format');
    });

    // Well-formed shape, impossible calendar date. Used to sail through the
    // 400 gate and surface as a PG 22008 -> 500 + Sentry event.
    test('returns 400 for a well-formed but impossible calendar date', async () => {
      const res = await auth.patch(`/library/rotation/${testRotationId}`).send({ add_date: '2026-09-31' }).expect(400);

      expectErrorContains(res, 'Incorrect Date Format');
    });

    test('returns 404 for a rotation id that does not exist', async () => {
      await auth.patch('/library/rotation/999999999').send({ add_date: '2024-01-15' }).expect(404);
    });
  });

  /**
   * `?status=`, `card`, `urls` (BS#2473). Bin 'S' (Singles) — the
   * lightest-used bin in the seed fixture, same choice `rotation-cards.spec.js`
   * makes — so this suite's rows and cards don't collide with the 'M'/'L'/'H'
   * fixtures other tests in this file depend on.
   */
  describe('status param + card/urls (BS#2473)', () => {
    const createdRotationIds = [];
    const createdCardIds = [];

    afterEach(async () => {
      await deleteRotationRows(createdRotationIds);
      createdRotationIds.length = 0;
      if (createdCardIds.length) {
        const sql = getTestDb();
        await sql`DELETE FROM ${sql(SCHEMA)}.rotation_cards WHERE id IN ${sql(createdCardIds)}`;
        createdCardIds.length = 0;
      }
    });

    test('status defaults to active — byte-compatible with the pre-#2473 read', async () => {
      const created = await auth.post('/library/rotation').send({ album_id: 2, rotation_bin: 'S' }).expect(201);
      createdRotationIds.push(created.body.id);

      const noParam = await auth.get('/library/rotation').expect(200);
      const explicitActive = await auth.get('/library/rotation?status=active').expect(200);
      const findRow = (res) => res.body.find((r) => r.rotation_id === created.body.id);

      expect(findRow(noParam)).toBeDefined();
      expect(findRow(explicitActive)).toEqual(findRow(noParam));
    });

    // The three facets are provably DIFFERENT sets, one membership case per
    // row state. A killed-as-TRUE (or active-stops-excluding-expired-kills)
    // regression fails at least one of these three.

    test('a future-dated kill appears in BOTH active and killed — non-partition semantics', async () => {
      const created = await auth.post('/library/rotation').send({ album_id: 2, rotation_bin: 'S' }).expect(201);
      createdRotationIds.push(created.body.id);
      const futureDate = new Date();
      futureDate.setDate(futureDate.getDate() + 30);
      const futureIso = futureDate.toISOString().slice(0, 10);

      await auth.patch(`/library/rotation/${created.body.id}`).send({ kill_date: futureIso }).expect(200);

      const active = await auth.get('/library/rotation?status=active').expect(200);
      const killed = await auth.get('/library/rotation?status=killed').expect(200);
      const all = await auth.get('/library/rotation?status=all').expect(200);

      expect(active.body.some((r) => r.rotation_id === created.body.id)).toBe(true);
      expect(killed.body.some((r) => r.rotation_id === created.body.id)).toBe(true);
      expect(all.body.some((r) => r.rotation_id === created.body.id)).toBe(true);
    });

    test('a PAST kill appears in killed and all but NOT active — the rows the admin Unkill list exists for', async () => {
      const created = await auth.post('/library/rotation').send({ album_id: 2, rotation_bin: 'S' }).expect(201);
      createdRotationIds.push(created.body.id);

      await auth.patch(`/library/rotation/${created.body.id}`).send({ kill_date: '2020-01-15' }).expect(200);

      const active = await auth.get('/library/rotation?status=active').expect(200);
      const killed = await auth.get('/library/rotation?status=killed').expect(200);
      const all = await auth.get('/library/rotation?status=all').expect(200);

      expect(active.body.some((r) => r.rotation_id === created.body.id)).toBe(false);
      expect(killed.body.some((r) => r.rotation_id === created.body.id)).toBe(true);
      expect(all.body.some((r) => r.rotation_id === created.body.id)).toBe(true);
    });

    test('a never-killed row appears in active and all but NOT killed', async () => {
      const created = await auth.post('/library/rotation').send({ album_id: 2, rotation_bin: 'S' }).expect(201);
      createdRotationIds.push(created.body.id);

      const active = await auth.get('/library/rotation?status=active').expect(200);
      const killed = await auth.get('/library/rotation?status=killed').expect(200);
      const all = await auth.get('/library/rotation?status=all').expect(200);

      expect(active.body.some((r) => r.rotation_id === created.body.id)).toBe(true);
      expect(killed.body.some((r) => r.rotation_id === created.body.id)).toBe(false);
      expect(all.body.some((r) => r.rotation_id === created.body.id)).toBe(true);
    });

    test('status=all keeps BOTH rows of a duplicate (album, bin) pair; active collapses them to one', async () => {
      // Free-text arm with a per-run album title: the pair's partition key
      // (the name-hash fallback) then belongs to this test alone, so a
      // seeded fixture row can never be the collapse winner.
      const snapshot = { rotation_bin: 'S', artist_name: 'Csillagrablok', album_title: `Collapse Pin ${Date.now()}` };
      const first = await auth.post('/library/rotation').send(snapshot).expect(201);
      createdRotationIds.push(first.body.id);
      const second = await auth.post('/library/rotation').send(snapshot).expect(201);
      createdRotationIds.push(second.body.id);
      const ids = [first.body.id, second.body.id];

      const active = await auth.get('/library/rotation?status=active').expect(200);
      const all = await auth.get('/library/rotation?status=all').expect(200);

      // DISTINCT ON keeps the dropdown shape: one row per (album, bin).
      expect(active.body.filter((r) => ids.includes(r.rotation_id))).toHaveLength(1);
      // Deliberately NOT collapsed: the admin list must offer Unkill on
      // every historical row, not one representative per group.
      expect(all.body.filter((r) => ids.includes(r.rotation_id))).toHaveLength(2);
    });

    test('rejects an unrecognized status value', async () => {
      const res = await auth.get('/library/rotation?status=retired').expect(400);

      expectErrorContains(res, 'status must be one of');
    });

    test('additive shape: the default read is EXACTLY the pre-#2473 key set plus card and urls', async () => {
      // A row is created first so this can never pass vacuously against an
      // empty fixture, and the assertion is a CLOSED key set rather than a
      // has-these-properties subset: the acceptance criterion is "existing
      // consumer shapes unchanged", which means this test must fail when a
      // pre-#2473 key is dropped OR an unplanned key leaks — a
      // `toHaveProperty` loop can catch neither.
      const created = await auth.post('/library/rotation').send({ album_id: 2, rotation_bin: 'S' }).expect(201);
      createdRotationIds.push(created.body.id);

      const res = await auth.get('/library/rotation').expect(200);
      const row = res.body.find((r) => r.rotation_id === created.body.id);
      expect(row).toBeDefined();

      const pre2473Keys = [
        'add_date',
        'album_title',
        'alphabetical_name',
        'artist_name',
        'code_artist_number',
        'code_comp_letter',
        'code_letters',
        'code_number',
        'code_volume_letters',
        'format_name',
        'genre_id',
        'genre_name',
        'id',
        'label_id',
        'legacy_release_id',
        'plays',
        'reconciled_identity',
        'record_label',
        'rotation_add_date',
        'rotation_bin',
        'rotation_id',
        'rotation_kill_date',
      ];
      // BS#4019 added `artwork_url` and `discogsUnavailable` (when linked to a
      // library row; `discogsUnavailableNote` is omitted when null).
      expect(Object.keys(row).sort()).toEqual(
        [...pre2473Keys, 'card', 'urls', 'artwork_url', 'discogsUnavailable'].sort()
      );
    });

    test('urls round-trip on the catalogued write arm', async () => {
      const created = await auth
        .post('/library/rotation')
        .send({ album_id: 2, rotation_bin: 'S', urls: ['https://example.com/a', 'https://example.com/b'] })
        .expect(201);
      createdRotationIds.push(created.body.id);

      const list = await auth.get('/library/rotation').expect(200);
      const row = list.body.find((r) => r.rotation_id === created.body.id);

      expect(row.urls).toEqual(['https://example.com/a', 'https://example.com/b']);
    });

    test('urls round-trip on the free-text (uncatalogued) write arm', async () => {
      const created = await auth
        .post('/library/rotation')
        .send({
          rotation_bin: 'S',
          artist_name: 'Csillagrablok',
          album_title: 'Promo Tape',
          urls: ['https://example.com/promo'],
        })
        .expect(201);
      createdRotationIds.push(created.body.id);

      const list = await auth.get('/library/rotation').expect(200);
      const row = list.body.find((r) => r.rotation_id === created.body.id);

      expect(row.urls).toEqual(['https://example.com/promo']);
    });

    test('POST accepts a scheme-less bare domain — the input the contract tells MDs to paste — and serves it back verbatim', async () => {
      const created = await auth
        .post('/library/rotation')
        .send({ album_id: 2, rotation_bin: 'S', urls: ['bandcamp.com/album/x'] })
        .expect(201);
      createdRotationIds.push(created.body.id);

      const list = await auth.get('/library/rotation').expect(200);
      const row = list.body.find((r) => r.rotation_id === created.body.id);

      expect(row.urls).toEqual(['bandcamp.com/album/x']);
    });

    test('POST enforces the contract bounds on urls: at most 20 entries, 2048 characters each, non-blank strings only', async () => {
      await auth
        .post('/library/rotation')
        .send({ album_id: 2, rotation_bin: 'S', urls: Array.from({ length: 21 }, (_, i) => `example.com/${i}`) })
        .expect(400);

      await auth
        .post('/library/rotation')
        .send({ album_id: 2, rotation_bin: 'S', urls: [`https://example.com/${'a'.repeat(2048)}`] })
        .expect(400);

      const res = await auth
        .post('/library/rotation')
        .send({ album_id: 2, rotation_bin: 'S', urls: [42] })
        .expect(400);
      expectErrorContains(res, 'non-blank strings');
    });

    test('PATCH wholesale-replaces urls with fewer than before', async () => {
      const created = await auth
        .post('/library/rotation')
        .send({
          album_id: 2,
          rotation_bin: 'S',
          urls: ['https://example.com/a', 'https://example.com/b', 'https://example.com/c'],
        })
        .expect(201);
      createdRotationIds.push(created.body.id);

      await auth
        .patch(`/library/rotation/${created.body.id}`)
        .send({ urls: ['https://example.com/only'] })
        .expect(200);

      const list = await auth.get('/library/rotation').expect(200);
      const row = list.body.find((r) => r.rotation_id === created.body.id);

      expect(row.urls).toEqual(['https://example.com/only']);
    });

    test('PATCH card_id moves the row within its bin, and naming a different bin 409s', async () => {
      const cardS = await auth.post('/library/rotation/cards').send({ bin: 'S', name: 'Card S Test' }).expect(200);
      createdCardIds.push(cardS.body.id);
      const cardH = await auth.post('/library/rotation/cards').send({ bin: 'H', name: 'Card H Test' }).expect(200);
      createdCardIds.push(cardH.body.id);
      const created = await auth.post('/library/rotation').send({ album_id: 2, rotation_bin: 'S' }).expect(201);
      createdRotationIds.push(created.body.id);

      await auth.patch(`/library/rotation/${created.body.id}`).send({ card_id: cardS.body.id }).expect(200);

      const list = await auth.get('/library/rotation').expect(200);
      const row = list.body.find((r) => r.rotation_id === created.body.id);
      expect(row.card).toEqual({ id: cardS.body.id, bin: 'S', number: cardS.body.number, name: 'Card S Test' });

      const mismatch = await auth
        .patch(`/library/rotation/${created.body.id}`)
        .send({ card_id: cardH.body.id })
        .expect(409);
      expect(mismatch.body.reason).toBe('rotation_card_bin_mismatch');
    });
  });
});

describe('Library Artists', () => {
  let auth;

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
  });

  describe('POST /library/artists', () => {
    // BS#3799: 'adds new artist' files into genre 11 under clock-drawn letters,
    // so it deletes what it made rather than leave a row a later bucket
    // assertion could count.
    const createdArtistIds = [];

    afterAll(async () => {
      if (createdArtistIds.length > 0) {
        const sql = getTestDb();
        await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(createdArtistIds)}`;
        await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(createdArtistIds)}`;
      }
    });

    // The latest millisecond at or before now whose base-36 form ends in `suffix`.
    const clockEndingIn = (suffix) => {
      const now = Date.now();
      return now - ((now - parseInt(suffix, 36)) % 36 ** 2);
    };

    // The second row pins the clock to the BS#2489 browse bucket: the suffix
    // `ZQ` once filed this artist into that bucket and failed three browse
    // tests (BS#3799).
    test.each([
      ['the current clock', () => Date.now()],
      ['a clock whose suffix is the BS#2489 browse bucket', () => clockEndingIn(BS2489_BROWSE_LETTERS.bucket)],
    ])('adds new artist (%s)', async (_label, clock) => {
      const uniqueSuffix = clockCodeLetters(clock());
      const res = await auth
        .post('/library/artists')
        .send({
          artist_name: `Test Artist ${uniqueSuffix}`,
          code_letters: uniqueSuffix,
          genre_id: 11,
          code_number: 1,
        })
        .expect(201);
      createdArtistIds.push(res.body.id);

      expectFields(res.body, 'id', 'artist_name', 'alphabetical_name', 'code_letters', 'code_number');
      expect(res.body.artist_name).toContain('Test Artist');
      expect(res.body.alphabetical_name).toBeDefined();
      expect(res.body.code_letters).toBe(uniqueSuffix);
      expect(Object.values(BS2489_BROWSE_LETTERS)).not.toContain(res.body.code_letters);
      // A freshly inserted artist has no resolved external IDs, so the
      // nested ReconciledIdentity is null. The flat external-ID columns are
      // not exposed on the wire — they're only accessible via the nested form.
      expect(res.body.reconciled_identity).toBeNull();
      expect(res.body).not.toHaveProperty('discogs_artist_id');
      expect(res.body).not.toHaveProperty('musicbrainz_artist_id');
    });

    test('returns 400 when artist_name is missing', async () => {
      const res = await auth
        .post('/library/artists')
        .send({
          code_letters: 'TS',
          genre_id: 11,
          code_number: 1,
        })
        .expect(400);

      expectErrorContains(res, 'Missing Request Parameters');
    });

    test('returns 400 when code_letters is missing', async () => {
      const res = await auth
        .post('/library/artists')
        .send({
          artist_name: 'Test Artist',
          genre_id: 11,
          code_number: 1,
        })
        .expect(400);

      expectErrorContains(res, 'Missing Request Parameters');
    });

    test('returns 400 when genre_id is missing', async () => {
      const res = await auth
        .post('/library/artists')
        .send({
          artist_name: 'Test Artist',
          code_letters: 'TS',
          code_number: 1,
        })
        .expect(400);

      expectErrorContains(res, 'Missing Request Parameters');
    });

    // BS#2475: omitting code_number is no longer a 400 -- the server assigns
    // bucket-MAX + 1. Seeding the bucket first (a fresh code_letters, so no
    // other test's rows can raise its MAX) makes the assignment
    // deterministic, and the by-code follow-up proves the crossreference row
    // landed too -- the assignment is filed, not just echoed.
    test('server-assigns the next code_number in the bucket when code_number is omitted', async () => {
      const uniqueSuffix = Date.now().toString(36).toUpperCase().slice(-3);

      await auth
        .post('/library/artists')
        .send({
          artist_name: `BS2475 Seed ${uniqueSuffix}`,
          code_letters: uniqueSuffix,
          genre_id: 11,
          code_number: 41,
        })
        .expect(201);

      const res = await auth
        .post('/library/artists')
        .send({
          artist_name: `BS2475 Assigned ${uniqueSuffix}`,
          code_letters: uniqueSuffix,
          genre_id: 11,
        })
        .expect(201);

      expect(res.body.code_number).toBe(42);

      const byCode = await auth
        .get('/library/artists/by-code')
        .query({ genre_id: 11, code_letters: uniqueSuffix, code_number: 42 })
        .expect(200);

      expect(byCode.body.artists).toEqual([
        {
          id: res.body.id,
          artist_name: `BS2475 Assigned ${uniqueSuffix}`,
          code_letters: uniqueSuffix,
          code_number: 42,
          code_comp_letter: null,
          genre_id: 11,
        },
      ]);
    });

    test('accepts optional alphabetical_name and returns it', async () => {
      const uniqueSuffix = Date.now().toString(36).toUpperCase().slice(-3);
      const res = await auth
        .post('/library/artists')
        .send({
          artist_name: `The Band ${uniqueSuffix}`,
          alphabetical_name: `Band ${uniqueSuffix}, The`,
          code_letters: uniqueSuffix,
          genre_id: 11,
          code_number: 1,
        })
        .expect(201);

      expect(res.body.alphabetical_name).toBe(`Band ${uniqueSuffix}, The`);
    });

    describe('genre-scoped artist-name pre-check', () => {
      test('returns a distinguishable 409 when the artist name already exists in the target genre', async () => {
        const uniqueSuffix = Date.now().toString(36).toUpperCase().slice(-3);
        const artistName = `ZZName Dup ${uniqueSuffix}`;

        const first = await auth
          .post('/library/artists')
          .send({
            artist_name: artistName,
            code_letters: `Z${uniqueSuffix.slice(0, 1)}A`,
            genre_id: 11,
            code_number: 501,
          })
          .expect(201);

        const second = await auth
          .post('/library/artists')
          .send({
            artist_name: artistName,
            code_letters: `Z${uniqueSuffix.slice(0, 1)}B`,
            genre_id: 11,
            code_number: 502,
          })
          .expect(409);

        expect(second.body).toEqual({
          message: 'Artist name already exists in that genre.',
          reason: 'artist_name_conflict',
          artist: { artist_id: first.body.id, artist_name: artistName, code_letters: `Z${uniqueSuffix.slice(0, 1)}A` },
        });

        // No second row was inserted for the conflicting name.
        const search = await auth
          .get('/library/artists/search')
          .query({ genre_id: 11, q: artistName, limit: 10 })
          .expect(200);
        expect(search.body.artists).toHaveLength(1);
        expect(search.body.artists[0].id).toBe(first.body.id);
      });

      test('creates successfully when the same name exists only in a different genre', async () => {
        const uniqueSuffix = Date.now().toString(36).toUpperCase().slice(-3);
        const artistName = `ZZName Genre ${uniqueSuffix}`;

        await auth
          .post('/library/artists')
          .send({
            artist_name: artistName,
            code_letters: `Y${uniqueSuffix.slice(0, 1)}A`,
            genre_id: 11,
            code_number: 503,
          })
          .expect(201);

        const res = await auth
          .post('/library/artists')
          .send({
            artist_name: artistName,
            code_letters: `Y${uniqueSuffix.slice(0, 1)}B`,
            genre_id: 6,
            code_number: 504,
          })
          .expect(201);

        expect(res.body.artist_name).toBe(artistName);
        expect(res.body.genre_id).toBe(6);
      });

      test('catches a Unicode-form duplicate (NFD input against an NFC-stored name) in the same genre', async () => {
        const uniqueSuffix = Date.now().toString(36).toUpperCase().slice(-3);
        // ü = U+00FC (precomposed) vs u + U+0308 (combining diaeresis) — same
        // rendered text, byte-distinct until fold_artist_name normalizes both.
        const nameNfc = `ZZName Nilüfer ${uniqueSuffix}`.normalize('NFC');
        const nameNfd = `ZZName Nilüfer ${uniqueSuffix}`.normalize('NFD');
        expect(nameNfc).not.toBe(nameNfd);

        const first = await auth
          .post('/library/artists')
          .send({ artist_name: nameNfc, code_letters: `X${uniqueSuffix.slice(0, 1)}A`, genre_id: 11, code_number: 505 })
          .expect(201);

        const second = await auth
          .post('/library/artists')
          .send({ artist_name: nameNfd, code_letters: `X${uniqueSuffix.slice(0, 1)}B`, genre_id: 11, code_number: 506 })
          .expect(409);

        expect(second.body.reason).toBe('artist_name_conflict');
        expect(second.body.artist.artist_id).toBe(first.body.id);
      });

      test('prefers the code-triple conflict over a simultaneous name conflict, tagged with its own discriminant', async () => {
        const uniqueSuffix = Date.now().toString(36).toUpperCase().slice(-3);
        const artistName = `ZZName Both ${uniqueSuffix}`;
        const codeLetters = `W${uniqueSuffix.slice(0, 2)}`;

        const first = await auth
          .post('/library/artists')
          .send({ artist_name: artistName, code_letters: codeLetters, genre_id: 11, code_number: 507 })
          .expect(201);

        // Same name AND same code triple as the artist above -- both checks
        // would fire independently; the code-triple 409 must win.
        const second = await auth
          .post('/library/artists')
          .send({ artist_name: artistName, code_letters: codeLetters, genre_id: 11, code_number: 507 })
          .expect(409);

        expect(second.body).toEqual({
          message: 'Artist code already exists for that genre and code letters.',
          reason: 'artist_code_conflict',
          artist: {
            artist_id: first.body.id,
            artist_name: artistName,
            code_letters: codeLetters,
            code_comp_letter: null,
          },
        });
      });
    });
  });
});

/**
 * Catalog Track Search — CTA fallback (BS#819, plan §4.1 + §9.2).
 *
 * Exercises the Track 1 (`compilation_track_artist`) fallback in
 * `searchLibrary`. When the primary tsvector + trigram path returns 0 hits
 * AND `CATALOG_TRACK_SEARCH_CTA_ENABLED=true` is set on the backend, the
 * cascade probes CTA via ILIKE on `track_title` / `artist_name` and returns
 * the matched library row with `matched_via.source = 'cta'` + `confidence: 1.0`.
 *
 * Seed: 3 CTA rows in `tests/fixtures/shape.sql` pointing at library_id 7000
 * (Shape Fixture Album Alpha 1). Track titles ('Bioluminescence',
 * 'Echolocation Hymn') are unique tokens that don't appear in any seeded
 * library row's album_title/artist_name, so the primary path can't satisfy
 * the query and short-circuit the cascade.
 *
 * Backend flag gating: these tests follow the rateLimiting.spec.js
 * skip-if-off pattern. `dev_env/docker-compose.yml` sets the flag to true
 * for `ci:testmock`; local runs need to start the backend with
 * `CATALOG_TRACK_SEARCH_CTA_ENABLED=true` in `.env` for the cases to fire.
 */
describe('Library Catalog Track Search (CTA fallback)', () => {
  let auth;
  const postgres = require('postgres');
  let sql;
  const schema = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';

  // Match the shape-fixture seeding so the assertion below describes what's
  // expected on a fresh schema. The CTA fixture rows live in
  // tests/fixtures/shape.sql (BS#819 block).
  const SHAPE_FIXTURE_LIBRARY_ID = 7000;
  const SHAPE_FIXTURE_ALBUM_TITLE = 'Shape Fixture Album Alpha 1';
  const SHAPE_FIXTURE_ARTIST = 'Shape Fixture Artist Alpha';

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
    sql = postgres({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || process.env.CI_DB_PORT || '5433', 10),
      database: process.env.DB_NAME || 'wxyc_db',
      user: process.env.DB_USERNAME || 'test-user',
      password: process.env.DB_PASSWORD || 'test-pw',
    });
  });

  afterAll(async () => {
    await sql.end();
  });

  test('CTA fixture rows are present in compilation_track_artist (sanity)', async () => {
    const rows = await sql.unsafe(
      `SELECT id, library_id, artist_name, track_title
         FROM ${schema}.compilation_track_artist
        WHERE id BETWEEN 7000 AND 7099
        ORDER BY id`
    );
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows.every((r) => r.library_id === SHAPE_FIXTURE_LIBRARY_ID)).toBe(true);
    const titles = rows.map((r) => r.track_title);
    expect(titles).toEqual(expect.arrayContaining(['Bioluminescence', 'Echolocation Hymn']));
  });

  /**
   * The free-text cascade lives behind GET /library/search, not GET /library.
   * GET /library calls `fuzzySearchLibrary` (artist-/title-only fuzzy match);
   * /library/search calls `searchLibrary`, which is the function that runs the
   * tsvector → trigram → CTA → LML cascade. Response shape:
   * `{ success, results, total, query }`, with `results` as `EnrichedLibraryResult[]`.
   */
  test('track-title query returns the comp library row via CTA fallback', async () => {
    // 'Bioluminescence' appears only on CTA rows for library_id 7000. No
    // library row's album_title / artist_name contains it, so the primary
    // tsvector + trigram path returns 0 and the CTA fallback fires.
    const res = await auth.get('/library/search').query({ query: 'Bioluminescence' });

    if (res.status === 200 && Array.isArray(res.body.results) && res.body.results.length === 0) {
      // Backend is running without the CTA flag set; warn so the operator
      // notices. The "fixture present" sanity test already passed, so the
      // seed is correct.
      console.warn(
        '[BS#819] CTA fallback returned no results. Likely the backend is running ' +
          'without CATALOG_TRACK_SEARCH_CTA_ENABLED=true. Set it in .env and restart `npm run dev`.'
      );
      return;
    }

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.results)).toBe(true);
    expect(res.body.results.length).toBeGreaterThanOrEqual(1);
    const hit = res.body.results.find((row) => row.id === SHAPE_FIXTURE_LIBRARY_ID);
    expect(hit).toBeDefined();
    expect(hit.title).toBe(SHAPE_FIXTURE_ALBUM_TITLE);
    expect(hit.artist).toBe(SHAPE_FIXTURE_ARTIST);
  });

  test('CTA hit carries matched_via.source = "cta" and confidence = 1.0', async () => {
    const res = await auth.get('/library/search').query({ query: 'Bioluminescence' });

    if (res.status === 200 && Array.isArray(res.body.results) && res.body.results.length === 0) {
      console.warn('[BS#819] CTA fallback returned no results; see prior test for hint.');
      return;
    }

    expect(res.status).toBe(200);
    const hit = res.body.results.find((row) => row.id === SHAPE_FIXTURE_LIBRARY_ID);
    expect(hit).toBeDefined();
    expect(Array.isArray(hit.matched_via)).toBe(true);
    expect(hit.matched_via.length).toBeGreaterThanOrEqual(1);
    // Two CTA rows have track_title = 'Bioluminescence' (different artists).
    // The CTA grouping in searchLibraryByCTA collapses both into the same
    // EnrichedLibraryResult with one TrackMatchHint per matched CTA row.
    const bioHints = hit.matched_via.filter((m) => m.title === 'Bioluminescence');
    expect(bioHints.length).toBeGreaterThanOrEqual(2);
    bioHints.forEach((hint) => {
      expect(hint.source).toBe('cta');
      expect(hint.confidence).toBe(1.0);
      expect(hint.artist_credit).toMatch(/^Shape Fixture Comp Guest /);
    });
  });

  test('compilation row excluded from Track 2 fallback (dedup precondition)', async () => {
    // Track 2 (`searchLibraryByTrack`) excludes CTA-covered library rows via
    // the SQL at apps/backend/services/library.service.ts ~L956-973:
    //
    //   SELECT library_id FROM compilation_track_artist
    //    WHERE library_id IN (<LML candidates>)
    //      AND track_title ILIKE %query%
    //
    // The full cascade short-circuits before Track 2 fires whenever CTA
    // returns results, so the dedup is only directly observable by running
    // the precondition SELECT against the real DB. This test does both:
    //
    //   1. Run the exact CTA-exclusion SELECT against the seeded fixture
    //      and assert library_id 7000 is in the "to exclude" set.
    //   2. Verify the user-observable shape: even though library_id 7000
    //      would be a candidate for both Track 1 (CTA) and Track 2 (LML),
    //      the cascade returns it exactly once.
    const libraryCandidates = [SHAPE_FIXTURE_LIBRARY_ID];
    const dedupQuery = 'Bioluminescence';
    const ctaCovered = await sql.unsafe(
      `SELECT library_id FROM ${schema}.compilation_track_artist
        WHERE library_id = ANY($1::int[])
          AND track_title ILIKE $2`,
      [libraryCandidates, `%${dedupQuery}%`]
    );
    expect(ctaCovered.map((r) => r.library_id)).toContain(SHAPE_FIXTURE_LIBRARY_ID);

    const res = await auth.get('/library/search').query({ query: 'Bioluminescence' });
    if (res.status === 200 && Array.isArray(res.body.results) && res.body.results.length === 0) {
      console.warn('[BS#819] CTA fallback returned no results; see earlier test for hint.');
      return;
    }
    expect(res.status).toBe(200);
    const matches = res.body.results.filter((row) => row.id === SHAPE_FIXTURE_LIBRARY_ID);
    expect(matches).toHaveLength(1);
  });
});

/**
 * Catalog Track Search — Discogs cross-ref fallback (BS#825, plan §3.2 / §4.2).
 *
 * Exercises the Track 2 (`searchLibraryByTrack`) fallback in `searchLibrary`.
 * When the primary tsvector + trigram path AND the Track 1 CTA fallback both
 * return 0 hits, AND `CATALOG_TRACK_SEARCH_DISCOGS_ENABLED=true` is set on
 * the backend, the cascade calls LML's `/api/v1/lookup` song-only path
 * (`lookupBySong`) and bridges each `library_item.id` →
 * `library.legacy_release_id` → BS `library.id`.
 *
 * Fixture wiring (shared with `tests/fixtures/track-search.fixture.ts`):
 *  - Library rows seeded in `tests/fixtures/shape.sql` (Track 2 block) with
 *    `legacy_release_id` ∈ {65880, 65881, 65882}.
 *  - Mock LML's `songLookup` map in
 *    `dev_env/mock-api-server/src/fixtures/lml.json` returns each
 *    `library_item.id` with a per-source `matched_via` hint:
 *      "vi scose poise"      → discogs_master (Confield, 65880, lib 7100)
 *      "xqfp7k zelmpo b3nvh4" → discogs_release (synthetic, 65881, lib 7101)
 *      "wbtr2x cmprs 9azn5"   → discogs_master (CTA collision, 65882, lib 7102)
 *  - CTA seed in shape.sql also points at library 7102 for the CTA-collision
 *    query, so Track 1 wins and Track 2's CTA-exclusion SELECT can be
 *    asserted against the seeded data.
 *
 * Backend flag gating mirrors the BS#819 / CTA pattern:
 * `dev_env/docker-compose.yml` sets `CATALOG_TRACK_SEARCH_DISCOGS_ENABLED=true`
 * for the CI backend so `ci:testmock` exercises Track 2 end-to-end; local
 * dev runs need the flag in `.env` for the cases to fire. Each test follows
 * the skip-if-off pattern: when the cascade returns 0 hits (the flag-off
 * shape), the test warns and short-circuits rather than fails.
 */
describe('Library Catalog Track Search (Discogs cross-ref fallback)', () => {
  let auth;
  const postgres = require('postgres');
  let sql;
  const schema = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';

  // Mirror of tests/fixtures/track-search.fixture.ts. Constants are duplicated
  // here because the integration suite is plain JS (no ts-jest transform on
  // jest.config.json) and can't `require` a .ts file at runtime. The TS file
  // is the documented source of truth; update both in lockstep.
  const CONFIELD = {
    libraryId: 7100,
    legacyReleaseId: 65880,
    albumTitle: 'Confield',
    artistName: 'Autechre',
  };
  const DIRECT_RELEASE = {
    libraryId: 7101,
    legacyReleaseId: 65881,
    albumTitle: 'Synth Bayou Quarterly',
    artistName: 'Liminal Cartographer',
  };
  const CTA_COLLISION = {
    libraryId: 7102,
    legacyReleaseId: 65882,
    albumTitle: 'Polychrome Aviary',
  };
  const QUERIES = {
    CONFIELD_TRACK: 'vi scose poise',
    DIRECT_RELEASE_TRACK: 'xqfp7k zelmpo b3nvh4',
    CTA_COLLISION_TRACK: 'wbtr2x cmprs 9azn5',
  };

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
    sql = postgres({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || process.env.CI_DB_PORT || '5433', 10),
      database: process.env.DB_NAME || 'wxyc_db',
      user: process.env.DB_USERNAME || 'test-user',
      password: process.env.DB_PASSWORD || 'test-pw',
    });
  });

  afterAll(async () => {
    await sql.end();
  });

  test('Track 2 fixture library rows are present and linked to the right legacy_release_ids (sanity)', async () => {
    const rows = await sql.unsafe(
      `SELECT id, legacy_release_id, album_title, artist_name
         FROM ${schema}.library
        WHERE id IN (${CONFIELD.libraryId}, ${DIRECT_RELEASE.libraryId}, ${CTA_COLLISION.libraryId})
        ORDER BY id`
    );
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.legacy_release_id)).toEqual([
      CONFIELD.legacyReleaseId,
      DIRECT_RELEASE.legacyReleaseId,
      CTA_COLLISION.legacyReleaseId,
    ]);
    expect(rows.map((r) => r.album_title)).toEqual([
      CONFIELD.albumTitle,
      DIRECT_RELEASE.albumTitle,
      CTA_COLLISION.albumTitle,
    ]);
  });

  test('"vi scose poise" returns Confield via discogs_master Track 2 hit', async () => {
    // No seeded library row's album_title or artist_name contains the phrase
    // "vi scose poise", and no CTA row's track_title / artist_name does
    // either, so the cascade must pass through Track 1 (CTA) and land on
    // Track 2 (LML). The mock LML's songLookup map returns
    // library_item.id=65880 with matched_via.source="discogs_master", which
    // searchLibraryByTrack bridges back to BS library.id=7100.
    const res = await auth.get('/library/search').query({ query: QUERIES.CONFIELD_TRACK });

    if (res.status === 200 && Array.isArray(res.body.results) && res.body.results.length === 0) {
      console.warn(
        '[BS#825] Track 2 fallback returned no results. Likely the backend is running ' +
          'without CATALOG_TRACK_SEARCH_DISCOGS_ENABLED=true. Set it in .env and restart `npm run dev`.'
      );
      return;
    }

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.results)).toBe(true);
    const hit = res.body.results.find((row) => row.id === CONFIELD.libraryId);
    expect(hit).toBeDefined();
    expect(hit.title).toBe(CONFIELD.albumTitle);
    expect(hit.artist).toBe(CONFIELD.artistName);
    expect(Array.isArray(hit.matched_via)).toBe(true);
    expect(hit.matched_via.length).toBeGreaterThanOrEqual(1);
    expect(hit.matched_via[0].source).toBe('discogs_master');
  });

  test('direct-release CEI query carries matched_via.source = "discogs_release"', async () => {
    // Synthetic query keyed to the mock LML's `songLookup` entry whose
    // matched_via.source is discogs_release (vs discogs_master). Asserts
    // BS forwards LML's matched_via verbatim — Backend does not rewrite the
    // per-source provenance.
    const res = await auth.get('/library/search').query({ query: QUERIES.DIRECT_RELEASE_TRACK });

    if (res.status === 200 && Array.isArray(res.body.results) && res.body.results.length === 0) {
      console.warn('[BS#825] Track 2 fallback returned no results; see prior test for hint.');
      return;
    }

    expect(res.status).toBe(200);
    const hit = res.body.results.find((row) => row.id === DIRECT_RELEASE.libraryId);
    expect(hit).toBeDefined();
    expect(hit.title).toBe(DIRECT_RELEASE.albumTitle);
    expect(hit.artist).toBe(DIRECT_RELEASE.artistName);
    expect(Array.isArray(hit.matched_via)).toBe(true);
    expect(hit.matched_via.length).toBeGreaterThanOrEqual(1);
    expect(hit.matched_via[0].source).toBe('discogs_release');
  });

  test('CTA-covered library row is not re-emitted via Track 2 (dedup precondition)', async () => {
    // The CTA collision query matches both a CTA row (Track 1) and the mock
    // LML's songLookup (Track 2) for library_id=7102. The cascade
    // short-circuits at Track 1 whenever CTA returns results, so the
    // user-observable shape is: exactly one result, sourced from CTA. The
    // Track 2 exclusion SELECT in searchLibraryByTrack
    // (apps/backend/services/library.service.ts) is the durable fix — this
    // test exercises both the precondition SELECT and the user-facing
    // behavior, mirroring the BS#819 / CTA dedup precondition test.
    const dedupQuery = QUERIES.CTA_COLLISION_TRACK;
    const ctaCovered = await sql.unsafe(
      `SELECT library_id FROM ${schema}.compilation_track_artist
        WHERE library_id = ANY($1::int[])
          AND track_title ILIKE $2`,
      [[CTA_COLLISION.libraryId], `%${dedupQuery}%`]
    );
    expect(ctaCovered.map((r) => r.library_id)).toContain(CTA_COLLISION.libraryId);

    const res = await auth.get('/library/search').query({ query: dedupQuery });
    if (res.status === 200 && Array.isArray(res.body.results) && res.body.results.length === 0) {
      console.warn('[BS#825] Track 2 fallback returned no results; see earlier test for hint.');
      return;
    }
    expect(res.status).toBe(200);
    const matches = res.body.results.filter((row) => row.id === CTA_COLLISION.libraryId);
    expect(matches).toHaveLength(1);
    // The single hit must come from Track 1 (CTA) — Track 2 must not
    // duplicate it. matched_via.source = 'cta' is the load-bearing
    // observation: if Track 2 had emitted alongside, the hit's
    // matched_via would also (or only) carry 'discogs_master' from the
    // mock-LML response.
    expect(Array.isArray(matches[0].matched_via)).toBe(true);
    expect(matches[0].matched_via.length).toBeGreaterThanOrEqual(1);
    matches[0].matched_via.forEach((hint) => {
      expect(hint.source).toBe('cta');
    });
  });
});

/**
 * GET /library/ — catalog-route cascade (BS#972).
 *
 * `searchForAlbum` (mounted at `GET /library/`) is what dj-site's classic +
 * modern catalog live-search and the iOS DJ tool both call. Today it
 * shortcuts straight to `libraryService.fuzzySearchLibrary`, which tops out
 * at tsvector + trigram — the CTA + LML `/lookup` cascade in
 * `libraryService.searchLibrary` is unreachable from any catalog HTTP route.
 * That makes `matched_via` empty on every wire response, so dj-site's
 * MatchedTrackChips and iOS's MatchedTrackBadge stay dark even with both
 * flags strict-`true`.
 *
 * These cases drive the same CTA + Track 2 fixtures as the `/library/search`
 * suites above, but through the catalog route. They follow the
 * skip-if-flag-off pattern: a 0-result response in CI means the flag isn't
 * set; the test warns and short-circuits.
 *
 * dj-site sends the same string as both `artist_name` and `album_title`
 * (both-mode) for its live search; that's the case wired here. Split-field
 * queries stay on the legacy `fuzzySearchLibrary` path and don't run the
 * cascade — out of scope for this ticket.
 */
describe('GET /library cascade — catalog route serves matched_via (BS#972)', () => {
  let auth;
  // CTA fixture (mirror of the BS#819 block above).
  const CTA_LIBRARY_ID = 7000;
  const CTA_ALBUM_TITLE = 'Shape Fixture Album Alpha 1';
  const CTA_ARTIST = 'Shape Fixture Artist Alpha';
  // Track 2 fixture (mirror of the BS#825 block above).
  const CONFIELD_LIBRARY_ID = 7100;
  const CONFIELD_ALBUM_TITLE = 'Confield';
  const CONFIELD_TRACK_QUERY = 'vi scose poise';

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
  });

  test('both-mode CTA query returns the comp library row with matched_via.source = "cta"', async () => {
    const res = await auth
      .get('/library')
      .query({ artist_name: 'Bioluminescence', album_title: 'Bioluminescence', n: 10 })
      .expect(200);

    expectArray(res);
    if (res.body.length === 0) {
      console.warn(
        '[BS#972] /library/ catalog cascade returned no results. Likely the backend is running ' +
          'without CATALOG_TRACK_SEARCH_CTA_ENABLED=true. Set it in .env and restart `npm run dev`.'
      );
      return;
    }

    const hit = res.body.find((row) => row.id === CTA_LIBRARY_ID);
    expect(hit).toBeDefined();
    expect(hit.album_title).toBe(CTA_ALBUM_TITLE);
    expect(hit.artist_name).toBe(CTA_ARTIST);
    expect(Array.isArray(hit.matched_via)).toBe(true);
    expect(hit.matched_via.length).toBeGreaterThanOrEqual(1);
    const bioHints = hit.matched_via.filter((m) => m.title === 'Bioluminescence');
    expect(bioHints.length).toBeGreaterThanOrEqual(1);
    bioHints.forEach((hint) => {
      expect(hint.source).toBe('cta');
      expect(hint.confidence).toBe(1.0);
    });
  });

  test('both-mode Track 2 query ("vi scose poise") returns Confield via LML fallback', async () => {
    const res = await auth
      .get('/library')
      .query({ artist_name: CONFIELD_TRACK_QUERY, album_title: CONFIELD_TRACK_QUERY, n: 10 })
      .expect(200);

    expectArray(res);
    if (res.body.length === 0) {
      console.warn(
        '[BS#972] /library/ catalog cascade returned no Track 2 results. Likely the backend is running ' +
          'without CATALOG_TRACK_SEARCH_DISCOGS_ENABLED=true. Set it in .env and restart `npm run dev`.'
      );
      return;
    }

    const hit = res.body.find((row) => row.id === CONFIELD_LIBRARY_ID);
    expect(hit).toBeDefined();
    expect(hit.album_title).toBe(CONFIELD_ALBUM_TITLE);
    expect(Array.isArray(hit.matched_via)).toBe(true);
    expect(hit.matched_via.length).toBeGreaterThanOrEqual(1);
    // Mock LML's songLookup map returns matched_via.source = 'discogs_master'
    // for the Confield row; bridged via library.legacy_release_id back to BS.
    expect(hit.matched_via.some((m) => m.source && m.source.startsWith('discogs'))).toBe(true);
  });

  test('direct tsvector hit never carries matched_via (cascade only fires on primary 0-hit)', async () => {
    // 'Built to Spill' is in the seed fixture and matches tsvector cleanly;
    // the cascade must NOT fire, so the response must not carry matched_via.
    const res = await auth
      .get('/library')
      .query({ artist_name: 'Built to Spill', album_title: 'Built to Spill', n: 5 })
      .expect(200);

    expectArray(res);
    expect(res.body.length).toBeGreaterThan(0);
    res.body.forEach((row) => {
      expect(row.matched_via).toBeUndefined();
    });
  });

  test('split-field queries skip the cascade (not in scope for #972)', async () => {
    // artist_name !== album_title routes through the legacy fuzzySearchLibrary
    // path. With nonsense values for both fields, the response must be empty
    // (no cascade backfill, no matched_via).
    const res = await auth
      .get('/library')
      .query({ artist_name: 'xyznoartist', album_title: 'xyznoalbum', n: 5 })
      .expect(200);

    expectArray(res);
    expect(res.body.length).toBe(0);
  });
});

describe('Library artist_name cascade trigger (A.3 / 0060)', () => {
  const postgres = require('postgres');
  let sql;
  let artistId;
  let albumIds;
  const schema = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
  const originalName = `Cascade Origin ${Date.now()}`;
  const renamedName = `Cascade Renamed ${Date.now()}`;

  beforeAll(async () => {
    sql = postgres({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || process.env.CI_DB_PORT || '5433', 10),
      database: process.env.DB_NAME || 'wxyc_db',
      user: process.env.DB_USERNAME || 'test-user',
      password: process.env.DB_PASSWORD || 'test-pw',
    });

    // Seed: one artist, two library rows for that artist with the
    // pre-rename denormalized name.
    const codeLetters = `Z${Date.now().toString(36).toUpperCase().slice(-2)}`;
    const artistRes = await sql.unsafe(`
      INSERT INTO ${schema}.artists (artist_name, alphabetical_name, code_letters)
      VALUES ('${originalName}', '${originalName}', '${codeLetters}')
      RETURNING id
    `);
    artistId = artistRes[0].id;

    const albumRes = await sql.unsafe(`
      INSERT INTO ${schema}.library
        (artist_id, genre_id, format_id, album_title, label, code_number, artist_name)
      VALUES
        (${artistId}, 11, 1, 'Cascade Album One', 'Cascade Label', 1, '${originalName}'),
        (${artistId}, 11, 1, 'Cascade Album Two', 'Cascade Label', 2, '${originalName}')
      RETURNING id
    `);
    albumIds = albumRes.map((r) => r.id);
  });

  afterAll(async () => {
    if (albumIds?.length) {
      await sql.unsafe(`DELETE FROM ${schema}.library WHERE id IN (${albumIds.join(',')})`);
    }
    if (artistId) {
      await sql.unsafe(`DELETE FROM ${schema}.artists WHERE id = ${artistId}`);
    }
    await sql.end();
  });

  test('renaming artists.artist_name updates every library row for that artist', async () => {
    await sql.unsafe(`
      UPDATE ${schema}.artists
         SET artist_name = '${renamedName}'
       WHERE id = ${artistId}
    `);

    const rows = await sql.unsafe(
      `SELECT artist_name FROM ${schema}.library WHERE artist_id = ${artistId} ORDER BY id`
    );

    expect(rows).toHaveLength(2);
    rows.forEach((row) => expect(row.artist_name).toBe(renamedName));
  });
});

describe('Library Artists Search', () => {
  let auth;

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
  });

  test('searches artists in a genre by prefix', async () => {
    const res = await auth.get('/library/artists/search').query({ genre_id: 11, q: 'Bu', limit: 10 }).expect(200);

    expect(res.body.artists).toBeDefined();
    expect(Array.isArray(res.body.artists)).toBe(true);
    expect(res.body.artists.length).toBeGreaterThan(0);
    const built = res.body.artists.find((a) => a.artist_name.toLowerCase().includes('built'));
    expect(built).toBeDefined();
    // BS#2410: `genre_id`/`genre_name` are additive on this genre-scoped mode
    // — both existing consumers pass a genre and ignore the two new keys — and
    // they are what makes the library-wide mode below legible at all.
    expectFields(built, 'id', 'artist_name', 'code_letters', 'code_number', 'genre_id', 'genre_name');
    expect(built.code_letters).toBe('BU');
    expect(built.genre_id).toBe(11);
    expect(built.genre_name).toBe('Rock');
  });

  test('returns 400 when q is too short', async () => {
    const res = await auth.get('/library/artists/search').query({ genre_id: 11, q: 'B' }).expect(400);

    expectErrorContains(res, 'q');
  });

  test('returns 400 when genre_id is invalid', async () => {
    const res = await auth.get('/library/artists/search').query({ genre_id: 0, q: 'Bu' }).expect(400);

    expectErrorContains(res, 'genre_id');
  });

  /**
   * BS#2410 item 1: `genre_id` is optional. The import screen's duplicate-
   * artist guard is a library-wide question — "is this artist already filed
   * anywhere?" — which a genre-locked endpoint cannot answer.
   *
   * The fixture artist carries two genre memberships because that is the case
   * the row shape exists for: library-wide, the result is one row per (artist,
   * genre) pair, each with its own `code_number`, so the row has to say which
   * genre its number belongs to.
   */
  describe('without genre_id (library-wide)', () => {
    const uniq = Date.now();
    const artistName = `Juana Molina BS2410 ${uniq}`;
    let artistId;

    beforeAll(async () => {
      const sql = getTestDb();
      const [row] = await sql`
        INSERT INTO ${sql(SCHEMA)}.artists (artist_name, alphabetical_name, code_letters)
        VALUES (${artistName}, ${artistName}, 'MO')
        RETURNING id
      `;
      artistId = row.id;
      await sql`
        INSERT INTO ${sql(SCHEMA)}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
        VALUES (${artistId}, 11, 901), (${artistId}, 15, 902)
      `;
    });

    afterAll(async () => {
      if (!artistId) return;
      const sql = getTestDb();
      await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id = ${artistId}`;
      await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id = ${artistId}`;
    });

    test('answers 200 instead of 400', async () => {
      const res = await auth.get('/library/artists/search').query({ q: 'juana' }).expect(200);

      expect(Array.isArray(res.body.artists)).toBe(true);
    });

    test('returns one row per genre membership, each naming its genre', async () => {
      const res = await auth.get('/library/artists/search').query({ q: 'juana', limit: 20 }).expect(200);

      const mine = res.body.artists.filter((a) => a.id === artistId);
      expect(mine).toHaveLength(2);
      // Sort numerically, not with the default string coercion: '15' < '2'
      // would reorder this pair the moment either fixture genre id changes.
      expect(mine.map((a) => [a.genre_id, a.genre_name, a.code_number]).sort((a, b) => a[0] - b[0])).toEqual([
        [11, 'Rock', 901],
        [15, 'Electronic', 902],
      ]);
      mine.forEach((row) => {
        expectFields(row, 'id', 'artist_name', 'code_letters', 'code_number', 'genre_id', 'genre_name');
        expect(row.artist_name).toBe(artistName);
        expect(row.code_letters).toBe('MO');
      });
    });

    test('is genuinely library-wide — it crosses genres', async () => {
      // 'jo' prefix-matches Jockstrap (Rock) and John Coltrane (Jazz) in the
      // seed. A still-filtered query would return at most one genre's rows.
      const res = await auth.get('/library/artists/search').query({ q: 'jo', limit: 20 }).expect(200);

      const genreIds = new Set(res.body.artists.map((a) => a.genre_id));
      expect(genreIds.size).toBeGreaterThan(1);
    });

    test('narrows to the given genre when one is supplied', async () => {
      const res = await auth.get('/library/artists/search').query({ genre_id: 15, q: 'juana' }).expect(200);

      const mine = res.body.artists.filter((a) => a.id === artistId);
      expect(mine).toHaveLength(1);
      expect(mine[0].genre_id).toBe(15);
      expect(mine[0].genre_name).toBe('Electronic');
      expect(mine[0].code_number).toBe(902);
    });

    test('still enforces the 2-character minimum on q', async () => {
      const res = await auth.get('/library/artists/search').query({ q: 'j' }).expect(400);

      expectErrorContains(res, 'q');
    });
  });
});

describe('Library Artists Peek Code', () => {
  let auth;

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
  });

  test('peeks next code_artist_number', async () => {
    const res = await auth.get('/library/artists/peek-code').query({ code_letters: 'BU', genre_id: 11 }).expect(200);

    // BU is the code for Built to Spill and has artist_genre_code 60
    expect(res.body.next_code_number).toBe(61);
  });

  // BS#2149 regression. `peekArtistNumber` reads exactly two query parameters,
  // so this compares the responses to the two call shapes dj-site sends rather
  // than re-asserting a constant: an implementation that started consuming
  // `code_number` would make these two bodies differ.
  test('answers identically with and without a stray code_number (BS#2149)', async () => {
    const twoParam = await auth
      .get('/library/artists/peek-code')
      .query({ code_letters: 'BU', genre_id: 11 })
      .expect(200);

    const withStrayCodeNumber = await auth
      .get('/library/artists/peek-code')
      .query({ code_letters: 'BU', genre_id: 11, code_number: 60 })
      .expect(200);

    expect(withStrayCodeNumber.body).toEqual(twoParam.body);
    // And the value is still the next FREE number, not the code that was passed.
    expect(withStrayCodeNumber.body.next_code_number).toBe(61);
  });

  // peek-code answers "next free number" even for a code that IS assigned --
  // the question by-code exists to answer instead. If peek-code ever started
  // resolving the triple, this would return 60 (or an artist) rather than 61.
  test('still reports the next free number for an already-assigned code (BS#2149)', async () => {
    const res = await auth
      .get('/library/artists/peek-code')
      .query({ code_letters: 'BU', genre_id: 11, code_number: 60 })
      .expect(200);

    expect(res.body).toEqual({ next_code_number: 61 });
    expect(res.body.artists).toBeUndefined();
  });
});

describe('Library Artists By Code', () => {
  let auth;
  let sql;

  // A code triple deliberately given TWO owners, mirroring the production V/A
  // shape: `code_letters = 'V/A'` with `artist_genre_code = 0`, several distinct
  // shelf buckets filed under it. Seeded directly because the write path
  // (POST /library/artists) refuses a duplicate code triple by design, so the
  // collision it cannot create is one only SQL can set up.
  const CONTESTED = { genre_id: 11, code_letters: 'V/A', code_number: 0 };
  const SEEDED_NAMES = ['BS2149 Various - B', 'BS2149 Various - A'];
  const seededArtistIds = [];

  beforeAll(async () => {
    auth = createAuthRequest(request, global.access_token);
    sql = getTestDb();

    // Inserted in reverse alphabetical order on purpose: the endpoint's ordering
    // must come from its ORDER BY, not from insertion/physical row order.
    for (const name of SEEDED_NAMES) {
      const [row] = await sql`
        INSERT INTO ${sql(SCHEMA)}.artists (artist_name, alphabetical_name, code_letters)
        VALUES (${name}, ${name}, ${CONTESTED.code_letters})
        RETURNING id`;
      seededArtistIds.push(row.id);
      await sql`
        INSERT INTO ${sql(SCHEMA)}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
        VALUES (${row.id}, ${CONTESTED.genre_id}, ${CONTESTED.code_number})`;
    }
  });

  afterAll(async () => {
    if (seededArtistIds.length > 0) {
      await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(seededArtistIds)}`;
      await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(seededArtistIds)}`;
    }
  });

  test('resolves a fully-specified code to a one-element list when it has a single owner', async () => {
    // BU/11/60 is Built to Spill's seeded code triple.
    const res = await auth
      .get('/library/artists/by-code')
      .query({ genre_id: 11, code_letters: 'BU', code_number: 60 })
      .expect(200);

    expect(Array.isArray(res.body.artists)).toBe(true);
    expect(res.body.artists).toHaveLength(1);
    expectFields(res.body.artists[0], 'id', 'artist_name', 'code_letters', 'code_number', 'genre_id');
    expect(res.body.artists[0].artist_name).toBe('Built to Spill');
    expect(res.body.artists[0].code_letters).toBe('BU');
    expect(res.body.artists[0].code_number).toBe(60);
    expect(res.body.artists[0].genre_id).toBe(11);
  });

  // The V/A librarian invariant: each `Various Artists - <LETTER>` / `Soundtracks
  // - <LETTER>` bucket sharing one code is a distinct shelf location, so all of
  // them must stay reachable. An unordered LIMIT 1 answered one arbitrary owner.
  test('returns EVERY owner of a contested code, not one arbitrary row', async () => {
    const res = await auth.get('/library/artists/by-code').query(CONTESTED).expect(200);

    // Compare against the database's own count for this triple, so the assertion
    // holds whether or not the environment's fixture already carries V/A rows.
    const [{ count }] = await sql`
      SELECT COUNT(*)::int AS count
      FROM ${sql(SCHEMA)}.genre_artist_crossreference gac
      JOIN ${sql(SCHEMA)}.artists a ON a.id = gac.artist_id
      WHERE a.code_letters = ${CONTESTED.code_letters}
        AND gac.genre_id = ${CONTESTED.genre_id}
        AND gac.artist_genre_code = ${CONTESTED.code_number}`;

    expect(count).toBeGreaterThanOrEqual(2);
    expect(res.body.artists).toHaveLength(count);

    const returnedNames = res.body.artists.map((a) => a.artist_name);
    for (const name of SEEDED_NAMES) {
      expect(returnedNames).toContain(name);
    }
    // Every owner carries a distinct id -- no row is duplicated to pad the list.
    expect(new Set(res.body.artists.map((a) => a.id)).size).toBe(res.body.artists.length);
  });

  test('orders the owners deterministically by artist_name, then id', async () => {
    const first = await auth.get('/library/artists/by-code').query(CONTESTED).expect(200);
    const second = await auth.get('/library/artists/by-code').query(CONTESTED).expect(200);

    // Repeated calls agree.
    expect(second.body.artists).toEqual(first.body.artists);

    // The two seeded buckets come back in alphabetical order, the reverse of the
    // order they were inserted in.
    const seededOrder = first.body.artists.map((a) => a.artist_name).filter((n) => SEEDED_NAMES.includes(n));
    expect(seededOrder).toEqual(['BS2149 Various - A', 'BS2149 Various - B']);
  });

  // The whole Various-Artists surface is filed at artist_genre_code 0; a `< 1`
  // floor made compilations -- the class with no artist name to search by, and
  // so the class that most needs code-first resolution -- unanswerable.
  test('accepts code_number 0 (the Various-Artists filing)', async () => {
    const res = await auth.get('/library/artists/by-code').query(CONTESTED).expect(200);

    expect(res.body.artists.length).toBeGreaterThan(0);
    for (const artist of res.body.artists) {
      expect(artist.code_number).toBe(0);
      expect(artist.code_letters).toBe('V/A');
    }
  });

  test('returns 404 with reason code_not_assigned for an unassigned code in a known genre', async () => {
    const res = await auth
      .get('/library/artists/by-code')
      .query({ genre_id: 11, code_letters: 'BU', code_number: 999999 })
      .expect(404);

    expect(res.body.reason).toBe('code_not_assigned');
    expectErrorContains(res, 'not assigned');
  });

  test('returns 404 with reason genre_not_found for an unknown genre_id', async () => {
    const res = await auth
      .get('/library/artists/by-code')
      .query({ genre_id: 999999, code_letters: 'BU', code_number: 60 })
      .expect(404);

    expect(res.body.reason).toBe('genre_not_found');
    expectErrorContains(res, 'Genre not found');
  });

  // The acceptance criterion is a *documented distinct outcome*, which means a
  // machine-readable discriminant -- not two prose messages a client must parse.
  test('gives the two 404s different reasons', async () => {
    const unknownGenre = await auth
      .get('/library/artists/by-code')
      .query({ genre_id: 999999, code_letters: 'BU', code_number: 60 })
      .expect(404);
    const freeCode = await auth
      .get('/library/artists/by-code')
      .query({ genre_id: 11, code_letters: 'BU', code_number: 999999 })
      .expect(404);

    expect(unknownGenre.body.reason).not.toBe(freeCode.body.reason);
  });

  test('returns 400 for a malformed code_number', async () => {
    const res = await auth
      .get('/library/artists/by-code')
      .query({ genre_id: 11, code_letters: 'BU', code_number: 'not-a-number' })
      .expect(400);

    expectErrorContains(res, 'code_number');
  });

  test('returns 400 for a negative code_number', async () => {
    const res = await auth
      .get('/library/artists/by-code')
      .query({ genre_id: 11, code_letters: 'BU', code_number: -1 })
      .expect(400);

    expectErrorContains(res, 'code_number');
  });

  // BS#1800 class: both bind to int4 columns, so a value that passes
  // Number.isInteger but overflows int4 used to reach Postgres and answer a
  // generic 500 (SQLSTATE 22003) plus a Sentry capture.
  test.each([
    ['genre_id', { genre_id: 2147483648, code_letters: 'BU', code_number: 60 }],
    ['code_number', { genre_id: 11, code_letters: 'BU', code_number: 2147483648 }],
  ])('returns 400, not 500, for a %s above INT4_MAX', async (param, query) => {
    const res = await auth.get('/library/artists/by-code').query(query).expect(400);

    expectErrorContains(res, param);
  });

  // Without normalization, ` BU ` and `bu` answer the "this code is free" 404 and
  // invite the librarian to mint a duplicate shelf code.
  test.each([
    ['lower-cased', 'bu'],
    ['whitespace-padded', ' BU '],
  ])('resolves a %s code_letters to the same artist', async (_label, codeLetters) => {
    const res = await auth
      .get('/library/artists/by-code')
      .query({ genre_id: 11, code_letters: codeLetters, code_number: 60 })
      .expect(200);

    expect(res.body.artists).toHaveLength(1);
    expect(res.body.artists[0].artist_name).toBe('Built to Spill');
    // The response echoes the stored value, not the caller's spelling.
    expect(res.body.artists[0].code_letters).toBe('BU');
  });

  // Each case omits exactly one parameter and asserts the message names THAT one
  // and not the other -- a message listing both would pass no matter which
  // parameter the handler actually refused on. `code_number` left this list in
  // BS#2489: omitting it selects the browse rather than a refusal, covered in
  // 'Library Artists Code Bucket Browse' below.
  test.each([['genre_id'], ['code_letters']])(
    'returns 400 naming %s, and only %s, when it is the one missing',
    async (param) => {
      const query = { genre_id: 11, code_letters: 'BU', code_number: 60 };
      delete query[param];

      const res = await auth.get('/library/artists/by-code').query(query).expect(400);

      expectErrorContains(res, param);
      for (const other of ['genre_id', 'code_letters'].filter((p) => p !== param)) {
        expect(res.body.message).not.toContain(other);
      }
    }
  );

  test.each([
    ['code_letters', '/library/artists/by-code?genre_id=11&code_letters=B&code_letters=U&code_number=60'],
    ['genre_id', '/library/artists/by-code?genre_id=11&genre_id=12&code_letters=BU&code_number=60'],
    ['code_number', '/library/artists/by-code?genre_id=11&code_letters=BU&code_number=60&code_number=61'],
  ])('returns 400 when %s is repeated (Express string[] parsing)', async (param, path) => {
    const res = await auth.get(path).expect(400);

    expectErrorContains(res, param);
  });
});

// BS#2489: the same route with `code_number` omitted -- the blank-call-number
// browse `chooseLibraryCodeOrArtist.jsp` fell through to
// `multipleArtistsDisplay.jsp` for.
describe('Library Artists Code Bucket Browse (BS#2489)', () => {
  let auth;
  let sql;

  const GENRE_ID = 11;
  const { bucket: BUCKET_LETTERS, solo: SOLO_LETTERS, empty: EMPTY_LETTERS } = BS2489_BROWSE_LETTERS;

  // Seeded in an order that is NOT the number order, and with a repeated number,
  // so the response order can only come from the ORDER BY: a browse that
  // returned rows in insertion or physical order would answer
  // Zeta/Alpha/Mid/Mid Twin instead of Alpha/Mid/Mid Twin/Zeta.
  const BUCKET_SEED = [
    { name: 'BS2489 Zeta', code: 30 },
    { name: 'BS2489 Alpha', code: 3 },
    { name: 'BS2489 Mid', code: 12 },
    { name: 'BS2489 Mid Twin', code: 12 },
  ];
  const EXPECTED_ORDER = ['BS2489 Alpha', 'BS2489 Mid', 'BS2489 Mid Twin', 'BS2489 Zeta'];
  const SOLO_SEED = { name: 'BS2489 Solo', code: 4 };

  const seededArtistIds = [];

  const seedArtist = async (name, codeLetters, artistGenreCode) => {
    const [row] = await sql`
      INSERT INTO ${sql(SCHEMA)}.artists (artist_name, alphabetical_name, code_letters)
      VALUES (${name}, ${name}, ${codeLetters})
      RETURNING id`;
    seededArtistIds.push(row.id);
    await sql`
      INSERT INTO ${sql(SCHEMA)}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
      VALUES (${row.id}, ${GENRE_ID}, ${artistGenreCode})`;
    return row.id;
  };

  beforeAll(async () => {
    auth = createAuthRequest(request, global.access_token);
    sql = getTestDb();

    for (const { name, code } of BUCKET_SEED) {
      await seedArtist(name, BUCKET_LETTERS, code);
    }
    await seedArtist(SOLO_SEED.name, SOLO_LETTERS, SOLO_SEED.code);
  });

  afterAll(async () => {
    if (seededArtistIds.length > 0) {
      await sql`DELETE FROM ${sql(SCHEMA)}.genre_artist_crossreference WHERE artist_id IN ${sql(seededArtistIds)}`;
      await sql`DELETE FROM ${sql(SCHEMA)}.artists WHERE id IN ${sql(seededArtistIds)}`;
    }
  });

  const browse = (query) => auth.get('/library/artists/by-code').query(query);

  test('lists every artist in the bucket ascending by artist_genre_code', async () => {
    const res = await browse({ genre_id: GENRE_ID, code_letters: BUCKET_LETTERS }).expect(200);

    expect(res.body.artists.map((a) => a.artist_name)).toEqual(EXPECTED_ORDER);
    expect(res.body.artists.map((a) => a.code_number)).toEqual([3, 12, 12, 30]);
  });

  // The projection trap: the fully-specified branch echoes the request's number
  // onto every row. A browse that copied that `.map()` would emit one number
  // four times (or `undefined`) and still typecheck on both sides of the wire.
  test('carries the number each artist actually holds, not one repeated value', async () => {
    const res = await browse({ genre_id: GENRE_ID, code_letters: BUCKET_LETTERS }).expect(200);

    for (const artist of res.body.artists) {
      expectFields(artist, 'id', 'artist_name', 'code_letters', 'code_number', 'genre_id');
      expect(artist.code_letters).toBe(BUCKET_LETTERS);
      expect(artist.genre_id).toBe(GENRE_ID);
    }
    expect(new Set(res.body.artists.map((a) => a.code_number)).size).toBeGreaterThan(1);
  });

  test('answers a single-member bucket with a one-element list', async () => {
    const res = await browse({ genre_id: GENRE_ID, code_letters: SOLO_LETTERS }).expect(200);

    expect(res.body.artists).toHaveLength(1);
    expect(res.body.artists[0].artist_name).toBe(SOLO_SEED.name);
    expect(res.body.artists[0].code_number).toBe(SOLO_SEED.code);
  });

  // A librarian checking unused call letters is a normal outcome, so an empty
  // bucket under a KNOWN genre is a 200 with an empty list -- not the
  // fully-specified branch's `code_not_assigned` 404, which asserts something
  // about a code this request never named.
  test('answers 200 with an empty list for an unused genre + letters combination', async () => {
    const res = await browse({ genre_id: GENRE_ID, code_letters: EMPTY_LETTERS }).expect(200);

    expect(res.body).toEqual({ artists: [] });
  });

  // ...and an unknown genre stays a 404 with its own reason, so dj-site can
  // still tell a stale genre dropdown from an empty shelf.
  test('answers 404 genre_not_found for an unknown genre_id', async () => {
    const res = await browse({ genre_id: 999999, code_letters: BUCKET_LETTERS }).expect(404);

    expect(res.body.reason).toBe('genre_not_found');
    expectErrorContains(res, 'Genre not found');
  });

  test('normalizes code_letters the same way the fully-specified branch does', async () => {
    const res = await browse({ genre_id: GENRE_ID, code_letters: ` ${BUCKET_LETTERS.toLowerCase()} ` }).expect(200);

    expect(res.body.artists.map((a) => a.artist_name)).toEqual(EXPECTED_ORDER);
  });

  // The order is total (number, then name, then id), so paging cannot skip or
  // repeat a row across the boundary even where two artists share a number.
  test('pages the browse with limit and offset without skipping or repeating a row', async () => {
    const firstPage = await browse({ genre_id: GENRE_ID, code_letters: BUCKET_LETTERS, limit: 2 }).expect(200);
    const secondPage = await browse({
      genre_id: GENRE_ID,
      code_letters: BUCKET_LETTERS,
      limit: 2,
      offset: 2,
    }).expect(200);

    expect(firstPage.body.artists.map((a) => a.artist_name)).toEqual(EXPECTED_ORDER.slice(0, 2));
    expect(secondPage.body.artists.map((a) => a.artist_name)).toEqual(EXPECTED_ORDER.slice(2));
  });

  test.each([
    ['zero', 0],
    ['above the cap', 501],
    ['malformed', 'ten'],
  ])('returns 400 for a %s limit', async (_label, limit) => {
    const res = await browse({ genre_id: GENRE_ID, code_letters: BUCKET_LETTERS, limit }).expect(400);

    expectErrorContains(res, 'limit');
  });

  test('returns 400 for a malformed offset', async () => {
    const res = await browse({ genre_id: GENRE_ID, code_letters: BUCKET_LETTERS, offset: -1 }).expect(400);

    expectErrorContains(res, 'offset');
  });

  // Only an ABSENT code_number browses; a present-but-empty one is a client bug
  // and keeps its 400, matching how `searchArtistsInGenre` reads `?genre_id=`.
  test('returns 400 for a present-but-empty code_number rather than browsing', async () => {
    const res = await auth
      .get(`/library/artists/by-code?genre_id=${GENRE_ID}&code_letters=${BUCKET_LETTERS}&code_number=`)
      .expect(400);

    expectErrorContains(res, 'code_number');
  });

  test.each([['genre_id'], ['code_letters']])('still returns 400 when %s is missing', async (param) => {
    const query = { genre_id: GENRE_ID, code_letters: BUCKET_LETTERS };
    delete query[param];

    const res = await browse(query).expect(400);

    expectErrorContains(res, param);
  });

  // The fully-specified path must be untouched by the optional parameter. A
  // number that IS in the seeded bucket still resolves to exactly its owners,
  // and the unassigned-code 404 keeps its own reason rather than collapsing
  // into the browse's empty-list 200.
  test('leaves the three-parameter path unchanged', async () => {
    const exact = await browse({ genre_id: GENRE_ID, code_letters: BUCKET_LETTERS, code_number: 12 }).expect(200);

    expect(exact.body.artists.map((a) => a.artist_name)).toEqual(['BS2489 Mid', 'BS2489 Mid Twin']);
    for (const artist of exact.body.artists) {
      expect(artist.code_number).toBe(12);
    }

    const unassigned = await browse({
      genre_id: GENRE_ID,
      code_letters: BUCKET_LETTERS,
      code_number: 999999,
    }).expect(404);
    expect(unassigned.body.reason).toBe('code_not_assigned');
  });
});

describe('Library Artist Card (BS#2156)', () => {
  let auth;

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
  });

  // A monotonic counter, not Date.now()/Math.random() alone, so back-to-back
  // calls within the same test file can't collide on the genre-scoped
  // artist_name pre-check or the (code_letters, genre_id, code_number) triple
  // check -- both of which answer 409, not the accounted-for-here 201.
  //
  // The counter must survive INTACT into every uniqueness axis. An earlier
  // shape built one suffix as `${Date.now().toString(36)}${counter}` and then
  // `.slice(-4)`, which discarded the counter it depended on: when the counter
  // rolls 9 -> 10 the string lengthens and the 4-char window shifts, so two
  // different calls can yield the same suffix and 409 on the artist_name
  // pre-check. That made the whole block order-dependent -- adding or removing
  // a test elsewhere in the file could turn a latent collision into a real
  // one, and the failure surfaced as `expected 201, got 409` inside this
  // helper rather than anywhere near the test that changed.
  let artistCounter = 0;
  // Stable for this file execution, different on the next one. Both halves are
  // load-bearing and NEITHER may be truncated away: the counter makes calls
  // unique WITHIN a run, the run key makes them unique ACROSS runs. Across-run
  // uniqueness is not theoretical -- `ci:testmock` is `ci:env && ci:test &&
  // ci:clean`, so a failing `ci:test` skips the `down -v` volume drop and the
  // NEXT run starts against the previous run's database. A fixture keyed on the
  // counter alone then 409s `artist_code_conflict` against its own leftovers
  // from the failed run, which reads as an unrelated cascade across the file.
  // `code_letters` is varchar(4) and the counter needs two of them, so the run
  // key gets the other two: 36^2 = 1,296 values, cycling every ~1.3 s of wall
  // clock. That makes across-run uniqueness a probability, not a guarantee —
  // and the odds get worse with every leftover run, because `ci:testmock` is
  // `ci:env && ci:test && ci:clean`, so a FAILING run skips the volume drop and
  // the next run starts against its rows. Widening the key isn't available
  // (four characters is the column). So the helper re-rolls instead: a
  // code-conflict costs one retry rather than cascading through the block.
  let runKey = Date.now().toString(36).toUpperCase().slice(-2);
  const rerollRunKey = () => {
    const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const pick = () => alphabet[Math.floor(Math.random() * alphabet.length)];
    runKey = `${pick()}${pick()}`;
  };

  async function createTestArtist(overrides = {}) {
    artistCounter += 1;
    // Base36 of the counter, never truncated: unique per call by construction.
    const counterKey = artistCounter.toString(36).toUpperCase().padStart(2, '0');

    const attempt = () =>
      auth.post('/library/artists').send({
        artist_name: `Card Test Artist ${runKey}${counterKey}-${Date.now().toString(36).toUpperCase()}`,
        // 4 chars, the `code_letters` ceiling: run key + counter.
        code_letters: `${runKey}${counterKey}`,
        genre_id: 11,
        code_number: 8000 + artistCounter,
        ...overrides,
      });

    let res = await attempt();
    // A 409 here is a fixture-uniqueness failure, not a test failure — almost
    // always this run key colliding with a leftover one. Re-roll and try once
    // more before giving up.
    if (res.status === 409) {
      rerollRunKey();
      res = await attempt();
    }
    // Surface the server's own discriminant (`reason` + the conflicting
    // artist) rather than a bare "expected 201, got 409" that names neither
    // axis of the collision.
    if (res.status !== 201) {
      throw new Error(
        `createTestArtist #${artistCounter} expected 201, got ${res.status}: ${JSON.stringify(res.body)}`
      );
    }
    return res.body;
  }

  /**
   * Seeds `artist`'s five dependent counts to DISTINCT non-zero values --
   * release_count=1, cross_reference_source_count=2,
   * cross_reference_target_count=3, library_cross_reference_count=4,
   * compilation_credit_count=5.
   *
   * The five values are distinct rather than equal so a caller's assertions are
   * NOT invariant under a permutation of the five subquery-to-alias mappings --
   * in particular the `artist_crossreference` source/target transposition the
   * ticket names as the easy mistake to make. With five equal expected values
   * (the fixture's original shape), swapping `source_artist_id` and
   * `target_artist_id` in the service leaves every assertion passing; with
   * these, transposing ANY two of the five subqueries lands the wrong number on
   * at least one field and fails.
   *
   * Every test needing a non-empty artist shares this one seeding -- the GET
   * card read and the PATCH post-write body -- so the shape is defined once and
   * a sixth count added to the endpoint is seeded here rather than in each
   * test. Returns a cleanup function the caller must invoke (typically in a
   * `finally` block).
   */
  async function seedDistinctDependentCounts(artist) {
    const sql = getTestDb();
    // Three distinct "other" artists, reused across both cross-reference
    // directions -- `(artist, otherB)` and `(otherB, artist)` are different
    // ordered pairs, so the same artist can sit on both sides without
    // colliding with the `artist_crossref_source_target` unique index.
    const otherB = await createTestArtist();
    const otherC = await createTestArtist();
    const otherD = await createTestArtist();

    // release_count: 1.
    const release = await auth
      .post('/library')
      .send({
        album_title: `Dependent Counts ${Date.now()}`,
        artist_id: artist.id,
        label: 'Test Label',
        genre_id: 11,
        format_id: 1,
      })
      .expect(201);

    // library_cross_reference_count: 4, via `otherB`'s releases so they can't
    // also inflate release_count.
    const xrefLibraryIds = [];
    for (let i = 0; i < 4; i += 1) {
      const xrefRelease = await auth
        .post('/library')
        .send({
          album_title: `Dependent Counts Xref ${i} ${Date.now()}`,
          artist_id: otherB.id,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
        })
        .expect(201);
      xrefLibraryIds.push(xrefRelease.body.id);
    }
    for (const libraryId of xrefLibraryIds) {
      await sql.unsafe(
        `INSERT INTO ${SCHEMA}.artist_library_crossreference (artist_id, library_id) VALUES (${artist.id}, ${libraryId})`
      );
    }

    // cross_reference_source_count: 2 -- `artist` as SOURCE, two distinct targets.
    await sql.unsafe(
      `INSERT INTO ${SCHEMA}.artist_crossreference (source_artist_id, target_artist_id) VALUES (${artist.id}, ${otherB.id})`
    );
    await sql.unsafe(
      `INSERT INTO ${SCHEMA}.artist_crossreference (source_artist_id, target_artist_id) VALUES (${artist.id}, ${otherC.id})`
    );
    // cross_reference_target_count: 3 -- `artist` as TARGET, three distinct sources.
    await sql.unsafe(
      `INSERT INTO ${SCHEMA}.artist_crossreference (source_artist_id, target_artist_id) VALUES (${otherB.id}, ${artist.id})`
    );
    await sql.unsafe(
      `INSERT INTO ${SCHEMA}.artist_crossreference (source_artist_id, target_artist_id) VALUES (${otherC.id}, ${artist.id})`
    );
    await sql.unsafe(
      `INSERT INTO ${SCHEMA}.artist_crossreference (source_artist_id, target_artist_id) VALUES (${otherD.id}, ${artist.id})`
    );

    // compilation_credit_count: 5.
    for (let i = 0; i < 5; i += 1) {
      await sql.unsafe(
        `INSERT INTO ${SCHEMA}.compilation_track_artist (library_id, artist_name, track_artist_id)
         VALUES (${release.body.id}, 'Comp Artist ${i}', ${artist.id})`
      );
    }

    return async () => {
      await sql.unsafe(`DELETE FROM ${SCHEMA}.compilation_track_artist WHERE track_artist_id = ${artist.id}`);
      await sql.unsafe(`DELETE FROM ${SCHEMA}.artist_library_crossreference WHERE artist_id = ${artist.id}`);
      await sql.unsafe(
        `DELETE FROM ${SCHEMA}.artist_crossreference WHERE source_artist_id = ${artist.id} OR target_artist_id = ${artist.id}`
      );
    };
  }

  describe('GET /library/artists/:id', () => {
    test('returns the full card field set', async () => {
      const artist = await createTestArtist();

      const res = await auth.get(`/library/artists/${artist.id}`).expect(200);

      expectFields(
        res.body,
        'artist_id',
        'artist_name',
        'alphabetical_name',
        'genre_id',
        'code_letters',
        'code_artist_number',
        'release_count',
        'cross_reference_source_count',
        'cross_reference_target_count',
        'library_cross_reference_count',
        'compilation_credit_count'
      );
      expect(res.body.artist_id).toBe(artist.id);
      expect(res.body.artist_name).toBe(artist.artist_name);
      expect(res.body.alphabetical_name).toBe(artist.alphabetical_name);
      expect(res.body.genre_id).toBe(11);
      expect(res.body.code_letters).toBe(artist.code_letters);
    });

    // Acceptance criterion: a fully deletable artist reports zeroes on every
    // dependent count rather than omitting the fields.
    test('reports zero dependent counts for a freshly created artist', async () => {
      const artist = await createTestArtist();

      const res = await auth.get(`/library/artists/${artist.id}`).expect(200);

      expect(res.body.release_count).toBe(0);
      expect(res.body.cross_reference_source_count).toBe(0);
      expect(res.body.cross_reference_target_count).toBe(0);
      expect(res.body.library_cross_reference_count).toBe(0);
      expect(res.body.compilation_credit_count).toBe(0);
    });

    // Seeded by `seedDistinctDependentCounts`, whose docstring records why the
    // five expected values are distinct rather than equal and what a
    // permutation of the subquery-to-alias mappings would otherwise slip past.
    test('reports each dependent count independently across all five predicates', async () => {
      const artist = await createTestArtist();
      const cleanupDependents = await seedDistinctDependentCounts(artist);

      try {
        const res = await auth.get(`/library/artists/${artist.id}`).expect(200);
        expect(res.body.release_count).toBe(1);
        expect(res.body.cross_reference_source_count).toBe(2);
        expect(res.body.cross_reference_target_count).toBe(3);
        expect(res.body.library_cross_reference_count).toBe(4);
        expect(res.body.compilation_credit_count).toBe(5);
      } finally {
        await cleanupDependents();
      }
    });

    // `getArtistCardById` collapses a multi-genre artist onto its lowest
    // `genre_id` crossreference (see the test above), but the dependent
    // counts key on `artist_id` alone -- a release filed under a DIFFERENT
    // genre than the one the card collapsed to must still count.
    test('does not collapse dependent counts for a multi-genre artist', async () => {
      const artist = await createTestArtist();
      const sql = getTestDb();
      await sql.unsafe(
        `INSERT INTO ${SCHEMA}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES (${artist.id}, 6, 9922)`
      );

      await auth
        .post('/library')
        .send({
          album_title: `Multi Genre Dependents ${Date.now()}`,
          artist_id: artist.id,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
        })
        .expect(201);

      try {
        const res = await auth.get(`/library/artists/${artist.id}`).expect(200);
        // The card collapses to genre 6, the lower id...
        expect(res.body.genre_id).toBe(6);
        // ...but the release, filed under genre 11, still counts.
        expect(res.body.release_count).toBe(1);
      } finally {
        await sql.unsafe(
          `DELETE FROM ${SCHEMA}.genre_artist_crossreference WHERE artist_id = ${artist.id} AND genre_id = 6`
        );
      }
    });

    // `artist_genre_key` is unique on (artist_id, genre_id), not on artist_id
    // alone: a legacy-imported artist filed under several genres has several
    // crossreference rows, each with its own genre-scoped
    // `artist_genre_code`. `getArtistCardById`'s `.orderBy(asc(genre_id))` is
    // what makes the card a stable answer instead of whichever row the
    // planner happened to emit first.
    test('collapses a multi-genre artist to the lowest-genre_id crossreference deterministically', async () => {
      const artist = await createTestArtist();
      const sql = getTestDb();
      // Genre 6 sorts below the genre 11 the artist was created in.
      await sql.unsafe(
        `INSERT INTO ${SCHEMA}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES (${artist.id}, 6, 9911)`
      );

      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const res = await auth.get(`/library/artists/${artist.id}`).expect(200);
          expect(res.body.genre_id).toBe(6);
          expect(res.body.code_artist_number).toBe(9911);
        }
      } finally {
        await sql.unsafe(
          `DELETE FROM ${SCHEMA}.genre_artist_crossreference WHERE artist_id = ${artist.id} AND genre_id = 6`
        );
      }
    });

    test('404s on an unknown artist id', async () => {
      const res = await auth.get('/library/artists/99999999').expect(404);
      expectErrorContains(res, 'not found');
    });

    // `artists.id` is a `serial` (int4). Every one of these parses as a JS
    // number, so without a strict spelling + INT4_MAX check they reach
    // Postgres (500 + a Sentry event) or alias distinct URLs onto one row.
    test.each([['not-a-number'], ['2147483648'], ['1e21'], ['0x2a'], ['%2042%20'], ['42.0'], ['-1'], ['0'], ['007']])(
      '400s on the malformed artist id %s',
      async (rawId) => {
        await auth.get(`/library/artists/${rawId}`).expect(400);
      }
    );

    // Route-ordering pin (BS#2156 constraint): `/artists/search` and
    // `/artists/peek-code` are literal routes registered before this
    // `/artists/:id` route. If that ordering ever regressed, Express would
    // hand these requests to getArtistCard instead, and `Number('search')` /
    // `Number('peek-code')` would produce a 400 "Invalid artist ID" rather
    // than the shapes asserted below.
    test('does not swallow the literal /artists/search route', async () => {
      const res = await auth.get('/library/artists/search').query({ genre_id: 11, q: 'Bu', limit: 10 }).expect(200);
      expect(res.body.artists).toBeDefined();
    });

    test('does not swallow the literal /artists/peek-code route', async () => {
      const res = await auth.get('/library/artists/peek-code').query({ code_letters: 'BU', genre_id: 11 }).expect(200);
      expect(res.body.next_code_number).toBeDefined();
    });
  });

  describe('PATCH /library/artists/:id', () => {
    test('updates artist_name and alphabetical_name, answering in the GET card shape', async () => {
      const artist = await createTestArtist();
      const renamed = `Renamed ${artist.artist_name}`;

      const res = await auth
        .patch(`/library/artists/${artist.id}`)
        .send({ artist_name: renamed, alphabetical_name: `${artist.alphabetical_name}, Renamed` })
        .expect(200);

      // Same field set the sibling GET on this URL serves -- `artist_id`, not
      // the bare `artists` RETURNING row's `id`.
      expectFields(
        res.body,
        'artist_id',
        'artist_name',
        'alphabetical_name',
        'genre_id',
        'code_letters',
        'code_artist_number'
      );
      expect(res.body.artist_id).toBe(artist.id);
      expect(res.body.id).toBeUndefined();
      expect(res.body.artist_name).toBe(renamed);
      expect(res.body.alphabetical_name).toBe(`${artist.alphabetical_name}, Renamed`);

      const card = await auth.get(`/library/artists/${artist.id}`).expect(200);
      expect(card.body).toEqual(res.body);
    });

    // BS#2597 review (iteration 2, FIX C): the sibling GET-shape parity test
    // above compares the PATCH body against the GET body via `toEqual`, but
    // `createTestArtist()` yields all-zero counts on both sides -- that
    // comparison would still pass if `getArtistDependentCounts` (or a caller
    // of it) answered structurally-present-but-WRONG counts, as long as GET
    // and PATCH were wrong the SAME way. This test gives the PATCH post-write
    // 200 body its own ABSOLUTE, distinct-per-count assertions -- over the same
    // `seedDistinctDependentCounts` fixture "reports each dependent count
    // independently across all five predicates" (GET, above) asserts against --
    // so a future regression that's wrong on both endpoints identically, not
    // just a GET/PATCH divergence, still fails here.
    test('reports each dependent count independently, with real values, in the post-write PATCH body', async () => {
      const artist = await createTestArtist();
      const cleanupDependents = await seedDistinctDependentCounts(artist);

      try {
        const res = await auth
          .patch(`/library/artists/${artist.id}`)
          .send({ artist_name: `${artist.artist_name} Counted Rename` })
          .expect(200);

        expect(res.body.release_count).toBe(1);
        expect(res.body.cross_reference_source_count).toBe(2);
        expect(res.body.cross_reference_target_count).toBe(3);
        expect(res.body.library_cross_reference_count).toBe(4);
        expect(res.body.compilation_credit_count).toBe(5);
      } finally {
        await cleanupDependents();
      }
    });

    // `library.artist_name` is denormalized (Epic A.3) and the
    // `cascade_library_artist_name` trigger (migration 0060) is what keeps it
    // in sync -- this only fires against a real database, never the
    // @wxyc/database unit mock. Two assertions for two columns:
    //
    //   1. `/library/info` reads `library.artist_name` -- the denormalized
    //      column the trigger writes.
    //   2. The tsvector predicate is asserted directly in SQL, because
    //      `library.search_doc` is a STORED GENERATED column (schema.ts) and
    //      no HTTP read path isolates it: `GET /library?artist_name=X` with no
    //      `album_title` lands in `fuzzySearchLibrary`'s trigram-only branch,
    //      which filters on `library.artist_name %` -- the same column
    //      assertion 1 already covers -- and Both-mode's tsvector arm has a
    //      trigram fallback over that column too. So an HTTP assertion here
    //      would re-check the denormalized column and merely LOOK like it
    //      checked the index.
    //
    // The rename shares no token with the original name ("Card Test Artist"
    // -> "Chuquimamani-Condori", unique suffix retained), which is what makes
    // both directions discriminating: the pre-rename search terms cannot match
    // the renamed doc, and the renamed terms cannot match a stale one. The
    // earlier shape here asked for the stored value plus a suffix, which
    // trigram-matched the un-renamed row well above the 0.3 threshold and so
    // would have passed with the cascade broken.
    test('cascades the rename onto every linked library.artist_name row and recomputes search_doc', async () => {
      const artist = await createTestArtist();
      const release = await auth
        .post('/library')
        .send({
          album_title: `Cascade Test Album ${artist.code_letters}`,
          artist_id: artist.id,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
        })
        .expect(201);
      const sql = getTestDb();

      const renamed = artist.artist_name.replace('Card Test Artist', 'Chuquimamani-Condori');
      expect(renamed).not.toBe(artist.artist_name);
      await auth.patch(`/library/artists/${artist.id}`).send({ artist_name: renamed }).expect(200);

      const info = await auth.get('/library/info').query({ album_id: release.body.id }).expect(200);
      expect(info.body.artist_name).toBe(renamed);

      const [doc] = await sql`
        SELECT search_doc @@ websearch_to_tsquery('simple', ${renamed}) AS matches_renamed,
               search_doc @@ websearch_to_tsquery('simple', ${artist.artist_name}) AS matches_original
          FROM ${sql(SCHEMA)}.library
         WHERE id = ${release.body.id}
      `;
      expect(doc.matches_renamed).toBe(true);
      expect(doc.matches_original).toBe(false);
    });

    // BS#2563: the trigger has to clear this marker itself, in the same
    // statement as the cascade -- `updateAlbumInDB`'s PATCH /library/:id path
    // clears it on an artist_name/album_title/artist_id edit, but a rename
    // arriving through THIS endpoint never touches that path. Seeded directly
    // via SQL: there is no public write path for the marker, only LML search
    // enrichment (`enrichWithArtwork`) and this trigger clear it.
    test('clears artwork_lookup_attempted_at on every release the rename cascades to', async () => {
      const artist = await createTestArtist();
      const release = await auth
        .post('/library')
        .send({
          album_title: `Marker Clear Album ${artist.code_letters}`,
          artist_id: artist.id,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
        })
        .expect(201);
      const sql = getTestDb();
      await sql.unsafe(
        `UPDATE ${SCHEMA}.library SET artwork_lookup_attempted_at = NOW() WHERE id = ${release.body.id}`
      );

      await auth
        .patch(`/library/artists/${artist.id}`)
        .send({ artist_name: `${artist.artist_name} Marker Cleared` })
        .expect(200);

      const [row] = await sql.unsafe(
        `SELECT artwork_lookup_attempted_at FROM ${SCHEMA}.library WHERE id = ${release.body.id}`
      );
      expect(row.artwork_lookup_attempted_at).toBeNull();
    });

    // BS#2563 acceptance criterion, stated as a prohibition: the rename must
    // NOT touch `flowsheet.artist_name`. That column is a historical on-air
    // snapshot -- what was actually announced -- and rewriting it would
    // falsify the archive, so "the cascade stops at `library`" is a real
    // invariant and not merely the current behavior. It holds today because
    // the only triggers on `wxyc_schema.artists` are `cdc_artists` (0046),
    // `cascade_library_artist_name` (0060/0172) and
    // `touch_library_watermark_from_artists` (0105), none of which writes
    // `flowsheet`, and because no service path does either. Nothing enforced
    // that, which is what this test is for: the play below is LINKED to the
    // renamed artist's release (`album_id`), the strongest case, since a
    // future artists->flowsheet propagation would reach a linked row first.
    test('leaves flowsheet.artist_name alone -- the rename must not rewrite on-air history', async () => {
      const artist = await createTestArtist();
      const release = await auth
        .post('/library')
        .send({
          album_title: `Flowsheet Invariant Album ${artist.code_letters}`,
          artist_id: artist.id,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
        })
        .expect(201);
      const sql = getTestDb();
      // Straight into PG: the flowsheet endpoints need a live show and a DJ
      // session, neither of which this invariant depends on. `play_order` is
      // NOT NULL with no default; `show_id` is left NULL, which flowsheet
      // permits (same shape as the BS#2410 link tests above).
      const [play] = await sql`
        INSERT INTO ${sql(SCHEMA)}.flowsheet
          (play_order, entry_type, artist_name, album_title, track_title, album_id)
        VALUES
          (99997, 'track', ${artist.artist_name}, ${'Flowsheet Invariant Album ' + artist.code_letters},
           'Invariant Test Track', ${release.body.id})
        RETURNING id
      `;

      try {
        const renamed = `${artist.artist_name} Renamed On Air`;
        await auth.patch(`/library/artists/${artist.id}`).send({ artist_name: renamed }).expect(200);

        // The library row moved...
        const info = await auth.get('/library/info').query({ album_id: release.body.id }).expect(200);
        expect(info.body.artist_name).toBe(renamed);

        // ...and the play row did not.
        const [after] = await sql`
          SELECT artist_name FROM ${sql(SCHEMA)}.flowsheet WHERE id = ${play.id}
        `;
        expect(after.artist_name).toBe(artist.artist_name);
      } finally {
        await sql`DELETE FROM ${sql(SCHEMA)}.flowsheet WHERE id = ${play.id}`;
      }
    });

    // `req.body` is undefined for a body-less request under body-parser 2.x +
    // Express 5 (no `{}` default), so the guard is what keeps a bare
    // `curl -X PATCH` from dereferencing undefined -> 500.
    test('returns 400, not 500, when no body is sent at all', async () => {
      const artist = await createTestArtist();

      const res = await auth.patch(`/library/artists/${artist.id}`).expect(400);
      expectErrorContains(res, 'artist_name');
    });

    test('returns 400 on a body-less PATCH even for an unknown artist id', async () => {
      await auth.patch('/library/artists/99999999').expect(400);
    });

    test.each([
      ['artist_name', 123],
      ['artist_name', ['a']],
      ['artist_name', {}],
      ['alphabetical_name', 123],
      ['alphabetical_name', ['a']],
      ['alphabetical_name', {}],
    ])('returns 400 when %s is sent as a non-string (%p)', async (field, value) => {
      const artist = await createTestArtist();

      const res = await auth
        .patch(`/library/artists/${artist.id}`)
        .send({ [field]: value })
        .expect(400);
      expectErrorContains(res, field);
    });

    test.each(['artist_name', 'alphabetical_name'])('returns 400 when %s exceeds 128 characters', async (field) => {
      const artist = await createTestArtist();

      const res = await auth
        .patch(`/library/artists/${artist.id}`)
        .send({ [field]: 'x'.repeat(129) })
        .expect(400);
      expectErrorContains(res, '128');
    });

    test.each(['artist_name', 'alphabetical_name'])('returns 400 when %s is whitespace-only', async (field) => {
      const artist = await createTestArtist();

      const res = await auth
        .patch(`/library/artists/${artist.id}`)
        .send({ [field]: '   ' })
        .expect(400);
      expectErrorContains(res, field);
    });

    // BS#2563: the AC says the endpoint now allowlists the two name fields
    // and rejects anything else. These three real `artistCardModify.jsp`
    // fields (`ArtistAdminServlet.java:196-206` applies all five) still have
    // no write path on THIS endpoint (two are written by POST .../refile), so a client sending one gets a 400 naming why --
    // not a 200 that looks like the edit took effect but silently didn't.
    test.each(['code_letters', 'genre_id', 'code_artist_number'])(
      'returns 400 rather than silently dropping %s',
      async (field) => {
        const artist = await createTestArtist();
        const value = field === 'code_letters' ? 'ZZ' : 999;

        const res = await auth
          .patch(`/library/artists/${artist.id}`)
          .send({ alphabetical_name: `Rejected ${artist.alphabetical_name}`, [field]: value })
          .expect(400);
        expectErrorContains(res, field);
        expectErrorContains(res, 'not writable on this endpoint');

        // The rejected PATCH did not take effect.
        const card = await auth.get(`/library/artists/${artist.id}`).expect(200);
        expect(card.body.artist_name).toBe(artist.artist_name);
        expect(card.body.code_letters).toBe(artist.code_letters);
        expect(card.body.genre_id).toBe(11);
      }
    );

    test('rejects multiple no-write-path fields together, naming all of them', async () => {
      const artist = await createTestArtist();

      const res = await auth
        .patch(`/library/artists/${artist.id}`)
        .send({ code_letters: 'ZZ', genre_id: 999, code_artist_number: 7 })
        .expect(400);
      expectErrorContains(res, 'code_letters');
      expectErrorContains(res, 'genre_id');
      expectErrorContains(res, 'code_artist_number');
    });

    test('returns 400 when the body has no updatable fields', async () => {
      const artist = await createTestArtist();

      const res = await auth.patch(`/library/artists/${artist.id}`).send({}).expect(400);
      expectErrorContains(res, 'artist_name');
    });

    test('returns 409 when renamed to a name already used by another artist in the same genre', async () => {
      const first = await createTestArtist();
      const second = await createTestArtist();

      const res = await auth
        .patch(`/library/artists/${second.id}`)
        .send({ artist_name: first.artist_name })
        .expect(409);

      expect(res.body).toEqual({
        // Not the create paths' "in that genre": the rename probe spans every
        // genre the artist is filed in and the client named none.
        message: "Artist name already exists in one of this artist's genres.",
        reason: 'artist_name_conflict',
        artist: { artist_id: first.id, artist_name: first.artist_name, code_letters: first.code_letters },
      });

      // The rename did not take effect.
      const card = await auth.get(`/library/artists/${second.id}`).expect(200);
      expect(card.body.artist_name).toBe(second.artist_name);
    });

    // The soundness half of the conflict guard. `artistIdFromName` is
    // `.limit(1)` with no `orderBy`, so on a genre that ALREADY holds two
    // fold-equal rows (46 such groups / 93 rows exist in the production
    // clone), a probe that didn't exclude the artist being renamed could
    // return either row -- including the artist's own, which a "fetch one,
    // compare to self" guard would read as no conflict at all and let the
    // rename through. `artistIdFromName` excludes the renaming artist's own
    // id (BS#2563) precisely so this case is deterministic: the only row
    // left that can match is the real duplicate. The duplicate below is
    // seeded straight into SQL because `POST /library/artists` refuses to
    // create it.
    test('409s on a fold-equal rename even when the genre already holds a fold-equal duplicate', async () => {
      const artist = await createTestArtist();
      const sql = getTestDb();
      const [duplicate] = await sql.unsafe(
        `INSERT INTO ${SCHEMA}.artists (artist_name, alphabetical_name, code_letters)
         VALUES ('${artist.artist_name}', '${artist.alphabetical_name}', '${artist.code_letters}')
         RETURNING id`
      );
      await sql.unsafe(
        `INSERT INTO ${SCHEMA}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES (${duplicate.id}, 11, 9912)`
      );

      try {
        const res = await auth
          .patch(`/library/artists/${artist.id}`)
          .send({ artist_name: artist.artist_name.toLowerCase() })
          .expect(409);
        expect(res.body.reason).toBe('artist_name_conflict');
        expect(res.body.artist.artist_id).toBe(duplicate.id);

        // The rename did not take effect -- the genre still holds exactly the
        // two fold-equal rows it started with, not a third spelling.
        const card = await auth.get(`/library/artists/${artist.id}`).expect(200);
        expect(card.body.artist_name).toBe(artist.artist_name);
      } finally {
        await sql.unsafe(`DELETE FROM ${SCHEMA}.genre_artist_crossreference WHERE artist_id = ${duplicate.id}`);
        await sql.unsafe(`DELETE FROM ${SCHEMA}.artists WHERE id = ${duplicate.id}`);
      }
    });

    // The multi-genre half of the conflict guard (BS#2563 review). The probe
    // spans EVERY genre the renamed artist is filed in, and this is the case
    // that distinguishes that from probing the one genre the card surfaces:
    // `getArtistCardById` deliberately collapses a multi-genre artist onto its
    // LOWEST `genre_id`, so the card here reports genre 6 while the fold-equal
    // duplicate sits in genre 11. A genre-6-only probe -- the shape this
    // endpoint shipped with, and the shape `addArtist` legitimately uses
    // because it creates an artist in exactly one genre -- misses, returns
    // 200, and leaves genre 11 holding two fold-equal `artists` rows: the
    // state `jobs/artist-unicode-dedup` and migration 0134 exist to repair,
    // and the state that makes `artistIdFromName`'s later find-or-create split
    // one artist's shelf across two ids. A rename is global to the `artists`
    // row, so the pre-check has to be too.
    test('409s on a fold-equal duplicate filed under a genre the card does NOT surface', async () => {
      const artist = await createTestArtist();
      const sql = getTestDb();
      await sql.unsafe(
        `INSERT INTO ${SCHEMA}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES (${artist.id}, 6, 9913)`
      );
      const [duplicate] = await sql.unsafe(
        `INSERT INTO ${SCHEMA}.artists (artist_name, alphabetical_name, code_letters)
         VALUES ('${artist.artist_name}', '${artist.alphabetical_name}', '${artist.code_letters}')
         RETURNING id`
      );
      await sql.unsafe(
        `INSERT INTO ${SCHEMA}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES (${duplicate.id}, 11, 9914)`
      );

      try {
        // The card surfaces genre 6 (the artist's lowest), while the
        // fold-equal duplicate lives in genre 11.
        const card = await auth.get(`/library/artists/${artist.id}`).expect(200);
        expect(card.body.genre_id).toBe(6);

        const renamed = artist.artist_name.toLowerCase();
        const res = await auth.patch(`/library/artists/${artist.id}`).send({ artist_name: renamed }).expect(409);
        expect(res.body.reason).toBe('artist_name_conflict');
        expect(res.body.artist.artist_id).toBe(duplicate.id);

        // The rename did not take effect.
        const after = await auth.get(`/library/artists/${artist.id}`).expect(200);
        expect(after.body.artist_name).toBe(artist.artist_name);
      } finally {
        await sql.unsafe(`DELETE FROM ${SCHEMA}.genre_artist_crossreference WHERE artist_id = ${duplicate.id}`);
        await sql.unsafe(`DELETE FROM ${SCHEMA}.artists WHERE id = ${duplicate.id}`);
        await sql.unsafe(
          `DELETE FROM ${SCHEMA}.genre_artist_crossreference WHERE artist_id = ${artist.id} AND genre_id = 6`
        );
      }
    });

    // A genre the renamed artist is NOT filed in stays out of scope, which is
    // the other half of "every genre THIS artist is filed in": the probe must
    // widen from one genre to all of the artist's, not to the whole library.
    // Artist identity here is genre-scoped -- two same-named artists in two
    // different genres are two legitimate shelves -- so a library-wide probe
    // would refuse renames that are correct.
    test('allows a rename whose fold-equal namesake is in a genre this artist is not filed in', async () => {
      const artist = await createTestArtist();
      const sql = getTestDb();
      const [namesake] = await sql.unsafe(
        `INSERT INTO ${SCHEMA}.artists (artist_name, alphabetical_name, code_letters)
         VALUES ('${artist.artist_name}', '${artist.alphabetical_name}', '${artist.code_letters}')
         RETURNING id`
      );
      await sql.unsafe(
        `INSERT INTO ${SCHEMA}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES (${namesake.id}, 6, 9915)`
      );

      try {
        // The artist is filed in genre 11 only; the namesake only in genre 6.
        const renamed = artist.artist_name.toLowerCase();
        const res = await auth.patch(`/library/artists/${artist.id}`).send({ artist_name: renamed }).expect(200);
        expect(res.body.artist_name).toBe(renamed);
      } finally {
        await sql.unsafe(`DELETE FROM ${SCHEMA}.genre_artist_crossreference WHERE artist_id = ${namesake.id}`);
        await sql.unsafe(`DELETE FROM ${SCHEMA}.artists WHERE id = ${namesake.id}`);
      }
    });

    test('allows re-saving the same artist_name (no-op rename does not 409 against itself)', async () => {
      const artist = await createTestArtist();

      const res = await auth
        .patch(`/library/artists/${artist.id}`)
        .send({ artist_name: artist.artist_name, alphabetical_name: `${artist.alphabetical_name} Updated` })
        .expect(200);

      expect(res.body.artist_name).toBe(artist.artist_name);
      expect(res.body.alphabetical_name).toBe(`${artist.alphabetical_name} Updated`);
    });

    // BS#2597 review (iteration 2, FIX B): the test above still changes
    // `alphabetical_name`, so it (like the GET-shape parity test near the top
    // of this block) takes the POST-WRITE branch. No prior integration test
    // resubmitted every writable field at its CURRENT value, so the true
    // no-op short-circuit (`updateArtistCard`'s `if (!effectiveChange)`
    // branch in the controller) had its 200 shape pinned only by a
    // controller unit test against a mocked service -- which cannot see what
    // `getArtistCard`'s GET actually composes. Seeding non-zero, distinct
    // dependent counts (not `createTestArtist()`'s all-zero defaults) and
    // asserting both an exact GET-body match AND each count's own value
    // means this test would fail if the no-op branch were ever "optimised"
    // to answer a stale/cached card instead of a fresh
    // `getArtistDependentCounts` read.
    test('resubmitting every field unchanged short-circuits to a no-op 200 in exact GET-shape parity', async () => {
      const artist = await createTestArtist();
      const cleanupDependents = await seedDistinctDependentCounts(artist);

      try {
        const res = await auth
          .patch(`/library/artists/${artist.id}`)
          .send({ artist_name: artist.artist_name, alphabetical_name: artist.alphabetical_name })
          .expect(200);

        expect(res.body.release_count).toBe(1);
        expect(res.body.cross_reference_source_count).toBe(2);
        expect(res.body.cross_reference_target_count).toBe(3);
        expect(res.body.library_cross_reference_count).toBe(4);
        expect(res.body.compilation_credit_count).toBe(5);

        const card = await auth.get(`/library/artists/${artist.id}`).expect(200);
        expect(card.body).toEqual(res.body);
      } finally {
        await cleanupDependents();
      }
    });

    test('404s on an unknown artist id', async () => {
      const res = await auth.patch('/library/artists/99999999').send({ alphabetical_name: 'Nobody' }).expect(404);
      expectErrorContains(res, 'not found');
    });
  });

  describe('GET /library/artists/:id/releases', () => {
    async function addRelease(artistId, title) {
      const res = await auth
        .post('/library')
        .send({
          album_title: title,
          artist_id: artistId,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
        })
        .expect(201);
      return res.body;
    }

    test('returns the release-table columns for that artist, including the genre dimension', async () => {
      const artist = await createTestArtist();
      await addRelease(artist.id, `Release Fields ${Date.now()}`);

      const res = await auth.get(`/library/artists/${artist.id}/releases`).expect(200);

      expect(res.body.artist_id).toBe(artist.id);
      expect(Array.isArray(res.body.releases)).toBe(true);
      expect(res.body.releases).toHaveLength(1);
      expect(res.body.total).toBe(1);
      expect(res.body.page).toBe(0);
      expect(res.body.totalPages).toBe(1);
      res.body.releases.forEach((release) =>
        expectFields(
          release,
          'id',
          'last_modified',
          'format_name',
          // The call number is code_letters + code_artist_number +
          // code_number (+ code_volume_letters), and code_artist_number is
          // GENRE-scoped -- without genre_id + code_artist_number the
          // projected call number is incomplete and rows sharing a
          // code_number are mutually indistinguishable.
          'genre_id',
          'code_letters',
          'code_artist_number',
          'code_number',
          'code_volume_letters',
          'album_title',
          'alternate_artist_name'
        )
      );
      expect(res.body.releases[0].genre_id).toBe(11);
      expect(res.body.releases[0].code_letters).toBe(artist.code_letters);
      expect(typeof res.body.releases[0].code_artist_number).toBe('number');
    });

    // Shelf order must come from the call number, not from insertion order.
    // `generateAlbumCodeNumber` is max+1, so albums added through the API get
    // code_numbers that agree with insertion order, id order, and add_date
    // order all at once -- an ordering assertion over API-created rows would
    // pass with NO `orderBy` at all. These rows are therefore renumbered out
    // of insertion order first, and two of them are put on the same
    // code_number so the `code_volume_letters` tiebreak is exercised too.
    test('orders by the full call number, not by insertion/id order', async () => {
      const artist = await createTestArtist();
      const first = await addRelease(artist.id, `Shelf One ${Date.now()}`);
      const second = await addRelease(artist.id, `Shelf Two ${Date.now()}`);
      const third = await addRelease(artist.id, `Shelf Three ${Date.now()}`);

      const sql = getTestDb();
      // Expected shelf order after this renumbering: third (7, 'A'),
      // second (7, 'B'), first (9) -- the exact reverse of insertion order.
      await sql.unsafe(
        `UPDATE ${SCHEMA}.library SET code_number = 9, code_volume_letters = NULL WHERE id = ${first.id}`
      );
      await sql.unsafe(
        `UPDATE ${SCHEMA}.library SET code_number = 7, code_volume_letters = 'B' WHERE id = ${second.id}`
      );
      await sql.unsafe(
        `UPDATE ${SCHEMA}.library SET code_number = 7, code_volume_letters = 'A' WHERE id = ${third.id}`
      );

      const res = await auth.get(`/library/artists/${artist.id}/releases`).expect(200);

      expect(res.body.releases.map((release) => release.id)).toEqual([third.id, second.id, first.id]);
    });

    // BS#2156 review: `code_volume_letters` must sort `ASC NULLS FIRST` to
    // match the legacy MySQL shelf order (`LibraryCatalogServlet.java:130-
    // 133`), where a bare, unlettered volume (`R 7`) files AHEAD of its own
    // lettered siblings (`R 7A`, `R 7B`) under the same `code_number`.
    // Postgres's bare `ASC` default is NULLS LAST, so the previous test's
    // fixture -- whose NULL row sits at a DIFFERENT code_number -- can't
    // catch a regression back to that default. This one ties a NULL directly
    // against a lettered row under the SAME code_number.
    test('sorts a bare (NULL) volume ahead of its lettered siblings under the same code_number', async () => {
      const artist = await createTestArtist();
      const bare = await addRelease(artist.id, `Shelf Bare ${Date.now()}`);
      const letterB = await addRelease(artist.id, `Shelf Letter B ${Date.now()}`);
      const letterA = await addRelease(artist.id, `Shelf Letter A ${Date.now()}`);
      const otherNumber = await addRelease(artist.id, `Shelf Other Number ${Date.now()}`);

      const sql = getTestDb();
      await sql.unsafe(
        `UPDATE ${SCHEMA}.library SET code_number = 7, code_volume_letters = NULL WHERE id = ${bare.id}`
      );
      await sql.unsafe(
        `UPDATE ${SCHEMA}.library SET code_number = 7, code_volume_letters = 'A' WHERE id = ${letterA.id}`
      );
      await sql.unsafe(
        `UPDATE ${SCHEMA}.library SET code_number = 7, code_volume_letters = 'B' WHERE id = ${letterB.id}`
      );
      await sql.unsafe(
        `UPDATE ${SCHEMA}.library SET code_number = 9, code_volume_letters = NULL WHERE id = ${otherNumber.id}`
      );

      const res = await auth.get(`/library/artists/${artist.id}/releases`).expect(200);

      expect(res.body.releases.map((release) => release.id)).toEqual([bare.id, letterA.id, letterB.id, otherNumber.id]);
    });

    test('paginates with page/limit and reports total/totalPages', async () => {
      const artist = await createTestArtist();
      const created = [
        await addRelease(artist.id, `Page One ${Date.now()}`),
        await addRelease(artist.id, `Page Two ${Date.now()}`),
        await addRelease(artist.id, `Page Three ${Date.now()}`),
      ];
      const shelfOrder = created.map((release) => release.id);

      const firstPage = await auth.get(`/library/artists/${artist.id}/releases`).query({ limit: 2 }).expect(200);
      expect(firstPage.body.releases.map((release) => release.id)).toEqual(shelfOrder.slice(0, 2));
      expect(firstPage.body.total).toBe(3);
      expect(firstPage.body.page).toBe(0);
      expect(firstPage.body.totalPages).toBe(2);

      const secondPage = await auth
        .get(`/library/artists/${artist.id}/releases`)
        .query({ page: 1, limit: 2 })
        .expect(200);
      expect(secondPage.body.releases.map((release) => release.id)).toEqual(shelfOrder.slice(2));
      expect(secondPage.body.total).toBe(3);
      expect(secondPage.body.page).toBe(1);
    });

    test.each([
      ['limit above the maximum', { limit: 101 }],
      ['a zero limit', { limit: 0 }],
      ['a negative page', { page: -1 }],
      ['a non-numeric limit', { limit: 'all' }],
    ])('400s on %s', async (_label, query) => {
      const artist = await createTestArtist();
      await auth.get(`/library/artists/${artist.id}/releases`).query(query).expect(400);
    });

    test('404s on an unknown artist id', async () => {
      const res = await auth.get('/library/artists/99999999/releases').expect(404);
      expectErrorContains(res, 'not found');
    });

    test('400s on a malformed artist id', async () => {
      await auth.get('/library/artists/2147483648/releases').expect(400);
    });

    // BS#2156 review: this endpoint used to resolve existence through
    // `getArtistNameById` (a plain `artists` lookup), while GET/PATCH
    // resolve it through `getArtistCardById` (INNER JOIN to
    // `genre_artist_crossreference`) -- so an artist row with no
    // crossreference 404'd on the card and the PATCH but 200'd here with an
    // empty release page. `POST /library/artists` always inserts both rows
    // atomically, so the only way to construct one is straight SQL.
    test('404s, matching GET/PATCH, on an artist row with no genre crossreference', async () => {
      const sql = getTestDb();
      const [orphan] = await sql.unsafe(
        `INSERT INTO ${SCHEMA}.artists (artist_name, alphabetical_name, code_letters)
         VALUES ('Crossref Orphan ${Date.now()}', 'Crossref Orphan', 'CO')
         RETURNING id`
      );

      try {
        const releasesRes = await auth.get(`/library/artists/${orphan.id}/releases`).expect(404);
        expectErrorContains(releasesRes, 'not found');
        const cardRes = await auth.get(`/library/artists/${orphan.id}`).expect(404);
        expectErrorContains(cardRes, 'not found');
        const patchRes = await auth
          .patch(`/library/artists/${orphan.id}`)
          .send({ alphabetical_name: 'Should Not Apply' })
          .expect(404);
        expectErrorContains(patchRes, 'not found');
      } finally {
        await sql.unsafe(`DELETE FROM ${SCHEMA}.artists WHERE id = ${orphan.id}`);
      }
    });
  });

  // BS#2637. `artist_genre_key` is unique on `(artist_id, genre_id)`, so one
  // artist row can carry several memberships with a different
  // `artist_genre_code` -- a different call number -- in each. On prod that is
  // 204 artists, 201 of them with releases spanning genres, and artist 431
  // ('Isis') is the case the librarian reported: a hip-hop act filed `IS 1`
  // under Hiphop (6) and a metal band filed `IS 13` under Rock (11), two
  // unrelated bands reachable only as one page.
  //
  // Genre 6 and 11 are the real ids (`dev_env/seed_db.sql` pins them to
  // production's), and 6 < 11 deliberately: the unscoped read collapses onto
  // the LOWEST membership, so Hiphop is what a genre-blind request answers for
  // a librarian who asked for Rock.
  //
  // `POST /library/artists` writes exactly one crossreference row and there is
  // no multi-genre write path, so the second membership is straight SQL --
  // the same shape the legacy tubafrenzy import left behind.
  describe('genre-scoped artist card and releases (BS#2637)', () => {
    const HIPHOP = 6;
    const ROCK = 11;
    // A genre the fixture artist is deliberately never filed under.
    const CLASSICAL = 4;

    async function addRelease(artistId, title, genreId) {
      const res = await auth
        .post('/library')
        .send({ album_title: title, artist_id: artistId, label: 'Test Label', genre_id: genreId, format_id: 1 })
        .expect(201);
      return res.body;
    }

    /**
     * A fixture artist filed under both Rock (by `createTestArtist`) and
     * Hiphop, with one release on each shelf. Returns the two call numbers so
     * a test can assert the card reports the one it asked for.
     */
    async function createTwoGenreArtist() {
      const artist = await createTestArtist();
      // `POST /library/artists` echoes the artist_genre_code it wrote as
      // `code_number`; the card read publishes the same value as
      // `code_artist_number`.
      const rockCode = artist.code_number;
      const hiphopCode = rockCode + 500;
      const sql = getTestDb();
      await sql.unsafe(
        `INSERT INTO ${SCHEMA}.genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES (${artist.id}, ${HIPHOP}, ${hiphopCode})`
      );
      const stamp = Date.now();
      const rockRelease = await addRelease(artist.id, `Genre Scope Rock ${stamp}`, ROCK);
      const hiphopRelease = await addRelease(artist.id, `Genre Scope Hiphop ${stamp}`, HIPHOP);
      return { artist, rockCode, hiphopCode, rockRelease, hiphopRelease };
    }

    test('answers the card for the genre asked for, not the lowest membership', async () => {
      const { artist, rockCode, hiphopCode } = await createTwoGenreArtist();

      const rock = await auth.get(`/library/artists/${artist.id}`).query({ genre_id: ROCK }).expect(200);
      expect(rock.body.genre_id).toBe(ROCK);
      expect(rock.body.code_artist_number).toBe(rockCode);

      const hiphop = await auth.get(`/library/artists/${artist.id}`).query({ genre_id: HIPHOP }).expect(200);
      expect(hiphop.body.genre_id).toBe(HIPHOP);
      expect(hiphop.body.code_artist_number).toBe(hiphopCode);
    });

    // Every client deployed before this parameter existed omits it, so the
    // unscoped read must keep answering the lowest-membership collapse.
    test('still collapses onto the lowest membership when no genre is named', async () => {
      const { artist, hiphopCode } = await createTwoGenreArtist();

      const res = await auth.get(`/library/artists/${artist.id}`).expect(200);

      expect(res.body.genre_id).toBe(HIPHOP);
      expect(res.body.code_artist_number).toBe(hiphopCode);
    });

    // The dependent counts stay artist-wide: they report what a delete would
    // have to clear, and one genre's share of them would understate it.
    test('reports artist-wide dependent counts on a genre-scoped card', async () => {
      const { artist } = await createTwoGenreArtist();

      const scoped = await auth.get(`/library/artists/${artist.id}`).query({ genre_id: ROCK }).expect(200);

      expect(scoped.body.release_count).toBe(2);
    });

    test('partitions the release page by genre, with total scoped to match', async () => {
      const { artist, rockRelease, hiphopRelease } = await createTwoGenreArtist();

      const rock = await auth.get(`/library/artists/${artist.id}/releases`).query({ genre_id: ROCK }).expect(200);
      expect(rock.body.releases.map((r) => r.id)).toEqual([rockRelease.id]);
      expect(rock.body.total).toBe(1);
      expect(rock.body.totalPages).toBe(1);

      const hiphop = await auth.get(`/library/artists/${artist.id}/releases`).query({ genre_id: HIPHOP }).expect(200);
      expect(hiphop.body.releases.map((r) => r.id)).toEqual([hiphopRelease.id]);
      expect(hiphop.body.total).toBe(1);
    });

    // Each row must carry ITS OWN genre's call number -- the crossreference
    // join is genre-matched, so a row can never borrow the other shelf's
    // `code_artist_number`.
    test('gives each partition its own genre call number', async () => {
      const { artist, rockCode, hiphopCode } = await createTwoGenreArtist();

      const rock = await auth.get(`/library/artists/${artist.id}/releases`).query({ genre_id: ROCK }).expect(200);
      expect(rock.body.releases[0].code_artist_number).toBe(rockCode);

      const hiphop = await auth.get(`/library/artists/${artist.id}/releases`).query({ genre_id: HIPHOP }).expect(200);
      expect(hiphop.body.releases[0].code_artist_number).toBe(hiphopCode);
    });

    // The genre-blind page is what the librarian reported: both bands' records
    // on one page. It stays that way unscoped -- and, critically, each release
    // appears ONCE despite the artist having two crossreference rows.
    test('spans both genres unscoped, without duplicating a row per membership', async () => {
      const { artist, rockRelease, hiphopRelease } = await createTwoGenreArtist();

      const res = await auth.get(`/library/artists/${artist.id}/releases`).expect(200);

      const ids = res.body.releases.map((r) => r.id);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      expect(ids.sort()).toEqual([rockRelease.id, hiphopRelease.id].sort());
      expect(res.body.total).toBe(2);
    });

    // A real id plus a genre it is not filed under is one query parameter away
    // from a 200, so 'not found' would send a librarian hunting for a record
    // that is on their screen. The releases half must not answer an empty page
    // either: that is indistinguishable from a membership holding no releases.
    test('404s distinguishably for a genre the artist is not filed under', async () => {
      const { artist } = await createTwoGenreArtist();

      const card = await auth.get(`/library/artists/${artist.id}`).query({ genre_id: CLASSICAL }).expect(404);
      expectErrorContains(card, `not filed under genre ${CLASSICAL}`);

      const releases = await auth
        .get(`/library/artists/${artist.id}/releases`)
        .query({ genre_id: CLASSICAL })
        .expect(404);
      expectErrorContains(releases, `not filed under genre ${CLASSICAL}`);
    });

    test('404s as not-found for an unknown artist id even when a genre is named', async () => {
      const card = await auth.get('/library/artists/99999999').query({ genre_id: ROCK }).expect(404);
      expectErrorContains(card, 'not found');

      const releases = await auth.get('/library/artists/99999999/releases').query({ genre_id: ROCK }).expect(404);
      expectErrorContains(releases, 'not found');
    });

    // The int4 guard the sibling genre parameters carry: out of range parses
    // as a fine JS integer and surfaces as SQLSTATE 22003, a 500.
    test.each([['rock'], [''], ['0'], ['-11'], ['11.5'], ['2147483648']])(
      'rejects genre_id=%p with 400 on both reads',
      async (genreId) => {
        const artist = await createTestArtist();

        await auth.get(`/library/artists/${artist.id}`).query({ genre_id: genreId }).expect(400);
        await auth.get(`/library/artists/${artist.id}/releases`).query({ genre_id: genreId }).expect(400);
      }
    );
  });

  // BS#2502: previews the release call number `POST /library` would assign —
  // `generateAlbumCodeNumber` (MAX(code_number)+1, 1 when none) — so the classic
  // add-release form can prepopulate an editable field. The unit suite mocks the
  // service; these exercise the real generator against Postgres.
  //
  // BS#2587: `genre_id` is a REQUIRED query parameter, and the generator scopes
  // its MAX to (artist_id, genre_id) rather than every genre the artist owns.
  describe('GET /library/artists/:id/next-release-number', () => {
    async function addRelease(artistId, title, genreId = 11) {
      const res = await auth
        .post('/library')
        .send({ album_title: title, artist_id: artistId, label: 'Test Label', genre_id: genreId, format_id: 1 })
        .expect(201);
      return res.body;
    }

    test('previews 1 for an artist with no releases', async () => {
      const artist = await createTestArtist();

      const res = await auth.get(`/library/artists/${artist.id}/next-release-number?genre_id=11`).expect(200);

      expect(res.body).toEqual({ next_code_number: 1, slots_in_use: {} });
    });

    // The preview must agree with the number the create path actually assigns:
    // after two releases at 1 and 2, the next is 3, and a fresh POST lands there.
    test('previews MAX(code_number)+1 and agrees with the next assignment', async () => {
      const artist = await createTestArtist();
      await addRelease(artist.id, `Next Number One ${Date.now()}`);
      await addRelease(artist.id, `Next Number Two ${Date.now()}`);

      const res = await auth.get(`/library/artists/${artist.id}/next-release-number?genre_id=11`).expect(200);
      expect(res.body).toEqual({ next_code_number: 3, slots_in_use: { 1: [''], 2: [''] } });

      const third = await addRelease(artist.id, `Next Number Three ${Date.now()}`);
      expect(third.code_number).toBe(3);
    });

    // BS#2588: the unlettered volume ("") is a member of the set beside its
    // lettered siblings, not an absence -- a shelf holding 7, 7A, 7B reports
    // all three, and the next free letter (C) is left for the client to
    // compute, not asserted here. Supplied in two different creation orders
    // (B before A here; the reverse in the next test) so the response can't
    // depend on server row ordering -- the exact defect WXYC/dj-site#1581
    // found in a removed client-side `reduce`-with-strict-`>` helper.
    test('reports the unlettered volume plus its lettered siblings, set-valued not maxed', async () => {
      const artist = await createTestArtist();
      await addRelease(artist.id, `Sibling Unlettered ${Date.now()}`);
      await auth
        .post('/library')
        .send({
          album_title: `Sibling B ${Date.now()}`,
          artist_id: artist.id,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
          code_number: 1,
          code_volume_letters: 'b',
        })
        .expect(201);
      await auth
        .post('/library')
        .send({
          album_title: `Sibling A ${Date.now()}`,
          artist_id: artist.id,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
          code_number: 1,
          code_volume_letters: 'A',
        })
        .expect(201);

      const res = await auth.get(`/library/artists/${artist.id}/next-release-number?genre_id=11`).expect(200);

      expect(res.body.slots_in_use).toEqual({ 1: ['', 'A', 'B'] });
    });

    // Same three siblings as above, created in the reverse order, to
    // tamper-verify order-independence rather than assume it: flip the seed
    // order and the answer must not change.
    test('reports the same slots_in_use regardless of creation order', async () => {
      const artist = await createTestArtist();
      await auth
        .post('/library')
        .send({
          album_title: `Reversed A ${Date.now()}`,
          artist_id: artist.id,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
          code_number: 1,
          code_volume_letters: 'A',
        })
        .expect(201);
      await auth
        .post('/library')
        .send({
          album_title: `Reversed B ${Date.now()}`,
          artist_id: artist.id,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
          code_number: 1,
          code_volume_letters: 'b',
        })
        .expect(201);
      // Explicit code_number: 1, not the addRelease helper -- with 1 already
      // occupied by the A/B siblings above, auto-assignment would land this
      // at 2 instead of joining the same slot the forward-order test fills.
      await auth
        .post('/library')
        .send({
          album_title: `Reversed Unlettered ${Date.now()}`,
          artist_id: artist.id,
          label: 'Test Label',
          genre_id: 11,
          format_id: 1,
          code_number: 1,
        })
        .expect(201);

      const res = await auth.get(`/library/artists/${artist.id}/next-release-number?genre_id=11`).expect(200);

      expect(res.body.slots_in_use).toEqual({ 1: ['', 'A', 'B'] });
    });

    // BS#2588 acceptance criterion: a test that goes RED if letters are
    // unioned across genres. Same artist, same code_number (1), filed under
    // two genres with DIFFERENT letters on each shelf -- if the read ever
    // dropped its genre_id predicate, this would union to ['', 'A'] on both
    // sides instead of reporting each shelf's own letter alone.
    test('scopes slots_in_use to the queried genre -- does not union sibling genres', async () => {
      const artist = await createTestArtist();
      await addRelease(artist.id, `Cross Genre Rock Unlettered ${Date.now()}`, 11);
      await auth
        .post('/library')
        .send({
          album_title: `Cross Genre Electronic A ${Date.now()}`,
          artist_id: artist.id,
          label: 'Test Label',
          genre_id: 15,
          format_id: 1,
          code_number: 1,
          code_volume_letters: 'A',
        })
        .expect(201);

      const rockRes = await auth.get(`/library/artists/${artist.id}/next-release-number?genre_id=11`).expect(200);
      expect(rockRes.body.slots_in_use).toEqual({ 1: [''] });

      const electronicRes = await auth.get(`/library/artists/${artist.id}/next-release-number?genre_id=15`).expect(200);
      expect(electronicRes.body.slots_in_use).toEqual({ 1: ['A'] });
    });

    // The regression case BS#2587 exists for: an artist with releases in two
    // genres has two independently-numbered shelves. Before this fix, the
    // generator's MAX(code_number) ignored genre_id entirely and would answer
    // from whichever genre held the higher number regardless of which shelf
    // was being filed to -- concretely, an Electronic filing would have been
    // offered 51 (Rock's next number) instead of 3 (Electronic's own next).
    test('scopes the preview to the queried genre, not the artist-wide max', async () => {
      const artist = await createTestArtist();
      // Rock (genre 11): two releases, next would be 3 if genre-blind.
      await addRelease(artist.id, `Rock Shelf One ${Date.now()}`, 11);
      await addRelease(artist.id, `Rock Shelf Two ${Date.now()}`, 11);
      // Electronic (genre 15): one release at a much higher code_number, so a
      // genre-blind MAX across both genres would answer from this shelf
      // instead of Rock's.
      await auth
        .post('/library')
        .send({
          album_title: `Electronic Shelf High ${Date.now()}`,
          artist_id: artist.id,
          label: 'Test Label',
          genre_id: 15,
          format_id: 1,
          code_number: 50,
        })
        .expect(201);

      const rockRes = await auth.get(`/library/artists/${artist.id}/next-release-number?genre_id=11`).expect(200);
      expect(rockRes.body).toEqual({ next_code_number: 3, slots_in_use: { 1: [''], 2: [''] } });

      const electronicRes = await auth.get(`/library/artists/${artist.id}/next-release-number?genre_id=15`).expect(200);
      expect(electronicRes.body).toEqual({ next_code_number: 51, slots_in_use: { 50: [''] } });

      // A genre the artist has no releases in previews 1, not an error and not
      // a leak of another genre's numbering.
      const jazzRes = await auth.get(`/library/artists/${artist.id}/next-release-number?genre_id=7`).expect(200);
      expect(jazzRes.body).toEqual({ next_code_number: 1, slots_in_use: {} });
    });

    test('404s on an unknown artist id', async () => {
      const res = await auth.get('/library/artists/99999999/next-release-number?genre_id=11').expect(404);
      expectErrorContains(res, 'not found');
    });

    test('400s on a malformed artist id', async () => {
      await auth.get('/library/artists/2147483648/next-release-number?genre_id=11').expect(400);
    });

    // BS#2587: genre_id is required, not an optional fallback to genre-blind
    // behavior -- omitting it must never silently answer from the wrong shelf.
    test('400s when genre_id is omitted', async () => {
      const artist = await createTestArtist();
      const res = await auth.get(`/library/artists/${artist.id}/next-release-number`).expect(400);
      expectErrorContains(res, 'genre_id');
    });

    test('400s on a malformed genre_id', async () => {
      const artist = await createTestArtist();
      const res = await auth.get(`/library/artists/${artist.id}/next-release-number?genre_id=abc`).expect(400);
      expectErrorContains(res, 'genre_id');
    });

    // Matches GET/PATCH /artists/:id and /releases: an artist row with no genre
    // crossreference resolves as not-found, not a bare `artists` lookup that
    // would 200 with a preview of 1.
    test('404s, matching the card, on an artist row with no genre crossreference', async () => {
      const sql = getTestDb();
      const [orphan] = await sql.unsafe(
        `INSERT INTO ${SCHEMA}.artists (artist_name, alphabetical_name, code_letters)
         VALUES ('Peek Orphan ${Date.now()}', 'Peek Orphan', 'PO')
         RETURNING id`
      );

      try {
        const res = await auth.get(`/library/artists/${orphan.id}/next-release-number?genre_id=11`).expect(404);
        expectErrorContains(res, 'not found');
      } finally {
        await sql.unsafe(`DELETE FROM ${SCHEMA}.artists WHERE id = ${orphan.id}`);
      }
    });
  });
});

/**
 * The two frozen `/wxycdb` cross-reference listings (BS#2386) against real
 * Postgres.
 *
 * The unit suite for these endpoints `jest.mock`s the whole library service, so
 * it can only prove the controller's envelope and its 400s — every SQL claim
 * the two queries make is invisible to it. These tests exist for the claims:
 * the lowest-`genre_id` collapse on the artist listing, the LEFT JOIN on the
 * release listing not dropping a row, page stability across a boundary, and
 * the `count(*)`-over-derived-table totals actually executing (both subqueries
 * wrap a bare `sql` expression, and the release one has two artist columns
 * aliased apart).
 *
 * Fixtures go in through SQL rather than the API for the cross-reference rows
 * themselves, because there is no write path and deliberately never will be —
 * WXYC/wiki#89 decision D5 freezes the artist set and drops the release set.
 * Artists likewise: two of the cases here (an artist filed under two genres, an
 * artist with no `genre_artist_crossreference` row) are unreachable through
 * `POST /library/artists`, which always writes exactly one crossreference row.
 * Releases DO go through `POST /library`, so the rows carry the real writer's
 * denormalized `library.artist_name` that `album_artist_name` COALESCEs over.
 */
describe('Library Cross-References (BS#2386)', () => {
  let auth;
  let sql;

  // Per-run token on every fixture name and code_letters. `ci:testmock` is
  // `ci:env && ci:test && ci:clean`, so a FAILING run skips the `down -v`
  // volume drop and the next run starts against these rows — see the longer
  // note on `createTestArtist` above. This block needs less machinery than that
  // helper (no genre-scoped 409 pre-check to trip, since it inserts artists
  // directly) but it does need the token, and it cleans up after itself so the
  // two collections are empty again for the next run.
  const RUN_KEY = Date.now().toString(36).toUpperCase().slice(-3);
  const NAME_SUFFIX = ` [xref ${RUN_KEY}]`;

  const createdArtistIds = [];
  const createdLibraryIds = [];
  let artistSeq = 0;

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
    sql = getTestDb();
  });

  // Resolve the two FK dimensions BY NAME. `genres` is seeded with explicit
  // production ids and `format` is not, so a hardcoded `format_id` is a bet on
  // insertion order; and a hardcoded `genre_id` reads as a magic number even
  // where it happens to be stable. The throw is the point — a rename upstream
  // should fail here as fixture drift, not as a confusing FK violation.
  async function genreIdByName(name) {
    const rows = await sql.unsafe(`SELECT id FROM "${SCHEMA}".genres WHERE genre_name = $1`, [name]);
    if (rows.length === 0) throw new Error(`Seed genre "${name}" not found in ${SCHEMA}.genres -- fixture drift?`);
    return rows[0].id;
  }

  async function formatIdByName(name) {
    const rows = await sql.unsafe(`SELECT id FROM "${SCHEMA}".format WHERE format_name = $1`, [name]);
    if (rows.length === 0) throw new Error(`Seed format "${name}" not found in ${SCHEMA}.format -- fixture drift?`);
    return rows[0].id;
  }

  /**
   * Insert one artist plus zero or more genre filings.
   *
   * `filings` is a list of `{ genre, code }`. Zero filings is a legal and
   * load-bearing state here: it is what makes `target_code_genre_id` /
   * `target_code_artist_number` null, and `POST /library/artists` cannot
   * produce it. `artist_genre_code` values start at 9000 so they cannot be
   * confused with a seeded call number.
   */
  async function createArtist(baseName, filings = []) {
    artistSeq += 1;
    const [row] = await sql.unsafe(
      `INSERT INTO "${SCHEMA}".artists (artist_name, alphabetical_name, code_letters)
       VALUES ($1, $1, $2) RETURNING id, artist_name, code_letters`,
      [`${baseName}${NAME_SUFFIX}`, `${RUN_KEY.slice(0, 2)}${artistSeq.toString(36).toUpperCase()}`.slice(0, 4)]
    );
    createdArtistIds.push(row.id);
    for (const filing of filings) {
      await sql.unsafe(
        `INSERT INTO "${SCHEMA}".genre_artist_crossreference (artist_id, genre_id, artist_genre_code)
         VALUES ($1, $2, $3)`,
        [row.id, await genreIdByName(filing.genre), filing.code]
      );
    }
    return row;
  }

  async function addRelease(artistId, title, genreName) {
    const res = await auth
      .post('/library')
      .send({
        album_title: `${title}${NAME_SUFFIX}`,
        artist_id: artistId,
        label: 'Sonamos',
        genre_id: await genreIdByName(genreName),
        format_id: await formatIdByName('cd'),
      })
      .expect(201);
    createdLibraryIds.push(res.body.id);
    return res.body;
  }

  const linkArtists = (sourceId, targetId, comment) =>
    sql.unsafe(
      `INSERT INTO "${SCHEMA}".artist_crossreference (source_artist_id, target_artist_id, comment)
       VALUES ($1, $2, $3)`,
      [sourceId, targetId, comment]
    );

  const linkRelease = (artistId, libraryId, comment) =>
    sql.unsafe(
      `INSERT INTO "${SCHEMA}".artist_library_crossreference (artist_id, library_id, comment)
       VALUES ($1, $2, $3)`,
      [artistId, libraryId, comment]
    );

  // Explicit teardown in FK order. `artist_crossreference`'s two FKs cascade
  // from `artists`, but `artist_library_crossreference.artist_id`,
  // `genre_artist_crossreference.artist_id` and `library.artist_id` are all ON
  // DELETE NO ACTION (BS#2239 de-declared those deliberately), so the artists
  // DELETE would fail rather than cascade. The pool is shared with the rest of
  // the suite — never `sql.end()` here.
  afterAll(async () => {
    if (!sql) return;
    const artistIds = createdArtistIds.filter((id) => Number.isInteger(id)).join(',');
    const libraryIds = createdLibraryIds.filter((id) => Number.isInteger(id)).join(',');
    if (artistIds) {
      await sql.unsafe(
        `DELETE FROM "${SCHEMA}".artist_crossreference
         WHERE source_artist_id IN (${artistIds}) OR target_artist_id IN (${artistIds})`
      );
      await sql.unsafe(`DELETE FROM "${SCHEMA}".artist_library_crossreference WHERE artist_id IN (${artistIds})`);
    }
    if (libraryIds) {
      await sql.unsafe(`DELETE FROM "${SCHEMA}".artist_library_crossreference WHERE library_id IN (${libraryIds})`);
      await sql.unsafe(`DELETE FROM "${SCHEMA}".library WHERE id IN (${libraryIds})`);
    }
    if (artistIds) {
      await sql.unsafe(`DELETE FROM "${SCHEMA}".genre_artist_crossreference WHERE artist_id IN (${artistIds})`);
      await sql.unsafe(`DELETE FROM "${SCHEMA}".artists WHERE id IN (${artistIds})`);
    }
  });

  /**
   * Read the current row count straight off the endpoint, so every assertion
   * below can be expressed as a DELTA.
   *
   * **Both collections are shared, mutable state and must never be asserted
   * absolutely.** An earlier version of this block asserted `total: 0` before
   * inserting and `total: 3` after, on the belief that `dev_env/seed_db.sql`
   * seeds neither table and nothing else writes them. The first half is true;
   * the second is not. `library-etl-setwhere.spec.js` inserts into BOTH tables
   * and `library-delete.spec.js` into `artist_library_crossreference`, and
   * whether their rows exist when this file runs depends on jest's file
   * ordering — which differs between a local single-file run and a full CI run,
   * so the absolute form passed locally and failed in CI. Anything keyed to
   * "this collection holds exactly N rows" is the same bug rewritten.
   */
  async function totalFor(collection) {
    const res = await auth.get(`/library/crossreferences/${collection}`).query({ limit: 1 }).expect(200);
    return res.body.total;
  }

  /**
   * Fetch a collection whole, and fail loudly rather than silently truncating.
   *
   * 500 is the endpoint's documented maximum, and both collections are frozen
   * far below it (119 and 35 rows upstream) — but "frozen" is a project
   * decision, not something the query enforces, and other specs add rows. If
   * this ever trips, the fixtures need rethinking; it must not degrade into
   * assertions over a first page that happens to exclude them.
   */
  async function fetchWhole(collection) {
    const res = await auth.get(`/library/crossreferences/${collection}`).query({ limit: 500 }).expect(200);
    expect(res.body.results).toHaveLength(res.body.total);
    return res.body;
  }

  /**
   * Walk a whole collection in small pages and prove the paged sequence equals
   * the unpaged one — no row repeated, none skipped, none reordered.
   *
   * Neither table has a primary key in the Postgres mirror, so the sort has to
   * reach a total order through the FK pair after the name; without that, two
   * artists sharing a name order arbitrarily and a boundary can repeat or drop
   * a row. Walking the entire collection crosses every boundary there is
   * (including ones that fall inside rows other specs inserted) rather than the
   * single boundary a three-row fixture can offer, and it needs no assumption
   * about how many rows are present.
   */
  async function expectStablePaging(collection, key, pageSize) {
    const whole = await fetchWhole(collection);
    expect(whole.total).toBeGreaterThan(pageSize); // or there is no boundary to cross

    const paged = [];
    const pageCount = Math.ceil(whole.total / pageSize);
    for (let page = 0; page < pageCount; page += 1) {
      const res = await auth.get(`/library/crossreferences/${collection}`).query({ page, limit: pageSize }).expect(200);
      expect(res.body.total).toBe(whole.total);
      expect(res.body.page).toBe(page);
      expect(res.body.totalPages).toBe(pageCount);
      paged.push(...res.body.results.map(key));
    }

    expect(paged).toHaveLength(whole.total);
    expect(new Set(paged).size).toBe(whole.total);
    expect(paged).toEqual(whole.results.map(key));
  }

  // The 200-with-no-rows contract, pinned without needing an empty collection.
  // A page past the end is the one way to reach `results: []` against a shared
  // table. The literal `total: 0` state each JSP renders as "There are no ...
  // Cross-References" is a controller concern and is covered where the service
  // is mocked and the count CAN be forced to zero —
  // tests/unit/controllers/library.crossReferences.test.ts.
  describe('an empty page', () => {
    test.each([['artists'], ['releases']])(
      'GET /library/crossreferences/%s answers 200 with an empty results array, not 404',
      async (collection) => {
        const total = await totalFor(collection);
        const pastTheEnd = Math.ceil(total / 10) + 5;

        const res = await auth
          .get(`/library/crossreferences/${collection}`)
          .query({ page: pastTheEnd, limit: 10 })
          .expect(200);

        expect(res.body.results).toEqual([]);
        expect(res.body.total).toBe(total);
        expect(res.body.page).toBe(pastTheEnd);
      }
    );
  });

  describe('GET /library/crossreferences/artists', () => {
    // Alphabetical by the cross-REFERENCING artist, so the three sources are
    // named to order unambiguously under any collation (A < Je < Ju decides on
    // the first two characters, never on the shared suffix or on a diacritic).
    let sources;
    let twoGenreTarget;
    let unfiledTarget;
    let filedTarget;
    let jazzId;
    let rockId;
    let baselineTotal;

    beforeAll(async () => {
      jazzId = await genreIdByName('Jazz');
      rockId = await genreIdByName('Rock');
      // Captured BEFORE the inserts; every count below is this plus three.
      baselineTotal = await totalFor('artists');

      // Filed under BOTH Jazz and Rock, with different codes per filing.
      // `artist_genre_key` is unique on (artist_id, genre_id), not on
      // artist_id, so this is the legacy multi-genre shape the correlated
      // subquery has to collapse.
      twoGenreTarget = await createArtist('Chuquimamani-Condori', [
        { genre: 'Rock', code: 9042 },
        { genre: 'Jazz', code: 9007 },
      ]);
      unfiledTarget = await createArtist('Hermanos Gutiérrez');
      filedTarget = await createArtist('Stereolab', [{ genre: 'Rock', code: 9087 }]);

      sources = {
        angel: await createArtist('Angel Olsen', [{ genre: 'Rock', code: 9101 }]),
        jessica: await createArtist('Jessica Pratt', [{ genre: 'Rock', code: 9102 }]),
        juana: await createArtist('Juana Molina', [{ genre: 'Rock', code: 9103 }]),
      };

      await linkArtists(sources.angel.id, twoGenreTarget.id, 'filed w/ Chuquimamani-Condori');
      await linkArtists(sources.jessica.id, unfiledTarget.id, null);
      await linkArtists(sources.juana.id, filedTarget.id, 'see also');
    });

    test('serves every cross-reference with the JSP column set, alphabetical by the referencing artist', async () => {
      const body = await fetchWhole('artists');

      expect(body.total).toBe(baselineTotal + 3);
      expect(body.page).toBe(0);
      body.results.forEach((row) =>
        expectFields(
          row,
          'source_artist_id',
          'source_artist_name',
          'target_artist_id',
          'target_artist_name',
          'target_code_letters',
          // Without the genre the call number is unattributed: the JSP renders
          // `getFullLibraryCode()`, which prefixes the genre name.
          'target_code_genre_id',
          'target_code_artist_number',
          'comment'
        )
      );

      // RELATIVE order among this block's own rows. A total sort preserves the
      // relative order of any subset, so filtering to the fixtures proves the
      // alphabetical key without assuming the collection holds only them.
      const mine = [sources.angel.id, sources.jessica.id, sources.juana.id];
      expect(
        body.results.filter((row) => mine.includes(row.source_artist_id)).map((row) => row.source_artist_id)
      ).toEqual(mine);

      expect(body.results.find((row) => row.source_artist_id === sources.juana.id)).toMatchObject({
        target_artist_id: filedTarget.id,
        target_artist_name: filedTarget.artist_name,
        target_code_letters: filedTarget.code_letters,
        target_code_genre_id: rockId,
        target_code_artist_number: 9087,
        comment: 'see also',
      });
    });

    // The claim the mocked unit suite cannot reach: the subquery collapses a
    // multi-genre target to its LOWEST genre_id, matching
    // `getArtistCardById`, and the two projected columns describe the SAME
    // filing rather than being picked independently. Jazz (7) sorts below Rock
    // (11), so the Jazz code wins — repeated, because "whichever row the
    // planner emitted first" would also pass once.
    test('collapses a multi-genre target to its lowest-genre_id filing, genre and code together', async () => {
      expect(jazzId).toBeLessThan(rockId);

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const body = await fetchWhole('artists');
        const row = body.results.find((candidate) => candidate.target_artist_id === twoGenreTarget.id);

        expect(row).toBeDefined();
        expect(row.target_code_genre_id).toBe(jazzId);
        expect(row.target_code_artist_number).toBe(9007);
      }
    });

    // A target that was never filed under a genre must still appear, with the
    // two genre-scoped columns null. The alternative — a join — would drop the
    // row from the only listing that reproduces this frozen set.
    test('keeps a target with no genre filing, with a null genre and null code', async () => {
      const body = await fetchWhole('artists');
      const row = body.results.find((candidate) => candidate.target_artist_id === unfiledTarget.id);

      expect(row).toBeDefined();
      expect(row.target_code_genre_id).toBeNull();
      expect(row.target_code_artist_number).toBeNull();
      // The name and code_letters come off `artists`, so they survive.
      expect(row.target_artist_name).toBe(unfiledTarget.artist_name);
      expect(row.target_code_letters).toBe(unfiledTarget.code_letters);
      expect(row.comment).toBeNull();
    });

    test('pages the whole collection without repeating, skipping or reordering a row', async () => {
      await expectStablePaging('artists', (row) => `${row.source_artist_id}:${row.target_artist_id}`, 2);
    });
  });

  describe('GET /library/crossreferences/releases', () => {
    let catPower;
    let wire;
    let yoLaTengo;
    let sunRa;
    let firstRelease;
    let secondRelease;
    let unfiledRelease;
    let rockId;
    let baselineTotal;

    beforeAll(async () => {
      rockId = await genreIdByName('Rock');
      // Captured BEFORE the inserts; this collection is shared state too --
      // `library-etl-setwhere.spec.js` and `library-delete.spec.js` both write
      // `artist_library_crossreference`.
      baselineTotal = await totalFor('releases');

      // The two artists on each row are usually different, and that difference
      // IS the association the row records, so the fixtures never let them
      // coincide.
      catPower = await createArtist('Cat Power', [{ genre: 'Rock', code: 9201 }]);
      wire = await createArtist('Wire', [{ genre: 'Rock', code: 9202 }]);
      yoLaTengo = await createArtist('Yo La Tengo', [{ genre: 'Rock', code: 9203 }]);
      sunRa = await createArtist('Sun Ra', [{ genre: 'Rock', code: 9204 }]);

      firstRelease = await addRelease(yoLaTengo.id, 'Painful', 'Rock');
      secondRelease = await addRelease(yoLaTengo.id, 'Electr-O-Pura', 'Rock');
      unfiledRelease = await addRelease(sunRa.id, 'Lanquidity', 'Rock');

      // Drop the release artist's filing for that genre so the LEFT JOIN has
      // nothing to match. This is the shape `POST /library/artists` cannot
      // create and `getReleasesForArtist`'s INNER JOIN of the same pair would
      // silently drop.
      await sql.unsafe(`DELETE FROM "${SCHEMA}".genre_artist_crossreference WHERE artist_id = $1 AND genre_id = $2`, [
        sunRa.id,
        rockId,
      ]);

      await linkRelease(catPower.id, firstRelease.id, 'collab.');
      await linkRelease(catPower.id, secondRelease.id, null);
      await linkRelease(wire.id, unfiledRelease.id, 'see also');
    });

    test('serves every cross-reference with the JSP column set and both artists kept apart', async () => {
      const body = await fetchWhole('releases');

      expect(body.total).toBe(baselineTotal + 3);
      expect(body.page).toBe(0);
      body.results.forEach((row) =>
        expectFields(
          row,
          'artist_id',
          'artist_name',
          'library_id',
          'album_title',
          'album_artist_name',
          'alternate_artist_name',
          'format_name',
          'genre_id',
          'code_letters',
          'code_artist_number',
          'code_number',
          'code_volume_letters',
          'comment'
        )
      );

      const row = body.results.find((candidate) => candidate.library_id === firstRelease.id);
      expect(row).toMatchObject({
        // The cross-REFERENCING artist...
        artist_id: catPower.id,
        artist_name: catPower.artist_name,
        // ...and the release's OWN artist, which is a different person. A
        // query that collapsed the two aliases would report one name twice.
        album_artist_name: yoLaTengo.artist_name,
        album_title: firstRelease.album_title,
        format_name: 'cd',
        genre_id: rockId,
        // The call number belongs to the RELEASE, so code_letters comes off the
        // release's artist, not the referencing one.
        code_letters: yoLaTengo.code_letters,
        code_artist_number: 9203,
        comment: 'collab.',
      });
      expect(row.code_letters).not.toBe(catPower.code_letters);
    });

    test('keeps a row whose release artist has no filing for that genre, with a null code', async () => {
      const body = await fetchWhole('releases');
      const row = body.results.find((candidate) => candidate.library_id === unfiledRelease.id);

      // Present, not dropped: the LEFT JOIN is the whole point.
      expect(row).toBeDefined();
      expect(row.code_artist_number).toBeNull();
      // Everything not sourced from the genre crossreference survives.
      expect(row.artist_name).toBe(wire.artist_name);
      expect(row.album_artist_name).toBe(sunRa.artist_name);
      expect(row.code_letters).toBe(sunRa.code_letters);
      expect(row.genre_id).toBe(rockId);
      expect(typeof row.code_number).toBe('number');
    });

    test('pages the whole collection without repeating, skipping or reordering a row', async () => {
      await expectStablePaging('releases', (row) => `${row.artist_id}:${row.library_id}`, 2);
    });

    // Two of this block's three rows share a referencing artist, so their
    // relative order is decided by the `library_id` leg of the tiebreak rather
    // than by the name — the leg a name-only sort would leave non-deterministic.
    test('orders two rows of one referencing artist by library_id, after the name', async () => {
      const body = await fetchWhole('releases');
      const key = (row) => `${row.artist_id}:${row.library_id}`;
      const mine = [
        `${catPower.id}:${firstRelease.id}`,
        `${catPower.id}:${secondRelease.id}`,
        `${wire.id}:${unfiledRelease.id}`,
      ];

      // Cat Power sorts before Wire; its two rows sort by ascending library_id.
      expect(body.results.map(key).filter((candidate) => mine.includes(candidate))).toEqual(mine);
      expect(firstRelease.id).toBeLessThan(secondRelease.id);
    });
  });

  // Shared by both endpoints through `parsePageParams`. The last two used to
  // be 500s: `parseInt` truncated `?page=2.9` to 2 and served a different
  // window than was asked for, and an over-large `page` produced an `OFFSET`
  // the driver stringified in exponential notation, which Postgres rejects
  // with `bigint out of range`.
  describe('page/limit validation', () => {
    const collections = ['artists', 'releases'];
    const cases = [
      ['a limit above the maximum', { limit: 501 }],
      ['a zero limit', { limit: 0 }],
      ['a negative page', { page: -1 }],
      ['a non-numeric limit', { limit: 'all' }],
      ['a non-numeric page', { page: 'first' }],
      ['a fractional page', { page: '2.9' }],
      ['a limit with trailing garbage', { limit: '7abc' }],
      ['a page far past the safe-integer range', { page: '99999999999999999999' }],
      ['a page whose offset would leave the safe-integer range', { page: '100000000000000', limit: 500 }],
    ];

    test.each(collections.flatMap((collection) => cases.map(([label, query]) => [collection, label, query])))(
      '/%s 400s on %s',
      async (collection, _label, query) => {
        await auth.get(`/library/crossreferences/${collection}`).query(query).expect(400);
      }
    );

    test.each(collections)('/%s serves the documented maximum limit', async (collection) => {
      await auth.get(`/library/crossreferences/${collection}`).query({ limit: 500 }).expect(200);
    });
  });
});

describe('Library Formats', () => {
  let auth;

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
  });

  describe('GET /library/formats', () => {
    test('returns formats as an array', async () => {
      const res = await auth.get('/library/formats').expect(200);

      expectArray(res);
      expect(res.body.length).toBeGreaterThan(0);
    });

    test('formats have expected fields', async () => {
      const res = await auth.get('/library/formats').expect(200);

      if (res.body.length > 0) {
        expectFields(res.body[0], 'id', 'format_name');
      }
    });
  });

  describe('POST /library/formats', () => {
    test('adds new format', async () => {
      const uniqueSuffix = Date.now();
      const res = await auth
        .post('/library/formats')
        .send({
          name: `Test Format ${uniqueSuffix}`,
        })
        .expect(201);

      expectFields(res.body, 'id', 'format_name');
      expect(res.body.format_name).toContain('Test Format');
    });

    test('returns 400 when name is missing', async () => {
      const res = await auth.post('/library/formats').send({}).expect(400);

      expectErrorContains(res, 'Missing Parameter');
    });
  });
});

describe('Library Genres', () => {
  let auth;

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
  });

  describe('GET /library/genres', () => {
    test('returns genres as an array', async () => {
      const res = await auth.get('/library/genres').expect(200);

      expectArray(res);
      expect(res.body.length).toBeGreaterThan(0);
    });

    test('genres have expected fields', async () => {
      const res = await auth.get('/library/genres').expect(200);

      if (res.body.length > 0) {
        expectFields(res.body[0], 'id', 'genre_name');
      }
    });
  });

  describe('POST /library/genres', () => {
    test('adds new genre', async () => {
      const uniqueSuffix = Date.now();
      const res = await auth
        .post('/library/genres')
        .send({
          name: `Test Genre ${uniqueSuffix}`,
          description: 'A test genre for integration testing',
        })
        .expect(201);

      expectFields(res.body, 'id', 'genre_name');
      expect(res.body.genre_name).toContain('Test Genre');
    });

    test('returns 400 when name is missing', async () => {
      const res = await auth
        .post('/library/genres')
        .send({
          description: 'Test description',
        })
        .expect(400);

      expectErrorContains(res, 'name and description are required');
    });

    test('returns 400 when description is missing', async () => {
      const res = await auth
        .post('/library/genres')
        .send({
          name: 'Test Genre',
        })
        .expect(400);

      expectErrorContains(res, 'name and description are required');
    });
  });
});

describe('Library Album Info', () => {
  let auth;

  beforeAll(() => {
    auth = createAuthRequest(request, global.access_token);
  });

  describe('GET /library/info', () => {
    test('returns album info for valid album_id', async () => {
      const res = await auth.get('/library/info').query({ album_id: 1 }).expect(200);

      expectFields(res.body, 'id', 'artist_name', 'alphabetical_name', 'album_title');
      expect(res.body.id).toBe(1);
    });

    test('returns album with all expected fields', async () => {
      const res = await auth.get('/library/info').query({ album_id: 1 }).expect(200);

      expectFields(
        res.body,
        'id',
        'artist_name',
        'alphabetical_name',
        'album_title',
        'code_letters',
        'code_number',
        'plays'
      );
    });

    test('returns 400 when album_id is missing', async () => {
      const res = await auth.get('/library/info').expect(400);

      expectErrorContains(res, 'missing album identifier');
    });

    // BS#2212 flipped this from a 200 carrying an empty body. That shape
    // satisfied no declared response schema and disagreed with the sibling
    // legacy_release_id branch, which has always 404'd the same miss.
    test('returns 404 for non-existent album_id', async () => {
      const res = await auth.get('/library/info').query({ album_id: 999999 }).expect(404);

      expectErrorContains(res, 'No catalog album for that album_id');
    });

    // BS#2212: the branch used to parse with a bare parseInt, so '65880xyz'
    // resolved to release 65880 -- a real, different album -- with a 200, and
    // a non-numeric value reached Postgres as the literal "NaN" and 500'd.
    test.each([['abc'], ['65880xyz'], [''], ['0'], ['-5'], ['007']])(
      'returns 400 for a malformed album_id (%s)',
      async (bad) => {
        const res = await auth.get('/library/info').query({ album_id: bad }).expect(400);

        expectErrorContains(res, 'Invalid album ID');
      }
    );

    test('returns nested reconciled_identity (no flat external-ID columns)', async () => {
      const res = await auth.get('/library/info').query({ album_id: 1 }).expect(200);

      expect(res.body).toHaveProperty('reconciled_identity');
      expect(res.body).not.toHaveProperty('discogs_artist_id');
      expect(res.body).not.toHaveProperty('musicbrainz_artist_id');
      expect(res.body).not.toHaveProperty('wikidata_qid');
      expect(res.body).not.toHaveProperty('spotify_artist_id');
      expect(res.body).not.toHaveProperty('apple_music_artist_id');
      expect(res.body).not.toHaveProperty('bandcamp_id');
    });
  });
});

// BS#2504: `?status=` on the cataloging-backlog queue. The killed half is the
// librarian's weekly worklist — the releases the music director killed in the
// last week, which go into the "for library" bin to be catalogued. A rotation
// release's add date is uncorrelated with its kill date, so add-date order
// scatters those through the cohort and the 500-row cap frequently leaves a
// promo added long ago and killed yesterday out of the response entirely.
describe('GET /library/rotation/uncatalogued — status (BS#2504)', () => {
  let auth;
  let sql;

  const seededRotationIds = {};

  const uncatalogued = (query) => auth.get('/library/rotation/uncatalogued').query(query ?? {});

  beforeAll(async () => {
    auth = createAuthRequest(request, global.access_token);
    sql = getTestDb();

    // Both anchors sit at the TOP of their respective orderings, and that is
    // load-bearing rather than arbitrary. Every assertion below looks for a
    // seeded row inside a response the endpoint caps at 500, so a fixture
    // anchored off `MIN(add_date)` lands at position ~3,776 of the local
    // `seed-clone.sql` cohort and falls off the page entirely — green in CI,
    // whose `seed_db.sql` holds two rotation rows, and red against the database
    // `npm run db:start` actually builds. Anchoring at the maximum makes the
    // fixtures page-visible whatever the cohort size.
    //
    // Read ONCE, before any insert, and reused as fixed values: recomputing per
    // insert would let each seeded row shift the baseline the next one measures
    // against, making the fixtures' relative order depend on insertion order —
    // the precise accident these tests exist to rule out. Cast to text so the
    // driver hands back a plain `YYYY-MM-DD` rather than a Date whose timezone
    // could move the day.
    const [anchors] = await sql`
      SELECT
        GREATEST(MAX(add_date), CURRENT_DATE)::text AS newest_add,
        (GREATEST(MAX(kill_date), CURRENT_DATE) + 1)::text AS newest_kill
      FROM ${sql(SCHEMA)}.rotation`;

    const seed = async (key, artistName, albumTitle, addDate, killDate) => {
      const [row] = await sql`
        INSERT INTO ${sql(SCHEMA)}.rotation
          (album_id, rotation_bin, artist_name, album_title, add_date, kill_date)
        VALUES (NULL, 'L', ${artistName}, ${albumTitle}, ${addDate}, ${killDate})
        RETURNING id`;
      seededRotationIds[key] = row.id;
    };

    // Date arithmetic in JS, not SQL: `date - $1` leaves the parameter's type
    // for Postgres to infer, and `date - unknown` is ambiguous between the
    // integer and interval operators. A fully-formed `YYYY-MM-DD` cast to
    // `date` has no such ambiguity.
    const daysAfterNewestAdd = (n) => {
      const [y, m, d] = anchors.newest_add.split('-').map(Number);
      return sql`${new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)}::date`;
    };

    // The newest kill in the table, by construction: GREATEST(max, today) + 1
    // is larger than every existing kill_date whatever the fixture holds,
    // which is what makes the limit=1 assertion deterministic. It is also
    // strictly in the future, which is what makes this the row that proves
    // `active` and `killed` do not partition.
    await seed(
      'newestKill',
      'BS2504 Old Add Newest Kill',
      'BS2504 Album A',
      daysAfterNewestAdd(2),
      anchors.newest_kill
    );
    // Added earlier, killed yesterday: what the librarian's weekly worklist is
    // actually made of, and the row add-date order buries. The comparison that
    // matters is against `recentAddOldKill` below — added LATER and killed
    // EARLIER — so the two invert between the facets.
    await seed(
      'oldAddKilledYesterday',
      'BS2504 Old Add Killed Yesterday',
      'BS2504 Album B',
      daysAfterNewestAdd(1),
      sql`(CURRENT_DATE - 1)`
    );
    // Its mirror image: added later, killed earlier. Its kill date is two days
    // back rather than genuinely ancient so it stays inside the killed facet's
    // 500-row page — the inversion under test is the relative order against the
    // row above, which a two-day gap establishes just as well as a decade.
    await seed(
      'recentAddOldKill',
      'BS2504 Recent Add Old Kill',
      'BS2504 Album C',
      daysAfterNewestAdd(3),
      sql`(CURRENT_DATE - 2)`
    );
    await seed('neverKilled', 'BS2504 Never Killed', 'BS2504 Album D', daysAfterNewestAdd(4), null);
  });

  afterAll(async () => {
    const ids = Object.values(seededRotationIds);
    if (ids.length > 0) {
      await sql`DELETE FROM ${sql(SCHEMA)}.rotation WHERE id IN ${sql(ids)}`;
    }
  });

  const idsOf = (res) => res.body.map((r) => r.id);
  const isSortedDescThenIdAsc = (rows, key) =>
    rows.every((row, i) => {
      if (i === 0) return true;
      const prev = rows[i - 1];
      if (prev[key] === row[key]) return prev.id < row.id;
      return prev[key] > row[key];
    });

  // The hard back-compatibility requirement. dj-site's Awaiting Cataloging
  // facet reads this endpoint unparameterised and filters kill state
  // client-side over the delivered page, so an omitted `status` has to return
  // today's rows in today's order.
  describe('omitting status', () => {
    test('still returns the whole unlinked cohort, both killed and unkilled', async () => {
      const res = await uncatalogued().expect(200);

      expectArray(res);
      for (const row of res.body) {
        expect(row.album_id).toBeNull();
      }
      expect(res.body.some((r) => r.kill_date !== null)).toBe(true);
      expect(res.body.some((r) => r.kill_date === null)).toBe(true);
      // All three seeded rows are in it — nothing is filtered out.
      for (const id of Object.values(seededRotationIds)) {
        expect(idsOf(res)).toContain(id);
      }
    });

    test('still orders by add_date DESC, id ASC', async () => {
      const res = await uncatalogued().expect(200);

      expect(isSortedDescThenIdAsc(res.body, 'add_date')).toBe(true);
    });

    // `all` is this endpoint's default, unlike `GET /library/rotation`'s
    // `?status=`, which defaults to `active`. Asserted as a whole-body deep
    // equality rather than by length or first row.
    test('is byte-identical to an explicit status=all', async () => {
      const omitted = await uncatalogued().expect(200);
      const explicit = await uncatalogued({ status: 'all' }).expect(200);

      expect(explicit.body).toEqual(omitted.body);
    });

    test('still honours limit/offset over the unchanged order', async () => {
      const all = await uncatalogued().expect(200);
      const firstPage = await uncatalogued({ limit: 1 }).expect(200);
      const secondPage = await uncatalogued({ limit: 1, offset: 1 }).expect(200);

      expect(firstPage.body[0].id).toBe(all.body[0].id);
      expect(secondPage.body[0].id).toBe(all.body[1].id);
    });
  });

  describe('status=killed', () => {
    test('returns only unlinked rows that carry a kill_date', async () => {
      const res = await uncatalogued({ status: 'killed' }).expect(200);

      expect(res.body.length).toBeGreaterThan(0);
      for (const row of res.body) {
        expect(row.album_id).toBeNull();
        expect(row.kill_date).not.toBeNull();
      }
      expect(idsOf(res)).not.toContain(seededRotationIds.neverKilled);
    });

    test('orders most-recently-killed first, with an id tiebreak', async () => {
      const res = await uncatalogued({ status: 'killed' }).expect(200);

      expect(isSortedDescThenIdAsc(res.body, 'kill_date')).toBe(true);
    });

    // The row seeded with the table's largest kill_date is the first one
    // served, on a single-row page — the endpoint is not merely sorting the
    // page it would have sent anyway.
    test('serves the most-recently-killed row first, even at limit=1', async () => {
      const res = await uncatalogued({ status: 'killed', limit: 1 }).expect(200);

      expect(res.body).toHaveLength(1);
      expect(res.body[0].id).toBe(seededRotationIds.newestKill);

      const defaultFirstPage = await uncatalogued({ limit: 1 }).expect(200);
      expect(defaultFirstPage.body[0].id).not.toBe(seededRotationIds.newestKill);
    });

    // The acceptance criterion, stated as the comparison that gives it
    // content: a row added long ago and killed yesterday outranks a row added
    // today and killed long ago — the exact inversion of the default order,
    // asserted on both facets so neither could pass by accident.
    test('ranks a long-ago-added, killed-yesterday row above a recently-added, long-ago-killed one', async () => {
      const killed = idsOf(await uncatalogued({ status: 'killed' }).expect(200));
      expect(killed.indexOf(seededRotationIds.oldAddKilledYesterday)).toBeLessThan(
        killed.indexOf(seededRotationIds.recentAddOldKill)
      );

      const byAddDate = idsOf(await uncatalogued().expect(200));
      expect(byAddDate.indexOf(seededRotationIds.recentAddOldKill)).toBeLessThan(
        byAddDate.indexOf(seededRotationIds.oldAddKilledYesterday)
      );
    });

    test('pages the kill-date order without skipping or repeating a row', async () => {
      const all = await uncatalogued({ status: 'killed' }).expect(200);
      expect(all.body.length).toBeGreaterThan(1);

      const firstPage = await uncatalogued({ status: 'killed', limit: 1 }).expect(200);
      const secondPage = await uncatalogued({ status: 'killed', limit: 1, offset: 1 }).expect(200);

      expect(firstPage.body[0].id).toBe(all.body[0].id);
      expect(secondPage.body[0].id).toBe(all.body[1].id);
      expect(firstPage.body[0].id).not.toBe(secondPage.body[0].id);
    });
  });

  describe('status=active', () => {
    // Deliberately NOT the complement of `killed`: a future-dated kill matches
    // both, the same non-partition `GET /library/rotation` documents, because
    // the canonical predicate is `kill_date IS NULL OR kill_date > CURRENT_DATE`.
    test('returns unlinked rows that are not yet killed, in add-date order', async () => {
      const res = await uncatalogued({ status: 'active' }).expect(200);

      expect(res.body.length).toBeGreaterThan(0);
      for (const row of res.body) {
        expect(row.album_id).toBeNull();
        expect(row.kill_date === null || row.kill_date > new Date().toISOString().slice(0, 10)).toBe(true);
      }
      expect(idsOf(res)).toContain(seededRotationIds.neverKilled);
      expect(idsOf(res)).not.toContain(seededRotationIds.recentAddOldKill);
      expect(idsOf(res)).not.toContain(seededRotationIds.oldAddKilledYesterday);
      expect(isSortedDescThenIdAsc(res.body, 'add_date')).toBe(true);
    });

    test('and killed do not partition: a future-dated kill is in both', async () => {
      const active = await uncatalogued({ status: 'active' }).expect(200);
      const killed = await uncatalogued({ status: 'killed' }).expect(200);

      const futureKill = seededRotationIds.newestKill;
      expect(idsOf(active)).toContain(futureKill);
      expect(idsOf(killed)).toContain(futureKill);
    });
  });

  test.each([['active'], ['killed'], ['all']])('publishes the same projection for status=%s', async (status) => {
    const res = await uncatalogued({ status }).expect(200);

    expect(res.body.length).toBeGreaterThan(0);
    expect(Object.keys(res.body[0]).sort()).toEqual([
      'add_date',
      'album_id',
      'album_title',
      'artist_name',
      'format_id',
      'id',
      'kill_date',
      'label_id',
      'record_label',
      'rotation_bin',
    ]);
  });

  test.each([['dead'], ['KILLED'], ['']])('400s on status=%s, matching the limit/offset refusal shape', async (bad) => {
    const res = await uncatalogued({ status: bad }).expect(400);

    expectErrorContains(res, 'status must be one of');
  });

  test('400s on a repeated status', async () => {
    const res = await auth.get('/library/rotation/uncatalogued?status=active&status=killed').expect(400);

    expectErrorContains(res, 'status must be one of');
  });
});
