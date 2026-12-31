/**
 * Importable core of the label fill (BS#2672): the database half. `plan.ts`
 * decides what to write and whether it may.
 *
 * Takes the postgres.js handle from its caller, so the integration spec can run
 * this exact module (`dist/run.cjs`) against a real Postgres with its own pool.
 *
 * ## Order of an execute run, all in one transaction
 *
 * 1. Lock `labels` against other writers, so no name can be created or renamed
 *    under the plan. Foreign-key checks are not blocked, so plays go on.
 * 2. Plan from an unlocked read, then lock the planned records in id order.
 * 3. Read again and plan again. Only a record that is both locked and still
 *    planned from its locked text is written, so an edit made between the two
 *    reads cannot get a label chosen for the old text.
 * 4. Check the gates, save the manifest, write, and read back.
 *
 * The locks are `FOR NO KEY UPDATE`: a new flowsheet play or rotation row takes
 * `FOR KEY SHARE` on its record for the foreign key, which `FOR UPDATE` alone
 * would block.
 */

import { rotationActiveSql } from '@wxyc/database';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Sql, TransactionSql } from 'postgres';

import type { Files } from './files.js';
import { formatManifest, type Manifest, type UndoManifest } from './manifest.js';
import {
  BACKEND_ID_FLOOR,
  checkGates,
  LABEL_REFERENCE_TABLES,
  planFill,
  unrecorded,
  type Expected,
  type Plan,
  type PlanCounts,
  type PlanInput,
  type PlannedWrite,
} from './plan.js';

export { parseFiles } from './files.js';
export { parseUndoManifest } from './manifest.js';

/** A pool or an open transaction. */
type Db = Sql | TransactionSql;
type Log = (line: string) => void;

/** The repo's active-rotation predicate, rewritten to read from the alias `r`. */
const activeRotation = (): string =>
  new PgDialect().sqlToQuery(rotationActiveSql()).sql.replace(/"[^"]+"\."rotation"\./g, 'r.');

const readInput = async (db: Db, schema: string, { mapping, evidence }: Files): Promise<PlanInput> => {
  const s = db(schema);
  const listed = mapping.map((row) => row.legacyReleaseId).filter((id) => id < BACKEND_ID_FLOOR);
  const records = await db<PlanInput['records'][number][]>`
    SELECT l.id, l.legacy_release_id AS "legacyReleaseId",
           COALESCE(l.artist_name, a.artist_name) AS "artistName",
           l.alternate_artist_name AS "alternateArtistName", l.album_artist AS "albumArtist",
           l.album_title AS "albumTitle", l.label, l.label_id AS "labelId"
      FROM ${s}.library l
      LEFT JOIN ${s}.artists a ON a.id = l.artist_id
     WHERE l.legacy_release_id = ANY(${listed}::int[])
     ORDER BY l.id
  `;
  const labels = await db<PlanInput['labels'][number][]>`SELECT id, label_name AS name FROM ${s}.labels`;
  const rotation = await db<PlanInput['activeRotation'][number][]>`
    SELECT r.album_id AS "albumId", r.record_label AS label
      FROM ${s}.rotation r
     WHERE r.album_id = ANY(${records.map((r) => r.id)}::int[]) AND ${db.unsafe(activeRotation())}
  `;
  return { mapping, evidence, records: [...records], labels: [...labels], activeRotation: [...rotation] };
};

/** Lock records in id order; returns the ids that still exist. */
const lockRecords = async (db: Db, schema: string, ids: number[]): Promise<Set<number>> => {
  const rows = await db<{ id: number }[]>`
    SELECT id FROM ${db(schema)}.library WHERE id = ANY(${ids}::int[]) ORDER BY id FOR NO KEY UPDATE
  `;
  return new Set(rows.map((row) => row.id));
};

const lockLabels = (db: Db, schema: string) => db`LOCK TABLE ${db(schema)}.labels IN SHARE ROW EXCLUSIVE MODE`;

