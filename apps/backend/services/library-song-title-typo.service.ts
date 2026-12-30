/**
 * The records of a mistyped song title, for the closest-spelling step of the shared catalog matcher's fallback chain.
 * It reads the four lists `jobs/library-track-index` keeps. The typed text is corrected two ways: against whole song
 * titles by trigram similarity, and, when no title is close, word by word against the words of the song titles, one
 * edit away. The thresholds and where they were measured are in `docs/catalog-search/README.md`.
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  album_plays,
  db,
  foldedText,
  library,
  library_search_text,
  library_song_title,
  library_song_title_record,
  library_song_word,
} from '@wxyc/database';
import type { TrackMatchHint } from '@wxyc/shared/dtos';
import { MAX_OPERANDS } from '../utils/tsquery.js';
import { catalogRowsInOrder, type TaggedLibraryViewEntry } from './library.service.js';
import { readCorrectedSongHints } from './library-track-hints.service.js';

/** The `pg_trgm` similarity a song title must reach to be a correction of the typed text. */
const TITLE_SIMILARITY_THRESHOLD = 0.5;
/** A best title similarity under this also runs the word correction. */
const STRONG_TITLE_SIMILARITY = 0.6;
/** The most song titles the typed text is corrected to. */
const MAX_TITLES = 5;
/** A typed word in at least this many records is matched as typed. */
const COMMON_WORD_RECORDS = 50;
/** The most spellings a typed word is corrected to. */
const MAX_ALTERNATIVES = 5;
/** Shorter words have too many spellings one edit away to mean anything. */
const MIN_EDITED_LENGTH = 3;
/** A longer word gets no edited spellings: there are about 73 per character, each as long as the word. */
const MAX_EDITED_LENGTH = 32;
/**
 * The longest one statement of the step may run, in milliseconds. The step is an extra on an answer the search has
 * without it, so it must give up long before the request's own limit.
 */
