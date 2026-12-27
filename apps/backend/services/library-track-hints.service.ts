/**
 * The track hints (`matched_via`) of the shared catalog matcher's results: the tracks that show a DJ why a record
 * matched on a track level. One read of `library_track_data`, for the page's rows only, so its cost does not grow
 * with the number of matches.
 *
 * The words are compared in SQL, by the text search that the track levels use on `library_track_index`: each track's
 * title and credits are folded and vectorized as `jobs/library-track-index` builds `search_doc`. Case, accents and
 * punctuation therefore count here exactly as they do on one track's text: accents and case do not. The hint is the
 * track as stored.
 */
import { sql, type SQL } from 'drizzle-orm';
import { db, foldedTerm, foldedText, library, library_track_data } from '@wxyc/database';
import type { TrackMatchHint } from '@wxyc/shared/dtos';

/** Enough for the DJ site to show its three chips and count the rest as "+N more", with the payload bounded. */
const MAX_TRACK_HINTS = 10;

/**
 * Put between a track's title and each of its credits in what `to_tsvector` reads, then deleted from the vector, which
 * leaves its position empty. A word the text search reads as two (`he's`) must find them side by side, so it cannot
 * match across the two. `jobs/library-track-index` gaps `search_doc` the same way.
 */
const GAP_WORD = 'xqzj';

/** A word of letters alone is read as one word, which no gap changes, so the read then skips the gap and its cost. */
const ONLY_LETTERS = /^\p{L}+$/u;

/** A position with its numbers padded to one width, so that they compare as numbers: A2 before A10. */
const positionKey = (position: SQL): SQL =>
  sql`regexp_replace(regexp_replace(${position}, '([0-9]+)', '000000000\\1', 'g'), '0*([0-9]{10})', '\\1', 'g') COLLATE "C"`;

/**
 * A query word or term as the track levels and the name levels compare it. `word` is its text, `query` the `tsquery`
 * track data is searched with, and `inNames` the predicate on `library` under which the record's names hold it. A
 * `whole` one has no letter or decimal digit, so no `tsquery`: it is held by a title or credit equal to `word`.
 */
export type HintTerm = { word: string; inNames: SQL } & (
  { query: SQL; whole?: never } | { whole: true; query?: never }
);

/**
 * The longest lexeme the database reads from a word. A track holding the word holds every one of its lexemes, each as
 * the start of a word of its text, so a track whose folded text lacks this one cannot match. Asking the database
 * keeps that true of any word, however the text search splits it.
 */
const needle = (word: string): SQL =>
  sql`(SELECT lexeme FROM unnest(tsvector_to_array(to_tsvector('simple', ${foldedTerm(word)}))) AS parsed(lexeme)
    ORDER BY length(lexeme) DESC LIMIT 1)`;

/**
 * Each record's tracks holding any of the words, at most {@link MAX_TRACK_HINTS}: first those holding the most words
 * the record's names lack, which show why the record is in the list; then those holding the most of all the words;
 * then those with a position; then the rest. Positions order compilation tracks, which are stored as text order; pinned tracks keep their stored
 * order, the release's. Tracks with one title and credit give one hint.
 *
 * A track's text is vectorized only if it holds some word's {@link needle}: vectorizing is most of the read's cost.
 * Only text beyond ASCII is folded, which costs more than lowercasing.
 *
 * @param ids Records that matched on a track level. Nothing is read for none.
 * @param terms The words to look for.
 * @returns Hints by record id, with no entry for a record that has none.
 */
