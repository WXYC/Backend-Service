/**
 * Child-process driver for `tests/integration/library-query-shared-matcher.spec.js` (WXYC/Backend-Service#3741).
 *
 * The flag is a process-wide env var, and turning it on for the CI backend would change every other catalog spec, so
 * the spec runs the real `searchLibrary` here against the same database instead.
 *
 * Usage: `tsx run-shared-matcher-search.ts <JSON array of { q, and any other `searchLibrary` params }>`. Prints one
 * `SEARCH_RESULT:[{ total, rows: [{ id, rotation_bin }] }]` line, one entry per query. A track-fallback row also has its
 * `plays`. A query with `levels: true` also answers `levels`, the flat-first path's `page_level` by record id.
 */

import { closeDatabaseConnection } from '@wxyc/database';
import { sql } from 'drizzle-orm';
import { searchLibrary } from '../../apps/backend/services/library-search.service.js';
import { planBranches, searchFlatFirst } from '../../apps/backend/services/library-shared-matcher.service.js';
import { CATALOG_PARSER_CONFIG, parseSearchQuery } from '../../apps/backend/services/search-parser.service.js';

type Query = Partial<Parameters<typeof searchLibrary>[0]> & { q: string; levels?: boolean };

const main = async (): Promise<void> => {
  const queries = JSON.parse(process.argv[2]) as Query[];
  const answers = [];
  for (const { levels, ...query } of queries) {
    const params = { page: 0, limit: 100, sort: 'album' as const, order: 'asc' as const, ...query };
    const { results, total } = await searchLibrary(params);
    const rows = results.map(({ id, rotation_bin, plays, matched_via }) =>
      matched_via ? { id, rotation_bin, plays } : { id, rotation_bin }
    );
    if (!levels) {
      answers.push({ total, rows });
      continue;
    }
    const flat = await searchFlatFirst(planBranches(parseSearchQuery(params.q, CATALOG_PARSER_CONFIG)), params, {
      projection: sql`library_artist_view.id, library_artist_view.rotation_bin`,
      joins: sql``,
    });
    const levelRows = flat.rows as { id: number; page_level: number }[];
    answers.push({ total, rows, levels: Object.fromEntries(levelRows.map((row) => [row.id, row.page_level])) });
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
