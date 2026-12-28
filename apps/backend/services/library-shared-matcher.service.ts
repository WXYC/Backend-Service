/**
 * The shared catalog matcher's flat-first query path (WXYC/Backend-Service#3741), behind
 * `CATALOG_SHARED_MATCHER_ENABLED`. It works in three stages:
 *
 *   1. Match: each word is read once from `library`, its level a `CASE` over the terms that found the record, and
 *      once from the track table. Each read is of one table, so it can use its indexes. The words of an `OR` branch
 *      are read as a chain, each among the records holding those before it. A record matches a branch when it holds
 *      every word of it and passes its other terms, and ranks there by its weakest word, the highest of those
 *      levels. It matches the query when any branch does, and ranks by its best branch. Field, quoted and negated terms decide
 *      membership only, but for those that read tracks (below); a branch with no word and none of them puts every
 *      match on level 1. A query with no letter or digit has no word: each of its terms is a substring of a name or
 *      the label, on level 1.
 *   2. Filter, order, page and count on `library`, in one statement: each row of the page carries the counts. A sort
 *      reorders records within a level, never across levels.
 *      `relevance` alone is scored, from each branch's words (see {@link matchedCte}), and for a query of bare words
 *      it puts names equal to the whole query ahead of everything, the level included (see {@link nameGroup}).
 *   3. Project: `library_artist_view` joins the page's rows only.
 *
 * A quoted term holds in a name that has its words together and in order, or that is the whole term (see
 * {@link quotedNameTests}). Under `relevance`, names equal to a quoted term go ahead of everything, as below for
 * bare words, and behind names equal to all that is typed, quote marks included.
 *
 * With aliases on, the records of an artist with a matching `artist_search_alias` variant join as a second family
 * after the name matches (after the one-song matches, with track levels on), with room for them reserved on the first
 * page (see {@link firstPageShares}). Under `relevance`, records named as the whole query take their places before
 * that room is reserved, and a variant that is exactly the typed query instead places its artist's records among the
 * names, after level 1.
 *
 * A query is limited to `MAX_OPERANDS` terms (see {@link planBranches}), because each one costs a match or a scan.
 *
 * Levels: 1 names whole word, 2 names prefix (both `library.search_doc`: artist, album, alternate artist name),
 * 3 names substring (those three plus label; see {@link wordMatches} for which words qualify), and, behind
 * `CATALOG_TRACK_INDEX_MATCH_ENABLED`, 4 tracks whole word and 5 tracks prefix (`library_track_index.search_doc`:
 * titles and credits). Every level ignores accents (see `foldedText`), typed or filed. Track text is stored folded;
 * names are not, so each name test is made as {@link inEitherSpelling} makes it. Alias variants are compared as filed:
 * by similarity with the text as typed, and as a whole value with it or its fold.
 *
 * Behind the same flag, a quoted term without a field also holds in one track title or credit that has its words
 * together and in order, on level 4 where no name holds it, and a `track:` term holds in track data alone: quoted, on
 * level 4; unquoted, as a word does, on level 4 or 5. Each is read into a CTE of record ids of its own and joined to
 * its branch by id (see {@link trackRows}), so a branch ranks by the weakest of these and its words. `NOT` excludes
 * the records in that CTE, so a record with no track data is kept.
 *
 * The caller's closest-spelling guess, when it passes one, joins the page only where a track matches but no record is
 * on a name level. An exact variant does not stop it: under `relevance` its records stay among the names, and are no
 * guess. Behind them come one-song matches, guesses, alias matches and other song matches. A record that is both a guess
 * and a one-song match is a one-song match; any other guess, alias match or song match too, is a guess. Guesses keep the
 * order the guess gives them under `relevance`, and take the requested sort otherwise. With no name or track match at
 * all the guess is left to the caller, ahead of its other fallbacks.
 *
 * A record on level 4 or 5 is a song match. It is a one-song match when one song, its title with its credits, holds
 * every word that the record's artist name and album title do not: the words of an `OR` branch it matches, those of
 * quoted terms and `track:` terms among them (see `library-one-song.service.ts`). With track levels on, the families are
 * names, one-song matches, alias matches, other song matches. A record that is both an alias match and a one-song match
 * is a one-song match; any other song match that a variant brings in too is an alias match; under `relevance` a record
 * with an exact variant is one of the names whatever else it is. One-song matches order by the level of the song, whole
 * words ahead of word starts, then as every family does, and take the places kept for songs before the other song
 * matches. The page's copy of a record on level 4 or 5 gets track hints (see `library-track-hints.service.ts`); a
 * record whose names hold every word gets none.
 */
import { sql, type Column, type SQL } from 'drizzle-orm';
import {
  db,
  library,
  library_artist_view,
  genre_artist_crossreference,
  artists,
  genres,
  format,
  rotation,
  rotationActiveSql,
  album_plays,
  artist_search_alias,
  library_track_index,
  foldedTerm,
  foldedText,
} from '@wxyc/database';
import type { TrackMatchHint } from '@wxyc/shared/dtos';
import { readTrackHints, type HintTerm } from './library-track-hints.service.js';
import { oneSongLevel, type SongTerm } from './library-one-song.service.js';
import { readAccentedRecords, type AccentedRecords } from './library-accented-records.service.js';
import type { ColumnSort, LibraryQueryParams } from './library-search.service.js';
import type { CatalogColumnField, CatalogField, SearchCondition } from './search-parser.service.js';
import { escapeLikePattern, ilikeEscaped, ilikePattern, likePattern } from '../utils/sql-like.js';
import { ROTATION_BIN_DEDUP_ORDINAL } from '../utils/rotation-bin-order.js';
import { missingSql } from '../utils/library-missing.js';
import { aliasVariantMatches } from '../utils/alias-hits.js';
import { MAX_OPERANDS } from '../utils/tsquery.js';
import { getConfig as getTrackIndexConfig } from '../config/catalogTrackIndexMatch.js';
import WxycError from '../utils/error.js';

/**
 * Words shorter than this never match inside a word (level 3). Length counts letters and digits, or every
 * character of a word holding punctuation or a symbol.
 */
const MIN_SUBSTRING_LENGTH = 3;

const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const HAS_PUNCTUATION_OR_SYMBOL = /[\p{P}\p{S}]/u;

const lettersAndDigits = (word: string): number => word.match(/[\p{L}\p{N}]/gu)?.length ?? 0;

/** A word that matches inside a name only because its punctuation counts, so no trigram index can find it. */
const isShortPunctuated = (word: string): boolean =>
  HAS_PUNCTUATION_OR_SYMBOL.test(word) && lettersAndDigits(word) < MIN_SUBSTRING_LENGTH;

