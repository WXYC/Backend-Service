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

/** Up to `limit` legacy ids above `after`, ascending; `null` starts at the lowest. */
export const loadLegacyIdPage = async (after: number | null, limit: number): Promise<number[]> => {
  const rows = await db
    .select({ legacyReleaseId: library.legacy_release_id })
    .from(library)
    .where(
      and(eq(library.discogs_unavailable, false), after === null ? undefined : gt(library.legacy_release_id, after))
    )
    .orderBy(asc(library.legacy_release_id))
    .limit(limit);
  return rows.map((row) => row.legacyReleaseId);
};

/** Records the id set leaves out because they are flagged `discogs_unavailable`. */
export const countDiscogsUnavailable = async (): Promise<number> => {
  const [row] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(library)
    .where(eq(library.discogs_unavailable, true));
  return row.total;
};
