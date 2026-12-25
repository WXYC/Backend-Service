/**
 * BS#3752, BS#3753: the statements of `jobs/library-track-index` against the
 * live `library`, `library_track_data` and `library_track_index` tables.
 *
 * Runs the REAL compiled statements (`jobs/library-track-index/dist/query.cjs`
 * and `write.cjs`) through `@wxyc/database`'s postgres-js driver. The unit suite
 * backs `db` with in-memory tables; only a real planner shows that the generated
 * SQL reads `legacy_release_id`, filters, orders and pages as intended, that the
 * upserts, deletes, row locks and `to_tsvector` run, and that a second run
 * leaves every row alone.
 *
 * Rebuild after editing either file (`npm run build --workspace=@wxyc/library-track-index`).
 */

// The repo-wide `tests/__mocks__/drizzle-orm.ts` manual mock is auto-applied
// to every `drizzle-orm` require. The compiled bundle needs the real one.
jest.unmock('drizzle-orm');

const path = require('path');
const { getTestDb } = require('../utils/db');

const distDir = path.join(__dirname, '..', '..', 'jobs', 'library-track-index', 'dist');
const { loadLegacyIdPage, countDiscogsUnavailable } = require(path.join(distDir, 'query.cjs'));
const { runWritePass } = require(path.join(distDir, 'write.cjs'));
const { writeTrackRows } = require(path.join(distDir, 'query.cjs'));

const SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
/** A counting pass that passes both floors against the handful of rows a test stores. */
const HEALTHY = { pins: 100, pins_with_tracks: 100, pins_outside_cache: 0 };
/** Above every seeded and minted legacy id, so the cursor isolates this spec's rows. */
const BASE = 1_900_000_000;

