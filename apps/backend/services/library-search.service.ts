import { inArray, sql, type Column, type SQL } from 'drizzle-orm';
import {
  db,
  library,
  library_artist_view,
  library_urls,
  genres,
  format as formatTable,
  album_plays,
  extractSqlState,
  ROTATION_BINS,
  type LibraryArtistViewEntry,
} from '@wxyc/database';
import type { LibraryQueryResponse, TrackMatchHint } from '@wxyc/shared/dtos';
import {
  parseSearchQuery,
  CATALOG_PARSER_CONFIG,
  CATALOG_TRACK_PARSER_CONFIG,
  type CatalogColumnField,
  type CatalogField,
  type SearchCondition,
} from './search-parser.service.js';
import {
  runCatalogTrackSearchCascade,
  searchLibraryByTrigramBoth,
  trigramGuessRanks,
  type CatalogFallback,
  type LmlFallbackRun,
  type TaggedLibraryViewEntry,
} from './library.service.js';
import { buildCard, type RotationCardWire } from '../utils/rotation-card.js';
import type { ArtistMatchHint, ArtistSearchAliasSource } from './requestLine/types.js';
import { getConfig as getCatalogSearchAliasConfig } from '../config/catalogSearchAlias.js';
import { getConfig as getCatalogSharedMatcherConfig } from '../config/catalogSharedMatcher.js';
import { getConfig as getTrackIndexConfig } from '../config/catalogTrackIndexMatch.js';
import { getConfig as getSongTitleTypoConfig } from '../config/catalogSongTitleTypoMatch.js';
import { correctSongTitle, rankByCloseness } from './library-song-title-typo.service.js';
import { MAX_TRACK_HINTS } from './library-track-hints.service.js';
import {
  fallbackFilter,
  planBranches,
  recordFilter,
  searchFlatFirst,
  type CatalogTerm,
} from './library-shared-matcher.service.js';
import { checkLibraryArtistNameHealth } from './library-artist-name-assertion.service.js';
import { getServicesPostHogClient } from '../utils/posthog.js';
import WxycError from '../utils/error.js';
import { ilikeEscaped } from '../utils/sql-like.js';
import { hasAlphanumeric } from '../utils/text-query.js';
import { missingSql } from '../utils/library-missing.js';
import {
  buildAliasHitsCte,
  buildAliasOnlyTier,
  ALIAS_HITS_PROJECTION,
  ALIAS_HITS_PROJECTION_NULLS,
  type AliasHitFields,
} from '../utils/alias-hits.js';
import { ROTATION_BIN_DEDUP_ORDINAL } from '../utils/rotation-bin-order.js';
import { rawProjection } from '../utils/sql-projection.js';

/** `relevance` is the shared matcher's ranking; with the matcher off it is exactly `album asc`. */
export type CatalogSort = 'artist' | 'album' | 'plays' | 'date' | 'relevance';
/** The sorts that order by catalog columns, in the requested {@link CatalogOrder}. */
export type ColumnSort = Exclude<CatalogSort, 'relevance'>;
export type CatalogOrder = 'asc' | 'desc';

/**
 * Bins exposed as catalog tag filters — the complete set, not a subset.
 * Aliased rather than redeclared so it cannot drift from `freq_enum`; the array
 * (ordered) form is load-bearing because `parseRotationBinsQueryList` renders it
 * into a user-facing error via `.join(', ')`.
 */
export const VALID_ROTATION_BINS = ROTATION_BINS;
export type CatalogRotationBin = (typeof VALID_ROTATION_BINS)[number];

export type LibraryQueryParams = {
  q: string;
  page: number;
  limit: number;
  sort: CatalogSort;
  order: CatalogOrder;
  on_streaming?: boolean;
  /** When true, only albums currently marked missing in the library. */
  missing?: boolean;
  /** OR filter — empty/undefined means no genre constraint. */
  genres?: string[];
  /** OR filter — empty/undefined means no format constraint. */
  formats?: string[];
  /** OR filter — active rotation_bin must be one of these values. */
  rotation_bins?: CatalogRotationBin[];
};

export type AlbumSearchResultRow = {
  id: number;
  add_date: string;
  album_title: string;
  artist_name: string;
  artist_id: number;
  code_letters: string;
  code_number: number;
  code_artist_number: number;
  // BS#2835: the slot's compilation section letter; NULL except on the lettered V/A slots.
  code_comp_letter: string | null;
  // BS#2886: the release's raw volume letter(s), telling apart volumes of a set filed at one slot; NULL when unlettered.
  code_volume_letters: string | null;
  format_name: string;
  genre_name: string;
  // BS#2639: the shelf, so a result row can link to the card it names rather
  // than to whichever of the artist's memberships sorts lowest. Paired with
  // `artist_id` above, not a substitute for it: `genre_artist_crossreference`
  // is unique on the PAIR, and `code_artist_number` on this row is the code
  // in THIS genre.
  genre_id: number;
  label: string;
  label_id: number | null;
  rotation_bin: string | null;
  // The card the release is filed under, from the same CURRENT_DATE-filtered
  // rotation JOIN as `rotation_bin` — non-null only while actively rotating.
  // `card.bin` is the card's own `rotation_cards.bin` (see `buildCard`).
  card: RotationCardWire | null;
  // BS#2492: the release's definitive links, position-ordered, `[]` when none.
  // RELEASE-SCOPED and unconditional (unlike `card`/`rotation_bin` above, which
  // ride the CURRENT_DATE-filtered rotation JOIN): they persist on the release,
  // so a non-rotating hit still carries its links. Sourced from a correlated
  // `library_urls` subquery in the row projection — an array-valued scalar, so
  // it folds cleanly into the DISTINCT ON collapse without a row-multiplying
  // join. The cascade (track-title) mapper has no SQL row to read, so its rows
  // carry `[]`; the release detail (getAlbumFromDB) is the always-populated
  // surface for a cascade-only hit.
  urls: string[];
  plays: number | null;
  on_streaming: boolean | null;
  album_artist: string | null;
  // Cache-through artwork, written by `enrichWithArtwork` and read straight
  // off `library.artwork_url` — already spacer-gif-filtered at write time, so
  // reads pass it through unchanged. `null` on a row LML has not resolved yet;
  // consumers render their own placeholder rather than treating it as an
  // error. The controller warms this endpoint's page fire-and-forget, so a
  // null here is "not warmed yet", not "no artwork exists".
  artwork_url: string | null;
  matched_via?: TrackMatchHint[];
  matched_via_alias?: ArtistMatchHint[];
  // BS#1895 (Not-on-Discogs epic #1280 sub-issue 5): the MD-set flag, so
  // catalog-search cards can gate rendering the same way album-detail does.
  discogsUnavailable: boolean;
  discogsUnavailableNote: string | null;
  lastDiscogsRecheckAt: Date | string | null;
};

const FIELD_COLUMNS: Record<CatalogColumnField, SQL> = {
  artist_name: sql`${library_artist_view.artist_name}`,
  album_title: sql`${library_artist_view.album_title}`,
  label: sql`${library_artist_view.label}`,
};

// BS#1489: `library_artist_view.plays` projects the physical `library.plays`
// column, which nothing maintains — it is 0 for every row, so `sort=plays`
// ordered a constant (silently a no-op, falling through to the secondary
// tiebreak). The real per-album play count lives in the `album_plays` MV
// (migration 0059) — the same live `COUNT(*)` over flowsheet track entries the
// catalog export and the tsvector ranker read. Scope a LEFT JOIN to it into the
// search query and source `plays` from it, rather than redefining the view (the
// view is read by several other code paths; this keeps the blast radius on the
// one surface with the bug). The join is 1:1 (unique index on
// `album_plays.album_id`), so it never changes the result set or `COUNT(*)`;
// COALESCE 0 covers never-played albums, which have no MV row.
const albumPlaysJoin = sql`LEFT JOIN ${album_plays} ON ${album_plays.album_id} = ${library_artist_view.id}`;
const playsColumn = sql`COALESCE(${album_plays.plays}, 0)`;

/**
 * The catalog columns every `/library/query` SELECT projects, named once.
 *
 * All three query shapes below — the alias UNION ALL's two branches and the
 * alias-OFF single SELECT — used to carry their own copy of this list, kept in
 * sync by hand, differing only in the alias tail each appends. `db.execute`
 * results are cast `as unknown as RawRow[]`, so a copy that fell behind emitted
 * `undefined` under a non-nullable declaration with no compile error and no
 * failing test. That is the defect BS#2231 fixed on the CTA arm, where the same
 * shape had cost `artist_id` (BS#2228) and the three `discogs*` columns
 * (BS#1895); these three are the remaining instances of it.
 *
 * The `satisfies` is the guard: adding a required field to `RawRow` without
 * projecting it here is now a build error. Alias fields are excluded because
 * the branch tails own them — branch (a) projects NULLs, branch (b) reads
 * `alias_hits`, and the alias-OFF shape omits them entirely. Those tails are
 * `ALIAS_HITS_PROJECTION` / `_NULLS` from `utils/alias-hits.ts`, which is also
 * where `AliasHitFields` names the carve-out, so the exclusion and the columns
 * it excludes can't drift apart.
 */