export async function readTrackHints(ids: number[], terms: HintTerm[]): Promise<Map<number, TrackMatchHint[]>> {
  const hints = new Map<number, TrackMatchHint[]>();
  if (ids.length === 0 || terms.length === 0) return hints;

  // Composed first: a decomposed accent is a combining mark, not a letter.
  const gapped = terms.some(({ word }) => !ONLY_LETTERS.test(word.normalize('NFC')));
  const between = gapped ? ` ${GAP_WORD} ` : ' ';
  // A `<` is blanked: the text search would read a tag, which may hold spaces, and drop it.
  const parsed = sql`to_tsvector('simple', replace(folded, '<', ' '))`;
  const vector = gapped ? sql`ts_delete(${parsed}, ${GAP_WORD}::text)` : parsed;
  const holds = ({ word, query }: HintTerm) =>
    query ? sql`doc @@ ${query}` : sql`(track->>'title' = ${word} OR jsonb_exists(track->'artist_credits', ${word}))`;
  const held = sql.join(
    terms.map((term) => sql`(${holds(term)})::int`),
    sql` + `
  );
  // Read once per record, not once per track.
  const lacked = sql.join(
    terms.map((term, i) => sql`(${term.inNames}) IS NOT TRUE AS ${sql.raw(`lacks${i}`)}`),
    sql`, `
  );
  const lackedAndHeld = sql.join(
    terms.map((term, i) => sql`(${sql.raw(`lacks${i}`)} AND ${holds(term)})::int`),
    sql` + `
  );
  const mayHold = sql.join(
    terms.map((term) => sql`strpos(folded, ${term.whole ? foldedTerm(term.word) : needle(term.word)}) > 0`),
    sql` OR `
  );
  const best = sql`lacking DESC, hits DESC, (position IS NULL) ASC, position_key ASC, ord ASC`;
  const rows = (await db.execute(sql`
    SELECT ${library_track_data.library_id} AS id, ${library_track_data.source} AS source,
           hint.title, hint.position, hint.artist_credit
    FROM ${library_track_data}
    CROSS JOIN LATERAL (
      SELECT ${lacked} FROM ${library} WHERE ${library.id} = ${library_track_data.library_id} OFFSET 0
    ) AS names
    CROSS JOIN LATERAL (
      SELECT *
      FROM (
        SELECT DISTINCT ON (title, artist_credit) *
        FROM (
          SELECT track->>'title' AS title, track->>'position' AS position, credits.artist_credit, ord,
                 CASE WHEN ${library_track_data.source} = 'compilation'
                   THEN ${positionKey(sql`track->>'position'`)} END AS position_key,
                 ${held} AS hits, ${lackedAndHeld} AS lacking
          FROM jsonb_array_elements(${library_track_data.tracks}) WITH ORDINALITY AS listed(track, ord)
          CROSS JOIN LATERAL (
            SELECT string_agg(name, ', ' ORDER BY n) AS artist_credit,
                   string_agg(name, ${between} ORDER BY n) AS credited
            FROM jsonb_array_elements_text(track->'artist_credits') WITH ORDINALITY AS credit(name, n)
          ) AS credits
          CROSS JOIN LATERAL (SELECT concat_ws(${between}, track->>'title', credits.credited) AS text) AS joined
          CROSS JOIN LATERAL (
            SELECT CASE WHEN octet_length(text) = length(text) THEN lower(text) ELSE ${foldedText(sql`text`)} END AS folded
            OFFSET 0
          ) AS folding
          CROSS JOIN LATERAL (
            SELECT ${vector} AS doc WHERE ${mayHold} OFFSET 0
          ) AS vectorized
        ) AS scored
        WHERE hits > 0
        ORDER BY title, artist_credit, ${best}
      ) AS distinct_tracks
      ORDER BY ${best}
      LIMIT ${MAX_TRACK_HINTS}
    ) AS hint
    WHERE ${library_track_data.library_id} IN (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `
    )})
    ORDER BY ${library_track_data.library_id}, ${best}
  `)) as unknown as {
    id: number;
    source: string;
    title: string;
    position: string | null;
    artist_credit: string | null;
  }[];

  for (const { id, source, title, position, artist_credit } of rows) {
    const found = hints.get(id) ?? [];
    hints.set(id, found);
    // `override` and `album_metadata` tracks are a Discogs release's.
    found.push({ title, position, artist_credit, source: source === 'compilation' ? 'cta' : 'discogs_release' });
  }
  return hints;
}
