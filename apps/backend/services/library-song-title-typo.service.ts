/**
 * The records of a mistyped song title, for the closest-spelling step of the shared catalog matcher's fallback chain.
 * It reads the four lists `jobs/library-track-index` keeps. The typed text is corrected two ways: against whole song
 * titles by trigram similarity, and, when no title is close, word by word against the words of the song titles, one
 * edit away. The records found are listed with the name guesses, closest to the typed text first; those found only by
 * a correction, with no song that accounts for every typed word, come last (`rankByCloseness`). The thresholds and
 * where they were measured are in `docs/catalog-search/README.md`.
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
import { MAX_EDITED_LENGTH, MIN_EDITED_LENGTH, typedWordCoverage } from '../utils/typed-word-coverage.js';
import { catalogRowsInOrder, type TaggedLibraryViewEntry } from './library.service.js';
import { readCorrectedSongs } from './library-track-hints.service.js';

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
 * @param limit Maximum records of each correction, so `records` holds at most twice as many.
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
      -- No limit on the two together: every record either found is scored before the page is cut.
      SELECT id, 0 AS grp, pos FROM by_word
      UNION ALL
      SELECT f.id, 1, f.pos FROM by_title f WHERE NOT EXISTS (SELECT 1 FROM by_word s WHERE s.id = f.id)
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
  /** The corrections' records, in the chain's row format, without `matched_via`. Name guesses may be among them. */
  rows: TaggedLibraryViewEntry[];
  wordCorrection: boolean;
  /** The ids of the records the word correction found. The title correction found the others. */
  wordIds: ReadonlySet<number>;
  /**
   * Every song that each of `rows` was found through, and those only the ranking counts, by record id (see
   * `readCorrectedSongs`). One read.
   */
  songs: () => ReturnType<typeof readCorrectedSongs>;
};

/**
 * Correct `q` against song titles and return the records that hold the corrections: those of the word correction
 * first, then those of the title correction.
 *
 * @param limit Maximum records of each correction. The two are not cut together: `rankByCloseness` scores them all, at
 * most twice `limit`, and cuts the merged list.
 * @param ranked The record filter applied ahead of the limit, on `library` alone (see `recordFilter`).
 * @param shown The same filter for the rows read, on `library` and its `rotation` rows (see `fallbackFilter`).
 */