const CATALOG_ROW_PROJECTION_COLUMNS = {
  id: library_artist_view.id,
  add_date: library_artist_view.add_date,
  album_title: library_artist_view.album_title,
  artist_name: library_artist_view.artist_name,
  artist_id: library_artist_view.artist_id,
  code_letters: library_artist_view.code_letters,
  code_number: library_artist_view.code_number,
  code_artist_number: library_artist_view.code_artist_number,
  code_comp_letter: library_artist_view.code_comp_letter,
  code_volume_letters: library_artist_view.code_volume_letters,
  format_name: library_artist_view.format_name,
  genre_name: library_artist_view.genre_name,
  genre_id: library_artist_view.genre_id,
  label: library_artist_view.label,
  label_id: library_artist_view.label_id,
  rotation_bin: library_artist_view.rotation_bin,
  // `library_artist_view.card_id` is itself aliased (the view disambiguates
  // it from `library.id`), so its column type isn't a plain `Column` — wrap
  // it in `sql` to satisfy this projection's `Column | SQL` constraint.
  card_id: sql`${library_artist_view.card_id}`,
  card_bin: library_artist_view.card_bin,
  card_number: library_artist_view.card_number,
  card_name: library_artist_view.card_name,
  // BS#2492: the release's definitive links, position-ordered. A correlated
  // `library_urls` subquery keyed on the release (`library_id`), NOT on the
  // CURRENT_DATE-filtered rotation JOIN the four card columns above ride —
  // release-scoped and unconditional, so the links persist on the catalog read
  // whether or not the release is currently rotating. An array-valued scalar
  // folds through the DISTINCT ON collapse without multiplying rows, so this
  // needs no batch second query. `array_agg` over zero rows is NULL; the mapper
  // coalesces that to `[]`. The sibling count query reuses this projection but
  // selects only `id`/`alias_max_sim` from it, so `urls` is dead output there —
  // an indexed correlated lookup on a sparse child table regardless.
  urls: sql`(SELECT array_agg(${library_urls.url} ORDER BY ${library_urls.position}) FROM ${library_urls} WHERE ${library_urls.library_id} = ${library_artist_view.id})`,
  // Sourced from the `album_plays` MV via `albumPlaysJoin`, not from the view's
  // own `plays` column — every `FROM` below carries that join for this reason.
  plays: playsColumn,
  on_streaming: library_artist_view.on_streaming,
  album_artist: library_artist_view.album_artist,
  artwork_url: library_artist_view.artwork_url,
  discogs_unavailable: library_artist_view.discogs_unavailable,
  discogs_unavailable_note: library_artist_view.discogs_unavailable_note,
  last_discogs_recheck_at: library_artist_view.last_discogs_recheck_at,
} as const satisfies Record<Exclude<keyof RawRow, keyof AliasHitFields>, Column | SQL>;

/** Raw SQL projection emitted from {@link CATALOG_ROW_PROJECTION_COLUMNS}. */
const CATALOG_ROW_PROJECTION = rawProjection(CATALOG_ROW_PROJECTION_COLUMNS);

/**
 * The columns `GET /library/`'s row has and `GET /library/query`'s does not, added to the projection for the former
 * only. The `satisfies` keeps them to exactly {@link CatalogSearchOmittedViewColumns}.
 */
const VIEW_ONLY_PROJECTION_COLUMNS = {
  alphabetical_name: library_artist_view.alphabetical_name,
  // Not a view column, so read from `library`, as `GET /library/`'s own projection does.
  legacy_release_id: sql`(SELECT ${library.legacy_release_id} FROM ${library} WHERE ${library.id} = ${library_artist_view.id})`,
  discogs_artist_id: library_artist_view.discogs_artist_id,
  musicbrainz_artist_id: library_artist_view.musicbrainz_artist_id,
  wikidata_qid: library_artist_view.wikidata_qid,
  spotify_artist_id: library_artist_view.spotify_artist_id,
  apple_music_artist_id: library_artist_view.apple_music_artist_id,
  bandcamp_id: library_artist_view.bandcamp_id,
} as const satisfies Record<CatalogSearchOmittedViewColumns, Column | SQL>;

/**
 * Fills the view-only columns of the matcher's rows once the page is chosen. Selected with the match, they give a
 * query that matches nothing a far worse plan than `GET /library/query` gets.
 *
 * A matcher row is one that lacks them, whatever its tags: the fallbacks tag a matcher row they also found with
 * `matched_via`. A fallback row is selected whole, where a NULL column reads as `null` rather than `undefined`.
 */
