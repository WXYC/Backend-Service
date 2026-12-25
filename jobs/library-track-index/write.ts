/**
 * The write pass of jobs/library-track-index: turns each page of pins into rows
 * of `library_track_data` and `library_track_index`, keyed on `library.id`.
 * It deletes nothing.
 */

import { createHash } from 'node:crypto';
import type { PinnedTracklist } from '@wxyc/lml-client';
import { errorMessageWithCause, type createJobLogger } from '@wxyc/observability/job-logger';
import {
  analyzeTrackTables,
  loadStoredRows,
  pinnedPages,
  writeTrackRows,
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

/** Walk the whole id set and write what changed, one page per transaction. */
export const runWritePass = async (lookup: PinnedLookup, pageSize: number, log: Log) => {
  const counts = {
    /** Records written to both tables: new, with changed tracks, or missing their index row. */
    written: 0,
    /** Records whose source, batch or release changed and whose tracks did not. */
    data_only: 0,
    unchanged: 0,
    /** Non-empty rows kept although LML returned nothing to replace them with. */
    kept: 0,
  };
  const analyze = async () => {
    if (counts.written + counts.data_only > 0) {
      await analyzeTrackTables();
    }
  };
  try {
    for await (const { records, results } of pinnedPages(lookup, pageSize)) {
      const stored = new Map(
        (await loadStoredRows(records.map((record) => record.id))).map((row) => [row.library_id, row])
      );
      const moved: TrackRow[] = [];
      const retracked: TrackRow[] = [];
      for (const [i, { id, legacy_release_id }] of records.entries()) {
        const { pin } = results[i];
        const old = stored.get(id);
        const row = pin?.in_cache ? toRow(id, pin) : null;
        if (!row?.tracks.length && old && old.fingerprint !== EMPTY_FINGERPRINT) {
          const reason = !pin ? 'no_pin' : row ? 'empty_tracklist' : 'not_in_cache';
          log('warn', 'kept', 'kept the stored tracks', { library_id: id, legacy_release_id, reason });
          counts.kept += 1;
        } else if (row) {
          if (old?.fingerprint !== row.fingerprint || old.indexed_id === null) {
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
        await writeTrackRows(retracked, moved);
        counts.written += retracked.length;
        counts.data_only += moved.length;
      }
      log('info', 'write_page', 'page written', { ...counts });
    }
  } catch (err) {
    // The run's own failure is the one to report.
    await analyze().catch((analyzeErr: unknown) => {
      log('warn', 'analyze_failed', `ANALYZE failed: ${errorMessageWithCause(analyzeErr)}`);
    });
    throw err;
  }
  await analyze();
  return counts;
};
