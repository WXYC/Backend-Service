/**
 * The statements of jobs/library-track-index, and the walk over its id set:
 * every `library` record not flagged `discogs_unavailable`, by `legacy_release_id`.
 *
 * LML's override table is keyed on `library.legacy_release_id`, NOT
 * `library.id`. Sending `library.id` does not fail: it attaches another
 * record's pin. The column is NOT NULL and unique, so there is no NULL filter
 * and no id can repeat within or across pages.
 */

import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db, library, library_track_data, library_track_index } from '@wxyc/database';
import type { PinnedTrack, PinnedTracklistsResult } from '@wxyc/lml-client';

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

export type PinnedLookup = (legacyReleaseIds: number[]) => Promise<PinnedTracklistsResult[]>;

/**
 * Walk the whole id set through `lookup`, one page at a time. LML sees legacy ids
 * only. The client rejects a response that is not index-aligned with the request,
 * so `results[i]` belongs to the record `records[i].id`.
 */
export async function* pinnedPages(lookup: PinnedLookup, pageSize: number) {
  let after: number | null = null;
  for (;;) {
    const records = await loadLegacyIdPage(after, pageSize);
    if (records.length === 0) {
      return;
    }
    const ids = records.map((record) => record.legacy_release_id);
    yield { records, results: await lookup(ids) };
    after = ids[ids.length - 1];
  }
}

/** One record's row of `library_track_data`, as the job writes it. */
export interface TrackRow {
  library_id: number;
  source: 'override';
  source_batch: string;
  discogs_release_id: number;
  tracks: Omit<PinnedTrack, 'sequence'>[];
  fingerprint: string;
}

/**
 * What is already stored for these records, without the tracks themselves.
 * `indexed_id` is null when a record has no `library_track_index` row.
 */
export const loadStoredRows = async (libraryIds: number[]) =>
  db
    .select({
      library_id: library_track_data.library_id,
      source: library_track_data.source,
      source_batch: library_track_data.source_batch,
      discogs_release_id: library_track_data.discogs_release_id,
      fingerprint: library_track_data.fingerprint,
      indexed_id: library_track_index.library_id,
    })
    .from(library_track_data)
    .leftJoin(library_track_index, eq(library_track_index.library_id, library_track_data.library_id))
    .where(inArray(library_track_data.library_id, libraryIds));

/**
 * In one transaction: upsert the `retracked` records (new, changed tracks, or
 * missing their index row) into both tables, and update the provenance of the
 * `moved` ones in `library_track_data`. A record has a row in both tables or in
 * neither, so `moved` is an UPDATE: a pair deleted since it was read stays deleted.
 */
export const writeTrackRows = async (retracked: TrackRow[], moved: TrackRow[]): Promise<void> => {
  await db.transaction(async (tx) => {
    for (const { library_id, source, source_batch, discogs_release_id } of moved) {
      await tx
        .update(library_track_data)
        .set({ source, source_batch, discogs_release_id, refreshed_at: sql`now()` })
        .where(eq(library_track_data.library_id, library_id));
    }
    if (retracked.length === 0) {
      return;
    }
    await tx
      .insert(library_track_data)
      .values(retracked.map((row) => ({ ...row, refreshed_at: sql`now()` })))
      .onConflictDoUpdate({
        target: library_track_data.library_id,
        set: {
          source: sql`excluded.source`,
          source_batch: sql`excluded.source_batch`,
          discogs_release_id: sql`excluded.discogs_release_id`,
          tracks: sql`excluded.tracks`,
          fingerprint: sql`excluded.fingerprint`,
          refreshed_at: sql`excluded.refreshed_at`,
        },
      });
    await tx
      .insert(library_track_index)
      .values(
        retracked.map(({ library_id, tracks }) => {
          const text = tracks.flatMap((track) => [track.title, ...track.artist_credits]).join(' ');
          return { library_id, search_doc: sql`to_tsvector('simple', ${text})` };
        })
      )
      .onConflictDoUpdate({ target: library_track_index.library_id, set: { search_doc: sql`excluded.search_doc` } });
  });
};

/** ANALYZE after a run that wrote, aborts included, per `docs/bulk-update-playbook.md`. */
export const analyzeTrackTables = async (): Promise<void> => {
  await db.execute(sql`ANALYZE ${library_track_data}, ${library_track_index}`);
};
