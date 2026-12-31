/**
 * The catalog label fill (BS#2672) against a real Postgres: the dry run that writes nothing, the gated execute, undo,
 * and what the job's locks let through.
 *
 * Runs the REAL shipped `runApply` and `runUndo` from `jobs/library-label-backfill/dist/run.cjs` (CI's Build step
 * produces it; locally, `npm run build --workspace=@wxyc/library-label-backfill` first). Each run is held to the
 * checksums of this spec's own small files and to its own expected share.
 *
 * Each test runs in a throwaway schema of `LIKE ... INCLUDING ALL` copies. `LIKE` leaves out foreign keys, so the ones
 * the job's locks and undo depend on are added back here.
 */

// The repo-wide `tests/__mocks__/drizzle-orm.ts` manual mock is auto-applied to every `drizzle-orm` require. The
// compiled bundle needs the real one. Hoisted above the requires by babel-plugin-jest-hoist.
jest.unmock('drizzle-orm');

const path = require('path');
const { getTestDb } = require('../utils/db');

const { runApply, runUndo, parseFiles, parseUndoManifest } = require(
  path.join(__dirname, '..', '..', 'jobs', 'library-label-backfill', 'dist', 'run.cjs')
);

const SOURCE = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
const PROBE = 'library_label_backfill_probe';
/** The advisory lock a test trigger makes the job wait on while it holds its row locks. */
const HOLD_KEY = 2672;

const ARTISTS = ['Juana Molina', 'Jessica Pratt', 'Duke Ellington & John Coltrane', 'Stereolab', 'Cat Power'];
const RECORDS = {
  doga: { legacy: 10, artist: 0, title: 'DOGA', label: 'Sonamos' },
  pratt: { legacy: 20, artist: 1, title: 'On Your Own Love Again', label: 'DRAG CITY' },
  duke: { legacy: 30, artist: 2, title: 'Duke Ellington & John Coltrane', label: 'Impulse Records' },
  labelled: { legacy: 40, artist: 3, title: 'Aluminum Tunes', label: 'Duophonic', stored: 'Duophonic' },
  unsupported: {
    legacy: 60,
    artist: 4,
    title: 'Moon Pix',
    label: 'Matador',
    rowTitle: 'What Would the Community Think',
  },
};
/** 4 of the 5 records found pass: three to fill and one already labelled. */
const SHARE = 80;

