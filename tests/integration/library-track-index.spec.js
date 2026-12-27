/**
 * BS#3752, BS#3753: the statements of `jobs/library-track-index` against the
 * `library`, `compilation_track_artist`, `album_metadata`, `library_track_data`
 * and `library_track_index` tables.
 *
 * Runs the REAL compiled statements (`jobs/library-track-index/dist/query.cjs`
 * and `write.cjs`) through `@wxyc/database`'s postgres-js driver. The unit suite
 * backs `db` with in-memory tables; only a real planner shows that the generated
 * SQL reads `legacy_release_id`, filters, orders and pages as intended, that the
 * upserts, deletes, row locks and `to_tsvector` run, and that a second run
 * leaves every row alone.
 *
 * The job walks the whole of `library`, so its counts and its deletes reach
 * every record in the database. It runs here against a schema of this spec's
 * own: copies of the five tables as the migrations left them, holding only the
 * rows seeded below.
 *
 * Rebuild after editing either file (`npm run build --workspace=@wxyc/library-track-index`).
 */

// The repo-wide `tests/__mocks__/drizzle-orm.ts` manual mock is auto-applied
// to every `drizzle-orm` require. The compiled bundle needs the real one.
jest.unmock('drizzle-orm');

const fs = require('fs');
const path = require('path');
const { getTestDb } = require('../utils/db');

