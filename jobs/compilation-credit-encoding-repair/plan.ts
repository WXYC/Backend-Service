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
 * - `update`: nothing on the record holds the repaired key and every damaged field is repaired, so the row is rewritten
 *   in place.
 * - `needs_review`: reported only; a person decides. No row holds the exact repaired key, and some field reverses but:
 *   another field cannot be reversed, or a reversal is uncertain, or a repaired field would be written with surrounding
 *   whitespace, or a clean row holds the same text apart from surrounding whitespace.
 * - `unrepairable`: nothing can be reversed, or a field was damaged twice. Reported only.
 *
 * A row already holding the repaired key is evidence of its own, so it also settles a reversal the text alone leaves
 * open (`repair.ts`).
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

export type Action = 'delete' | 'update' | 'update_would_collide' | 'needs_review' | 'unrepairable';

export type TextField = 'artist_name' | 'track_title';

export interface PlannedRow {
  action: Action;
  /** The row as read. */
  row: CreditRow;
  repaired_artist_name: string;
  repaired_track_title: string | null;
  /**
   * The row that holds, or will hold, the repaired key. On `needs_review` it is a clean row that differs from the
   * repaired text only in surrounding whitespace, when there is one. Null for `update` and `unrepairable`.
   */
  twin_id: number | null;
  twin_track_position: string | null;
  /** Fields that could not be reversed, or were damaged twice. */
  unrepairable_fields: TextField[];
  /** Fields that reverse, but whose stored text may be correct. */
  uncertain_fields: TextField[];
}

export type PlanCounts = Record<Action, number> & {
  /** Rows the run deletes: `delete` plus `update_would_collide`. */
  deletes: number;
  /** Rows the run rewrites. */
  updates: number;
};

const keyOf = (libraryId: number, artist: string, title: string | null) => JSON.stringify([libraryId, artist, title]);

/** The two text columns, as stored or as repaired. */
type CreditText = Pick<CreditRow, 'artist_name' | 'track_title'>;

/** `text` without the whitespace around each field, the no-break space included. */
const trimmed = ({ artist_name, track_title }: CreditText): CreditText => ({
  artist_name: artist_name.trim(),
  track_title: track_title?.trim() ?? null,
});

/**
 * Reverse both text fields of one row. `full` takes every reversal and `sure` only the certain ones; a field that cannot
 * be reversed is kept as stored in both. A row holding a field damaged twice is kept as stored whole.
 */
function repairRow(row: CreditRow) {
  const unrepairable: TextField[] = [];
  const uncertain: TextField[] = [];
  let twiceDamaged = false;
  const reverse = (field: TextField, stored: string) => {
    const result = repairText(stored);
    if (result.status === 'unrepairable' || result.status === 'twice_damaged') {
      unrepairable.push(field);
      twiceDamaged ||= result.status === 'twice_damaged';
    }
    if (result.status === 'repaired' && !result.certain) {
      uncertain.push(field);
    }
    return result.status === 'repaired'
      ? { full: result.value, sure: result.certain ? result.value : stored }
      : { full: stored, sure: stored };
  };
  const stored: CreditText = { artist_name: row.artist_name, track_title: row.track_title };
  const artist = reverse('artist_name', row.artist_name);
  const title = row.track_title === null ? { full: null, sure: null } : reverse('track_title', row.track_title);
  return {
    row,
    full: twiceDamaged ? stored : { artist_name: artist.full, track_title: title.full },
    sure: twiceDamaged ? stored : { artist_name: artist.sure, track_title: title.sure },
    unrepairable_fields: unrepairable,
    uncertain_fields: twiceDamaged ? [] : uncertain,
  };
}

/** The unique key `row` would hold with `text` in it. */
const keyWith = (row: CreditRow, text: CreditText) => keyOf(row.library_id, text.artist_name, text.track_title);

const changes = (row: CreditRow, text: CreditText) => keyWith(row, text) !== keyWith(row, row);

/**
 * Plan the repair of `rows`, which must hold every row of each `library_id` it names, since a twin is looked for among
 * them. Returns the damaged and reported rows in id order; correct rows are left out.
 */
export function planRepair(rows: CreditRow[]): PlannedRow[] {
  const repairs = [...rows].sort((a, b) => a.id - b.id).map(repairRow);

  // A twin is looked for among the rows with no certain reversal of their own.
  const holders = new Map<string, CreditRow>();
  // The same rows by their text without surrounding whitespace, to report a near twin. Never grounds for a delete.
  const nearHolders = new Map<string, CreditRow>();
  for (const { row, sure } of repairs) {
    if (!changes(row, sure)) {
      holders.set(keyWith(row, row), row);
      nearHolders.set(keyWith(row, trimmed(row)), row);
    }
  }

  const rewritten = new Map<string, CreditRow>();
  const plan: PlannedRow[] = [];
  for (const { row, full, sure, unrepairable_fields, uncertain_fields } of repairs) {
    const planned = (action: Action, text: CreditText, twin?: CreditRow) =>
      plan.push({
        row,
        action,
        repaired_artist_name: text.artist_name,
        repaired_track_title: text.track_title,
        unrepairable_fields,
        uncertain_fields,
        twin_id: twin?.id ?? null,
        twin_track_position: twin?.track_position ?? null,
      });

    if (!changes(row, full)) {
      if (unrepairable_fields.length > 0) {
        planned('unrepairable', full);
      }
      continue;
    }
    // `full` comes first: a row holding only the certain repair may then itself be one that is being deleted.
    const repaired = [full, sure].filter((text) => changes(row, text));
    const twinned = repaired.find((text) => holders.has(keyWith(row, text)));
    if (twinned) {
      const holder = holders.get(keyWith(row, twinned))!;
      planned(holder.track_position === row.track_position ? 'delete' : 'update_would_collide', twinned, holder);
      continue;
    }
    const nearTwin = repaired.map((text) => nearHolders.get(keyWith(row, trimmed(text)))).find(Boolean);
    const padded = keyWith(row, full) !== keyWith(row, trimmed(full));
    if (nearTwin || padded || unrepairable_fields.length > 0 || uncertain_fields.length > 0) {
      planned('needs_review', full, nearTwin);
      continue;
    }
    const earlier = rewritten.get(keyWith(row, full));
    if (earlier) {
      planned('update_would_collide', full, earlier);
    } else {
      rewritten.set(keyWith(row, full), row);
      planned('update', full);
    }
  }
  return plan;
}

export function countPlan(plan: PlannedRow[]): PlanCounts {
  const counts = { delete: 0, update: 0, update_would_collide: 0, needs_review: 0, unrepairable: 0 };
  for (const { action } of plan) {
    counts[action] += 1;
  }
  return { ...counts, deletes: counts.delete + counts.update_would_collide, updates: counts.update };
}

/** One JSONL manifest line: the action, the stored row in full, the repaired text and the twin. */
export const manifestLine = ({ row, action, ...rest }: PlannedRow): string =>
  JSON.stringify({ action, ...row, ...rest });