describe('library label backfill (real PG)', () => {
  let sql;
  let manifest;
  let ids;
  let dragCity;
  const log = () => {};
  const table = (name) => sql`${sql(PROBE)}.${sql(name)}`;

  const insertRecord = async (artistIds, { legacy, artist, title, stored = null }) => {
    const [row] = await sql`
      INSERT INTO ${table('library')} (artist_id, genre_id, format_id, album_title, code_number, label, legacy_release_id)
      VALUES (${artistIds[artist]}, 11, 1, ${title}, 1, ${stored}, ${legacy})
      RETURNING id
    `;
    return row.id;
  };

  const seed = async (records = RECORDS) => {
    const artistIds = [];
    for (const name of ARTISTS) {
      const [row] = await sql`
        INSERT INTO ${table('artists')} (artist_name, alphabetical_name, code_letters)
        VALUES (${name}, ${name}, 'ZZ') RETURNING id
      `;
      artistIds.push(row.id);
    }
    const [label] = await sql`INSERT INTO ${table('labels')} (label_name) VALUES ('Drag City') RETURNING id`;
    dragCity = label.id;
    ids = {};
    for (const [key, record] of Object.entries(records)) {
      ids[key] = await insertRecord(artistIds, record);
    }
    return artistIds;
  };

  const files = (records = RECORDS) => {
    const listed = Object.values(records);
    const mapping = [
      'legacy_release_id\tlabel_name\tcompany_id\tcompany_ids\trotation_rows',
      ...listed.map((r) => `${r.legacy}\t${r.label}\t1\t1\t1`),
      // One id with no record, and one in the range the Backend mints.
      '70\tSonamos\t1\t1\t1',
      '1000001\tSonamos\t1\t1\t1',
    ];
    const evidence = [
      'legacy_release_id\trotation_release_id\tartist_name\talbum_title',
      ...listed.map((r, i) => `${r.legacy}\t${i + 1}\t${ARTISTS[r.artist]}\t${r.rowTitle ?? r.title}`),
    ];
    const bytes = (lines) => Buffer.from(`${lines.join('\n')}\n`);
    return parseFiles(bytes(mapping), bytes(evidence));
  };

  const run = (execute, over = {}) => {
    const parsed = over.files ?? files();
    return runApply(sql, {
      schema: PROBE,
      execute,
      log,
      files: parsed,
      expected: { ...parsed.checksums, sharePercent: SHARE },
      writeManifest: (text) => (manifest = text),
      ...over,
    });
  };

  const undo = (execute) => runUndo(sql, { schema: PROBE, execute, log, manifest: parseUndoManifest(manifest) });

  const labelNames = async () =>
    [...(await sql`SELECT label_name FROM ${table('labels')} ORDER BY label_name`)].map((r) => r.label_name);

  /** Each seeded record's label text and the name of the row it points at. */
  const labelsByRecord = async () => {
    const rows = await sql`
      SELECT l.id, l.label, x.label_name
        FROM ${table('library')} l LEFT JOIN ${table('labels')} x ON x.id = l.label_id
    `;
    return Object.fromEntries(
      Object.entries(ids).map(([key, id]) => {
        const row = rows.find((r) => r.id === id);
        return [key, [row.label, row.label_name]];
      })
    );
  };

  const UNFILLED = {
    doga: [null, null],
    pratt: [null, null],
    duke: [null, null],
    labelled: ['Duophonic', null],
    unsupported: [null, null],
  };
  const FILLED = {
    ...UNFILLED,
    doga: ['Sonamos', 'Sonamos'],
    pratt: ['Drag City', 'Drag City'],
    duke: ['Impulse Records', 'Impulse Records'],
  };

  const expectUntouched = async () => {
    expect(await labelsByRecord()).toEqual(UNFILLED);
    expect(await labelNames()).toEqual(['Drag City']);
  };

  /** Run `body` while the job sits inside its first `library` update, holding its row locks. */
  const whileJobHoldsLocks = async (body) => {
    await sql.unsafe(`
      CREATE FUNCTION ${PROBE}.wait_for_test() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN PERFORM pg_advisory_xact_lock(${HOLD_KEY}); RETURN NULL; END $$;
      CREATE TRIGGER wait_for_test BEFORE UPDATE ON ${PROBE}.library
      FOR EACH STATEMENT EXECUTE FUNCTION ${PROBE}.wait_for_test();
    `);
    let running;
    await sql.begin(async (holder) => {
      await holder`SELECT pg_advisory_xact_lock(${HOLD_KEY})`;
      running = run(true);
      await waitFor(sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = ${HOLD_KEY} AND NOT granted`);
      await body();
    });
    return running;
  };

  const waitFor = async (query) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await sql`SELECT EXISTS (${query}) AS found`)[0].found) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('the job never reached the wait');
  };

  beforeAll(() => {
    sql = getTestDb();
  });

  beforeEach(async () => {
    manifest = undefined;
    await sql`DROP SCHEMA IF EXISTS ${sql(PROBE)} CASCADE`;
    await sql`CREATE SCHEMA ${sql(PROBE)}`;
    for (const name of ['artists', 'labels', 'library', 'rotation', 'flowsheet', 'intake_items']) {
      await sql`CREATE TABLE ${table(name)} (LIKE ${sql(SOURCE)}.${sql(name)} INCLUDING ALL)`;
    }
    await sql.unsafe(`
      CREATE SEQUENCE ${PROBE}.labels_id_seq OWNED BY ${PROBE}.labels.id;
      ALTER TABLE ${PROBE}.labels ALTER COLUMN id SET DEFAULT nextval('${PROBE}.labels_id_seq');
      ALTER TABLE ${PROBE}.library ADD FOREIGN KEY (label_id) REFERENCES ${PROBE}.labels (id);
      ALTER TABLE ${PROBE}.rotation ADD FOREIGN KEY (label_id) REFERENCES ${PROBE}.labels (id);
      ALTER TABLE ${PROBE}.rotation ADD FOREIGN KEY (album_id) REFERENCES ${PROBE}.library (id);
      ALTER TABLE ${PROBE}.flowsheet ADD FOREIGN KEY (label_id) REFERENCES ${PROBE}.labels (id);
      ALTER TABLE ${PROBE}.flowsheet ADD FOREIGN KEY (album_id) REFERENCES ${PROBE}.library (id);
      ALTER TABLE ${PROBE}.intake_items ADD FOREIGN KEY (label_id) REFERENCES ${PROBE}.labels (id);
    `);
  });

  afterAll(async () => {
    await sql`DROP SCHEMA IF EXISTS ${sql(PROBE)} CASCADE`;
  });

  test('a dry run writes the manifest and changes nothing', async () => {
    await seed();

    const result = await run(false);

    expect(result.status).toBe('dry-run');
    expect(result.counts).toMatchObject({
      listed: 7,
      found: 5,
      missing: 1,
      backendRange: 1,
      labelled: 1,
      failedRule: 1,
      passing: 4,
      planned: 3,
    });
    expect(manifest.trim().split('\n').map(JSON.parse)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'header', mode: 'dry-run', labels: 2, library: 3 }),
        { type: 'label', id: null, name: 'Sonamos' },
        { type: 'library', id: ids.pratt, legacy_release_id: 20, label: 'Drag City', label_id: dragCity },
      ])
    );
    await expectUntouched();
  });

  test('execute fills what passes, keeps existing labels, and a second run writes nothing', async () => {
    await seed();

    const result = await run(true);

    expect(result).toMatchObject({ status: 'applied', written: 3, createdLabels: 2 });
    expect(await labelsByRecord()).toEqual(FILLED);
    expect(await labelNames()).toEqual(['Drag City', 'Impulse Records', 'Sonamos']);

    // A second run must not touch `library`: even an UPDATE of no rows would move the catalog watermark.
    await sql.unsafe(`
      CREATE FUNCTION ${PROBE}.no_update() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'library updated'; END $$;
      CREATE TRIGGER no_update BEFORE UPDATE ON ${PROBE}.library FOR EACH STATEMENT EXECUTE FUNCTION ${PROBE}.no_update();
    `);

    const second = await run(true);

    expect(second).toMatchObject({ status: 'applied', written: 0, createdLabels: 0, failures: [] });
    expect(await labelsByRecord()).toEqual(FILLED);
  });

  test('fills records whose labels all exist, creating none', async () => {
    await seed();
    await sql`INSERT INTO ${table('labels')} (label_name) VALUES ('Sonamos'), ('Impulse Records')`;

    const result = await run(true);

    expect(result).toMatchObject({ status: 'applied', written: 3, createdLabels: 0 });
    expect(await labelsByRecord()).toEqual(FILLED);
  });

  test('a record in active rotation under another label stays blank, and a killed row holds nothing back', async () => {
    await seed();
    await sql`
      INSERT INTO ${table('rotation')} (album_id, rotation_bin, record_label, kill_date) VALUES
        (${ids.doga}, 'H', 'Crammed Discs', CURRENT_DATE + 7),
        (${ids.pratt}, 'H', 'Mexican Summer', CURRENT_DATE - 7),
        (${ids.duke}, 'M', 'IMPULSE RECORDS', NULL)
    `;

    const result = await run(true);

    expect(result.counts).toMatchObject({ rotationHeld: 1, planned: 2 });
    expect(await labelsByRecord()).toEqual({ ...FILLED, doga: [null, null] });
  });

  test('refuses an empty plan on a catalog that is not already filled', async () => {
    await seed();
    // Every record that passes is named "none", so the share holds while nothing is planned or labelled.
    const unnamed = Object.fromEntries(
      Object.entries(RECORDS).map(([key, record]) => [key, { ...record, label: 'none' }])
    );

    const result = await run(true, { files: files(unnamed) });

    expect(result.status).toBe('refused');
    expect(result.failures).toEqual([expect.stringContaining('the plan is empty')]);
    expect(manifest).toBeUndefined();
    await expectUntouched();
  });

  test.each([
    ['a file differs from the recorded checksum', { mappingSha256: 'another' }],
    ['a constant is not recorded', { evidenceSha256: null }],
  ])('writes nothing when %s', async (_case, over) => {
    await seed();

    const result = await run(true, { expected: { ...files().checksums, sharePercent: SHARE, ...over } });

    expect(result.status).toBe('refused');
    expect(manifest).toBeUndefined();
    await expectUntouched();
  });

  test('writes nothing when the manifest cannot be saved', async () => {
    await seed();

    await expect(
      run(true, {
        writeManifest: () => {
          throw new Error('disk full');
        },
      })
    ).rejects.toThrow('disk full');

    await expectUntouched();
  });

  test('rolls everything back when the rows read back do not match the plan', async () => {
    await seed();
    await sql.unsafe(`
      CREATE FUNCTION ${PROBE}.spoil() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN IF NEW.album_title = 'DOGA' THEN NEW.label := 'spoiled'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER spoil BEFORE UPDATE ON ${PROBE}.library FOR EACH ROW EXECUTE FUNCTION ${PROBE}.spoil();
    `);

    const result = await run(true);

    expect(result.status).toBe('refused');
    expect(result.failures).toEqual([expect.stringContaining('read 2 back')]);
    await expectUntouched();
  });

  test('a record edited after the first read is judged on the text it has under the lock', async () => {
    await seed();
    let running;

    await sql.begin(async (librarian) => {
      await librarian`UPDATE ${table('library')} SET album_title = 'Segundo' WHERE id = ${ids.doga}`;
      // 3 of 5 pass once the edit lands.
      running = run(true, { expected: { ...files().checksums, sharePercent: 60 } });
      await waitFor(
        sql`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%NO KEY UPDATE%'`
      );
    });
    const result = await running;

    expect(result).toMatchObject({ status: 'applied', written: 2 });
    expect(await labelsByRecord()).toEqual({ ...FILLED, doga: [null, null] });
  });

  test('a new play of a record the job holds does not wait for it', async () => {
    await seed();

    const result = await whileJobHoldsLocks(() =>
      sql.begin(async (dj) => {
        await dj`SET LOCAL lock_timeout = '2s'`;
        await dj`INSERT INTO ${table('flowsheet')} (album_id, play_order) VALUES (${ids.doga}, 1)`;
      })
    );

    expect(result).toMatchObject({ status: 'applied', written: 3 });
    expect((await sql`SELECT count(*)::int AS n FROM ${table('flowsheet')}`)[0].n).toBe(1);
  });

  test('undo clears only what is still as written, and keeps a created label something refers to', async () => {
    await seed();
    await run(true);
    // A librarian corrected one record; a DJ played another, which copied its label onto the play.
    await sql`UPDATE ${table('library')} SET label = 'Sonamos Music' WHERE id = ${ids.doga}`;
    await sql`
      INSERT INTO ${table('flowsheet')} (album_id, play_order, record_label, label_id)
      SELECT id, 1, label, label_id FROM ${table('library')} WHERE id = ${ids.duke}
    `;

    expect(await undo(false)).toEqual({ status: 'dry-run', cleared: 2, changed: 1, labelsRemoved: 0 });
    expect(await labelsByRecord()).toMatchObject({ pratt: FILLED.pratt, duke: FILLED.duke });

    expect(await undo(true)).toEqual({ status: 'applied', cleared: 2, changed: 1, labelsRemoved: 0 });
    expect(await labelsByRecord()).toEqual({ ...UNFILLED, doga: ['Sonamos Music', 'Sonamos'] });
    expect(await labelNames()).toEqual(['Drag City', 'Impulse Records', 'Sonamos']);
  });

  test('undo removes the labels the run created when nothing refers to them', async () => {
    await seed();
    await run(true);

    const result = await undo(true);

    expect(result).toEqual({ status: 'applied', cleared: 3, changed: 0, labelsRemoved: 2 });
    await expectUntouched();
  });

  test.each([
    ['rotation', "(rotation_bin, label_id) VALUES ('H', $1)"],
    ['intake_items', "(artist_name, album_title, format_id, label_id) VALUES ('Juana Molina', 'DOGA', 1, $1)"],
    ['labels', "(label_name, parent_label_id) VALUES ('Sonamos Hifi', $1)"],
  ])('undo keeps a created label that a %s row refers to', async (name, values) => {
    await seed();
    await run(true);
    const [sonamos] = await sql`SELECT id FROM ${table('labels')} WHERE label_name = 'Sonamos'`;
    await sql.unsafe(`INSERT INTO ${PROBE}.${name} ${values}`, [sonamos.id]);

    const result = await undo(true);

    expect(result).toMatchObject({ cleared: 3, labelsRemoved: 1 });
    expect(await labelNames()).toContain('Sonamos');
  });
});
