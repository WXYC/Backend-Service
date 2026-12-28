/**
 * Importable core of the one-shot compilation credit encoding repair: the database half. `repair.ts` decides what a
 * string should have been and `plan.ts` what to do with each row.
 *
 * Takes the postgres.js handle from its caller and imports nothing at runtime beyond its siblings, so the integration
 * spec can run this exact module (`dist/run.cjs`) against a real Postgres with its own pool.
 */

import type { Sql, TransactionSql } from 'postgres';
import { countPlan, manifestLine, planRepair, type CreditRow, type PlanCounts, type PlannedRow } from './plan.js';

/** A pool or an open transaction. */
type Db = Sql | TransactionSql;

/**
 * A character from U+00C2 to U+00F4, which every damage signature contains. Selects the records worth reading; all of a
 * selected record's rows are read, because a twin is plain text.
 */
const CANDIDATE_PATTERN = '[\u00c2-\u00f4]';

export interface Applied {
  deleted: number;
  updated: number;
  /** Planned deletes not made: the row changed since it was read, or its twin is gone. */
  skippedDeletes: number;
  /** Planned updates not made: the row changed since it was read, or another row now holds the repaired key. */
  skippedUpdates: number;
}

export interface RunOptions {
  schema: string;
  /** Present for a run that writes: the counts reviewed in the dry run. The run is refused unless both match. */
  execute?: { deletes: number; updates: number };
  /** Save the JSONL manifest. It is the before-state, so it is called before any write and a throw stops the run. */
  writeManifest: (jsonl: string) => void;
  log?: (line: string) => void;
}

export interface RunResult {
  status: 'dry-run' | 'applied' | 'refused';
  counts: PlanCounts;
  plan: PlannedRow[];
  applied: Applied | null;
}

const readRows = async (db: Db, schema: string, lock: boolean): Promise<CreditRow[]> => [
  ...(await db<CreditRow[]>`
    SELECT id, library_id, track_position, artist_name, track_title,
           track_artist_id, track_artist_link_confidence, track_artist_link_method
      FROM ${db(schema)}.compilation_track_artist
     WHERE library_id IN (
             SELECT library_id FROM ${db(schema)}.compilation_track_artist
              WHERE artist_name ~ ${CANDIDATE_PATTERN} OR track_title ~ ${CANDIDATE_PATTERN}
           )
     ORDER BY id
     ${lock ? db`FOR UPDATE` : db``}
  `),
];

/** The planned rows as a record set both statements join on: the values as read, and the repaired ones. */
const payload = (plan: PlannedRow[]) =>
  plan.map(({ row, repaired_artist_name, repaired_track_title }) => ({
    id: row.id,
    library_id: row.library_id,
    track_position: row.track_position,
    artist_name: row.artist_name,
    track_title: row.track_title,
    repaired_artist_name,
    repaired_track_title,
  }));

/**
 * Apply a plan's updates and then its deletes. Each statement repeats the values the plan was built from, so a row that
 * changed in between is left alone. An update also requires the repaired key to be free, so it can never break a unique
 * index, and a delete requires another row to hold that key, so it can never remove the only copy. Run it inside a
 * transaction.
 */
export async function applyPlan(db: Db, schema: string, plan: PlannedRow[]): Promise<Applied> {
  const table = db`${db(schema)}.compilation_track_artist`;
  const records = (rows: PlannedRow[]) => db`
    jsonb_to_recordset(${db.json(payload(rows))}) AS p(
      id int, library_id int, track_position text, artist_name text, track_title text,
      repaired_artist_name text, repaired_track_title text
    )`;
  const unchanged = db`
    c.id = p.id AND c.library_id = p.library_id AND c.artist_name = p.artist_name
    AND c.track_title IS NOT DISTINCT FROM p.track_title
    AND c.track_position IS NOT DISTINCT FROM p.track_position`;
  const keyHeld = db`
    EXISTS (
      SELECT 1 FROM ${table} o
       WHERE o.library_id = p.library_id AND o.artist_name = p.repaired_artist_name
         AND o.track_title IS NOT DISTINCT FROM p.repaired_track_title AND o.id <> p.id
    )`;

  const updates = plan.filter((p) => p.action === 'update');
  const deletes = plan.filter((p) => p.action === 'delete' || p.action === 'update_would_collide');

  // Updates first: a delete whose key is about to be taken by a rewritten row needs that row in place.
  const updated = await db`
    UPDATE ${table} AS c
       SET artist_name = p.repaired_artist_name, track_title = p.repaired_track_title
      FROM ${records(updates)}
     WHERE ${unchanged} AND NOT ${keyHeld}
  `;
  const deleted = await db`
    DELETE FROM ${table} AS c
     USING ${records(deletes)}
     WHERE ${unchanged} AND ${keyHeld}
  `;
  return {
    deleted: deleted.count,
    updated: updated.count,
    skippedDeletes: deletes.length - deleted.count,
    skippedUpdates: updates.length - updated.count,
  };
}

/** Read, plan and report; with `execute`, also check the reviewed counts, save the manifest and write. */
async function evaluate(db: Db, options: RunOptions, log: (line: string) => void): Promise<RunResult> {
  const { schema, execute, writeManifest } = options;
  const plan = planRepair(await readRows(db, schema, execute !== undefined));
  const counts = countPlan(plan);
  log(
    `${execute ? 'EXECUTE' : 'DRY RUN'}: ${counts.deletes} to delete (${counts.delete} twins, ` +
      `${counts.update_would_collide} would collide), ${counts.updates} to update, ` +
      `${counts.needs_review} need a person, ${counts.unrepairable} unrepairable`
  );
  const save = () => writeManifest(plan.map((p) => `${manifestLine(p)}\n`).join(''));

  if (!execute) {
    save();
    log(
      `dry run; nothing written. To apply: --execute --expect-deletes ${counts.deletes} --expect-updates ${counts.updates} --manifest <path>`
    );
    return { status: 'dry-run', counts, plan, applied: null };
  }
  if (execute.deletes !== counts.deletes || execute.updates !== counts.updates) {
    log(
      `REFUSED, nothing written: expected ${execute.deletes} deletes and ${execute.updates} updates, ` +
        `but this run would make ${counts.deletes} and ${counts.updates}. Review a new dry run.`
    );
    return { status: 'refused', counts, plan, applied: null };
  }
  save();
  return { status: 'applied', counts, plan, applied: await applyPlan(db, schema, plan) };
}

/**
 * Run the repair. A dry run reads in a read-only transaction. An execute run reads with row locks, checks, and writes in
 * one transaction, then runs `ANALYZE` after the commit, so an error from that comes after the rows have changed.
 */
export async function runRepair(sql: Sql, options: RunOptions): Promise<RunResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  if (!options.execute) return sql.begin('read only', (tx) => evaluate(tx, options, log));

  const result = await sql.begin((tx) => evaluate(tx, options, log));
  if (result.applied) {
    const { deleted, updated, skippedDeletes, skippedUpdates } = result.applied;
    log(
      `COMMITTED: ${deleted} deleted, ${updated} updated, ${skippedDeletes} deletes and ${skippedUpdates} updates ` +
        `skipped, ${result.counts.needs_review} rows needing a person and ${result.counts.unrepairable} unrepairable ` +
        `rows left as stored; running ANALYZE`
    );
    await sql`ANALYZE ${sql(options.schema)}.compilation_track_artist`;
    log('ANALYZE done');
  }
  return result;
}
