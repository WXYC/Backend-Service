/**
 * The write pass of jobs/library-track-index: gives each record the row that
 * `source.ts` decides on, under `library.id`, a page at a time, then visits again
 * the records whose rows are to be removed or whose pin is gone. The floors that
 * stop a damaged source from doing harm live here too.
 */

import { errorMessageWithCause, type createJobLogger } from '@wxyc/observability/job-logger';
import {
  SEARCH_TEXT_CAP_BYTES,
  analyzeTrackTables,
  askPins,
  countRowsWithRelease,
  loadCompilationRows,
  loadStoredRows,
  pinnedPages,
  searchText,
  settleTrackRows,
  writeTrackRows,
  type Executor,
  type PinnedLookup,
  type PinnedRecord,
  type StoredRow,
  type TrackRow,
} from './query.js';
import { compilationTracks, decide, pinLost, type Verdict } from './source.js';

type Log = ReturnType<typeof createJobLogger>['log'];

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

/** What is known about each of these records: two queries for the whole set. */
const gather = async (records: PinnedRecord[], from?: Executor) => {
  const ids = records.map((record) => record.id);
  const compilation = compilationTracks(await loadCompilationRows(ids, from));
  const stored = new Map((await loadStoredRows(ids, from)).map((row) => [row.library_id, row]));
  return records.map((record) => ({
    record,
    library_id: record.id,
    flagged: record.discogs_unavailable,
    pin: record.pin,
    compilation: compilation.get(record.id) ?? [],
    stored: stored.get(record.id),
  }));
};

/** What a write run would find to remove on one page, if the floors allowed it. */
export const removals = async (records: PinnedRecord[]) => {
  const found = { removed_pins: 0, pin_deletes: 0, other_deletes: 0 };
  for (const known of await gather(records)) {
    const lost = pinLost(known);
    found.removed_pins += Number(lost);
    if (known.stored && decide(known, true).row === null) {
      found[lost ? 'pin_deletes' : 'other_deletes'] += 1;
    }
  }
  return found;
};

const changeOf = (row: TrackRow, old: StoredRow | undefined) => {
  if (old?.fingerprint !== row.fingerprint || old.indexed_id === null) {
    return 'written';
  }
  const moved =
    old.source !== row.source ||
    old.source_batch !== row.source_batch ||
    old.discogs_release_id !== row.discogs_release_id;
  return moved ? 'data_only' : 'unchanged';
};

const emptyBatch = () => ({ retracked: [] as TrackRow[], moved: [] as TrackRow[], gone: [] as number[] });