async function addViewOnlyColumns(rows: TaggedLibraryViewEntry[]): Promise<void> {
  const matched = rows.filter((row) => row.legacy_release_id === undefined);
  if (matched.length === 0) return;
  const ids = matched.map((row) => row.id);
  const found = (await db.execute(
    sql`SELECT ${library_artist_view.id}, ${rawProjection(VIEW_ONLY_PROJECTION_COLUMNS)}
        FROM ${library_artist_view}
        WHERE ${library_artist_view.id} IN (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `
        )})`
  )) as unknown as Record<string, unknown>[];
  const byId = new Map(found.map((columns) => [columns.id, columns]));
  for (const row of matched) {
    const columns = byId.get(row.id);
    Object.assign(
      row,
      Object.fromEntries(Object.keys(VIEW_ONLY_PROJECTION_COLUMNS).map((key) => [key, columns?.[key] ?? null]))
    );
  }
}

// Sort keys for an outer ORDER BY after a UNION ALL: once the union closes, the
// outer query sees the combined column set by SELECT alias, not by underlying
// table, so these are bare names. A qualified `library_artist_view.col`
// reference wouldn't resolve at that level.
const SORT_COLUMNS_UNQUALIFIED: Record<ColumnSort, SQL> = {
  artist: sql`artist_name`,
  album: sql`album_title`,
  plays: sql`plays`,
  date: sql`add_date`,
};

const SECONDARY_SORT_UNQUALIFIED: Record<ColumnSort, SQL> = {
  artist: sql`album_title`,
  album: sql`artist_name`,
  plays: sql`artist_name`,
  date: sql`artist_name`,
};

/** Shorter text has no spelling for the fuzzy step to compare. */
const MIN_FUZZY_QUERY_LENGTH = 2;
export const MIN_CASCADE_QUERY_LENGTH = 4;
export const MAX_CASCADE_CONDITIONS = 6;

/** Unqualified, unquoted, AND-ed words, however many: no field term, quote, `NOT` or `OR`. */
function isBareWordQuery(conditions: SearchCondition<CatalogField>[]): boolean {
  return (
    conditions.length > 0 &&
    conditions.every((c) => c.field === 'all' && !c.exact && !c.negated && c.operator === 'AND')
  );
}

/** A {@link isBareWordQuery | bare-word query} of at most {@link MAX_CASCADE_CONDITIONS} words. */
export function isPlainTextQuery(conditions: SearchCondition<CatalogField>[]): boolean {
  return conditions.length <= MAX_CASCADE_CONDITIONS && isBareWordQuery(conditions);
}

/**
 * Whether the shared matcher may search a query again with its quote marks removed: positive terms joined by `AND`,
 * none with a field, at least one quoted and one bare. With `NOT`, `OR` or a field, the words of a quoted phrase could
 * pass the term limit, and the second search would refuse a query the first accepted.
 */
function mixesQuotedAndBare(conditions: SearchCondition<CatalogField>[]): boolean {
  return (
    conditions.every((c) => c.field === 'all' && !c.negated && c.operator === 'AND') &&
    conditions.some((c) => c.exact) &&
    conditions.some((c) => !c.exact)
  );
}

/** Each value split into bare words. Not parsed again, where a quoted `OR` or `artist:` would become syntax. */
function withoutQuotes(conditions: SearchCondition<CatalogField>[]): SearchCondition<CatalogField>[] {
  return conditions.flatMap((condition) =>
    condition.value
      .split(/\s+/)
      .filter(Boolean)
      .map((value) => ({ ...condition, value, exact: false }))
  );
}

/**
 * For a query of one positive quoted term without a field, the text as typed, marks included, as a second value,
 * compared whole only: some names are filed wholly in quote marks, or with only an opening one.
 */
function withTypedText(conditions: SearchCondition<CatalogField>[], typedQuery: string): CatalogTerm[] {
  const [only, ...others] = conditions;
  if (!only || others.length > 0 || only.field !== 'all' || !only.exact || only.negated) return conditions;
  return [only, { ...only, operator: 'OR', value: typedQuery.trim(), whole: true }];
}

export function passesCascadeGate(trimmedQ: string, conditions: SearchCondition<CatalogField>[]): boolean {
  if (trimmedQ.length < MIN_CASCADE_QUERY_LENGTH) return false;
  return isPlainTextQuery(conditions);
}

/** What sorting and merging read from a row, whichever shape the endpoint returns. */
type SortableRow = {
  id: number;
  artist_name: string | null;
  album_title: string;
  plays: number | null;
  add_date: Date | string;
  matched_via?: TrackMatchHint[];
  matched_via_alias?: ArtistMatchHint[];
};

/** How one endpoint selects a catalog row and returns it. */
type RowFormat<T extends SortableRow> = {
  projection: SQL;
  fromRaw: (row: RawRow) => T;
  fromCascade: (row: TaggedLibraryViewEntry) => T;
  /** Whether a query that leaves no term is answered with the browse page. */
  browses: boolean;
  /** The endpoint, as telemetry names it. */
  endpoint: 'library' | 'query';
};

/**
 * `GET /library/`'s search while the shared matcher is on: the first page under `relevance`, as
 * `library_artist_view` rows. It is the matcher and the fallbacks `GET /library/query` runs, so both return the same
 * records in the same order. Text that leaves no term (`NOT &`) returns nothing rather than a browse page.
 *
 * @param q The text of both search fields, parsed as `GET /library/query`'s `q` is.
 * @param limit Maximum albums returned.
 * @throws {WxycError} 400 as {@link searchLibrary} does, for a query over the term limit.
 */
export async function searchLibraryViewRows(
  q: string,
  limit = 5,
  on_streaming?: boolean
): Promise<TaggedLibraryViewEntry[]> {
  await checkLibraryArtistNameHealth();
  const params: LibraryQueryParams = { q, page: 0, limit, sort: 'relevance', order: 'asc', on_streaming };
  const { results } = await searchCatalog(params, VIEW_ROW_FORMAT);
  await addViewOnlyColumns(results);
  return results;
}

/**
 * Search the catalog with parsed query conditions, enum filters, sort,
 * and offset pagination. Reads `library_artist_view` so callers get the
 * same flat shape as the `/library/` endpoint.
 *
 * Pagination is offset-based (catalog sorts are non-temporal — relevance,
 * title, plays, addition date — and the secondary `artist_name` tiebreaker
 * makes paginated results deterministic without a cursor). When `q` is
 * empty, the call degenerates to a sorted page over the filter intersection.
 *
 * `sort=relevance` ignores `order`. With the shared matcher on, matched records
 * are ordered by how closely a stored name equals the whole query (bare words)
 * or a quoted term (a query holding one), level, exact-word rank, word-start
 * rank, plays, then `id`. When no record matches, fallback rows are ordered as
 * {@link runFallbacks} says. With the track index read, the closest-spelling
 * guess also runs beside song matches when no record is on a name level, between the
 * one-song matches and the alias records (see `searchFlatFirst`). A query
 * with no letter or digit matches its terms as substrings. A query with no
 * text, or only operators and ignored words, has no ranks and is ordered by
 * plays (highest first), then `id`, with no recency special case. With the
 * matcher off it is `album asc`.
 */
export async function searchLibrary(params: LibraryQueryParams): Promise<CatalogAnswer<AlbumSearchResultRow>> {
  return searchCatalog(params, QUERY_ROW_FORMAT);
}

/**
 * A page of a search's rows with what `GET /library/query` says of the whole answer. `closest_spelling` is set only
 * where the rows are the closest-spelling step's.
 */
type CatalogAnswer<T> = { results: T[] } & Pick<LibraryQueryResponse, 'total' | 'closest_spelling'>;

/** {@link searchLibrary} for any row shape. */
async function searchCatalog<T extends SortableRow>(
  params: LibraryQueryParams,
  format: RowFormat<T>
): Promise<CatalogAnswer<T>> {
  const sharedMatcher = getCatalogSharedMatcherConfig().enabled;
  if (params.sort === 'relevance' && !sharedMatcher) {
    params = { ...params, sort: 'album', order: 'asc' };
  }
  const tracksSearchable = sharedMatcher && getTrackIndexConfig().enabled;
  let conditions = parseSearchQuery(params.q, tracksSearchable ? CATALOG_TRACK_PARSER_CONFIG : CATALOG_PARSER_CONFIG);
  // A cut below rewrites `params.q`; names are still compared with everything typed.
  const typedQuery = params.q;
  // Planned before any database work, so a query over the term limit is refused without costing any.
  const branches = sharedMatcher ? planBranches(withTypedText(conditions, typedQuery)) : [];
  if (branches[0]?.cut) {
    // The fallbacks search the kept words too. They are not parsed again, where `OR` or a quote would become syntax.
    const { words } = branches[0];
    conditions = words.map((value) => ({ operator: 'AND', field: 'all', value, exact: false, negated: false }));
    params = { ...params, q: words.join(' ') };
  }
  if (!format.browses && branches.length === 0) return { results: [], total: 0 };
  await validateEnumFilters(params.genres, params.formats);
  // Alias is keyed on the raw `q` (matched as a single string in the
  // alias_hits CTE). Read once per request so a `getConfig()` invalidation
  // mid-call doesn't give the SELECT projection and the WHERE predicate
  // different views of the flag — alias rows would surface in the SELECT
  // but get re-filtered out by the WHERE.
  //
  // Also gate on `hasExpandableAllField`: alias substrate matching is only
  // routed for queries that include at least one NON-EXACT `field === 'all'`
  // condition.
  //
  // Field-specific queries (`artist:foo`, `album:bar`) stay on the legacy
  // single-SELECT plan — they're narrow searches where alias expansion
  // would surface canonical-name-mismatched rows that the user explicitly
  // scoped against. Preserves pre-#1318 behavior for those paths; opening
  // alias expansion to field-specific queries is a future product call.
  //
  // A quoted term is the same kind of narrowing and gets the same treatment
  // (BS#2702). Quoting means those words as written (a whole value on the view
  // query, a phrase on the shared matcher), and branch (b) below selects
  // precisely the rows where the view query's predicate is NOT TRUE, so an
  // open gate answered a deliberately narrowed query with fuzzy neighbours —
  // one variant hit at the similarity floor pulling in a whole discography,
  // the BS#2018 shape. The quote characters could not even reach the probe to
  // scope it: `buildAliasHitsCte` receives the raw `params.q`, and pg_trgm
  // treats `"` as a word separator, so `similarity('cat power', '"cat power"')`
  // is 1 and the alias arm behaved identically to the unquoted query.
  //
  // `some(non-exact)`, not `every(non-exact)`: a bare term sitting alongside a
  // quoted one (`cat "Moon Pix"`) is still a legitimate thing to expand, and
  // narrowing one term must not disable fuzzy matching for the other.
  const hasExpandableAllField = conditions.some((c) => c.field === 'all' && !c.exact);
  const aliasConfig = getCatalogSearchAliasConfig();
  const aliasActive = aliasConfig.enabled && params.q.trim().length > 0 && hasExpandableAllField;
  // BS#3741: the flat-first path, with the alias records, and then the fallbacks when no name or track matches. Alias
  // records alone still take them. The view query below never runs for text the matcher planned.
  if (sharedMatcher && conditions.length > 0) {
    if (branches.length === 0) return searchCatalog({ ...params, q: '' }, format);
    // With the track index read, only a record on a name level stops the closest-spelling guess. Where songs match and
    // none does, the matcher's own statement places it; with no name or track match at all it runs first in the chain
    // below, with the later steps behind it.
    const guessed = tracksSearchable ? guessText(params, conditions) : undefined;
    const guess = guessed === undefined ? undefined : trigramGuessRanks(guessed, params.limit, recordFilter(params));
    const search = (page: number, limit: number, planned = branches) =>
      searchFlatFirst(
        planned,
        { ...params, page, limit },
        { projection: format.projection, joins: albumPlaysJoin },
        typedQuery,
        aliasActive ? aliasConfig : undefined,
        // The second search below is decided, and judged, by name matches.
        mixesQuotedAndBare(conditions),
        guess
      );
    const flat = await search(params.page, params.limit);
    const answerFrom = ({ rows, total, trackHints }: typeof flat) => ({
      results: (rows as RawRow[]).map((row) => {
        const result = format.fromRaw(row);
        const matched_via = trackHints?.get(row.id);
        return matched_via ? { ...result, matched_via } : result;
      }),
      total,
    });
    // A name filed with quote marks inside it (`Eddie "Lockjaw" Davis`) reads as a phrase and words around it, which the
    // first search finds. A mixed query that names nothing is searched once more as bare words, which need not be
    // together, before any fallback. Neither alias records nor track matches stop it.
    // Its answer stands if it names a record, or if it holds other records and the first answer is empty.
    if (flat.named === 0 && mixesQuotedAndBare(conditions)) {
      // Quoted blanks leave no word to search, and an empty plan is not a query.
      const unquoted = planBranches(withoutQuotes(conditions));
      if (unquoted.length > 0) {
        const retry = await search(params.page, params.limit, unquoted);
        if (retry.named > 0 || (flat.total === 0 && retry.total > 0)) return answerFrom(retry);
      }
    }
    const answer = answerFrom(flat);
    if (flat.found > 0) return answer;
    // A first page as large as the whole answer holds it in order: exact variants' records, then the aliases.
    const whole = async () =>
      (flat.total > flat.rows.length ? (await search(0, flat.total)).rows : flat.rows) as FlatAliasRow[];
    return (await withFallbacks(params, conditions, format, whole)) ?? answer;
  }
  const filterWhere = buildFilterClause(params);

  const orderDirection = params.order === 'asc' ? sql`ASC` : sql`DESC`;
  // Rows from the view query carry no text rank, so `relevance` orders them by plays.
  const sortOrder =
    params.sort === 'relevance'
      ? sql`plays DESC`
      : sql`${SORT_COLUMNS_UNQUALIFIED[params.sort]} ${orderDirection}, ${SECONDARY_SORT_UNQUALIFIED[params.sort]} ASC`;
  const offset = params.page * params.limit;

  let dataQuery: SQL;
  let countQuery: SQL;
  if (aliasActive) {
    // ALT1 UNION ALL (BS#1318). The CTE runs the trigram bitmap scan over
    // `artist_search_alias` once, then we emit two branches:
    //   (a) byte-identical to the alias-OFF path — query conditions
    //       evaluated WITHOUT the alias-OR — so the planner can pick the
    //       same per-column GIN trigram / ILIKE plan it picks today, and
    //       LIMIT pushdown stays intact.
    //   (b) alias-only hits, INNER JOIN'd to alias_hits on artist_id, with
    //       a dedupe predicate that excludes anything already in (a).
    //
    // The (a)-shaped WHERE is referenced by reference equality in (b)'s
    // dedupe so the two branches can't drift on what counts as a match.
    const queryWhereAliasOff = buildWhereClause(conditions);
    const branchAWhere = combineWhere(queryWhereAliasOff, filterWhere);
    // Branch (b): the row satisfies `filterWhere` AND its artist_id has an
    // alias hit AND the row would NOT have matched branch (a). Uses the
    // NULL-safe `IS NOT TRUE` rather than `NOT (...)` (BS#1557): `label` is
    // nullable, so an alias-only hit on a NULL-label row makes
    // queryWhereAliasOff evaluate to NULL — `NOT NULL` is NULL (dropped from
    // both arms), but `NULL IS NOT TRUE` is TRUE (kept in b), which is exactly
    // the alias-only row the feature exists to surface. When queryWhereAliasOff
    // is null (defensive — aliasActive gates on hasExpandableAllField so this is
    // unreachable today), (b) emits nothing, which is what we want.
    const dedupeWhere = queryWhereAliasOff ? sql`(${queryWhereAliasOff}) IS NOT TRUE` : sql`FALSE`;
    const branchBWhere = combineWhere(dedupeWhere, filterWhere);

    // BS#2018 Fix 1: tier the sort so branch-(b) rows — matched only through
    // a fuzzy alias variant — always land after branch-(a) rows, which matched
    // the query text itself. `alias_max_sim` was computed and projected from
    // day one but never ordered on, so a 0.333 typo collision ("Monore" for a
    // "monolake" query) sorted identically to an exact hit and, via the
    // `artist_id` INNER JOIN, put an entire unrelated discography at the top
    // of the page. `FALSE < TRUE` in Postgres, so ASC puts the real matches
    // first; the caller's own sort follows, unchanged, within each tier.
    //
    // The tier is deliberately "is it alias-only", NOT `alias_max_sim DESC`:
    // the score never reaches the wire shape, so `sortAlbumRows` (which
    // re-sorts this same row set in memory when the cascade fires) could not
    // reproduce a score-based order and the two would drift. The boolean
    // survives that round trip; a score does not.
    //
    // It stays UNCONDITIONAL here. BS#2020 narrowed the equivalent tier on the
    // two relevance-ranked paths in `library.service.ts` to fuzzy hits only,
    // which does not transfer: this ORDER BY has no relevance term for an
    // exempted row to be ranked by, so exempting one would merely alphabetize
    // it among the real matches — an exact-variant artist with 30
    // early-alphabet albums would take page 0 outright. The narrowing is
    // justified there by the absence of an OFFSET, which this path has.
    const orderBy = sql`${buildAliasOnlyTier()}, ${sortOrder}, id ASC`;

    // BS#2018 Fix 2 (the `similarity(...) >= floor` post-filter) lives inside
    // the shared builder in `utils/alias-hits.ts`, so this path and the two in
    // `library.service.ts` can't drift on what counts as an alias match.
    const cte = buildAliasHitsCte(params.q, aliasConfig.minSimilarity);

    const branchAProjection = sql`${format.projection}${ALIAS_HITS_PROJECTION_NULLS}`;
    const branchBProjection = sql`${format.projection}${ALIAS_HITS_PROJECTION}`;

    const branchAFrom = branchAWhere
      ? sql`FROM ${library_artist_view} ${albumPlaysJoin} WHERE ${branchAWhere}`
      : sql`FROM ${library_artist_view} ${albumPlaysJoin}`;
    const branchBFrom = branchBWhere
      ? sql`FROM ${library_artist_view} INNER JOIN alias_hits ON alias_hits.artist_id = ${library_artist_view.artist_id} ${albumPlaysJoin} WHERE ${branchBWhere}`
      : sql`FROM ${library_artist_view} INNER JOIN alias_hits ON alias_hits.artist_id = ${library_artist_view.artist_id} ${albumPlaysJoin}`;

    const unionBody = sql`(
      SELECT ${branchAProjection}
      ${branchAFrom}
    )
    UNION ALL
    (
      SELECT ${branchBProjection}
      ${branchBFrom}
    )`;

    dataQuery = sql`
      ${cte}
      SELECT * FROM (
        SELECT DISTINCT ON (id) * FROM (${unionBody}) AS raw
        ORDER BY id ASC, ${ROTATION_BIN_DEDUP_ORDINAL} ASC
      ) AS deduped
      ORDER BY ${orderBy}
      LIMIT ${params.limit} OFFSET ${offset}
    `;
    // BS#1885: also count non-alias rows, so the caller can tell "matched
    // via alias only" (cascade must run) apart from "matched for real"
    // (short-circuit as today) without re-deriving it from the page rows —
    // a genuine non-alias row can sort beyond `limit` and be absent from
    // `results` on page 0. Safe to carry `alias_max_sim` through the same
    // DISTINCT ON (id) dedupe as the data query: branch (a) always projects
    // NULL, branch (b) always projects non-null, and branch (b)'s dedupe
    // predicate guarantees a given id can't appear in both.
    countQuery = sql`
      ${cte}
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE alias_max_sim IS NULL)::int AS total_non_alias
      FROM (
        SELECT DISTINCT ON (id) id, alias_max_sim FROM (${unionBody}) AS raw
        ORDER BY id ASC, ${ROTATION_BIN_DEDUP_ORDINAL} ASC
      ) AS deduped
    `;
  } else {
    // Alias OFF (legacy path). Single SELECT against library_artist_view,
    // no CTE, no UNION ALL — byte-identical to pre-#1318 behavior.
    const queryWhere = buildWhereClause(conditions);
    const where = combineWhere(queryWhere, filterWhere);
    const fromClause = where
      ? sql`FROM ${library_artist_view} ${albumPlaysJoin} WHERE ${where}`
      : sql`FROM ${library_artist_view} ${albumPlaysJoin}`;
    const orderBy = sql`${sortOrder}, id ASC`;
    const innerSelect = sql`
      SELECT ${format.projection}
      ${fromClause}
    `;
    dataQuery = sql`
      SELECT * FROM (
        SELECT DISTINCT ON (id) * FROM (${innerSelect}) AS raw
        ORDER BY id ASC, ${ROTATION_BIN_DEDUP_ORDINAL} ASC
      ) AS deduped
      ORDER BY ${orderBy}
      LIMIT ${params.limit} OFFSET ${offset}
    `;
    countQuery = sql`
      SELECT COUNT(*)::int AS total FROM (
        SELECT DISTINCT ON (id) id FROM (${innerSelect}) AS raw
        ORDER BY id ASC, ${ROTATION_BIN_DEDUP_ORDINAL} ASC
      ) AS deduped
    `;
  }

  const [dataRows, countRows] = await Promise.all([db.execute(dataQuery), db.execute(countQuery)]);

  const results = (dataRows as unknown as RawRow[]).map(format.fromRaw);
  const countRow = (countRows as unknown as { total: number; total_non_alias?: number }[])[0];
  const total = countRow?.total ?? 0;
  // BS#1885: alias-branch hits must not count toward "primary search found
  // something." Alias OFF: totalNonAlias === total, so the gate below is
  // byte-identical to the pre-fix `total > 0 || results.length > 0`. Alias
  // ON: a genuine (non-alias) row still short-circuits with zero new LML
  // traffic; an alias-only (or empty) primary set falls through to the
  // cascade guards below.
  const totalNonAlias = aliasActive ? (countRow?.total_non_alias ?? 0) : total;
  if (totalNonAlias > 0 || (!aliasActive && results.length > 0)) return { results, total };

  // Catalog-track-search cascade (BS#977, multi-word relaxation BS#1146).
  // Guards trim worst-case inputs (typo storms, query-builder abuse) before
  // LML's `Semaphore(5) + TokenBucket(50/min)` chokepoint; pagination beyond
  // page 0 stays empty so clients don't scroll a bounded fallback list.
  if (params.page !== 0) return { results, total };
  // Cascade rows carry no date_lost/date_found, so they can never be
  // known-missing — skip the cascade only for `missing=true` (BS#1552).
  // `missing=false` (dj-site's default "hide lost records" filter) still runs
  // it: cascade rows are, by construction, non-missing and must surface.
  if (params.missing === true) return { results, total };
  const trimmed = params.q.trim();
  if (!passesCascadeGate(trimmed, conditions)) return { results, total };

  const cascadeResults = await runCascade(params, trimmed, format);
  if (cascadeResults.length === 0) return { results, total };
  // Today's pure-fallback path (zero primary rows at all — alias OFF or
  // alias ON with no alias hits either), unchanged.
  if (results.length === 0) return { results: cascadeResults, total: cascadeResults.length };

  // BS#1885: alias rows and cascade rows both exist — merge rather than
  // overwrite so the alias-noise rows (e.g. "Duane" for a "Nuane" query)
  // don't hide the cascade's real answer, and vice versa.
  const aliasById = new Map(results.map((r) => [r.id, r]));
  const enrichedCascade = cascadeResults.map((r) => {
    const dup = aliasById.get(r.id);
    // Id collision: the cascade already resolved this row for real — keep
    // the cascade row (its matched_via is the stronger signal) but carry the
    // alias hint along too so the UI can show both.
    return dup?.matched_via_alias ? { ...r, matched_via_alias: dup.matched_via_alias } : r;
  });
  const cascadeIds = new Set(cascadeResults.map((r) => r.id));
  // BS#2018 Fix 1, merge half. We reach here only when `totalNonAlias === 0`,
  // so every row in `results` matched via alias and nothing else — which makes
  // "not in `cascadeIds`" an exact statement of alias-only over this row set,
  // with no dependence on which optional hint fields a cascade row happens to
  // carry.
  const merged = sortAlbumRows(
    [...enrichedCascade, ...results.filter((r) => !cascadeIds.has(r.id))],
    params,
    (row) => !cascadeIds.has(row.id)
  ).slice(0, params.limit);
  const added = cascadeResults.filter((r) => !aliasById.has(r.id)).length;
  // Known imprecision, acceptable: this merge only runs on page 0 (the
  // `page !== 0` guard above returns first), so both a count skew and a
  // row-set skew are possible against later pages — all bounded by cascade
  // size (<= limit) and, by construction, over alias *noise* rows, never the
  // cascade's real answer:
  //   - `total`: a cascade row that duplicates an alias row beyond page 0 can
  //     be double-counted, and page 0's total (inflated by `added`) can
  //     disagree with the same query's page 1 total (not inflated).
  //   - row set: when there are more than `limit` alias rows, the sort+slice
  //     can bump some page-0 alias rows out of the page; page 1 is served by
  //     the raw SQL query at `OFFSET limit`, so those displaced alias-noise
  //     rows aren't picked up there either. The cascade's real answer stays on
  //     page 0, so the dropped rows are only fuzzy alias noise.
  // Not worth chasing exactness for a bounded fallback page.
  return { results: merged, total: total + added };
}

