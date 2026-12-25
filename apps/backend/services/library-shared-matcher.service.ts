/**
 * The shared catalog matcher's flat-first query path (WXYC/Backend-Service#3741), behind
 * `CATALOG_SHARED_MATCHER_ENABLED`. It works in three stages:
 *
 *   1. Match: each word is a `UNION ALL` of single-table terms on `library` (so each can use its own index),
 *      keeping the best (lowest) level per record. A record matches when every word does, and ranks by its
 *      weakest word, the highest of those levels.
 *   2. Order, page and count on `library`.
 *   3. Project: `library_artist_view` joins the page's rows only.
 *
 * Levels: 1 names whole word, 2 names prefix (both `library.search_doc`: artist, album, alternate artist name),
 * 3 names substring (those three plus label). Track levels 4 and 5 are WXYC/Backend-Service#3758.
 */
import { sql, type SQL } from 'drizzle-orm';
import { db, library, library_artist_view, genre_artist_crossreference } from '@wxyc/database';
import type { LibraryQueryParams } from './library-search.service.js';
import { ilikeEscaped } from '../utils/sql-like.js';
import { ROTATION_BIN_DEDUP_ORDINAL } from '../utils/rotation-bin-order.js';

/** Words with fewer letters and digits than this never match inside a word (level 3). */
const MIN_SUBSTRING_LENGTH = 3;

/**
 * The words of a bare-word query that take part in matching. A word repeated in any case counts once, and a word
 * with no letter or digit (`&`, `-`) is dropped because it could never match. An empty result means the query
 * behaves as an empty one.
 */
export function normalizeQueryWords(q: string): string[] {
  const seen = new Set<string>();
  return q.split(/\s+/).filter((word) => {
    const key = word.toLowerCase();
    if (!/[\p{L}\p{N}]/u.test(word) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Filters and other sorts stay on the view query until WXYC/Backend-Service#3743 rewrites them for this path. */
function coversParams(params: LibraryQueryParams): boolean {
  return (
    params.sort === 'album' &&
    params.order === 'asc' &&
    params.on_streaming === undefined &&
    params.missing === undefined &&
    !params.genres?.length &&
    !params.formats?.length &&
    !params.rotation_bins?.length
  );
}

/** One word's `(id, level)` rows: the best level at which each `library` record holds it. */
function wordMatches(word: string): SQL {
  // A quoted tsquery lexeme, so that `'`, `\`, `&` and the like are text rather than query syntax.
  const lexeme = `'${word.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
  const term = (level: number, predicate: SQL) =>
    sql`SELECT ${library.id}, ${sql.raw(String(level))} AS level FROM ${library} WHERE ${predicate}`;

  const terms = [
    term(1, sql`${library.search_doc} @@ to_tsquery('simple', ${lexeme})`),
    term(2, sql`${library.search_doc} @@ to_tsquery('simple', ${`${lexeme}:*`})`),
  ];
  if ((word.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= MIN_SUBSTRING_LENGTH) {
    const columns = [library.artist_name, library.album_title, library.label, library.alternate_artist_name];
    const substring = sql.join(
      columns.map((column) => ilikeEscaped(column, word)),
      sql` OR `
    );
    terms.push(term(3, sql`(${substring})`));
  }
  return sql`SELECT id, MIN(level) AS level FROM (${sql.join(terms, sql` UNION ALL `)}) AS terms GROUP BY id`;
}

/** The `matched(id, level)` CTE chain. `MATERIALIZED`, or Postgres may inline it into the view join. */
function matchedCte(words: string[]): SQL {
  const names = words.map((_, i) => sql.raw(`w${i}`));
  const wordCtes = words.map((word, i) => sql`${names[i]} AS MATERIALIZED (${wordMatches(word)})`);
  const levels = sql.join(
    names.map((name) => sql`${name}.level`),
    sql`, `
  );
  const joins = sql.join(
    names.slice(1).map((name) => sql` INNER JOIN ${name} USING (id)`),
    sql``
  );
  return sql`WITH ${sql.join(wordCtes, sql`, `)}, matched AS MATERIALIZED (SELECT w0.id, GREATEST(${levels}) AS level FROM w0${joins})`;
}

/**
 * Answer a bare-word catalog query from `library`, ordered by level and then album order. Returns `null` when this
 * path does not cover the request (see {@link coversParams}) or matches nothing, and the caller then runs the
 * view query with its alias and track fallbacks.
 *
 * @param words Non-empty output of {@link normalizeQueryWords}.
 * @param view The caller's view-row projection and the joins it depends on.
 */
export async function searchFlatFirst(
  words: string[],
  params: LibraryQueryParams,
  view: { projection: SQL; joins: SQL }
): Promise<{ rows: unknown[]; total: number } | null> {
  if (!coversParams(params)) return null;

  const cte = matchedCte(words);
  // The view inner-joins this membership, so it must bound the page and the count too.
  const from = sql`FROM matched INNER JOIN ${library} ON ${library.id} = matched.id
    WHERE EXISTS (SELECT 1 FROM ${genre_artist_crossreference}
      WHERE ${genre_artist_crossreference.artist_id} = ${library.artist_id}
        AND ${genre_artist_crossreference.genre_id} = ${library.genre_id})`;

  const dataQuery = sql`
    ${cte}, page AS (
      SELECT ${library.id} AS page_id, matched.level AS page_level,
             ${library.album_title} AS page_album, ${library.artist_name} AS page_artist
      ${from}
      ORDER BY matched.level ASC, ${library.album_title} ASC, ${library.artist_name} ASC, ${library.id} ASC
      LIMIT ${params.limit} OFFSET ${params.page * params.limit}
    )
    SELECT * FROM (
      SELECT DISTINCT ON (id) * FROM (
        SELECT page.*, ${view.projection}
        FROM page INNER JOIN ${library_artist_view} ON ${library_artist_view.id} = page.page_id ${view.joins}
      ) AS raw
      ORDER BY id ASC, ${ROTATION_BIN_DEDUP_ORDINAL} ASC
    ) AS deduped
    ORDER BY page_level ASC, page_album ASC, page_artist ASC, id ASC
  `;
  const countQuery = sql`${cte} SELECT COUNT(*)::int AS total ${from}`;

  const [rows, countRows] = await Promise.all([db.execute(dataQuery), db.execute(countQuery)]);
  const total = (countRows as unknown as { total: number }[])[0]?.total ?? 0;
  return total > 0 ? { rows: rows as unknown as unknown[], total } : null;
}
