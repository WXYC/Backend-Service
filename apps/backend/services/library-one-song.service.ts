/**
 * The one-song test of the shared catalog matcher (WXYC/Backend-Service#3948): whether one song of a record, its title
 * with its credits, holds every word of a query that the record's artist name and album title do not.
 *
 * It decides the order of the song matches, so it runs before the page is chosen, as an expression the matcher puts on
 * one candidate record at a time. Songs are read from `library_track_data` only for a record that holds two or more of
 * the words in its track data alone: with one, `library_track_index` already answers, since no lexeme of it crosses two
 * titles or credits.
 */
import { sql, type SQL } from 'drizzle-orm';
import { library, library_track_data, library_track_index } from '@wxyc/database';
import { needle, trackTexts } from './library-track-hints.service.js';

/**
 * A word, quoted term or `track:` term that one song may have to hold. `query` is the `tsquery` track data is searched
 * with, `whole` the one for whole words only, `word` its text, and `inTitle` the predicate on `library` under which the
 * record's artist name or album title holds it.
 */
export type SongTerm = { word: string; query: SQL; whole: SQL; inTitle: SQL };

const column = (name: string, i: number): SQL => sql.raw(`${name}${i}`);

/** Every term the record's names lack passes `test`. */
const everyLacked = (terms: SongTerm[], test: (term: SongTerm, i: number) => SQL): SQL =>
  sql.join(
    terms.map((term, i) => sql`(NOT ${column('lacks', i)} OR ${test(term, i)})`),
    sql` AND `
  );

/**
 * The level at which one song of the record `id` holds what its names lack: 4 as whole words, 5 with a word start, NULL
 * when no song holds it all, or the names lack nothing.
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
    everyLacked(terms, ({ word }) => sql`strpos(folded, ${needle(word)}) > 0`),
    true
  );
  return sql`(SELECT CASE
      WHEN ${lacking} = 0 THEN NULL
      WHEN ${lacking} = 1 THEN CASE WHEN ${everyLacked(terms, ({ whole }) => inIndex(whole))} THEN 4 ELSE 5 END
      ELSE (SELECT MIN(CASE WHEN ${everyLacked(terms, ({ whole }) => sql`doc @@ ${whole}`)} THEN 4 ELSE 5 END)
        FROM ${library_track_data} CROSS JOIN LATERAL (SELECT doc FROM ${songs} WHERE ${mayBeOnIt}) AS songs
        WHERE ${library_track_data.library_id} = ${id} AND ${everyLacked(terms, ({ query }) => sql`doc @@ ${query}`)})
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
