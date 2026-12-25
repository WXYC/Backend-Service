/**
 * The id set for jobs/library-track-index (BS#3752): every `library` record not
 * flagged `discogs_unavailable`, by `legacy_release_id`.
 *
 * LML's override table is keyed on `library.legacy_release_id`, NOT
 * `library.id`. Sending `library.id` does not fail: it attaches another
 * record's pin. The column is NOT NULL and unique, so there is no NULL filter
 * and no id can repeat within or across pages.
 */

import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { db, library } from '@wxyc/database';

/**
 * A record's two ids. LML speaks `legacy_release_id`; our own tables key on `id`
 * (`library.id`). The two number spaces overlap, so neither may stand in for the other.
 */
export interface LibraryIdPair {
  id: number;
  legacy_release_id: number;
}

/** Up to `limit` id pairs above the legacy id `after`, ascending by legacy id; `null` starts at the lowest. */
export const loadLegacyIdPage = async (after: number | null, limit: number): Promise<LibraryIdPair[]> =>
  db
    .select({ id: library.id, legacy_release_id: library.legacy_release_id })
    .from(library)
    .where(
      and(eq(library.discogs_unavailable, false), after === null ? undefined : gt(library.legacy_release_id, after))
    )
    .orderBy(asc(library.legacy_release_id))
    .limit(limit);

/** Records the id set leaves out because they are flagged `discogs_unavailable`. */
export const countDiscogsUnavailable = async (): Promise<number> => {
  const [row] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(library)
    .where(eq(library.discogs_unavailable, true));
  return row.total;
};
