/**
 * One-shot fill of `library.label` and `label_id` (BS#2672): the command line.
 * The importable core is `run.ts`.
 *
 *   docker run --rm --env-file .env -v <folder>:/out <image> --manifest /out/dry-run.jsonl
 *   docker run --rm --env-file .env -v <folder>:/out <image> --execute --manifest /out/before.jsonl
 *   docker run --rm --env-file .env -v <folder>:/out <image> [--execute] --undo /out/before.jsonl
 *
 * Dry run by default. A manifest file is never overwritten.
 * Exit codes: 0 a passing dry run, a complete apply or an undo; 1 bad arguments, a failed gate or an error.
 *
 * Environment: the standard DB_* variables, plus WXYC_SCHEMA_NAME (default `wxyc_schema`).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDatabaseConnection, createPostgresClient } from '@wxyc/database';

import { parseArgs } from './args.js';
import { EXPECTED } from './expected.js';
import { parseFiles } from './files.js';
import { parseUndoManifest } from './manifest.js';
import { runApply, runUndo } from './run.js';

const TAG = '[library-label-backfill]';
/** The two TSVs sit beside `dist/`. */
const DATA = join(dirname(fileURLToPath(import.meta.url)), '..');

const main = async () => {
  const { mode, execute, manifest } = parseArgs(process.argv.slice(2));
  const schema = process.env.WXYC_SCHEMA_NAME || 'wxyc_schema';
  const log = (line: string) => console.log(`${TAG} ${line}`);
  const sql = createPostgresClient({
    applicationName: 'wxyc-library-label-backfill',
    max: 1,
    statementTimeoutMs: 300_000,
  });
  try {
    if (mode === 'undo') {
      await runUndo(sql, { schema, execute, log, manifest: parseUndoManifest(readFileSync(manifest, 'utf8')) });
      return;
    }
    const missing = ['label-mapping.tsv', 'label-evidence.tsv'].filter((file) => !existsSync(join(DATA, file)));
    if (missing.length > 0) {
      log(`REFUSED, nothing written: ${missing.join(' and ')} not found in ${DATA}`);
      process.exitCode = 1;
      return;
    }
    const result = await runApply(sql, {
      schema,
      execute,
      log,
      expected: EXPECTED,
      files: parseFiles(readFileSync(join(DATA, 'label-mapping.tsv')), readFileSync(join(DATA, 'label-evidence.tsv'))),
      // 'wx' refuses an existing file: an earlier manifest may be the only record of what a run wrote.
      writeManifest: (jsonl) => {
        writeFileSync(manifest, jsonl, { flag: 'wx', flush: true });
        log(`manifest written to ${manifest}`);
      },
    });
    if (result.status === 'refused') {
      process.exitCode = 1;
    }
  } finally {
    // Close both pools even if one refuses, and log a teardown failure without letting it replace the run's own error.
    for (const closed of await Promise.allSettled([sql.end(), closeDatabaseConnection()])) {
      if (closed.status === 'rejected') {
        console.error(`${TAG} pool teardown failed:`, closed.reason);
      }
    }
  }
};

main().catch((err) => {
  console.error(`${TAG} Fatal error:`, err);
  // exitCode, not process.exit(), so buffered log output is flushed before the process ends.
  process.exitCode = 1;
});
