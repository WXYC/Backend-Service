/**
 * The track hints (`matched_via`) of the shared catalog matcher's results: the tracks that show a DJ why a record
 * matched on a track level. One read of `library_track_data`, for the records asked about only: the page's rows, so its
 * cost does not grow with the number of matches, or for a corrected song title the records that step found.
 *
 * The words are compared in SQL, by the text search that the track levels use on `library_track_index`: each track's
 * title and credits are folded and vectorized as `jobs/library-track-index` builds `search_doc`. Case, accents and
 * punctuation therefore count here exactly as they do on one track's text: accents and case do not. The hint is the
 * track as stored.
 */
import { sql, type Column, type SQL } from 'drizzle-orm';
import { db, foldedTerm, foldedText, library, library_track_data } from '@wxyc/database';
import type { TrackMatchHint } from '@wxyc/shared/dtos';
import { EXCEPTED_WORDS } from '../utils/typed-word-coverage.js';

/** Enough for the DJ site to show its three chips and count the rest as "+N more", with the payload bounded. */
export const MAX_TRACK_HINTS = 10;

/**
 * Put between a track's title and each of its credits in what `to_tsvector` reads, then deleted from the vector, which
 * leaves its position empty. A word the text search reads as two (`he's`) must find them side by side, so it cannot
 * match across the two. `jobs/library-track-index` gaps `search_doc` the same way.
 */
const GAP_WORD = 'xqzj';

/** A word of letters alone is read as one word, which no gap changes, so the read then skips the gap and its cost. */
const ONLY_LETTERS = /^\p{L}+$/u;

/** Whether the words need the gap between a track's title and credits. */
// Composed first: a decomposed accent is a combining mark, not a letter.
const needsGap = (words: string[]): boolean => words.some((word) => !ONLY_LETTERS.test(word.normalize('NFC')));

/** Bound values, comma separated, for an `IN` list or an array. */
const valuesOf = (values: (number | string)[]): SQL =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `
  );

/** A position with its numbers padded to one width, so that they compare as numbers: A2 before A10. */
const positionKey = (position: SQL): SQL =>
  sql`regexp_replace(regexp_replace(${position}, '([0-9]+)', '000000000\\1', 'g'), '0*([0-9]{10})', '\\1', 'g') COLLATE "C"`;

/**
 * A query word or term as the track levels and the name levels compare it. `word` is its text, `query` the `tsquery`
 * track data is searched with, and `inNames` the predicate on `library` under which the record's names hold it.
 */
export type HintTerm = { word: string; query: SQL; inNames: SQL };

/**
 * The longest lexeme the database reads from a word. A track holding the word holds every one of its lexemes, each as
 * the start of a word of its text, so a track whose folded text lacks this one cannot match. Asking the database
 * keeps that true of any word, however the text search splits it.
 */
export const needle = (word: string): SQL =>
  sql`(SELECT lexeme FROM unnest(tsvector_to_array(to_tsvector('simple', ${foldedTerm(word)}))) AS parsed(lexeme)
    ORDER BY length(lexeme) DESC LIMIT 1)`;

/** `value` if it is a JSON array, and otherwise an empty one: a stored value of another shape has no items. */
const itemsOf = (value: SQL | Column): SQL =>
  sql`CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]'::jsonb END`;

/**
 * A `FROM` list of the tracks in `tracks`, one row each, with the text of its title and credits as `jobs/library-track-index`
 * reads it: `track` (the stored element), `ord`, `artist_credit`, `folded` (that text, lower-cased and accent folded) and
 * `doc`, its `tsvector`. Only text beyond ASCII is folded, which costs more than lowercasing.
 *
 * @param words The words searched for, which decide whether the title and credits are gapped.
 * @param mayHold A test of `folded` that a track must pass to be vectorized, which is most of the read's cost.
 * @param withPlain Adds `plain`, the element's title and credits as stored, lowered and accent folded, which a caller
 *   can test before anything is parsed.
 */
export function trackTexts(tracks: SQL | Column, words: string[], mayHold: SQL, withPlain = false): SQL {
  const gapped = needsGap(words);
  const between = gapped ? ` ${GAP_WORD} ` : ' ';
  // A `<` is blanked: the text search would read a tag, which may hold spaces, and drop it.
  const parsed = sql`to_tsvector('simple', replace(folded, '<', ' '))`;
  const vector = gapped ? sql`ts_delete(${parsed}, ${GAP_WORD}::text)` : parsed;
  const elements = sql`jsonb_array_elements(${itemsOf(tracks)}) WITH ORDINALITY AS listed(track, ord)`;
  // `plain` is the element's title and credits as stored, lowered and folded. Each `OFFSET 0` computes its columns once,
  // however often they are read. ASCII text needs no fold, and lowering it under `C` is much the cheaper.
  const listed = withPlain
    ? sql`(SELECT track, ord,
            CASE WHEN octet_length(raw) = length(raw) THEN lower(raw COLLATE "C") ELSE ${foldedText(sql`raw`)} END AS plain
          FROM (SELECT track, ord, concat(track->>'title', ' ', track->>'artist_credits') AS raw FROM ${elements} OFFSET 0)
            AS element OFFSET 0) AS listed`
    : elements;
  return sql`${listed}
          CROSS JOIN LATERAL (
            SELECT string_agg(name, ', ' ORDER BY n) AS artist_credit,
                   string_agg(name, ${between} ORDER BY n) AS credited
            FROM jsonb_array_elements_text(${itemsOf(sql`track->'artist_credits'`)}) WITH ORDINALITY AS credit(name, n)
          ) AS credits
          CROSS JOIN LATERAL (SELECT concat_ws(${between}, track->>'title', credits.credited) AS text) AS joined
          CROSS JOIN LATERAL (
            SELECT CASE WHEN octet_length(text) = length(text) THEN lower(text) ELSE ${foldedText(sql`text`)} END AS folded
            OFFSET 0
          ) AS folding
          CROSS JOIN LATERAL (
            SELECT ${vector} AS doc WHERE ${mayHold} OFFSET 0
          ) AS vectorized`;
}