export async function correctSongTitle(
  q: string,
  { limit, ranked, shown }: { limit: number; ranked: SQL; shown: SQL | undefined }
): Promise<SongTitleCorrection> {
  // Local to the transaction: the name guess, on the same pooled connections, relies on the default threshold.
  const [found] = await withTimeLimit(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('pg_trgm.similarity_threshold', '${sql.raw(String(TITLE_SIMILARITY_THRESHOLD))}', true)`
    );
    return (await tx.execute(songTitleTypoStatement(q, limit, ranked))) as unknown as Ranking[];
  });
  const records = found?.records ?? [];
  const rows = await catalogRowsInOrder(
    records.map(({ id }) => id),
    shown
  );
  const wordIds = new Set(records.filter(({ word }) => word).map(({ id }) => id));
  return {
    rows,
    wordCorrection: found?.word_ran ?? false,
    wordIds,
    songs: async () => {
      if (rows.length === 0) {
        return { matched: new Map(), rankingOnly: new Map() };
      }
      const ids = rows.map((row) => row.id);
      const read = {
        wordIds: ids.filter((id) => wordIds.has(id)),
        titleIds: ids.filter((id) => !wordIds.has(id)),
        titles: found?.titles ?? [],
        alternatives: found?.alternatives ?? [],
      };
      return withTimeLimit((tx) => readCorrectedSongs(read, tx));
    },
  };
}

/** One row of the scoring statement: a text of a record, folded, with its similarity to the folded typed text. */
type ScoredText = {
  id: number;
  /** Which of the record's songs the text is of; NULL for the record's own names. */
  song: number | null;
  folded: string | null;
  score: number | null;
  typed: string;
};

const highestScore = (texts: ScoredText[]): number => Math.max(0, ...texts.map(({ score }) => score ?? 0));

/**
 * The name guesses and the corrections' records as one list, closest to the typed text first, at most `limit`. A song
 * counts only when it accounts for every typed word, by its title, its artist credit and its record's artist name and
 * album title together (`typedWordCoverage`). A record's score is the highest `pg_trgm` similarity between the typed
 * text and any one of its artist name, its album title, and the title and artist credit of each of its `songs` and
 * `rankingOnly` songs that counts, all folded as the typed text is. The texts are compared whole and one at a time, so
 * a match spread over several of them scores low. A record that is no name guess and has no song that counts is listed
 * after all the others, those by the highest similarity of its names and `songs`. A record found both ways is listed
 * once. On a tie, name guesses come first, then each kind in the order it came in. One statement, which reads no table.
 */
export async function rankByCloseness(
  q: string,
  names: TaggedLibraryViewEntry[],
  corrected: TaggedLibraryViewEntry[],
  songs: ReadonlyMap<number, TrackMatchHint[]>,
  limit: number,
  rankingOnly: ReadonlyMap<number, TrackMatchHint[]> = new Map()
): Promise<TaggedLibraryViewEntry[]> {
  const guessed = new Set(names.map((row) => row.id));
  const rows = [...names, ...corrected.filter((row) => !guessed.has(row.id))];
  if (rows.length === 0) {
    return rows;
  }
  const texts = rows.flatMap(({ id, artist_name, album_title }) => [
    ...[artist_name, album_title].map((text) => ({ id, song: null as number | null, text })),
    // A record's `songs` come first, so a song's number tells which list it is from.
    ...[...(songs.get(id) ?? []), ...(rankingOnly.get(id) ?? [])].flatMap(({ title, artist_credit }, song) =>
      [title, artist_credit].map((text) => ({ id, song, text }))
    ),
  ]);
  const read = await withTimeLimit(
    async (tx) =>
      (await tx.execute(sql`
        SELECT t.id, t.song, t.folded, similarity(t.folded, q.folded)::float8 AS score, q.folded AS typed
        FROM (
          SELECT id, song, ${foldedText(sql`text`)} AS folded
          FROM jsonb_to_recordset(${JSON.stringify(texts)}::text::jsonb) AS t(id int, song int, text text)
          -- Kept a subquery of its own, so that each text is folded once.
          OFFSET 0
        ) AS t
        CROSS JOIN (SELECT ${foldedText(sql`${q}::text`)} AS folded) AS q
      `)) as unknown as ScoredText[]
  );
  const covers = typedWordCoverage(read[0]?.typed ?? '');
  const byRecord = new Map<number, ScoredText[]>(rows.map(({ id }) => [id, []]));
  for (const scored of read) {
    byRecord.get(scored.id)?.push(scored);
  }
  const ranked = rows.map((row) => {
    const scored = byRecord.get(row.id) ?? [];
    const own = scored.filter(({ song }) => song === null);
    const ofSongs = new Map<number, ScoredText[]>();
    for (const entry of scored) {
      if (entry.song !== null) {
        ofSongs.set(entry.song, [...(ofSongs.get(entry.song) ?? []), entry]);
      }
    }
    const counted = [...ofSongs.values()].filter((song) => covers([...own, ...song].map(({ folded }) => folded)));
    const last = !guessed.has(row.id) && counted.length === 0;
    const matched = songs.get(row.id)?.length ?? 0;
    const lastTexts = () => scored.filter(({ song }) => song === null || song < matched);
    return { row, last, score: highestScore(last ? lastTexts() : [...own, ...counted.flat()]) };
  });
  // The sort is stable, which keeps the order above on a tie.
  ranked.sort((a, b) => Number(a.last) - Number(b.last) || b.score - a.score);
  return ranked.slice(0, limit).map(({ row }) => row);
}