describe('BS#3752 library-track-index id set (REAL statements, real PG)', () => {
  let sql;
  let unavailableBefore;
  const rows = [];

  const seed = async (legacyReleaseId, discogsUnavailable = false) => {
    const [row] = await sql`
      INSERT INTO ${sql(SCHEMA)}.library
        (artist_id, genre_id, format_id, album_title, code_number, legacy_release_id, discogs_unavailable)
      VALUES (1, 11, 1, ${'b3752-track-index-' + legacyReleaseId}, 9999, ${legacyReleaseId}, ${discogsUnavailable})
      RETURNING id, legacy_release_id
    `;
    rows.push(row);
    return row;
  };

  const pair = (legacyReleaseId) => rows.find((r) => r.legacy_release_id === legacyReleaseId);

  beforeAll(async () => {
    sql = getTestDb();
    unavailableBefore = await countDiscogsUnavailable();
    // Inserted out of legacy id order, so library.id order differs from it.
    await seed(BASE + 3);
    await seed(BASE + 1);
    await seed(BASE + 2, true);
    await seed(BASE + 4);
  });

  afterAll(async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(rows.map((r) => r.id))}`;
  });

  it('returns each id pair in legacy id order, without discogs_unavailable rows', async () => {
    expect(await loadLegacyIdPage(BASE, 1000)).toEqual([pair(BASE + 1), pair(BASE + 3), pair(BASE + 4)]);
  });

  it('pages by keyset: the limit holds and the cursor is exclusive', async () => {
    expect(await loadLegacyIdPage(BASE, 2)).toEqual([pair(BASE + 1), pair(BASE + 3)]);
    expect(await loadLegacyIdPage(BASE + 3, 2)).toEqual([pair(BASE + 4)]);
    expect(await loadLegacyIdPage(BASE + 4, 2)).toEqual([]);
  });

  it('starts at the lowest legacy id when there is no cursor', async () => {
    const [lowest] = await sql`
      SELECT id, legacy_release_id FROM ${sql(SCHEMA)}.library
      WHERE discogs_unavailable = false ORDER BY legacy_release_id LIMIT 1
    `;
    expect(await loadLegacyIdPage(null, 1)).toEqual([lowest]);
  });

  it('counts the skipped rows', async () => {
    expect(await countDiscogsUnavailable()).toBe(unavailableBefore + 1);
  });
});

describe('BS#3753 library-track-index write pass (REAL statements, real PG)', () => {
  /** Above the id-set block's base, so the two never share rows. */
  const BASE_WRITE = BASE + 10_000;
  let sql;
  let first;
  let second;
  let pins;

  /** A stand-in for LML: pins by legacy id, none for every other record in the catalog. */
  const lookup = async (ids) => ids.map((id) => ({ legacy_release_id: id, pin: pins.get(id) ?? null }));
  const log = () => {};

  const pin = (title, artistCredits = []) => ({
    discogs_release_id: 55,
    source: 'alex-l-2026',
    in_cache: true,
    tracks: title === null ? [] : [{ sequence: 1, position: 'A1', title, artist_credits: artistCredits }],
  });

  const seed = async (legacyReleaseId) => {
    const [row] = await sql`
      INSERT INTO ${sql(SCHEMA)}.library
        (artist_id, genre_id, format_id, album_title, code_number, legacy_release_id)
      VALUES (1, 11, 1, ${'b3753-track-index-' + legacyReleaseId}, 9999, ${legacyReleaseId})
      RETURNING id
    `;
    return row.id;
  };

  /** Every stored row of the seeded records, with `xmin`, which changes on any write to the row. */
  const snapshot = async (ids) => ({
    data: await sql`
      SELECT library_id, source, source_batch, discogs_release_id, tracks, jsonb_typeof(tracks) AS kind,
             fingerprint, refreshed_at, xmin::text AS xmin
      FROM ${sql(SCHEMA)}.library_track_data WHERE library_id IN ${sql(ids)} ORDER BY library_id
    `,
    index: await sql`
      SELECT library_id, search_doc::text AS search_doc, xmin::text AS xmin
      FROM ${sql(SCHEMA)}.library_track_index WHERE library_id IN ${sql(ids)} ORDER BY library_id
    `,
  });

  let tracked;
  let empty;

  beforeAll(async () => {
    sql = getTestDb();
    tracked = await seed(BASE_WRITE + 1);
    empty = await seed(BASE_WRITE + 2);
    pins = new Map([
      [BASE_WRITE + 1, pin('la paradoja', ['Juana Molina'])],
      [BASE_WRITE + 2, pin(null)],
    ]);
    first = { counts: await runWritePass(lookup, 500, log, HEALTHY), rows: await snapshot([tracked, empty]) };
    second = { counts: await runWritePass(lookup, 500, log, HEALTHY), rows: await snapshot([tracked, empty]) };
  });

  afterAll(async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql([tracked, empty])}`;
  });

  it('writes both rows for each pinned record, under library.id', async () => {
    expect(first.counts).toMatchObject({ written: 2, data_only: 0 });
    expect(first.rows.data).toEqual([
      expect.objectContaining({
        library_id: tracked,
        source: 'override',
        source_batch: 'alex-l-2026',
        discogs_release_id: 55,
        kind: 'array',
        tracks: [{ title: 'la paradoja', position: 'A1', artist_credits: ['Juana Molina'] }],
      }),
      expect.objectContaining({ library_id: empty, tracks: [] }),
    ]);
    expect(first.rows.index.map((r) => r.library_id)).toEqual([tracked, empty]);
    expect(first.rows.index[0].search_doc).toBe("'juana':3 'la':1 'molina':4 'paradoja':2");
  });

  it('writes nothing on the second run', () => {
    expect(second.counts).toEqual({
      written: 0,
      data_only: 0,
      unchanged: 2,
      kept: 0,
      deleted: 0,
      held: 0,
      record_gone: 0,
    });
    expect(second.rows).toEqual(first.rows);
  });

  it('updates only library_track_data when the batch moves, and keeps a row LML returns nothing for', async () => {
    pins = new Map([
      [BASE_WRITE + 1, { ...pin('la paradoja', ['Juana Molina']), source: 'md-user-1' }],
      [BASE_WRITE + 2, { ...pin(null), in_cache: false }],
    ]);

    const counts = await runWritePass(lookup, 500, log, HEALTHY);
    const rows = await snapshot([tracked, empty]);

    expect(counts).toMatchObject({ written: 0, data_only: 1 });
    expect(rows.data[0]).toMatchObject({ source_batch: 'md-user-1' });
    expect(rows.data[1]).toEqual(second.rows.data[1]);
    expect(rows.index).toEqual(second.rows.index);
  });

  it('writes both rows again for a data row with no index row', async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.library_track_index WHERE library_id = ${tracked}`;

    const counts = await runWritePass(lookup, 500, log, HEALTHY);
    const rows = await snapshot([tracked]);

    expect(counts).toMatchObject({ written: 1 });
    expect(rows.index).toEqual([expect.objectContaining({ search_doc: first.rows.index[0].search_doc })]);
  });

  it('inserts nothing when a provenance update finds the pair deleted', async () => {
    const [row] = (await snapshot([tracked])).data;
    await sql`DELETE FROM ${sql(SCHEMA)}.library_track_index WHERE library_id = ${tracked}`;
    await sql`DELETE FROM ${sql(SCHEMA)}.library_track_data WHERE library_id = ${tracked}`;

    await writeTrackRows([], [{ ...row, source_batch: 'md-user-2' }]);

    expect(await snapshot([tracked])).toMatchObject({ data: [], index: [] });
  });
});

describe('BS#3754 library-track-index floors and deletes (REAL statements, real PG)', () => {
  const BASE_DELETE = BASE + 20_000;
  let sql;
  let ids;
  let bystanders;
  let pins;
  let lines;
  /** Pinned records nothing happens to, so one removal stays inside the count floor. */
  const BYSTANDERS = 20;

  const pin = (title, artistCredits = []) => ({
    discogs_release_id: 55,
    source: 'alex-l-2026',
    in_cache: true,
    tracks: [{ sequence: 1, position: 'A1', title, artist_credits: artistCredits }],
  });
  const answer = (legacyIds) => legacyIds.map((id) => ({ legacy_release_id: id, pin: pins.get(id) ?? null }));
  const lookup = async (legacyIds) => answer(legacyIds);
  const log = (level, step, message, extra) => lines.push({ step, ...extra });
  const run = (counts = HEALTHY, using = lookup, pageSize = 500) => runWritePass(using, pageSize, log, counts);

  const stored = async () => ({
    data: await sql`
      SELECT library_id, discogs_release_id, tracks, xmin::text AS xmin
      FROM ${sql(SCHEMA)}.library_track_data WHERE library_id IN ${sql(ids)} ORDER BY library_id
    `,
    index: await sql`
      SELECT library_id, search_doc::text AS search_doc, xmin::text AS xmin
      FROM ${sql(SCHEMA)}.library_track_index WHERE library_id IN ${sql(ids)} ORDER BY library_id
    `,
  });
  const storedIds = async () => {
    const { data, index } = await stored();
    return { data: data.map((r) => r.library_id), index: index.map((r) => r.library_id) };
  };
  const both = (...expected) => ({ data: expected, index: expected });

  beforeAll(() => {
    sql = getTestDb();
  });

  /** Three indexed records, each with its own pin. */
  beforeEach(async () => {
    lines = [];
    ids = [];
    bystanders = [];
    pins = new Map();
    const titles = ['la paradoja', 'Back, Baby', 'eras', ...Array(BYSTANDERS).fill('Cybele')];
    for (const [i, title] of titles.entries()) {
      const legacyReleaseId = BASE_DELETE + i + 1;
      const [row] = await sql`
        INSERT INTO ${sql(SCHEMA)}.library
          (artist_id, genre_id, format_id, album_title, code_number, legacy_release_id)
        VALUES (1, 11, 1, ${'b3754-track-index-' + legacyReleaseId}, 9999, ${legacyReleaseId})
        RETURNING id
      `;
      (i < 3 ? ids : bystanders).push(row.id);
      pins.set(legacyReleaseId, pin(title));
    }
    await run();
    lines = [];
  });

  afterEach(async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql([...ids, ...bystanders])}`;
  });

  it('deletes both rows of a record whose pin is gone, and leaves the others alone', async () => {
    const before = await stored();
    pins.delete(BASE_DELETE + 2);

    expect(await run()).toMatchObject({ deleted: 1, held: 0, unchanged: 2 + BYSTANDERS });
    expect(await stored()).toEqual({
      data: [before.data[0], before.data[2]],
      index: [before.index[0], before.index[2]],
    });
  });

  it('writes and deletes nothing below the pass floor', async () => {
    const before = await stored();
    pins.delete(BASE_DELETE + 2);
    pins.set(BASE_DELETE + 3, pin('retitled'));

    await expect(run({ pins: 100, pins_with_tracks: 98, pins_outside_cache: 0 })).rejects.toThrow(/pass floor/);
    expect(await stored()).toEqual(before);
  });

  it('writes but deletes nothing below the count floor', async () => {
    pins.delete(BASE_DELETE + 2);
    pins.set(BASE_DELETE + 3, pin('retitled'));

    await expect(run({ pins: 2, pins_with_tracks: 2, pins_outside_cache: 0 })).rejects.toThrow(
      /count floor held 1 delete.*2 pins.*counting pass.*previous 23/
    );
    expect(await storedIds()).toEqual(both(...ids));
    expect((await stored()).index[2].search_doc).toBe("'retitled':1");
  });

  it('holds the deletes when no row named a release before the run', async () => {
    await sql`
      UPDATE ${sql(SCHEMA)}.library_track_data SET discogs_release_id = NULL
      WHERE library_id IN ${sql([...ids, ...bystanders])}
    `;
    pins.clear();

    expect(await run()).toMatchObject({ deleted: 0, held: 3 + BYSTANDERS });
    expect(await storedIds()).toEqual(both(...ids));
  });

  it('keeps a record that got a pin during the run', async () => {
    const legacyReleaseId = BASE_DELETE + 2;
    pins.delete(legacyReleaseId);
    let asked = 0;
    const pinnedAgain = async (legacyIds) => {
      if (legacyIds.includes(legacyReleaseId) && ++asked === 2) {
        pins.set(legacyReleaseId, pin('Back, Baby'));
      }
      return answer(legacyIds);
    };

    expect(await run(HEALTHY, pinnedAgain)).toMatchObject({ deleted: 0, kept: 1 });
    expect(asked).toBe(2);
    expect(await storedIds()).toEqual(both(...ids));
  });

  it('skips and counts a library record deleted between the read and the write', async () => {
    pins.set(BASE_DELETE + 1, pin('retitled'));
    pins.set(BASE_DELETE + 2, pin('retitled'));
    const deletedMidRun = async (legacyIds) => {
      if (legacyIds.includes(BASE_DELETE + 2)) {
        await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id = ${ids[1]}`;
      }
      return answer(legacyIds);
    };

    expect(await run(HEALTHY, deletedMidRun)).toMatchObject({ written: 1, record_gone: 1 });
    expect(await storedIds()).toEqual(both(ids[0], ids[2]));
  });

  it('waits for an uncommitted library delete, then skips the record', async () => {
    pins.set(BASE_DELETE + 1, pin('retitled'));
    pins.set(BASE_DELETE + 2, pin('retitled'));
    let run_;
    let settled = false;
    // A second connection holds the delete open until the write pass is waiting on it.
    await sql.begin(async (holder) => {
      const [{ pid }] = await holder`SELECT pg_backend_pid() AS pid`;
      await holder`DELETE FROM ${sql(SCHEMA)}.library WHERE id = ${ids[1]}`;
      run_ = run().finally(() => (settled = true));
      run_.catch(() => {});
      let blocked = false;
      while (!blocked && !settled) {
        [{ blocked }] = await sql`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY (pg_blocking_pids(pid))
          ) AS blocked
        `;
      }
      expect(blocked).toBe(true);
    });

    await expect(run_).resolves.toMatchObject({ written: 1, record_gone: 1 });
    expect(await storedIds()).toEqual(both(ids[0], ids[2]));
  });

  it('holds the deletes when the write pass sees pins the counting pass did not lose', async () => {
    const before = await stored();
    pins.clear();

    await expect(run()).rejects.toThrow(/count floor held 23 delete.*0 pins.*write pass.*previous 23/);
    expect(await stored()).toEqual(before);
  });

  it('deletes nothing when a late page fails', async () => {
    pins.delete(BASE_DELETE + 1);
    // A page size that ends the first page on the second record, so the third is on a later one.
    const [{ pageSize }] = await sql`
      SELECT count(*)::int AS "pageSize" FROM ${sql(SCHEMA)}.library
      WHERE discogs_unavailable = false AND legacy_release_id <= ${BASE_DELETE + 2}
    `;
    const failsLate = async (legacyIds) => {
      if (legacyIds.includes(BASE_DELETE + 3)) {
        throw new Error('socket hang up');
      }
      return answer(legacyIds);
    };

    await expect(run(HEALTHY, failsLate, pageSize)).rejects.toThrow('socket hang up');
    expect(await storedIds()).toEqual(both(...ids));
  });

  it('indexes a record whose text is over the tsvector limit, and names it in the log', async () => {
    const credit = Array.from({ length: 200_000 }, (_, i) => `w${i}`).join(' ');
    // The statement the cap protects: uncapped, this text is refused.
    await expect(sql`SELECT to_tsvector('simple', ${credit})`).rejects.toMatchObject({ code: '54000' });
    pins.set(BASE_DELETE + 1, pin('eras', [credit]));

    expect(await run()).toMatchObject({ written: 1 });
    expect(lines).toContainEqual({ step: 'text_capped', library_id: ids[0], legacy_release_id: BASE_DELETE + 1 });
    const { data, index } = await stored();
    expect(data[0].tracks[0].artist_credits[0]).toHaveLength(credit.length);
    expect(index[0].search_doc).toContain("'w100'");
  });
});
