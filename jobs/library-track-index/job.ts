/**
 * library-track-index (BS#3752, tracker BS#3738): reads each library record's
 * pinned Discogs tracklist from LML, in pages of legacy ids, and reports counts.
 *
 * `--dry-run` is the only mode. There is no write mode yet (BS#3753 adds the
 * writes), so this build reads `library` and LML and writes nothing. Any failed
 * page, a 503 included, ends the run with exit 1: a partial pass must never
 * read as "these records have no pin".
 *
 * Invocation:
 *   docker run --rm --env-file .env -e LIBRARY_TRACK_INDEX_REFRESH_ENABLED=true <image> --dry-run
 *
 * Required env: LIBRARY_METADATA_URL, LML_API_KEY, DB_* (postgres connection).
 * LIBRARY_TRACK_INDEX_REFRESH_ENABLED defaults off.
 */

import { closeDatabaseConnection } from '@wxyc/database';
import { PINNED_TRACKLISTS_BATCH_CAP, getPinnedTracklists, type PinnedTracklistsResult } from '@wxyc/lml-client';
import { createJobLogger, errorMessageWithCause as errorMessage } from '@wxyc/observability/job-logger';
import { countDiscogsUnavailable, loadLegacyIdPage } from './query.js';

const JOB_NAME = 'library-track-index' as const;
export const ENABLED_ENV = 'LIBRARY_TRACK_INDEX_REFRESH_ENABLED';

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

const tally = (counts: Counts, results: PinnedTracklistsResult[]): void => {
  counts.pages += 1;
  counts.ids_sent += results.length;
  for (const { pin } of results) {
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

/** Page the whole id set through LML, one request at a time. */
const runDryRun = async (): Promise<Counts> => {
  const counts = emptyCounts();
  counts.skipped_discogs_unavailable = await countDiscogsUnavailable();
  let after: number | null = null;
  for (;;) {
    const page = await loadLegacyIdPage(after, PINNED_TRACKLISTS_BATCH_CAP);
    if (page.length === 0) {
      return counts;
    }
    // LML sees legacy ids only. The client rejects a response that is not index-aligned
    // with the request, so result i belongs to the record page[i].id.
    const ids = page.map((record) => record.legacy_release_id);
    tally(counts, await getPinnedTracklists(ids, { caller: JOB_NAME }));
    log('info', 'page', `page ${counts.pages} read`, { ids_sent: counts.ids_sent });
    after = ids[ids.length - 1];
  }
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
    if (args.length !== 1 || args[0] !== '--dry-run') {
      throw new Error(
        `this build has no write mode, so nothing was written; pass --dry-run and nothing else (got ${JSON.stringify(args)})`
      );
    }
    log('info', 'finished', 'DRY RUN done; nothing was written', { ...(await runDryRun()) });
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