/** A flat-path row when aliases are on: family 0 is, with no name match, an exact variant's record. */
type FlatAliasRow = RawRow & { page_family: number };

/**
 * One page of an answer with no name or track match, once the fallbacks have added their rows: the exact variants'
 * records, then the fallback rows, then the other alias records, each record once. The fallback list is bounded by the
 * page size but may belong on any page, so every page asks for it. `undefined` when the fallbacks add nothing.
 */
async function withFallbacks<T extends SortableRow>(
  params: LibraryQueryParams,
  conditions: SearchCondition<CatalogField>[],
  format: RowFormat<T>,
  whole: () => Promise<FlatAliasRow[]>
): Promise<CatalogAnswer<T> | undefined> {
  let lml: LmlFallbackRun | undefined;
  const {
    rows: cascade,
    songTitle,
    ...report
  } = await runFallbacks(params, conditions, format, (run) => {
    lml = run;
  });
  const rows = cascade.length > 0 ? await whole() : [];
  // Later pages run the chain again for the same search, so only the first is counted.
  if (lml && params.page === 0) {
    // With no name or track match, every row of `whole` is an alias match. When LML ran, `cascade` holds its rows.
    const aliasIds = new Set(rows.map((row) => row.id));
    captureSearchEvent('catalog_search_lml_fallback', {
      endpoint: format.endpoint,
      returned_rows: lml.rowCount > 0,
      row_count: lml.rowCount,
      new_row_count: cascade.filter((row) => !aliasIds.has(row.id)).length,
      word_count: conditions.length,
      failed: lml.failed,
      cache_hit: lml.cacheHit,
    });
  }
  const ran = songTitle && !('failed' in songTitle) ? songTitle : undefined;
  // One event a run, on the first page only.
  if (songTitle && params.page === 0) {
    captureSearchEvent('catalog_search_song_title_typo', {
      endpoint: format.endpoint,
      word_count: conditions.length,
      outcome: ran ? 'ok' : 'error',
      hints_outcome: 'failed' in songTitle && songTitle.failed === 'song read' ? 'error' : 'ok',
      // Unknown for a run that failed.
      ...(ran && { word_correction: ran.wordCorrection }),
      word_rows: ran?.wordRows ?? 0,
      title_rows: ran?.titleRows ?? 0,
    });
  }
  if (cascade.length === 0) {
    return undefined;
  }

  const fallbackById = new Map(cascade.map((row) => [row.id, row]));
  const exact = rows
    .filter((row) => row.page_family === 0)
    .map(format.fromRaw)
    .map((row) => {
      const matched_via = fallbackById.get(row.id)?.matched_via;
      return matched_via ? { ...row, matched_via } : row;
    });
  const others = rows.filter((row) => row.page_family !== 0).map(format.fromRaw);
  const exactIds = new Set(exact.map((row) => row.id));
  const aliasById = new Map(others.map((row) => [row.id, row]));
  const fallbacks = cascade
    .filter((row) => !exactIds.has(row.id))
    .map((row) => {
      const matched_via_alias = aliasById.get(row.id)?.matched_via_alias;
      return matched_via_alias ? { ...row, matched_via_alias } : row;
    });
  const merged = [...exact, ...fallbacks, ...others.filter((row) => !fallbackById.has(row.id))];
  const offset = params.page * params.limit;
  const page = merged.slice(offset, offset + params.limit);
  const results = page.map((row) => {
    const matched_via = ran?.songs.get(row.id)?.slice(0, MAX_TRACK_HINTS);
    return matched_via ? { ...row, matched_via } : row;
  });
  return { results, total: merged.length, ...report };
}

