/**
 * Print the share of the listed records that pass the rule on the archived dump
 * (BS#2672). Read-only, and it queries no database.
 *
 * Usage:
 *   npx tsx jobs/library-label-backfill/measure.ts --dump <path-to.sql.gz>
 *
 * See the README for the two things to set up first.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadArchive } from './archive.js';
import { measureRule } from './measure-rule.js';

const HERE = dirname(fileURLToPath(import.meta.url));

async function main(): Promise<void> {
  const flag = process.argv.indexOf('--dump');
  const dump = flag === -1 ? undefined : process.argv[flag + 1];
  if (dump === undefined) {
    throw new Error('--dump <path-to-mysqldump.sql.gz> is required');
  }

  const listed = readFileSync(join(HERE, 'label-mapping.tsv'), 'utf8')
    .split('\n')
    .slice(1)
    .filter((line) => line !== '')
    .map((line) => Number(line.split('\t')[0]));

  const { records, evidence } = await loadArchive(dump, new Set(listed));
  const { found, passed, failed } = measureRule(listed, records, evidence);

  console.log(`listed ${listed.length}, found ${found}, passed ${passed}`);
  console.log(`share ${((passed / found) * 100).toFixed(2)}%`);
  console.log(
    `failed ${found - passed}; by check missed on each one's closest row: ` +
      `artist ${failed.artist}, title ${failed.title}, live/remix ${failed.liveRemix}, numbers ${failed.numbers}`
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
