/**
 * The write pass of jobs/library-track-index: turns each page of pins into rows
 * of `library_track_data` and `library_track_index`, keyed on `library.id`, then
 * deletes the rows of records whose pin is gone. The floors that stop a damaged
 * source from doing either live here too.
 */

import { createHash } from 'node:crypto';
import type { PinnedTracklist, PinnedTracklistsResult } from '@wxyc/lml-client';
import { errorMessageWithCause, type createJobLogger } from '@wxyc/observability/job-logger';
import {
  SEARCH_TEXT_CAP_BYTES,
  analyzeTrackTables,
  countRowsWithRelease,
  deleteTrackRows,
  loadStoredRows,
  pinnedPages,
  searchText,
  writeTrackRows,
  type LibraryIdPair,
  type PinnedLookup,
  type TrackRow,
} from './query.js';

type Log = ReturnType<typeof createJobLogger>['log'];

/** Longest title stored, in characters. */
const TITLE_CAP = 500;

const fingerprintOf = (tracks: TrackRow['tracks']): string =>
  createHash('sha256').update(JSON.stringify(tracks)).digest('hex');

/** A stored row with any other fingerprint has tracks, so an empty result must not replace it. */
const EMPTY_FINGERPRINT = fingerprintOf([]);

const toRow = (libraryId: number, pin: PinnedTracklist): TrackRow => {
  // Cut by code point: half a surrogate pair is not valid jsonb.
  const tracks = pin.tracks.map(({ title, position, artist_credits }) => ({
    title: Array.from(title).slice(0, TITLE_CAP).join(''),
    position,
    artist_credits,
  }));
  return {
    library_id: libraryId,
    source: 'override',
    source_batch: pin.source,
    discogs_release_id: pin.discogs_release_id,
    tracks,
    fingerprint: fingerprintOf(tracks),
  };
};

/** What the read-only counting pass saw, which the floors are decided from. */
export interface PinCounts {
  pins: number;
  pins_with_tracks: number;
  pins_outside_cache: number;
}

const meetsCountFloor = (pinsInCache: number, previous: number) => pinsInCache * 100 >= previous * 95;

/**
 * Pass floor: at least 99% of pins are in the discogs-cache with a track, or the
 * run writes and deletes nothing. Count floor: the pins in the cache are at least
 * 95% of the rows that named a release before this run, or its deletes are held.
 * With no such row yet (a first run) there is nothing to compare, so they are held.
 */
export const checkFloors = async ({ pins, pins_with_tracks, pins_outside_cache }: PinCounts) => {
  const pins_in_cache = pins - pins_outside_cache;
  const previous_pins_in_cache = await countRowsWithRelease();
  const pass_floor_holds = pins > 0 && pins_with_tracks * 100 >= pins * 99;
  const count_floor_holds = meetsCountFloor(pins_in_cache, previous_pins_in_cache);
  return {
    pass_floor_holds,
    count_floor_holds,
    pins_in_cache,
    previous_pins_in_cache,
    deletes_allowed: pass_floor_holds && count_floor_holds && previous_pins_in_cache > 0,
  };
};

/** The stored rows of one page of records, by `library.id`. */
export const storedRows = async (records: LibraryIdPair[]) =>
  new Map((await loadStoredRows(records.map((record) => record.id))).map((row) => [row.library_id, row]));

/** The records of a page whose pin is gone and whose rows came from a pin. */
export const removedPins = (
  records: LibraryIdPair[],
  results: PinnedTracklistsResult[],
  stored: Awaited<ReturnType<typeof storedRows>>
) => records.filter(({ id }, i) => !results[i].pin && stored.get(id)?.source === 'override');

/**
 * Walk the whole id set and write what changed, one page per transaction, then
 * delete what lost its pin. Throws when a floor refuses the run.
 */
