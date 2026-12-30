/**
 * library-track-index (BS#3752, BS#3753, tracker BS#3738): fills
 * `library_track_data` and `library_track_index` under `library.id` from each
 * record's compilation rows, else its pinned Discogs tracklist, which LML serves
 * by legacy id, else its album metadata tracklist.
 *
 * With no arguments, which is how the nightly cron runs it, it makes two passes
 * over the whole catalog: a read-only counting pass, then the write pass
 * (`write.ts`), which ends by removing the rows of records that have lost their
 * source.
 * `--dry-run` is the counting pass alone, plus what the floors would decide. Any
 * other arguments are refused. Any failed page, a 503 included, ends the run
 * with exit 1, keeping the pages already written and deleting nothing not
 * already deleted: a partial pass must never read as "these records have no
 * pin". A floor that refuses the run ends it with exit 1 too.
 *
 * With LIBRARY_TRACK_INDEX_TYPO_LISTS_ENABLED on, the write pass also brings the
 * song title, song word and search text lists (`typo-lists.ts`) in line with the
 * stored rows, and `--dry-run` counts what that would change.
 *
 * Invocation:
 *   docker run --rm --env-file .env -e LIBRARY_TRACK_INDEX_REFRESH_ENABLED=true <image> [--dry-run]
 *
 * Required env: LIBRARY_METADATA_URL, LML_API_KEY, DB_* (postgres connection).
 * LIBRARY_TRACK_INDEX_REFRESH_ENABLED and LIBRARY_TRACK_INDEX_TYPO_LISTS_ENABLED default off.
 */

import { closeDatabaseConnection } from '@wxyc/database';
import { PINNED_TRACKLISTS_BATCH_CAP, getPinnedTracklists } from '@wxyc/lml-client';
import { createJobLogger, errorMessageWithCause as errorMessage } from '@wxyc/observability/job-logger';
import { pinnedPages, type PinnedLookup, type PinnedRecord } from './query.js';
import { previewTypoLists, reconcileTypoLists } from './typo-lists.js';
import { checkFloors, removals, runWritePass } from './write.js';

const JOB_NAME = 'library-track-index' as const;
export const ENABLED_ENV = 'LIBRARY_TRACK_INDEX_REFRESH_ENABLED';
export const TYPO_LISTS_ENV = 'LIBRARY_TRACK_INDEX_TYPO_LISTS_ENABLED';

const { initLogger, log, captureError, closeLogger } = createJobLogger({ jobName: JOB_NAME });

const emptyCounts = () => ({
  ids_sent: 0,
  pages: 0,
  pins: 0,
  /** Pins in the discogs-cache with at least one track. */
  pins_with_tracks: 0,
  /** Pins in the discogs-cache whose tracklist is empty. */
  pins_without_tracks: 0,
  /** Pins whose release the discogs-cache does not hold, so their tracks are unknown. */
  pins_outside_cache: 0,
  no_pin: 0,
  skipped_discogs_unavailable: 0,
  tracks: 0,
});

type Counts = ReturnType<typeof emptyCounts>;

const tally = (counts: Counts, records: PinnedRecord[]): void => {
  counts.pages += 1;
  for (const { discogs_unavailable, pin } of records) {
    if (discogs_unavailable) {
      counts.skipped_discogs_unavailable += 1;
      continue;
    }
    counts.ids_sent += 1;
    if (!pin) {
      counts.no_pin += 1;
      continue;
    }
    counts.pins += 1;
    if (!pin.in_cache) {
      counts.pins_outside_cache += 1;
      continue;
    }
    counts[pin.tracks.length > 0 ? 'pins_with_tracks' : 'pins_without_tracks'] += 1;
    counts.tracks += pin.tracks.length;
  }
};

const lookup: PinnedLookup = (ids) => getPinnedTracklists(ids, { caller: JOB_NAME });

/**
 * The counting pass: read every pin, write nothing. With `countRemovals`, also
 * count the records whose pin is gone and the rows that would be deleted.
 */
const runDryRun = async (countRemovals: boolean) => {
  const counts = emptyCounts();
  const found = { removed_pins: 0, pin_deletes: 0, other_deletes: 0 };
  for await (const records of pinnedPages(lookup, PINNED_TRACKLISTS_BATCH_CAP)) {
    tally(counts, records);
    if (countRemovals) {
      for (const [key, n] of Object.entries(await removals(records))) {
        found[key as keyof typeof found] += n;
      }
    }
    log('info', 'page', `page ${counts.pages} read`, { ids_sent: counts.ids_sent });
  }
  return { counts, ...found };
};

/** Entry point: check the gates, run, log the outcome, close the logger and the pool. */
export const main = async (args: readonly string[] = process.argv.slice(2)): Promise<void> => {
  initLogger({ repo: 'Backend-Service', tool: JOB_NAME });
  try {
    process.exitCode = 0;
    if (process.env[ENABLED_ENV] !== 'true') {
      log('info', 'disabled', `${ENABLED_ENV} is not 'true'; nothing was read or written`);
      return;
    }
    const dryRun = args.length === 1 && args[0] === '--dry-run';
    if (args.length > 0 && !dryRun) {
      throw new Error(
        `unknown arguments, so nothing was written; pass none, or --dry-run alone (got ${JSON.stringify(args)})`
      );
    }
    const typoLists = process.env[TYPO_LISTS_ENV] === 'true';
    const { counts, removed_pins, pin_deletes, other_deletes } = await runDryRun(dryRun);
    if (dryRun) {
      const floors = await checkFloors(counts);
      // Only a lost pin waits for the count floor; the pass floor stops every delete.
      const would_delete = floors.pass_floor_holds ? other_deletes + (floors.deletes_allowed ? pin_deletes : 0) : 0;
      const held = floors.deletes_allowed ? 0 : removed_pins;
      // A refused pass floor leaves the lists alone, so there is nothing to count.
      const typo_lists = typoLists && floors.pass_floor_holds ? await previewTypoLists() : undefined;
      const report = { ...counts, removed_pins, ...floors, would_delete, held, ...(typo_lists && { typo_lists }) };
      log('info', 'finished', 'DRY RUN done; nothing was written', report);
      return;
    }
    log('info', 'counted', 'counting pass done; starting the write pass', { ...counts });
    let typo_lists: Awaited<ReturnType<typeof reconcileTypoLists>> | undefined;
    const afterWrites = async () => {
      typo_lists = await reconcileTypoLists(log);
    };
    const written = await runWritePass(
      lookup,
      PINNED_TRACKLISTS_BATCH_CAP,
      log,
      counts,
      typoLists ? afterWrites : undefined
    );
    log('info', 'finished', 'write run done', { ...counts, ...written, ...(typo_lists && { typo_lists }) });
  } catch (err) {
    captureError(err, 'main');
    log('error', 'failed', `${JOB_NAME} failed: ${errorMessage(err)}`);
    process.exitCode = 1;
  } finally {
    await closeLogger();
    await closeDatabaseConnection();
  }
};

// Guard the auto-invoke so jest's module load doesn't fire a stray run.
if (process.env.NODE_ENV !== 'test') {
  void main();
}