/**
 * Log a part of the chain that failed and was left out. The SQLSTATE or the error's name only: the message of a failed
 * query carries the typed text.
 */
function warnStepFailed(what: string, error: unknown): void {
  console.warn(`${what} failed:`, extractSqlState(error) ?? (error as Error).name);
}

/** Record a run of a step of the chain. Closed values and numbers only; never throws, and is not awaited. */
function captureSearchEvent(event: string, properties: Record<string, string | number | boolean>): void {
  try {
    getServicesPostHogClient()?.capture({
      distinctId: 'backend',
      event,
      properties: { ...properties, $process_person_profile: false },
    });
  } catch (error) {
    console.warn(`Failed to emit ${event} telemetry:`, (error as Error).message);
  }
}

/**
 * The text the closest-spelling guess compares, or undefined for a request that gets no guess: one for bare words,
 * that does not ask for missing records, with enough of a spelling to compare.
 */
function guessText(params: LibraryQueryParams, conditions: SearchCondition<CatalogField>[]): string | undefined {
  if (params.missing === true || !isBareWordQuery(conditions)) return undefined;
  const q = params.q.trim();
  return q.length >= MIN_FUZZY_QUERY_LENGTH && hasAlphanumeric(q) ? q : undefined;
}

/**
 * The shared matcher's fallbacks, each run only when the one before it has no row: fuzzy (closest spelling), then
 * compilation track credits, then LML. They serve bare words only, and never a request for missing records. At most
 * `params.limit` rows, ordered by the requested sort. Under `relevance`: fuzzy rows come closest first, then by plays
 * and `id`; the others by plays, then `id`. `closest_spelling` is set where the fuzzy rows are the answer.
 *
 * With song-title typo matching on, the fuzzy step is the name guesses and the records of a corrected song title as one
 * list, closest to the typed text first (see `rankWithSongTitles`). `songTitle` is set when that correction ran; the
 * caller adds the `matched_via` of its records to the rows it returns.
 */
