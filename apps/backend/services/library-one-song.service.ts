/**
 * The one-song test of the shared catalog matcher (WXYC/Backend-Service#3948): whether one song of a record, its title
 * with its credits, holds every word of a query that the record's artist name and album title do not.
 *
 * It decides the order of the song matches, so it runs before the page is chosen, as an expression the matcher puts on
 * one candidate record at a time. Songs are read from `library_track_data` only for a record that holds two or more of
 * the words in its track data alone: with one, `library_track_index` already answers, since no lexeme of it crosses two
 * titles or credits. A record with more songs than {@link MAX_ONE_SONG_TRACKS} is not read.
 */
import { sql, type SQL } from 'drizzle-orm';
import { library, library_track_data, library_track_index } from '@wxyc/database';
import { MAX_ONE_SONG_TRACKS } from '../config/catalogTrackIndexMatch.js';
import { needle, trackTexts } from './library-track-hints.service.js';

/**
 * A word, quoted term or `track:` term that one song may have to hold. `query` is the `tsquery` track data is searched
 * with, `whole` the one for whole words only, `word` its text, and `inTitle` the predicate on `library` under which the
 * record's artist name or album title holds it.
 */
export type SongTerm = { word: string; query: SQL; whole: SQL; inTitle: SQL };

/** A word of one or two ASCII letters and digits, which the text search reads as that one word. */
const SHORT_WORD = /^[a-z0-9]{1,2}$/i;

/** The kind of character that would make a longer word of a word ending in `edge`. */
const kindOf = (edge: string): string => (edge >= 'a' ? 'a-z' : '0-9');

/**
 * Whether a track's folded text may hold `word`, tested before the work of parsing it. It must pass every text the text
 * search reads the word from.
 *
 * A short word matches whole words only, yet is a substring of most tracks, so it is also tested as a whole word. The
 * text search never splits a run of letters or of digits, but it can start a word where a digit meets a letter (`+2x`
 * holds the word `x`), so only a neighbor of the same kind as the word's own end rules a text out. Any other word, an
 * accented one included, is tested as a substring alone.
 */
export function mayHoldWord(word: string): SQL {
  const substring = sql`strpos(folded, ${needle(word)}) > 0`;
  if (!SHORT_WORD.test(word)) return substring;
  const lower = word.toLowerCase();
  const pattern = `(^|[^${kindOf(lower[0])}])${lower}([^${kindOf(lower.slice(-1))}]|$)`;
  return sql`${substring} AND folded ~ ${pattern}`;
}

const column = (name: string, i: number): SQL => sql.raw(`${name}${i}`);

/** Every term the record's names lack passes `test`. */
const everyLacked = (terms: SongTerm[], test: (term: SongTerm, i: number) => SQL): SQL =>
  sql.join(
    terms.map((term, i) => sql`(NOT ${column('lacks', i)} OR ${test(term, i)})`),
    sql` AND `
  );

/**
 * The level at which one song of the record `id` holds what its names lack: 4 as whole words, 5 with a word start, NULL
 * when no song holds it all, or the names lack nothing. It is also NULL when the track list has to be read and it has
 * more than {@link MAX_ONE_SONG_TRACKS} songs, a track's credits are not a list, or the list itself is not one.
 */
function branchSongLevel(id: SQL, terms: SongTerm[]): SQL {
  const inIndex = (query: SQL) => sql`${library_track_index.search_doc} @@ ${query}`;
  const lacks = sql.join(
    terms.map((term, i) => sql`(${term.inTitle}) IS NOT TRUE AS ${column('lacks', i)}`),
    sql`, `
  );
  const lacking = sql.join(
    terms.map((_, i) => sql`${column('lacks', i)}::int`),
    sql` + `
  );
  // Tested on the stored JSON, before the work of parsing a track as text.
  const mayBeOnIt = everyLacked(terms, ({ word }) => sql`strpos(plain, ${needle(word)}) > 0`);
  const songs = trackTexts(
    library_track_data.tracks,
    terms.map(({ word }) => word),
    everyLacked(terms, ({ word }) => mayHoldWord(word)),
    true
  );
  // True with no element past the limit, so a list of just that many songs is read. It loads the stored list once, ahead
  // of everything that expands it, and takes a value that is not a list, where `jsonb_array_length` raises an error.
  const withinLimit = sql`(${library_track_data.tracks} -> ${sql.raw(String(MAX_ONE_SONG_TRACKS))}) IS NULL`;
  return sql`(SELECT CASE
      WHEN ${lacking} = 0 THEN NULL
      WHEN ${lacking} = 1 THEN CASE WHEN ${everyLacked(terms, ({ whole }) => inIndex(whole))} THEN 4 ELSE 5 END
      ELSE (SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${library_track_data.tracks}) AS listed(track)
          WHERE jsonb_typeof(track->'artist_credits') <> 'array') THEN found.level END
        FROM ${library_track_data}
        CROSS JOIN LATERAL (
          SELECT MIN(CASE WHEN ${everyLacked(terms, ({ whole }) => sql`doc @@ ${whole}`)} THEN 4 ELSE 5 END) AS level
          FROM (SELECT doc FROM ${songs} WHERE ${mayBeOnIt}) AS songs
          WHERE ${everyLacked(terms, ({ query }) => sql`doc @@ ${query}`)}
        ) AS found
        WHERE ${library_track_data.library_id} = ${id} AND ${withinLimit} AND found.level IS NOT NULL)
    END
    FROM ${library_track_index}
    INNER JOIN ${library} ON ${library.id} = ${library_track_index.library_id}
    CROSS JOIN LATERAL (SELECT ${lacks} OFFSET 0) AS held
    WHERE ${library_track_index.library_id} = ${id} AND ${everyLacked(terms, ({ query }) => inIndex(query))})`;
}

/**
 * The one-song level of the record `id`, the best over the query's `OR` branches.
 *
 * @param branches Each branch's song terms, in the query's order. A branch with none makes no one-song match.
 * @param matchedBy The bits of the branches the record matches, bit `i` for `branches[i]`, when there are several: a
 *   song counts only for a branch the record matches, whose `NOT` and field terms it therefore passes.
 */
export function oneSongLevel(id: SQL, branches: SongTerm[][], matchedBy: SQL): SQL {
  if (branches.length === 1) return branchSongLevel(id, branches[0]);
  const levels = branches.flatMap((terms, i) =>
    terms.length === 0
      ? []
      : [sql`CASE WHEN ${matchedBy} & ${sql.raw(String(1 << i))} <> 0 THEN ${branchSongLevel(id, terms)} END`]
  );
  return sql`LEAST(${sql.join(levels, sql`, `)})`;
}