/** ASCII only: case mapping changes none of these, and turns no other character into one. */
const ASCII_PUNCTUATION_RUNS = /[!-/:-@[-`{-~]+/g;

/**
 * The bare words of a query that take part in matching. A word repeated in any case counts once, and a word
 * with no letter or digit (`&`, `-`) is dropped because it could never match as a word. A query made of nothing
 * else is matched by substring instead (see {@link planBranches}).
 */
export function normalizeQueryWords(q: string): string[] {
  const seen = new Set<string>();
  return q.split(/\s+/).filter((word) => {
    const key = word.toLowerCase();
    if (!HAS_LETTER_OR_DIGIT.test(word) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * A parsed term. `whole` marks a quoted one that is compared as a whole value only: the typed text, quote marks
 * included, that a single quoted term is also searched as.
 */
export type CatalogTerm = SearchCondition<CatalogField> & { whole?: true };

/** One `OR` branch of a query. */
export type FlatBranch = {
  /** Words a record must hold; they alone decide its level. */
  words: string[];
  /** Words a record must not hold at any level. */
  excluded: string[];
  /** Field and quoted terms, negated or not (see {@link termPredicate} and {@link trackRows}). */
  terms: CatalogTerm[];
  /** Set when no term of the query has a letter or digit: `words` are then substrings, not words. */
  substrings?: true;
  /** Set when the term limit cut a bare-word query: the caller must search `words` everywhere, fallbacks included. */
  cut?: true;
};

const FLAT_COLUMNS: Record<CatalogColumnField, Column> = {
  artist_name: library.artist_name,
  album_title: library.album_title,
  label: library.label,
};

/**
 * The longest field word, and the most runs of letters and digits in one, that are also compared as whole words. A
 * longer word keeps the substring test alone: the pattern's cost grows with both and nothing else limits `q`, so one
 * word of a few thousand characters would use up the statement timeout. Real names stay far below them.
 */
const MAX_WHOLE_WORD_LENGTH = 64;
const MAX_WHOLE_WORD_RUNS = 16;

/**
 * The case-insensitive regular expression for a word's letters and digits as whole words, with any punctuation or
 * spaces between them and around them, so `You!` finds "You" but not "Bayou" and `Ping-Pong` finds "Ping Pong".
 * Undefined when the word has no letter or digit, when it has nothing else (the substring test already finds all
 * this would), or when it is over a cap. A run of combining marks alone, such as an emoji's variation selector, is
 * no word. The runs hold no regular expression syntax, so nothing needs escaping.
 */
function wholeWordsPattern(word: string): string | undefined {
  if (word.length > MAX_WHOLE_WORD_LENGTH) return undefined;
  const runs = word.match(/[\p{L}\p{M}\p{N}]+/gu)?.filter((run) => /[\p{L}\p{N}]/u.test(run)) ?? [];
  if (runs.length === 0 || runs.length > MAX_WHOLE_WORD_RUNS || runs[0] === word) return undefined;
  return asWholeWords(runs);
}

/** The regular expression for runs of letters and digits as whole words, anything else between and around them. */
const asWholeWords = (runs: string[]): string => `(^|[^[:alnum:]])${runs.join('[^[:alnum:]]+')}([^[:alnum:]]|$)`;

/** The array literal of the accented records that can hold a typed text (see {@link AccentedRecords}). */
type Accented = string | undefined;

const isAccented = (accented: string): SQL => sql`${library.id} = ANY(${accented}::int[])`;

/** A name column as filed, or accent folded. */
const stored = (column: Column, folded: boolean): Column | SQL => (folded ? foldedText(column) : column);

const anyOf = (tests: SQL[]): SQL => (tests.length === 1 ? tests[0] : sql`(${sql.join(tests, sql` OR `)})`);

/**
 * The tests under any of which a name holds `typed`, whatever accents are typed or filed: as typed against the names
 * as filed, so typed spelling matches all it did; folded against them, for the names filed plain; and folded on both
 * sides, for the accented records alone, which keeps every other test one an index can serve.
 *
 * @param test The tests of `typed` or its fold, against the names as filed or folded.
 */
function inEitherSpelling(
  typed: string,
  accented: Accented,
  test: (text: string | SQL, folded: boolean) => SQL[]
): SQL[] {
  const folded = foldedTerm(typed);
  return [
    ...test(typed, false),
    ...(folded === typed ? [] : test(folded, false)),
    ...(accented ? [sql`(${isAccented(accented)} AND ${anyOf(test(folded, true))})`] : []),
  ];
}

/**
 * A text as its words: lower-cased, each run of anything but letters and digits one space, and a space at each end, so
 * that one text holds another's words exactly when it holds this form of it. NULL for a text with no word. Typed and
 * filed text both go through it, so they cannot be split differently.
 */
const asWords = (text: Column | SQL): SQL =>
  sql`' ' || NULLIF(btrim(regexp_replace(lower(normalize(${text}, NFC)), '[^[:alnum:]]+', ' ', 'g')), '') || ' '`;

/** Words of one or two ASCII letters and digits, which give a trigram index nothing to look up. */
const SHORT_ASCII_WORD = /^[A-Za-z0-9]{1,2}$/;

/**
 * The tests under any of which a name holds the words of a quoted value together and in order, or none when it has no
 * word. Each column is tested on its own, so no phrase runs from one name into the next. The `ILIKE` for the runs of
 * letters and digits in order rejects no name that holds the words, and its trigrams let an index find the rows, which
 * `search_doc` cannot do: its parser keeps "AC/DC" and "R.E.M." whole.
 *
 * With only short words the `ILIKE` keeps most records and no index narrows it, so the names as filed are first tested
 * for the words by regular expression, which rejects a name far sooner than rewriting it does. It can differ from the
 * word test only on a name with a character outside ASCII, and those are also compared folded, without it.
 */
function quotedNameTests(value: string, columns: Column[], accented: Accented): SQL[] {
  const runs = value
    .normalize('NFC')
    .match(/[\p{L}\p{M}\p{N}]+/gu)
    ?.filter((run) => HAS_LETTER_OR_DIGIT.test(run));
  if (!runs) return [];
  const near = `%${runs.join('%')}%`;
  const short = runs.length <= MAX_WHOLE_WORD_RUNS && runs.every((run) => SHORT_ASCII_WORD.test(run));
  return inEitherSpelling(value, accented, (text, folded) => {
    // The pattern is folded whenever the text is, whichever side of the names it is compared with.
    const like = text === value ? near : foldedTerm(near);
    const words = asWords(sql`${text}::text`);
    return columns.map((column) => {
      const name = stored(column, folded);
      const tests = [ilikePattern(name, like)];
      if (short && !folded) tests.push(sql`${column} ~* ${asWholeWords(runs)}`);
      tests.push(sql`strpos(${asWords(name)}, ${words}) > 0`);
      return sql`(${sql.join(tests, sql` AND `)})`;
    });
  });
}

/** The names a quoted term without a field is looked for in. */
const QUOTED_COLUMNS = [library.artist_name, library.album_title, library.label, library.alternate_artist_name];

/** A term names can answer: any but `track:`. */
type NameTerm = CatalogTerm & { field: CatalogColumnField | 'all' };

const isNameTerm = (term: CatalogTerm): term is NameTerm => term.field !== 'track';

/**
 * A term the track data can answer: a `track:` term, or a quoted one without a field, but for the typed text and a
 * value the text search reads nothing of (`"!!!"`), which names alone answer.
 */
const readsTracks = (t: CatalogTerm): boolean =>
  t.field === 'track' || (t.field === 'all' && t.exact && !t.whole && readsAsText(asPhraseText(t.value)));

function termPredicate(
  { field, value, exact, negated, whole }: NameTerm,
  records: AccentedRecords,
  everywhere: Column[] = exact ? QUOTED_COLUMNS : Object.values(FLAT_COLUMNS)
): SQL {
  const accented = records(value);
  const columns = field === 'all' ? everywhere : [FLAT_COLUMNS[field]];
  // A quoted term is also compared as a whole value: that alone finds a name of punctuation, such as "!!!".
  const tests = inEitherSpelling(likePattern(value, exact ? 'exact' : 'contains'), accented, (like, folded) =>
    columns.map((column) => ilikePattern(stored(column, folded), like))
  );
  if (exact && !whole) tests.push(...quotedNameTests(value, columns, accented));
  // A negated field word keeps to the text as typed: the wider test would also exclude more. A quoted term has its own.
  const pattern = exact || negated ? undefined : wholeWordsPattern(value);
  // `~*`, not a `tsvector` test: the tokenizer keeps "AC/DC" and "R.E.M." as one word each. The trigram indexes serve
  // it only when some run gives them trigrams; when every run has one or two characters (`R&B`, `of,`), or is CJK,
  // the column is read in full.
  if (pattern) {
    tests.push(
      ...inEitherSpelling(pattern, accented, (words, folded) =>
        columns.map((column) => sql`${stored(column, folded)} ~* ${words}`)
      )
    );
  }
  const match = sql`(${sql.join(tests, sql` OR `)})`;
  // `label` and `artist_name` are nullable: `NOT (NULL)` would drop those records, `IS NOT TRUE` keeps them.
  return negated ? sql`${match} IS NOT TRUE` : match;
}

/** A branch's terms, each once: the match ignores case, so conditions differing only in case are one term. */
function distinctTerms(group: CatalogTerm[]): CatalogTerm[] {
  const terms = new Map<string, CatalogTerm>();
  for (const c of group) {
    const key = JSON.stringify([c.field, c.exact, c.negated, c.value.toLowerCase()]);
    // The first spelling is the one searched.
    if (!terms.has(key)) terms.set(key, c);
  }
  return [...terms.values()];
}

/**
 * Whether the text search reads anything of a value: a letter or an ASCII digit, outside any HTML entity or tag, which
 * it drops. It reads no punctuation, symbol or other number (`½`).
 */
const readsAsText = (value: string): boolean =>
  /[\p{L}0-9]/u.test(value.replace(/&(?:#x?[0-9a-f]+|[a-z][a-z0-9]*);|<\/?[a-z!?][^<>]*>/gi, ''));

/** A quoted value as a phrase query reads it: `<` blanked as it is in the indexed text, so that nothing is a tag. */
const asPhraseText = (value: string): string => value.replace(/[<≮]/g, ' ');

/** An unquoted `track:` word the text search reads nothing of, which could match nothing. */
const isUnreadTrackWord = (c: SearchCondition<CatalogField>): boolean =>
  c.field === 'track' && !c.exact && !readsAsText(c.value);

/**
 * Parsed conditions as `OR` branches (`AND` binds tighter). Repeated terms are dropped per branch, as are ignored words
 * (see {@link normalizeQueryWords}), and a branch with nothing left is removed rather than matching every
 * record. An empty result means the query behaves as an empty one.
 *
 * An unquoted `track:` word the text search reads nothing of (`track:&`) is ignored as a bare one is, negated or
 * positive. A branch with nothing else keeps the positive ones, and so matches nothing rather than every record.
 *
 * A query of bare terms with no letter or digit anywhere (`!!!`, `( )`) is one branch that keeps them all.
 *
 * A query of bare words joined by `AND` keeps its latest `MAX_OPERANDS` words, marked `cut`. Any other query is never
 * cut, since dropping a term would change which records it means: the terms of all its branches are added up, so a
 * word in two branches counts twice.
 *
 * @throws {WxycError} 400 when a query with `NOT`, `OR`, a field or a quoted term holds more than `MAX_OPERANDS` terms.
 */
export function planBranches(conditions: CatalogTerm[]): FlatBranch[] {
  const isSymbols = (c: SearchCondition<CatalogField>) =>
    c.field === 'all' && !c.exact && !c.negated && c.operator === 'AND' && !HAS_LETTER_OR_DIGIT.test(c.value);
  if (conditions.length > 0 && conditions.every(isSymbols)) {
    const words = distinctTerms(conditions).map((c) => c.value);
    return limitTerms([{ words, excluded: [], terms: [], substrings: true }], conditions.length);
  }
  const groups: CatalogTerm[][] = [[]];
  for (const condition of conditions) {
    if (condition.operator === 'OR') groups.push([]);
    groups[groups.length - 1].push(condition);
  }
  // A negated value holding a tab or no-break space stays one term: split, it would exclude each word on its own.
  const isWord = (c: SearchCondition<CatalogField>) =>
    c.field === 'all' && !c.exact && !(c.negated && /\s/.test(c.value.trim()));
  const branches: FlatBranch[] = groups
    .map(distinctTerms)
    .map((group) => {
      const words = (negated: boolean) =>
        normalizeQueryWords(
          group
            .filter((c) => isWord(c) && c.negated === negated)
            .map((c) => c.value)
            .join(' ')
        );
      const [positive, excluded] = [words(false), words(true)];
      const others = group.filter((c) => !isWord(c));
      let terms = others.filter((c) => !isUnreadTrackWord(c));
      if (positive.length + excluded.length + terms.length === 0) terms = others.filter((c) => !c.negated);
      return { words: positive, excluded, terms };
    })
    .filter((b) => b.words.length + b.excluded.length + b.terms.length > 0);
  return limitTerms(branches, conditions.length);
}

/** Whether a query is bare words joined by `AND`: one branch, with nothing excluded and no field or quoted term. */
function isBareWords([first, ...others]: FlatBranch[]): boolean {
  return first !== undefined && others.length === 0 && first.excluded.length + first.terms.length === 0;
}

function limitTerms(branches: FlatBranch[], conditionCount: number): FlatBranch[] {
  if (isBareWords(branches)) {
    const [first] = branches;
    // Repeated and ignored words count toward a cut too: the fallback query would otherwise scan once for each.
    if (Math.max(first.words.length, conditionCount) <= MAX_OPERANDS) return branches;
    return [{ ...first, words: first.words.slice(-MAX_OPERANDS), cut: true }];
  }
  const terms = branches.reduce((sum, b) => sum + b.words.length + b.excluded.length + b.terms.length, 0);
  if (terms > MAX_OPERANDS) {
    throw new WxycError(`A search can have at most ${MAX_OPERANDS} words or terms. Shorten it and try again.`, 400);
  }
  return branches;
}

// A row whose flat name is not denormalized yet sorts by the artist's name, as the view query does.
const ARTIST_KEY = sql`COALESCE(${library.artist_name}, (SELECT ${artists.artist_name} FROM ${artists} WHERE ${artists.id} = ${library.artist_id}))`;
const ALBUM_KEY = sql`${library.album_title}`;
const PLAYS_KEY = sql`COALESCE(${album_plays.plays}, 0)`;

/** Each sort's primary and secondary key on `library`. `plays` needs the `album_plays` join. */
const SORT_KEYS: Record<ColumnSort, [primary: SQL, secondary: SQL]> = {
  artist: [ARTIST_KEY, ALBUM_KEY],
  album: [ALBUM_KEY, ARTIST_KEY],
  plays: [PLAYS_KEY, ARTIST_KEY],
  date: [sql`${library.add_date}`, ARTIST_KEY],
};

const valueList = (values: string[]): SQL =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `
  );

/** The request's filters as predicates on `library`. Each must keep the records the view query's filter keeps. */
function filterPredicates(params: LibraryQueryParams): SQL[] {
  const parts: SQL[] = [];
  if (params.on_streaming !== undefined) {
    parts.push(sql`${library.on_streaming} = ${params.on_streaming}`);
  }
  if (params.missing !== undefined) {
    parts.push(params.missing ? missingSql() : sql`NOT (${missingSql()})`);
  }
  if (params.genres?.length) {
    parts.push(
      sql`${library.genre_id} IN (SELECT ${genres.id} FROM ${genres} WHERE ${genres.genre_name} IN (${valueList(params.genres)}))`
    );
  }
  if (params.formats?.length) {
    parts.push(
      sql`${library.format_id} IN (SELECT ${format.id} FROM ${format} WHERE ${format.format_name} IN (${valueList(params.formats)}))`
    );
  }
  if (params.rotation_bins?.length) {
    parts.push(sql`EXISTS (SELECT 1 FROM ${rotation} WHERE ${rotation.album_id} = ${library.id}
      AND ${rotation.rotation_bin} IN (${valueList(params.rotation_bins)}) AND ${rotationActiveSql()})`);
  }
  return parts;
}

/** What a record must meet: the genre membership the view inner-joins, and the request's filters. */
function recordPredicates(params: LibraryQueryParams): SQL[] {
  return [
    sql`EXISTS (SELECT 1 FROM ${genre_artist_crossreference}
      WHERE ${genre_artist_crossreference.artist_id} = ${library.artist_id}
        AND ${genre_artist_crossreference.genre_id} = ${library.genre_id})`,
    ...filterPredicates(params),
  ];
}

/** {@link recordPredicates} as one predicate on `library`, for the closest-spelling guess the matcher reads. */
export function recordFilter(params: LibraryQueryParams): SQL {
  return sql.join(recordPredicates(params), sql` AND `);
}

/**
 * The request's filters for a fallback search, which reads `library` with its active `rotation` rows joined, or
 * undefined when there are none. Unlike the matcher's page, the bins also restrict the joined rows, so that a record
 * on several shows one the caller filtered by.
 */
export function fallbackFilter(params: LibraryQueryParams): SQL | undefined {
  const shownBins = params.rotation_bins?.length
    ? [sql`${rotation.rotation_bin} IN (${valueList(params.rotation_bins)})`]
    : [];
  const predicates = [...filterPredicates(params), ...shownBins];
  return predicates.length > 0 ? sql.join(predicates, sql` AND `) : undefined;
}

/** A quoted tsquery lexeme, so that `'`, `\`, `&` and the like are text rather than query syntax. */
const toLexeme = (word: string): string => `'${word.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;

/** The names a bare word is looked for in. */
const WORD_COLUMNS = [library.artist_name, library.album_title, library.label, library.alternate_artist_name];

/** The names of a record that a word of a one-song match need not be on the song for. */
const TITLE_COLUMNS = [library.artist_name, library.album_title];

/**
 * `word` as a substring of one of `columns`, by default every name of {@link WORD_COLUMNS}. A short punctuated word
 * scans every record, so each column is first tested for the word's longest punctuation run: a case-sensitive
 * `LIKE`, which rejects most records far sooner than `ILIKE` and rejects none that `ILIKE` would keep.
 */
function nameSubstring(word: string, records: AccentedRecords, columns: Column[] = WORD_COLUMNS): SQL {
  const accented = records(word);
  const runs = isShortPunctuated(word) ? (word.match(ASCII_PUNCTUATION_RUNS) ?? []) : [];
  const [run] = runs.sort((a, b) => b.length - a.length);
  const holds = (column: Column, like: string | SQL) =>
    run
      ? sql`(${column} LIKE ${`%${escapeLikePattern(run)}%`} ESCAPE '\\') AND ${ilikePattern(column, like)}`
      : ilikePattern(column, like);
  const tests = inEitherSpelling(likePattern(word, 'contains'), accented, (like, folded) => [
    sql`(${sql.join(
      columns.map((column) => (folded ? ilikePattern(foldedText(column), like) : holds(column, like))),
      sql` OR `
    )})`,
  ]);
  return anyOf(tests);
}

/** The highest level of a name match; the levels above it are track matches. */
const LAST_NAME_LEVEL = 3;
const LAST_NAME_LEVEL_SQL = sql.raw(String(LAST_NAME_LEVEL));

/**
 * The `relevance` scores of a branch with words: `ts_rank` of all its words as whole words and as word starts, for
 * the records `below` level 3. A substring match (level 3, or any later level) scores 0; `ts_rank` alone can give a
 * partial match a tiny positive.
 */
function branchScores(words: string[], below: SQL, accented: Accented): SQL {
  const rankOn = (doc: Column | SQL, query: string | SQL) => sql`ts_rank(${doc}, to_tsquery('simple', ${query}))`;
  // The highest over the spellings, so that the typed one scores what it did and an accented record, on its folded
  // names, scores as the same name filed plain does.
  const score = (query: string) => {
    const folded = foldedTerm(query);
    const ranks = [rankOn(library.search_doc, query)];
    if (folded !== query) ranks.push(rankOn(library.search_doc, folded));
    if (accented) {
      ranks.push(sql`CASE WHEN ${isAccented(accented)} THEN ${rankOn(foldedSearchDoc(), folded)} ELSE 0 END`);
    }
    return ranks.length === 1 ? ranks[0] : sql`GREATEST(${sql.join(ranks, sql`, `)})`;
  };
  const rank = (suffix: string) => {
    const query = words.map((word) => toLexeme(word) + suffix).join(' & ');
    return sql`CASE WHEN ${below} THEN ${score(query)} ELSE 0 END`;
  };
  return sql`, ${rank('')} AS exact_score, ${rank(':*')} AS album_score`;
}

/**
 * A word as one lexeme of a track query. The accent fold leaves nothing of a word made of combining accents alone, and
 * a quoted empty lexeme is a syntax error, so such a word is an empty query, which matches nothing.
 */
const toTrackLexeme = (word: string): string =>
  word.normalize('NFD').replace(/[\u0300-\u036f]/g, '') === '' ? '' : toLexeme(word);

/**
 * A word as track data is searched for it: a whole word or the start of one, and a whole word only when it has fewer
 * than three letters and digits (`o)))` as a word start is every word starting with `o`).
 */
const trackQuery = (word: string): string =>
  lettersAndDigits(word) >= MIN_SUBSTRING_LENGTH ? `${toLexeme(word)}:*` : toTrackLexeme(word);

/** The query against the track table, whose text is stored accent folded. */
const holdsTrack = (query: string): SQL =>
  sql`${library_track_index.search_doc} @@ to_tsquery('simple', ${foldedTerm(query)})`;

/** A quoted value's runs of letters and digits, one space apart, so that punctuation splits it as it splits names. */
const apartAtPunctuation = (value: string): string =>
  value
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();

/**
 * A quoted value as track data is searched for it: its words next to each other, as the text search reads the value as
 * typed, which finds a title typed as it is stored (`AC/DC` is one word to it), or with its punctuation read as spaces,
 * which finds those words filed apart. `<` is blanked as it is in the indexed text.
 */
function phraseQuery(value: string): SQL {
  const typed = asPhraseText(value);
  const apart = apartAtPunctuation(typed);
  const phrase = (text: string) => sql`phraseto_tsquery('simple', ${foldedTerm(text)})`;
  return apart === typed ? phrase(typed) : sql`(${phrase(typed)} || ${phrase(apart)})`;
}

/** The `(id, level)` rows of the records whose track data answers a term, less those in `besides`. */
function trackRows({ value, exact }: CatalogTerm, besides?: SQL): SQL {
  let level = sql`4`;
  let test: SQL;
  if (exact) {
    test = sql`${library_track_index.search_doc} @@ ${phraseQuery(value)}`;
  } else {
    const lexeme = toTrackLexeme(value);
    const query = trackQuery(value);
    if (query !== lexeme) level = sql`CASE WHEN ${holdsTrack(lexeme)} THEN 4 ELSE 5 END`;
    test = holdsTrack(query);
  }
  const unlisted = besides
    ? sql` AND NOT EXISTS (SELECT 1 FROM ${besides} WHERE ${besides}.id = ${library_track_index.library_id})`
    : sql``;
  return sql`SELECT ${library_track_index.library_id} AS id, ${level} AS level FROM ${library_track_index} WHERE ${test}${unlisted}`;
}

/**
 * The CTE `name`: the `(id, level)` rows of one term that reads tracks. A quoted term without a field holds the
 * records whose names hold it too, on level 1, as a CTE of their own, `<name>n`. A negated term's rows are the track
 * matches alone: its names are excluded by {@link termPredicate}.
 */
function trackTermMatches(name: SQL, term: CatalogTerm, records: AccentedRecords): SQL {
  if (term.negated || !isNameTerm(term)) return sql`${name} AS MATERIALIZED (${trackRows(term)})`;
  const namesCte = sql`${name}n`;
  return sql`${namesCte} AS MATERIALIZED (SELECT ${library.id}, 1 AS level FROM ${library} WHERE ${termPredicate(term, records)}),
    ${name} AS MATERIALIZED (SELECT * FROM ${namesCte} UNION ALL ${trackRows(term, namesCte)})`;
}

/**
 * `library.search_doc` over the folded names, as its generated column builds it: the same weights, and the same gaps
 * between the names, so that no phrase runs from one into the next.
 */
function foldedSearchDoc(): SQL {
  const part = (column: Column, weight: string) =>
    sql`setweight(to_tsvector('simple', ${foldedText(column)}), ${sql.raw(`'${weight}'`)})`;
  const gap = sql`to_tsvector('simple', 'wxycsearchdocgap wxycsearchdocgap wxycsearchdocgap')`;
  return sql`ts_delete(${part(library.artist_name, 'A')} || ${gap} || ${part(library.album_title, 'B')} || ${gap}
    || ${part(library.alternate_artist_name, 'C')}, 'wxycsearchdocgap')`;
}

/** The tests under any of which a record's `search_doc`, as filed or folded, matches the `tsquery`. */
const searchDocTests = (query: string, accented: Accented): SQL[] =>
  inEitherSpelling(query, accented, (text, folded) => [
    sql`${folded ? foldedSearchDoc() : library.search_doc} @@ to_tsquery('simple', ${text})`,
  ]);

/**
 * The predicates on `library` under any of which a record's names hold a word, at level 1, 2 or 3. With
 * `titleOnly`, its artist name and album title alone: the `A` and `B` weights of `search_doc`, and those columns.
 */
function nameTerms(word: string, records: AccentedRecords, titleOnly = false): SQL[] {
  const accented = records(word);
  const terms = searchDocTests(`${toLexeme(word)}:*${titleOnly ? 'AB' : ''}`, accented);
  // Composed, so that a decomposed accent is not counted as a character of its own.
  const length = HAS_PUNCTUATION_OR_SYMBOL.test(word) ? [...word.normalize('NFC')].length : lettersAndDigits(word);
  if (length >= MIN_SUBSTRING_LENGTH) {
    terms.push(sql`(${nameSubstring(word, records, titleOnly ? TITLE_COLUMNS : WORD_COLUMNS)})`);
  }
  return terms;
}

/**
 * The CTE `name`: one word's `(id, level)` rows, the best level at which each `library` record holds it. `after`
 * names the CTE of the branch's words before this one: the rows are then those of its records that hold this word
 * too, at the higher of the two levels. `scored`, set for a branch's last word, is all the branch's words: the rows
 * then carry its {@link branchScores}.
 *
 * Each table is read once, the level told apart by a `CASE`, and each read is of one table so that it can use that
 * table's indexes; a predicate across a join could use none. No rows are grouped, so the planner estimates a word
 * from its terms. With `tracks`, the names are a CTE of their own, `<name>n`, and the track read leaves out the
 * records it holds.
 */
function wordMatches(
  name: SQL,
  word: string,
  { tracks, records }: { tracks: boolean; records: AccentedRecords },
  after?: SQL,
  scored?: string[]
): SQL {
  const lexeme = toLexeme(word);
  const prefix = `${lexeme}:*`;
  const terms = nameTerms(word, records);
  const holdsNames = (query: string) => anyOf(searchDocTests(query, records(word)));
  const level = sql`CASE WHEN ${holdsNames(lexeme)} THEN 1 WHEN ${holdsNames(prefix)} THEN 2 ELSE 3 END`;
  const chained = (own: SQL) => (after ? sql`GREATEST(${after}.level, ${own})` : own);
  const join = (id: Column) => (after ? sql` INNER JOIN ${after} ON ${after}.id = ${id}` : sql``);
  // Below level 3 when this word starts a word of the names and so did those before it.
  const below = after ? sql`${holdsNames(prefix)} AND ${after}.level < 3` : holdsNames(prefix);
  const scores = scored ? branchScores(scored, below, records(scored.join(' '))) : sql``;
  const names = sql`SELECT ${library.id}, ${chained(level)} AS level${scores} FROM ${library}${join(library.id)} WHERE ${sql.join(terms, sql` OR `)}`;
  if (!tracks) return sql`${name} AS MATERIALIZED (${names})`;

  const query = trackQuery(word);
  const trackLevel = query === lexeme ? sql`4` : sql`CASE WHEN ${holdsTrack(lexeme)} THEN 4 ELSE 5 END`;
  const namesCte = sql`${name}n`;
  return sql`${namesCte} AS MATERIALIZED (${names}), ${name} AS MATERIALIZED (SELECT * FROM ${namesCte}
    UNION ALL SELECT ${library_track_index.library_id} AS id, ${chained(trackLevel)} AS level${scored ? sql`, 0, 0` : sql``} FROM ${library_track_index}${join(library_track_index.library_id)} WHERE ${holdsTrack(query)}
    AND NOT EXISTS (SELECT 1 FROM ${namesCte} WHERE ${namesCte}.id = ${library_track_index.library_id}))`;
}

/** A name or query with its case, punctuation and spaces removed, or NULL when nothing is left, so no two are equal. */
const withoutPunctuation = (text: SQL): SQL =>
  sql`NULLIF(regexp_replace(lower(${text}), '[[:punct:][:space:]]+', '', 'g'), '')`;

/** How many leading characters of the query {@link nameGroup} checks a name for before normalizing it. */
const NAME_PREFILTER_LENGTH = 8;

/**
 * Where a record sorts under `relevance`, ahead of the level: 1 when its artist name, album title or alternate
 * artist name (or one of `columns`) equals the whole query, or a quoted term, ignoring case, 2 when it does so once
 * accents, punctuation and spaces are ignored on both sides, 3 otherwise. SQL does both sides of each comparison, so
 * they cannot disagree.
 *
 * Every matched record is compared, so a name is normalized only if it starts as the query does once punctuation
 * and spaces are skipped: an anchored match fails on the first differing character, far cheaper than rewriting the
 * name. The pattern takes a fixed number of characters, since a long one is too complex for Postgres to compile.
 * Each one that is not a letter or digit is escaped, with its backslash kept beside it: the collation decides which
 * characters the normalization already removed.
 */
function nameGroup(
  wholeQuery: string,
  accented: Accented,
  columns: Column[] = [library.artist_name, library.album_title, library.alternate_artist_name]
): SQL {
  const query = sql`${foldedTerm(wholeQuery)}::text`;
  const names = columns.map((name) => sql`${name}`);
  // Only an accented name differs from its fold, so only those are folded, row by row.
  const folded = accented
    ? columns.map((name) => sql`CASE WHEN ${isAccented(accented)} THEN ${foldedText(name)} ELSE ${name} END`)
    : names;
  const oneOfNames = (value: SQL, forms: SQL[], ofName: (name: SQL) => SQL) =>
    sql`${value} IN (${sql.join(forms.map(ofName), sql`, `)})`;
  const prefix = sql`left(${withoutPunctuation(query)}, ${sql.raw(String(NAME_PREFILTER_LENGTH))})`;
  const escaped = sql`regexp_replace(${prefix}, '([^[:alnum:]])', '\\\\\\1', 'g')`;
  const startsAsQuery = sql`'^[[:punct:][:space:]]*' || regexp_replace(${escaped}, '(\\\\?.)', '\\1[[:punct:][:space:]]*', 'g')`;
  const normalizedName = (name: SQL) =>
    sql`CASE WHEN lower(${name}) ~ (${startsAsQuery}) THEN ${withoutPunctuation(name)} END`;
  // As typed, and with its accents composed, as names are filed.
  const spellings = [...new Set([wholeQuery, wholeQuery.normalize('NFC')])];
  const equal = anyOf(
    spellings.map((typed) => oneOfNames(sql`lower(${typed}::text)`, names, (name) => sql`lower(${name})`))
  );
  const equalApart = oneOfNames(withoutPunctuation(query), folded, normalizedName);
  return sql`CASE WHEN ${equal} THEN 1 WHEN ${equalApart} THEN 2 ELSE 3 END`;
}

/** The quoted terms compared for a {@link nameGroup}: the positive ones, but for the typed text (see {@link CatalogTerm}). */
const quotedNames = (terms: CatalogTerm[]): NameTerm[] =>
  terms.filter(isNameTerm).filter((t) => t.exact && !t.negated && !t.whole);

/**
 * A branch's {@link nameGroup} for its quoted terms, the best over them, or 3 with none. A field term compares its
 * own name; one without a field, the names a bare query is compared with. The typed text (see {@link CatalogTerm}) is
 * in a branch of its own, which holds only the records named or labelled with it, so they lead as group 0.
 */
function quotedGroup(terms: CatalogTerm[], records: AccentedRecords): SQL {
  if (terms.some((t) => t.whole)) return sql`0`;
  const groups = quotedNames(terms).map(({ field, value }) =>
    nameGroup(value.trim(), records(value), field === 'all' ? undefined : [FLAT_COLUMNS[field]])
  );
  if (groups.length === 0) return sql`3`;
  return groups.length === 1 ? groups[0] : sql`LEAST(${sql.join(groups, sql`, `)})`;
}

/**
 * Whether a query is bare words and quoted terms without a field, all joined by `AND`, such as a name filed with quote
 * marks.
 */
function isWordsAndQuotes([first, ...others]: FlatBranch[]): boolean {
  const onEveryName = (t: CatalogTerm) => t.exact && !t.negated && t.field === 'all';
  return others.length === 0 && first.words.length > 0 && first.excluded.length === 0 && first.terms.every(onEveryName);
}

/** The request's alias settings, when the alias family applies to it. */
export type AliasSearch = { minSimilarity: number };

/**
 * A variant that is `text` or its fold, ignoring case, so an accented query is exactly a variant filed plain. Variants
 * are not folded. Each `ILIKE` lets the trigram index find the rows `lower` then confirms.
 */
function variantIs(text: string): SQL {
  const is = (spelling: string | SQL, like: string | SQL) =>
    sql`${ilikePattern(sql`asa.variant`, like)} AND lower(asa.variant) = lower(${spelling})`;
  const folded = foldedTerm(text);
  const asTyped = is(text, likePattern(text, 'exact'));
  if (folded === text) return asTyped;
  return anyOf([asTyped, is(folded, foldedTerm(likePattern(text, 'exact')))]);
}

const aliasRows = sql`${artist_search_alias} asa`;

/** The ids of the records of every artist with a variant passing `test`, among those meeting `conditions`. */
function recordsByVariant(test: SQL, conditions: SQL[]): SQL {
  const all = [sql`${library.artist_id} IN (SELECT asa.artist_id FROM ${aliasRows} WHERE ${test})`, ...conditions];
  return sql`SELECT ${library.id} FROM ${library} WHERE ${sql.join(all, sql` AND `)}`;
}

/** What a query's alias family is matched by. */
type AliasTexts = AliasSearch & {
  /** Each `OR` branch's bare words, joined: a similar variant of one of these brings a record in. */
  similar: string[];
  /** The whole typed query, for a query of bare words: a variant that is exactly this brings a record in too. */
  whole?: string;
};

function aliasTexts(
  branches: FlatBranch[],
  typedQuery: string,
  { minSimilarity }: AliasSearch
): AliasTexts | undefined {
  // A query with no letter or digit has nothing for similarity to compare.
  const similar = branches.filter((b) => !b.substrings && b.words.length > 0).map((b) => b.words.join(' '));
  const whole = isBareWords(branches) ? typedQuery.trim() : undefined;
  return similar.length > 0 || whole ? { minSimilarity, similar, whole } : undefined;
}

type MatchOptions = {
  scored?: boolean;
  alias?: AliasTexts;
  tracks?: boolean;
  trackFamily?: boolean;
  branchBits?: boolean;
  records: AccentedRecords;
  /** The body of the `guess(id, guess_rank)` CTE. It may read `matched` and `variant_exact`. */
  guess?: SQL;
};

/**
 * The `matched(id, level)` CTE chain. `MATERIALIZED`, or Postgres may inline it into the view join. `scored` adds
 * `exact_score` and `album_score`, each the highest over the branches the record matches, and, when a term is quoted,
 * `name_group`, the best of its branches' {@link quotedGroup}.
 *
 * With `alias`, the chain ends in `candidates`: the matched records, then with a NULL level those that only a variant
 * brings in. A branch's excluded words and other terms bound its variants' records as they bound its matches. A query
 * of bare words also gets `variant_exact(id)`, every record of an artist with a variant that is the typed query (see
 * {@link variantIs}).
 *
 * With `guess`, set only with `trackFamily`, the chain also has `guess(id, guess_rank)`. The guesses that are not
 * among the records follow them with a NULL level, in `candidates` with `alias` and in `with_guess` without.
 *
 * With `tracks`, words match track data too. `trackFamily` is set when a record can then be on a track level, and
 * makes `aliased(id)`, every record a variant brings in, a CTE of its own for the page to read. `branchBits` adds
 * `branches`, bit `i` set for each branch `i` the record matches, 0 for a record only a variant brings in.
 */
function matchedCte(
  branches: FlatBranch[],
  { scored = false, alias, tracks = false, trackFamily = false, branchBits = false, records, guess }: MatchOptions
): SQL {
  // One CTE per chain of words, shared by every branch and polarity that starts with the same chain.
  const links = new Map<string, SQL>();
  const ctes: SQL[] = [];
  const link = (word: string, after?: { key: string; name: SQL }, scoring?: string[]) => {
    // A space is in no word, so keys cannot run together.
    const key = `${after?.key ?? ''} ${word.toLowerCase()}${scoring ? `  ${scoring.join(' ').toLowerCase()}` : ''}`;
    let name = links.get(key);
    if (!name) {
      name = sql.raw(`w${links.size}`);
      links.set(key, name);
      ctes.push(wordMatches(name, word, { tracks, records }, after?.name, scoring));
    }
    return { key, name };
  };
  // Longest first, as the likeliest to hold few records. A short punctuated word, which no trigram index narrows,
  // so comes after any word of three letters or digits, and reads only among that word's records.
  const chain = (words: string[]) =>
    [...words]
      .sort((a, b) => lettersAndDigits(b) - lettersAndDigits(a))
      .reduce<{ key: string; name: SQL } | undefined>(
        (after, word, i) => link(word, after, scored && i === words.length - 1 ? words : undefined),
        undefined
      );

  // One CTE per track term, shared by the branches that hold it.
  const termLink = (term: CatalogTerm): SQL => {
    const key = JSON.stringify([term.field, term.exact, term.negated, term.value.toLowerCase()]);
    let name = links.get(key);
    if (!name) {
      name = sql.raw(`t${links.size}`);
      links.set(key, name);
      ctes.push(trackTermMatches(name, term, records));
    }
    return name;
  };

  const similar: SQL[] = [];
  const grouped = scored && branches.some((b) => quotedNames(b.terms).length > 0);
  const selects = branches.map(({ words, excluded, terms, substrings }, i) => {
    const onTracks = tracks ? terms.filter(readsTracks) : [];
    // A positive track term is its CTE alone; a negated quoted one still excludes by its names.
    const predicates = terms
      .filter(isNameTerm)
      .filter((term) => term.negated || !onTracks.includes(term))
      .map((term) => termPredicate(term, records));
    const held = substrings ? undefined : chain(words);
    const termSets = onTracks.filter((term) => !term.negated).map(termLink);
    const songExclusions = onTracks
      .filter((term) => term.negated)
      .map(termLink)
      .map((name) => sql`NOT EXISTS (SELECT 1 FROM ${name} WHERE ${name}.id = ${library.id})`);
    // Only the records holding the branch's words can be excluded, except that variants' records need not hold them.
    const exclusions = excluded
      .map((word) => link(word, alias && words.length > 0 ? undefined : held).name)
      .map((name) => sql`NOT EXISTS (SELECT 1 FROM ${name} WHERE ${name}.id = ${library.id})`);
    const substringTests = substrings ? words.map((word) => nameSubstring(word, records)) : [];
    const conditions = [...predicates, ...substringTests, ...exclusions, ...songExclusions];
    if (alias && !substrings && words.length > 0) {
      const test = aliasVariantMatches(words.join(' '), alias.minSimilarity);
      const inSets = termSets.map((name) => sql`${library.id} IN (SELECT id FROM ${name})`);
      similar.push(recordsByVariant(test, [...predicates, ...inSets, ...exclusions, ...songExclusions]));
    }
    const where = conditions.length > 0 ? sql` WHERE ${sql.join(conditions, sql` AND `)}` : sql``;
    const bit = branchBits ? sql`, ${sql.raw(String(1 << i))} AS branch` : sql``;
    const group = sql`${grouped ? sql`, ${quotedGroup(terms, records)} AS name_group` : sql``}${bit}`;
    // The branch's CTEs, joined by id: a record holds all of them, and ranks by the weakest.
    const sources = held ? [held.name, ...termSets] : termSets;
    if (sources.length === 0) {
      const scores = scored ? sql`, 0 AS exact_score, 0 AS album_score` : sql``;
      return sql`SELECT ${library.id}, 1 AS level${scores}${group} FROM ${library}${where}`;
    }

    const [name, ...others] = sources;
    const joins = sql.join(
      others.map((other) => sql` INNER JOIN ${other} ON ${other}.id = ${name}.id`),
      sql``
    );
    const level =
      others.length === 0
        ? sql`${name}.level`
        : sql`GREATEST(${sql.join(
            sources.map((source) => sql`${source}.level`),
            sql`, `
          )})`;
    // The conditions and the name group read the record's columns.
    const readsLibrary = conditions.length > 0 || (grouped && quotedNames(terms).length > 0);
    const onLibrary = readsLibrary ? sql` INNER JOIN ${library} ON ${library.id} = ${name}.id${where}` : sql``;
    let scores = sql``;
    if (scored && !held) scores = sql`, 0 AS exact_score, 0 AS album_score`;
    else if (scored && termSets.length === 0) scores = sql`, ${name}.exact_score, ${name}.album_score`;
    // A track term can put a record whose names rank on a track level, where it scores 0.
    else if (scored) {
      const onNames = (score: SQL) => sql`CASE WHEN ${level} > ${LAST_NAME_LEVEL_SQL} THEN 0 ELSE ${score} END`;
      scores = sql`, ${onNames(sql`${name}.exact_score`)} AS exact_score, ${onNames(sql`${name}.album_score`)} AS album_score`;
    }
    const leveled = others.length === 0 ? level : sql`${level} AS level`;
    return sql`SELECT ${name}.id, ${leveled}${scores}${group} FROM ${name}${joins}${onLibrary}`;
  });

  const bestScores = scored ? sql`, MAX(exact_score) AS exact_score, MAX(album_score) AS album_score` : sql``;
  const bestGroup = grouped ? sql`, MIN(name_group) AS name_group` : sql``;
  const allBranches = branchBits ? sql`, bit_or(branch) AS branches` : sql``;
  const matched =
    selects.length === 1
      ? selects[0]
      : sql`SELECT id, MIN(level) AS level${bestScores}${bestGroup}${allBranches} FROM (${sql.join(selects, sql` UNION ALL `)}) AS branches GROUP BY id`;
  const words = ctes.map((cte) => sql`${cte}, `);
  const withMatched = sql`WITH ${sql.join(words, sql``)}matched AS MATERIALIZED (${matched})`;
  // The columns a record that neither a name nor a track matched has after its level.
  const noScores = sql`${scored ? sql`, 0, 0` : sql``}${grouped ? sql`, 3` : sql``}${branchBits ? sql`, 0` : sql``}`;
  const guessCte = guess ? sql`, guess AS MATERIALIZED (${guess})` : sql``;
  const guessOnly = sql`SELECT id, NULL::int${noScores} FROM guess
    WHERE NOT EXISTS (SELECT 1 FROM matched WHERE matched.id = guess.id)`;
  if (!alias) {
    if (!guess) return withMatched;
    return sql`${withMatched}${guessCte}, with_guess AS (
    SELECT * FROM matched
    UNION ALL
    ${guessOnly}
  )`;
  }

  const exact = alias.whole === undefined ? undefined : recordsByVariant(variantIs(alias.whole), []);
  const sources = [...similar, ...(exact ? [sql`SELECT id FROM variant_exact`] : [])];
  const union = sql.join(sources, sql` UNION `);
  return sql`${withMatched}${exact ? sql`, variant_exact AS MATERIALIZED (${exact})` : sql``}${
    trackFamily ? sql`, aliased AS MATERIALIZED (${union})` : sql``
  }${guessCte}, candidates AS (
    SELECT * FROM matched
    UNION ALL
    SELECT id, NULL::int${noScores} FROM ${trackFamily ? sql`aliased` : sql`(${union}) AS aliased`}
    WHERE NOT EXISTS (SELECT 1 FROM matched WHERE matched.id = aliased.id)${
      guess
        ? sql`
    UNION ALL
    ${guessOnly} AND NOT EXISTS (SELECT 1 FROM aliased WHERE aliased.id = guess.id)`
        : sql``
    }
  )`;
}

/**
 * The first page's share of each family, `[names, aliases, tracks, oneSongs]`, from their counts. `exact`, the names
 * that equal the whole query (see {@link nameGroup}), take their places first. One place in ten is then kept for aliases
 * and one for songs, so none under ten; when the exact names leave fewer than both, songs get up to half, rounded down,
 * and aliases the rest. The songs are `tracks`, the song matches, and `oneSongs`, those on one song (given with track
 * levels on), which take the songs' places first. Places the names leave empty go to the one-song matches, then
 * aliases, then tracks. `guesses` (given with `oneSongs`) come between the one-song matches and the aliases: they take
 * the places the one-song matches leave, less those still kept for aliases and songs. The pages after the first hold the
 * rest of each family in page order: names, one-song matches, guesses, aliases, tracks.
 */
export function firstPageShares(
  pageSize: number,
  names: SQL,
  aliases: SQL,
  tracks: SQL,
  exact: SQL = sql`0`,
  oneSongs?: SQL,
  guesses?: SQL
): [SQL, SQL, SQL, SQL, SQL?] {
  const size = sql`${pageSize}::int`;
  const reserve = sql`${Math.floor(pageSize / 10)}::int`;
  const left = sql`GREATEST(${size} - ${exact}, 0)`;
  const songs = oneSongs ? sql`(${oneSongs} + ${tracks})` : tracks;
  const aliasReserve = sql`LEAST(${reserve}, ${aliases}, ${left} - LEAST(${reserve}, ${songs}, ${left} / 2))`;
  const songReserve = sql`LEAST(${reserve}, ${songs}, ${left} - ${aliasReserve})`;
  const nameShare = sql`LEAST(${names}, ${size} - ${aliasReserve} - ${songReserve})`;
  if (!oneSongs) {
    const aliasShare = sql`LEAST(${aliases}, ${size} - ${nameShare} - ${songReserve})`;
    const trackShare = sql`LEAST(${tracks}, ${size} - ${nameShare} - ${aliasShare})`;
    return [nameShare, aliasShare, trackShare, sql`0`];
  }
  const oneShare = sql`LEAST(${oneSongs}, ${size} - ${nameShare} - ${aliasReserve})`;
  const guessShare =
    guesses && sql`LEAST(${guesses}, ${size} - ${nameShare} - GREATEST(${oneShare}, ${songReserve}) - ${aliasReserve})`;
  const lessGuesses = guessShare ? sql` - ${guessShare}` : sql``;
  const aliasShare = sql`LEAST(${aliases}, ${size} - ${nameShare} - GREATEST(${oneShare}, ${songReserve})${lessGuesses})`;
  const trackShare = sql`LEAST(${tracks}, ${size} - ${nameShare} - ${oneShare} - ${aliasShare}${lessGuesses})`;
  return [nameShare, aliasShare, trackShare, oneShare, guessShare];
}

/**
 * For each record only a variant brought in, the closest matching variant, as the columns `matched_via_alias` is read
 * from. It runs for the page's rows only.
 */
function variantHint({ minSimilarity, similar, whole }: AliasTexts): SQL {
  const texts: (string | SQL)[] = whole === undefined ? [...similar] : [...similar, whole];
  // So that the variant an accented query is exactly, filed plain, is the closest of those reported. A variant equal to
  // the text as typed goes ahead of it: the two score the same.
  const accented = whole !== undefined && foldedTerm(whole) !== whole ? whole : undefined;
  if (accented !== undefined) texts.push(foldedTerm(accented));
  const asTypedFirst =
    accented === undefined
      ? sql``
      : sql`lower(asa.variant) IN (${sql.join(
          [...new Set([accented, accented.normalize('NFC')])].map((spelling) => sql`lower(${spelling})`),
          sql`, `
        )}) DESC, `;
  const tests = [
    ...similar.map((text) => aliasVariantMatches(text, minSimilarity)),
    ...(whole === undefined ? [] : [variantIs(whole)]),
  ];
  const closeness = sql`GREATEST(${sql.join(
    texts.map((text) => sql`similarity(asa.variant, ${text})`),
    sql`, `
  )})`;
  return sql`LEFT JOIN LATERAL (
    SELECT ${closeness} AS alias_max_sim, asa.variant AS alias_matched_variant, asa.source AS alias_matched_source
    FROM ${aliasRows}
    WHERE page.page_level IS NULL AND asa.artist_id = ${library_artist_view.artist_id}
      AND (${sql.join(
        tests.map((test) => sql`(${test})`),
        sql` OR `
      )})
    ORDER BY ${asTypedFirst}alias_max_sim DESC, asa.variant ASC LIMIT 1
  ) AS hint ON TRUE`;
}

/** A page row's match: its level, NULL for an alias record, and whether a name or track matched at all. */
type MatchedPageRow = { id: number; page_level: number | null; page_named?: boolean };

/** The positive terms of a branch that songs answer: its words, then its `track:` and quoted terms. */
function songTermsOf({ words, terms, substrings }: FlatBranch): (string | CatalogTerm)[] {
  if (substrings) return [];
  return [...words, ...terms.filter((t) => !t.negated && readsTracks(t))];
}

/** A song term as the one-song test compares it. A `track:` term is never held by a name. */
function songTerm(term: string | CatalogTerm, records: AccentedRecords): SongTerm {
  const tsquery = (query: string) => sql`to_tsquery('simple', ${foldedTerm(query)})`;
  if (typeof term === 'string') {
    return {
      word: term,
      query: tsquery(trackQuery(term)),
      whole: tsquery(toTrackLexeme(term)),
      inTitle: sql.join(nameTerms(term, records, true), sql` OR `),
    };
  }
  const { value, exact } = term;
  const inTitle = isNameTerm(term) ? termPredicate(term, records, TITLE_COLUMNS) : sql`FALSE`;
  if (!exact) return { word: value, query: tsquery(trackQuery(value)), whole: tsquery(toTrackLexeme(value)), inTitle };
  const phrase = phraseQuery(value);
  return { word: apartAtPunctuation(value) || value, query: phrase, whole: phrase, inTitle };
}

/** A positive term that reads tracks, as the hints compare it. A `track:` term is never held by a name. */
function termHint(term: CatalogTerm, records: AccentedRecords): HintTerm {
  const { value, exact } = term;
  const inNames = isNameTerm(term) ? termPredicate(term, records) : sql`FALSE`;
  if (!exact) return { word: value, query: sql`to_tsquery('simple', ${foldedTerm(trackQuery(value))})`, inNames };
  return { word: apartAtPunctuation(value) || value, query: phraseQuery(value), inNames };
}

/**
 * The hints of the page's records that matched on a track level: a level past the names, or none because an alias
 * variant brings the record in too. They are of the words a record must hold and the `track:` and quoted terms it must
 * hold, never excluded ones.
 */
function pageTrackHints(
  rows: MatchedPageRow[],
  branches: FlatBranch[],
  records: AccentedRecords
): Promise<Map<number, TrackMatchHint[]>> {
  const onTracks = rows.filter((r) => r.page_named && (r.page_level === null || r.page_level > LAST_NAME_LEVEL));
  const words = normalizeQueryWords(branches.flatMap((b) => b.words).join(' '));
  const terms = distinctTerms(branches.flatMap((b) => b.terms).filter((t) => !t.negated && readsTracks(t)));
  return readTrackHints(
    onTracks.map((r) => r.id),
    [
      ...words.map((word) => ({
        word,
        query: sql`to_tsquery('simple', ${foldedTerm(trackQuery(word))})`,
        inNames: sql.join(nameTerms(word, records), sql` OR `),
      })),
      ...terms.map((term) => termHint(term, records)),
    ]
  );
}

/** The families of a page with track levels on, in page order. */
const [NAMES, ONE_SONG, GUESSES, ALIASES, OTHER_SONGS] = [0, 1, 2, 3, 4];

/** A one-time filter, so that a search with no guess reads no row of `ranked` in search of one. */
const ANY_GUESS = sql`(SELECT EXISTS (SELECT 1 FROM guess))`;

/** What the split of the song matches is made from. `ranked` holds each candidate's `page_side`, its family so far. */
type SongSplit = {
  branches: FlatBranch[];
  records: AccentedRecords;
  /** The order of a family that is not ordered by the level of a song. */
  order: SQL;
  /** How many one-song matches, at most, the page can use. It may read the `sizes` CTE. */
  wanted: SQL;
  /** How many rows of a family can reach the page. */
  reach: number;
  /** Set when `ranked` holds `page_guess`, the guess's rank of a record, NULL for one that is not a guess. */
  guessed: boolean;
};

/**
 * The CTEs that split the song matches of `ranked`, whose `page_side` is {@link OTHER_SONGS}, into the one-song matches
 * and the rest, for a query some branch of which has two or more song terms. Each is a `candidates` row with
 * `page_song`, its {@link oneSongLevel}.
 *
 * A materialized CTE is computed only as far as it is read, so each stream tests its records in the order their family
 * takes them and stops when the page can use no more: `record4` and `record5` hold the matches on level 4 and 5, and a
 * song can hold every word as a whole word only on level 4. Every match is read only when there are fewer one-song
 * matches than the page can use, which is also the only time the other song matches are on the page. The matches a
 * variant brings in too, and those that are guesses too, are all tested, since each one that fails counts with the
 * guesses or the alias records instead.
 */
function songSplit({ branches, records, order, wanted, reach, guessed }: SongSplit) {
  const terms = branches.map((b) => songTermsOf(b).map((term) => songTerm(term, records)));
  const level = oneSongLevel(sql`c.page_id`, terms, sql`c.page_branches`);
  const tested = (rows: SQL) => sql`SELECT c.*, song.level AS page_song FROM (${rows}) AS c
      CROSS JOIN LATERAL (SELECT ${level} AS level OFFSET 0) AS song`;
  const side = sql`page_side = ${sql.raw(String(OTHER_SONGS))}`;
  const inFamily = (of: number) => sql`ranked WHERE page_side = ${sql.raw(String(of))}`;
  // The song matches that are in another family when no one song holds the words, and so are tested ahead of the rest.
  const apart = guessed ? sql`(page_aliased OR page_guess IS NOT NULL)` : sql`page_aliased`;
  const inStream = guessed ? sql`NOT page_aliased AND page_guess IS NULL` : sql`NOT page_aliased`;
  const notAGuess = guessed ? sql` AND page_guess IS NULL` : sql``;
  const stream = (record: number) =>
    tested(sql`SELECT * FROM ranked WHERE ${side} AND ${inStream} AND page_record = ${sql.raw(String(record))}
      ORDER BY ${order}, page_id ASC OFFSET 0`);
  const stillWanted = sql`${wanted} - (SELECT COUNT(*) FROM whole_songs)`;
  // How many of the other matches the page can use: none once the one-song matches are all it can take.
  const rest = sql`(SELECT CASE WHEN one_count >= ${wanted} THEN 0 ELSE ${reach}::int END FROM taken)`;
  return {
    /** Read by the counts, so it precedes `sizes`. */
    aliased: sql`alias_songs AS MATERIALIZED (${tested(sql`SELECT * FROM ranked WHERE ${side} AND ${apart}`)})`,
    /** The count of aliased matches that are on no one song, and are no guess. */
    aliasRest: sql`(SELECT COUNT(*) FROM alias_songs WHERE page_song IS NULL${notAGuess})::int`,
    /** The count of guesses among the song matches that are on no one song. */
    guessRest: sql`(SELECT COUNT(*) FROM alias_songs WHERE page_song IS NULL AND page_guess IS NOT NULL)::int`,
    /** Follows `sizes`. */
    streams: sql`record4 AS MATERIALIZED (${stream(4)}),
      record5 AS MATERIALIZED (${stream(5)}),
      whole_songs AS MATERIALIZED (SELECT * FROM record4 WHERE page_song = 4 LIMIT ${wanted}),
      one_songs AS MATERIALIZED (SELECT * FROM whole_songs
        UNION ALL (SELECT * FROM record4 WHERE page_song = 5 LIMIT ${stillWanted})
        UNION ALL (SELECT * FROM record5 WHERE page_song = 5 LIMIT ${stillWanted})
        UNION ALL SELECT * FROM alias_songs WHERE page_song IS NOT NULL
      ), taken AS (SELECT COUNT(*)::int AS one_count FROM one_songs)`,
    /** The rows of each family, by its number. */
    families: [
      sql`SELECT *, NULL::int AS page_song FROM ${inFamily(NAMES)}`,
      sql`SELECT * FROM one_songs`,
      sql`SELECT *, NULL::int AS page_song FROM ${inFamily(GUESSES)}${guessed ? sql` AND ${ANY_GUESS}` : sql``}
        UNION ALL SELECT * FROM alias_songs WHERE page_song IS NULL${guessed ? sql` AND page_guess IS NOT NULL` : sql``}`,
      sql`SELECT *, NULL::int AS page_song FROM ${inFamily(ALIASES)}
        UNION ALL SELECT * FROM alias_songs WHERE page_song IS NULL${notAGuess}`,
      sql`(SELECT * FROM record4 WHERE page_song IS NULL LIMIT ${rest})
        UNION ALL (SELECT * FROM record5 WHERE page_song IS NULL LIMIT ${rest})`,
    ].map((rows, of) => sql`(SELECT *, ${sql.raw(String(of))} AS page_family FROM (${rows}) AS members) AS family`),
  };
}

/**
 * Answer a catalog query from `library`: filtered, then ordered by level and the requested sort within a level. A
 * `found` of 0, no name or track match, leaves it to the caller whether the fallbacks have anything to add. Otherwise
 * the answer is whole, the guess included.
 *
 * @param branches Non-empty output of {@link planBranches}.
 * @param view The caller's view-row projection and the joins it depends on.
 * @param typedQuery The query as typed, which `relevance` compares names and variants with. It differs from
 *   `params.q` when the term limit cut the query.
 * @param alias Set when the alias family applies.
 * @param countNames Whether `named` is to be counted apart from `found`.
 * @param guess The closest-spelling guess as `(id, guess_rank)` rows, set when the request is one that gets a guess. It
 *   is read only with track levels on, and only when a track matches and no record is on a name level: such a record
 *   stops it, and with no match at all the caller runs it.
 * @returns The page's rows, each with its `page_level` (NULL for an alias match, on a track level or not, and for a
 *   guess nothing else matched) and, with more than one family, its `page_family` (0 for a name or an exact variant;
 *   with track levels on, 1 for a one-song match, 2 for a guess, 3 for an alias and 4 for another song match, and
 *   otherwise 1 for an alias); the count of every record; the count of name and track matches; and, with track levels
 *   on, the page's track hints by record id.
 */
export async function searchFlatFirst(
  branches: FlatBranch[],
  params: LibraryQueryParams,
  view: { projection: SQL; joins: SQL },
  typedQuery: string = params.q,
  alias?: AliasSearch,
  countNames = false,
  guess?: SQL
): Promise<{
  rows: unknown[];
  total: number;
  found: number;
  named: number;
  trackHints?: Map<number, TrackMatchHint[]>;
}> {
  const variants = alias && aliasTexts(branches, typedQuery, alias);
  const accented = await readAccentedRecords();
  const tracks = getTrackIndexConfig().enabled;
  // Only what a record must hold can put it on a track level; an excluded word or term just reads the tracks.
  const trackFamily =
    tracks &&
    branches.some((b) => (!b.substrings && b.words.length > 0) || b.terms.some((t) => !t.negated && readsTracks(t)));
  // With one song term a branch, every song match is on one song, so no track list need be read to order them.
  const songRead = trackFamily && branches.some((b) => songTermsOf(b).length > 1);
  // Without track levels every match is a name match, so `found` counts them.
  const namesApart = countNames && trackFamily;
  const families = variants !== undefined || trackFamily;
  // Only a track match leaves a page that holds both the guess and something matched.
  const guessRanks = trackFamily ? guess : undefined;
  // The view inner-joins the membership, so it must bound the page and the count too, as the filters do.
  const predicates = recordPredicates(params);
  let records = variants ? sql`candidates AS matched` : sql`matched`;
  if (guessRanks && !variants) records = sql`with_guess AS matched`;
  // A record a query names: on a name level, or brought in by a variant that is the typed query.
  const isNamed =
    variants?.whole === undefined
      ? sql`matched.level <= ${LAST_NAME_LEVEL_SQL}`
      : sql`(matched.level <= ${LAST_NAME_LEVEL_SQL} OR matched.id IN (SELECT id FROM variant_exact))`;
  const from = (sortJoin: SQL) => sql`FROM ${records} INNER JOIN ${library} ON ${library.id} = matched.id ${sortJoin}
    WHERE ${sql.join(predicates, sql` AND `)}`;
  // Read only when a match the filters keep is on a track and none is on a name level, which is decided inside the
  // statement. The gate reads the materialized CTE, not the union over it, which would then be built apart from the
  // page.
  const gatedGuess = () => {
    const some = (test: SQL) =>
      sql`EXISTS (SELECT 1 FROM matched INNER JOIN ${library} ON ${library.id} = matched.id
        WHERE ${sql.join([...predicates, test], sql` AND `)})`;
    const gate = sql`${some(sql`matched.level IS NOT NULL`)} AND NOT ${some(sql`matched.level <= ${LAST_NAME_LEVEL_SQL}`)}`;
    // Under `relevance` a record with an exact variant is already among the names, so it is no guess.
    const unplaced =
      params.sort === 'relevance' && variants?.whole !== undefined
        ? sql` AND ranks.id NOT IN (SELECT id FROM variant_exact)`
        : sql``;
    return sql`SELECT * FROM (${guessRanks}) AS ranks WHERE (SELECT ${gate})${unplaced}`;
  };
  const eligibleGuess = guessRanks && gatedGuess();
  // The record's place in the guess, NULL for one that is not a guess. No join: most searches have no guess.
  const guessPlace = sql`array_position(ARRAY(SELECT id FROM guess ORDER BY guess_rank), ${library.id})`;
  // A record on a name level stops the guess, so where there is a guess none is on one: its place is not looked up.
  const pageGuess = sql`CASE WHEN matched.level <= ${LAST_NAME_LEVEL_SQL} THEN NULL ELSE ${guessPlace} END`;

  const { sort } = params;
  const playsJoin =
    sort === 'plays' || sort === 'relevance'
      ? sql`LEFT JOIN ${album_plays} ON ${album_plays.album_id} = ${library.id}`
      : sql``;
  // The page's sort columns, and the keys after the level. `desc` inverts a column sort's primary key only;
  // `relevance` ignores `order`. The page and the rows projected from it order the same way.
  let columns: SQL;
  let keys: SQL;
  // Sorts ahead of the level.
  let lead = sql``;
  // Set when the rows carry `page_name_group`.
  let byName = false;
  // A track match is ranked by level and plays, and a guess by its spelling, so their names are not compared.
  const byTrackOrGuess = guessRanks
    ? sql`matched.level > ${LAST_NAME_LEVEL_SQL} OR ${pageGuess} IS NOT NULL`
    : sql`matched.level > ${LAST_NAME_LEVEL_SQL}`;
  const onNames = (group: SQL) => (trackFamily ? sql`CASE WHEN ${byTrackOrGuess} THEN 3 ELSE ${group} END` : group);
  // A record on no name level that a variant brings in is an alias match, whether or not it is on a track level.
  const noName = trackFamily
    ? sql`(matched.level IS NULL OR matched.level > ${LAST_NAME_LEVEL_SQL})`
    : sql`matched.level IS NULL`;
  const aliasMember = sql`${library.id} IN (SELECT id FROM aliased)`;
  // The family of a candidate, when there are several. A song match is a one-song match, unless its songs have to be
  // read to tell, which {@link songSplit} does.
  const aliasFamily = sql.raw(String(trackFamily ? ALIASES : 1));
  const songFamily = sql.raw(String(songRead ? OTHER_SONGS : ONE_SONG));
  let family = !trackFamily
    ? sql`CASE WHEN matched.level IS NULL THEN 1 ELSE 0 END`
    : variants
      ? sql`CASE WHEN matched.level IS NULL THEN ${aliasFamily} WHEN matched.level > ${LAST_NAME_LEVEL_SQL}
          THEN ${songFamily} ELSE 0 END`
      : sql`CASE WHEN matched.level > ${LAST_NAME_LEVEL_SQL} THEN ${songFamily} ELSE 0 END`;
  // An alias match on a track level sorts with the other alias matches, which have no level.
  let pageLevel = sql`matched.level`;
  if (trackFamily && variants) {
    pageLevel = sql`CASE WHEN matched.level > ${LAST_NAME_LEVEL_SQL} AND ${aliasMember} THEN NULL ELSE matched.level END`;
  }
  if (sort === 'relevance') {
    columns = sql`matched.exact_score AS page_exact, matched.album_score AS page_album, ${PLAYS_KEY} AS page_plays`;
    keys = sql`page_exact DESC, page_album DESC, page_plays DESC`;
    // Names are compared with the query as typed for bare words, and otherwise with its positive quoted terms: other
    // field and negated terms never affect rank, and neither side of an `OR` is the whole query.
    if (branches.some((b) => quotedNames(b.terms).length > 0)) {
      byName = true;
      // A name typed as it is filed, its quote marks among its words, is still the whole query: it goes ahead of one
      // equal to a quoted part only, in groups below theirs, exact first.
      const group = isWordsAndQuotes(branches)
        ? sql`CASE ${nameGroup(typedQuery.trim(), accented(typedQuery))} WHEN 1 THEN -1 WHEN 2 THEN 0 ELSE matched.name_group END`
        : sql`matched.name_group`;
      columns = sql`${onNames(group)} AS page_name_group, ${columns}`;
      lead = sql`page_name_group ASC, `;
    } else if (isBareWords(branches)) {
      byName = true;
      const group = onNames(nameGroup(typedQuery.trim(), accented(typedQuery)));
      if (variants) {
        // An exact variant's records are placed among the names: after level 1, ahead of the other levels.
        // `IN`, which Postgres hashes: a join to a CTE it takes to be small is run once for every record.
        const isExact = sql`${library.id} IN (SELECT id FROM variant_exact)`;
        family = trackFamily
          ? sql`CASE WHEN ${noName} AND ${isExact} THEN 0 WHEN matched.level IS NULL THEN ${aliasFamily}
              WHEN matched.level > ${LAST_NAME_LEVEL_SQL} THEN ${songFamily} ELSE 0 END`
          : sql`CASE WHEN matched.level IS NULL AND NOT (${isExact}) THEN 1 ELSE 0 END`;
        // Exact records are among `aliased`, so they lose a track level as other alias matches do.
        const nameRank = trackFamily
          ? sql`CASE WHEN ${family} = ${aliasFamily} THEN 3 ELSE ${group} END`
          : sql`CASE WHEN ${family} = 0 THEN ${group} ELSE 3 END`;
        columns = sql`${nameRank} AS page_name_group,
          ${isExact} AS page_variant, ${columns}`;
        lead = sql`page_name_group ASC,
          CASE WHEN page_name_group < 3 OR page_level = 1 THEN 1 WHEN page_variant THEN 2 ELSE 3 END ASC, `;
      } else {
        columns = sql`${group} AS page_name_group, ${columns}`;
        lead = sql`page_name_group ASC, `;
      }
    }
  } else {
    const [primary, secondary] = SORT_KEYS[sort];
    columns = sql`${primary} AS page_primary, ${secondary} AS page_secondary`;
    keys = sql`page_primary ${sql.raw(params.order === 'asc' ? 'ASC' : 'DESC')}, page_secondary ASC`;
  }
  // A guess that nothing matched has no level. One that is also a song match keeps its side until its songs are read.
  if (guessRanks) {
    family = sql`CASE WHEN matched.level IS NULL AND ${guessPlace} IS NOT NULL THEN ${sql.raw(String(GUESSES))} ELSE ${family} END`;
    columns = sql`${pageGuess} AS page_guess, ${columns}`;
  }
  const order = sql`${lead}page_level ASC, ${keys}`;
  // A record on several active bins must show one the caller filtered by.
  const shownBins = params.rotation_bins?.length
    ? sql`WHERE ${library_artist_view.rotation_bin} IN (${valueList(params.rotation_bins)})`
    : sql``;

  // With several families, one position chooses the page and orders its rows: the first page's share of each, then
  // the rest of each. With one it is the order above.
  const position = families ? sql`page_turn ASC, page_family ASC, page_rank ASC` : order;
  let page: SQL;
  if (families) {
    // A row on this page is among its family's first `reach`, so only those are sorted and ranked.
    const reach = (params.page + 1) * params.limit;
    const head = (
      source: SQL,
      by: SQL = order
    ) => sql`(SELECT *, ROW_NUMBER() OVER (ORDER BY ${by}, page_id ASC) AS page_rank
        FROM (SELECT * FROM ${source}
          ORDER BY ${by}, page_id ASC LIMIT ${reach}) AS head)`;
    const inFamily = (of: number) => sql`ranked WHERE page_family = ${sql.raw(String(of))}`;
    const songOrder = (level: SQL) => sql`${lead}${level} ASC, ${keys}`;
    // Below 3, the name equals the query; every such record is in the names family.
    const exact = byName ? sql`exact_count` : undefined;
    // The first page has room for no more one-song matches than it would hold if every song match were one.
    const [, , , room] = firstPageShares(
      params.limit,
      sql`name_count`,
      sql`alias_count`,
      sql`0`,
      exact,
      sql`song_count`
    );
    const split = songRead
      ? songSplit({
          branches,
          records: accented,
          order,
          wanted: params.page === 0 ? sql`(SELECT ${room} FROM sizes)` : sql`${reach}::int`,
          reach,
          guessed: guessRanks !== undefined,
        })
      : undefined;
    // `ranked` names a candidate's family `page_side` when the split has yet to settle it.
    const side = split ? sql`page_side` : sql`page_family`;
    const counted = (of: number) => sql`COUNT(*) FILTER (WHERE ${side} = ${sql.raw(String(of))})::int`;
    const aliasCount = split ? sql`${counted(ALIASES)} + ${split.aliasRest}` : counted(trackFamily ? ALIASES : 1);
    let songCount = sql``;
    let guessCount: SQL | undefined;
    if (split) {
      songCount = sql`${counted(OTHER_SONGS)} - ${split.aliasRest}`;
      if (guessRanks) {
        songCount = sql`${songCount} - ${split.guessRest}`;
        guessCount = sql`${counted(GUESSES)} + ${split.guessRest}`;
      }
    } else if (trackFamily) {
      songCount = counted(ONE_SONG);
      if (guessRanks) guessCount = counted(GUESSES);
    }
    const songColumns = split
      ? sql`, ${variants ? aliasMember : sql`FALSE`} AS page_aliased${
          branches.length > 1 ? sql`, matched.branches AS page_branches` : sql``
        }`
      : sql``;

    const oneCount = split ? sql`one_count` : sql`song_count`;
    const otherCount = split ? sql`song_count - one_count` : sql`0`;
    const [nameShare, aliasShare, trackShare, oneShare, guessShare] = firstPageShares(
      params.limit,
      sql`name_count`,
      sql`alias_count`,
      trackFamily ? otherCount : sql`0`,
      exact,
      trackFamily ? oneCount : undefined,
      guessCount && sql`guess_count`
    );
    const guessTurn = guessShare ? sql` WHEN ${sql.raw(String(GUESSES))} THEN ${guessShare}` : sql``;
    const shares = trackFamily
      ? sql` WHEN ${sql.raw(String(ONE_SONG))} THEN ${oneShare}${guessTurn} WHEN ${sql.raw(String(ALIASES))} THEN ${aliasShare} ELSE ${trackShare}`
      : sql` ELSE ${aliasShare}`;
    // Under `relevance` guesses come closest first; a chosen sort orders them as it does every family.
    const guessOrder = sort === 'relevance' ? sql`page_guess ASC` : keys;
    let heads: SQL[];
    if (split) {
      const [names, ones, guesses, aliases, others] = split.families;
      heads = [
        head(names),
        head(ones, songOrder(sql`page_song`)),
        ...(guessRanks ? [head(guesses, guessOrder)] : []),
        head(aliases),
        head(others),
      ];
    } else if (trackFamily) {
      // An aliased record has no `page_level`, so the song matches order by their own.
      heads = [
        head(inFamily(NAMES)),
        head(inFamily(ONE_SONG), songOrder(sql`page_record`)),
        ...(guessRanks ? [head(sql`${inFamily(GUESSES)} AND ${ANY_GUESS}`, guessOrder)] : []),
        head(inFamily(ALIASES)),
      ];
    } else {
      heads = [head(inFamily(0)), head(inFamily(1))];
    }
    page = sql`WITH ranked AS MATERIALIZED (
        SELECT ${library.id} AS page_id, ${pageLevel} AS page_level, ${family} AS ${side},
               matched.level IS NOT NULL AS page_named, ${namesApart ? sql`${isNamed} AS page_is_named, ` : sql``}${
                 trackFamily ? sql`matched.level AS page_record, ` : sql``
               }${columns}${songColumns}
        ${from(playsJoin)}
      )${split ? sql`, ${split.aliased}` : sql``}, sizes AS (
        SELECT COUNT(*) FILTER (WHERE page_named)::int AS found_count,
               ${counted(NAMES)} AS name_count,
               ${aliasCount} AS alias_count${
                 guessCount
                   ? sql`,
               ${guessCount} AS guess_count`
                   : sql``
               }${
                 byName
                   ? sql`,
               COUNT(*) FILTER (WHERE page_name_group < 3)::int AS exact_count`
                   : sql``
               }${
                 trackFamily
                   ? sql`,
               ${songCount} AS song_count`
                   : sql``
               }${
                 namesApart
                   ? sql`,
               COUNT(*) FILTER (WHERE page_is_named)::int AS named_count`
                   : sql``
               }
        FROM ranked
      )${split ? sql`, ${split.streams}` : sql``}
      SELECT heads.*, CASE WHEN page_rank <= CASE page_family WHEN 0 THEN ${nameShare}${shares} END
        THEN 0 ELSE 1 END AS page_turn,
        name_count + alias_count${trackFamily ? sql` + song_count` : sql``}${guessCount ? sql` + guess_count` : sql``} AS page_total, found_count AS page_found${
          namesApart ? sql`, named_count AS page_names` : sql``
        }
      FROM (${sql.join(heads, sql` UNION ALL `)}) AS heads CROSS JOIN sizes${split ? sql` CROSS JOIN taken` : sql``}`;
  } else {
    // With one family every record is a name or track match.
    page = sql`SELECT ${library.id} AS page_id, matched.level AS page_level,
             ${columns}, COUNT(*) OVER ()::int AS page_total, COUNT(*) OVER ()::int AS page_found
      ${from(playsJoin)}`;
  }

  const dataQuery = sql`
    ${matchedCte(branches, {
      scored: sort === 'relevance',
      alias: variants,
      tracks,
      trackFamily,
      branchBits: songRead && branches.length > 1,
      records: accented,
      guess: eligibleGuess,
    })}, page AS (
      ${page}
      ORDER BY ${position}, page_id ASC
      LIMIT ${params.limit} OFFSET ${params.page * params.limit}
    )
    SELECT * FROM (
      SELECT DISTINCT ON (id) * FROM (
        SELECT page.*, ${view.projection}${variants ? sql`, hint.*` : sql``}
        FROM page INNER JOIN ${library_artist_view} ON ${library_artist_view.id} = page.page_id ${view.joins}
        ${variants ? variantHint(variants) : sql``}
        ${shownBins}
      ) AS raw
      ORDER BY id ASC, ${ROTATION_BIN_DEDUP_ORDINAL} ASC
    ) AS deduped
    ORDER BY ${position}, id ASC
  `;
  const rows = (await db.execute(dataQuery)) as unknown as (MatchedPageRow & {
    page_total: number;
    page_found: number;
    page_names?: number;
  })[];
  if (rows.length > 0) {
    const trackHints = trackFamily ? await pageTrackHints(rows, branches, accented) : undefined;
    const { page_total: total, page_found: found, page_names: named = found } = rows[0];
    return { rows, total, found, named, trackHints };
  }
  // Every page row carries the counts, so only an empty page past the first needs them read: on the first, an empty
  // page is an empty answer.
  if (params.page === 0) return { rows, total: 0, found: 0, named: 0 };

  // Alias records and guesses that nothing matched have no level, and are no match.
  const nameCount = variants || guessRanks ? sql`, COUNT(matched.level)::int AS found` : sql``;
  const named = namesApart ? sql`, COUNT(*) FILTER (WHERE ${isNamed})::int AS named` : sql``;
  const countQuery = sql`${matchedCte(branches, { alias: variants, tracks, trackFamily, records: accented, guess: eligibleGuess })} SELECT COUNT(*)::int AS total${nameCount}${named} ${from(sql``)}`;
  const [counts] = (await db.execute(countQuery)) as unknown as { total: number; found?: number; named?: number }[];
  const total = counts?.total ?? 0;
  // With neither alias records nor guesses, every record is a name or track match.
  const found = counts?.found ?? total;
  return { rows, total, found, named: counts?.named ?? found };
}