async function runFallbacks<T extends SortableRow>(
  params: LibraryQueryParams,
  conditions: SearchCondition<CatalogField>[],
  format: RowFormat<T>,
  onLml: CatalogFallback['onLml']
): Promise<{ rows: T[]; songTitle?: SongTitleRun } & Pick<LibraryQueryResponse, 'closest_spelling'>> {
  if (params.missing === true || !isBareWordQuery(conditions)) {
    return { rows: [] };
  }
  const q = params.q.trim();
  const catalog = { filter: fallbackFilter(params) };
  const guessed = guessText(params, conditions);
  let songTitle: SongTitleRun | undefined;
  if (guessed !== undefined) {
    let fuzzy = await searchLibraryByTrigramBoth(guessed, params.limit, undefined, catalog);
    if (getSongTitleTypoConfig().enabled && getTrackIndexConfig().enabled) {
      ({ rows: fuzzy, run: songTitle } = await rankWithSongTitles(guessed, fuzzy, {
        limit: params.limit,
        ranked: recordFilter(params),
        shown: catalog.filter,
      }));
    }
    if (fuzzy.length > 0) {
      const rows = fuzzy.map(format.fromCascade);
      // They arrive closest first, which no in-memory sort can reproduce.
      return {
        rows: params.sort === 'relevance' ? rows : sortAlbumRows(rows, params),
        closest_spelling: true,
        songTitle,
      };
    }
  }
  const later = passesCascadeGate(q, conditions) ? await runCascade(params, q, format, { ...catalog, onLml }) : [];
  return { rows: later, songTitle };
}

/** What the song-title typo step did in one run: what its caller adds to the page and counts, or where it failed. */
type SongTitleRun =
  | {
      wordCorrection: boolean;
      /** The records of the answer that each correction added to the name guesses. */
      wordRows: number;
      titleRows: number;
      /** Every song of the corrections' records, by record id. */
      songs: Map<number, TrackMatchHint[]>;
    }
  | { failed: 'step' | 'song read' | 'scoring' };

/**
 * The name guesses with the records of a corrected song title among them, closest first (see `correctSongTitle` and
 * `rankByCloseness`). A part that throws leaves the name guesses as they were: the step never makes a search worse
 * than one without it.
 */
async function rankWithSongTitles(
  q: string,
  names: TaggedLibraryViewEntry[],
  options: Parameters<typeof correctSongTitle>[1]
): Promise<{ rows: TaggedLibraryViewEntry[]; run: SongTitleRun }> {
  let part: 'step' | 'song read' | 'scoring' = 'step';
  try {
    const { rows: corrected, wordCorrection, wordIds, songs: readSongs } = await correctSongTitle(q, options);
    part = 'song read';
    const { matched: songs, rankingOnly } = await readSongs();
    part = 'scoring';
    const rows = await rankByCloseness(q, names, corrected, songs, options.limit, rankingOnly);
    const guessed = new Set(names.map((row) => row.id));
    const added = rows.filter((row) => !guessed.has(row.id));
    const wordRows = added.filter((row) => wordIds.has(row.id)).length;
    return { rows, run: { wordCorrection, wordRows, titleRows: added.length - wordRows, songs } };
  } catch (error) {
    warnStepFailed(`Song-title typo ${part}`, error);
    return { rows: names, run: { failed: part } };
  }
}

/** The compilation and LML arms. `catalog` is set for the shared matcher's chain. */
async function runCascade<T extends SortableRow>(
  params: LibraryQueryParams,
  q: string,
  format: RowFormat<T>,
  catalog?: CatalogFallback
): Promise<T[]> {
  const cascade: TaggedLibraryViewEntry[] = await runCatalogTrackSearchCascade(
    q,
    params.limit,
    params.on_streaming,
    catalog
  );
  if (cascade.length === 0) return [];

  // `searchLibraryByTrackRaw` applies no enum filter (genre/format) and not `on_streaming`, and `searchLibraryByCTARaw`
  // applies only the latter unless `catalog` carries the filters. Apply them in memory over the bounded list: for rows
  // already filtered in SQL this drops nothing.
  const filtered = cascade.filter((row) => {
    if (params.on_streaming !== undefined && row.on_streaming !== params.on_streaming) return false;
    if (params.genres !== undefined && params.genres.length > 0 && !params.genres.includes(row.genre_name)) {
      return false;
    }
    if (params.formats !== undefined && params.formats.length > 0 && !params.formats.includes(row.format_name)) {
      return false;
    }
    if (
      params.rotation_bins !== undefined &&
      params.rotation_bins.length > 0 &&
      (row.rotation_bin === null || !params.rotation_bins.includes(row.rotation_bin as CatalogRotationBin))
    ) {
      return false;
    }
    return true;
  });
  if (filtered.length === 0) return [];

  const projected = filtered.map(format.fromCascade);
  // On the matcher's chain, before the sort: `plays` and `relevance` order by the count, and every row sends it.
  if (catalog) {
    await readAlbumPlays(projected);
  }
  return sortAlbumRows(projected, params);
}

/**
 * Set each row's `plays` from the `album_plays` MV, 0 for an album with no row there. Cascade rows arrive carrying
 * `library.plays`, which nothing maintains (BS#2401).
 */
async function readAlbumPlays(rows: SortableRow[]): Promise<void> {
  const counts = await db
    .select({ album_id: album_plays.album_id, plays: album_plays.plays })
    .from(album_plays)
    .where(
      inArray(
        album_plays.album_id,
        rows.map((row) => row.id)
      )
    );
  const playsById = new Map(counts.map((count) => [count.album_id, count.plays]));
  for (const row of rows) {
    row.plays = playsById.get(row.id) ?? 0;
  }
}

/**
 * Sort album rows by the caller's `sort`/`order`, with the same alias tier,
 * secondary tiebreak, and id tiebreak the catalog's primary SQL query uses.
 * Shared by the cascade (whose rows never touch SQL `ORDER BY`) and the
 * alias/cascade merge (BS#1885), which re-sorts a combined row set after
 * `runCascade` and the primary alias rows are spliced together.
 *
 * `isAliasOnly` is the in-memory mirror of `buildAliasOnlyTier()` (BS#2018
 * Fix 1) — this path's SQL tier, which BS#2020 deliberately left
 * unconditional; the narrowed `buildFuzzyAliasTier()` is not used here, so the
 * mirror stays exact. Callers pass it explicitly rather than letting
 * this function infer it from the row's fields. Inference was tried and is
 * wrong: `matched_via` is set on a Track-2 cascade row only when LML returned
 * a non-empty hint list, so a real cascade answer can arrive bare, and if it
 * also collides on `id` with an alias row the BS#1885 merge copies
 * `matched_via_alias` onto it — making it indistinguishable from noise by
 * shape alone. Both call sites know exactly which rows came from where, so
 * they say so. Defaults to "nothing is alias-only", which is correct for the
 * pure-cascade path.
 *
 * `relevance` rows here carry no text rank: plays, highest first (`null` counts
 * as 0), then `id`, whatever `order` says.
 */
function sortAlbumRows<T extends SortableRow>(
  rows: T[],
  params: Pick<LibraryQueryParams, 'sort' | 'order'>,
  isAliasOnly: (row: T) => boolean = () => false
): T[] {
  const { sort, order } = params;
  const direction = order === 'asc' ? 1 : -1;
  const compare = (a: T, b: T): number => {
    if (sort === 'relevance') {
      return (b.plays ?? 0) - (a.plays ?? 0);
    }
    const primaryKey = SORT_KEYS[sort];
    const secondaryKey = SECONDARY_SORT_KEYS[sort];
    return (
      compareSortable(a[primaryKey], b[primaryKey]) * direction || compareSortable(a[secondaryKey], b[secondaryKey])
    );
  };
  const sorted = [...rows];
  sorted.sort((a, b) => {
    // Tier first, and independent of `order` — `desc` reverses the ranking
    // within each tier, never the tiers themselves. Fuzzy alias noise stays
    // below real matches in both directions.
    const tier = Number(isAliasOnly(a)) - Number(isAliasOnly(b));
    return tier || compare(a, b) || a.id - b.id;
  });
  return sorted;
}

type SortableKey = 'artist_name' | 'album_title' | 'plays' | 'add_date';

