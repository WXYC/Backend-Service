/**
 * Child-process driver for `tests/integration/library-query-song-title-typo.spec.js`, against the spec's database.
 *
 * Usage: `tsx run-song-title-typo-search.ts <JSON { tracks, queries, explain, leak, closeness, songReads }>`, each part optional and run
 * in this order:
 * - `tracks`: rows for `writeTrackRows`, after which the four typo lists are brought in line, both by
 *   `jobs/library-track-index`'s own code.
 * - `queries`: `searchLibrary` params, or with `view: true` the `q`, `limit` and `on_streaming` of
 *   `searchLibraryViewRows`, `GET /library/`'s search. Each answers `{ closest, total, rows: [{ id, hints }] }`, with no
 *   `total` for the view search.
 * - `explain`: typed texts, each answered with the lines of `EXPLAIN (ANALYZE)` of the ranking statement.
 * - `leak`: a typed text. Answers the name guess's ids before and after the step ran for it on every pooled
 *   connection, and each connection's similarity threshold and statement timeout afterwards.
 *
 * - `closeness`: arguments of `rankByCloseness`, `songs` as entries. Each answers the ids in the order returned.
 *
 * - `songReads`: the read of a corrected song title's songs, for the record with the album title `album`, as a record
 *   of the word correction with no corrected title. Each answers the titles of the songs that show the record and of
 *   those that only rank it.
 *
 * Prints one `SEARCH_RESULT:{ answers, plans, leaked, ranked, songReads }` line.
 */

import { closeDatabaseConnection, db, library, library_track_data } from '@wxyc/database';
import { sql } from 'drizzle-orm';
import type { TrackMatchHint } from '@wxyc/shared/dtos';
import { reconcileTypoLists } from '../../jobs/library-track-index/typo-lists.js';
import { writeTrackRows, type TrackRow } from '../../jobs/library-track-index/query.js';
import { searchLibrary, searchLibraryViewRows } from '../../apps/backend/services/library-search.service.js';
import { searchLibraryByTrigramBoth } from '../../apps/backend/services/library.service.js';
import {
  correctSongTitle,
  rankByCloseness,
  songTitleTypoStatement,
} from '../../apps/backend/services/library-song-title-typo.service.js';
import { readCorrectedSongs } from '../../apps/backend/services/library-track-hints.service.js';
import { runDriver } from './run-driver.js';

type Query = Partial<Parameters<typeof searchLibrary>[0]> & { q: string; view?: boolean };
/** What both searches' rows have. */
type Row = Pick<Awaited<ReturnType<typeof searchLibraryViewRows>>[number], 'id' | 'matched_via'>;
type Ranked = Parameters<typeof rankByCloseness>;
type Closeness = { q: string; names: Ranked[1]; corrected: Ranked[2]; songs: [number, TrackMatchHint[]][] };
type SongRead = { album: string; alternatives: string[] };
type Input = {
  tracks?: TrackRow[];
  queries?: Query[];
  explain?: string[];
  leak?: string;
  closeness?: Closeness[];
  songReads?: SongRead[];
};

const CONNECTIONS = 10;
const nameGuess = async (q: string) => (await searchLibraryByTrigramBoth(q, 20, undefined, {})).map((row) => row.id);

const main = async (): Promise<void> => {
  const input = JSON.parse(process.argv[2]) as Input;
  const { tracks, queries = [], explain = [], leak, closeness = [], songReads = [] } = input;
  if (tracks) {
    await writeTrackRows(tracks, []);
    await reconcileTypoLists(() => {});
  }
  const answers = [];
  for (const { view, ...query } of queries) {
    const answer = view
      ? { results: await searchLibraryViewRows(query.q, query.limit ?? 5, query.on_streaming) }
      : await searchLibrary({ page: 0, limit: 5, sort: 'relevance', order: 'asc', ...query });
    answers.push({
      closest: 'closest_spelling' in answer ? answer.closest_spelling : false,
      total: 'total' in answer ? answer.total : undefined,
      rows: (answer.results as Row[]).map(({ id, matched_via }) => ({ id, hints: matched_via ?? null })),
    });
  }
  const plans = [];
  for (const q of explain) {
    const lines = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('pg_trgm.similarity_threshold', '0.5', true)`);
      return tx.execute(sql`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${songTitleTypoStatement(q, 5, sql`TRUE`)}`);
    });
    plans.push([...lines].map((line) => line['QUERY PLAN'] as string));
  }
  let leaked;
  if (leak !== undefined) {
    const before = await nameGuess(leak);
    const step = { limit: 5, ranked: sql`TRUE`, shown: undefined };
    // As many at once as the pool holds, so that every connection has run it.
    const runStep = async () => {
      const { rows, songs } = await correctSongTitle(leak, step);
      const { matched, rankingOnly } = await songs();
      await rankByCloseness(leak, [], rows, matched, step.limit, rankingOnly);
    };
    await Promise.all(Array.from({ length: CONNECTIONS }, runStep));
    const settings = await Promise.all(
      Array.from({ length: CONNECTIONS }, () =>
        db.execute(sql`SELECT pg_backend_pid() AS pid, similarity('a', 'a') AS loaded,
          current_setting('pg_trgm.similarity_threshold') AS threshold,
          current_setting('statement_timeout') AS timeout, pg_sleep(0.1)`)
      )
    );
    leaked = {
      before,
      after: await nameGuess(leak),
      connections: new Set(settings.map(([row]) => row.pid)).size,
      thresholds: [...new Set(settings.map(([row]) => row.threshold))],
      timeouts: [...new Set(settings.map(([row]) => row.timeout))],
    };
  }
  const ranked = [];
  for (const { q, names, corrected, songs } of closeness) {
    ranked.push((await rankByCloseness(q, names, corrected, new Map(songs), 5)).map((row) => row.id));
  }
  const read = [];
  for (const { album, alternatives } of songReads) {
    const [{ id }] = await db.execute<{ id: number }>(sql`
      SELECT l.id FROM ${library} AS l INNER JOIN ${library_track_data} AS t ON t.library_id = l.id
      WHERE l.album_title = ${album}`);
    const { matched, rankingOnly } = await readCorrectedSongs({
      wordIds: [id],
      titleIds: [],
      titles: [],
      alternatives,
    });
    const titles = (songs: typeof matched) => (songs.get(id) ?? []).map(({ title }) => title);
    read.push({ matched: titles(matched), rankingOnly: titles(rankingOnly) });
  }
  console.log(`SEARCH_RESULT:${JSON.stringify({ answers, plans, leaked, ranked, songReads: read })}`);
  await closeDatabaseConnection();
};

runDriver(main);