/**
 * Walk the whole id set and write what changed, one page per transaction, then
 * visit again what is to be removed. Throws when a floor refuses the run.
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
    /** Stored rows left as they are although LML returned nothing to replace them with, or a pin came back. */
    kept: 0,
    /** Records whose rows were deleted. */
    deleted: 0,
    /** Records whose pin is gone, left as they are by the count floor or on a first run. */
    held: 0,
    /** Records deleted from `library` between being read and being written. */
    record_gone: 0,
  };
  const add = (done: Partial<typeof counts>) => {
    for (const [key, n] of Object.entries(done)) {
      counts[key as keyof typeof counts] += n;
    }
  };
  const keep = (record: PinnedRecord, reason: string, stored?: StoredRow) => {
    const { id: library_id, legacy_release_id } = record;
    const noIndex = stored?.indexed_id === null && { indexed: false };
    log('warn', 'kept', 'kept the stored tracks', { library_id, legacy_release_id, reason, ...noIndex });
    counts.kept += 1;
  };
  /** Adds the row a verdict asks for to `batch`. Deletes are the caller's to place. */
  const take = (
    { record, stored }: { record: PinnedRecord; stored?: StoredRow },
    { row, kept }: Verdict,
    batch: ReturnType<typeof emptyBatch>
  ) => {
    if (kept) {
      keep(record, kept, stored);
    }
    if (!row) {
      return;
    }
    const change = changeOf(row, stored);
    if (change === 'unchanged') {
      counts.unchanged += 1;
    } else if (change === 'data_only') {
      batch.moved.push(row);
    } else {
      if (Buffer.byteLength(searchText(row.tracks)) > SEARCH_TEXT_CAP_BYTES) {
        const { id: library_id, legacy_release_id } = record;
        log('warn', 'text_capped', 'search text cut to the cap', { library_id, legacy_release_id });
      }
      batch.retracked.push(row);
    }
  };
  const analyze = async () => {
    if (counts.written + counts.data_only + counts.deleted > 0) {
      await analyzeTrackTables();
    }
  };
  /** Records whose pin is gone, and records that are to hold no row. */
  const lost: { record: PinnedRecord; stored?: StoredRow }[] = [];
  const doomed: typeof lost = [];
  /** `pins - pins_outside_cache`, as this pass sees it. */
  let pinsInCache = 0;
  /** What the count floor refused, if it did: the pins in the cache, and which pass saw them. */
  let short = floors.count_floor_holds ? null : { pins: floors.pins_in_cache, pass: 'counting' };
  try {
    for await (const records of pinnedPages(lookup, pageSize)) {
      pinsInCache += records.filter(({ pin }) => pin?.in_cache).length;
      const batch = emptyBatch();
      for (const known of await gather(records)) {
        const verdict = decide(known, false);
        const { record, stored } = known;
        if (verdict.later) {
          lost.push({ record, stored });
        }
        if (verdict.row === null && stored) {
          doomed.push({ record, stored });
        }
        take(known, verdict, batch);
      }
      if (batch.retracked.length + batch.moved.length > 0) {
        add(await writeTrackRows(batch.retracked, batch.moved));
      }
      log('info', 'write_page', 'page written', { ...counts });
    }
    // Deletes wait for the last page: a page that fails must leave every row in place.
    // The count floor again, on what this pass saw: pins can be lost after the counting pass.
    if (!short && lost.length > 0 && !meetsCountFloor(pinsInCache, floors.previous_pins_in_cache)) {
      short = { pins: pinsInCache, pass: 'write' };
    }
    const allowed = floors.deletes_allowed && !short;
    if (!allowed) {
      for (const { record, stored } of lost) {
        keep(record, 'no_pin', stored);
      }
      counts.held = lost.length;
    }
    const again = allowed ? [...doomed, ...lost] : doomed;
    for (let i = 0; i < again.length; i += pageSize) {
      const before = again.slice(i, i + pageSize).map(({ record }) => record);
      // Asked again: a pin can be set while the run is in progress.
      const asked = await askPins(lookup, before);
      const still = new Map(asked.map((record) => [record.id, record]));
      for (const [j, record] of asked.entries()) {
        if (!before[j].pin && record.pin) {
          keep(record, 'pin_added');
          still.delete(record.id);
        }
      }
      add(
        await settleTrackRows([...still.keys()], async (tx, live) => {
          // A record whose flag changed during the run was asked about wrongly, so the next run takes it.
          const same = live.flatMap(({ id, discogs_unavailable }) => {
            const record = still.get(id);
            return record?.discogs_unavailable === discogs_unavailable ? [record] : [];
          });
          const batch = emptyBatch();
          for (const known of await gather(same, tx)) {
            const verdict = decide(known, allowed);
            if (verdict.row === null && known.stored) {
              batch.gone.push(known.library_id);
            }
            take(known, verdict, batch);
          }
          return batch;
        })
      );
      log('info', 'delete_batch', 'batch visited again', { ...counts });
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
      `count floor held ${counts.held} delete(s) or pin removal(s): ${short.pins} pins in the discogs-cache in the ${short.pass} pass, under 95% of the previous ${floors.previous_pins_in_cache}`
    );
  }
  return counts;
};