const analyze = async (sql: Sql, schema: string, log: Log): Promise<void> => {
  await sql`ANALYZE ${sql(schema)}.library`;
  await sql`ANALYZE ${sql(schema)}.labels`;
  log('ANALYZE done');
};

/** Commit a transaction and log when its work ended and how long the commit took. */
const timedCommit = async <T>(sql: Sql, log: Log, work: (tx: TransactionSql) => Promise<T>): Promise<T> => {
  let ended = 0;
  const result = await sql.begin(async (tx) => {
    const started = Date.now();
    const value = await work(tx);
    ended = Date.now();
    log(`transaction work ended at ${new Date(ended).toISOString()} after ${ended - started} ms; committing`);
    return value;
  });
  log(`committed at ${new Date().toISOString()}; the commit took ${Date.now() - ended} ms`);
  return result as T;
};

export interface RunOptions {
  schema: string;
  /** Without it, nothing is written to the database. */
  execute: boolean;
  files: Files;
  expected: Expected;
  /** Save the manifest. It is called before any write, and a throw stops the run. */
  writeManifest: (jsonl: string) => void;
  log?: Log;
}

export interface RunResult {
  status: 'dry-run' | 'applied' | 'refused';
  /** Why the run may not write; empty unless `status` is `refused`. */
  failures: string[];
  /** `null` when the run was refused before reading the catalog. */
  counts: PlanCounts | null;
  written: number;
  createdLabels: number;
}

const refused = (failures: string[], counts: PlanCounts | null, log: Log): RunResult => {
  for (const failure of failures) {
    log(`REFUSED, nothing written: ${failure}`);
  }
  return { status: 'refused', failures, counts, written: 0, createdLabels: 0 };
};

const newNames = (writes: readonly PlannedWrite[]): string[] => [
  ...new Set(writes.filter((w) => w.labelId === null).map((w) => w.label)),
];

const toManifest = (
  schema: string,
  mode: Manifest['mode'],
  writes: readonly PlannedWrite[],
  ids: ReadonlyMap<string, number>
): Manifest => ({
  schema,
  mode,
  labels: newNames(writes).map((name) => ({ id: ids.get(name) ?? null, name })),
  library: writes.map((w) => ({
    id: w.id,
    legacy_release_id: w.legacyReleaseId,
    label: w.label,
    label_id: w.labelId ?? ids.get(w.label) ?? null,
  })),
});

const reserveLabelIds = async (db: Db, schema: string, names: string[]): Promise<Map<string, number>> => {
  if (names.length === 0) {
    return new Map();
  }
  const rows = await db<{ id: number }[]>`
    SELECT nextval(pg_get_serial_sequence(${`"${schema}".labels`}, 'id'))::int AS id
      FROM generate_series(1, ${names.length}::int)
  `;
  return new Map(names.map((name, i) => [name, rows[i].id]));
};

/** The manifest's records as a record set for a statement to join on. */
const asWritten = (db: Db, rows: Manifest['library']) => db`
  unnest(
    ${rows.map((r) => r.id)}::int[],
    ${rows.map((r) => r.label)}::text[],
    ${rows.map((r) => r.label_id)}::int[]
  ) AS p(id, label, label_id)`;

/** Create the labels and fill the records the manifest names; returns the number of records updated. */
const write = async (db: Db, { schema, labels, library }: Manifest): Promise<number> => {
  // An UPDATE of no rows would still fire the catalog watermark trigger.
  if (library.length === 0) {
    return 0;
  }
  const s = db(schema);
  await db`
    INSERT INTO ${s}.labels (id, label_name)
    SELECT * FROM unnest(${labels.map((l) => l.id)}::int[], ${labels.map((l) => l.name)}::text[])
  `;
  const result = await db`
    UPDATE ${s}.library AS l SET label = p.label, label_id = p.label_id
      FROM ${asWritten(db, library)}
     WHERE l.id = p.id AND l.label IS NULL AND l.label_id IS NULL
  `;
  return result.count;
};

