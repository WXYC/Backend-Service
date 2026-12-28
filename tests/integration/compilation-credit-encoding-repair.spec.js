/**
 * The compilation credit encoding repair against a real Postgres: the dry run that writes nothing, the guarded execute,
 * and the unique indexes it must never trip.
 *
 * Runs the REAL shipped `runRepair` and `applyPlan` from `jobs/compilation-credit-encoding-repair/dist/run.cjs` (CI's
 * Build step produces it; locally, `npm run build --workspace=@wxyc/compilation-credit-encoding-repair` first). The
 * module imports nothing at runtime beyond its own siblings: it takes the postgres.js handle this spec passes it.
 *
 * The job reads the whole table, so each test runs in a throwaway schema whose table is a `LIKE ... INCLUDING ALL` copy
 * of the real one. That copies both unique indexes and leaves out the foreign keys and triggers.
 */

const path = require('path');
const { getTestDb } = require('../utils/db');

const { runRepair, applyPlan } = require(
  path.join(__dirname, '..', '..', 'jobs', 'compilation-credit-encoding-repair', 'dist', 'run.cjs')
);

const SOURCE = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const PROBE = 'cta_encoding_repair_probe';

describe('compilation credit encoding repair (real PG)', () => {
  let sql;
  let manifest;
  const log = () => {};

  const seed = async (libraryId, artist, title, position = null) => {
    const [inserted] = await sql`
      INSERT INTO ${sql(PROBE)}.compilation_track_artist (library_id, artist_name, track_title, track_position)
      VALUES (${libraryId}, ${artist}, ${title}, ${position})
      RETURNING id
    `;
    return inserted.id;
  };

  const rows = async () =>
    [
      ...(await sql`
        SELECT id, library_id, artist_name, track_title, track_position
          FROM ${sql(PROBE)}.compilation_track_artist ORDER BY id
      `),
    ].map((r) => ({ ...r }));

  /** One row of each kind, plus the correct text that must survive. */
  const seedShelf = async () => ({
    cleanTwin: await seed(1, 'Nilüfer Yanya', 'Eternità', '1'),
    damagedTwin: await seed(1, 'NilÃ¼fer Yanya', 'EternitÃ\u00a0', '1'),
    keptElsewhere: await seed(1, 'Hermanos Gutiérrez', 'El Sol', '2'),
    collides: await seed(1, 'Hermanos GutiÃ©rrez', 'El Sol', '3'),
    onlyCopy: await seed(2, 'CsillagrablÃ³k', 'la paradoja', '4'),
    titleless: await seed(2, 'Nilüfer Yanya', null),
    damagedTitleless: await seed(2, 'NilÃ¼fer Yanya', null),
    ame: await seed(3, 'Âme', 'Insomnia (Âme Remix)'),
    claudia: await seed(3, 'Cláudia Franco', 'Back, Baby'),
    // Correct, and byte-for-byte a reversal as well: left for a person.
    zoe: await seed(3, 'ZOË’S KITCHEN', 'la paradoja'),
  });

  const dryRun = () => runRepair(sql, { schema: PROBE, log, writeManifest: (text) => (manifest = text) });
  const execute = (deletes, updates) =>
    runRepair(sql, {
      schema: PROBE,
      log,
      writeManifest: (text) => (manifest = text),
      execute: { deletes, updates },
    });

  beforeAll(() => {
    sql = getTestDb();
  });

  beforeEach(async () => {
    manifest = undefined;
    await sql`DROP SCHEMA IF EXISTS ${sql(PROBE)} CASCADE`;
    await sql`CREATE SCHEMA ${sql(PROBE)}`;
    await sql`
      CREATE TABLE ${sql(PROBE)}.compilation_track_artist
        (LIKE ${sql(SOURCE)}.compilation_track_artist INCLUDING ALL)
    `;
  });

  afterAll(async () => {
    await sql`DROP SCHEMA IF EXISTS ${sql(PROBE)} CASCADE`;
  });

  test('a dry run classifies the damaged rows, writes the manifest and changes nothing', async () => {
    const ids = await seedShelf();
    const before = await rows();

    const result = await dryRun();

    expect(result.status).toBe('dry-run');
    expect(result.counts).toEqual({
      delete: 2,
      update: 1,
      update_would_collide: 1,
      needs_review: 1,
      unrepairable: 1,
      deletes: 3,
      updates: 1,
    });
    const lines = manifest.trim().split('\n').map(JSON.parse);
    expect(lines.map((l) => [l.id, l.action])).toEqual([
      [ids.damagedTwin, 'delete'],
      [ids.collides, 'update_would_collide'],
      [ids.onlyCopy, 'update'],
      [ids.damagedTitleless, 'delete'],
      [ids.ame, 'unrepairable'],
      [ids.zoe, 'needs_review'],
    ]);
    expect(await rows()).toEqual(before);
  });

  test('execute applies exactly the dry run, leaves correct text alone, and a second run finds nothing to do', async () => {
    const ids = await seedShelf();
    const before = await rows();

    const result = await execute(3, 1);

    expect(result.status).toBe('applied');
    expect(result.applied).toEqual({ deleted: 3, updated: 1, skippedDeletes: 0, skippedUpdates: 0 });
    const gone = [ids.damagedTwin, ids.collides, ids.damagedTitleless];
    expect(await rows()).toEqual(
      before
        .filter((r) => !gone.includes(r.id))
        .map((r) => (r.id === ids.onlyCopy ? { ...r, artist_name: 'Csillagrablók' } : r))
    );

    const rerun = await execute(0, 0);

    expect(rerun.status).toBe('applied');
    expect(rerun.counts).toMatchObject({ deletes: 0, updates: 0, unrepairable: 1 });
  });

  test('text damaged twice is left alone, and execute still does exactly what the dry run showed', async () => {
    const once = await seed(1, 'WaÅ‚Ä™sa', null);
    const twice = await seed(1, 'WaÃ…â€šÃ„â„¢sa', null);
    const before = await rows();
    const { counts } = await dryRun();

    expect(counts).toMatchObject({ deletes: 0, updates: 1, unrepairable: 1 });

    const result = await execute(counts.deletes, counts.updates);

    expect(result.applied).toEqual({ deleted: 0, updated: 1, skippedDeletes: 0, skippedUpdates: 0 });
    expect(await rows()).toEqual(before.map((r) => (r.id === once ? { ...r, artist_name: 'Wałęsa' } : r)));
    expect(result.plan.map((p) => [p.row.id, p.action])).toEqual([
      [once, 'update'],
      [twice, 'unrepairable'],
    ]);
  });

  test('a failure after the updates leaves every row as it was, with the manifest already saved', async () => {
    await seedShelf();
    const before = await rows();
    await sql`
      CREATE FUNCTION ${sql(PROBE)}.refuse_delete() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'delete refused'; END $$
    `;
    await sql`
      CREATE TRIGGER refuse_delete BEFORE DELETE ON ${sql(PROBE)}.compilation_track_artist
      FOR EACH ROW EXECUTE FUNCTION ${sql(PROBE)}.refuse_delete()
    `;

    await expect(execute(3, 1)).rejects.toThrow('delete refused');

    expect(manifest).toBeDefined();
    expect(await rows()).toEqual(before);
  });

  test.each([
    ['fewer deletes than planned', 2, 1],
    ['more deletes than planned', 4, 1],
    ['another update count', 3, 0],
  ])('refuses to write when the reviewed counts name %s', async (_label, deletes, updates) => {
    await seedShelf();
    const before = await rows();

    const result = await execute(deletes, updates);

    expect(result.status).toBe('refused');
    expect(manifest).toBeUndefined();
    expect(await rows()).toEqual(before);
  });

  test('writes nothing when the manifest cannot be saved', async () => {
    await seedShelf();
    const before = await rows();

    await expect(
      runRepair(sql, {
        schema: PROBE,
        log,
        execute: { deletes: 3, updates: 1 },
        writeManifest: () => {
          throw new Error('disk full');
        },
      })
    ).rejects.toThrow('disk full');

    expect(await rows()).toEqual(before);
  });

  test('skips and counts rows that changed after they were read', async () => {
    const ids = await seedShelf();
    const { plan } = await dryRun();
    const table = sql`${sql(PROBE)}.compilation_track_artist`;
    // The damaged row was edited, the twin of another went away, and a row took the key the update wanted.
    await sql`UPDATE ${table} SET track_position = '9' WHERE id = ${ids.damagedTwin}`;
    await sql`DELETE FROM ${table} WHERE id = ${ids.titleless}`;
    await seed(2, 'Csillagrablók', 'la paradoja', '8');
    const before = await rows();

    const applied = await applyPlan(sql, PROBE, plan);

    expect(applied).toEqual({ deleted: 1, updated: 0, skippedDeletes: 2, skippedUpdates: 1 });
    expect(await rows()).toEqual(before.filter((r) => r.id !== ids.collides));
  });
});