/** The schema the migrations filled, which the copies are made from. */
const SHARED_SCHEMA = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const SCHEMA = `wxyc_test_lti_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
// `@wxyc/database` reads this as the bundles below load it. Jest gives each spec file its own `process.env`.
process.env.WXYC_SCHEMA_NAME = SCHEMA;

const distDir = path.join(__dirname, '..', '..', 'jobs', 'library-track-index', 'dist');
const { loadLegacyIdPage, askPins } = require(path.join(distDir, 'query.cjs'));
const { runWritePass, checkFloors, removals } = require(path.join(distDir, 'write.cjs'));
const { writeTrackRows } = require(path.join(distDir, 'query.cjs'));

/** A counting pass that passes both floors against the handful of rows a test stores. */
const HEALTHY = { pins: 100, pins_with_tracks: 100, pins_outside_cache: 0 };
/** Above every seeded and minted legacy id, so the cursor isolates this spec's rows. */
const BASE = 1_900_000_000;

/**
 * The statements the job's README gives an operator for removing a batch of pins, read from the README so that
 * the documented SQL is the tested SQL: every statement of its `sql` blocks that uses `removed_pins` or
 * `current_pins`, in order, the last three being those for pins already gone.
 */
const readmeStatements = () => {
  const readme = fs.readFileSync(path.join(distDir, '..', 'README.md'), 'utf8');
  const section = readme.split('\n## Removing a batch of pins on purpose\n')[1].split('\n## ')[0];
  return [...section.matchAll(/```sql\n([\s\S]*?)```/g)]
    .flatMap(([, block]) =>
      block
        .split('\n')
        .filter((line) => !line.trim().startsWith('\\'))
        .join('\n')
        .split(';')
    )
    .filter((statement) => /removed_pins|current_pins/.test(statement));
};

/** The tables that reference `library`, and the column each does it by. */
const CHILDREN = {
  compilation_track_artist: 'library_id',
  album_metadata: 'album_id',
  library_track_data: 'library_id',
  library_track_index: 'library_id',
};

beforeAll(async () => {
  const sql = getTestDb();
  await sql.unsafe(`CREATE SCHEMA "${SCHEMA}"`);
  // The writer folds with this function, in its own schema.
  const [{ definition }] = await sql.unsafe(
    `SELECT pg_get_functiondef('"${SHARED_SCHEMA}".fold_artist_name(text)'::regprocedure) AS definition`
  );
  await sql.unsafe(definition.replace(/FUNCTION \S+?\.fold_artist_name/, `FUNCTION "${SCHEMA}".fold_artist_name`));
  for (const table of ['library', ...Object.keys(CHILDREN)]) {
    await sql.unsafe(`CREATE TABLE "${SCHEMA}".${table} (LIKE "${SHARED_SCHEMA}".${table} INCLUDING ALL)`);
  }
  // LIKE copies no foreign keys, and the cascades are what clean up after a deleted record.
  for (const [table, column] of Object.entries(CHILDREN)) {
    await sql.unsafe(`
      ALTER TABLE "${SCHEMA}".${table}
      ADD FOREIGN KEY (${column}) REFERENCES "${SCHEMA}".library (id) ON DELETE CASCADE
    `);
  }
});

afterAll(async () => {
  await getTestDb().unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
});

describe('BS#3752 library-track-index id set (REAL statements, real PG)', () => {
  let sql;
  const rows = [];

  const seed = async (legacyReleaseId, discogsUnavailable = false) => {
    const [row] = await sql`
      INSERT INTO ${sql(SCHEMA)}.library
        (artist_id, genre_id, format_id, album_title, code_number, legacy_release_id, discogs_unavailable)
      VALUES (1, 11, 1, ${'b3752-track-index-' + legacyReleaseId}, 9999, ${legacyReleaseId}, ${discogsUnavailable})
      RETURNING id, legacy_release_id, discogs_unavailable
    `;
    rows.push(row);
    return row;
  };

  const pair = (legacyReleaseId) => rows.find((r) => r.legacy_release_id === legacyReleaseId);

  beforeAll(async () => {
    sql = getTestDb();
    // Inserted out of legacy id order, so library.id order differs from it.
    await seed(BASE + 3);
    await seed(BASE + 1);
    await seed(BASE + 2, true);
    await seed(BASE + 4);
  });

  afterAll(async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(rows.map((r) => r.id))}`;
  });

  it('returns every record with its flag, in legacy id order', async () => {
    expect(await loadLegacyIdPage(BASE, 1000)).toEqual([1, 2, 3, 4].map((n) => pair(BASE + n)));
  });

  it('pages by keyset: the limit holds and the cursor is exclusive', async () => {
    expect(await loadLegacyIdPage(BASE, 2)).toEqual([pair(BASE + 1), pair(BASE + 2)]);
    expect(await loadLegacyIdPage(BASE + 3, 2)).toEqual([pair(BASE + 4)]);
    expect(await loadLegacyIdPage(BASE + 4, 2)).toEqual([]);
  });

  it('starts at the lowest legacy id when there is no cursor', async () => {
    const [lowest] = await sql`
      SELECT id, legacy_release_id, discogs_unavailable FROM ${sql(SCHEMA)}.library
      ORDER BY legacy_release_id LIMIT 1
    `;
    expect(await loadLegacyIdPage(null, 1)).toEqual([lowest]);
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
    expect(first.rows.index[0].search_doc).toBe("'juana':4 'la':1 'molina':5 'paradoja':2");
  });

  it('writes nothing on the second run', async () => {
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

  // `he's` is the phrase `'he':* <-> 's':*` to the matcher.
  it.each([
    ['a track ending in he and the next starting with s', [['Is it he'], ['s Gone']], false],
    ['a title ending in he and its credit', [['Is it he', 's Club']], false],
    ['one credit and the next', [['eras', 'Sir He', 's Club']], false],
    ['an unclosed angle bracket', [['Make <Love to he'], ['s> Gone']], false],
    ['a title holding the word', [["He's Gone"]], true],
    ['a credit holding the word', [['eras', "He's a Juana Molina"]], true],
  ])('matches a phrase only inside one title or credit: %s', async (_name, tracks, found) => {
    pins = new Map([
      [
        BASE_WRITE + 1,
        {
          ...pin('eras'),
          tracks: tracks.map(([title, ...credits], i) => ({
            sequence: i + 1,
            position: `A${i + 1}`,
            title,
            artist_credits: credits,
          })),
        },
      ],
      [BASE_WRITE + 2, pin(null)],
    ]);

    await runWritePass(lookup, 500, log, HEALTHY);
    const [row] = await sql`
      SELECT search_doc @@ to_tsquery('simple', ${"'he''s':*"}) AS phrase, search_doc @@ 'he:*'::tsquery AS word,
             search_doc @@ 'xqzj:*'::tsquery AS gap
      FROM ${sql(SCHEMA)}.library_track_index WHERE library_id = ${tracked}
    `;

    expect(row).toEqual({ phrase: found, word: true, gap: false });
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

  it('reads for a removal on the connection that holds the record against deletion', async () => {
    const legacyReleaseId = BASE_DELETE + 2;
    pins.delete(legacyReleaseId);
    let run_;
    let settled = false;
    // A second connection locks `compilation_track_artist` as the second visit asks about the
    // record, so the run stops on the first read that judges the removal.
    await sql.begin(async (holder) => {
      const [{ pid }] = await holder`SELECT pg_backend_pid() AS pid`;
      let asked = 0;
      const lockAtSecondVisit = async (legacyIds) => {
        if (legacyIds.includes(legacyReleaseId) && ++asked === 2) {
          await holder`LOCK TABLE ${holder(SCHEMA)}.compilation_track_artist IN ACCESS EXCLUSIVE MODE`;
        }
        return answer(legacyIds);
      };
      run_ = run(HEALTHY, lockAtSecondVisit).finally(() => (settled = true));
      run_.catch(() => {});
      let waiting = [];
      while (waiting.length === 0 && !settled) {
        waiting = await sql`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks l
            WHERE l.pid = a.pid AND l.granted AND l.mode = 'RowShareLock'
              AND l.relation = ${`${SCHEMA}.library`}::regclass
          ) AS holds_records
          FROM pg_stat_activity a WHERE ${pid}::int = ANY (pg_blocking_pids(a.pid))
        `;
      }
      // Dropping `FOR KEY SHARE`, or reading outside the transaction, leaves the waiting backend without it.
      expect(waiting).toEqual([{ holds_records: true }]);
    });

    await expect(run_).resolves.toMatchObject({ deleted: 1 });
  });

  it('holds the deletes when the write pass sees pins the counting pass did not lose', async () => {
    const before = await stored();
    pins.clear();

    await expect(run()).rejects.toThrow(/count floor held 23 delete.*0 pins.*write pass.*previous 23/);
    expect(await stored()).toEqual(before);
  });

  it('deletes nothing when a late page fails', async () => {
    pins.delete(BASE_DELETE + 1);
    const failsLate = async (legacyIds) => {
      if (legacyIds.includes(BASE_DELETE + 3)) {
        throw new Error('socket hang up');
      }
      return answer(legacyIds);
    };

    // A page of two, so the third record is on a later page than the first.
    await expect(run(HEALTHY, failsLate, 2)).rejects.toThrow('socket hang up');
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

describe('BS#3755 library-track-index track sources (REAL statements, real PG)', () => {
  const BASE_SOURCE = BASE + 30_000;
  /** Pinned records nothing happens to, so three flagged records stay inside the count floor. */
  const BYSTANDERS = 60;
  let sql;
  let records;
  let pins;
  let lines;

  const pin = (title, over = {}) => ({
    discogs_release_id: 55,
    source: 'alex-l-2026',
    in_cache: true,
    tracks: [{ sequence: 1, position: 'A1', title, artist_credits: [] }],
    ...over,
  });
  const lookup = async (legacyIds) => legacyIds.map((id) => ({ legacy_release_id: id, pin: pins.get(id) ?? null }));
  const log = (level, step, message, extra) => lines.push({ step, ...extra });

  /** A run as the job makes it: the floors are decided from the pins the lookup gives for every record. */
  const run = () => {
    const all = [...pins.values()];
    return runWritePass(lookup, 500, log, {
      pins: all.length,
      pins_with_tracks: all.length,
      pins_outside_cache: all.filter((p) => !p.in_cache).length,
    });
  };

  const seed = async (n) => {
    const [row] = await sql`
      INSERT INTO ${sql(SCHEMA)}.library
        (artist_id, genre_id, format_id, album_title, code_number, legacy_release_id)
      VALUES (1, 11, 1, ${'b3755-track-index-' + n}, 9999, ${BASE_SOURCE + n})
      RETURNING id
    `;
    records.push(row.id);
    return row.id;
  };
  const pinRecord = (n, title, over) => pins.set(BASE_SOURCE + n, pin(title, over));
  const unpinRecord = (n) => pins.delete(BASE_SOURCE + n);

  const compile = async (libraryId, title, position = null, artist = 'Stereolab') => {
    await sql`
      INSERT INTO ${sql(SCHEMA)}.compilation_track_artist (library_id, artist_name, track_title, track_position)
      VALUES (${libraryId}, ${artist}, ${title}, ${position})
    `;
  };
  const uncompile = (libraryId) =>
    sql`DELETE FROM ${sql(SCHEMA)}.compilation_track_artist WHERE library_id = ${libraryId}`;
  const describeAlbum = async (libraryId, tracklist) => {
    await sql`
      INSERT INTO ${sql(SCHEMA)}.album_metadata (album_id, tracklist) VALUES (${libraryId}, ${sql.json(tracklist)})
      ON CONFLICT (album_id) DO UPDATE SET tracklist = excluded.tracklist
    `;
  };
  const undescribe = (libraryId) => sql`DELETE FROM ${sql(SCHEMA)}.album_metadata WHERE album_id = ${libraryId}`;
  const flag = (libraryId) => sql`UPDATE ${sql(SCHEMA)}.library SET discogs_unavailable = true WHERE id = ${libraryId}`;

  /** The record's row, or undefined; a data row with no index row, or the reverse, fails the test. */
  const row = async (libraryId) => {
    const [data] = await sql`
      SELECT source, source_batch, discogs_release_id, fingerprint,
             ARRAY(SELECT t->>'title' FROM jsonb_array_elements(tracks) AS t) AS titles
      FROM ${sql(SCHEMA)}.library_track_data WHERE library_id = ${libraryId}
    `;
    const [index] = await sql`
      SELECT search_doc::text AS search_doc FROM ${sql(SCHEMA)}.library_track_index WHERE library_id = ${libraryId}
    `;
    expect(Boolean(index)).toBe(Boolean(data));
    return data && { ...data, search_doc: index.search_doc };
  };
  const releases = async () => {
    const [{ n }] = await sql`
      SELECT count(*)::int AS n FROM ${sql(SCHEMA)}.library_track_data
      WHERE discogs_release_id IS NOT NULL AND library_id IN ${sql(records)}
    `;
    return n;
  };

  beforeAll(() => {
    sql = getTestDb();
  });

  beforeEach(async () => {
    records = [];
    pins = new Map();
    lines = [];
    for (let n = 101; n <= 100 + BYSTANDERS; n++) {
      await seed(n);
      pinRecord(n, 'Cybele');
    }
  });

  afterEach(async () => {
    // Cascades to compilation_track_artist, album_metadata and both track tables.
    await sql`DELETE FROM ${sql(SCHEMA)}.library WHERE id IN ${sql(records)}`;
  });

  it('gives a record compilation rows, then its pin, then album metadata, then nothing', async () => {
    const id = await seed(1);
    await compile(id, 'Cybele', 'A1');
    await compile(id, 'Cybele', 'A1', 'Cat Power');
    await compile(id, null);
    pinRecord(1, 'la paradoja');
    await describeAlbum(id, [{ title: 'Back, Baby', position: 'A1', duration: '3:30', artists: ['Jessica Pratt'] }]);

    await run();
    expect(await row(id)).toMatchObject({
      source: 'compilation',
      source_batch: null,
      discogs_release_id: 55,
      titles: ['Cybele'],
      search_doc: "'cat':5 'cybele':1 'power':6 'stereolab':3",
    });

    await uncompile(id);
    await run();
    expect(await row(id)).toMatchObject({ source: 'override', source_batch: 'alex-l-2026', titles: ['la paradoja'] });

    unpinRecord(1);
    expect(await run()).toMatchObject({ written: 1, deleted: 0, held: 0 });
    expect(await row(id)).toMatchObject({
      source: 'album_metadata',
      source_batch: null,
      discogs_release_id: null,
      titles: ['Back, Baby'],
      search_doc: "'baby':2 'back':1 'jessica':4 'pratt':5",
    });

    await undescribe(id);
    expect(await run()).toMatchObject({ deleted: 1, held: 0 });
    expect(await row(id)).toBeUndefined();
  });

  it('carries a changed tracklist to the index, and reads a malformed one as none', async () => {
    const id = await seed(1);
    await describeAlbum(id, [{ title: 'eras' }]);
    await run();

    await describeAlbum(id, [null, 'eras', 7, { title: ' ' }, { title: 'Cybele', artists: 'Stereolab' }]);
    expect(await run()).toMatchObject({ written: 1 });
    expect(await row(id)).toMatchObject({ titles: ['Cybele'], search_doc: "'cybele':1" });

    for (const unusable of [{ title: 'eras' }, 'eras', [], null]) {
      await describeAlbum(id, [{ title: 'eras' }]);
      await run();
      await describeAlbum(id, unusable);
      expect(await run()).toMatchObject({ deleted: 1 });
      expect(await row(id)).toBeUndefined();
    }
  });

  it('deletes an album metadata row when the record gains a pin outside the cache', async () => {
    const id = await seed(1);
    await describeAlbum(id, [{ title: 'eras' }]);
    await run();

    pinRecord(1, 'la paradoja', { in_cache: false, tracks: [] });

    expect(await run()).toMatchObject({ deleted: 1, held: 0 });
    expect(await row(id)).toBeUndefined();
  });

  it('carries a compilation edit to the index, and nothing on an unchanged run', async () => {
    const id = await seed(1);
    await compile(id, 'Cybele', 'A1');
    await run();
    const before = await row(id);

    await compile(id, 'eras', 'A2');
    expect(await run()).toMatchObject({ written: 1 });
    const after = await row(id);
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.titles).toEqual(['Cybele', 'eras']);

    expect(await run()).toMatchObject({ written: 0, data_only: 0, deleted: 0 });
  });

  it('removes both rows when the compilation rows go and nothing else is left', async () => {
    const id = await seed(1);
    await compile(id, 'Cybele');
    await run();
    expect(await row(id)).toBeDefined();

    await uncompile(id);

    expect(await run()).toMatchObject({ deleted: 1, held: 0 });
    expect(await row(id)).toBeUndefined();
  });

  it('drops the Discogs rows of a newly flagged record and keeps its compilation rows', async () => {
    const override = await seed(1);
    const empty = await seed(2);
    const compilation = await seed(3);
    const album = await seed(4);
    pinRecord(1, 'la paradoja');
    pinRecord(2, 'eras', { tracks: [] });
    pinRecord(3, 'la paradoja');
    await compile(compilation, 'Cybele');
    await describeAlbum(album, [{ title: 'eras' }]);
    await run();

    for (const [id, n] of [
      [override, 1],
      [empty, 2],
      [compilation, 3],
      [album, 4],
    ]) {
      await flag(id);
      unpinRecord(n);
    }

    expect(await run()).toMatchObject({ deleted: 3, held: 0 });
    expect([await row(override), await row(empty), await row(album)]).toEqual([undefined, undefined, undefined]);
    expect(await row(compilation)).toMatchObject({ source: 'compilation', discogs_release_id: null });
  });

  it('keeps the release baseline through a damaged night and the night after', async () => {
    const compiled = await seed(1);
    const emptied = await seed(2);
    const pinned = await seed(3);
    for (const [n, id] of [
      [1, compiled],
      [2, emptied],
    ]) {
      pinRecord(n, 'la paradoja');
      await compile(id, 'Cybele');
    }
    pinRecord(3, 'eras');
    const described = await seed(4);
    for (const id of [pinned, described]) {
      await describeAlbum(id, [{ title: 'Back, Baby' }]);
    }
    await run();
    const baseline = await releases();
    // The album metadata row names no release.
    expect(baseline).toBe(3 + BYSTANDERS);

    await uncompile(emptied);
    for (const n of [1, 2, 3, 101, 102]) {
      unpinRecord(n);
    }

    for (const night of [1, 2]) {
      lines = [];
      await expect(run()).rejects.toThrow(/count floor held 5 delete/);
      expect([night, await releases()]).toEqual([night, baseline]);
      expect(lines.filter((l) => l.step === 'kept' && l.reason === 'no_pin')).toHaveLength(5);
      expect(await row(compiled)).toMatchObject({ source: 'compilation', discogs_release_id: 55 });
      expect(await row(emptied)).toMatchObject({ source: 'override', discogs_release_id: 55, titles: [] });
      expect(await row(pinned)).toMatchObject({ source: 'override', titles: ['eras'] });
      expect(await row(described)).toMatchObject({ source: 'album_metadata', titles: ['Back, Baby'] });
    }
  });

  it('keeps the release when the pin leaves the cache, with or without compilation rows', async () => {
    const compiled = await seed(1);
    const emptied = await seed(2);
    for (const [n, id] of [
      [1, compiled],
      [2, emptied],
    ]) {
      pinRecord(n, 'la paradoja');
      await compile(id, 'Cybele');
    }
    await run();

    await uncompile(emptied);
    pinRecord(1, 'la paradoja', { in_cache: false, tracks: [] });
    pinRecord(2, 'la paradoja', { in_cache: false, tracks: [] });
    await run();

    expect(await row(compiled)).toMatchObject({ source: 'compilation', discogs_release_id: 55 });
    expect(await row(emptied)).toMatchObject({ source: 'override', discogs_release_id: 55, titles: [] });
  });

  it('removes a batch of pins above the count floor by the steps in the README', async () => {
    const BATCH = 'example-batch-2026';
    const inBatch = (n, title, over) => pinRecord(n, title, { source: BATCH, ...over });
    const deleted = await seed(1);
    const compiled = await seed(2);
    const described = await seed(3);
    const repinned = await seed(4);
    const moved = await seed(5);
    const emptied = await seed(6);
    for (const n of [1, 2, 3, 4, 5, 6]) {
      inBatch(n, 'la paradoja');
    }
    await compile(compiled, 'Cybele');
    await compile(emptied, 'Cybele');
    await describeAlbum(described, [{ title: 'Back, Baby' }]);
    await run();

    // Since the last run one pin of the batch moved to another release, and one record's compilation rows went.
    inBatch(5, 'eras', { discogs_release_id: 66 });
    await uncompile(emptied);
    // Step 1, the saved list, and step 2, its removal from LML.
    const saved = [...pins].filter(([, p]) => p.source === BATCH);
    for (const [legacyReleaseId] of saved) {
      pins.delete(legacyReleaseId);
    }
    // One record of the list is pinned again, under another batch.
    pinRecord(4, 'la paradoja', { source: 'md-user-1' });

    await expect(run()).rejects.toThrow(/count floor held 5 delete/);

    const stored = async () =>
      new Map(
        (
          await sql`
            SELECT d.library_id, d.xmin::text || ':' || i.xmin::text AS xmin
            FROM ${sql(SCHEMA)}.library_track_data d
            JOIN ${sql(SCHEMA)}.library_track_index i USING (library_id)
            WHERE d.library_id IN ${sql(records)}
          `
        ).map((r) => [r.library_id, r.xmin])
      );
    const changed = (before, after) => records.filter((id) => before.get(id) !== after.get(id));
    const before = await stored();

    // Steps 3 to 5, on one connection as the README has them in one session.
    const [create, scope, update, leftover] = readmeStatements().map((statement) =>
      statement.replaceAll('wxyc_schema.', `"${SCHEMA}".`).replaceAll(":'batch'", `'${BATCH}'`)
    );
    let scoped;
    let updated;
    let others;
    await sql.begin(async (tx) => {
      await tx.unsafe(create);
      for (const [legacy_release_id, { discogs_release_id }] of saved) {
        await tx`INSERT INTO removed_pins ${tx({ legacy_release_id, discogs_release_id })}`;
      }
      scoped = await tx.unsafe(scope);
      updated = (await tx.unsafe(update)).count;
      others = await tx.unsafe(leftover);
      await tx`DROP TABLE removed_pins`;
    });

    expect([...scoped]).toEqual([
      { source: 'compilation', source_batch: null, count: 1 },
      { source: 'override', source_batch: BATCH, count: 2 },
      { source: 'override', source_batch: null, count: 1 },
    ]);
    expect(updated).toBe(4);
    const afterUpdate = await stored();
    expect(changed(before, afterUpdate).filter((id) => ![deleted, compiled, described, emptied].includes(id))).toEqual(
      []
    );
    // Listed records whose row still names a release: the one on an older release, and the re-pinned one.
    expect([...others]).toEqual([{ count: 2 }]);

    // The dry run's `removed_pins`: the `override` rows of step 3 and the older release, not the re-pinned one.
    const all = [...pins.values()];
    expect(await removals(await askPins(lookup, await loadLegacyIdPage(BASE_SOURCE, 1000)))).toMatchObject({
      removed_pins: 3 + 1,
    });
    expect(await checkFloors({ pins: all.length, pins_with_tracks: all.length, pins_outside_cache: 0 })).toMatchObject({
      pass_floor_holds: true,
      count_floor_holds: true,
      deletes_allowed: true,
    });

    expect(await run()).toMatchObject({ deleted: 3, written: 1, held: 0 });
    expect([await row(deleted), await row(moved), await row(emptied)]).toEqual([undefined, undefined, undefined]);
    expect(await row(compiled)).toMatchObject({ source: 'compilation', discogs_release_id: null, titles: ['Cybele'] });
    expect(await row(described)).toMatchObject({ source: 'album_metadata', titles: ['Back, Baby'] });
    expect(await row(repinned)).toMatchObject({ source_batch: 'md-user-1', discogs_release_id: 55 });
    // Only the records the run had to judge were written: not the re-pinned one, and no bystander.
    expect(changed(afterUpdate, await stored())).toEqual([deleted, described, moved, emptied]);

    // Undo: the pins go back under the same batch, and the next run rebuilds the rows.
    for (const [legacyReleaseId, p] of saved.filter(([id]) => id !== BASE_SOURCE + 4)) {
      pins.set(legacyReleaseId, p);
    }
    await run();
    for (const id of [deleted, described, moved, emptied]) {
      expect(await row(id)).toMatchObject({ source: 'override', source_batch: BATCH });
    }
    expect(await row(compiled)).toMatchObject({ source: 'compilation', discogs_release_id: 55 });
  });

  it('rebuilds the list for a batch whose pins are already gone, by the README', async () => {
    const BATCH = 'example-batch-2026';
    const deleted = await seed(1);
    const compiled = await seed(2);
    const otherBatch = await seed(3);
    const stillPinned = await seed(4);
    const alsoDeleted = await seed(5);
    const neverPinned = await seed(6);
    for (const n of [1, 2, 5]) {
      pinRecord(n, 'la paradoja', { source: BATCH });
    }
    pinRecord(3, 'eras', { source: 'other-batch' });
    pinRecord(4, 'eras', { source: 'other-batch' });
    for (const id of [compiled, stillPinned, neverPinned]) {
      await compile(id, 'Cybele');
    }
    await run();
    for (const n of [1, 2, 3, 5]) {
      unpinRecord(n);
    }
    await expect(run()).rejects.toThrow(/count floor held/);

    const [create, , , , createCurrent, rebuild, batchless] = readmeStatements().map((statement) =>
      statement.replaceAll('wxyc_schema.', `"${SCHEMA}".`).replaceAll(":'batch'", `'${BATCH}'`)
    );
    let listed;
    let unbatched;
    await sql.begin(async (tx) => {
      await tx.unsafe(create);
      await tx.unsafe(createCurrent);
      for (const legacyReleaseId of pins.keys()) {
        await tx`INSERT INTO current_pins VALUES (${legacyReleaseId})`;
      }
      await tx.unsafe(rebuild);
      listed = await tx`SELECT legacy_release_id, discogs_release_id, source FROM removed_pins ORDER BY 1`;
      unbatched = await tx.unsafe(batchless);
      await tx`DROP TABLE removed_pins, current_pins`;
    });

    // The batch's rows and the unpinned batchless one; not the other batch's, the still pinned or the never pinned.
    const found = (n, source) => ({ legacy_release_id: BASE_SOURCE + n, discogs_release_id: 55, source });
    expect([...listed]).toEqual([found(1, BATCH), found(2, null), found(5, BATCH)]);
    // The one the operator is asked to judge.
    expect([...unbatched]).toEqual([{ legacy_release_id: BASE_SOURCE + 2, discogs_release_id: 55 }]);
    // The refused run left both unlisted and listed rows in place.
    expect(await row(otherBatch)).toBeDefined();
    expect([await row(deleted), await row(alsoDeleted)]).not.toContain(undefined);
  });
});