class Refusal extends Error {
  constructor(
    readonly failures: string[],
    readonly counts: PlanCounts
  ) {
    super(failures.join('; '));
  }
}

/** Compare the rows as they now are with the plan and with what was labelled before it. */
const readBack = async (db: Db, options: RunOptions, manifest: Manifest, updated: number, plan: Plan) => {
  const { records } = await readInput(db, options.schema, options.files);
  const planned = new Map(manifest.library.map((r) => [r.id, r]));
  const filled = records.filter((r) => {
    const want = planned.get(r.id);
    return want !== undefined && r.label === want.label && r.labelId === want.label_id;
  }).length;
  const labelledBefore = records.filter((r) => !planned.has(r.id) && (r.label !== null || r.labelId !== null)).length;

  const failures: string[] = [];
  if (updated !== planned.size || filled !== planned.size) {
    failures.push(`planned ${planned.size} records, updated ${updated} and read ${filled} back as planned`);
  }
  if (labelledBefore !== plan.counts.labelled) {
    failures.push(`${plan.counts.labelled} records were labelled beforehand, and ${labelledBefore} are now`);
  }
  if (failures.length > 0) {
    throw new Refusal(failures, plan.counts);
  }
};

const logCounts = (log: Log, plan: Plan): void => {
  log(
    Object.entries(plan.counts)
      .map(([name, n]) => `${name}=${n}`)
      .join(' ')
  );
  log(`labels to create=${newNames(plan.writes).length}`);
};

const dryRun = async (db: Db, options: RunOptions, log: Log): Promise<RunResult> => {
  const { schema, files, expected, writeManifest } = options;
  const plan = planFill(await readInput(db, schema, files));
  logCounts(log, plan);
  writeManifest(formatManifest(toManifest(schema, 'dry-run', plan.writes, new Map())));
  const failures = checkGates(expected, files.checksums, plan);
  if (failures.length > 0) {
    return refused(failures, plan.counts, log);
  }
  log('dry run; nothing written. To apply: --execute --manifest <new path>');
  return { status: 'dry-run', failures, counts: plan.counts, written: 0, createdLabels: 0 };
};

const execute = async (db: TransactionSql, options: RunOptions, log: Log): Promise<RunResult> => {
  const { schema, files, expected, writeManifest } = options;
  await lockLabels(db, schema);
  const first = planFill(await readInput(db, schema, files));
  const locked = await lockRecords(
    db,
    schema,
    first.writes.map((w) => w.id)
  );
  const fresh = planFill(await readInput(db, schema, files));
  const writes = fresh.writes.filter((w) => locked.has(w.id));
  const plan: Plan = { writes, counts: { ...fresh.counts, planned: writes.length } };
  logCounts(log, plan);

  const failures = checkGates(expected, files.checksums, plan);
  if (failures.length > 0) {
    return refused(failures, plan.counts, log);
  }
  const ids = await reserveLabelIds(db, schema, newNames(writes));
  const manifest = toManifest(schema, 'execute', writes, ids);
  writeManifest(formatManifest(manifest));
  const updated = await write(db, manifest);
  await readBack(db, options, manifest, updated, plan);
  return { status: 'applied', failures, counts: plan.counts, written: updated, createdLabels: ids.size };
};

/**
 * Fill `library.label` and `library.label_id`. A dry run reads one snapshot in a
 * read-only transaction. An execute run writes in one transaction and runs
 * `ANALYZE` after the commit, so an error from that comes after the rows have
 * changed.
 */
