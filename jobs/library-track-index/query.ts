/**
 * The statements of jobs/library-track-index, and the walk over its id set:
 * every `library` record, by `legacy_release_id`. LML is asked only about those
 * not flagged `discogs_unavailable`.
 *
 * LML's override table is keyed on `library.legacy_release_id`, NOT
 * `library.id`. Sending `library.id` does not fail: it attaches another
 * record's pin. The column is NOT NULL and unique, so there is no NULL filter
 * and no id can repeat within or across pages.
 */

import { asc, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import {
  album_metadata,
  compilation_track_artist,
  db,
  foldedText,
  library,
  library_track_data,
  library_track_index,
} from '@wxyc/database';
import type { PinnedTrack, PinnedTracklist, PinnedTracklistsResult } from '@wxyc/lml-client';

/**
 * A record's two ids. LML speaks `legacy_release_id`; our own tables key on `id`
 * (`library.id`). The two number spaces overlap, so neither may stand in for the other.
 */
export interface LibraryIdPair {
  id: number;
  legacy_release_id: number;
}

export interface LibraryRecord extends LibraryIdPair {
  discogs_unavailable: boolean;
}

/** Up to `limit` records above the legacy id `after`, ascending by legacy id; `null` starts at the lowest. */
export const loadLegacyIdPage = async (after: number | null, limit: number): Promise<LibraryRecord[]> =>
  db
    .select({
      id: library.id,
      legacy_release_id: library.legacy_release_id,
      discogs_unavailable: library.discogs_unavailable,
    })
    .from(library)
    .where(after === null ? undefined : gt(library.legacy_release_id, after))
    .orderBy(asc(library.legacy_release_id))
    .limit(limit);

export type PinnedLookup = (legacyReleaseIds: number[]) => Promise<PinnedTracklistsResult[]>;

export type PinnedRecord = LibraryRecord & { pin: PinnedTracklist | null };

/**
 * Each record with its pin. LML sees the legacy ids of unflagged records only, and
 * is not called for none of them, since it refuses an empty list. The client
 * rejects a response that is not index-aligned with the request.
 */
export const askPins = async (lookup: PinnedLookup, records: LibraryRecord[]): Promise<PinnedRecord[]> => {
  const ids = records.filter((record) => !record.discogs_unavailable).map((record) => record.legacy_release_id);
  const results = ids.length > 0 ? await lookup(ids) : [];
  let next = 0;
  return records.map((record) => ({ ...record, pin: record.discogs_unavailable ? null : results[next++].pin }));
};

/** Walk the whole id set, one page of records and their pins at a time. */
export async function* pinnedPages(lookup: PinnedLookup, pageSize: number) {
  let after: number | null = null;
  for (;;) {
    const records = await loadLegacyIdPage(after, pageSize);
    if (records.length === 0) {
      return;
    }
    yield await askPins(lookup, records);
    after = records[records.length - 1].legacy_release_id;
  }
}

/** One record's row of `library_track_data`, as the job writes it. */
export interface TrackRow {
  library_id: number;
  source: 'compilation' | 'override' | 'album_metadata';
  /** The override batch, on `override` rows only. */
  source_batch: string | null;
  /** The pinned release, or null when the record has none. The count floor counts these. */
  discogs_release_id: number | null;
  tracks: Omit<PinnedTrack, 'sequence'>[];
  fingerprint: string;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type Executor = typeof db | Transaction;

/** Every `compilation_track_artist` row of these records. */
export const loadCompilationRows = async (libraryIds: number[], from: Executor = db) =>
  from
    .select({
      library_id: compilation_track_artist.library_id,
      id: compilation_track_artist.id,
      title: compilation_track_artist.track_title,
      position: compilation_track_artist.track_position,
      artist_name: compilation_track_artist.artist_name,
    })
    .from(compilation_track_artist)
    .where(inArray(compilation_track_artist.library_id, libraryIds));

/** The album metadata tracklists of these records. */
export const loadAlbumTracklists = async (libraryIds: number[], from: Executor = db) =>
  from
    .select({ library_id: album_metadata.album_id, tracklist: album_metadata.tracklist })
    .from(album_metadata)
    .where(inArray(album_metadata.album_id, libraryIds));

/**
 * What is already stored for these records, without the tracks themselves.
 * `indexed_id` is null when a record has no `library_track_index` row.
 */
export const loadStoredRows = async (libraryIds: number[], from: Executor = db) =>
  from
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

export type StoredRow = Awaited<ReturnType<typeof loadStoredRows>>[number];

/** Rows naming a Discogs release: how many pins the last runs found in the discogs-cache. */
export const countRowsWithRelease = async (): Promise<number> => {
  const [row] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(library_track_data)
    .where(isNotNull(library_track_data.discogs_release_id));
  return row.total;
};

/**
 * Bytes of text indexed per record. `to_tsvector` fails above 1 MB of output,
 * and its output can be more than three times its input.
 */
export const SEARCH_TEXT_CAP_BYTES = 256 * 1024;

/**
 * Put between two titles or credits in what `to_tsvector` reads, then deleted from
 * the vector. `ts_delete` leaves every other lexeme's position alone, so its
 * position stays empty. The matcher's phrases are all `<->`, which a gap of one
 * position stops, so none matches across two titles or credits.
 *
 * Changing it or {@link searchText} does not rebuild stored rows (see the README).
 */
const GAP_WORD = 'xqzj';

/**
 * The text a record's `search_doc` is built from, before the cap: each distinct
 * title and credit once, in stored order. `<` is blanked because a tag, the one
 * token that may hold spaces, would swallow a gap word.
 *
 * Repeats change no `@@` match and use up word positions, so nothing may rank on
 * `search_doc` while they are left out. A change here does not rebuild stored rows.
 *
 * The text is accent folded in SQL ({@link foldedText}) as it is indexed. `≮` is blanked
 * here too, since that fold makes it a `<`.
 */
export const searchText = (tracks: TrackRow['tracks']): string =>
  [...new Set(tracks.flatMap((track) => [track.title, ...track.artist_credits]))]
    .map((piece) => piece.replace(/[<≮]/g, ' '))
    .join(` ${GAP_WORD} `);

/** {@link searchText} cut to the cap, less any part of a gap word the cut left, which would be indexed. */
const cappedSearchText = (tracks: TrackRow['tracks']): string => {
  const bytes = Buffer.from(searchText(tracks));
  const text = bytes.subarray(0, SEARCH_TEXT_CAP_BYTES).toString();
  return bytes.length > SEARCH_TEXT_CAP_BYTES ? text.replace(/ x(?:qz?)?$/, '') : text;
};

/** Which of these records still exist, locked so that none can be deleted before the transaction ends. */
const lockRecords = async (tx: Transaction, libraryIds: number[]) =>
  tx
    .select({ id: library.id, discogs_unavailable: library.discogs_unavailable })
    .from(library)
    .where(inArray(library.id, libraryIds))
    .for('key share');

/**
 * In one transaction (a savepoint when `from` is one): upsert the `retracked`
 * records (new, changed tracks, or missing their index row) into both tables, and
 * update the provenance of the `moved` ones in `library_track_data`. A record has
 * a row in both tables or in neither, so `moved` is an UPDATE: a pair deleted since
 * it was read stays deleted. A record deleted from `library` since it was read is
 * skipped and counted in `record_gone`.
 */
export const writeTrackRows = async (retracked: TrackRow[], moved: TrackRow[], from: Executor = db) =>
  from.transaction(async (tx) => {
    const ids = [...retracked, ...moved].map((row) => row.library_id);
    const live = new Set((await lockRecords(tx, ids)).map((record) => record.id));
    const present = retracked.filter((row) => live.has(row.library_id));
    const counts = { written: present.length, data_only: 0, record_gone: ids.length - live.size };
    for (const { library_id, source, source_batch, discogs_release_id } of moved) {
      const updated = await tx
        .update(library_track_data)
        .set({ source, source_batch, discogs_release_id, refreshed_at: sql`now()` })
        .where(eq(library_track_data.library_id, library_id))
        .returning({ library_id: library_track_data.library_id });
      counts.data_only += updated.length;
    }
    if (present.length === 0) {
      return counts;
    }
    await tx
      .insert(library_track_data)
      .values(present.map((row) => ({ ...row, refreshed_at: sql`now()` })))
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
        present.map(({ library_id, tracks }) => ({
          library_id,
          search_doc: sql`ts_delete(to_tsvector('simple', ${foldedText(sql`${cappedSearchText(tracks)}::text`)}), ${GAP_WORD}::text)`,
        }))
      )
      .onConflictDoUpdate({ target: library_track_index.library_id, set: { search_doc: sql`excluded.search_doc` } });
    return counts;
  });

/**
 * Delete these records' rows from both tables, data rows first. It does not ask
 * why: the caller establishes that inside the same transaction. Returns the
 * number of records deleted.
 */
const deleteTrackRows = async (tx: Transaction, libraryIds: number[]): Promise<number> => {
  const gone = await tx
    .delete(library_track_data)
    .where(inArray(library_track_data.library_id, libraryIds))
    .returning({ library_id: library_track_data.library_id });
  await tx.delete(library_track_index).where(
    inArray(
      library_track_index.library_id,
      gone.map((row) => row.library_id)
    )
  );
  return gone.length;
};

/**
 * Visit records again, in one transaction: lock them, let `judge` decide from what
 * this transaction reads, then delete and write what it answers.
 */
export const settleTrackRows = async (
  libraryIds: number[],
  judge: (
    tx: Transaction,
    live: { id: number; discogs_unavailable: boolean }[]
  ) => Promise<{ retracked: TrackRow[]; moved: TrackRow[]; gone: number[] }>
) =>
  db.transaction(async (tx) => {
    const live = await lockRecords(tx, libraryIds);
    const { retracked, moved, gone } = await judge(tx, live);
    const deleted = await deleteTrackRows(tx, gone);
    const written = retracked.length + moved.length > 0 ? await writeTrackRows(retracked, moved, tx) : {};
    return { ...written, deleted, record_gone: libraryIds.length - live.length };
  });

/** ANALYZE after a run that wrote or deleted, aborts included, per `docs/bulk-update-playbook.md`. */
export const analyzeTrackTables = async (): Promise<void> => {
  await db.execute(sql`ANALYZE ${library_track_data}, ${library_track_index}`);
};
