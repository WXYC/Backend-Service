/**
 * Child-process driver for `tests/integration/library-query-shared-matcher-alias.spec.js`: runs the real
 * `searchLibrary` with the flags the spec sets, against the spec's database.
 *
 * Usage: `tsx run-shared-matcher-alias-search.ts <JSON { queries, shares }>`. Each query is `searchLibrary` params and
 * each shares entry is `[pageSize, names, aliases, tracks, exact?, oneSongs?, guesses?]`. Prints one `SEARCH_RESULT:{ answers, shares }` line: a
 * query answers `{ total, rows: [{ id, artist, alias, track, hints }] }`, where `artist` is the filed name, `alias` is the variant that brought the row in,
 * `track` the first hint's title and `hints` the row's `matched_via`; a shares entry answers the first page's `[names, aliases, tracks]`, with `oneSongs` as its sixth value the one-song share after them, and with `guesses` as its seventh the guesses' share after that. A query with
 * `view: true` goes to `searchLibraryViewRows`, `GET /library/`'s search, with `q` and `limit`; its rows are also returned whole as `views`.
 */

import { closeDatabaseConnection, db } from '@wxyc/database';
import { sql } from 'drizzle-orm';
import { searchLibrary, searchLibraryViewRows } from '../../apps/backend/services/library-search.service.js';
import { firstPageShares } from '../../apps/backend/services/library-shared-matcher.service.js';
import { runDriver } from './run-driver.js';

type Query = Partial<Parameters<typeof searchLibrary>[0]> & { q: string; view?: boolean };
/** What both searches' rows have. */
type Row = Pick<
  Awaited<ReturnType<typeof searchLibraryViewRows>>[number],
  'id' | 'artist_name' | 'matched_via' | 'matched_via_alias'
>;

const main = async (): Promise<void> => {
  const { queries = [], shares = [] } = JSON.parse(process.argv[2]) as {
    queries?: Query[];
    shares?: [number, number, number, number, number?, number?, number?][];
  };
  const answers = [];
  for (const { view, ...query } of queries) {
    const views = view ? await searchLibraryViewRows(query.q, query.limit ?? 100) : undefined;
    const { results, total }: { results: Row[]; total: number } = views
      ? { results: views, total: views.length }
      : await searchLibrary({ page: 0, limit: 100, sort: 'relevance', order: 'asc', ...query });
    const rows = results.map(({ id, artist_name, matched_via_alias, matched_via }) => ({
      id,
      artist: artist_name,
      alias: matched_via_alias?.[0].matched_variant ?? null,
      track: matched_via?.[0]?.title ?? null,
      hints: matched_via ?? null,
    }));
    answers.push({ total, rows, views });
  }
  const shared = [];
  for (const [pageSize, ...counts] of shares) {
    const [names, aliases, tracks, exact, oneSongs, guesses] = counts.map((count) => sql`${count}::int`);
    const [n, a, t, o, g] = firstPageShares(pageSize, names, aliases, tracks, exact, oneSongs, guesses);
    const [row] = await db.execute(sql`SELECT ${n} AS n, ${a} AS a, ${t} AS t, ${o} AS o, ${g ?? sql`0`} AS g`);
    const places = oneSongs ? [row.n, row.a, row.t, row.o] : [row.n, row.a, row.t];
    shared.push(guesses ? [...places, row.g] : places);
  }
  console.log(`SEARCH_RESULT:${JSON.stringify({ answers, shares: shared })}`);
  await closeDatabaseConnection();
};

runDriver(main);
