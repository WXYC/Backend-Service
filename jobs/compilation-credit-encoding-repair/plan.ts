/**
 * Classification of `compilation_track_artist` rows into what the repair does with each. Pure; no database.
 *
 * The table's unique keys are `(library_id, artist_name, track_title)` and, for a NULL title, `(library_id,
 * artist_name)`. So a damaged row whose repaired text is already on the same record cannot be rewritten and is deleted:
 *
 * - `delete`: a twin. Another row on the same `library_id`, itself needing no repair, stores exactly the repaired
 *   `artist_name` and `track_title` (NULL equals NULL) at the same `track_position` (again NULL equals NULL).
 * - `update_would_collide`: deleted too. The repaired key is taken, but not by a twin: the row holding it is at another
 *   position, or it is another damaged row that will be rewritten to the same key (the lowest id is the one rewritten).
 * - `update`: nothing on the record holds the repaired key, so the row is rewritten in place.
 * - `unrepairable`: it carries a damage signature that cannot be reversed with confidence. Reported only.
 */

import { repairText } from './repair.js';

/** A stored row, with every column, so a manifest line is enough to put a deleted row back. */
export interface CreditRow {
  id: number;
  library_id: number;
  track_position: string | null;
  artist_name: string;
  track_title: string | null;
  track_artist_id: number | null;
  track_artist_link_confidence: number | null;
  track_artist_link_method: string | null;
}

export type Action = 'delete' | 'update' | 'update_would_collide' | 'unrepairable';

export type TextField = 'artist_name' | 'track_title';

export interface PlannedRow {
  action: Action;
  /** The row as read. */
  row: CreditRow;
  repaired_artist_name: string;
  repaired_track_title: string | null;
  /** The row that holds, or will hold, the repaired key; null for `update` and `unrepairable`. */
  twin_id: number | null;
  twin_track_position: string | null;
  /** Fields carrying a signature that could not be reversed. They are left as stored. */
  unrepairable_fields: TextField[];
}

export type PlanCounts = Record<Action, number> & {
  /** Rows the run deletes: `delete` plus `update_would_collide`. */
  deletes: number;
  /** Rows the run rewrites. */
  updates: number;
};

const keyOf = (libraryId: number, artist: string, title: string | null) => JSON.stringify([libraryId, artist, title]);

/** Repair both text fields of one row, keeping as stored whatever is clean or unrepairable. */
function repairRow(row: CreditRow) {
  const unrepairable: TextField[] = [];
  let changed = false;
  const repaired = (field: TextField, stored: string): string => {
    const result = repairText(stored);
    if (result.status === 'unrepairable') unrepairable.push(field);
    if (result.status !== 'repaired') return stored;
    changed = true;
    return result.value;
  };
  return {
    row,
    repaired_artist_name: repaired('artist_name', row.artist_name),
    repaired_track_title: row.track_title === null ? null : repaired('track_title', row.track_title),
    unrepairable_fields: unrepairable,
    changed,
  };
}

/**
 * Plan the repair of `rows`, which must hold every row of each `library_id` it names, since a twin is looked for among
 * them. Returns the damaged and reported rows in id order; correct rows are left out.
 */
export function planRepair(rows: CreditRow[]): PlannedRow[] {
  const repairs = [...rows].sort((a, b) => a.id - b.id).map(repairRow);

  const holders = new Map<string, CreditRow>();
  for (const { row, changed } of repairs) {
    if (!changed) holders.set(keyOf(row.library_id, row.artist_name, row.track_title), row);
  }

  const rewritten = new Map<string, CreditRow>();
  const plan: PlannedRow[] = [];
  for (const { changed, ...repair } of repairs) {
    const { row, repaired_artist_name, repaired_track_title, unrepairable_fields } = repair;
    const planned = (action: Action, twin?: CreditRow) =>
      plan.push({
        ...repair,
        action,
        twin_id: twin?.id ?? null,
        twin_track_position: twin?.track_position ?? null,
      });

    if (!changed) {
      if (unrepairable_fields.length > 0) planned('unrepairable');
      continue;
    }
    const key = keyOf(row.library_id, repaired_artist_name, repaired_track_title);
    const holder = holders.get(key);
    const earlier = rewritten.get(key);
    if (holder) {
      planned(holder.track_position === row.track_position ? 'delete' : 'update_would_collide', holder);
    } else if (earlier) {
      planned('update_would_collide', earlier);
    } else {
      rewritten.set(key, row);
      planned('update');
    }
  }
  return plan;
}

export function countPlan(plan: PlannedRow[]): PlanCounts {
  const counts = { delete: 0, update: 0, update_would_collide: 0, unrepairable: 0 };
  for (const { action } of plan) counts[action] += 1;
  return { ...counts, deletes: counts.delete + counts.update_would_collide, updates: counts.update };
}

/** One JSONL manifest line: the action, the stored row in full, the repaired text and the twin. */
export const manifestLine = ({ row, action, ...rest }: PlannedRow): string =>
  JSON.stringify({ action, ...row, ...rest });
