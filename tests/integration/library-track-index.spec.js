/**
 * BS#3752, BS#3753: the statements of `jobs/library-track-index` against the
 * live `library`, `library_track_data` and `library_track_index` tables.
 *
 * Runs the REAL compiled statements (`jobs/library-track-index/dist/query.cjs`
 * and `write.cjs`) through `@wxyc/database`'s postgres-js driver. The unit suite
 * backs `db` with in-memory tables; only a real planner shows that the generated
 * SQL reads `legacy_release_id`, filters, orders and pages as intended, that the
 * upserts and `to_tsvector` run, and that a second run leaves every row alone.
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
    first = { counts: await runWritePass(lookup, 500, log), rows: await snapshot([tracked, empty]) };
    second = { counts: await runWritePass(lookup, 500, log), rows: await snapshot([tracked, empty]) };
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
    expect(second.counts).toEqual({ written: 0, data_only: 0, unchanged: 2, kept: 0 });
    expect(second.rows).toEqual(first.rows);
  });

  it('updates only library_track_data when the batch moves, and keeps a row LML returns nothing for', async () => {
    pins = new Map([[BASE_WRITE + 1, { ...pin('la paradoja', ['Juana Molina']), source: 'md-user-1' }]]);

    const counts = await runWritePass(lookup, 500, log);
    const rows = await snapshot([tracked, empty]);

    expect(counts).toMatchObject({ written: 0, data_only: 1 });
    expect(rows.data[0]).toMatchObject({ source_batch: 'md-user-1' });
    expect(rows.data[1]).toEqual(second.rows.data[1]);
    expect(rows.index).toEqual(second.rows.index);
  });

  it('writes both rows again for a data row with no index row', async () => {
    await sql`DELETE FROM ${sql(SCHEMA)}.library_track_index WHERE library_id = ${tracked}`;

    const counts = await runWritePass(lookup, 500, log);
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