const STEP_STATEMENT_TIMEOUT_MS = 1000;
/** What an edit may delete to, replace with or insert. */
const EDIT_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Run `read` in a transaction of its own, under {@link STEP_STATEMENT_TIMEOUT_MS}, set for that transaction only. */
const withTimeLimit = <T>(read: (tx: Transaction) => Promise<T>): Promise<T> =>
  db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('statement_timeout', '${sql.raw(String(STEP_STATEMENT_TIMEOUT_MS))}', true)`
    );
    return read(tx);
  });

/**
 * The statement that ranks the records, one row whatever it finds. It must run with the similarity threshold at
 * {@link TITLE_SIMILARITY_THRESHOLD}. Every lookup in `library_song_word` is a probe of its primary key: no plan may
 * read the whole list.
 *
 * Its row holds `word_ran`, whether the word correction ran; `titles`, the titles the text was corrected to, closest
 * first; `alternatives`, one `tsquery` group for each typed word; and `records`, the records in order, each with
 * `word`, whether the word correction found it. The three lists are NULL when empty.
 *
 * @param q The typed text, bound.
 * @param limit Maximum records.
 * @param filter What a record must meet, on `library` alone.
 */
export function songTitleTypoStatement(q: string, limit: number, filter: SQL): SQL {
  const typedText = foldedText(sql`${q}::text`);
  const plays = sql`COALESCE(${album_plays.plays}, 0)`;
  const playsJoin = sql`LEFT JOIN ${album_plays} ON ${album_plays.album_id} = ${library.id}`;
  const number = (value: number) => sql.raw(String(value));
  return sql`
    WITH fix_title AS MATERIALIZED (
      SELECT title, similarity(title, ${typedText}) AS score, records FROM ${library_song_title}
      WHERE title % ${typedText} ORDER BY score DESC, records DESC, title LIMIT ${number(MAX_TITLES)}
    ),
    by_title AS MATERIALIZED (
      SELECT r.library_id AS id, row_number() OVER (ORDER BY max(f.score) DESC, max(${plays}) DESC, r.library_id) AS pos
      FROM fix_title f
      INNER JOIN ${library_song_title_record} AS r ON r.title = f.title
      INNER JOIN ${library} ON ${library.id} = r.library_id
      ${playsJoin}
      WHERE ${filter}
      GROUP BY r.library_id ORDER BY pos LIMIT ${limit}
    ),
    gate AS MATERIALIZED (
      SELECT COALESCE(max(score), 0) < ${number(STRONG_TITLE_SIMILARITY)}::real AS need FROM fix_title
    ),
    typed AS MATERIALIZED (
      SELECT w FROM regexp_split_to_table(${typedText}, '[^[:alnum:]]+') WITH ORDINALITY AS split(w, n)
      WHERE w <> '' AND (SELECT need FROM gate)
      GROUP BY w ORDER BY max(n) DESC LIMIT ${number(MAX_OPERANDS)}
    ),
    fix AS MATERIALIZED (
      -- A correlated lookup, so each word is one probe of the primary key: the planner guesses 200 typed words and would scan the whole word list.
      SELECT t.w FROM typed t
      WHERE COALESCE((SELECT d.records FROM ${library_song_word} AS d WHERE d.word = t.w), 0) < ${number(COMMON_WORD_RECORDS)}
    ),
    alphabet AS (
      SELECT substr('${sql.raw(EDIT_ALPHABET)}', i, 1) AS c FROM generate_series(1, ${number(EDIT_ALPHABET.length)}) AS i
    ),
    edited AS (
      SELECT w FROM fix WHERE length(w) BETWEEN ${number(MIN_EDITED_LENGTH)} AND ${number(MAX_EDITED_LENGTH)}
    ),
    variant AS (
      SELECT w, w AS v FROM fix
      UNION SELECT w, left(w, i - 1) || substr(w, i + 1) FROM edited, generate_series(1, length(w)) AS i
      UNION SELECT w, left(w, i - 1) || substr(w, i + 1, 1) || substr(w, i, 1) || substr(w, i + 2) FROM edited, generate_series(1, length(w) - 1) AS i
      UNION SELECT w, left(w, i - 1) || c || substr(w, i + 1) FROM edited, generate_series(1, length(w)) AS i, alphabet
      UNION SELECT w, left(w, i) || c || substr(w, i + 1) FROM edited, generate_series(0, length(w)) AS i, alphabet
    ),
    known AS (
      SELECT v.w, d.word, row_number() OVER (PARTITION BY v.w ORDER BY (d.word = v.w) DESC, d.records DESC, d.word) AS rn
      -- One probe of the primary key per spelling. OFFSET 0 keeps the subquery from being flattened into a join the
      -- planner could answer by reading and hashing the whole word list.
      FROM variant v CROSS JOIN LATERAL (SELECT word, records FROM ${library_song_word} WHERE word = v.v OFFSET 0) AS d
    ),
    alts AS (
      SELECT t.w,
             COALESCE(string_agg(k.word, ' | ' ORDER BY k.rn),
                      CASE WHEN EXISTS (SELECT 1 FROM fix f WHERE f.w = t.w) THEN t.w || ':*' ELSE t.w END) AS alt
      FROM typed t LEFT JOIN known k ON k.w = t.w AND k.rn <= ${number(MAX_ALTERNATIVES)}
      GROUP BY t.w
    ),
    per AS MATERIALIZED (
      SELECT w, alt, to_tsquery('simple', w || ':*') AS typed_query FROM alts
    ),
    whole AS MATERIALIZED (
      SELECT to_tsquery('simple', string_agg('(' || alt || ')', ' & ')) AS query FROM per
    ),
    matched AS (
      SELECT c.library_id AS id, (SELECT count(*) FROM per p WHERE c.search_doc @@ p.typed_query) AS as_typed
      FROM ${library_search_text} AS c
      WHERE (SELECT need FROM gate) AND c.search_doc @@ (SELECT query FROM whole)
    ),
    by_word AS (
      SELECT m.id, row_number() OVER (ORDER BY m.as_typed DESC, ${plays} DESC, m.id) AS pos
      FROM matched m
      INNER JOIN ${library} ON ${library.id} = m.id
      ${playsJoin}
      WHERE ${filter}
      ORDER BY pos LIMIT ${limit}
    ),
    ranked AS (
      SELECT id, grp, pos FROM (
        SELECT id, 0 AS grp, pos FROM by_word
        UNION ALL
        SELECT f.id, 1, f.pos FROM by_title f WHERE NOT EXISTS (SELECT 1 FROM by_word s WHERE s.id = f.id)
      ) AS both_steps ORDER BY grp, pos LIMIT ${limit}
    )
    SELECT (SELECT need FROM gate) AS word_ran,
           (SELECT json_agg(title ORDER BY score DESC, records DESC, title) FROM fix_title) AS titles,
           (SELECT json_agg(alt) FROM per) AS alternatives,
           (SELECT json_agg(json_build_object('id', id, 'word', grp = 0) ORDER BY grp, pos) FROM ranked) AS records`;
}

type Ranking = {
  word_ran: boolean;
  titles: string[] | null;
  alternatives: string[] | null;
  records: { id: number; word: boolean }[] | null;
};

/** What one run of the step found. */
export type SongTitleCorrection = {
  /** The records to add to the name guesses, in the chain's row format, without `matched_via`. */
  rows: TaggedLibraryViewEntry[];
  wordCorrection: boolean;
  /** How many of `rows` each correction found. */
  wordRows: number;
  titleRows: number;
  /** The `matched_via` of those of `ids` that are records of `rows`, by record id. Run it for a page's rows only. */
  songHints: (ids: number[]) => Promise<Map<number, TrackMatchHint[]>>;
};

/**
 * Correct `q` against song titles and return the records that hold the corrections: those of the word correction
 * first, then those of the title correction.
 *
 * @param limit Maximum records of the whole step, name guesses included.
 * @param listed Records the name guess already lists, which are left out.
 * @param ranked The record filter applied ahead of the limit, on `library` alone (see `recordFilter`).
 * @param shown The same filter for the rows read, on `library` and its `rotation` rows (see `fallbackFilter`).
 */
export async function correctSongTitle(
  q: string,
  { limit, listed, ranked, shown }: { limit: number; listed: ReadonlySet<number>; ranked: SQL; shown: SQL | undefined }
): Promise<SongTitleCorrection> {
  // Local to the transaction: the name guess, on the same pooled connections, relies on the default threshold.
  const [found] = await withTimeLimit(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('pg_trgm.similarity_threshold', '${sql.raw(String(TITLE_SIMILARITY_THRESHOLD))}', true)`
    );
    return (await tx.execute(songTitleTypoStatement(q, limit, ranked))) as unknown as Ranking[];
  });
  const records = (found?.records ?? []).filter(({ id }) => !listed.has(id)).slice(0, limit - listed.size);
  const rows = await catalogRowsInOrder(
    records.map(({ id }) => id),
    shown
  );
  const byWord = new Map(records.map(({ id, word }) => [id, word]));
  const wordRows = rows.filter((row) => byWord.get(row.id)).length;
  return {
    rows,
    wordCorrection: found?.word_ran ?? false,
    wordRows,
    titleRows: rows.length - wordRows,
    songHints: async (ids) => {
      const added = ids.filter((id) => byWord.has(id));
      if (added.length === 0) {
        return new Map();
      }
      const read = {
        wordIds: added.filter((id) => byWord.get(id)),
        titleIds: added.filter((id) => !byWord.get(id)),
        titles: found?.titles ?? [],
        alternatives: found?.alternatives ?? [],
      };
      return withTimeLimit((tx) => readCorrectedSongHints(read, tx));
    },
  };
}
