/**
 * Child-process driver for `tests/integration/library-query-shared-matcher.spec.js` (WXYC/Backend-Service#3741).
 *
 * The flag is a process-wide env var, and turning it on for the CI backend would change every other catalog spec, so
 * the spec runs the real `searchLibrary` here against the same database instead.
 *
 * Usage: `tsx run-shared-matcher-search.ts <JSON array of { q, and any other `searchLibrary` params }>`. Prints one
 * `SEARCH_RESULT:[{ total, rows: [{ id, rotation_bin }] }]` line, one entry per query.
 */

import { closeDatabaseConnection } from '@wxyc/database';
import { searchLibrary } from '../../apps/backend/services/library-search.service.js';

type Query = Partial<Parameters<typeof searchLibrary>[0]> & { q: string };

const main = async (): Promise<void> => {
  const queries = JSON.parse(process.argv[2]) as Query[];
  const answers = [];
  for (const query of queries) {
    const { results, total } = await searchLibrary({ page: 0, limit: 100, sort: 'album', order: 'asc', ...query });
    answers.push({ total, rows: results.map(({ id, rotation_bin }) => ({ id, rotation_bin })) });
  }
  console.log(`SEARCH_RESULT:${JSON.stringify(answers)}`);
  await closeDatabaseConnection();
};

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