/**
 * The tracks that show why each record is in the list, at most {@link MAX_TRACK_HINTS} a record. Where a track holds a
 * word that the record's names lack, only the tracks holding such a word: a track holding nothing but the artist's name
 * explains nothing. Where no track does, every track holding any of the words. First come those holding the most words
 * the names lack; then those holding the most of all the words; then those with a position; then the rest. Positions
 * order compilation tracks, which are stored as text order; pinned tracks keep their stored order, the release's. Tracks
 * with one title and credit give one hint.
 *
 * A track's text is vectorized only if it holds some word's {@link needle}: vectorizing is most of the read's cost.
 *
 * @param ids Records that matched on a track level. Nothing is read for none.
 * @param terms The words to look for.
 * @returns Hints by record id, with no entry for a record that has none.
 */
export async function readTrackHints(ids: number[], terms: HintTerm[]): Promise<Map<number, TrackMatchHint[]>> {
  if (ids.length === 0 || terms.length === 0) {
    return new Map();
  }

  const holds = ({ query }: HintTerm) => sql`doc @@ ${query}`;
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
    terms.map((term) => sql`strpos(folded, ${needle(term.word)}) > 0`),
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
        SELECT DISTINCT ON (title, artist_credit) *, bool_or(lacking > 0) OVER () AS explained
        FROM (
          SELECT track->>'title' AS title, track->>'position' AS position, credits.artist_credit, ord,
                 CASE WHEN ${library_track_data.source} = 'compilation'
                   THEN ${positionKey(sql`track->>'position'`)} END AS position_key,
                 ${held} AS hits, ${lackedAndHeld} AS lacking
          FROM ${trackTexts(
            library_track_data.tracks,
            terms.map(({ word }) => word),
            mayHold
          )}
        ) AS scored
        WHERE hits > 0
        ORDER BY title, artist_credit, ${best}
      ) AS distinct_tracks
      WHERE lacking > 0 OR NOT explained
      ORDER BY ${best}
      LIMIT ${MAX_TRACK_HINTS}
    ) AS hint
    WHERE ${library_track_data.library_id} IN (${valuesOf(ids)})
    ORDER BY ${library_track_data.library_id}, ${best}
  `)) as unknown as HintRow[];

  return hintsByRecord(rows);
}

type HintRow = {
  id: number;
  source: string;
  title: string;
  position: string | null;
  artist_credit: string | null;
};

/** Hint rows, in their order, by record id. */
function hintsByRecord(rows: HintRow[]): Map<number, TrackMatchHint[]> {
  const hints = new Map<number, TrackMatchHint[]>();
  for (const { id, source, title, position, artist_credit } of rows) {
    const found = hints.get(id) ?? [];
    hints.set(id, found);
    // `override` and `album_metadata` tracks are a Discogs release's.
    found.push({ title, position, artist_credit, source: source === 'compilation' ? 'cta' : 'discogs_release' });
  }
  return hints;
}

/**
 * Every song that a record found through a corrected song title was found through. There is no limit a record: the
 * closest-spelling step scores all of them, and a caller shows at most {@link MAX_TRACK_HINTS}. They are the tracks
 * with one of the corrected titles, closest title first, and for a record of the word correction also the tracks whose
 * title and credits hold every word of the corrected query: the title correction may have found it too. Tracks with one
 * title and credit are one song.
 *
 * The ranking also counts a track that needs its record's names to hold the corrected query. For a record of the word
 * correction, these are the other tracks that hold at least one corrected word and hold, together with the artist name
 * and album title, every one. The words that need no counterpart (`EXCEPTED_WORDS`) are not looked for here. These
 * tracks show no record, so they are returned apart. One read of `library_track_data`, for the records asked about only.
 *
 * @param wordIds Records the word correction found.
 * @param titleIds Records the title correction alone found.
 * @param titles The corrected titles, folded, closest first.
 * @param alternatives One `tsquery` group for each typed word, such as `blue` or `nile | nil` or `zz:*`.
 * @param from What runs the read, so that a caller can bound it in a transaction.
 * @returns Songs by record id, with no entry for a record that has none: `matched`, those the record was found
 * through, in the order to show them, and `rankingOnly`, those only the ranking counts.
 */
export async function readCorrectedSongs(
  {
    wordIds,
    titleIds,
    titles,
    alternatives,
  }: {
    wordIds: number[];
    titleIds: number[];
    titles: string[];
    alternatives: string[];
  },
  from: Pick<typeof db, 'execute'> = db
): Promise<{ matched: Map<number, TrackMatchHint[]>; rankingOnly: Map<number, TrackMatchHint[]> }> {
  if (wordIds.length === 0 && titleIds.length === 0) {
    return { matched: new Map(), rankingOnly: new Map() };
  }

  const groups = alternatives.map((group) => group.split(' | ').map((word) => word.replace(/:\*$/, '')));
  const query = alternatives.map((group) => `(${group})`).join(' & ');
  const wordRow = wordIds.length > 0 ? sql`${library_track_data.library_id} IN (${valuesOf(wordIds)})` : sql`FALSE`;
  const foldedTitle = foldedText(sql`track->>'title'`);
  const corrected = titles.length > 0 ? sql`${foldedTitle} IN (${valuesOf(titles)})` : sql`FALSE`;
  // Vectorizing is most of the read's cost, so a track of a word record must first have a corrected title or hold some
  // spelling of each word.
  const spelled = (words: string[], text: SQL) =>
    sql`(${sql.join(
      words.map((word) => sql`strpos(${text}, ${word}) > 0`),
      sql` OR `
    )})`;
  const allOf = (tests: SQL[]) => sql.join(tests, sql` AND `);
  const mayHoldWords = allOf(groups.map((words) => spelled(words, sql`folded`)));
  const holds =
    groups.length > 0 ? sql`(${corrected}) OR (${wordRow} AND doc @@ to_tsquery('simple', ${query}))` : sql`TRUE`;
  // The groups a song and its record's names must hold between them: all but those of a word that needs no counterpart.
  const counted = groups.flatMap((words, i) =>
    EXCEPTED_WORDS.has(words[0]) ? [] : [{ words, group: `(${alternatives[i]})` }]
  );
  const withNames =
    counted.length > 0
      ? {
          mayHold: sql`${spelled(
            counted.flatMap(({ words }) => words),
            sql`folded`
          )} AND ${allOf(counted.map(({ words }) => spelled(words, sql`concat_ws(' ', names_text, folded)`)))}`,
          holds: sql`doc @@ to_tsquery('simple', ${counted.map(({ group }) => group).join(' | ')})
            AND (names_doc || doc) @@ to_tsquery('simple', ${counted.map(({ group }) => group).join(' & ')})`,
        }
      : { mayHold: sql`FALSE`, holds: sql`FALSE` };
  const mayHold =
    groups.length > 0 ? sql`(${corrected}) OR (${wordRow} AND (${mayHoldWords} OR (${withNames.mayHold})))` : corrected;
  const titlePlace =
    titles.length > 0 ? sql`array_position(ARRAY[${valuesOf(titles)}]::text[], ${foldedTitle})` : sql`NULL::int`;
  const best = sql`title_place ASC, (position IS NULL) ASC, position_key ASC, ord ASC`;
  const rows = (await from.execute(sql`
    SELECT ${library_track_data.library_id} AS id, ${library_track_data.source} AS source,
           hint.title, hint.position, hint.artist_credit, hint.ranking_only, ${wordRow} AS word_row
    FROM ${library_track_data}
    CROSS JOIN LATERAL (
      -- The record's names, folded as its tracks are.
      SELECT names_text, to_tsvector('simple', replace(names_text, '<', ' ')) AS names_doc
      FROM (
        SELECT ${foldedText(sql`concat_ws(' ', ${library.artist_name}, ${library.album_title})`)} AS names_text
        FROM ${library} WHERE ${library.id} = ${library_track_data.library_id}
        OFFSET 0
      ) AS filed
    ) AS names
    CROSS JOIN LATERAL (
      SELECT *
      FROM (
        SELECT DISTINCT ON (title, artist_credit) *
        FROM (
          SELECT track->>'title' AS title, track->>'position' AS position, credits.artist_credit, ord,
                 CASE WHEN ${library_track_data.source} = 'compilation'
                   THEN ${positionKey(sql`track->>'position'`)} END AS position_key,
                 ${titlePlace} AS title_place, (${holds}) IS NOT TRUE AS ranking_only
          FROM ${trackTexts(library_track_data.tracks, groups.flat(), mayHold)}
          WHERE (${holds}) OR (${wordRow} AND ${withNames.holds})
        ) AS scored
        ORDER BY title, artist_credit, ${best}
      ) AS distinct_tracks
      ORDER BY ${best}
    ) AS hint
    WHERE ${library_track_data.library_id} IN (${valuesOf([...wordIds, ...titleIds])})
    ORDER BY ${library_track_data.library_id}, ${best}
  `)) as unknown as (HintRow & { ranking_only: boolean })[];

  return {
    matched: hintsByRecord(rows.filter(({ ranking_only }) => !ranking_only)),
    rankingOnly: hintsByRecord(rows.filter(({ ranking_only }) => ranking_only)),
  };
}