const SORT_KEYS: Record<ColumnSort, SortableKey> = {
  artist: 'artist_name',
  album: 'album_title',
  plays: 'plays',
  date: 'add_date',
};

const SECONDARY_SORT_KEYS: Record<ColumnSort, SortableKey> = {
  artist: 'album_title',
  album: 'artist_name',
  plays: 'artist_name',
  date: 'artist_name',
};

function compareSortable(a: Date | string | number | null, b: Date | string | number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  return String(a).localeCompare(String(b));
}

function taggedRowToAlbumSearchResultRow(row: TaggedLibraryViewEntry): AlbumSearchResultRow {
  const projected: AlbumSearchResultRow = {
    id: row.id,
    add_date: row.add_date instanceof Date ? row.add_date.toISOString() : String(row.add_date ?? ''),
    album_title: row.album_title,
    artist_name: row.artist_name ?? '',
    artist_id: row.artist_id,
    code_letters: row.code_letters,
    code_number: row.code_number,
    code_artist_number: row.code_artist_number,
    code_comp_letter: row.code_comp_letter,
    code_volume_letters: row.code_volume_letters,
    format_name: row.format_name,
    genre_name: row.genre_name,
    genre_id: row.genre_id,
    label: row.label ?? '',
    label_id: row.label_id,
    rotation_bin: row.rotation_bin,
    card: buildCard(row),
    // Cascade (track-title) rows come from LML, not the catalog SQL, so they
    // carry no `library_urls` projection (BS#2492). The release detail is the
    // populated surface for these; a cascade-only hit shows `[]` inline here.
    urls: [],
    plays: row.plays,
    on_streaming: row.on_streaming,
    album_artist: row.album_artist,
    artwork_url: row.artwork_url,
    discogsUnavailable: row.discogs_unavailable,
    discogsUnavailableNote: row.discogs_unavailable_note,
    lastDiscogsRecheckAt: row.last_discogs_recheck_at,
  };
  if (row.matched_via) projected.matched_via = row.matched_via;
  if (row.matched_via_alias) projected.matched_via_alias = row.matched_via_alias;
  return projected;
}

type RawRow = {
  id: number;
  add_date: Date | string;
  album_title: string;
  artist_name: string | null;
  artist_id: number;
  code_letters: string;
  code_number: number;
  code_artist_number: number;
  code_comp_letter: string | null;
  code_volume_letters: string | null;
  format_name: string;
  genre_name: string;
  genre_id: number;
  alias_max_sim?: number | null;
  alias_matched_variant?: string | null;
  alias_matched_source?: string | null;
  label: string | null;
  label_id: number | null;
  rotation_bin: string | null;
  card_id: number | null;
  card_bin: string | null;
  card_number: number | null;
  card_name: string | null;
  // BS#2492: `array_agg` of the release's `library_urls`, position-ordered;
  // NULL when the release has none (coalesced to `[]` in the mapper).
  urls: string[] | null;
  plays: number | null;
  on_streaming: boolean | null;
  album_artist: string | null;
  artwork_url: string | null;
  discogs_unavailable: boolean;
  discogs_unavailable_note: string | null;
  // Raw `db.execute` rows can come back as either a `Date` or an
  // already-serialized string depending on the postgres-js type parser for
  // the query shape (mirrors `add_date` above, which has the same dual
  // shape) — passed through as-is; `res.json()` serializes a `Date` via
  // `toJSON()` and leaves a string alone, so both branches reach the wire as
  // the same ISO shape.
  last_discogs_recheck_at: Date | string | null;
};

/** `library_artist_view` columns `GET /library/query` deliberately does not carry; any other view column must be in `RawRow`. */
type CatalogSearchOmittedViewColumns =
  | 'alphabetical_name' // sort key for the legacy reads; this endpoint sorts on artist_name/album_title/plays/add_date
  | 'legacy_release_id' // tubafrenzy linkage key, not a catalog-search field
  | 'discogs_artist_id' // external artist ids belong to the artist card, not a release row
  | 'musicbrainz_artist_id'
  | 'wikidata_qid'
  | 'spotify_artist_id'
  | 'apple_music_artist_id'
  | 'bandcamp_id';

/** Compile-time guards: a view column that missed `RawRow`, or a `RawRow` key that missed the wire row, is `never`-violating. Type-only, so nothing runs at module load. */
type RawRowRenames =
  | 'card_id'
  | 'card_bin'
  | 'card_number'
  | 'card_name'
  | 'discogs_unavailable'
  | 'discogs_unavailable_note'
  | 'last_discogs_recheck_at';
type AssertNever<T extends never> = T;
type _ViewColumnsReachRawRow = AssertNever<
  Exclude<keyof LibraryArtistViewEntry, keyof RawRow | CatalogSearchOmittedViewColumns>
>;
type _RawRowKeysReachWire = AssertNever<
  Exclude<keyof RawRow, keyof AliasHitFields | keyof AlbumSearchResultRow | RawRowRenames>
>;
type _OmittedColumnsAreViewColumns = AssertNever<
  Exclude<CatalogSearchOmittedViewColumns, keyof LibraryArtistViewEntry>
>;

function toAlbumSearchResultRow(row: RawRow): AlbumSearchResultRow {
  const projected: AlbumSearchResultRow = {
    id: row.id,
    add_date: row.add_date instanceof Date ? row.add_date.toISOString() : String(row.add_date ?? ''),
    album_title: row.album_title,
    artist_name: row.artist_name ?? '',
    artist_id: row.artist_id,
    code_letters: row.code_letters,
    code_number: row.code_number,
    code_artist_number: row.code_artist_number,
    code_comp_letter: row.code_comp_letter,
    code_volume_letters: row.code_volume_letters,
    format_name: row.format_name,
    genre_name: row.genre_name,
    genre_id: row.genre_id,
    label: row.label ?? '',
    label_id: row.label_id,
    rotation_bin: row.rotation_bin,
    card: buildCard(row),
    // BS#2492: release-scoped links from the `library_urls` correlated subquery
    // in the projection. NULL (no rows) coalesces to `[]` here rather than in
    // SQL, so a release with no links reads as an empty array on the wire.
    urls: row.urls ?? [],
    plays: row.plays,
    on_streaming: row.on_streaming,
    album_artist: row.album_artist,
    artwork_url: row.artwork_url,
    discogsUnavailable: row.discogs_unavailable,
    discogsUnavailableNote: row.discogs_unavailable_note,
    lastDiscogsRecheckAt: row.last_discogs_recheck_at,
  };
  const alias = aliasHint(row);
  if (alias) projected.matched_via_alias = alias;
  return projected;
}

/** The `matched_via_alias` a row from an alias branch carries. */
function aliasHint(row: RawRow): ArtistMatchHint[] | undefined {
  if (
    row.alias_max_sim === null ||
    row.alias_max_sim === undefined ||
    !row.alias_matched_variant ||
    !row.alias_matched_source
  ) {
    return undefined;
  }
  return [{ matched_variant: row.alias_matched_variant, source: row.alias_matched_source as ArtistSearchAliasSource }];
}

/**
 * The `library_artist_view` row `GET /library/` serializes. Every field is named, so that the paging and alias columns
 * of a matcher row, and `urls`, cannot reach the wire, and a NULL stays NULL.
 */
function toViewRow(row: RawRow): TaggedLibraryViewEntry {
  const view = row as RawRow & Pick<LibraryArtistViewEntry, CatalogSearchOmittedViewColumns>;
  const projected: TaggedLibraryViewEntry = {
    id: view.id,
    code_letters: view.code_letters,
    code_artist_number: view.code_artist_number,
    code_comp_letter: view.code_comp_letter,
    code_number: view.code_number,
    code_volume_letters: view.code_volume_letters,
    artist_name: view.artist_name as string,
    alphabetical_name: view.alphabetical_name,
    album_title: view.album_title,
    format_name: view.format_name,
    genre_name: view.genre_name,
    genre_id: view.genre_id,
    rotation_bin: view.rotation_bin as LibraryArtistViewEntry['rotation_bin'],
    // A raw row carries its timestamps as Postgres text, which is not the ISO form `GET /library/` sends.
    add_date: new Date(view.add_date),
    label: view.label,
    label_id: view.label_id,
    on_streaming: view.on_streaming,
    album_artist: view.album_artist,
    plays: view.plays as number,
    artwork_url: view.artwork_url,
    discogs_artist_id: view.discogs_artist_id,
    musicbrainz_artist_id: view.musicbrainz_artist_id,
    wikidata_qid: view.wikidata_qid,
    spotify_artist_id: view.spotify_artist_id,
    apple_music_artist_id: view.apple_music_artist_id,
    bandcamp_id: view.bandcamp_id,
    artist_id: view.artist_id,
    legacy_release_id: view.legacy_release_id,
    discogs_unavailable: view.discogs_unavailable,
    discogs_unavailable_note: view.discogs_unavailable_note,
    last_discogs_recheck_at: view.last_discogs_recheck_at === null ? null : new Date(view.last_discogs_recheck_at),
    card_id: view.card_id,
    card_bin: view.card_bin as LibraryArtistViewEntry['card_bin'],
    card_number: view.card_number,
    card_name: view.card_name,
  };
  const alias = aliasHint(row);
  if (alias) projected.matched_via_alias = alias;
  return projected;
}