export const runWritePass = async (lookup: PinnedLookup, pageSize: number, log: Log, pinCounts: PinCounts) => {
  const floors = await checkFloors(pinCounts);
  if (!floors.pass_floor_holds) {
    throw new Error(
      `pass floor refused the run, so nothing was written or deleted: ${pinCounts.pins_with_tracks} of ${pinCounts.pins} pins came back with tracks, under 99%`
    );
  }
  const counts = {
    /** Records written to both tables: new, with changed tracks, or missing their index row. */
    written: 0,
    /** Records whose source, batch or release changed and whose tracks did not. */
    data_only: 0,
    unchanged: 0,
    /** Non-empty rows kept although LML returned nothing to replace them with, or a pin came back. */
    kept: 0,
    /** Records whose rows were deleted because their pin is gone. */
    deleted: 0,
    /** Records whose pin is gone, left in place by the count floor or on a first run. */
    held: 0,
    /** Records deleted from `library` between being read and being written. */
    record_gone: 0,
  };
  const analyze = async () => {
    if (counts.written + counts.data_only + counts.deleted > 0) {
      await analyzeTrackTables();
    }
  };
  const removed: LibraryIdPair[] = [];
  /** `pins - pins_outside_cache`, as this pass sees it. */
  let pinsInCache = 0;
  /** What the count floor refused, if it did: the pins in the cache, and which pass saw them. */
  let short = floors.count_floor_holds ? null : { pins: floors.pins_in_cache, pass: 'counting' };
  try {
    for await (const { records, results } of pinnedPages(lookup, pageSize)) {
      pinsInCache += results.filter(({ pin }) => pin?.in_cache).length;
      const stored = await storedRows(records);
      const unpinned = new Set(removedPins(records, results, stored));
      removed.push(...unpinned);
      const moved: TrackRow[] = [];
      const retracked: TrackRow[] = [];
      for (const [i, record] of records.entries()) {
        if (floors.deletes_allowed && unpinned.has(record)) {
          continue;
        }
        const { id, legacy_release_id } = record;
        const { pin } = results[i];
        const old = stored.get(id);
        const row = pin?.in_cache ? toRow(id, pin) : null;
        if (!row?.tracks.length && old && old.fingerprint !== EMPTY_FINGERPRINT) {
          const reason = !pin ? 'no_pin' : row ? 'empty_tracklist' : 'not_in_cache';
          const noIndex = old.indexed_id === null && { indexed: false };
          log('warn', 'kept', 'kept the stored tracks', { library_id: id, legacy_release_id, reason, ...noIndex });
          counts.kept += 1;
        } else if (row) {
          if (old?.fingerprint !== row.fingerprint || old.indexed_id === null) {
            if (Buffer.byteLength(searchText(row.tracks)) > SEARCH_TEXT_CAP_BYTES) {
              log('warn', 'text_capped', 'search text cut to the cap', { library_id: id, legacy_release_id });
            }
            retracked.push(row);
          } else if (
            old.source !== row.source ||
            old.source_batch !== row.source_batch ||
            old.discogs_release_id !== row.discogs_release_id
          ) {
            moved.push(row);
          } else {
            counts.unchanged += 1;
          }
        }
      }
      if (retracked.length + moved.length > 0) {
        const page = await writeTrackRows(retracked, moved);
        counts.written += page.written;
        counts.data_only += page.data_only;
        counts.record_gone += page.record_gone;
      }
      log('info', 'write_page', 'page written', { ...counts });
    }
    // Deletes wait for the last page: a page that fails must leave every row in place.
    // The count floor again, on what this pass saw: pins can be lost after the counting pass.
    if (!short && removed.length > 0 && !meetsCountFloor(pinsInCache, floors.previous_pins_in_cache)) {
      short = { pins: pinsInCache, pass: 'write' };
    }
    const doomed = floors.deletes_allowed && !short ? removed : [];
    counts.held = removed.length - doomed.length;
    for (let i = 0; i < doomed.length; i += pageSize) {
      const batch = doomed.slice(i, i + pageSize);
      // Asked again: a pin can be set while the run is in progress.
      const results = await lookup(batch.map((record) => record.legacy_release_id));
      const stillRemoved: number[] = [];
      for (const [j, { id, legacy_release_id }] of batch.entries()) {
        if (results[j].pin) {
          log('warn', 'kept', 'kept the stored tracks', { library_id: id, legacy_release_id, reason: 'pin_added' });
          counts.kept += 1;
        } else {
          stillRemoved.push(id);
        }
      }
      if (stillRemoved.length > 0) {
        counts.deleted += await deleteTrackRows(stillRemoved);
      }
      log('info', 'delete_batch', 'batch deleted', { ...counts });
    }
  } catch (err) {
    // The run's own failure is the one to report.
    await analyze().catch((analyzeErr: unknown) => {
      log('warn', 'analyze_failed', `ANALYZE failed: ${errorMessageWithCause(analyzeErr)}`);
    });
    throw err;
  }
  await analyze();
  if (short) {
    log('warn', 'held', 'deletes held by the count floor', { ...counts });
    throw new Error(
      `count floor held ${counts.held} delete(s): ${short.pins} pins in the discogs-cache in the ${short.pass} pass, under 95% of the previous ${floors.previous_pins_in_cache}`
    );
  }
  return counts;
};