export async function runApply(sql: Sql, options: RunOptions): Promise<RunResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const missing = unrecorded(options.expected);
  if (missing.length > 0) {
    return refused(missing, null, log);
  }
  if (!options.execute) {
    return sql.begin('isolation level repeatable read read only', (tx) => dryRun(tx, options, log));
  }
  let result: RunResult;
  try {
    result = await timedCommit(sql, log, (tx) => execute(tx, options, log));
  } catch (error) {
    if (error instanceof Refusal) {
      return refused(error.failures, error.counts, log);
    }
    throw error;
  }
  if (result.written > 0) {
    log(`filled ${result.written} records and created ${result.createdLabels} labels; running ANALYZE`);
    await analyze(sql, options.schema, log);
  }
  return result;
}

export interface UndoOptions {
  schema: string;
  execute: boolean;
  manifest: UndoManifest;
  log?: Log;
}

export interface UndoResult {
  status: 'dry-run' | 'applied';
  /** Records whose label is still the one the run wrote: cleared, or in a dry run to be cleared. */
  cleared: number;
  /** Records in the manifest that no longer hold what was written, and are left alone. */
  changed: number;
  /** Labels the run created that nothing refers to any more. */
  labelsRemoved: number;
}

/** Remove the created labels that still have their name and that nothing refers to. */
const removeLabels = async (db: Db, schema: string, created: UndoManifest['labels']): Promise<number> => {
  const s = db(schema);
  const unreferenced = LABEL_REFERENCE_TABLES.map(
    (table) => db`AND NOT EXISTS (SELECT 1 FROM ${s}.${db(table)} t WHERE t.label_id = x.id)`
  );
  const result = await db`
    DELETE FROM ${s}.labels AS x
     USING unnest(${created.map((l) => l.id)}::int[], ${created.map((l) => l.name)}::text[]) AS p(id, name)
     WHERE x.id = p.id AND x.label_name = p.name
       AND NOT EXISTS (SELECT 1 FROM ${s}.labels c WHERE c.parent_label_id = x.id)
       ${unreferenced}
  `;
  return result.count;
};

/**
 * Reverse a run from its manifest. A record is cleared only where `label` and
 * `label_id` are both still what was written. A play added since keeps the
 * label it was given, which keeps that label's row.
 */
export async function runUndo(sql: Sql, { schema, execute: writes, manifest, ...options }: UndoOptions) {
  const log = options.log ?? ((line: string) => console.log(line));
  if (manifest.schema !== schema) {
    throw new Error(`the manifest is of schema ${manifest.schema}, not ${schema}`);
  }
  const total = manifest.library.length;

  if (!writes) {
    const [{ n }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ${sql(schema)}.library l, ${asWritten(sql, manifest.library)}
       WHERE l.id = p.id AND l.label = p.label AND l.label_id = p.label_id
    `;
    log(`dry run; nothing written. Would clear ${n} of ${total} records. To apply: add --execute`);
    return { status: 'dry-run', cleared: n, changed: total - n, labelsRemoved: 0 } as UndoResult;
  }

  const result = await timedCommit(sql, log, async (tx): Promise<UndoResult> => {
    await lockLabels(tx, schema);
    await lockRecords(
      tx,
      schema,
      manifest.library.map((r) => r.id)
    );
    // As in `write`: an UPDATE of no rows would still fire the watermark trigger.
    let cleared = 0;
    if (total > 0) {
      const updated = await tx`
        UPDATE ${tx(schema)}.library AS l SET label = NULL, label_id = NULL
          FROM ${asWritten(tx, manifest.library)}
         WHERE l.id = p.id AND l.label = p.label AND l.label_id = p.label_id
      `;
      cleared = updated.count;
    }
    const labelsRemoved = await removeLabels(tx, schema, manifest.labels);
    return { status: 'applied', cleared, changed: total - cleared, labelsRemoved };
  });
  log(
    `cleared ${result.cleared} records, left ${result.changed} changed ones, removed ${result.labelsRemoved} of ` +
      `${manifest.labels.length} created labels; running ANALYZE`
  );
  await analyze(sql, schema, log);
  return result;
}