const QUERY_ROW_FORMAT: RowFormat<AlbumSearchResultRow> = {
  projection: CATALOG_ROW_PROJECTION,
  fromRaw: toAlbumSearchResultRow,
  fromCascade: taggedRowToAlbumSearchResultRow,
  browses: true,
  endpoint: 'query',
};

const VIEW_ROW_FORMAT: RowFormat<TaggedLibraryViewEntry> = {
  // The match selects what `GET /library/query` does; `addViewOnlyColumns` adds the rest to the page.
  projection: CATALOG_ROW_PROJECTION,
  fromRaw: toViewRow,
  // A fallback row is already a view row. Copied, because its `plays` is rewritten.
  fromCascade: (row) => ({ ...row }),
  browses: false,
  endpoint: 'library',
};

function buildWhereClause(conditions: SearchCondition<CatalogField>[]): SQL | null {
  if (conditions.length === 0) return null;

  const fragments = conditions
    .map((c) => ({ operator: c.operator, fragment: buildConditionFragment(c) }))
    .filter((f): f is { operator: 'AND' | 'OR'; fragment: SQL } => f.fragment !== null);

  if (fragments.length === 0) return null;

  let result = fragments[0].fragment;
  for (let i = 1; i < fragments.length; i++) {
    const { operator, fragment } = fragments[i];
    result = operator === 'OR' ? sql`${result} OR ${fragment}` : sql`${result} AND ${fragment}`;
  }
  return sql`(${result})`;
}

function buildConditionFragment(condition: SearchCondition<CatalogField>): SQL | null {
  const { field, value, exact, negated } = condition;
  // Only the shared matcher parses `track:`, and it answers every query it parses.
  if (field === 'track') return null;
  const fragment = field === 'all' ? buildAllFieldMatch(value, exact) : buildColumnMatch(field, value, exact);
  // `label` is nullable: `NOT (NULL)` is NULL and would drop unlabeled records, while `NULL IS NOT TRUE` keeps them.
  return negated ? sql`(${fragment}) IS NOT TRUE` : fragment;
}

function buildColumnMatch(field: CatalogColumnField, value: string, exact: boolean): SQL {
  const col = FIELD_COLUMNS[field];
  if (exact) {
    return ilikeEscaped(col, value, 'exact');
  }
  return ilikeEscaped(col, value, 'contains');
}

function buildAllFieldMatch(value: string, exact: boolean): SQL {
  if (exact) {
    // Whole-value, but case-insensitively: quoting narrows "contains" to "is"
    // and is not meant to also start distinguishing "cat power" from
    // "Cat Power". Every other predicate in this file already folds case.
    //
    // Whole-value describes the endpoint's result set too, not just this
    // fragment: a quoted term suppresses alias expansion upstream, at
    // `hasExpandableAllField` (BS#2702). It did not always — this fragment
    // never consulted the alias substrate, but the UNION was built anyway and
    // its branch (b) selects precisely the rows where this predicate is NOT
    // TRUE, so a narrowed query came back with fuzzy neighbours. Keep the two
    // together: a change to that gate changes what quoting means here.
    return sql`(${ilikeEscaped(library_artist_view.artist_name, value, 'exact')} OR ${ilikeEscaped(library_artist_view.album_title, value, 'exact')} OR ${ilikeEscaped(library_artist_view.label, value, 'exact')})`;
  }
  // Trigram-backed ILIKE across artist/album/label. Tsvector ranking is the
  // deferred follow-up flagged in the plan (add `label` to library.search_doc
  // first, then route this branch through it); v1 stays correct and reviewable
  // with the same path the flowsheet trigram fallback uses.
  //
  // Alias substrate matching does not route through here — under the
  // UNION ALL design (BS#1318) alias-only hits surface from branch (b)'s
  // INNER JOIN against the `alias_hits` CTE, not from an OR predicate
  // injected into this fragment.
  return sql`(${ilikeEscaped(library_artist_view.artist_name, value, 'contains')} OR ${ilikeEscaped(library_artist_view.album_title, value, 'contains')} OR ${ilikeEscaped(library_artist_view.label, value, 'contains')})`;
}

function buildFilterClause(params: LibraryQueryParams): SQL | null {
  const parts: SQL[] = [];
  if (params.on_streaming !== undefined) {
    parts.push(sql`${library_artist_view.on_streaming} = ${params.on_streaming}`);
  }
  if (params.missing !== undefined) {
    const marked = sql`SELECT 1 FROM ${library} WHERE ${library.id} = ${library_artist_view.id} AND ${missingSql()}`;
    parts.push(params.missing ? sql`EXISTS (${marked})` : sql`NOT EXISTS (${marked})`);
  }
  if (params.genres !== undefined && params.genres.length > 0) {
    parts.push(inArray(library_artist_view.genre_name, params.genres));
  }
  if (params.formats !== undefined && params.formats.length > 0) {
    parts.push(inArray(library_artist_view.format_name, params.formats));
  }
  if (params.rotation_bins !== undefined && params.rotation_bins.length > 0) {
    parts.push(inArray(library_artist_view.rotation_bin, params.rotation_bins));
  }
  if (parts.length === 0) return null;
  let result = parts[0];
  for (let i = 1; i < parts.length; i++) {
    result = sql`${result} AND ${parts[i]}`;
  }
  return result;
}

function combineWhere(a: SQL | null, b: SQL | null): SQL | null {
  if (a && b) return sql`${a} AND ${b}`;
  return a ?? b;
}

// --- Enum validation ---

type EnumCache = { values: Set<string>; expiresAt: number };
const ENUM_TTL_MS = 60_000;
let genreCache: EnumCache | null = null;
let formatCache: EnumCache | null = null;

async function loadGenres(): Promise<Set<string>> {
  const rows = await db.select({ name: genres.genre_name }).from(genres);
  return new Set(rows.map((r) => r.name));
}

async function loadFormats(): Promise<Set<string>> {
  const rows = await db.select({ name: formatTable.format_name }).from(formatTable);
  return new Set(rows.map((r) => r.name));
}

async function getGenreSet(): Promise<Set<string>> {
  const now = Date.now();
  if (!genreCache || genreCache.expiresAt < now) {
    genreCache = { values: await loadGenres(), expiresAt: now + ENUM_TTL_MS };
  }
  return genreCache.values;
}

async function getFormatSet(): Promise<Set<string>> {
  const now = Date.now();
  if (!formatCache || formatCache.expiresAt < now) {
    formatCache = { values: await loadFormats(), expiresAt: now + ENUM_TTL_MS };
  }
  return formatCache.values;
}

export class UnknownEnumError extends WxycError {
  constructor(message: string) {
    super(message, 400);
    this.name = 'UnknownEnumError';
  }
}

async function validateEnumFilters(genres?: string[], formats?: string[]): Promise<void> {
  if (genres !== undefined && genres.length > 0) {
    const set = await getGenreSet();
    for (const genre of genres) {
      if (!set.has(genre)) {
        throw new UnknownEnumError(`Unknown genre: ${genre}`);
      }
    }
  }
  if (formats !== undefined && formats.length > 0) {
    const set = await getFormatSet();
    for (const format of formats) {
      if (!set.has(format)) {
        throw new UnknownEnumError(`Unknown format: ${format}`);
      }
    }
  }
}

/** Parse comma-separated rotation bin codes; validates against active bins. */
export function parseRotationBinsQueryList(
  ...raw: (string | string[] | undefined)[]
): CatalogRotationBin[] | undefined {
  const parsed = parseEnumQueryList(...raw);
  if (!parsed) return undefined;
  const valid = new Set<string>(VALID_ROTATION_BINS);
  for (const bin of parsed) {
    if (!valid.has(bin)) {
      throw new WxycError(`rotation_bins must be one of: ${VALID_ROTATION_BINS.join(', ')}`, 400);
    }
  }
  return parsed as CatalogRotationBin[];
}

/**
 * Parse comma-separated enum query values; trims and dedupes. Accepts
 * `string[]` per value because Express's `simple` query parser yields arrays
 * for repeated keys (`?genres=Rock&genres=Jazz`).
 */
export function parseEnumQueryList(...raw: (string | string[] | undefined)[]): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (!value) continue;
    for (const piece of Array.isArray(value) ? value : [value]) {
      if (typeof piece !== 'string') continue;
      for (const part of piece.split(',')) {
        const trimmed = part.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out.length > 0 ? out : undefined;
}
