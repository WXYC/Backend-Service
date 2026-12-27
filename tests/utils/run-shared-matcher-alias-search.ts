/**
 * Child-process driver for `tests/integration/library-query-shared-matcher-alias.spec.js`: runs the real
 * `searchLibrary` with the flags the spec sets, against the spec's database.
 *
 * Usage: `tsx run-shared-matcher-alias-search.ts <JSON { queries, shares }>`. Each query is `searchLibrary` params and
 * each shares entry is `[pageSize, names, aliases, tracks]`. Prints one `SEARCH_RESULT:{ answers, shares }` line: a
 * query answers `{ total, rows: [{ id, artist, alias, track }] }`, where `artist` is the filed name, `alias` is the variant that brought the row in and
 * `track` the fallback's matched title; a shares entry answers the first page's `[names, aliases, tracks]`.
 */

import { closeDatabaseConnection, db } from '@wxyc/database';
import { sql } from 'drizzle-orm';
import { searchLibrary } from '../../apps/backend/services/library-search.service.js';
import { firstPageShares } from '../../apps/backend/services/library-shared-matcher.service.js';
import { runDriver } from './run-driver.js';

type Query = Partial<Parameters<typeof searchLibrary>[0]> & { q: string };

const main = async (): Promise<void> => {
  const { queries = [], shares = [] } = JSON.parse(process.argv[2]) as {
    queries?: Query[];
    shares?: [number, number, number, number][];
  };
  const answers = [];
  for (const query of queries) {
    const { results, total } = await searchLibrary({ page: 0, limit: 100, sort: 'relevance', order: 'asc', ...query });
    const rows = results.map(({ id, artist_name, matched_via_alias, matched_via }) => ({
      id,
      artist: artist_name,
      alias: matched_via_alias?.[0].matched_variant ?? null,
      track: matched_via?.[0]?.title ?? null,
    }));
    answers.push({ total, rows });
  }
  const shared = [];
  for (const [pageSize, ...counts] of shares) {
    const [names, aliases, tracks] = counts.map((count) => sql`${count}::int`);
    const [n, a, t] = firstPageShares(pageSize, names, aliases, tracks);
    const [row] = await db.execute(sql`SELECT ${n} AS n, ${a} AS a, ${t} AS t`);
    shared.push([row.n, row.a, row.t]);
  }
  console.log(`SEARCH_RESULT:${JSON.stringify({ answers, shares: shared })}`);
  await closeDatabaseConnection();
};

runDriver(main);
