/**
 * One-shot repair of double-encoded text in `compilation_track_artist` (BS#1996) — CLI entrypoint. The importable core
 * is `run.ts`.
 *
 *   docker run --rm --env-file .env -v "$PWD/repair:/out" <image> --manifest /out/plan.jsonl
 *   docker run --rm --env-file .env -v "$PWD/repair:/out" <image> \
 *     --execute --expect-deletes <n> --expect-updates <m> --manifest /out/before.jsonl
 *
 * Dry run by default: classifies every damaged row, writes the JSONL manifest and writes nothing to the database.
 * `--execute` writes only when both counts match what it is about to do, and never overwrites a manifest file.
 * Exit codes: 0 dry run or a complete apply, 1 bad arguments, refused counts, skipped rows or an error.
 *
 * Environment: the standard DB_* variables, plus WXYC_SCHEMA_NAME (default `wxyc_schema`).
 */

import { writeFileSync } from 'node:fs';
import { closeDatabaseConnection, createPostgresClient } from '@wxyc/database';
import { parseArgs } from './args.js';
import { runRepair } from './run.js';

const TAG = '[compilation-credit-encoding-repair]';

const main = async () => {
  const { manifest, execute } = parseArgs(process.argv.slice(2));
  const schema = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
  const sql = createPostgresClient({
    applicationName: 'wxyc-compilation-credit-encoding-repair',
    max: 1,
    statementTimeoutMs: 300_000,
  });
  try {
    const result = await runRepair(sql, {
      schema,
      execute,
      log: (line) => console.log(`${TAG} ${line}`),
      // 'wx' refuses an existing file: an earlier manifest may be the only copy of the rows it lists.
      writeManifest: (jsonl) => {
        if (manifest === undefined) {
          process.stdout.write(jsonl);
          return;
        }
        writeFileSync(manifest, jsonl, { flag: 'wx', flush: true });
        console.log(`${TAG} manifest written to ${manifest}`);
      },
    });
    const skipped = result.applied ? result.applied.skippedDeletes + result.applied.skippedUpdates : 0;
    if (result.status === 'refused' || skipped > 0) process.exitCode = 1;
  } finally {
    // Close both pools even if one refuses, and log a teardown failure without letting it replace the run's own error.
    for (const closed of await Promise.allSettled([sql.end(), closeDatabaseConnection()])) {
      if (closed.status === 'rejected') console.error(`${TAG} pool teardown failed:`, closed.reason);
    }
  }
};

main().catch((err) => {
  console.error(`${TAG} Fatal error:`, err);
  // exitCode, not process.exit(), so buffered log output is flushed before the process ends.
  process.exitCode = 1;
});
