import { and, asc, desc, eq, gt, inArray, isNull, ne, notExists, or, sql, SQL, type Column } from 'drizzle-orm';
import { alias, getTableConfig, type PgColumn, type PgTable } from 'drizzle-orm/pg-core';
import { LRUCache } from 'lru-cache';
import { getErrorReporter, logCounter } from '@wxyc/observability';
import type { ReconciledIdentity, TrackMatchHint } from '@wxyc/shared/dtos';
import { RotationAddRequest } from '../controllers/library.controller.js';
import WxycError from '../utils/error.js';
import type { FilingArtist } from './library-filing.service.js';
import {
  db,
  captureCatalogDeleteSnapshot,
  type CatalogDeleteActor,
  type CatalogDeleteSnapshot,
  extractConstraintName,
  extractSqlState,
  intArrayLiteral,
  isLockContentionError,
  orderBatchEntities,
  parseCapturedEnvelope,
  parseRotationBin,
  ROTATION_BINS,
  rotationActiveSql,
  rotationKilledSql,
  SUB_DEADLOCK_LOCK_TIMEOUT_MS,
  unrecoverableDependentsForKinds,
  type RotationBin,
} from '@wxyc/database';
import {
  AlbumFormat,
  Artist,
  NewAlbum,
  NewAlbumFormat,
  NewArtist,
  NewGenre,
  RotationRelease,
  album_critic_reviews,
  album_plays,
  album_review_submissions,
  album_popularity,
  artist_crossreference,
  artist_library_crossreference,
  artists,
  bins,
  catalog_delete_snapshot,
  compilation_track_artist,
  digital_asset,
  digital_asset_file,
  fcc_notes,
  flowsheet,
  genre_artist_crossreference,
  format,
  genres,
  intake_items,
  library,
  library_delete_denylist,
  library_identity,
  library_identity_source,
  library_watermark,
  review_prints,
  review_revisions,
  reviews,
  rotation,
  rotation_cards,
  rotation_urls,
  library_urls,
  labels,
  digital_asset_store,
  user as auth_user,
  NewRotationCard,
  RotationCard,
  LibraryArtistViewEntry,
  ADVISORY_LOCK_KEYS,
} from '@wxyc/database';
import {
  LibraryResult,
  EnrichedLibraryResult,
  enrichLibraryResult,
  ArtistMatchHint,
  ArtistSearchAliasSource,
  isVariousArtists,
} from './requestLine/types.js';
import {
  getRelease,
  lookupBySong,
  lookupMetadata,
  isLmlConfigured,
  isTrustedLmlAlbumMatch,
  isCallerRelativeDegradation,
  shedReasonOf,
  LmlClientError,
  resolveIdentity,
  type LookupResponse,
  type DiscogsTrackItem,
  type DiscogsReleaseMetadata,
  type ReleaseIdentityResolveRequest,
} from '@wxyc/lml-client';
import { lmlLookupCoordinator } from './lml/index.js';
import { filterSpacerGif } from './metadata/metadata.service.js';
import { checkLibraryArtistNameHealth } from './library-artist-name-assertion.service.js';
import { copyCitedCoverReviews } from './cited-review-copy.service.js';
import { getConfig as getCatalogTrackSearchConfig } from '../config/catalogTrackSearch.js';
import { getConfig as getCatalogSearchAliasConfig } from '../config/catalogSearchAlias.js';
import { isCompilationArtist } from './requestLine/matching/index.js';
import { FOLD_ARTIST_NAME_FN, foldedPrefixLike, foldedQueryLength, ilikeEscaped } from '../utils/sql-like.js';
import { buildPrefixTsquery } from '../utils/tsquery.js';
import { keepLeadingAlbums } from '../utils/album-trim.js';
import {
  buildAliasHitsCte,
  buildFuzzyAliasTier,
  buildDirectMatchTieBreak,
  ALIAS_HITS_PROJECTION,
  ALIAS_HITS_PROJECTION_NULLS,
  type AliasHitFields,
} from '../utils/alias-hits.js';
import { rawProjection } from '../utils/sql-projection.js';
import { isGateOn } from '../utils/review-gate-cutover.js';
import { mayFileItem } from '../utils/intake-filing-rule.js';
import { lockReleaseRow } from '../utils/release-row-lock.js';
import { isLegacyRotationRow, type RotationChainRow } from '../utils/review-gate-legacy.js';
import {
  ReviewRequiredError,
  RotationNotEligibleError,
  type AlbumInsertGateBasis,
  type GateBasis,
  type RotationInsertGateBasis,
} from '../utils/review-gate-basis.js';
import { ROTATION_BIN_DEDUP_ORDINAL } from '../utils/rotation-bin-order.js';
import { hasAlphanumeric } from '../utils/text-query.js';
import { rotationSuccessorSql } from '../utils/sql-fragments.js';
import { withRotationCard, type RotationCardSource, type RotationCardWire } from '../utils/rotation-card.js';
import { recordCacheLookup, recordCacheEviction, type RegisteredCache } from './observability/cache-stats.js';

/**
 * Catalog freshness watermark for the conditional-GET path (BS#1467 / Epic F
 * pattern). Returns `library_watermark.last_modified_at`, the single-row
 * sibling table advanced by the `touch_library_watermark` AFTER STATEMENT
 * trigger on `library` (migration 0104). The trigger fires on every
 * INSERT/UPDATE/DELETE — including the daily `jobs/library-etl/` write that
 * bypasses this service layer — so the watermark is correct even though most
 * catalog mutations never call into `library.service`.
 *
 * The conditional-GET middleware (`conditionalGet(getCatalogLastModifiedAt)`)
 * reads this on every poll; PK lookup is O(1). Returns the epoch
 * (`new Date(0)`) only as a defensive fallback — the migration seeds the
 * singleton row at apply time, so in production the SELECT always returns
 * exactly one row.
 *
 * Analogue of `flowsheet.service.getLastModifiedAt`.
 */
export const getCatalogLastModifiedAt = async (): Promise<Date> => {
  const result = await db.select({ at: library_watermark.last_modified_at }).from(library_watermark).limit(1);
  return result[0]?.at ?? new Date(0);
};

/**
 * Source columns on `artists` (and any joined / view-projected row) that
 * comprise a ReconciledIdentity. Kept in sync with the @wxyc/shared schema;
 * if a new external-ID field appears on the shared type, add it here too.
 */
const RECONCILED_IDENTITY_KEYS = [
  'discogs_artist_id',
  'musicbrainz_artist_id',
  'wikidata_qid',
  'spotify_artist_id',
  'apple_music_artist_id',
  'bandcamp_id',
] as const;

type ReconciledIdentityKey = (typeof RECONCILED_IDENTITY_KEYS)[number];

/**
 * A library_artist_view row that may carry an attached `matched_via` hint when
 * the cascade's CTA or LML `/lookup` fallback surfaced it (catalog-track-search
 * plan §5.1), or a `matched_via_alias` hint when the artist-search-alias
 * UNION ALL branch surfaced it (artist-search-alias plan §PR 5, post-#1318).
 * Wraps `LibraryArtistViewEntry` rather than replacing it so downstream
 * functions (enrichWithArtwork, serializeReconciledIdentity) accept tagged
 * rows without signature changes.
 */
export type TaggedLibraryViewEntry = LibraryArtistViewEntry & {
  matched_via?: TrackMatchHint[];
  matched_via_alias?: ArtistMatchHint[];
};

/**
 * Attach `matched_via_alias` to a tagged row when the alias UNION ALL branch
 * surfaced a non-null hit. No-op when all three alias fields are null (the
 * row matched via the underlying trigram predicate, not via the alias cache).
 */
function attachAliasHint<R extends LibraryArtistViewEntry & AliasHitFields>(row: R): TaggedLibraryViewEntry {
  // Strip the alias-only fields off the wire-shape; matched_via_alias carries
  // the same information in the public sibling-type shape.
  const { alias_max_sim, alias_matched_variant, alias_matched_source, ...rest } = row;
  // Defensive: require non-nullish numeric and truthy variant + source. The
  // alias branch should never emit empty-string fields, but mirror the same
  // guard `toAlbumSearchResultRow` uses in library-search.service so the
  // catalog (/library/query) and request-line surfaces agree on what counts
  // as an alias hit.
  if (alias_max_sim === null || alias_max_sim === undefined || !alias_matched_variant || !alias_matched_source) {
    return rest as TaggedLibraryViewEntry;
  }
  return {
    ...(rest as TaggedLibraryViewEntry),
    matched_via_alias: [
      { matched_variant: alias_matched_variant, source: alias_matched_source as ArtistSearchAliasSource },
    ],
  };
}

/**
 * A row that carries the three BS#1281 discogs-unavailable columns
 * (`library` directly, or any join projection over it).
 */
type DiscogsUnavailableSource = {
  discogs_unavailable: boolean;
  discogs_unavailable_note: string | null;
  last_discogs_recheck_at: Date | null;
};

/**
 * Rename the three BS#1281 discogs-unavailable columns from their DB
 * snake_case to the camelCase wire shape wxyc-shared's api.yaml (Album /
 * UpdateAlbumRequest schemas, #156) deliberately uses for this trio — the
 * PATCH write path (`library.controller.ts#UPDATABLE_ALBUM_FIELDS`) already
 * reads `discogsUnavailable`/`discogsUnavailableNote` off the request body in
 * camelCase; this is the matching read-side rename (BS#1895). `Date` values
 * pass through unconverted — `res.json()` serializes them to ISO strings via
 * `Date.prototype.toJSON`, same as every other Date-typed field on these
 * read surfaces (`add_date`, `last_modified`, ...).
 */
function withDiscogsUnavailableCamelCase<T extends DiscogsUnavailableSource>(
  row: T
): Omit<T, keyof DiscogsUnavailableSource> & {
  discogsUnavailable: boolean;
  discogsUnavailableNote: string | null;
  lastDiscogsRecheckAt: Date | null;
} {
  const { discogs_unavailable, discogs_unavailable_note, last_discogs_recheck_at, ...rest } = row;
  return {
    ...rest,
    discogsUnavailable: discogs_unavailable,
    discogsUnavailableNote: discogs_unavailable_note,
    lastDiscogsRecheckAt: last_discogs_recheck_at,
  };
}

/** A row that carries the six external-ID fields (artist row, view row, or any join projection). */
type ReconciledIdentitySource = {
  discogs_artist_id: number | null;
  musicbrainz_artist_id: string | null;
  wikidata_qid: string | null;
  spotify_artist_id: string | null;
  apple_music_artist_id: string | null;
  bandcamp_id: string | null;
};

/**
 * Build a shared `ReconciledIdentity` from any row carrying the six external-ID
 * fields, or null when all six are populated as null. Matching the semantic-index
 * pattern lets consumers distinguish "no IDs resolved yet" from "resolved with
 * some null IDs."
 */
export function toReconciledIdentity(row: ReconciledIdentitySource): ReconciledIdentity | null {
  const identity: ReconciledIdentity = {
    discogs_artist_id: row.discogs_artist_id,
    musicbrainz_artist_id: row.musicbrainz_artist_id,
    wikidata_qid: row.wikidata_qid,
    spotify_artist_id: row.spotify_artist_id,
    apple_music_artist_id: row.apple_music_artist_id,
    bandcamp_id: row.bandcamp_id,
  };
  if (RECONCILED_IDENTITY_KEYS.every((key) => identity[key] === null)) {
    return null;
  }
  return identity;
}

/**
 * Strip the six flat external-ID fields from a row and replace them with a
 * nested `reconciled_identity` object. Works for any shape that includes the
 * six fields (artist rows, view rows, ad-hoc join projections), so all four
 * library read endpoints can return the same wire shape.
 */
export function serializeReconciledIdentity<T extends ReconciledIdentitySource>(
  row: T
): Omit<T, ReconciledIdentityKey> & { reconciled_identity: ReconciledIdentity | null } {
  const {
    discogs_artist_id: _discogs,
    musicbrainz_artist_id: _mb,
    wikidata_qid: _qid,
    spotify_artist_id: _spotify,
    apple_music_artist_id: _apple,
    bandcamp_id: _bandcamp,
    ...rest
  } = row;
  return { ...rest, reconciled_identity: toReconciledIdentity(row) } as Omit<T, ReconciledIdentityKey> & {
    reconciled_identity: ReconciledIdentity | null;
  };
}

/**
 * Wire-format for an artist response. Replaces the six flat external-ID
 * columns with a nested `reconciled_identity` object that conforms to the
 * shared @wxyc/shared schema.
 */
export type ArtistResponse = Omit<Artist, ReconciledIdentityKey> & {
  reconciled_identity: ReconciledIdentity | null;
};

/**
 * Convert a Drizzle `artists` row to the public-facing artist response.
 * Strips the six flat external-ID columns and replaces them with a nested
 * `reconciled_identity` object.
 */
export function serializeArtist(artist: Artist): ArtistResponse {
  return serializeReconciledIdentity(artist);
}

export const getFormatsFromDB = async () => {
  const formats = await db
    .select()
    .from(format)
    .where(sql`true`);
  return formats;
};

export const insertFormat = async (new_format: NewAlbumFormat) => {
  const response = await db.insert(format).values(new_format).returning();
  return response[0];
};

/**
 * Look up a single format row by id. Used by PATCH /library/:id to validate an
 * incoming `format_id` against the `format` table so a stale/guessed id
 * surfaces as a 400 instead of tripping the NOT NULL FK (PG 23503) → 500
 * (BS#1550), mirroring `labelsService.getLabelById`.
 */
export const getFormatById = async (id: number): Promise<AlbumFormat | undefined> => {
  const result = await db.select().from(format).where(eq(format.id, id)).limit(1);
  return result[0];
};

/** `GET /library/rotation`'s `?status=` (BS#2473) — see `getRotationFromDB` for the non-partition semantics. */
export type RotationStatus = 'active' | 'killed' | 'all';

export interface Rotation {
  id: number | null;
  code_letters: string | null;
  code_artist_number: number | null;
  code_comp_letter: string | null;
  code_number: number | null;
  // BS#2917: raw `library.code_volume_letters`; `genre_id` is null with the rest of an unlinked row's library join.
  code_volume_letters: string | null;
  artist_name: string | null;
  alphabetical_name: string | null;
  album_title: string | null;
  record_label: string | null;
  label_id: number | null;
  genre_id: number | null;
  genre_name: string | null;
  format_name: string | null;
  rotation_id: number;
  add_date: Date | null;
  rotation_add_date: string;
  rotation_bin: RotationBin;
  rotation_kill_date: string | null;
  plays: number | null;
  // BS#4019: `library.artwork_url`, null for unlinked rows, releases without
  // cached artwork, or MD-flagged `discogs_unavailable` releases (withheld so
  // no consumer renders an untrusted Discogs cover).
  artwork_url: string | null;
  // BS#4019 / BS#1908: camelCase wire projection matching FlowsheetV2TrackEntry
  // (`withDiscogsUnavailableCamelCase` convention). Absent on unlinked rows
  // (where the LEFT JOIN to `library` misses); `discogsUnavailableNote` is
  // emitted independently when non-null.
  discogsUnavailable?: boolean;
  discogsUnavailableNote?: string | null;
  // Nullable (unlike AlbumSearchResult/BinLibraryDetails/AlbumInfoResponse,
  // all of which guarantee a real library row): a library-unlinked rotation
  // row has no library row at all, hence no legacy id (BS#2128).
  legacy_release_id: number | null;
  reconciled_identity: ReconciledIdentity | null;
  // BS#2473: additive — the row's physical card (null if uncarded) and its
  // ordered URL set, built via the same `buildCard` other card reads use.
  card: RotationCardWire | null;
  urls: string[];
}

/**
 * Raw row shape returned by the rotation query before reconciled-identity
 * and card serialization. Mirrors the SELECT list in `getRotationFromDB`.
 * Carries the six external-ID columns and the four flat card columns flat;
 * `serializeReconciledIdentity` / `withRotationCard` strip them and replace
 * them with nested `reconciled_identity` / `card` objects. `urls` is never
 * part of this shape — it comes from a separate batch query, never a join,
 * since the DISTINCT ON collapse below can't coexist with a one-to-many
 * child table.
 *
 * Most fields are nullable because the LEFT JOINs (#689) intentionally
 * surface rotation rows whose `album_id` doesn't resolve to a `library`
 * row; those rows fall back to rotation's denormalized
 * artist/album/label snapshot fields and have NULL ancillary metadata
 * (`code_letters`, `genre_name`, `format_name`, identity ids).
 */
type RotationDiscogsUnavailableSource = {
  discogs_unavailable: boolean | null;
  discogs_unavailable_note: string | null;
};

type RotationRow = Omit<
  Rotation,
  'reconciled_identity' | 'card' | 'urls' | 'discogsUnavailable' | 'discogsUnavailableNote'
> &
  ReconciledIdentitySource &
  RotationCardSource &
  RotationDiscogsUnavailableSource;

/**
 * Batch-load `rotation_urls` for a set of rotation ids, grouped by
 * `rotation_id` and ordered by `position`. Shared by every rotation list
 * read rather than joined into the main query — `rotation_urls` is
 * one-to-many and the active read's DISTINCT ON collapse has no honest way
 * to fold a child table's rows into one line.
 */
async function fetchRotationUrlsByRotationId(rotationIds: number[]): Promise<Map<number, string[]>> {
  const urlsByRotationId = new Map<number, string[]>();
  if (rotationIds.length === 0) return urlsByRotationId;
  // `= ANY(<one array-literal param>)`, not `inArray` — `inArray` renders
  // one bind parameter per id, and the uncollapsed `status=killed`/`all`
  // facets feed the whole rotation history through here. PostgreSQL's
  // extended protocol caps a statement at 65535 binds, so the per-id
  // spelling turns "history grew" into a hard query failure instead of a
  // slower read. `intArrayLiteral` (one validated `'{1,2,3}'::int[]` string
  // param) rather than the bare array, which Drizzle's `sql` would splat
  // back into N placeholders — see the helper's docblock (BS#2010).
  const response = await db.execute(sql`
    SELECT ${rotation_urls.rotation_id} AS rotation_id, ${rotation_urls.url} AS url
    FROM ${rotation_urls}
    WHERE ${rotation_urls.rotation_id} = ANY(${intArrayLiteral(rotationIds)}::int[])
    ORDER BY ${rotation_urls.position} ASC
  `);
  const rows = response as unknown as Array<{ rotation_id: number; url: string }>;
  for (const { rotation_id, url } of rows) {
    const list = urlsByRotationId.get(rotation_id);
    if (list) list.push(url);
    else urlsByRotationId.set(rotation_id, [url]);
  }
  return urlsByRotationId;
}

/**
 * Read-side query for `GET /library/rotation`.
 *
 * **Shape rules** (see #689 / #694, BS CLAUDE.md `SOURCE: tubafrenzy`
 * annotation on the rotation table). Tubafrenzy is the upstream writer
 * and BS is downstream; we cannot constrain what tubafrenzy writes, so
 * the read collapses the full upstream shape on the way out.
 *
 * - **LEFT JOIN to library, artists, format, genres,
 *   genre_artist_crossreference.** Tubafrenzy permits rotation rows
 *   with NULL `album_id` (rotation entries that pre-date or didn't
 *   link to a library row); ~147 such rows are currently active in
 *   prod and were dropped by the previous INNER JOIN. We instead
 *   surface them and `COALESCE` artist_name/album_title/record_label
 *   from rotation's denormalized snapshot columns when the library
 *   join is NULL.
 *
 * - **DISTINCT ON `(coalesce(album_id::bigint, -(abs(hashtext(lower(artist)||'|'||lower(album))::bigint) + 1)), rotation_bin)`
 *   ORDER BY same key, then `add_date DESC, id ASC`.**
 *   Tubafrenzy permits multiple active rows per
 *   `(album_id, rotation_bin)` over an album's lifecycle (re-bins,
 *   re-adds, label-driven re-promotes); we collapse those duplicates
 *   to one row per group on the way out, picking the most-recently
 *   added (tie-broken by lowest rotation id for deterministic output).
 *   When `album_id IS NULL` (151/310 active rows in the 2026-05-14
 *   prod snapshot — tubafrenzy entries that never resolved to a
 *   library row), we partition on a hash of the denormalized
 *   `(artist_name, album_title)` snapshot columns instead. This both
 *   keeps NULL-album rows in their own groups (Postgres DISTINCT ON
 *   would otherwise treat NULLs as equal and collapse all 151 to one)
 *   AND collapses unlinked dupes that share the same release — fixing
 *   #862, where the dropdown surfaced the same release ×3 because the
 *   prior `-id` trick was unique-per-row and never collapsed.
 *   `hashtext` is deterministic and cheap; collisions at this row
 *   count are negligible (birthday-bound ~32k for a 32-bit space and
 *   we're at ~151). `abs(hashtext::bigint) + 1` is always >= 1 (no
 *   int4 overflow on `abs(INT_MIN)` because it widens to bigint
 *   cleanly); negating gives a strictly negative key so it can never
 *   collide with a positive `album_id`.
 *
 * - **`?status=`, default `active` (BS#2473).** NOT a partition of the same
 *   set: `active` = `kill_date IS NULL OR kill_date > CURRENT_DATE` (the
 *   canonical active predicate, unchanged from before this param existed —
 *   the default omits nothing a pre-#2473 caller could see), `killed` =
 *   `kill_date IS NOT NULL`, `all` = no filter. A future-dated kill matches
 *   BOTH `active` and `killed` — it is still rotating today, and it does
 *   carry a `kill_date`. `active` keeps the DISTINCT ON collapse above
 *   (dropdown shape); `killed`/`all` are deliberately NOT collapsed — the
 *   admin list this param serves needs every historical row, not one per
 *   `(album, bin)` group, to offer Unkill on the right one.
 */
export const getRotationFromDB = async (status: RotationStatus = 'active'): Promise<Rotation[]> => {
  // Stable partition key for the DISTINCT ON / ORDER BY: real album_id when
  // present, else a hash of the (artist_name, album_title) snapshot so
  // unlinked duplicates collapse together (#862). The expression is computed
  // entirely in bigint to defuse two latent failures:
  //   1. `hashtext` returns int4; negating `INT_MIN` raises `integer out of
  //      range` on Postgres rather than wrapping.
  //   2. Naïvely negating a negative `hashtext` produces a positive value
  //      that could collide with a real positive `album_id` in the COALESCE
  //      and silently drop a real-album row from the output.
  // `abs(hashtext::bigint) + 1` is always >= 1 (no overflow because
  // `abs(INT_MIN)` widens to bigint cleanly); negating gives <= -1 — strictly
  // negative, so it can never collide with a positive `album_id`.
  const partitionKey = sql`COALESCE(
    ${rotation.album_id}::bigint,
    -(abs(hashtext(lower(coalesce(${rotation.artist_name}, '')) || '|' || lower(coalesce(${rotation.album_title}, '')))::bigint) + 1)
  )`;
  const columns = sql`
      ${library.id} AS id,
      ${artists.code_letters} AS code_letters,
      ${genre_artist_crossreference.artist_genre_code} AS code_artist_number,
      ${genre_artist_crossreference.code_comp_letter} AS code_comp_letter,
      ${library.code_number} AS code_number,
      ${library.code_volume_letters} AS code_volume_letters,
      COALESCE(${artists.artist_name}, ${rotation.artist_name}) AS artist_name,
      COALESCE(${artists.alphabetical_name}, ${rotation.artist_name}) AS alphabetical_name,
      COALESCE(${library.album_title}, ${rotation.album_title}) AS album_title,
      COALESCE(${library.label}, ${rotation.record_label}) AS record_label,
      ${library.label_id} AS label_id,
      ${library.genre_id} AS genre_id,
      ${genres.genre_name} AS genre_name,
      ${format.format_name} AS format_name,
      ${rotation.id} AS rotation_id,
      ${library.add_date} AS add_date,
      ${rotation.add_date} AS rotation_add_date,
      ${rotation.rotation_bin} AS rotation_bin,
      ${rotation.kill_date} AS rotation_kill_date,
      ${library.plays} AS plays,
      ${library.artwork_url} AS artwork_url,
      ${library.discogs_unavailable} AS discogs_unavailable,
      ${library.discogs_unavailable_note} AS discogs_unavailable_note,
      ${library.legacy_release_id} AS legacy_release_id,
      ${artists.discogs_artist_id} AS discogs_artist_id,
      ${artists.musicbrainz_artist_id} AS musicbrainz_artist_id,
      ${artists.wikidata_qid} AS wikidata_qid,
      ${artists.spotify_artist_id} AS spotify_artist_id,
      ${artists.apple_music_artist_id} AS apple_music_artist_id,
      ${artists.bandcamp_id} AS bandcamp_id,
      ${rotation_cards.id} AS card_id,
      ${rotation_cards.bin} AS card_bin,
      ${rotation_cards.number} AS card_number,
      ${rotation_cards.name} AS card_name`;
  const joins = sql`
    FROM ${rotation}
    LEFT JOIN ${library} ON ${library.id} = ${rotation.album_id}
    LEFT JOIN ${artists} ON ${artists.id} = ${library.artist_id}
    LEFT JOIN ${format} ON ${library.format_id} = ${format.id}
    LEFT JOIN ${genres} ON ${library.genre_id} = ${genres.id}
    LEFT JOIN ${genre_artist_crossreference}
      ON ${genre_artist_crossreference.artist_id} = ${library.artist_id}
      AND ${genre_artist_crossreference.genre_id} = ${library.genre_id}
    LEFT JOIN ${rotation_cards} ON ${rotation_cards.id} = ${rotation.card_id}`;
  const statusPredicate =
    status === 'killed' ? rotationKilledSql() : status === 'all' ? sql`TRUE` : rotationActiveSql();

  const query =
    status === 'active'
      ? sql`
    SELECT DISTINCT ON (${partitionKey}, ${rotation.rotation_bin}) ${columns}
    ${joins}
    WHERE ${statusPredicate}
    ORDER BY ${partitionKey},
             ${rotation.rotation_bin},
             ${rotation.add_date} DESC,
             ${rotation.id} ASC
  `
      : sql`
    SELECT ${columns}
    ${joins}
    WHERE ${statusPredicate}
    ORDER BY ${rotation.add_date} DESC, ${rotation.id} ASC
  `;

  const response = await db.execute(query);
  const rows = response as unknown as RotationRow[];
  const urlsByRotationId = await fetchRotationUrlsByRotationId(rows.map((row) => row.rotation_id));

  return rows.map((row) => {
    const { discogs_unavailable, discogs_unavailable_note, artwork_url, ...rest } = row;
    const withCard = withRotationCard(serializeReconciledIdentity(rest));
    return {
      ...withCard,
      artwork_url: discogs_unavailable === true ? null : artwork_url,
      ...(discogs_unavailable != null ? { discogsUnavailable: discogs_unavailable } : {}),
      ...(discogs_unavailable_note != null ? { discogsUnavailableNote: discogs_unavailable_note } : {}),
      urls: urlsByRotationId.get(row.rotation_id) ?? [],
    };
  });
};

/**
 * BS#1380: Sentry counter `lml.resolve.fallback_to_null` reason buckets.
 * Each value signals a different operational response:
 *   - `timeout`: LML latency/capacity (look at LML p95)
 *   - `5xx`:     LML deploy regression (look at LML release notes)
 *   - `4xx`:     BS-side caller bug (the library_identity row pointed at
 *                a sentinel ID LML rejects, etc.)
 *   - `network`: infra noise (transient TCP/DNS failures)
 *   - `other`:   uncategorised — investigate per-event
 *
 * Surfaced separately so a per-bucket regression doesn't get masked by the
 * rollup. Revisit (split the knob or tune the value) if Sentry shows p95
 * user-facing add-to-rotation > 2.5 s OR fallback rate > 5% in any bucket.
 */
export type LmlResolveFallbackReason = 'timeout' | '5xx' | '4xx' | 'network' | 'other';

/**
 * Classify the error caught from `resolveIdentity(...)` into one of the
 * five operational buckets above. Pulled out so the unit test can
 * exhaustively exercise every branch without spinning up an LML server.
 *
 * `LmlClientError` is the wrapper `lmlFetch` throws; its `statusCode` was
 * already translated upstream (5xx → 502, AbortError → 504). The catch
 * here untranslates so the Sentry attribute reads as the original
 * operational signal.
 */
export function classifyLmlResolveError(err: unknown): LmlResolveFallbackReason {
  if (!err || typeof err !== 'object') return 'other';
  const e = err as { name?: string; code?: string; statusCode?: number; message?: string };
  if (e.name === 'AbortError') return 'timeout';
  if (err instanceof LmlClientError) {
    // `lmlFetch` translates `AbortError` → 504 and upstream 5xx → 502; restore
    // the operational bucket from those translations + the raw status range.
    if (e.statusCode === 504) return 'timeout';
    if (e.statusCode === 502) {
      // 502 is overloaded: it's the wrapper for both upstream 5xx and a raw
      // fetch failure (the catch-all in `lmlFetch`). Disambiguate from the
      // message — "LML request failed" is the fetch-threw path.
      return typeof e.message === 'string' && e.message.startsWith('LML request failed') ? 'network' : '5xx';
    }
    if (typeof e.statusCode === 'number') {
      if (e.statusCode >= 500) return '5xx';
      if (e.statusCode >= 400) return '4xx';
    }
    return 'other';
  }
  if (e.code === 'ECONNRESET' || e.code === 'ENOTFOUND' || e.code === 'ECONNREFUSED') {
    return 'network';
  }
  return 'other';
}

/**
 * `POST /library/rotation` refused because the client-chosen card lives in a
 * different bin than the row's `rotation_bin` (BS#2472). A dedicated error
 * class rather than a `WxycError` or an outcome union: the controller maps
 * exactly this failure onto the contract's named 409 (`reason:
 * 'rotation_card_bin_mismatch'`, the `LibraryFilingConflictReason` member
 * wxyc-shared defines for this invariant), while `addToRotation`'s happy
 * path keeps returning the bare inserted row every existing caller expects.
 */
export class RotationCardBinMismatchError extends Error {
  constructor(
    readonly cardId: number,
    readonly cardBin: RotationBin,
    readonly rotationBin: string
  ) {
    super(
      `Rotation card ${cardId} is filed in bin '${cardBin}', but the rotation row is bound for bin '${rotationBin}'`
    );
    this.name = 'RotationCardBinMismatchError';
  }
}

/**
 * The transaction handle `db.transaction` hands its callback. Named so the
 * card-resolution helper below can require one — its reads take row locks
 * that are only meaningful inside the transaction whose write they protect.
 *
 * Exported (BS#2474) so `POST /library/filings`'s composed writes
 * (`insertArtistWithGenreCrossreference`, `insertAlbum`, `addToRotation`) can
 * all be threaded through the ONE transaction it opens, rather than each
 * opening its own — a nested top-level `db.transaction()` call runs on a
 * separate pooled connection, not as a savepoint of the outer one, so it
 * would NOT roll back when the outer transaction does.
 */
export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Which `rotation_cards` row a new rotation row is filed under (BS#2472).
 *
 * - Client named a card: it must exist (404 — the reference is to a resource,
 *   not a free value) and must live in the row's own `rotation_bin`
 *   (`RotationCardBinMismatchError` → 409). Returns the validated id.
 * - Client named none: the bin's newest card — highest `number`, id as the
 *   tie-break `rotation_cards_bin_number_idx` makes unreachable — so the
 *   legacy classic-form add keeps filing correctly without knowing cards
 *   exist. A bin with no cards yet returns `undefined` and the row lands
 *   unfiled, exactly like every pre-card row. (Post-migration-0165 every bin
 *   starts with card 1, so this arm needs a bin's cards all deleted first —
 *   legal while none has active rows.)
 *
 * Both reads take `FOR UPDATE` on the card row they resolve, and the caller
 * must hold the transaction open across the rotation INSERT that consumes
 * the answer. That lock is one half of the add/delete serialization —
 * `deleteRotationCardFromDB` locks the same row before its guarded DELETE —
 * closing the window where a card resolved here is deleted before the
 * INSERT lands (a 23503 → 500 one way; a fresh row silently SET-NULL-unfiled
 * behind a 201 the other). A card deleted before we acquire the lock reads
 * as zero rows: 404 for an explicit card, next-best-or-unfiled for the
 * defaulting arm (`FOR UPDATE` + `LIMIT 1` skips, not re-scans, a
 * concurrently deleted top row — acceptable: that instant genuinely had no
 * settled newest card).
 *
 * The comparison normalizes the request bin through `parseRotationBin`
 * rather than comparing raw, so `'h'` matches a card filed in `'H'`.
 */
const resolveRotationCardId = async (
  tx: DbTransaction,
  rotationBin: RotationBin | null | undefined,
  cardId: number | null | undefined
): Promise<number | undefined> => {
  const parsedBin = parseRotationBin(rotationBin);
  const requestedBin = parsedBin.kind === 'bin' ? parsedBin.bin : undefined;

  if (cardId != null) {
    const cardRows = (await tx.execute(sql`
      SELECT ${rotation_cards.bin} AS bin FROM ${rotation_cards}
      WHERE ${rotation_cards.id} = ${cardId}
      FOR UPDATE
    `)) as unknown as Array<{ bin: RotationBin }>;
    const card = cardRows[0];
    if (!card) {
      // `code` (BS#2474): `POST /library/filings` composes this probe inside
      // its own transaction but declares no 404 — its contract assigns a
      // dangling reference to 400 — so the composite's catch needs a stable
      // discriminant to remap on, not this message's English prose. Additive
      // for the direct `POST /library/rotation` path, whose body keeps
      // `message` and merely gains `code`.
      throw new WxycError('Rotation card not found', 404, { code: 'rotation_card_not_found' });
    }
    if (card.bin !== requestedBin) {
      throw new RotationCardBinMismatchError(cardId, card.bin, String(rotationBin));
    }
    return cardId;
  }

  if (requestedBin === undefined) return undefined;
  const newestRows = (await tx.execute(sql`
    SELECT ${rotation_cards.id} AS id FROM ${rotation_cards}
    WHERE ${rotation_cards.bin} = ${requestedBin}
    ORDER BY ${rotation_cards.number} DESC, ${rotation_cards.id} DESC
    LIMIT 1
    FOR UPDATE
  `)) as unknown as Array<{ id: number }>;
  return newestRows[0]?.id;
};

/** The station's wording of a refused legacy basis (BS#3042): a move is not told it needs a review. */
const LEGACY_REFUSALS = {
  legacy_import:
    'This rotation entry is already linked to a release, or was added after reviews moved into the DJ site, so it needs a review before it can be catalogued.',
  legacy_move:
    "This rotation entry can't be moved to another bin this way. It is already linked to a release, or it was added after reviews moved into the DJ site.",
} as const;

/**
 * Verifies a review-gate basis (BS#2807) on the transaction whose write it licenses. `pre_cutover` holds only while
 * the gate is off. `intake` holds only for an item with an accepted review (`mayFileItem`), read `FOR UPDATE` so an
 * unaccept cannot slip in before the insert commits. `existing_release` holds only for a release that is there,
 * read `FOR KEY SHARE`: the first lock in `DELETE /library/{id}`'s order (library row, then items, then reviews), so
 * a delete in flight cannot orphan the row this write points at. The two legacy bases (BS#2810) hold for a rotation
 * row `isLegacyRotationRow` accepts; the walk reads the row and its ancestors in one query and the date rule runs in
 * TypeScript, never in SQL; `legacy_import` also refuses a row that was moved away (it has a successor). Concurrent claims
 * on one row are settled by the writes that follow, which refuse the loser: `linkRotationToAlbum` locks the row, then
 * re-reads its successors and its `album_id IS NULL`, and the move's kill `WHERE` re-checks `album_id IS NULL`.
 */
const assertGateBasis = async (tx: DbTransaction, basis: GateBasis) => {
  if (basis.kind === 'legacy_import' || basis.kind === 'legacy_move') {
    const rotationId = basis.kind === 'legacy_import' ? basis.rotationId : basis.fromRotationId;
    const chain = (await tx.execute(sql`
      WITH RECURSIVE chain AS (
        SELECT id, album_id, add_date::text AS add_date, moved_from_rotation_id FROM ${rotation} WHERE id = ${rotationId}
        UNION
        SELECT r.id, r.album_id, r.add_date::text, r.moved_from_rotation_id
        FROM ${rotation} r JOIN chain ON r.id = chain.moved_from_rotation_id
      )
      SELECT id, album_id, add_date, moved_from_rotation_id,
        EXISTS (SELECT 1 FROM ${rotation} s WHERE s.moved_from_rotation_id = chain.id) AS has_successor
      FROM chain
    `)) as unknown as RotationChainRow[];
    if (!isLegacyRotationRow(chain, rotationId)) {
      throw new RotationNotEligibleError(LEGACY_REFUSALS[basis.kind]);
    }
    // A moved record's chain is one record (BS#3007): only the newest row imports; `linkRotationToAlbum` links the rest.
    if (basis.kind === 'legacy_import' && chain.find((row) => row.id === rotationId)?.has_successor) {
      throw new RotationNotEligibleError('The rotation row was moved to another bin');
    }
    return;
  }
  if (basis.kind === 'pre_cutover') {
    if (isGateOn()) {
      throw new ReviewRequiredError('Every new release needs a review: put it on the review shelf first.');
    }
    return;
  }
  if (basis.kind === 'existing_release') {
    if (!(await lockReleaseRow(tx, basis.albumId))) throw new WxycError('Release not found', 404);
    return;
  }
  const [item] = await tx
    .select({ accepted_review_id: intake_items.accepted_review_id })
    .from(intake_items)
    .where(eq(intake_items.id, basis.intakeItemId))
    .for('update');
  if (!item || !mayFileItem(item)) {
    throw new ReviewRequiredError('A music director must accept a review before this record is filed');
  }
};

/**
 * Add an album to rotation (dj-site path, `POST /library/rotation`).
 *
 * Synchronously triple-writes `(discogs_release_id, discogs_release_id_source =
 * 'library_identity', lml_identity_id)` when the album's `library_identity`
 * row supplies a non-NULL `discogs_release_id` (BS#1380):
 *
 *   1. Read `library_identity.discogs_release_id` for the requested
 *      `album_id`. `library_identity.library_id` is the PRIMARY KEY
 *      (see schema.ts:1391-1393); `LIMIT 1` is defensive.
 *   2. If non-NULL, `await resolveIdentity({kind:'release',
 *      source:'discogs_release', external_id})` to mint a stable
 *      `lml_identity_id`. The hop runs inside this handler — the response
 *      row carries the populated columns without needing a follow-up
 *      patch.
 *   3. INSERT all three columns. On resolve failure (timeout / 5xx /
 *      network), `lml_identity_id` falls back to NULL but
 *      `discogs_release_id` + `discogs_release_id_source = 'library_identity'`
 *      still land — the *source of the Discogs id* is library_identity
 *      regardless of whether the mint succeeded. The daily backfill cron
 *      catches up within ~24h.
 *
 * Rationale for synchronous-before-INSERT: dj-site's optimistic UI
 * (WXYC/dj-site#648) covers the latency tail at the client side — the row
 * appears in-rotation immediately on click. Blocking the music director on
 * an LML outage is worse than a temporarily-incomplete row, so the catch
 * arm proceeds rather than rethrowing.
 *
 * Card filing (BS#2472): `resolveRotationCardId` decides which
 * `rotation_cards` row the new rotation row is filed under — the bin's
 * newest card when the client named none (so legacy writers that don't know
 * cards exist keep filing correctly), or the client's `card_id` once it is
 * proven to exist and to live in the row's own bin. It runs INSIDE the
 * insert transaction, after the LML work above, deliberately on both
 * counts: the card row lock it takes must span the INSERT that consumes the
 * answer (the add/delete race — see the helper's doc block), and a row lock
 * must never be held across a network hop, so the LML resolve happens
 * first. The trade: an add naming a dangling or mismatched card spends the
 * LML hop before its 404/409 — rare enough to pay for a lock window that
 * contains exactly one SELECT and one INSERT.
 *
 * `urls` (BS#2473): written inside the same transaction as the INSERT,
 * `position` = array index. Not part of `RotationAddRequest` — `rotation_urls`
 * is a child table, so it's a separate parameter rather than riding the allowlist.
 *
 * `outerTx` (BS#2474): `POST /library/filings` composes this call inside its
 * own `db.transaction`, and a bare `db.transaction()` here would run on a
 * separate connection rather than as a savepoint of that outer one — see
 * `DbTransaction`'s doc comment. Passed, the insert transaction below is
 * skipped in favor of running directly against the caller's own `tx`.
 *
 * `gateBasis` (BS#2807) is the review gate: required, and verified by
 * `assertGateBasis` first thing inside the insert transaction, after the LML
 * work above for the same reason the card lock is (no row lock across a
 * network hop). The bin parse stays this function's first statement, ahead of
 * the basis check and every read.
 */
export const addToRotation = async (
  newRotation: RotationAddRequest,
  gateBasis: RotationInsertGateBasis,
  urls?: string[],
  outerTx?: DbTransaction
) => {
  const values: RotationAddRequest = { ...newRotation };

  // Parse once, before any read: every later step and the INSERT use the
  // canonical bin, and a non-bin is a 400 rather than a 22P02 / 23502 500.
  const parsedBin = parseRotationBin(values.rotation_bin);
  if (parsedBin.kind !== 'bin') {
    throw new WxycError(
      `Invalid rotation_bin ${JSON.stringify(values.rotation_bin)}. Expected one of: ${ROTATION_BINS.join(', ')}.`,
      400
    );
  }
  values.rotation_bin = parsedBin.bin;
  if (gateBasis.kind === 'existing_release' && gateBasis.albumId !== values.album_id) {
    throw new Error('addToRotation: the gate basis names a different release than the row it would write');
  }

  // Allowlist guard already runs at the controller layer, but the server-
  // derived fields below must always come from this function, not the
  // request — defense in depth.
  //
  // `outerTx ?? db` (BS#2474): with the composite's transaction already open
  // around this whole call, a bare `db` read here would borrow a SECOND pool
  // connection while the first sits reserved — the wedge case being every
  // pool connection held by a transaction awaiting a pool read none of them
  // can be granted. On the composite path the album was inserted in this
  // same transaction, so no `library_identity` row can exist yet and the LML
  // resolve below stays unreachable — no network hop ever runs inside the
  // caller's transaction.
  if (values.album_id != null) {
    const [identityRow] = await (outerTx ?? db)
      .select({ discogs_release_id: library_identity.discogs_release_id })
      .from(library_identity)
      .where(eq(library_identity.library_id, values.album_id))
      .limit(1);
    const discogsReleaseId = identityRow?.discogs_release_id ?? null;

    // BS#1429: rotation.discogs_release_id rejects `0` and negative ids via
    // CHECK constraint. library_identity.discogs_release_id has no such
    // fence today, so a poisoned upstream value would 23514 this INSERT and
    // surface as a 5xx to the music director. Treat any non-positive value
    // as "no Discogs handle" — same graceful-degradation path the LML
    // resolve-failure catch arm already takes.
    if (discogsReleaseId != null && discogsReleaseId > 0) {
      // The source-of-the-Discogs-id is library_identity, regardless of
      // whether the LML mint that follows succeeds.
      values.discogs_release_id = discogsReleaseId;
      values.discogs_release_id_source = 'library_identity';

      let lmlIdentityId: number | null = null;
      try {
        const resolved = await resolveIdentity({
          kind: 'release',
          source: 'discogs_release',
          external_id: String(discogsReleaseId),
        });
        lmlIdentityId = resolved.identity_id;
      } catch (err) {
        const reason = classifyLmlResolveError(err);
        // BS#1380: classify once at fallback time so each reason bucket
        // signals a different operational response (timeout → LML
        // latency, 5xx → LML deploy regression, 4xx → BS-side caller bug,
        // network → infra noise). Emitted as a structured log line
        // (BS#3402); `logCounter` never throws.
        logCounter('lml.resolve.fallback_to_null', 1, { caller: 'add_to_rotation', reason });
        // lml_identity_id stays NULL; INSERT proceeds.
      }
      values.lml_identity_id = lmlIdentityId;
    }
  }

  const run = async (tx: DbTransaction) => {
    await assertGateBasis(tx, gateBasis);
    if (gateBasis.kind === 'legacy_move') {
      // Kill first: the guarded UPDATE takes the source row's lock, so a second move of it waits here and is refused
      // before it writes a row. The new row's `moved_from_rotation_id` keeps the source's standing past its new `add_date`.
      const killed = await killRotationInDB(
        gateBasis.fromRotationId,
        undefined,
        tx,
        and(isNull(rotation.album_id), rotationActiveSql())
      );
      if (!killed) {
        throw new RotationNotEligibleError(
          'This rotation entry was taken out of rotation, linked, or moved before the move could save. Nothing was changed; reload to see where it stands.'
        );
      }
      values.moved_from_rotation_id = gateBasis.fromRotationId;
    }
    const cardId = await resolveRotationCardId(tx, values.rotation_bin, values.card_id);
    if (cardId !== undefined) values.card_id = cardId;

    const insertedRotation: RotationRelease[] = await tx.insert(rotation).values(values).returning();
    const row = insertedRotation[0];

    if (urls && urls.length > 0) {
      await tx.insert(rotation_urls).values(urls.map((url, position) => ({ rotation_id: row.id, url, position })));

      // Release-scoped definitive links (BS#2491): for the catalogued arm the
      // same urls ALSO land on the release itself, so they survive the
      // rotation stint and show on the release detail regardless of rotation
      // state. `rotation_urls` above is untouched (B3) — this is additive.
      // Replace-wholesale, inside this same transaction so the composite stays
      // all-or-nothing. The LML reconcile is a network hop and deliberately
      // does NOT run here — a row lock must not be held across it; the
      // controller runs `reconcileLibraryUrlsToLml` after this write commits.
      if (values.album_id != null) {
        await replaceLibraryUrls(tx, values.album_id, urls);
      }
    }

    return row;
  };

  return outerTx ? run(outerTx) : db.transaction(run);
};

/**
 * True when `host` is `apex` or a subdomain of it (`open.spotify.com` under
 * `spotify.com`). Case-fold the host before calling.
 */
const hostIsUnder = (host: string, apex: string): boolean => host === apex || host.endsWith(`.${apex}`);

/**
 * Derive the LML identity `(source, external_id)` a stored release URL
 * reconciles to, or null when the host maps to no source the resolver knows
 * (the URL is still stored — it is simply not reconciled).
 *
 * Bare-domain tolerant: music directors paste values with no scheme, so a
 * missing scheme is treated as `https://` before the host is read rather than
 * rejected (the same "no scheme guaranteed" contract the stored strings carry).
 * A value that still can't be parsed, or whose scheme isn't http(s), yields
 * null.
 *
 *   - a `discogs.com` `/release/<id>` URL → `discogs_release`, external_id =
 *     the numeric release id (LML resolves a Discogs release id directly). A
 *     master/artist/label URL carries no release id and is not reconciled here.
 *   - a `bandcamp.com` host (or subdomain) → `bandcamp`, external_id = URL.
 *   - a `spotify.com` / `open.spotify.com` host → `spotify`, external_id = URL.
 *   - a `music.apple.com` host → `apple_music`, external_id = URL.
 *   - anything else → null.
 */
export function deriveLibraryUrlIdentity(url: string): ReleaseIdentityResolveRequest | null {
  const trimmed = url.trim();
  if (trimmed.length === 0) return null;

  // `new URL` needs an absolute URL; an MD's "discogs.com/release/123" has no
  // scheme, so assume https rather than reject it.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  // Only http(s) describes a streaming/reference link — reject javascript:,
  // data:, mailto:, etc. that a prepended scheme wouldn't have covered.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  const host = parsed.hostname.toLowerCase();
  const href = parsed.toString();

  if (hostIsUnder(host, 'discogs.com')) {
    // Matches /release/12345, /release/12345-Album-Title, and the older
    // /Artist-Album/release/12345 shape; never /master/12345.
    const match = parsed.pathname.match(/\/release\/(\d+)/i);
    return match ? { kind: 'release', source: 'discogs_release', external_id: match[1] } : null;
  }
  if (hostIsUnder(host, 'bandcamp.com')) return { kind: 'release', source: 'bandcamp', external_id: href };
  if (hostIsUnder(host, 'spotify.com')) return { kind: 'release', source: 'spotify', external_id: href };
  if (hostIsUnder(host, 'music.apple.com')) return { kind: 'release', source: 'apple_music', external_id: href };
  return null;
}

/**
 * Replace a release's stored definitive links wholesale (BS#2491): delete the
 * release's existing `library_urls` rows and insert the new set, `position` =
 * array index. Runs on the caller's transaction so it composes atomically with
 * the rotation/filings write. An empty `urls` clears the set. Pure DB — the
 * LML reconcile is a separate, post-commit concern (`reconcileLibraryUrlsToLml`).
 */
export async function replaceLibraryUrls(tx: DbTransaction, libraryId: number, urls: string[]): Promise<void> {
  await tx.delete(library_urls).where(eq(library_urls.library_id, libraryId));
  if (urls.length > 0) {
    await tx.insert(library_urls).values(urls.map((url, position) => ({ library_id: libraryId, url, position })));
  }
}

/**
 * Reconcile a release's stored definitive links to LML's identity resolver
 * (BS#2491). For each URL that resolves to a known source, POST
 * `/api/v1/identity/resolve` so LML mints/returns a stable identity and stops
 * re-guessing that link; a URL whose host maps to no source is skipped.
 *
 * FAIL-OPEN: a reconcile failure must never fail the write. Mirrors
 * `addToRotation`'s LML-resolve fallback — each failure is classified once and
 * counted on the `lml.resolve.fallback_to_null` Sentry counter (caller =
 * `library_urls`), then swallowed. Callers run this AFTER the write commits,
 * never inside a transaction, because it is a network hop and a row lock must
 * not be held across one.
 */
export async function reconcileLibraryUrlsToLml(urls: string[]): Promise<void> {
  for (const url of urls) {
    const request = deriveLibraryUrlIdentity(url);
    if (request === null) continue;
    try {
      await resolveIdentity(request);
    } catch (err) {
      const reason = classifyLmlResolveError(err);
      logCounter('lml.resolve.fallback_to_null', 1, { caller: 'library_urls', reason });
    }
  }
}

/**
 * `PUT /library/:id/urls` (BS#2491): set a release's definitive links
 * replace-wholesale, reconcile them to LML, and return the re-read album
 * detail. The reconcile runs after the write transaction commits and is
 * fail-open, so an LML outage never fails the write. The caller has already
 * asserted the release exists (404), so the re-read cannot miss.
 */
export async function setLibraryUrls(libraryId: number, urls: string[]) {
  await db.transaction((tx) => replaceLibraryUrls(tx, libraryId, urls));
  await reconcileLibraryUrlsToLml(urls);
  return getAlbumFromDB(libraryId);
}

/** The four columns of the contract's `RotationCard`; `last_changed_at` rides the list item only. */
const ROTATION_CARD_WIRE_COLUMNS = {
  id: rotation_cards.id,
  bin: rotation_cards.bin,
  number: rotation_cards.number,
  name: rotation_cards.name,
};

/**
 * `GET /library/rotation/cards` (BS#2472): every card across all bins, each
 * with a count of the rotation rows currently active on it — ONE grouped
 * query, not a per-card loop. The LEFT JOIN's own condition carries the
 * active filter (`rotationActiveSql`, the canonical predicate exported from
 * `@wxyc/database`'s schema — NOT `kill_date IS NULL`)
 * rather than a WHERE after the join, so a card with zero active rows still
 * appears with `active_count: 0` instead of being dropped by the join.
 */
export const listRotationCardsFromDB = async (): Promise<Array<RotationCard & { active_count: number }>> => {
  return db
    .select({
      id: rotation_cards.id,
      bin: rotation_cards.bin,
      number: rotation_cards.number,
      name: rotation_cards.name,
      last_changed_at: rotation_cards.last_changed_at,
      active_count: sql<number>`count(${rotation.id})::int`,
    })
    .from(rotation_cards)
    .leftJoin(rotation, and(eq(rotation.card_id, rotation_cards.id), rotationActiveSql()))
    .groupBy(rotation_cards.id)
    .orderBy(asc(rotation_cards.bin), asc(rotation_cards.number));
};

/**
 * `POST /library/rotation/cards` (BS#2472): `number` is server-assigned as
 * the bin's current max + 1 (1 for the bin's first card).
 *
 * The MAX read locks the bin's current top card (`FOR UPDATE`, held across
 * the INSERT in the same transaction) — the same idiom `resolveRotationCardId`
 * and `deleteRotationCardFromDB` use, and the create-side half of the
 * argument that keeps `RotationCard.number` contiguous 1..N (the published
 * contract, wxyc-shared `RotationCard.number`). The delete guard only lets
 * bins shrink from the top, and a delete locks the card row first — so with
 * this lock, a concurrent top-card delete can no longer slip between the MAX
 * read and the INSERT and leave a gap (read max = 3, card 3 deleted, insert
 * 4 → 1, 2, 4). Whichever side commits first, the loser sees a settled bin.
 *
 * The 23505 retry stays for the interleavings the lock cannot serialize:
 * two concurrent creates on an EMPTY bin lock nothing (both plan number 1),
 * and a locking read whose top row is concurrently deleted SKIPS it rather
 * than re-scanning (`FOR UPDATE` + `LIMIT 1`, same caveat
 * `resolveRotationCardId` documents), planning a number the survivors may
 * hold. Unlike `generateAlbumCodeNumber`'s MAX+1 above (no unique index, so
 * the same interleaving silently duplicates), migration 0164 made
 * `(bin, number)` unique, so the loser surfaces as SQLSTATE 23505: one retry
 * against a fresh MAX, then a 409 rather than an opaque 500 if the bin is
 * somehow still contended. That last-resort 409 carries no `reason` field
 * deliberately — the contract declares no 409 body for
 * `POST /library/rotation/cards` (no `RotationConflictReason` value fits
 * retriable creation contention), so it surfaces in the generic
 * `ApiErrorResponse` shape.
 */
export const addRotationCard = async (bin: RotationBin, name: string | null | undefined): Promise<RotationCardWire> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const maxRows = (await tx.execute(sql`
          SELECT ${rotation_cards.number} AS number FROM ${rotation_cards}
          WHERE ${rotation_cards.bin} = ${bin}
          ORDER BY ${rotation_cards.number} DESC, ${rotation_cards.id} DESC
          LIMIT 1
          FOR UPDATE
        `)) as unknown as Array<{ number: number }>;

        const values: NewRotationCard = { bin, number: (maxRows[0]?.number ?? 0) + 1, name: name ?? null };
        const [card] = await tx.insert(rotation_cards).values(values).returning(ROTATION_CARD_WIRE_COLUMNS);
        return card;
      });
    } catch (err) {
      // Only the `rotation_cards_bin_number_idx` collision is retryable —
      // anything else is a real failure and keeps its original shape.
      if (extractSqlState(err) !== '23505') throw err;
      if (attempt >= 1) {
        throw new WxycError(`Another card was created in bin '${bin}' concurrently; retry`, 409);
      }
    }
  }
};

/** `PATCH /library/rotation/cards/:id` (BS#2472) — rename only; `bin`/`number` are immutable via this endpoint. */
export const renameRotationCard = async (id: number, name: string | null): Promise<RotationCardWire | undefined> => {
  const [card] = await db
    .update(rotation_cards)
    .set({ name })
    .where(eq(rotation_cards.id, id))
    .returning(ROTATION_CARD_WIRE_COLUMNS);
  return card;
};

export type DeleteRotationCardOutcome =
  | { outcome: 'deleted' }
  | { outcome: 'not_found' }
  | { outcome: 'not_last_in_bin' }
  | { outcome: 'has_active_rows'; activeCount: number };

/**
 * `DELETE /library/rotation/cards/:id` (BS#2472). Refused (conjunctive)
 * unless the card is BOTH the highest-numbered card in its bin AND has zero
 * ACTIVE rotation rows assigned to it (`rotationActiveSql` — a future-dated
 * kill is still rotating and still blocks deletion) — bins shrink only from
 * the top, which keeps `RotationCard.number` contiguous. Killed rows
 * referencing the card do not block deletion; they lose the reference via
 * `rotation.card_id`'s `ON DELETE SET NULL` (migration 0164).
 *
 * Concurrency, in two layers. (1) The card row is locked `FOR UPDATE`
 * before the guarded DELETE — the other half of the serialization
 * `resolveRotationCardId` starts on the add path, which locks the card it
 * resolves and holds that lock across its rotation INSERT. Whichever side
 * commits first, the loser's next statement takes a fresh READ COMMITTED
 * snapshot: an add that lost sees the card gone (404 / next-best default);
 * a delete that lost sees the freshly filed active row and refuses. (2) The
 * guard facts and the DELETE ride ONE statement (the `guard` CTE below), so
 * both evaluate against the same snapshot. Re-asserting the conditions in
 * the DELETE still matters — a higher-numbered sibling CREATED mid-request
 * takes no lock on this row, and only a check at the DELETE's own snapshot
 * catches it — but classifying from a SECOND statement's snapshot could
 * disagree with the DELETE's (the refusing fact can vanish in between),
 * which previously forced an unclassifiable "changed concurrently" 409 that
 * the contract's `RotationConflictError` (`required: [message, reason]`)
 * has no reason value for. Single-snapshot classification makes every
 * refusal carry its correct contract reason, so that case no longer exists.
 */
export const deleteRotationCardFromDB = async (id: number): Promise<DeleteRotationCardOutcome> => {
  return db.transaction(async (tx): Promise<DeleteRotationCardOutcome> => {
    const lockedRows = (await tx.execute(sql`
      SELECT ${rotation_cards.id} AS id FROM ${rotation_cards}
      WHERE ${rotation_cards.id} = ${id}
      FOR UPDATE
    `)) as unknown as Array<{ id: number }>;
    if (lockedRows.length === 0) return { outcome: 'not_found' };

    // Guard, DELETE, and classification in one statement: every part of a
    // single statement shares one snapshot, and the row itself is pinned by
    // the lock above, so `deleted = false` always comes with the guard fact
    // that refused it. `is_highest` compares against a max that includes
    // this card's own row (locked, so it cannot vanish) — never NULL.
    const [guarded] = (await tx.execute(sql`
      WITH guard AS (
        SELECT
          ${rotation_cards.id} AS id,
          ${rotation_cards.number} = (
            SELECT max(sibling.number) FROM ${rotation_cards} AS sibling
            WHERE sibling.bin = ${rotation_cards.bin}
          ) AS is_highest,
          (
            SELECT count(*)::int FROM ${rotation}
            WHERE ${rotation.card_id} = ${rotation_cards.id} AND ${rotationActiveSql()}
          ) AS active_count
        FROM ${rotation_cards}
        WHERE ${rotation_cards.id} = ${id}
      ),
      deleted AS (
        DELETE FROM ${rotation_cards}
        USING guard
        WHERE ${rotation_cards.id} = guard.id AND guard.is_highest AND guard.active_count = 0
        RETURNING ${rotation_cards.id}
      )
      SELECT guard.is_highest AS is_highest,
             guard.active_count AS active_count,
             EXISTS (SELECT 1 FROM deleted) AS deleted
      FROM guard
    `)) as unknown as Array<{ is_highest: boolean; active_count: number; deleted: boolean }>;

    // Unreachable while the FOR UPDATE lock above holds the row in place;
    // kept so a future restructuring fails loudly instead of undefined-ing.
    if (!guarded) return { outcome: 'not_found' };

    if (guarded.deleted) return { outcome: 'deleted' };
    if (!guarded.is_highest) return { outcome: 'not_last_in_bin' };
    return { outcome: 'has_active_rows', activeCount: guarded.active_count };
  });
};

/**
 * Partial-update payload for `PATCH /library/rotation/:id` (BS#2113, widened
 * by BS#2410). Every field is optional — `updateRotation` only SETs keys that
 * are present, so a typo fix on `artist_name` can't wipe `record_label` or
 * reset `kill_date`. Covers exactly the seven columns the JSP editor's field
 * set maps onto a real `rotation` column (see the controller's
 * `ROTATION_NO_COLUMN_FIELDS` for the three that don't; `format` is one of
 * them — the wire field for the format is `format_id` here).
 *
 * `kill_date` additionally accepts a raw `SQL<unknown>` fragment — the sole
 * caller of that widened type is `killRotationInDB` below, whose no-date
 * default is `CURRENT_DATE` evaluated server-side. The public controller
 * surface only ever passes a plain ISO string or `null`.
 */
export type UpdateRotationRow = {
  artist_name?: string;
  album_title?: string;
  record_label?: string;
  add_date?: string;
  kill_date?: string | SQL<unknown> | null;
  format_id?: number | null;
  label_id?: number | null;
  // BS#2473: the within-bin move — `null` uncards the row. Not gated on
  // `album_id IS NULL` like the pre-catalog set below (same rule as
  // `pickAddRotationFields` at creation time).
  card_id?: number | null;
  // BS#2473: wholesale replacement, deleted and reinserted transactionally
  // with the row update. `undefined` leaves URLs untouched; `[]` clears them.
  urls?: string[];
};

/**
 * **Two lists, one invariant each — read this before widening either.**
 *
 * The `rotation` row's pre-catalog fields fall into two overlapping sets, and
 * BS#2410 kept them apart deliberately. Merging them, or repointing a consumer
 * from one to the other, breaks something in each direction:
 *
 *   - `ROTATION_SNAPSHOT_COLUMNS` — the denormalized **text** trio. Widening
 *     it to include the FKs would 400 every `format_id: 3` on the controller's
 *     string-validation loop ("must be a string"), and would re-arm the
 *     documented 22-second tier-3 LML cascade on every format-only edit by
 *     dragging `tracklist_lookup_attempted_at = null` and the LRU eviction
 *     along with it. Both of those consumers exist for artist/title text the
 *     LML lookup keys on; neither has anything to do with a format id.
 *   - `ROTATION_PRECATALOG_FIELDS` — the trio **plus** `format_id` and
 *     `label_id`. This is the set that may only be written while
 *     `album_id IS NULL`: once the row is linked the library release is the
 *     authority for all five, and a rotation-side copy invites exactly the
 *     drift `record_label` would. It drives the transactional,
 *     `album_id IS NULL`-guarded write below and the controller's linked-row
 *     409 (message builder + remedy map).
 *
 * Both are exported and each is the single declaration of its tuple. An
 * earlier revision declared the trio here and again in the controller as
 * `ROTATION_SNAPSHOT_FIELDS` — two lists governing one invariant, which is
 * precisely the drift this comment exists to prevent. Two lists governing
 * *two* invariants is the opposite situation, and is the point.
 */
export const ROTATION_SNAPSHOT_COLUMNS = ['artist_name', 'album_title', 'record_label'] as const;

/** See `ROTATION_SNAPSHOT_COLUMNS` above for why this is a second list rather than a widening. */
export const ROTATION_PRECATALOG_FIELDS = [
  ...ROTATION_SNAPSHOT_COLUMNS,
  'format_id',
  'label_id',
] as const satisfies readonly (keyof UpdateRotationRow)[];

/**
 * Outcome of a `PATCH /library/rotation/:id` write attempt (BS#2113).
 * `linked_conflict` carries the row's `album_id` as observed by the write
 * itself — not by an earlier read — so the controller's 409 names the
 * correct release even when the link happened concurrently with the
 * request (review finding 4).
 */
export type UpdateRotationOutcome =
  | { outcome: 'updated'; rotation: RotationRelease }
  | { outcome: 'not_found' }
  | { outcome: 'linked_conflict'; albumId: number };

/**
 * Sole writer of the seven in-scope `rotation` columns among the
 * `/library/rotation*` HTTP surfaces (BS#2113, widened by BS#2410): both
 * `PATCH /library/rotation/:id` (`updateRotation` controller handler) and
 * `PATCH /library/rotation` (`killRotation`, via `killRotationInDB` below)
 * delegate here rather than issuing their own UPDATE — the
 * `rotation_bin` divergence (two writers, one column, drifting SET clauses)
 * is the failure mode a shared writer forecloses.
 *
 * NOT the only writer of `rotation.kill_date` process-wide: a hand-run
 * `jobs/rotation-etl` sets it directly on conflict, keyed on
 * `legacy_rotation_id` rather than `id`. That is a deliberately separate
 * write path (a legacy-id-keyed, unscheduled ETL, not an HTTP edit surface)
 * — grep before assuming exclusivity.
 *
 * Two review findings folded into this one function rather than left as two
 * separate patches:
 *
 *   - **Finding 1 (stale tracklist-picker cache).** Editing any member of
 *     the snapshot trio changes the text `resolveRotationDiscogsReleaseViaLml`
 *     (the tier-3 tracklist-picker cascade) keys its cache on, so the same
 *     write NULLs `rotation.tracklist_lookup_attempted_at` in its own SET and
 *     evicts this `rotation_id` from both `rotationLmlPositiveCache` and
 *     `rotationLmlNegativeCache` once the transaction has committed.
 *
 *     Scope, stated precisely because an earlier revision of this comment
 *     overstated it: this clears **tier 3 only**. `resolveRotationPickerSource`
 *     returns at its `stored !== null` short-circuit — on
 *     `rotation.discogs_release_id`, or the `library_identity` fallback —
 *     *before* it consults either the stamp or these caches. So on a row
 *     already carrying a direct release id, correcting the free text does not
 *     change which release the picker serves, even though the text that id was
 *     derived from just changed. Clearing a machine-derived
 *     `discogs_release_id` on a snapshot edit is the real fix; it means
 *     reasoning about `discogs_release_id_source` (a trust-gated column —
 *     `md_verified` and `tubafrenzy_paste` must survive), so it is deliberately
 *     not done here. Tracked in BS#2214.
 *   - **Finding 4 (TOCTOU).** The pre-catalog set — the trio plus
 *     `format_id`/`label_id` since BS#2410, i.e. `ROTATION_PRECATALOG_FIELDS`
 *     — may only be set on an unlinked row (`album_id IS NULL`). `rotation`
 *     is a live link target — `jobs/legacy-linkage-resolve`'s recurring cron,
 *     or a concurrent `PATCH /library/rotation/:id/link` call, can link this
 *     exact row in the window between a caller's read and a naive write —
 *     so the precondition is asserted in the UPDATE's own WHERE, never
 *     trusted from an earlier SELECT. A zero-row result while one of those
 *     fields is present means "this row is linked as of right now", not
 *     "this row doesn't exist" or "the write silently no-opped". Mirrors the
 *     re-guarded-WHERE discipline in `linkRotationToAlbum` /
 *     `legacy-linkage-resolve`: a guarded write, then one more read — inside
 *     the same transaction — to tell "no such row" apart from "row changed
 *     under us" when the write matches nothing.
 */
export const updateRotation = async (
  rotation_id: number,
  updates: UpdateRotationRow,
  outerTx?: DbTransaction,
  precondition?: SQL
): Promise<UpdateRotationOutcome> => {
  const set: Record<string, unknown> = {};
  for (const key of [
    'artist_name',
    'album_title',
    'record_label',
    'add_date',
    'kill_date',
    'format_id',
    'label_id',
    'card_id',
  ] as const) {
    if (updates[key] !== undefined) set[key] = updates[key];
  }
  const touchesUrls = updates.urls !== undefined;
  // Drizzle's `mapUpdateSet` throws `No values to set` on an empty payload
  // before it generates any SQL. Refuse it here instead, so a future direct
  // caller gets a message naming this function rather than an opaque ORM
  // error. `touchesUrls` exempts the case — BS#2473's urls-only PATCH sets
  // no `rotation` column at all. Unreachable through either HTTP surface
  // otherwise: the controller 400s on an empty body and `killRotationInDB`
  // always supplies a `kill_date`.
  if (Object.keys(set).length === 0 && !touchesUrls) {
    throw new WxycError('updateRotation requires at least one column to set', 400);
  }

  // TWO booleans, deliberately — see `ROTATION_SNAPSHOT_COLUMNS` above. This
  // was one flag before BS#2410, and repointing that one flag at the wider
  // list (rather than splitting it) is the single most damaging mistake
  // available here: it would silently drag the `tracklist_lookup_attempted_at`
  // reset below onto every format-or-label-only edit, re-arming the 22-second
  // tier-3 LML cascade. That failure is invisible in every response — it shows
  // up only as latency — which is why the `format_id`-only regression test
  // exists (`library.service.updateRotation.test.ts`, and the integration
  // pin in `library.spec.js`).
  const touchesPrecatalog = ROTATION_PRECATALOG_FIELDS.some((key) => key in set);
  const touchesSnapshot = ROTATION_SNAPSHOT_COLUMNS.some((key) => key in set);
  // BS#2473: a non-null `card_id` must be proven to exist and to live in the
  // ROW'S OWN bin — reused via `resolveRotationCardId`, same as `addToRotation`.
  const touchesCardId = 'card_id' in set;

  // Only the pre-catalog / card / urls paths need a transaction. The plain
  // path — an `add_date` / `kill_date`-only edit, which is every
  // `PATCH /library/rotation` kill via `killRotationInDB` — is a single
  // statement, so wrapping it would turn one round trip into three
  // (BEGIN / UPDATE / COMMIT) and hold a pooled connection across all three
  // on a box that also serves the live flowsheet. That endpoint issued one
  // bare UPDATE before BS#2113; keep it that way.
  if (!touchesPrecatalog && !touchesCardId && !touchesUrls) {
    const [updated] = await (outerTx ?? db)
      .update(rotation)
      .set(set)
      .where(and(eq(rotation.id, rotation_id), precondition))
      .returning();
    // No guard beyond `id` in the WHERE — zero rows really does mean "no such
    // row", exactly as before this function returned a bare row.
    return updated ? { outcome: 'updated' as const, rotation: updated } : { outcome: 'not_found' as const };
  }

  // Gated on the TRIO, not on the pre-catalog set that opened the transaction.
  // The tier-3 picker keys its cache and this marker on
  // `(artist_name, album_title)`; a `format_id`/`label_id` edit changes
  // neither, so there is nothing stale to invalidate and nothing to re-ask
  // LML for.
  if (touchesSnapshot) {
    set.tracklist_lookup_attempted_at = null;
  }

  if (outerTx || precondition) {
    throw new Error('updateRotation: outerTx and precondition are for the single-statement kill path only');
  }

  const outcome = await db.transaction(async (tx): Promise<UpdateRotationOutcome> => {
    // A non-null `card_id` must be validated against the ROW'S OWN bin,
    // never a client-supplied one — PATCH carries no `rotation_bin` field.
    // `resolveRotationCardId` throws 404 (dangling card) or
    // `RotationCardBinMismatchError` (409, wrong bin); an explicit `null`
    // (uncard) skips validation entirely, same as `format_id`/`label_id`.
    //
    // `FOR UPDATE` on the bin read, defensive against the one live
    // re-binner left: a hand-run `jobs/rotation-etl`'s upsert sets
    // `rotation_bin` unconditionally on conflict, so a re-bin landing
    // between an unlocked read and the UPDATE below would file the row
    // cross-bin — the exact state `RotationCardBinMismatchError` exists to
    // prevent — behind a 200. The lock holds the bin still until this
    // transaction's write commits. (Linking never writes `rotation_bin`, so
    // it never races this read: `PATCH /library/rotation/:id/link` sets only
    // `album_id`, and `legacy-linkage-resolve` sets `album_id` and clears the
    // `artist_name`/`album_title`/`record_label` snapshot.)
    if (touchesCardId && set.card_id !== null) {
      const [current] = await tx
        .select({ rotation_bin: rotation.rotation_bin })
        .from(rotation)
        .where(eq(rotation.id, rotation_id))
        .for('update')
        .limit(1);
      if (!current) return { outcome: 'not_found' as const };
      await resolveRotationCardId(tx, current.rotation_bin, set.card_id as number);
    }

    const whereClause = touchesPrecatalog
      ? and(eq(rotation.id, rotation_id), isNull(rotation.album_id))
      : eq(rotation.id, rotation_id);

    // A urls-only PATCH sets no `rotation` column (`set` is empty) — lock
    // (`FOR UPDATE`) and re-read the row instead of running an empty UPDATE,
    // which Drizzle rejects before generating any SQL. The lock is what
    // serializes the delete-then-reinsert below against a concurrent
    // wholesale replacement of the same row's URLs: without it, two racing
    // urls-only PATCHes interleave as delete/delete/insert/insert and the
    // loser's INSERT collides on `rotation_urls_rotation_id_position_idx`
    // (23505 → opaque 500, edit silently lost). The non-empty-`set` arm gets
    // the same serialization for free — its UPDATE takes the row lock.
    const updated =
      Object.keys(set).length > 0
        ? (await tx.update(rotation).set(set).where(whereClause).returning())[0]
        : (await tx.select().from(rotation).where(whereClause).for('update').limit(1))[0];

    if (!updated) {
      if (!touchesPrecatalog) return { outcome: 'not_found' as const };
      // The guarded UPDATE matched nothing: either the row doesn't exist, or
      // a concurrent writer linked it since the caller last looked. One more
      // read, inside the same transaction, tells the two apart.
      const [current] = await tx
        .select({ album_id: rotation.album_id })
        .from(rotation)
        .where(eq(rotation.id, rotation_id))
        .limit(1);
      if (!current || current.album_id === null) {
        // Either genuinely gone, or (a second concurrent write unlinked it
        // again in the instant between our failed guarded UPDATE and this
        // read) not actually linked after all. Neither is a 409 the caller
        // can act on, so report not-found rather than fabricate an album id.
        return { outcome: 'not_found' as const };
      }
      return { outcome: 'linked_conflict' as const, albumId: current.album_id };
    }

    // Wholesale replacement (BS#2473) — delete-then-reinsert inside this
    // same transaction as the row update, so there is never a window where
    // the row has half its URLs. `position` is the array index.
    if (touchesUrls) {
      await tx.delete(rotation_urls).where(eq(rotation_urls.rotation_id, rotation_id));
      const urls = updates.urls as string[];
      if (urls.length > 0) {
        await tx.insert(rotation_urls).values(urls.map((url, position) => ({ rotation_id, url, position })));
      }
    }

    return { outcome: 'updated' as const, rotation: updated };
  });

  // Evict AFTER the commit, never inside it. Between an in-transaction evict
  // and the commit, a concurrent `/library/rotation/:id/tracks` read on its own
  // connection still sees the pre-commit text and can re-prime the very entry
  // this write just cleared — which would then outlive the commit for the full
  // TTL. Post-commit, any racing reader primes from the new text instead.
  //
  // `touchesSnapshot`, not `touchesPrecatalog`: same reasoning as the marker
  // reset above. Evicting on an FK-only edit would throw away a warm
  // resolution and re-pay the cascade for a write the cascade cannot see.
  if (touchesSnapshot && outcome.outcome === 'updated') {
    rotationLmlPositiveCache.delete(rotation_id);
    rotationLmlNegativeCache.delete(rotation_id);
  }
  return outcome;
};

/**
 * Explicit SELECT list for the published rotation surface — the shape
 * `GET /library/rotation/uncatalogued` (BS#2109), `GET /library/rotation/:id`
 * and `PATCH /library/rotation/:rotation_id/link` (BS#2410) all return.
 *
 * Deliberately a projection, not `select()`. `rotation` also carries
 * `legacy_rotation_id`, `legacy_library_release_id`, `discogs_release_id`,
 * `discogs_release_id_source`, `lml_identity_id`,
 * `tracklist_lookup_attempted_at` and
 * `discogs_release_id_resolve_attempted_at` — server-derived plumbing that
 * `getRotationFromDB`'s SELECT list does not publish either, and that
 * `tests/integration/library.spec.js` pins the rotation surface against
 * exposing flat. A bare `select()` would also auto-publish every column a
 * future migration adds, and WXYC/wxyc-shared#354 transcribes whatever this
 * returns into a published contract.
 *
 * **Columns only — `format_id`/`label_id`, never `format_name`** (BS#2410).
 * The `Pick<RotationRelease, …>` derivation below refuses a non-column by
 * design, and `toRotationRowSummary` is handed plain `.returning()` rows with
 * no join to source a display name from; dj-site resolves names client-side
 * through its existing `getFormats` query. Note the sibling list read
 * `getRotationFromDB` DOES join `format` and serve `format_name` — its
 * columns describe the linked *library release*, a different referent. See
 * `getRotationRowFromDB` for the full rule and why nothing here is COALESCEd.
 */
const UNCATALOGUED_ROTATION_PROJECTION = {
  id: rotation.id,
  album_id: rotation.album_id,
  rotation_bin: rotation.rotation_bin,
  add_date: rotation.add_date,
  kill_date: rotation.kill_date,
  artist_name: rotation.artist_name,
  album_title: rotation.album_title,
  record_label: rotation.record_label,
  format_id: rotation.format_id,
  label_id: rotation.label_id,
} as const;

/**
 * Derived from the projection rather than restating its key list, so adding a
 * column to `UNCATALOGUED_ROTATION_PROJECTION` without widening the type (or
 * the reverse) is a compile error instead of silent drift.
 */
export type UncataloguedRotationRow = Pick<RotationRelease, keyof typeof UNCATALOGUED_ROTATION_PROJECTION>;

/**
 * Project a full `rotation` row down to the published surface — the same ten
 * columns `UNCATALOGUED_ROTATION_PROJECTION` selects, so the rotation surface
 * has ONE published shape rather than one per endpoint.
 *
 * Applied by the CALLER, deliberately not inside `updateRotation`'s
 * `.returning()`. `killRotationInDB` delegates to that same writer and
 * unwraps `outcome.rotation` straight onto `PATCH /library/rotation`'s
 * response, so narrowing the writer would silently change a pre-existing
 * endpoint's wire shape as a side effect of adding a new one. That endpoint's
 * leak of the server-derived columns is real but is its own change, with its
 * own consumer check.
 */
export function toRotationRowSummary(row: RotationRelease): UncataloguedRotationRow {
  // Destructured explicitly rather than built via `Object.fromEntries(...) as
  // UncataloguedRotationRow`. That form type-checks through `fromEntries`'s
  // `{[k: string]: T}` return, so the `as` silences exactly the drift error
  // `UncataloguedRotationRow`'s own docblock promises: widen
  // `UNCATALOGUED_ROTATION_PROJECTION` without widening the type (or the
  // reverse) and the cast keeps compiling. Written out, either direction is a
  // compile error — which is the guarantee that was being advertised.
  const {
    id,
    album_id,
    rotation_bin,
    add_date,
    kill_date,
    artist_name,
    album_title,
    record_label,
    format_id,
    label_id,
  } = row;
  return {
    id,
    album_id,
    rotation_bin,
    add_date,
    kill_date,
    artist_name,
    album_title,
    record_label,
    format_id,
    label_id,
  };
}

/**
 * Ceiling on `?limit=` for the uncatalogued queue, and the default when the
 * caller omits it — so "omit `limit`" means "give me the largest page I could
 * have asked for", never "give me the whole table".
 *
 * The cap is deliberately not a per-endpoint concern. It lives on the query
 * because an unbounded default is a property of the read, not of one route:
 * the backlog is ~3.8k rows (≈700 KB of JSON) and this runs on a single-worker
 * 1 GB box that also serves the live flowsheet. It is also cheaper to set now
 * than later — `wxyc-shared#354` is about to transcribe this shape into the
 * published cross-repo contract, and narrowing "omit ⇒ everything" after a
 * client depends on it is a breaking change.
 */
export const UNCATALOGUED_ROTATION_MAX_LIMIT = 500;

/**
 * Optional window over the queue. `limit` defaults to the max above.
 *
 * `status` (BS#2504) borrows `GET /library/rotation`'s vocabulary and NOT its
 * default. There it defaults to `active`; here it defaults to `all`, because
 * this endpoint shipped unfiltered and dj-site's "Awaiting Cataloging" facet
 * reads it unparameterised — so an omitted `status` has to keep returning
 * today's rows in today's order.
 */
export type UncataloguedRotationPage = { limit?: number; offset?: number; status?: RotationStatus };

/**
 * Read-side query for `GET /library/rotation/uncatalogued` (BS#2109).
 *
 * The cataloging-backlog queue. Unlike `getRotationFromDB`, this is
 * deliberately:
 *
 *   - **NOT `DISTINCT ON`-collapsed.** Two physically distinct promos
 *     sharing an artist and title are two separate rows a librarian has to
 *     catalogue; `getRotationFromDB`'s dedup exists for its dropdown shape
 *     and would silently hide one of them here.
 *   - **Not `LEFT JOIN`ed to `library`/`artists`/`format`/`genres`.** Every
 *     row this predicate selects is unlinked by definition, so those joins
 *     would return NULL for every column on every row. Returns the raw
 *     `rotation` snapshot columns instead.
 *   - **Not restricted to active (`kill_date`) rows by default.** The queue
 *     is the full cataloging backlog (killed/historical releases still need
 *     cataloguing, or a record of never having been), not a live dropdown —
 *     which is why `status` below defaults to `all` where the dropdown's
 *     defaults to `active`. Narrowing is opt-in, never assumed.
 *
 * **A moved record's chain is one record (BS#3007).** The queue lists a chain's newest row only: a row that another
 * row names in `moved_from_rotation_id` was moved to another bin, and is left out for every `status` by a
 * `NOT EXISTS` probe (`rotationSuccessorSql`, indexed by `rotation_moved_from_rotation_id_idx`) beside `album_id IS NULL`.
 * Importing or linking the newest row links the older ones (`addAlbum`, `linkRotationToAlbum`), so they would
 * otherwise show here as duplicates of one record.
 *
 * **`album_id IS NULL` is the unlinked predicate.** An earlier draft
 * used `COALESCE(album_id, 0) = 0` on the belief that tubafrenzy writes a
 * `0` sentinel here. It does not: `rotation.album_id` carries
 * `rotation_album_id_library_id_fk → library.id`, `library.id` is a `serial`
 * starting at 1, so a stored `0` would violate the FK; the webhook writer
 * normalizes its raw upstream id with `rawLibraryId || null`
 * (`internal.route.ts`) before `resolveAlbumId`; and the seed clone holds
 * zero `album_id = 0` rows out of 21,625. The 0/NULL duality is real but
 * lives on `legacy_library_release_id`, a different column. `IS NULL` is
 * also sargable against `album_id_idx`, which `COALESCE(...)` was not.
 * `addRotation` (400 on `album_id: 0`) and `linkRotationToAlbum`
 * (`isNull(rotation.album_id)`) agree with this reading.
 *
 * **`status` (BS#2504) narrows the backlog and, for `killed`, reorders it.**
 * The killed half is the librarian's weekly worklist — the releases the music
 * director killed in the last week, which go into the "for library" bin to be
 * catalogued and stickered. A rotation release's add date is uncorrelated with
 * its kill date, so add-date order scatters those through the whole ~3.8k-row
 * cohort and the 500-row cap frequently leaves a promo added a year ago and
 * killed yesterday out of the response entirely. The client cannot repair
 * that: sorting the delivered page reorders the wrong 500 rows.
 *
 * `killed` therefore orders `kill_date DESC, id ASC`, matching `/wxycdb`'s
 * `RotationReleaseRepositoryImpl.findKilledUncataloged()`. `active` and `all`
 * keep the add-date order. `id` follows in both so the sort is total and
 * `offset` paging cannot skip or repeat a row.
 *
 * Two deliberate asymmetries with the `?status=` on `GET /library/rotation`:
 *
 *   - **The default is `all`, not `active`.** This endpoint shipped
 *     unfiltered; an omitted parameter must return exactly what it returned
 *     before, which is why every branch is `and(...)` over conditions that are
 *     always present, never one that may be `undefined`.
 *   - **`active` and `killed` do not partition.** `active` is the canonical
 *     `rotationActiveSql()` (`kill_date IS NULL OR kill_date > CURRENT_DATE`,
 *     the one spelling, BS#2479) while `killed` is "carries a kill_date", so a
 *     future-dated kill matches both — the same non-partition the sibling
 *     documents, reproduced rather than quietly diverged from.
 *
 * **Index note.** The unlinked predicate is still `album_id IS NULL` against
 * `album_id_idx`, with the moved-away probe an index lookup per candidate row; `kill_date` is unindexed, and so is `add_date`. So `killed`
 * sorts the same bounded cohort the existing add-date ordering already sorts,
 * on a different key — it does not widen the scan or introduce a sort the
 * query did not already pay for. (`CURRENT_DATE` is STABLE, not IMMUTABLE, so
 * a partial index on the active predicate is not available here either; see
 * the `rotation_card_id_full_idx` note in `schema.ts`.)
 */
export const getUncataloguedRotationFromDB = async (
  page: UncataloguedRotationPage = {}
): Promise<UncataloguedRotationRow[]> => {
  const { limit = UNCATALOGUED_ROTATION_MAX_LIMIT, offset, status = 'all' } = page;

  // A moved record's chain is one record (BS#3007): a row another row names in `moved_from_rotation_id` is not queued.
  const newestUnlinked = [isNull(rotation.album_id), notExists(rotationSuccessorSql())];
  const where =
    status === 'killed'
      ? and(...newestUnlinked, rotationKilledSql())
      : status === 'active'
        ? and(...newestUnlinked, rotationActiveSql())
        : and(...newestUnlinked);

  const windowed = db
    .select(UNCATALOGUED_ROTATION_PROJECTION)
    .from(rotation)
    .where(where)
    // `id` follows in both branches, written once, so the sort is total and
    // `offset` paging cannot skip or repeat a row.
    .orderBy(status === 'killed' ? desc(rotation.kill_date) : desc(rotation.add_date), asc(rotation.id))
    .limit(limit);

  return offset == null ? windowed : windowed.offset(offset);
};

/**
 * Read-side query for `GET /library/rotation/:id` (BS#2410) — the single-row
 * read the dj-site Import-to-Library screen renders its summary table from,
 * and the one its pre-submit staleness check re-reads (a populated `album_id`
 * means the row was catalogued while the operator had the form open).
 *
 * **Deliberately NOT filtered on `album_id IS NULL`.** The queue read above
 * is the backlog; this is the resource. Answering 404 for a linked row would
 * make "was this row linked while I was filling the form in?" indistinguishable
 * from "this row was deleted", which is precisely the question the staleness
 * check asks.
 *
 * **And deliberately NOT joined or COALESCEd**, unlike the sibling
 * `getRotationFromDB`, whose list rows read
 * `COALESCE(${library.label}, ${rotation.record_label}) AS record_label` and
 * publish `${library.label_id} AS label_id` from the `library` join one line
 * under it. On THIS endpoint every published column is the rotation row's
 * own: `format_id` and `label_id` are the pre-catalog fields captured at
 * rotation-add and retained after linking, never the linked release's. The
 * two endpoints therefore give the same key name two different referents on
 * purpose — blurring them here would hide exactly what the import screen
 * exists to catalog (an operator needs to see that a linked row's own
 * `format_id` is still NULL, not the format the library row happens to
 * carry). The rule is in the published contract on both endpoints
 * (wxyc-shared 1.51.0, `RotationRowSummary`), so it is a conformance
 * requirement rather than a preference; dj-site resolves display names
 * client-side from its existing `getFormats` query.
 */
export const getRotationRowFromDB = async (rotationId: number): Promise<UncataloguedRotationRow | undefined> => {
  const [row] = await db
    .select(UNCATALOGUED_ROTATION_PROJECTION)
    .from(rotation)
    .where(eq(rotation.id, rotationId))
    .limit(1);
  return row;
};

export type LinkRotationOutcome =
  /**
   * `flowsheetRowsLinked` is how many plays this link resolved (BS#2410): the
   * row's own and those of every older row of a moved record's chain it linked
   * (BS#3007). It exists for logging, and is deliberately absent from
   * every other variant rather than reported as `0` — no other outcome runs
   * the UPDATE, and a `0` there would read as "ran, matched nothing".
   */
  | { outcome: 'linked'; rotation: UncataloguedRotationRow; flowsheetRowsLinked: number }
  | { outcome: 'rotation_not_found' }
  | { outcome: 'already_linked' }
  | { outcome: 'moved' }
  | { outcome: 'album_not_found' };

/**
 * Links an uncatalogued rotation row to a library release (BS#2109's
 * `PATCH /library/rotation/:rotation_id/link` — the "Import to Library"
 * step of the tubafrenzy `/wxycdb` workflow).
 *
 * **Two writes, one transaction (BS#2410 / plan D7).** The rotation row's
 * `album_id`, then the flowsheet plays logged against it. A moved record's chain is one record (BS#3007): only the
 * chain's newest row links (a moved-away row answers `moved`), and linking it also links the chain's unlinked
 * older rows, whose plays are re-pointed with the row's own. The
 * second write is the JSP's third step, which Backend had dropped; its
 * predicates, why it is FK-keyed rather than text-matched, and the enrichment
 * carryover it accepts are all documented at the statement itself. The count of
 * plays it resolved comes back on the `linked` outcome for logging — the
 * controller keeps it off the wire.
 *
 * **Review round 3 finding 1: deliberately does NOT clear `artist_name` /
 * `album_title` / `record_label`.** The first revision cleared the trio in
 * the same transaction, matching `jobs/legacy-linkage-resolve` — reasoning
 * that display reads through the `library` join once linked, so stale free
 * text would never surface. True for `getRotationFromDB`
 * (`COALESCE(artists.artist_name, rotation.artist_name)` always prefers the
 * joined canonical value once `album_id` resolves; clearing the snapshot is
 * display-invisible there) but wrong for `resolveRotationPickerSource`'s
 * three-tier tracklist resolution: tier 1 (`rotation.discogs_release_id`)
 * and tier 2 (`library_identity.discogs_release_id` via the `album_id`
 * bridge, ~24% coverage) are both very likely still NULL immediately after a
 * link — `addToRotation`'s synchronous `library_identity` → `resolveIdentity`
 * hop only runs on `POST /library/rotation`, never here — and clearing the
 * snapshot also removed tier 3's only input:
 * `resolveRotationDiscogsReleaseViaLml(rotationId, artist_name, album_title)`
 * short-circuits on `if (!artistName || !albumTitle) return null`. The
 * picker ended up strictly worse than before the link, with no self-heal:
 * `jobs/rotation-release-id-backfill`'s candidate query requires
 * `artist_name IS NOT NULL AND album_title IS NOT NULL`, and
 * `jobs/rotation-lml-identity-backfill`'s requires
 * `discogs_release_id IS NOT NULL` — each needs what only the other could
 * have produced.
 *
 * Leaving the trio in place costs nothing display-side and re-opens both
 * self-heal paths: tier 3 keeps working immediately after the link, and
 * `rotation-release-id-backfill`'s 6-hourly cron (17 minutes past the hour,
 * every sixth hour, UTC) can now pick the row up
 * (its candidate query has no `album_id` predicate) and mint
 * `discogs_release_id`, which unblocks `rotation-lml-identity-backfill` in
 * turn. The alternative fix — replicate `addToRotation`'s synchronous
 * `library_identity` → `resolveIdentity` hop inside this transaction — was
 * rejected: it only helps the ~24% of albums `library_identity` already has
 * a resolved handle for, and it would add an LML round-trip inside a
 * librarian-facing, otherwise-instant endpoint's transaction for no benefit
 * on the other 76%.
 *
 * This produces the "`album_id` set AND snapshot set" shape — and, unlike an
 * earlier revision, it now simply persists. That earlier revision paired
 * this function with a rotation-webhook SET clause (since retired) that
 * nulled the trio out on the row's next `/wxycdb` edit; that CASE-based
 * gating was itself the bug (it starved both self-heal paths above of the
 * columns they need) and has been removed.
 * So the shape lasts until `jobs/rotation-release-id-backfill` mints a
 * `discogs_release_id` for the row (its candidate query has no `album_id`
 * predicate, so a linked row with a populated snapshot is picked up the same
 * as an unlinked one) — the self-heal path this function exists to keep
 * open by leaving the trio in place.
 *
 * The final UPDATE re-guards `album_id IS NULL` in its own WHERE (not just
 * the earlier SELECT) so a concurrent link between the check and the write
 * can't silently double-link the row — mirrors the `f.album_id IS NULL` /
 * `r.album_id IS NULL` re-check discipline in `legacy-linkage-resolve`.
 *
 * "Unlinked" is NULL and only NULL here, matching
 * `getUncataloguedRotationFromDB`'s read predicate and `addRotation`'s
 * rejection of `album_id: 0` — see that function's doc for why no `0`
 * sentinel exists on this column.
 *
 * **Review round 3 finding 4:** `.returning()` is projected through the same
 * `UNCATALOGUED_ROTATION_PROJECTION` the queue read uses, rather than a bare
 * `.returning()` — the raw row publishes the same seven server-derived
 * columns (`legacy_rotation_id`, `legacy_library_release_id`,
 * `discogs_release_id`, `discogs_release_id_source`, `lml_identity_id`, and
 * the two attempt-at markers) that projection exists to keep off the wire,
 * and `tests/integration/library.spec.js` pins the rotation surface against
 * exposing them. `addRotation`'s unprojected `.returning()` is pre-existing
 * and out of scope here — it publishes onto a freshly-inserted row this
 * client just supplied every field of, not a read of someone else's data.
 */
export const linkRotationToAlbum = async (
  rotationId: number,
  albumId: number,
  outerTx?: DbTransaction
): Promise<LinkRotationOutcome> => {
  const run = async (tx: DbTransaction): Promise<LinkRotationOutcome> => {
    const [albumRow] = await tx.select({ id: library.id }).from(library).where(eq(library.id, albumId)).limit(1);
    if (!albumRow) {
      return { outcome: 'album_not_found' as const };
    }

    // Locked first, and the successor read below is its own statement: under READ COMMITTED a move that commits while
    // this waits is invisible to a subquery in this statement's snapshot, but not to the next statement's.
    const [existingRotation] = await tx
      .select({ album_id: rotation.album_id })
      .from(rotation)
      .where(eq(rotation.id, rotationId))
      .for('update')
      .limit(1);
    if (!existingRotation) {
      return { outcome: 'rotation_not_found' as const };
    }
    if (existingRotation.album_id != null) {
      return { outcome: 'already_linked' as const };
    }
    // A moved-away row is not its chain's newest (BS#3007): refused, so the newest row stays linkable.
    const [successor] = await tx
      .select({ id: rotation.id })
      .from(rotation)
      .where(eq(rotation.moved_from_rotation_id, rotationId))
      .limit(1);
    if (successor) {
      return { outcome: 'moved' as const };
    }

    const [updated] = await tx
      .update(rotation)
      .set({ album_id: albumId })
      .where(and(eq(rotation.id, rotationId), isNull(rotation.album_id)))
      .returning(UNCATALOGUED_ROTATION_PROJECTION);

    if (!updated) {
      // Race: another request linked this row between the check above and
      // this UPDATE's own re-guarded WHERE.
      return { outcome: 'already_linked' as const };
    }

    // A moved record's chain is one record (BS#3007): the ancestors this row was moved from, reached through
    // `moved_from_rotation_id`, point at the same release. `UNION` ends a loop in the data, and the `album_id IS NULL`
    // re-guard leaves an ancestor already linked by old data alone.
    const linkedAncestors = (await tx.execute(sql`
      WITH RECURSIVE ancestors AS (
        SELECT moved_from_rotation_id AS id FROM ${rotation} WHERE id = ${rotationId}
        UNION
        SELECT r.moved_from_rotation_id FROM ${rotation} r JOIN ancestors a ON r.id = a.id
      )
      UPDATE ${rotation} SET album_id = ${albumId}
      WHERE id IN (SELECT id FROM ancestors WHERE id IS NOT NULL) AND album_id IS NULL
      RETURNING id
    `)) as unknown as Array<{ id: number }>;

    // BS#2410 / plan D7 — the JSP's third step, which Backend dropped.
    // tubafrenzy's `processImportToLibrary` retroactively pointed the rotation
    // row's already-logged plays at the new release
    // (`resolveLibraryReleaseForRotation`); this function set
    // `rotation.album_id` and stopped. The gap is not self-healing: the
    // scheduled repair `jobs/legacy-linkage-resolve` joins on legacy ids only,
    // and an import through this endpoint mints a `legacy_release_id` that no
    // flowsheet row references, so that cohort was invisible to it forever.
    //
    // FK-keyed only, and both conjuncts are load-bearing:
    //   - `rotation_id` is the whole match rule. A free-text play of the same
    //     promo carries none and keeps its snapshot-match display path
    //     deliberately — text matching here would repoint plays this rotation
    //     row never accounted for.
    //   - `album_id IS NULL` leaves a play that already resolved to some other
    //     release alone, the same anti-join discipline
    //     `legacy-linkage-resolve` uses.
    //
    // Inside the same transaction as the rotation UPDATE above, so a link is
    // all-or-nothing rather than a rotation row pointing at a release whose
    // plays were half-flipped. It is also reached on no other outcome: both
    // `already_linked` paths and the two not-found paths return above. The
    // race is the one worth naming — the winning request owns the linkage, so
    // flipping plays here would point them at the release THIS request failed
    // to attach.
    //
    // **Known carryover, accepted (plan D7; follow-up
    // WXYC/Backend-Service#2411) — a latency note, not a coverage gap.** The
    // flip moves rows across the `album_id IS NOT NULL` partition the
    // enrichment jobs key on, so a row carrying a terminal
    // `enriched_no_match` verdict lands in the linked cohort still carrying
    // it. Nothing strands it there. `jobs/flowsheet-no-match-recheck` (cron
    // `47 */6 * * *`, four runs a day) selects on `metadata_status`,
    // `entry_type`, `artist_name` and its own recheck TTL and nothing else —
    // `jobs/flowsheet-no-match-recheck/query.ts`'s `candidatePredicate` has
    // no `album_id` clause at all — and
    // `jobs/flowsheet-no-match-recheck/writer.ts`'s `writeMatch` branches on
    // `candidate.album_id !== null` into a dedicated linked arm that UPSERTs
    // `album_metadata`, which is where a linked row's metadata belongs. That
    // job was built to generalize the one-shot rescue drains "so no future
    // freeze cause needs its own one-shot ticket", and this is one of those
    // causes. So: no second sweeper for this cohort, and no open issue
    // premised on it having none.
    //
    // What is true is that the sweep is slow, and the number is worth
    // writing down. It is a bounded, TTL-gated drip over an OFFSET cursor:
    // `FLOWSHEET_NO_MATCH_RECHECK_BATCH_SIZE` rows per run (default 200) ×
    // four runs a day is 800 rows a day against the 137,340-row
    // `enriched_no_match` cohort BS#2218 measured on 2026-08-18, so one full
    // pass over that cohort is ~172 days. That is the ceiling rather than
    // the expectation, because a transient LML answer deliberately leaves
    // the attempt marker untouched and so consumes a slot without advancing
    // its row; `FLOWSHEET_NO_MATCH_RECHECK_TTL_DAYS` (default 14) is a floor
    // on the reattempt interval, not a promise of one. The rows this UPDATE
    // flips do better than that cohort average: BS#2218 drains
    // never-attempted rows newest-first (`id DESC`), and a play flipped here
    // was logged against a rotation row still waiting for its catalog entry,
    // so it carries a recent `id` and sorts near the head of that tier
    // rather than behind 22 years of history. At roughly two imports a week
    // the exposure is small either way; #2411 tracks whether closing it
    // faster than the drip does is worth the work.
    const linkedPlays = await tx
      .update(flowsheet)
      .set({ album_id: albumId })
      .where(
        and(
          // The plays logged while the record sat in an older bin follow the rows this transaction linked, so an
          // ancestor already linked to another release (by old data) keeps its plays.
          inArray(flowsheet.rotation_id, [rotationId, ...linkedAncestors.map((ancestor) => ancestor.id)]),
          isNull(flowsheet.album_id)
        )
      )
      .returning({ id: flowsheet.id });

    return { outcome: 'linked' as const, rotation: updated, flowsheetRowsLinked: linkedPlays.length };
  };
  return outerTx ? run(outerTx) : db.transaction(run);
};

export const killRotationInDB = async (
  rotationId: number,
  updatedKillDate?: string,
  outerTx?: DbTransaction,
  precondition?: SQL
) => {
  const outcome = await updateRotation(
    rotationId,
    { kill_date: updatedKillDate || sql`CURRENT_DATE` },
    outerTx,
    precondition
  );
  return outcome.outcome === 'updated' ? outcome.rotation : undefined;
};

// `tx` (BS#2474): threaded through by `POST /library/filings` and `addAlbum`
// (`POST /library`) so the insert lands in its caller's own transaction —
// the one that also resolved the label — rather than a bare autocommit write;
// see `DbTransaction`'s doc comment.
//
// `gateBasis` (BS#2807) is the review gate: required, and verified inside the
// transaction the insert runs in. Given no `tx`, this opens one, so the check
// and the insert are always atomic.
export const insertAlbum = async (newAlbum: NewAlbum, gateBasis: AlbumInsertGateBasis, tx?: DbTransaction) => {
  const run = async (t: DbTransaction) => {
    await assertGateBasis(t, gateBasis);
    const response = await t.insert(library).values(newAlbum).returning();
    return response[0];
  };
  return tx ? run(tx) : db.transaction(run);
};

/**
 * Look up the resolved Discogs release id for a library row by its
 * legacy id — the id the dj-site flowsheet picker carries (LML
 * `library.db.id` = BS `library.legacy_release_id`). JOINs `library`
 * to `library_identity` via that bridge in a single query.
 *
 * Returns null when any of these holds (the picker degrades to free-text):
 *   - legacy id doesn't map to a BS library row,
 *   - the row has no `library_identity` entry (not yet backfilled by BS#802), or
 *   - the identity row has no resolved `discogs_release_id`.
 *
 * Used by `/proxy/library/{id}/tracks` (E6-5 / BS#836) to compose against
 * LML's `/api/v1/discogs/release/{id}` for the tracklist.
 */
export async function getDiscogsReleaseIdByLegacyId(legacyId: number): Promise<number | null> {
  const rows = await db
    .select({ discogs_release_id: library_identity.discogs_release_id })
    .from(library)
    .innerJoin(library_identity, eq(library_identity.library_id, library.id))
    .where(eq(library.legacy_release_id, legacyId))
    .limit(1);
  return rows[0]?.discogs_release_id ?? null;
}

/**
 * Per-rotation_id LRU for the LML `POST /api/v1/lookup` fallback in
 * `resolveRotationPickerSource`. The dj-site picker is opened many times
 * per session against a handful of rotation rows; caching avoids restarting
 * the LML query for each open. Mirrors tubafrenzy's `RotationTracklistCache`
 * concept (process-local map keyed by rotation id), minus the warm-on-startup
 * pass.
 *
 * Two caches — positive (resolved release id) and negative (LML gave a
 * definitive no-match: a genuine answer with an untrusted `search_type`, or
 * empty results). lru-cache v11 constrains value types to non-nullable, so
 * the negative cache stores `true` and uses key presence as the signal.
 * Both share a 24 h TTL: a resolved Discogs release and "no Discogs release
 * for this artist+album" are both stable conditions that don't flip within
 * a day; deploys re-warm both via the `rotation-tracks-cache-warm` walker
 * (BS#1231); 24 h is a soft ceiling against drift, not a refresh interval.
 *
 * A degraded/timed-out LML response or a thrown error (BS#2731) writes
 * NEITHER cache (nor the persisted `tracklist_lookup_attempted_at` stamp
 * below) — UNLESS a trusted match was extracted from the reply anyway, in
 * which case it still populates the positive cache: a degraded/timeout reply
 * with no usable match says nothing about the catalog, but one that DOES
 * carry a usable match is real. See `resolveRotationDiscogsReleaseViaLml`'s
 * doc comment for why.
 *
 * (Distinct from `proxy.controller.ts`'s artwork/negativeCache pair, which
 * uses a 1 h positive TTL because artwork images can be re-uploaded but the
 * Discogs release ID for a given (artist, album) is effectively immutable.)
 */
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ROTATION_LML_LOOKUP_CACHE_MAX = 500;
const ROTATION_LML_LOOKUP_TTL_POSITIVE_MS = MS_PER_DAY;
const ROTATION_LML_LOOKUP_TTL_NEGATIVE_MS = MS_PER_DAY;
/**
 * How long a persisted `rotation.tracklist_lookup_attempted_at` stamp
 * suppresses re-asking LML. Negative outcomes here are "this artist+album
 * combo isn't resolvable to a Discogs release" — a stable condition that
 * rarely flips. 7 days lets a music-director typo correction self-heal
 * within a week without being so aggressive that we re-pay the 22 s cascade
 * cost on every deploy.
 */
const ROTATION_TRACKLIST_LOOKUP_NEGATIVE_WINDOW_MS = 7 * MS_PER_DAY;
// BS#1826 PR 2: `ROTATION_LML_LOOKUP_TIMEOUT_MS`, `LIBRARY_INTERACTIVE_LML_
// BUDGET_MS`, and `LIBRARY_SEARCH_LML_BUDGET_MS` retired — all three now
// come from the per-caller policy layer (`@wxyc/lml-client` `policy.ts`):
// `library-rotation-picker` is the BS#992 class-2 override (`ROTATION_PICKER_
// TIMEOUT_MS`/`ROTATION_PICKER_BUDGET_MS`, 10s/9000ms), `library-track-search`
// is class 2 (4000ms budget / 5000ms timeout), and `library-enrich-artwork`
// is the #1828 class-2 override (`LIBRARY_SEARCH_LML_BUDGET_MS` env name
// preserved as the override's env lever). See `docs/env-vars.md` for the
// retired-constant → class mapping.
//
// Per-call LML timeout for the picker's tier-3 lookup. 10 s matches
// tubafrenzy's `RELEASE_LOOKUP_TIMEOUT` (`LibrarySearchClient.java:64`),
// which is the parity bar we measure picker coverage against. Shorter
// timeouts cut off LML's cascade before the later strategies that find
// obscure college-rotation releases get to run.
//
// The 9000ms `budgetMs` header value is NOT the effective budget LML runs
// under. BS#1914 (`policy.ts`) corrected the model: LML clamps to
// `min(header − 200ms, LML_SEARCH_BUDGET_MS)`, and prod's default
// `LML_SEARCH_BUDGET_MS` is 4000ms — so this call site's effective budget is
// ~4000ms, the same order of magnitude as the BS#1186 cap this file used to
// warn had collapsed picker coverage to ~23%. BS#1983 tracks that this
// override predates the corrected model and is a live inconsistency, not
// fixed here. A cold lookup can still come back as a 200 LML itself marks
// `degraded`/`timeout` rather than a thrown error — the response shape
// `resolveRotationDiscogsReleaseViaLml` distinguishes from a genuine
// no-match (BS#2731) — though 30 days of telemetry show this is rare in
// practice (see that function's doc comment).

/**
 * Wire shape returned by `GET /library/rotation/:rotation_id/tracks`. The
 * dj-site rotation entry picker (`useGetRotationTracksQuery`) consumes this
 * directly — keep field names + types in lockstep with the dj-site
 * `RotationTrack` type in `lib/features/rotation/api.ts`. Re-exported from
 * `apps/backend/controllers/library.controller.ts` for the surface that
 * consumers reference today.
 */
export interface RotationTrack {
  position: string;
  title: string;
  duration: string | null;
  artists: string[];
}

/**
 * What `resolveRotationPickerSource` hands back to the picker controller.
 *
 * The controller short-circuits whenever `inlineTracklist !== null` and
 * returns it as the response. That covers both:
 *   - tier 3 Discogs hit with `extended=true` (LML returned the tracklist
 *     in the same response we asked for the release id), and
 *   - tier 3 MusicBrainz rescue (LML synthesized the result; `releaseId`
 *     is `null` because there's no Discogs release behind it — BS#1185).
 *
 * When `inlineTracklist === null` the controller calls `getRelease(releaseId)`
 * and projects its tracklist. That path is taken for tiers 1 and 2 (stored
 * id, no LML round-trip) and for tier-3 responses that LML couldn't extend
 * with a tracklist (e.g. extended-mode payload was suppressed upstream).
 */
export interface RotationPickerSource {
  releaseId: number | null;
  inlineTracklist: RotationTrack[] | null;
}

const rotationLmlPositiveCache = new LRUCache<number, RotationPickerSource>({
  max: ROTATION_LML_LOOKUP_CACHE_MAX,
  ttl: ROTATION_LML_LOOKUP_TTL_POSITIVE_MS,
  ttlAutopurge: true,
});

const rotationLmlNegativeCache = new LRUCache<number, true>({
  max: ROTATION_LML_LOOKUP_CACHE_MAX,
  ttl: ROTATION_LML_LOOKUP_TTL_NEGATIVE_MS,
  ttlAutopurge: true,
});

export function __resetRotationLmlLookupCacheForTests(): void {
  rotationLmlPositiveCache.clear();
  rotationLmlNegativeCache.clear();
}

/**
 * Current sizes of the rotation LML LRUs. Used by the rotation-tracks
 * cache-warm service (BS#998) to classify warm-pass outcomes per row
 * (positive-cache-hit vs negative-cache-hit) without coupling to LRU
 * internals. Underscored so it stays out of the public service surface —
 * production callers should not depend on cache shape.
 */
export function __rotationLmlCacheSizesForWarm(): { positive: number; negative: number } {
  return {
    positive: rotationLmlPositiveCache.size,
    negative: rotationLmlNegativeCache.size,
  };
}

/**
 * Resolve the source the rotation-tracks picker should render against, by
 * `rotation_id`. Returns either a `releaseId` the controller can hand to
 * `getRelease(id)`, an inline tracklist the controller can return as-is, or
 * `null` if every tier missed and the picker should degrade to free-text.
 *
 * Three-tier resolution to match tubafrenzy's `RotationTracklistCache` parity
 * (see BS#986):
 *
 *   1. `rotation.discogs_release_id` (direct) — mirrored from tubafrenzy
 *      `ROTATION_RELEASE.DISCOGS_RELEASE_ID` by `jobs/rotation-etl`. Populated
 *      via the rotation-add form's paste-URL prefill flow.
 *      → `{ releaseId, inlineTracklist: null }`
 *   2. `library_identity.discogs_release_id` via the `album_id` bridge
 *      (fallback) — written by `jobs/library-identity-consumer` (BS#802).
 *      → `{ releaseId, inlineTracklist: null }`
 *   3. LML `POST /api/v1/lookup` on `(rotation.artist_name, rotation.album_title)`
 *      with `extended=true` — the same `(artist, title)` lookup tubafrenzy's
 *      `RotationTracklistCache.fetchAndCache` uses, but extended to carry the
 *      tracklist inline. When LML returns a tracklist (Discogs hit OR
 *      MusicBrainz-rescued synth path on the BS#1185 sentinel + LML#427),
 *      the controller returns it directly; no follow-up `getRelease(id)`
 *      round-trip needed. Per-`rotation_id` LRU caches positive and negative
 *      outcomes.
 *      → `{ releaseId, inlineTracklist }`
 *
 * Returns null when all three tiers miss: rotation row doesn't exist; the
 * row has no `artist_name` or `album_title`; LML returns no results,
 * isn't configured, or fails. The picker degrades to free-text.
 *
 * Used by `/library/rotation/:rotation_id/tracks` (BS#940). Parallel to
 * `getDiscogsReleaseIdByLegacyId` (BS#836) which the catalog-search picker
 * uses via `legacy_release_id`.
 */
export async function resolveRotationPickerSource(rotationId: number): Promise<RotationPickerSource | null> {
  const rows = await db
    .select({
      direct: rotation.discogs_release_id,
      fallback: library_identity.discogs_release_id,
      artist_name: rotation.artist_name,
      album_title: rotation.album_title,
      tracklist_lookup_attempted_at: rotation.tracklist_lookup_attempted_at,
    })
    .from(rotation)
    .leftJoin(library_identity, eq(library_identity.library_id, rotation.album_id))
    .where(eq(rotation.id, rotationId))
    .limit(1);
  if (!rows[0]) return null;

  const stored = rows[0].direct ?? rows[0].fallback ?? null;
  if (stored !== null) return { releaseId: stored, inlineTracklist: null };

  // Persistent negative marker. The in-memory rotationLmlNegativeCache covers
  // within-process repeats; this column covers across-restart so the 28-row
  // "negative" set doesn't re-pay 22 s cascade exhaustion on every deploy.
  const attemptedAt = rows[0].tracklist_lookup_attempted_at;
  if (attemptedAt && Date.now() - attemptedAt.getTime() < ROTATION_TRACKLIST_LOOKUP_NEGATIVE_WINDOW_MS) {
    return null;
  }

  return resolveRotationDiscogsReleaseViaLml(rotationId, rows[0].artist_name, rows[0].album_title);
}

/**
 * Tier-3 of `resolveRotationPickerSource`. Asks LML to identify the
 * Discogs release for a rotation row's `(artist_name, album_title)` when
 * the direct column and `library_identity` fallback both miss. Mirrors
 * tubafrenzy's `RotationTracklistCache.fetchAndCache`, which calls
 * `LibrarySearchClient.searchDiscogsRelease` → `POST /api/v1/lookup`.
 *
 * Caches positive and (definitive) negative results per `rotation_id`, both
 * for 24 h — see the module doc above `rotationLmlPositiveCache`. No DB
 * cache-through here — tubafrenzy's MySQL column isn't a write target on
 * this path either, and a column-mix between paste-URL-prefilled and
 * LML-resolved values would muddy provenance.
 *
 * Bounded at 10 s per call (the `library-rotation-picker` class-2 policy
 * override, BS#1826) — fast-fail for the user-visible picker (BS#992). Its
 * `ROTATION_PICKER_BUDGET_MS` companion (`policy.ts`) clamps to an effective
 * ~4s budget under LML's corrected model (BS#1914; see the constant's own
 * doc comment above), so a cold Discogs lookup CAN come back as a 200 LML
 * itself marks `degraded` or `timeout` rather than as a thrown error — but
 * 30 days of Sentry telemetry show this is rare in practice for this caller
 * (0 degraded picker replies observed; the dominant miss shape is a
 * trust-rejected `search_type: 'alternative'`, ~90% of lookups). The defect
 * below is real but latent, not routine.
 *
 * A response only earns the 24 h/7-day cache above when LML genuinely
 * answered the question with no usable trusted match — `isTrustedLmlAlbumMatch`
 * below decides trust directly, so this call deliberately omits the
 * coordinator's `requireSearchType` gate. `enrichWithArtwork` now follows
 * the same pattern (BS#2757): a trusted match is extracted from the
 * response FIRST, independent of `degraded`/`timeout`, because a degraded
 * reply carries whatever state LML reached before it shed — any artwork or
 * direct match present in it is real whether or not the full pipeline ran.
 * Only when that extraction comes up empty does `degraded`/`timeout`
 * matter: such a reply says nothing about the catalog ("couldn't ask", not
 * "asked and missed"), so it's left exactly as retryable as a thrown error
 * (timeout, 5xx, a BS#1748 limiter shed, anything) — no cache write, no
 * stamp, picker degrades to free-text for that one request only (BS#2731).
 */
/**
 * Detect Various-Artists artist-name variants the picker should omit from
 * the LML lookup. Mirrors tubafrenzy's `LibrarySearchClient.isVariousArtistsName`
 * (`LibrarySearchClient.java:429`): passing "Various Artists" pollutes
 * LML's fuzzy matching and surfaces unrelated compilations instead of the
 * actual release. LML's /lookup orchestrator supports the album-only path.
 *
 * Also used by the daily example searches, to leave compilation filing names out.
 */
export function isVariousArtistsName(name: string): boolean {
  const trimmed = name.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  if (/^v[\s./]*a\.?$/.test(trimmed)) return true;
  if (trimmed === 'various') return true;
  if (/^various\s+art/.test(trimmed)) return true;
  if (/^var\.?\s+art/.test(trimmed)) return true;
  return false;
}

async function resolveRotationDiscogsReleaseViaLml(
  rotationId: number,
  artistName: string | null,
  albumTitle: string | null
): Promise<RotationPickerSource | null> {
  if (!artistName || !albumTitle) return null;
  if (!isLmlConfigured()) return null;

  const cachedPositive = rotationLmlPositiveCache.get(rotationId);
  if (cachedPositive !== undefined) return cachedPositive;
  if (rotationLmlNegativeCache.has(rotationId)) return null;

  const lookupArtist = isVariousArtistsName(artistName) ? undefined : artistName;

  let source: RotationPickerSource | null;
  try {
    // Deliberately NOT `requireSearchType: 'direct'` — this reads the raw
    // response and applies `isTrustedLmlAlbumMatch` itself below, the same
    // pattern `enrichWithArtwork` now follows (BS#2757).
    const response = await lmlLookupCoordinator.lookup(lookupArtist, albumTitle, undefined, {
      caller: 'library-rotation-picker',
    });

    const trusted = isTrustedLmlAlbumMatch(response);
    if (!trusted) {
      // BS#1351: non-direct `search_type` values surface candidates for the
      // wrong album (Yenbett → Tzenni). LML's `fetch_one` enforces the 80/80
      // album-title floor for `direct` matches, so this predicate is
      // sufficient — the picker falls through to free-text on rejection.
      source = null;
    } else {
      const artwork = response.results?.[0]?.artwork ?? null;
      // `release_id: 0` is LML's MusicBrainz-rescued synth sentinel
      // (orchestrator.py emits it when ARTIST_PLUS_ALBUM hits but Discogs
      // carries no artwork). Treat as "no Discogs id" so the controller
      // doesn't follow up with `/discogs/release/0`. The tracklist on the
      // synth result is still valid and is what the picker hands to the DJ.
      const rawReleaseId = artwork?.release_id ?? null;
      const releaseId = rawReleaseId !== null && rawReleaseId > 0 ? rawReleaseId : null;
      const inlineTracklist = projectInlineTracklist(artwork?.tracklist, artistName);
      source = releaseId !== null || inlineTracklist !== null ? { releaseId, inlineTracklist } : null;
    }

    // Only the negative branch is gated on degraded/timeout — a trusted
    // match extracted above is real and already sitting in `source`
    // regardless of this flag (BS#1890-style: a degraded reply packages
    // whatever state LML reached before it shed, so anything in it is real). A
    // `null` source from a degraded/timed-out reply says nothing about the
    // catalog ("couldn't ask", not "asked and missed") — leave it exactly as
    // retryable as a thrown error: no cache, no stamp.
    if (source === null && (response.degraded || response.timeout)) {
      return null;
    }
  } catch (err) {
    // Thrown — timeout, 5xx, a BS#1748 limiter shed, anything else: no
    // cache, no stamp, same as before BS#2731. The picker degrades to
    // free-text for this one request; the next request retries LML from
    // scratch.
    console.warn(
      '[library.service] LML /lookup for rotation_id=%d failed; degrading picker to free-text: %s',
      rotationId,
      (err as Error).message
    );
    return null;
  }

  if (source !== null) {
    rotationLmlPositiveCache.set(rotationId, source);
  } else {
    rotationLmlNegativeCache.set(rotationId, true);
    // Best-effort persistent stamp — the in-memory LRU is enough for the
    // current request; the column survives restarts. Failure logs and is
    // swallowed so the picker response isn't blocked on the write.
    void (async () => {
      try {
        await db
          .update(rotation)
          .set({ tracklist_lookup_attempted_at: sql`NOW()` })
          .where(eq(rotation.id, rotationId));
      } catch (err) {
        console.warn(
          '[library.service] failed to stamp rotation.tracklist_lookup_attempted_at for rotation_id=%d: %s',
          rotationId,
          (err as Error).message
        );
      }
    })();
  }

  return source;
}

/**
 * Project the LML tracklist shape onto the picker's wire shape. Shared
 * between the service's `extended=true` inline path (BS#1185 + LML#427)
 * and the controller's follow-up `getRelease(id)` path so the two surfaces
 * can't drift. Returns `null` (not `[]`) when the tracklist is absent so
 * the caller can distinguish "LML carried tracks" from "fall through to
 * the release fetch". `artistFallback` is rendered against any track whose
 * per-track `artists[]` is empty.
 */
export function projectInlineTracklist(
  tracklist: ReadonlyArray<DiscogsTrackItem> | null | undefined,
  artistFallback: string
): RotationTrack[] | null {
  if (!tracklist || tracklist.length === 0) return null;
  return tracklist.map((t) => ({
    position: t.position,
    title: t.title,
    duration: t.duration ?? null,
    artists: t.artists && t.artists.length > 0 ? Array.from(t.artists) : [artistFallback],
  }));
}

/**
 * Per-`release_id` LRU on the projected `RotationTrack[]` from LML's
 * `GET /api/v1/discogs/release/{id}`. Absorbs the dominant cost on the
 * rotation-tracks picker — the LML release-fetch endpoint takes 2-9 s on
 * Discogs cache miss vs. 78 ms warm.
 *
 * Positive TTL is long (24 h) because Discogs release tracklists are
 * effectively immutable. Negative TTL is short so a release that becomes
 * known to Discogs recovers quickly. In-flight map coalesces concurrent
 * dropdown opens on the same release so a cold-deploy burst pays the
 * cold-path once across DJs, not once per DJ.
 */
const RELEASE_TRACKLIST_CACHE_MAX = 500;
const RELEASE_TRACKLIST_TTL_POSITIVE_MS = MS_PER_DAY;
const RELEASE_TRACKLIST_TTL_NEGATIVE_MS = 10 * 60 * 1000;

const releaseTracklistPositiveCache = new LRUCache<number, RotationTrack[]>({
  max: RELEASE_TRACKLIST_CACHE_MAX,
  ttl: RELEASE_TRACKLIST_TTL_POSITIVE_MS,
  ttlAutopurge: true,
});

const releaseTracklistNegativeCache = new LRUCache<number, true>({
  max: RELEASE_TRACKLIST_CACHE_MAX,
  ttl: RELEASE_TRACKLIST_TTL_NEGATIVE_MS,
  ttlAutopurge: true,
});

const releaseTracklistInflight = new Map<number, Promise<RotationTrack[] | null>>();

export function __resetReleaseTracklistCacheForTests(): void {
  releaseTracklistPositiveCache.clear();
  releaseTracklistNegativeCache.clear();
  releaseTracklistInflight.clear();
}

/**
 * Sizes of the per-release-id tracklist LRUs. Used by the rotation-tracks
 * cache-warm service to classify post-`getRotationTracksFromRelease`
 * outcomes (positive vs negative) without coupling to LRU internals.
 * Parallel to `__rotationLmlCacheSizesForWarm`.
 */
export function __releaseTracklistCacheSizesForWarm(): { positive: number; negative: number } {
  return {
    positive: releaseTracklistPositiveCache.size,
    negative: releaseTracklistNegativeCache.size,
  };
}

/**
 * Fetch a Discogs release tracklist via LML and project it onto the
 * picker's `RotationTrack` wire shape. Cached per `release_id`.
 *
 * Returns:
 *   - `RotationTrack[]` — positive-cached projection.
 *   - `null` — LML returned 404; negative-cached. Controller maps to 200 + `[]`.
 *
 * Other LML errors (5xx, network, parse) bubble so transient upstream
 * failures surface rather than silently degrading the picker.
 */
export async function getRotationTracksFromRelease(releaseId: number): Promise<RotationTrack[] | null> {
  const cachedPositive = releaseTracklistPositiveCache.get(releaseId);
  if (cachedPositive !== undefined) return cachedPositive;
  if (releaseTracklistNegativeCache.has(releaseId)) return null;

  const inflight = releaseTracklistInflight.get(releaseId);
  if (inflight) return inflight;

  const pending = (async () => {
    let release: DiscogsReleaseMetadata;
    try {
      release = await getRelease(releaseId);
    } catch (err) {
      if (err instanceof LmlClientError && err.statusCode === 404) {
        releaseTracklistNegativeCache.set(releaseId, true);
        return null;
      }
      throw err;
    }
    const tracks = projectInlineTracklist(release.tracklist, release.artist) ?? [];
    releaseTracklistPositiveCache.set(releaseId, tracks);
    return tracks;
  })().finally(() => {
    releaseTracklistInflight.delete(releaseId);
  });
  releaseTracklistInflight.set(releaseId, pending);
  return pending;
}

/**
 * Discogs autopopulate prefill: the subset of `DiscogsReleaseMetadata` the
 * add-to-rotation bench prefills from a pasted Discogs release link.
 *
 * Deliberately an internal shape, NOT a wxyc-shared contract type — the
 * contract ticket owns the wire schema; this endpoint stays internal and
 * reuses `DiscogsReleaseMetadata`'s field semantics verbatim. `album_title`
 * and `label` mirror `AlbumCreateFields`; the rest are the artist name, the
 * release metadata (`year`, `genres`, `styles`, `artwork_url`), and the Discogs
 * identifiers (`discogs_*`) the bench carries onto the filing.
 *
 * `discogs_label_id` is the **Discogs** label id from LML, NOT a WXYC
 * `labels.id`. Never send it as `label_id` to a WXYC write endpoint: the field
 * was once named `label_id`, and the DJ site sent it to `POST /reviews/intake`,
 * which failed the `intake_items.label_id -> labels.id` FK in production
 * (BS#3577). A WXYC label id comes from the label picker, not from Discogs.
 */
export type DiscogsReleasePrefill = {
  discogs_release_id: number;
  discogs_master_id: number | null;
  artist_name: string;
  album_title: string;
  label: string | null;
  discogs_label_id: number | null;
  year: number | null;
  discogs_artist_id: number | null;
  genres: string[];
  styles: string[];
  artwork_url: string | null;
  /** Tracks on the release's tracklist; the release picker's preview shows it (BS#3793). */
  track_count: number;
};

/**
 * Count a Discogs tracklist's playable tracks, as LML sends the tracklist.
 *
 * - A heading row ('Side A') has an empty `position` on both of LML's paths
 *   (`discogs/service.py` builds `position=t.get("position", "")` from the
 *   API; `discogs/cache_service.py` reads `row["position"] or ""`), so it is
 *   not counted.
 * - An index track ('Suite' over its movements): on the cache path it is a
 *   row of its own followed by its sub-tracks as sibling rows
 *   (discogs-xml-converter#58), so a row whose next row extends its position
 *   with a separator or a lowercase letter ('2' then '2a', 'A1' then 'A1.1')
 *   is the index and not counted. On the API path LML drops `sub_tracks`, so
 *   the index counts once if it has a position.
 */
function countPlayableTracks(tracklist: { position: string }[]): number {
  return tracklist.filter(({ position }, i) => {
    if (position.trim() === '') {
      return false;
    }
    const next = tracklist[i + 1]?.position ?? '';
    return !(next.startsWith(position) && /^([.-]\w+|[a-z]+)$/.test(next.slice(position.length)));
  }).length;
}

/**
 * Resolve a Discogs release id to prefill fields via LML
 * (`GET /api/v1/discogs/release/{id}`).
 *
 * Returns `null` when LML reports Discogs has no such release (404), which the
 * controller maps to a named 404. Every other LML failure (timeout, 5xx,
 * unconfigured `LIBRARY_METADATA_URL`) bubbles as an `LmlClientError` so the
 * caller sees the upstream status — the operator asked to resolve a specific
 * link, so a hard upstream failure is surfaced rather than silently returning
 * an empty prefill. Mirrors `getRotationTracksFromRelease`'s 404-to-null,
 * everything-else-bubbles contract.
 */
export async function resolveDiscogsReleasePrefill(releaseId: number): Promise<DiscogsReleasePrefill | null> {
  let release: DiscogsReleaseMetadata;
  try {
    release = await getRelease(releaseId);
  } catch (err) {
    if (err instanceof LmlClientError && err.statusCode === 404) return null;
    throw err;
  }
  return {
    discogs_release_id: release.release_id,
    discogs_master_id: release.master_id ?? null,
    artist_name: release.artist,
    album_title: release.title,
    label: release.label ?? null,
    discogs_label_id: release.label_id ?? null,
    // Discogs encodes "year unknown" as 0; coerce to null so the bench does
    // not prefill a literal "0" year (mirrors `populateReleaseMetadata`).
    year: release.year || null,
    discogs_artist_id: release.artist_id ?? null,
    genres: release.genres ?? [],
    styles: release.styles ?? [],
    artwork_url: filterSpacerGif(release.artwork_url),
    track_count: countPlayableTracks(release.tracklist),
  };
}

// ============================================================================
// Compilation-track (CTA) write path — BS#1964 / Phase 3.5 `/wxycdb` cutover.
//
// `compilation_track_artist` (CTA) makes V/A per-track artists searchable, but
// today rows arrive only via the insert-only `jobs/library-etl` MySQL mirror.
// When `/wxycdb` goes dark that mirror stops; these functions back the api.yaml
// v1.28.0 CTA write path (WXYC/wxyc-shared#291) so compilations added afterward
// keep per-track artist search. The write is additive-only (the D6 decision —
// the insert-only residue is never reconciled here) and Discogs-agnostic (it
// carries only the durable free-text triple, so it survives the future
// `library_track` rename, BS#801). HTTP surface: `library.controller.ts`.
// ============================================================================

/** A stored CTA row, projected onto the api.yaml `CompilationTrack` shape. */
export interface CompilationTrackRow {
  id: number;
  artist_name: string;
  track_title: string | null;
  track_position: string | null;
}

/** A validated, write-ready CTA row (api.yaml `CompilationTrackInput`). */
export interface CompilationTrackInputRow {
  artist_name: string;
  track_title: string | null;
  track_position: string | null;
}

/** Outcome of an additive CTA write (api.yaml `CompilationTracksWriteResponse`). */
export interface CompilationTracksWriteResult {
  inserted: number;
  skipped: number;
  tracks: CompilationTrackRow[];
}

/**
 * Does a `library` row exist for this serial id? Cheap existence probe for the
 * CTA handlers' 404 gate. The CTA `{id}` path param is the serial `library.id`
 * (like `/library/:id` PATCH/missing/found), not the legacy id.
 */
export async function libraryRowExists(libraryId: number): Promise<boolean> {
  const rows = await db.select({ id: library.id }).from(library).where(eq(library.id, libraryId)).limit(1);
  return rows.length > 0;
}

/**
 * Serial-`library.id` twin of `getDiscogsReleaseIdByLegacyId` (BS#836). The CTA
 * suggestions read keys on the serial id the dj-site edit surface holds (what
 * `addAlbum` returns), so it reads `library_identity` directly by `library_id`
 * rather than bridging through `library.legacy_release_id`. Returns null when
 * the row has no `library_identity` entry or no resolved `discogs_release_id`.
 */
export async function getDiscogsReleaseIdByLibraryId(libraryId: number): Promise<number | null> {
  const rows = await db
    .select({ discogs_release_id: library_identity.discogs_release_id })
    .from(library_identity)
    .where(eq(library_identity.library_id, libraryId))
    .limit(1);
  return rows[0]?.discogs_release_id ?? null;
}

/** List a release's stored CTA rows, oldest first (stable insertion order). */
export async function getCompilationTracks(libraryId: number): Promise<CompilationTrackRow[]> {
  return db
    .select({
      id: compilation_track_artist.id,
      artist_name: compilation_track_artist.artist_name,
      track_title: compilation_track_artist.track_title,
      track_position: compilation_track_artist.track_position,
    })
    .from(compilation_track_artist)
    .where(eq(compilation_track_artist.library_id, libraryId))
    .orderBy(asc(compilation_track_artist.id));
}

/**
 * Additive CTA write. Every input row is inserted with an untargeted
 * `ON CONFLICT DO NOTHING`, which arbiters on *both* CTA unique indexes
 * (`cta_unique_idx` on `(library_id, artist_name, track_title)` and the
 * `cta_unique_null_track_idx` partial covering `track_title IS NULL`). A row
 * that duplicates one already stored — or one earlier in the same batch — is
 * absorbed by the conflict clause and never lands, so `RETURNING` yields
 * exactly the newly-inserted rows. `skipped` is therefore `input − inserted`,
 * and the identity `inserted + skipped == input.length` holds even when the
 * batch carries intra-request duplicates (api.yaml v1.28.0
 * `CompilationTracksWriteResponse` semantics). Existing rows are never mutated
 * — this path cannot replace or delete (the D6 boundary).
 */
export async function writeCompilationTracks(
  libraryId: number,
  inputs: CompilationTrackInputRow[]
): Promise<CompilationTracksWriteResult> {
  const values = inputs.map((t) => ({
    library_id: libraryId,
    artist_name: t.artist_name,
    track_title: t.track_title,
    track_position: t.track_position,
  }));
  const insertedRows = await db
    .insert(compilation_track_artist)
    .values(values)
    .onConflictDoNothing()
    .returning({ id: compilation_track_artist.id });
  const tracks = await getCompilationTracks(libraryId);
  return {
    inserted: insertedRows.length,
    skipped: inputs.length - insertedRows.length,
    tracks,
  };
}

/**
 * Autopopulate source for the CTA edit surface: resolve the Discogs release
 * linked to this library row and return its tracklist as write-ready
 * `CompilationTrackInput` rows — *without writing*. This is the only
 * Discogs-touching call in the CTA surface (a single `getRelease`, not the
 * per-track N-validation fan-out that timed out in BS#1117); the client
 * confirms/edits the rows and POSTs them back.
 *
 * Delegates the release fetch to `getRotationTracksFromRelease`, so the CTA
 * suggestions and rotation-tracks picker share one cached resolver: the
 * per-release LRU + in-flight coalescing means a repeated suggestions read (or
 * one racing a rotation-picker open on the same release) doesn't re-pay LML's
 * 2-9 s cold release fetch, and the single `projectInlineTracklist` projection
 * keeps the two surfaces from drifting. Each per-track artist credit flattens
 * onto CTA's single `artist_name` free-text field (empty per-track `artists[]`
 * falls back to the release-level artist — "Various" on a V/A comp — and
 * multi-artist credits join on `', '`).
 *
 * `discogs_release_id: null` + empty `tracks` encodes "no upstream release
 * resolved → manual entry". A `null` from `getRotationTracksFromRelease` (LML
 * 404 / absent tracklist) degrades the same way with the id echoed.
 */
export async function getCompilationTrackSuggestions(
  libraryId: number
): Promise<{ discogs_release_id: number | null; tracks: CompilationTrackInputRow[] }> {
  const releaseId = await getDiscogsReleaseIdByLibraryId(libraryId);
  if (releaseId === null) {
    return { discogs_release_id: null, tracks: [] };
  }

  const projected = (await getRotationTracksFromRelease(releaseId)) ?? [];
  const tracks: CompilationTrackInputRow[] = projected.map((t) => ({
    // `projectInlineTracklist` guarantees a non-empty `artists[]` (it seeds the
    // release-artist fallback), so the join is always a real credit.
    artist_name: t.artists.join(', '),
    track_title: t.title,
    track_position: t.position,
  }));
  return { discogs_release_id: releaseId, tracks };
}

export const updateOnStreaming = async (id: number, on_streaming: boolean | null) => {
  const response = await db.update(library).set({ on_streaming }).where(eq(library.id, id)).returning();
  return response[0];
};

/**
 * Cache the artwork URL for a library entry, but only when the row's current
 * `artwork_url` is NULL. The narrowing predicate makes this safe to call
 * concurrently with `jobs/library-artwork-url-backfill` (#637) and forecloses
 * a class of last-write-wins inconsistencies if a future LML response shape
 * ever diverges between the runtime and backfill code paths. Today both
 * writers source from the same `discogs-cache.release.artwork_url`, so the
 * clobber was benign — but the symmetry with the backfill's WHERE makes the
 * race contract honest. Returns the updated row when a write happened, or
 * `undefined` when the row was already populated; both callers (search-path
 * `enrichWithArtwork` and post-create cache-through in
 * `library.controller.ts`) ignore the return.
 */
export const updateArtworkUrl = async (id: number, artwork_url: string | null) => {
  const response = await db
    .update(library)
    .set({ artwork_url })
    .where(and(eq(library.id, id), isNull(library.artwork_url)))
    .returning();
  return response[0];
};

/**
 * Confidence heuristics derived from LML's `search_type` per the B-0
 * calibration (see issue #492). LML does not return per-result confidence,
 * so the link-time value stored on `library.canonical_entity_confidence` is
 * a coarse band kept around so future analyses can re-judge weak matches
 * once LML exposes a real signal.
 *
 * BS#1356: these bands are DESCRIPTIVE audit metadata, not a write gate.
 * The only auto-accept authority for a `LookupResponse` is the
 * `isTrustedLmlAlbumMatch` predicate (`@wxyc/lml-client`, `src/trust.ts`) —
 * every live write path (the coordinator's `applyTrustGate`, which every
 * `fireAndForgetCanonicalEntity` call goes through via
 * `requireSearchType: 'direct'`, BS#1355) sits behind that predicate before
 * `mapLookupToCanonicalEntity` below ever runs, so only `search_type ===
 * 'direct'` (band 0.9) reaches this table on any reachable path today. The
 * non-direct bands (0.3 / 0.5) stay for retroactive analysis and for
 * `flowsheet-linkage.service.ts`, which reads this same table but has had
 * **no production caller since PR #894** (the enrichment-worker superseded
 * its inline fire-and-forget wiring) — it is dormant, not load-bearing.
 * Do not treat a non-direct band as license to auto-persist; if
 * flowsheet-linkage is ever revived, route it through
 * `isTrustedLmlAlbumMatch` (or, for track-context callers, the reserved
 * `isTrustedLmlTrackContextMatch`) rather than reading this table directly.
 */
const SEARCH_TYPE_CONFIDENCE: Record<LookupResponse['search_type'], number | null> = {
  direct: 0.9,
  fallback: 0.5,
  alternative: 0.3,
  compilation: 0.3,
  song_as_artist: 0.3,
  none: null,
};

/**
 * Map an LML lookup response to a (canonical_entity_id, confidence) pair, or
 * null if the response carries nothing linkable. The id is namespaced by
 * source (`discogs:release:<id>`) — the column's contract is opaque text, but
 * a namespace keeps the door open for MusicBrainz / other resolvers later.
 */
export const mapLookupToCanonicalEntity = (response: LookupResponse): { id: string; confidence: number } | null => {
  const top = response.results?.[0];
  const releaseId = top?.artwork?.release_id;
  if (!releaseId) return null;
  const confidence = SEARCH_TYPE_CONFIDENCE[response.search_type];
  if (confidence === null || confidence === undefined) return null;
  return { id: `discogs:release:${releaseId}`, confidence };
};

/**
 * Persist a canonical-entity linkage on a library row. Stamps
 * `canonical_entity_resolved_at` with the current time so audits can tell
 * when the link was made and retry policies can age weak matches.
 */
export const updateCanonicalEntity = async (id: number, entityId: string, confidence: number) => {
  const response = await db
    .update(library)
    .set({
      canonical_entity_id: entityId,
      canonical_entity_confidence: confidence,
      canonical_entity_resolved_at: new Date(),
    })
    .where(eq(library.id, id))
    .returning();
  return response[0];
};

/**
 * How long a persisted `library.artwork_lookup_attempted_at` stamp suppresses
 * re-asking LML for a row's cover. The stamped condition is "LML responded and
 * there is no usable cover for this artist+album" — stable, since it turns on
 * Discogs coverage and on the accuracy of the catalog's own artist/title text,
 * neither of which churns daily. 7 days matches the sibling
 * `ROTATION_TRACKLIST_LOOKUP_NEGATIVE_WINDOW_MS` above and for the same reason:
 * it lets a music-director typo correction self-heal within a week without
 * re-paying the lookup on every search in the meantime.
 *
 * Deliberately a constant rather than an env knob, unlike the `*_TTL_DAYS`
 * siblings in `docs/env-vars.md`. Those all belong to cron jobs, where an
 * operator tunes the TTL against a run cadence they also control. This marker
 * has no job: it is stamped and re-read on the search path, so there is no
 * cadence to tune it against — the only other runtime-stamped marker in this
 * file is a plain constant too.
 */
const ARTWORK_LOOKUP_NEGATIVE_WINDOW_MS = 7 * MS_PER_DAY;

/**
 * Record that LML gave a definitive "no artwork" for a library row, so the next
 * search that returns it can skip the lookup instead of re-asking forever.
 *
 * Call this ONLY on a responded outcome — a trust-gate rejection or a match
 * carrying no usable cover. A transient failure (timeout, 5xx, network, a
 * BS#1748 limiter shed or open breaker) must never reach here; the lookup
 * coordinator re-throws those rather than returning `null`, which is what keeps
 * the two separable at the call site below.
 *
 * Narrowed by `artwork_url IS NULL` for the same reason `updateArtworkUrl` is
 * (BS#718): if another writer landed real artwork while this lookup was in
 * flight, the row is answered, and marking it "looked, found nothing" would be
 * a lie — harmless to the read path, which tests `artwork_url` first, but a
 * misleading audit record. Failure is logged and swallowed: the marker is an
 * optimization, and the caller is already off the response path.
 */
const stampArtworkLookupAttempt = async (id: number): Promise<void> => {
  try {
    await db
      .update(library)
      .set({ artwork_lookup_attempted_at: sql`NOW()` })
      .where(and(eq(library.id, id), isNull(library.artwork_url)));
  } catch (err) {
    console.warn(
      '[Library] failed to stamp library.artwork_lookup_attempted_at for library_id=%d: %s',
      id,
      (err as Error).message
    );
  }
};

/**
 * The subset of `ids` still inside the negative window — rows LML has already
 * definitively answered "no artwork" for recently enough that asking again would
 * buy nothing.
 *
 * One indexed read keyed on the primary key, rather than threading
 * `artwork_lookup_attempted_at` through every caller's row projection: the
 * marker's whole lifecycle then stays inside the function that owns it, and
 * neither `CATALOG_ROW_PROJECTION_COLUMNS` nor `LIBRARY_VIEW_PROJECTION` has to
 * carry a column no consumer puts on the wire.
 *
 * Fails open. A read error returns the empty set, which restores the
 * pre-marker behaviour (ask LML) rather than silently dropping enrichment — the
 * marker suppresses work, so losing it costs lookups, not correctness.
 */
const selectFreshArtworkNegatives = async (ids: number[]): Promise<Set<number>> => {
  if (ids.length === 0) return new Set();
  try {
    const rows = await db
      .select({ id: library.id })
      .from(library)
      .where(
        and(
          inArray(library.id, ids),
          gt(library.artwork_lookup_attempted_at, new Date(Date.now() - ARTWORK_LOOKUP_NEGATIVE_WINDOW_MS))
        )
      );
    return new Set(rows.map((r) => r.id));
  } catch (err) {
    console.warn('[Library] artwork negative-marker read failed; enriching unfiltered:', (err as Error).message);
    return new Set();
  }
};

/**
 * Enrich search results with artwork URLs from LML.
 *
 * Results that already have artwork cached return as-is. For uncached results,
 * fetches artwork from LML in parallel via Promise.allSettled and writes back
 * to the library table (cache-through). Gracefully degrades if LML is
 * unavailable or times out.
 *
 * BS#1828: the `searchForAlbum` controller calls this fire-and-forget — it is
 * never awaited on the response path — so the mutation of `row.artwork_url`
 * below only benefits *future* searches via the `updateArtworkUrl` write, not
 * the in-flight request.
 *
 * BS#2522: a row LML definitively cannot answer is stamped with
 * `artwork_lookup_attempted_at` and skipped for the next
 * `ARTWORK_LOOKUP_NEGATIVE_WINDOW_MS`, so the warm converges instead of re-asking
 * the same unresolvable releases on every search forever.
 *
 * `maxLookups` bounds how many LML calls one call may spend. It is applied
 * AFTER the negative filter, and that order is the point: applied before, a page
 * whose first rows are all permanently unresolvable would burn the entire budget
 * on them every single time and never reach the answerable rows behind them.
 * Callers on a shared limiter should set it (see `ARTWORK_WARM_MAX_ROWS`);
 * omitting it leaves the fan-out unbounded, which is only safe where the caller
 * already bounds its own result count.
 */
type ArtworkEnrichable = {
  id: number;
  artist_name: string;
  album_title: string;
  artwork_url: string | null | undefined;
};

export async function enrichWithArtwork<T extends ArtworkEnrichable>(
  results: T[],
  options: { maxLookups?: number } = {}
): Promise<T[]> {
  if (!isLmlConfigured()) return results;

  const uncached = results.filter((r) => r.artwork_url === null || r.artwork_url === undefined);
  if (uncached.length === 0) return results;

  const suppressed = await selectFreshArtworkNegatives(uncached.map((r) => r.id));
  const eligible = uncached.filter((r) => !suppressed.has(r.id));
  const budgeted = options.maxLookups === undefined ? eligible : eligible.slice(0, options.maxLookups);
  if (budgeted.length === 0) return results;

  const settlements = await Promise.allSettled(
    budgeted.map(async (row): Promise<void> => {
      // Deliberately NOT `requireSearchType: 'direct'`, though the trust
      // rule is unchanged and `isTrustedLmlAlbumMatch` below is the very
      // predicate that gate applies. The coordinator's gate collapses
      // "LML degraded" and "LML answered, and the match is untrusted"
      // into the same `null`, and only the second of those may be
      // stamped — so a caller that has to tell them apart must read the
      // response itself. Asking without the gate changes nothing else:
      // cache admission is independent of this gate (BS#2528 — a
      // response is cached raw, or withheld entirely per
      // `isCallerRelativeDegradation`, before any requireSearchType
      // gating ever runs).
      const lookupResult = await lmlLookupCoordinator.lookup(row.artist_name, row.album_title, undefined, {
        caller: 'library-enrich-artwork',
      });
      // Unreachable via this caller's overload (`requireSearchType` is
      // never passed, so the coordinator's return type is non-null) —
      // kept as defensive dead code.
      if (lookupResult === null) {
        return;
      }

      // Evaluate trust and extract artwork BEFORE looking at `degraded`
      // / `timeout`, mirroring the rotation picker
      // (`resolveRotationDiscogsReleaseViaLml`, BS#2731) and
      // `DiscogsProvider.search` (BS#1890). A degraded/timed-out reply
      // carries whatever `state` LML had accumulated at the moment it
      // shed — artwork is present only when the shed landed after
      // `fetch_artwork` ran, and when it's present it's real, since
      // `api.yaml` defines `degraded` as "trustworthy but incomplete",
      // not "says nothing about this release." So a trusted match with
      // a usable cover is persisted regardless of either flag.
      const trusted = isTrustedLmlAlbumMatch(lookupResult);
      const artworkUrl = trusted ? filterSpacerGif(lookupResult.results?.[0]?.artwork?.artwork_url) : null;
      if (artworkUrl) {
        row.artwork_url = artworkUrl;
        await updateArtworkUrl(row.id, artworkUrl);
        return;
      }

      // Nothing usable above. A degraded/timed-out reply with no usable
      // trusted cover leaves the row retryable rather than stamping it
      // as a confirmed miss — caller deadline, admission-control
      // pressure, or an upstream it couldn't reach. This caller's
      // `library-enrich-artwork` class carries a 2000 ms LML budget
      // (`policy.ts`'s `LIBRARY_ENRICH_ARTWORK_BUDGET_FALLBACK_MS`),
      // which makes `deadline_exceeded` LML's routine answer on a cold
      // Discogs cascade — exactly the hard-to-resolve rows the marker
      // exists for, so stamping here would poison the population it is
      // meant to serve. Known limit: this call site can't distinguish
      // "LML shed before `fetch_artwork` ran" from "`fetch_artwork` ran
      // and found nothing" — a degraded/timeout reply is conservatively
      // treated as "couldn't ask" either way, so both shapes stay
      // retryable rather than risk stamping a row LML never actually
      // checked. Client-side sheds never reach this line: the
      // coordinator re-throws those (BS#1748).
      if (lookupResult.degraded || lookupResult.timeout) {
        return;
      }

      // Below this point LML genuinely responded about this release
      // with nothing usable, so that is durable knowledge and gets
      // stamped: the match was untrusted, or it was trusted and
      // carried no usable cover. A transient failure throws past all
      // of this into the rejected settlement arm.
      await stampArtworkLookupAttempt(row.id);
    })
  );

  for (const settlement of settlements) {
    if (settlement.status === 'rejected') {
      console.warn('[Library] Artwork enrichment failed:', settlement.reason);
    }
  }

  return results;
}

/**
 * Projection that mirrors `library_artist_view` so the search functions can
 * read from `library` directly (with explicit joins) and still return the
 * shape consumers expect. Reading from `library` is what lets the planner
 * pick the trigram or tsvector index on the predicated column instead of
 * forcing the 5-way view JOIN to materialize first.
 *
 * The `satisfies` clause is the load-bearing part (BS#2231). Every consumer of
 * this projection ultimately hands `tsc` a `LibraryArtistViewEntry` through an
 * unchecked assertion — Drizzle can't type a raw `db.execute`, and the chained
 * builder's inferred row type is cast too — so nothing else relates the columns
 * actually selected to the fields the return type promises. Constraining the
 * projection to cover every key of that type moves the check to compile time:
 * adding a field to `LibraryArtistViewEntry` without projecting it here is now
 * a build error rather than a column that silently arrives `undefined` behind a
 * non-nullable declaration. `artist_id` (BS#2228) and the three `discogs_*`
 * columns (BS#2231) each reached production as exactly that.
 */
const LIBRARY_VIEW_PROJECTION = {
  id: library.id,
  code_letters: artists.code_letters,
  code_artist_number: genre_artist_crossreference.artist_genre_code,
  code_comp_letter: genre_artist_crossreference.code_comp_letter,
  code_number: library.code_number,
  // BS#2827: the release's volume letter, so the request-line call number can
  // tell the volumes of a multi-volume set apart.
  code_volume_letters: library.code_volume_letters,
  artist_name: artists.artist_name,
  alphabetical_name: artists.alphabetical_name,
  album_title: library.album_title,
  format_name: format.format_name,
  genre_name: genres.genre_name,
  // BS#2639: the id behind `genre_name`, and the only thing that tells two
  // shelves of one `artists` row apart -- artist 431 is a hip-hop act filed
  // `IS 1` and a rock band filed `IS 13`. Free: `LIBRARY_VIEW_JOINS_RAW`
  // already keys the `genre_artist_crossreference` join on this exact column,
  // so the row's `code_artist_number` above is the code IN this genre.
  // Without it a consumer can only send the artist id and gets whichever
  // membership sorts lowest (BS#2637).
  genre_id: library.genre_id,
  rotation_bin: rotation.rotation_bin,
  add_date: library.add_date,
  label: library.label,
  label_id: library.label_id,
  on_streaming: library.on_streaming,
  album_artist: library.album_artist,
  plays: library.plays,
  artwork_url: library.artwork_url,
  discogs_artist_id: artists.discogs_artist_id,
  musicbrainz_artist_id: artists.musicbrainz_artist_id,
  wikidata_qid: artists.wikidata_qid,
  spotify_artist_id: artists.spotify_artist_id,
  apple_music_artist_id: artists.apple_music_artist_id,
  bandcamp_id: artists.bandcamp_id,
  artist_id: library.artist_id,
  // BS#2128: the library row's surrogate key. `library` is INNER JOINed at
  // the top of this projection's join chain, so it's always populated here.
  legacy_release_id: library.legacy_release_id,
  // BS#1895 (Not-on-Discogs epic #1280 sub-issue 5): serialize the MD-set
  // flag onto every catalog read surface. `serializeLibraryArtistViewEntry`
  // renames these to camelCase at the wire boundary, matching the
  // deliberately-camelCase discogs* fields in wxyc-shared api.yaml's Album /
  // UpdateAlbumRequest schemas (BS#1281's write-path convention).
  discogs_unavailable: library.discogs_unavailable,
  discogs_unavailable_note: library.discogs_unavailable_note,
  last_discogs_recheck_at: library.last_discogs_recheck_at,
  // BS#2476: same CURRENT_DATE-filtered `rotation` LEFT JOIN as `rotation_bin`
  // (see `LIBRARY_VIEW_JOINS_RAW` / `libraryViewQuery`'s `rotation_cards` join
  // below) — non-null only while the row is actively rotating. `card_bin` is
  // the card's OWN bin, not `rotation.rotation_bin`: their equality is a
  // service-layer invariant (BS#2472), not a DB constraint, so reads carry
  // the card's own coordinate and let a mismatched row surface as a mismatch.
  card_id: rotation_cards.id,
  card_bin: rotation_cards.bin,
  card_number: rotation_cards.number,
  card_name: rotation_cards.name,
} as const satisfies Record<keyof LibraryArtistViewEntry, Column>;

/**
 * Raw SQL mirror of `libraryViewQuery()`'s join chain. Used when the
 * caller needs a query shape Drizzle's chained builder can't express — the
 * UNION ALL alias path emitted by `buildAliasHitsCte`, and the CTA arm's
 * windowed subquery, which prepends its own `compilation_track_artist` →
 * `library` join and then reuses these. Schema is named once here so a future
 * column change is a single edit.
 */
const LIBRARY_VIEW_JOINS_RAW = sql`
  INNER JOIN ${artists} ON ${artists.id} = ${library.artist_id}
  INNER JOIN ${format} ON ${format.id} = ${library.format_id}
  INNER JOIN ${genres} ON ${genres.id} = ${library.genre_id}
  INNER JOIN ${genre_artist_crossreference}
    ON ${genre_artist_crossreference.artist_id} = ${library.artist_id}
    AND ${genre_artist_crossreference.genre_id} = ${library.genre_id}
  LEFT JOIN ${rotation}
    ON ${rotation.album_id} = ${library.id}
    AND ${rotationActiveSql()}
  LEFT JOIN ${rotation_cards} ON ${rotation_cards.id} = ${rotation.card_id}
`;

/**
 * Raw SQL projection **derived from** `LIBRARY_VIEW_PROJECTION`, for the query
 * shapes Drizzle's chained builder can't express (the UNION ALL alias path, the
 * CTA arm's windowed subquery).
 *
 * Derived rather than hand-mirrored (BS#2231): this used to be a second copy of
 * the column list, kept in sync by hand, which is one more place for a column
 * to go missing than the `satisfies` above can see. Emitting it from the same
 * object means the compile-time completeness check covers the raw paths too.
 *
 * Exported for `tests/unit/services/library-cta-projection.test.ts`, which pins
 * that the CTA arm interpolates this constant instead of hand-rolling a list
 * again — the one link in the chain a future edit could undo without failing
 * the build.
 */
export const LIBRARY_VIEW_PROJECTION_RAW = rawProjection(LIBRARY_VIEW_PROJECTION);

/**
 * Build the `FROM library` query shape with the joins needed to project the
 * `LibraryArtistViewEntry` columns.
 *
 * It used to take a `withPlays` flag that added the `album_plays` materialized
 * view as a LEFT JOIN for the tsvector ranker. Every Both-mode tier now builds
 * its own raw SQL — it needs a subquery for the album-scoped limit, which the
 * chained builder cannot express — and joins `album_plays` there, so the flag
 * had exactly zero `true` call sites left and the branch was unreachable.
 */
function libraryViewQuery() {
  const base = db
    .select(LIBRARY_VIEW_PROJECTION)
    .from(library)
    .innerJoin(artists, eq(artists.id, library.artist_id))
    .innerJoin(format, eq(format.id, library.format_id))
    .innerJoin(genres, eq(genres.id, library.genre_id))
    .innerJoin(
      genre_artist_crossreference,
      and(
        eq(genre_artist_crossreference.artist_id, library.artist_id),
        eq(genre_artist_crossreference.genre_id, library.genre_id)
      )
    )
    .leftJoin(rotation, sql`${rotation.album_id} = ${library.id} AND ${rotationActiveSql()}`)
    .leftJoin(rotation_cards, eq(rotation_cards.id, rotation.card_id));
  return base;
}

/**
 * The four window/scoring columns the album-scoped limit needs in SQL and that
 * must never reach the wire.
 *
 * `serializeLibraryArtistViewEntry` composes transforms that SPREAD the row
 * (`withRotationCard` is `{ ...rest, card }`), so any extra key on the object
 * is emitted as a JSON field. `SELECT *` over the ranking subquery carries all
 * of these out, so they are stripped in JS rather than re-projected away in
 * SQL — re-projecting would mean writing the 33-column list a second time,
 * which is exactly the hand-mirroring `rawProjection` exists to prevent.
 *
 * `match_tier`, `exact_score` and `album_plays_count` are only projected by
 * the tsvector tier (BS#2725, BS#670) — the trigram and alias tiers rank on
 * their own scales and never emit them, hence optional rather than required.
 */
type AlbumRankHelperColumns = {
  album_score?: number | null;
  exact_score?: number | null;
  album_rank: number;
  match_tier?: number | null;
  album_plays_count?: number | null;
};

/**
 * Wrap a ranked inner SELECT so the caller's limit counts ALBUMS, not rows.
 *
 * `LIBRARY_VIEW_JOINS_RAW`'s `LEFT JOIN rotation` is one-to-many, so an album in
 * several active bins produces several rows. A plain `LIMIT n` over that counts
 * fan-out rows and lets one album occupy the whole page — on a production clone,
 * searching `Tanuki` returned the same album five times, because that release
 * holds nine active rotation rows.
 *
 * `inner` must project `album_rank` (a `DENSE_RANK` over the caller's ordering,
 * so one album's fan-out rows share a rank) and whatever column `outerOrderBy`
 * names. Callers own the ordering because each tier ranks differently — text
 * relevance, trigram similarity, or the alias tiering.
 */
function albumScopedQuery({ inner, limit, outerOrderBy }: { inner: SQL; limit: number; outerOrderBy: SQL }): SQL {
  return sql`
    SELECT * FROM (
      SELECT DISTINCT ON (id) * FROM (${inner}) AS ranked
      WHERE album_rank <= ${limit}
      ORDER BY id ASC, ${ROTATION_BIN_DEDUP_ORDINAL} ASC
    ) AS deduped
    ORDER BY ${outerOrderBy}
  `;
}

/**
 * The `timestamptz` columns in `LIBRARY_VIEW_PROJECTION`, which `db.execute`
 * returns as raw Postgres text rather than as `Date`.
 *
 * The chained builder these tiers replaced mapped them through
 * `PgTimestamp.mapFromDriverValue` (`new Date(value)`). `db.execute` returns
 * `client.unsafe(...)` unmapped, and the postgres-js driver installs a
 * transparent parser for OIDs 1184/1082/1114, so a raw query yields Postgres's
 * own rendering: `2004-03-14 08:14:52.156+00`. That is not RFC 3339 — space
 * separator, `+00` offset — so `res.json()` emits it verbatim instead of letting
 * `Date.prototype.toJSON` produce `2004-03-14T08:14:52.156Z`. `api.yaml`
 * declares `add_date` as `format: date-time`, and Swift's
 * `ISO8601DateFormatter`, Kotlin's `Instant.parse` and Safari's `new Date()`
 * all reject the raw form.
 *
 * `LibraryArtistViewEntry` declares both columns as `Date`, and the
 * `as unknown as` casts on these query results hide the mismatch from `tsc`.
 */
const LIBRARY_VIEW_TIMESTAMP_COLUMNS = ['add_date', 'last_discogs_recheck_at'] as const;

function toLibraryViewRow<T extends AlbumRankHelperColumns>(row: T): Omit<T, keyof AlbumRankHelperColumns> {
  const {
    album_score: _album_score,
    exact_score: _exact_score,
    album_rank: _album_rank,
    match_tier: _match_tier,
    album_plays_count: _album_plays_count,
    ...rest
  } = row;
  const normalized = rest as Record<string, unknown>;
  for (const column of LIBRARY_VIEW_TIMESTAMP_COLUMNS) {
    const value = normalized[column];
    if (typeof value === 'string') normalized[column] = new Date(value);
  }
  return rest;
}

/**
 * Tsvector + plays ranker for the dj-site Both-mode default. Reads
 * `library.search_doc` (the STORED generated tsvector from migration 0058:
 * artist name at weight A, album title at B and, since migration 0208 /
 * BS#3733, alternate artist name at C) against a last-token prefix `tsquery`
 * (`buildPrefixTsquery`, WXYC/Backend-Service#670) so multi-term queries get
 * AND-semantics and the token the DJ is still typing gets prefix behavior.
 *
 * Ranking is an explicit tier — not a `ts_rank * plays` product (BS#2725).
 * `plays` spans roughly 10x on the real catalog, wider than the typical
 * `ts_rank` separation between a good and a mediocre match, so multiplying
 * let a popular near-miss outrank an exact hit; `ts_rank` also goes nearly
 * constant under a prefix (`:*`) match, which would collapse a product-based
 * score to a pure popularity sort now that every query's last token is
 * prefixed. `match_tier` guarantees an exact whole-lexeme hit sorts above a
 * prefix-only one structurally; within a tier, `exact_score` (`ts_rank`
 * against `exactTsquery`) breaks the tie first, then `album_score` (bare
 * `ts_rank` against the prefixed `tsquery`), then `album_plays_count`.
 *
 * `exactTsquery` and `tsquery` are the two halves `buildPrefixTsquery`
 * derives from one tokenization: `tsquery` has `:*` on the last token and
 * drives the WHERE predicate and `album_score`; `exactTsquery` has no `:*`
 * anywhere and drives `match_tier`'s CASE *and* `exact_score`.
 *
 * `exact_score` exists because scoring on the prefixed `tsquery` alone
 * re-opens the #2709 rank-blindness inside a tier: a single-word query
 * prefixes its only token, and `'love':*` credits `loves`, `loved` and
 * `lovett` like the word itself. Measured on the 64,193-row clone, `love`
 * then ranked Gene Loves Jezebel, Loved Ones and Lyle Lovett #1-3; ordering
 * on `exact_score` first restores main's top six for `love` and `the velvet`
 * exactly. For a tier-1 row `exact_score` is 0 with one token and a `1e-20`
 * floor with two (PG 18.6); from three tokens the completed ones score
 * normally. `match_tier` sorts first, so it only orders rows within a tier. Before #670
 * the two tsqueries were the same object and every match was tier 2
 * — activating the tier is what this issue does.
 */
async function searchLibraryByTsvector(
  query: string,
  n: number,
  on_streaming?: boolean
): Promise<LibraryArtistViewEntry[]> {
  const built = buildPrefixTsquery(query);
  // `searchLibraryBothMode` already gates on `hasAlphanumeric(trimmed)`
  // before calling this, so `built` should never be null on that path — but
  // the contract belongs here, not borrowed from the caller's gate, so a
  // direct or future caller that skips the check still degrades safely to
  // "no tsvector rows, fall through to trigram" rather than reaching
  // `to_tsquery` with nothing to bind.
  if (!built) return [];
  const { tsquery, exactTsquery } = built;
  const tsvectorPredicate = sql`${library.search_doc} @@ ${tsquery}`;
  const streamingPredicate = on_streaming !== undefined ? eq(library.on_streaming, on_streaming) : undefined;
  const where = streamingPredicate ? and(tsvectorPredicate, streamingPredicate) : tsvectorPredicate;
  const albumScore = sql`ts_rank(${library.search_doc}, ${tsquery})`;
  const exactScore = sql`ts_rank(${library.search_doc}, ${exactTsquery})`;
  const matchTier = sql`CASE WHEN ${library.search_doc} @@ ${exactTsquery} THEN 2 ELSE 1 END`;
  const albumPlaysCount = sql`coalesce(${album_plays.plays}, 0)`;
  // Repeated verbatim in both the outer projection and the window below —
  // Postgres forbids output aliases in a window's ORDER BY, so `album_score`
  // etc. cannot be named there. Keep this order in sync with `outerOrderBy`:
  // if the window and the outer ORDER BY drift apart, `album_rank <= n`
  // selects a different album set than the outer ORDER BY presents.
  const rankOrdering = sql`${matchTier} DESC, ${exactScore} DESC, ${albumScore} DESC, ${albumPlaysCount} DESC, ${library.id} ASC`;

  // `n` counts ALBUMS, not rows. `LIBRARY_VIEW_JOINS_RAW`'s `LEFT JOIN rotation`
  // is one-to-many — an album in two active bins produces two rows — so the
  // chained `.limit(n)` this replaced counted fan-out rows and let one album eat
  // several slots. Measured on a production clone: 35 albums hold more than one
  // active rotation row and the maximum on a single album is 9, against a
  // default `n = 5`, so one album could fill an entire page by itself.
  //
  // `DENSE_RANK`, not `ROW_NUMBER`: the fan-out rows of one album must SHARE a
  // rank so `album_rank <= n` admits all of them together. The `id` in the
  // window's ORDER BY is load-bearing rather than cosmetic — ranking on `score`
  // alone gives tied scores the same dense rank, and `ts_rank` ties are the
  // common case (it scores by matching-lexeme count, so whole bands of the
  // catalog tie), which would admit far more than `n` albums.
  //
  // The outer ORDER BY repeats the window's ordering so the page is ordered the
  // same way the albums were selected. `DISTINCT ON (id)` then collapses each
  // album's fan-out rows to one, keeping the heaviest active bin via
  // ROTATION_BIN_DEDUP_ORDINAL.
  const rows = (await db.execute(
    albumScopedQuery({
      inner: sql`
        SELECT ${LIBRARY_VIEW_PROJECTION_RAW},
               ${albumScore} AS album_score,
               ${exactScore} AS exact_score,
               ${matchTier} AS match_tier,
               ${albumPlaysCount} AS album_plays_count,
               DENSE_RANK() OVER (ORDER BY ${rankOrdering}) AS album_rank
        FROM ${library}
        ${LIBRARY_VIEW_JOINS_RAW}
        LEFT JOIN ${album_plays} ON ${album_plays.album_id} = ${library.id}
        WHERE ${where}
      `,
      limit: n,
      outerOrderBy: sql`match_tier DESC, exact_score DESC, album_score DESC, album_plays_count DESC, id ASC`,
    })
  )) as unknown as Array<LibraryArtistViewEntry & AlbumRankHelperColumns>;

  return rows.map(toLibraryViewRow);
}

/**
 * The relevance ordering for a Both-mode query that can return alias rows,
 * named once. It is both the window's ranking (so the album-scoped limit
 * selects the same albums the page leads with) and the final page order. Every
 * term references a bare column the derived table exposes, so it is legal in
 * the window and in both outer scopes of `albumScopedQuery`.
 *
 * BS#2020: fuzzy alias-only rows are tiered LAST, ahead of the relevance
 * sort. Ranking both branches on one `GREATEST(...)` scale let a single
 * mid-scoring variant displace real matches wholesale — branch (b) INNER
 * JOINs on `artist_id`, so one hit admits an artist's entire discography at
 * that score, and nothing in the sort separated "matched the query text"
 * from "matched a fuzzy variant". `FALSE < TRUE` in Postgres, so ASC puts
 * the non-demoted rows first; `GREATEST` is untouched, so the strongest hit
 * still leads within each tier. Exact variants are exempt from the demotion
 * — see `buildFuzzyAliasTier` for why, and why the guard belongs in the
 * tier rather than in `GREATEST`.
 *
 * `GREATEST` deliberately keeps all three terms rather than collapsing to
 * `alias_max_sim` for branch (b). It is tempting to argue the branch-(b)
 * similarity is sub-threshold by construction (the rows are selected under
 * `(trigramPredicate) IS NOT TRUE`, which also admits NULL-`artist_name`
 * rows, whose artist-name similarity the predicate never constrained), but
 * that predicate reads `library.artist_name` while the projection emits
 * `artists.artist_name` — a denormalized pair that BS#1092's drift check
 * exists precisely because it can diverge. `GREATEST` stays correct either
 * way; a hand-collapsed form would not.
 *
 * `buildDirectMatchTieBreak` sits AFTER the score, not before it: at equal
 * relevance a row that matched the query text outranks one that matched a
 * variant. The guard above removed the only signal that distinguished them
 * once both reach 1.0, which would otherwise leave `id ASC` — catalog age —
 * to decide between an artist and a band that lists them as a member.
 *
 * `id ASC` breaks the remaining ties: every row of one artist shares an
 * identical `alias_max_sim`, so without it their order is whatever the plan
 * emits.
 */
function buildAliasRelevanceOrdering(query: string): SQL {
  return sql`${buildFuzzyAliasTier()}, GREATEST(
      similarity(artist_name, ${query}),
      similarity(album_title, ${query}),
      COALESCE(alias_max_sim, 0)
    ) DESC, ${buildDirectMatchTieBreak()}, id ASC`;
}

/** `AND library.on_streaming = …` when a streaming filter is set, else nothing. */
function streamingAndClause(on_streaming?: boolean): SQL {
  return on_streaming !== undefined ? sql`AND ${library.on_streaming} = ${on_streaming}` : sql``;
}

/**
 * Branch (b) of an alias-aware Both-mode query: the releases of every artist
 * the `alias_hits` CTE matched, minus the rows `excluded` already covers.
 *
 * `excluded IS NOT TRUE` is load-bearing rather than `NOT excluded`: a
 * predicate over a nullable column (`library.artist_name`) is NULL, not
 * FALSE, for a row it cannot judge, and plain `NOT` would drop that row from
 * both branches (BS#2031; same class as BS#1557).
 *
 * Shared by the stage-2 UNION ALL and the BS#3552 probe so the two cannot
 * drift on the join or the projection — the channel BS#2231 closed for the
 * catalog columns.
 */
function buildAliasOnlyBranch(excluded: SQL, on_streaming?: boolean): SQL {
  return sql`
    SELECT ${LIBRARY_VIEW_PROJECTION_RAW}${ALIAS_HITS_PROJECTION}
    FROM ${library}
    ${LIBRARY_VIEW_JOINS_RAW}
    INNER JOIN alias_hits ON alias_hits.artist_id = ${library.artist_id}
    WHERE ${excluded} IS NOT TRUE
    ${streamingAndClause(on_streaming)}
  `;
}

/**
 * Run an alias-aware Both-mode query: the `alias_hits` CTE, then the
 * album-scoped window over `derivedTable`, ranked by
 * {@link buildAliasRelevanceOrdering}, mapped to tagged rows.
 *
 * `derivedTable` is a parenthesized SELECT with a table alias. `DENSE_RANK`
 * sits in a layer ABOVE it rather than inside it: the ordering reads
 * `alias_max_sim`, which only exists once the CTE columns are projected, and
 * Postgres forbids expression-shaped ORDER BY directly on a UNION result.
 *
 * @param limit Albums, not rows (see `albumScopedQuery`).
 */
async function runAliasRankedQuery({
  query,
  minSimilarity,
  limit,
  derivedTable,
}: {
  query: string;
  minSimilarity: number;
  limit: number;
  derivedTable: SQL;
}): Promise<TaggedLibraryViewEntry[]> {
  const aliasOrdering = buildAliasRelevanceOrdering(query);
  const rows = (await db.execute(sql`
    ${buildAliasHitsCte(query, minSimilarity)}
    ${albumScopedQuery({
      inner: sql`SELECT *, DENSE_RANK() OVER (ORDER BY ${aliasOrdering}) AS album_rank FROM ${derivedTable}`,
      limit,
      outerOrderBy: aliasOrdering,
    })}
  `)) as unknown as (LibraryArtistViewEntry & AliasHitFields & AlbumRankHelperColumns)[];

  return rows.map(toLibraryViewRow).map(attachAliasHint);
}

/**
 * What the shared catalog matcher asks of a fallback search, in place of the request line's defaults. Its records are
 * chosen with their `album_plays` counts and `filter` applied ahead of the limit, and no alias rows are added: the
 * matcher has its own.
 *
 * `filter` is a predicate over `library` and the joined `rotation` row. `onLml` is told of each run of the LML step.
 */
export type CatalogFallback = { filter?: SQL; onLml?: (run: LmlFallbackRun) => void };

/**
 * One run of the LML track step. `rowCount` counts its rows before any caller's filter. `failed`: the lookup or its
 * catalog read threw, or LML did not give a full answer (shed, timed out, or degraded). A cached answer is never
 * `failed`.
 */
export type LmlFallbackRun = { rowCount: number; failed: boolean; cacheHit: boolean };

// Functions, so that nothing reads a table when the module loads.
const catalogPlays = () => sql`COALESCE(${album_plays.plays}, 0)`;
const catalogPlaysJoin = () => sql` LEFT JOIN ${album_plays} ON ${album_plays.album_id} = ${library.id}`;

// The closest-spelling guess compares the two names a record is filed under.
const spelledLike = (query: string) => sql`(${library.artist_name} % ${query} OR ${library.album_title} % ${query})`;
const spellingScore = (query: string) =>
  sql`GREATEST(similarity(${library.artist_name}, ${query}), similarity(${library.album_title}, ${query}))`;

/**
 * The records the closest-spelling step of {@link searchLibraryByTrigramBoth} returns for `query`, as
 * `(id, guess_rank)` rows with 1 for the closest spelling, at most `n` of them, for the shared matcher to read inside
 * its own statement when song matches and the guess share a page.
 *
 * It must pick the same ids in the same order as that step, but reads no view column: PostgreSQL plans it for every
 * search that could take a guess, and the view's joins cost the most to plan. The view's inner joins to the artist,
 * format and genre follow foreign keys, so leaving them out drops no record.
 *
 * @param filter What a record must meet, on `library` alone: the genre membership the view inner-joins, and the
 *   request's filters (see `recordFilter`).
 */
export function trigramGuessRanks(query: string, n: number, filter: SQL): SQL {
  const closestFirst = sql`score DESC, album_plays_count DESC, id ASC`;
  return sql`SELECT id, ROW_NUMBER() OVER (ORDER BY ${closestFirst})::int AS guess_rank
    FROM (
      SELECT ${library.id}, ${spellingScore(query)} AS score, ${catalogPlays()} AS album_plays_count
      FROM ${library}${catalogPlaysJoin()}
      WHERE ${spelledLike(query)} AND ${filter}
    ) AS spelled
    ORDER BY ${closestFirst}
    LIMIT ${n}`;
}

/**
 * The records `ids` names, as the shared matcher's fallback rows: `plays` from `album_plays`, in the order of `ids`.
 *
 * @param filter What a record and the `rotation` row it shows must meet (see {@link CatalogFallback}).
 */
export async function catalogRowsInOrder(ids: number[], filter?: SQL): Promise<TaggedLibraryViewEntry[]> {
  if (ids.length === 0) {
    return [];
  }
  const list = sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `
  );
  const listed = sql`${library.id} IN (${list})`;
  const rows = (await db.execute(
    albumScopedQuery({
      inner: sql`
        SELECT ${LIBRARY_VIEW_PROJECTION_RAW},
               ${catalogPlays()} AS album_plays_count,
               array_position(ARRAY[${list}]::int[], ${library.id}) AS album_rank
        FROM ${library}
        ${LIBRARY_VIEW_JOINS_RAW}${catalogPlaysJoin()}
        WHERE ${filter ? sql`${listed} AND ${filter}` : listed}
      `,
      limit: ids.length,
      outerOrderBy: sql`album_rank`,
    })
  )) as unknown as Array<TaggedLibraryViewEntry & AlbumRankHelperColumns>;

  return rows.map(
    (row) => ({ ...toLibraryViewRow(row), plays: row.album_plays_count as number }) as TaggedLibraryViewEntry
  );
}

/**
 * Trigram fallback for Both-mode: typos and weird casing that the prefix
 * tsquery won't match. Operates on the denormalized `library.artist_name`
 * (backfilled in A.2) so the predicate is single-table and reachable by the
 * per-column GIN trigram indexes.
 *
 * BS#670 narrowed what reaches here: the prefix tsquery now serves a
 * partially-typed LAST token, which used to fall through. What still arrives
 * is misspellings (`pikn floyd`), an incomplete earlier token (`stereola
 * transien` — only the last token is a prefix), and queries whose literal
 * words no row holds together, such as `cat or power` (ADR 0015).
 *
 * It is also the shared matcher's fuzzy step, which passes `catalog` (see {@link CatalogFallback}).
 */
export async function searchLibraryByTrigramBoth(
  query: string,
  n: number,
  on_streaming?: boolean,
  catalog?: CatalogFallback
): Promise<TaggedLibraryViewEntry[]> {
  const { enabled: aliasEnabled, minSimilarity: aliasMinSimilarity } = getCatalogSearchAliasConfig();

  if (catalog || !aliasEnabled) {
    // Moved off the chained builder so the limit can count albums rather than
    // rotation fan-out rows (see `albumScopedQuery`). The comment this replaced
    // warned that the chained shape was required to reach the per-column GIN
    // trigram indexes; that was worth checking rather than trusting, and it does
    // not hold for this conversion — the predicate is interpolated unchanged, so
    // the bind shape is preserved. Verified on a production clone: both shapes
    // plan an identical `BitmapOr` over `library_artist_name_trgm_idx` and
    // `title_trgm_idx` at the same costs and row counts.
    const trigramPredicate = spelledLike(query);
    const streamingPredicate = on_streaming !== undefined ? eq(library.on_streaming, on_streaming) : undefined;
    const matching = streamingPredicate ? and(trigramPredicate, streamingPredicate) : trigramPredicate;
    const where = catalog?.filter ? sql`${matching} AND ${catalog.filter}` : matching;
    const score = spellingScore(query);

    // The catalog breaks a tie by plays before id, and returns that count as `plays`.
    const plays = catalog ? sql`, ${catalogPlays()} AS album_plays_count` : sql``;
    const tieBreak = catalog ? sql`${catalogPlays()} DESC, ` : sql``;
    const rows = (await db.execute(
      albumScopedQuery({
        inner: sql`
          SELECT ${LIBRARY_VIEW_PROJECTION_RAW},
                 ${score} AS album_score${plays},
                 DENSE_RANK() OVER (ORDER BY ${score} DESC, ${tieBreak}${library.id} ASC) AS album_rank
          FROM ${library}
          ${LIBRARY_VIEW_JOINS_RAW}${catalog ? catalogPlaysJoin() : sql``}
          WHERE ${where}
        `,
        limit: n,
        outerOrderBy: catalog ? sql`album_score DESC, album_plays_count DESC, id ASC` : sql`album_score DESC, id ASC`,
      })
    )) as unknown as Array<TaggedLibraryViewEntry & AlbumRankHelperColumns>;

    return rows.map((row) =>
      catalog ? { ...toLibraryViewRow(row), plays: row.album_plays_count as number } : toLibraryViewRow(row)
    ) as TaggedLibraryViewEntry[];
  }

  // Alias-enabled path: ALT1 UNION ALL (BS#1318). The CTE runs the trigram
  // bitmap scan once over `artist_search_alias`; branch (a) is the
  // byte-identical alias-OFF trigram predicate against `library`, branch (b)
  // (`buildAliasOnlyBranch`) joins the CTE on `artist_id` and dedupes against
  // branch (a) via `(trigramPredicate) IS NOT TRUE`, which also sends a
  // NULL-`artist_name` row with a non-matching title to (b), where the alias
  // hit surfaces it (BS#2031).
  //
  // The trigram OR-predicate is evaluated twice — once positively in (a),
  // once as `IS NOT TRUE` in (b) — but each is bitmap-indexable on its own, so the
  // total cost is dominated by the substrate scan + LIMIT pushdown on the
  // outer LAV scan rather than the correlated LATERAL's per-row scan.
  //
  // The ordering, BS#2020's alias tier included, is `buildAliasRelevanceOrdering`.
  const trigramPredicate = sql`(${library.artist_name} % ${query} OR ${library.album_title} % ${query})`;
  return runAliasRankedQuery({
    query,
    minSimilarity: aliasMinSimilarity,
    limit: n,
    derivedTable: sql`(
      (
        SELECT ${LIBRARY_VIEW_PROJECTION_RAW}${ALIAS_HITS_PROJECTION_NULLS}
        FROM ${library}
        ${LIBRARY_VIEW_JOINS_RAW}
        WHERE ${trigramPredicate}
        ${streamingAndClause(on_streaming)}
      )
      UNION ALL
      (${buildAliasOnlyBranch(trigramPredicate, on_streaming)})
    ) alias_search`,
  });
}

/**
 * Alias-only probe that runs after a non-empty stage 1 on the catalog route
 * (BS#3552): the releases of every artist whose `artist_search_alias` variant
 * matches `query`, minus every release the tsvector tier itself matches.
 * `search_doc` indexes a release's own `artist_name`, `album_title` and
 * `alternate_artist_name` (BS#3733), not the alias variants of its artist, so
 * without this a surname query such as `Giddens` stops at Jerry Giddens and
 * never reaches the Carolina Chocolate Drops card filed as "Rhiannon
 * Giddens". A release whose own alternate name matches is a stage-1 row, so
 * the exclusion below keeps it out of the alias rows.
 *
 * It is the stage-2 query without branch (a), excluding on
 * `search_doc @@ tsquery` instead of the trigram predicate. That excludes
 * every stage-1 match, not only the ones that made stage 1's page, so a
 * direct match past the stage-1 cap never comes back tagged as an alias row.
 * The caller appends these rows after the stage-1 rows, which is what keeps
 * BS#2020 structural.
 *
 * @param query The trimmed query, already gated on `hasAlphanumeric` and a
 *   length of at least 2 by the caller.
 * @param limit Albums to return: the room stage 1 left on the page, or the
 *   BS#3578 reserve when that is larger.
 * @param minSimilarity The BS#2018 floor, read once by the caller.
 * @returns Rows tagged with `matched_via_alias`, best match first.
 */
async function searchLibraryAliasHitsAfterTsvector(
  query: string,
  limit: number,
  minSimilarity: number,
  on_streaming?: boolean
): Promise<TaggedLibraryViewEntry[]> {
  // Stage 1 returned rows, so this query has a tsquery; the guard is for
  // the type, and for any caller that reaches here some other way.
  const built = buildPrefixTsquery(query);
  if (!built) {
    return [];
  }
  const stage1Match = sql`(${library.search_doc} @@ ${built.tsquery})`;
  return runAliasRankedQuery({
    query,
    minSimilarity,
    limit,
    derivedTable: sql`(${buildAliasOnlyBranch(stage1Match, on_streaming)}) alias_only`,
  });
}

/**
 * One album in this many on a Both-mode page is held for alias-only hits
 * after a stage-1 tsvector hit (BS#3578): `floor(n / 10)`, so 5 of dj-site's
 * 50. A divisor rather than a 0.1 fraction so `Math.floor` never sees a
 * float that lands a hair under a whole number. A page under 10 reserves
 * nothing. Why the reserve exists, and how the page is trimmed to make room
 * for it: `searchLibraryBothMode`.
 */
const ALIAS_RESERVE_PAGE_DIVISOR = 10;

/**
 * Catalog-track-search cascade: CTA (Track 1) → LML `/lookup` (Track 2),
 * each layer gated by its own `CATALOG_TRACK_SEARCH_*` feature flag.
 *
 * Shared by `searchLibraryBothMode` (the `/library/` route) and
 * `library-search.service.ts::runCascade` (the `/library/query` route) so
 * the two callers can't drift on flag gating, layer order, or future
 * per-layer concerns (telemetry, error isolation, cost guards).
 *
 * Returns raw `TaggedLibraryViewEntry[]`; callers handle their own
 * post-cascade projection (the catalog read-path applies
 * `serializeLibraryArtistViewEntry`; the query endpoint projects to
 * `AlbumSearchResultRow` and re-applies enum filters in-memory).
 */
export async function runCatalogTrackSearchCascade(
  query: string,
  limit: number,
  on_streaming?: boolean,
  catalog?: CatalogFallback
): Promise<TaggedLibraryViewEntry[]> {
  const flags = getCatalogTrackSearchConfig();
  if (!flags.ctaEnabled && !flags.discogsEnabled) return [];

  if (flags.ctaEnabled) {
    const ctaResults = await searchLibraryByCTARaw(query, limit, on_streaming, catalog);
    if (ctaResults.length > 0) return ctaResults;
  }
  if (flags.discogsEnabled) {
    const trackResults = await searchLibraryByTrackRaw(query, limit, catalog?.onLml);
    // BS#1885: `searchLibraryByTrackRaw` (unlike `searchLibraryByCTARaw`) does
    // not honor `on_streaming`, so scope its rows here — at the shared cascade
    // boundary — rather than only in the `/library/query` caller. Both-mode
    // (`GET /library/?on_streaming=…`) has no in-memory re-filter of its own,
    // so without this a streaming-scoped request could receive a Track 2 row
    // of the wrong streaming status. `on_streaming === undefined` (no filter)
    // and `null` rows under an active filter mirror the `/library/query`
    // predicate in `library-search.service.ts::runCascade`.
    const scoped =
      on_streaming === undefined ? trackResults : trackResults.filter((row) => row.on_streaming === on_streaming);
    if (scoped.length > 0) return scoped;
  }
  return [];
}

/**
 * Run the Both-mode search cascade: tsvector → trigram → CTA → LML `/lookup`.
 *
 * Stages 1-2 (tsvector, trigram) read `library` directly via the per-column
 * GIN indexes. Stages 3-4 (CTA, LML) are the catalog-track-search cascade,
 * shared with `library-search.service.ts::runCascade` via
 * {@link runCatalogTrackSearchCascade}.
 *
 * Tsvector / trigram return plain `LibraryArtistViewEntry` rows; CTA / LML
 * return the same shape with a `matched_via` field tagging the fallback
 * source. The catalog read-path serializes the union via
 * `serializeLibraryArtistViewEntry`, so `matched_via` rides through to the
 * wire unchanged.
 *
 * With both catalog-track-search flags off, stages 3-4 return `[]`, so the
 * cascade ends at the trigram tier, as it did before BS#972.
 *
 * With `appendAliasHits` set and `CATALOG_SEARCH_ALIAS_ENABLED` on, a non-empty
 * stage 1 no longer returns alone: the alias-only probe
 * ({@link searchLibraryAliasHitsAfterTsvector}) adds alias albums after every
 * stage-1 row (BS#3552). It asks for the room stage 1 left on the page, or
 * for the reserve of `floor(n / 10)` albums
 * ({@link ALIAS_RESERVE_PAGE_DIVISOR}) when that is larger, so a full page
 * still gets some (BS#3578). With `k` alias albums back, the page keeps the
 * top `min(stage-1 albums, n - k)` stage-1 albums in stage-1 order, then the
 * `k` alias albums, trimmed by album id so no album loses its fan-out rows.
 * The reserve exists because this surface has no pagination: an alias match
 * the probe skips is lost, not demoted. BS#2020 still holds, because alias
 * rows always come after every kept stage-1 row, and only the weakest
 * stage-1 albums give way, only when stage 1 left less room than the
 * reserve, and only as many as the alias albums need. The page never holds
 * more than `n` albums.
 *
 * Stage 1 is returned untouched when the flag is off, the option is unset,
 * the probe finds nothing, or the page is under 10 albums and already full.
 * The stage-1 → stage-2 → cascade short-circuit is otherwise unchanged
 * (BS#1885): a stage-1 hit still skips stage 2 and the cascade.
 *
 * Only the catalog route (`fuzzySearchLibrary`, `GET /library/`) passes the
 * option. The request-line `searchLibrary` does not: every request-line
 * strategy keeps only rows whose artist starts with the parsed artist
 * (`filterResultsByArtist`, or `trackOnCompilation`'s inline filter, which
 * also keeps compilation rows), so appended alias rows would cost one more
 * query per strategy call and never be kept. `GET /library/search?query=`
 * shares that path; no DJ-facing client calls it (BS#3552 checked dj-site and
 * both DJ apps, which use `GET /library/`).
 *
 * @param query Raw query text; trimmed here.
 * @param n Maximum albums returned.
 * @param on_streaming Optional streaming-availability filter, applied by every
 *   stage.
 * @param options.appendAliasHits Append alias-only rows after a stage-1 hit.
 */
async function searchLibraryBothMode(
  query: string,
  n: number,
  on_streaming?: boolean,
  { appendAliasHits = false }: { appendAliasHits?: boolean } = {}
): Promise<TaggedLibraryViewEntry[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0 || !hasAlphanumeric(trimmed)) return [];

  const tsvectorResults = await searchLibraryByTsvector(trimmed, n, on_streaming);
  if (tsvectorResults.length > 0) {
    const { enabled: aliasEnabled, minSimilarity: aliasMinSimilarity } = getCatalogSearchAliasConfig();
    // `n` counts ALBUMS, not rows (see `albumScopedQuery`), so the room left
    // is measured in distinct ids. Today `albumScopedQuery`'s `DISTINCT ON
    // (id)` hands back one row per album and the two counts agree; counting
    // ids keeps the probe's room right if a tier ever returns an album's
    // rotation fan-out rows, rather than borrowing that invariant.
    const stage1Ids = new Set(tsvectorResults.map((r) => r.id));
    const room = n - stage1Ids.size;
    // BS#3578: ask for the reserve even when stage 1 left less room than it.
    // With neither room nor a reserve (a full page under 10), the probe could
    // only add albums past `n`, so skip the query. A non-finite `n` skips it
    // too: there is no page size to reserve from. `n` is a real number here:
    // `GET /library/` parses it in the controller (BS#3587).
    // `trimmed.length >= 2` mirrors stage 2's own gate below.
    const probeLimit = Math.max(room, Math.floor(n / ALIAS_RESERVE_PAGE_DIVISOR));
    if (!appendAliasHits || !aliasEnabled || !Number.isFinite(n) || probeLimit <= 0 || trimmed.length < 2) {
      return tsvectorResults;
    }
    // The probe's SQL already excludes every stage-1 match; dedupe by id
    // anyway so a future change to either predicate cannot show one release
    // twice.
    const aliasRows = (
      await searchLibraryAliasHitsAfterTsvector(trimmed, probeLimit, aliasMinSimilarity, on_streaming)
    ).filter((r) => !stage1Ids.has(r.id));
    // Only the weakest stage-1 albums give way, and only as many as the alias
    // albums need beyond the room; the rest keep stage-1 order. Both sides
    // are counted and trimmed by id, never by row. The probe is album-capped
    // at `probeLimit` (never more than `n`) in SQL; trimming to it again here
    // keeps the page at `n` albums even if the SQL ever returned more.
    const aliasIds = new Set(aliasRows.map((r) => r.id));
    const aliasPage = keepLeadingAlbums(aliasRows, probeLimit, aliasIds);
    const aliasAlbums = Math.min(aliasIds.size, probeLimit);
    return [...keepLeadingAlbums(tsvectorResults, Math.max(0, n - aliasAlbums), stage1Ids), ...aliasPage];
  }

  if (trimmed.length >= 2) {
    const trigramResults = await searchLibraryByTrigramBoth(trimmed, n, on_streaming);
    // BS#1885: an alias-only trigram hit must not suppress the cascade —
    // same root cause as the /library/query surface (library-search.service.ts).
    // A genuine (non-alias) trigram row is still a strong enough signal to
    // short-circuit as before.
    if (trigramResults.some((r) => !r.matched_via_alias)) return trigramResults;
    if (trigramResults.length > 0) {
      const cascade = await runCatalogTrackSearchCascade(trimmed, n, on_streaming);
      if (cascade.length === 0) return trigramResults;
      // Cascade-first: this path has no `sort` param (bounded request-line
      // list, default n=5), and a resolved track match outranks a fuzzy
      // alias hit. On an id collision, carry the alias row's
      // `matched_via_alias` onto the cascade row (mirrors the `/library/query`
      // merge in `library-search.service.ts`) so the two surfaces agree on the
      // wire shape rather than one silently dropping the alias hint.
      const trigramById = new Map(trigramResults.map((r) => [r.id, r]));
      const enrichedCascade = cascade.map((r) => {
        const dup = trigramById.get(r.id);
        return dup?.matched_via_alias ? { ...r, matched_via_alias: dup.matched_via_alias } : r;
      });
      const cascadeIds = new Set(cascade.map((r) => r.id));
      return [...enrichedCascade, ...trigramResults.filter((r) => !cascadeIds.has(r.id))].slice(0, n);
    }
  }

  return runCatalogTrackSearchCascade(trimmed, n, on_streaming);
}

export const fuzzySearchLibrary = async (
  artist_name?: string,
  album_title?: string,
  n = 5,
  on_streaming?: boolean
): Promise<TaggedLibraryViewEntry[]> => {
  // Skip only the trigram-OR branches; the both-same tsvector path handles
  // V/A queries cheaply via the search_doc GIN index.
  if (artist_name !== album_title && isCompilationArtist(artist_name)) {
    return [];
  }

  await checkLibraryArtistNameHealth();

  // Both-mode default (dj-site sends the same string as artist and title).
  // Route through tsvector → trigram → CTA → LML cascade so catalog clients
  // see `matched_via` for fallback-sourced hits (BS#972, plan §4.1 / §5.1).
  // BS#3552: this is the classic catalog search, so alias hits ride along
  // after a stage-1 hit here (see `searchLibraryBothMode`).
  if (artist_name && album_title && artist_name === album_title) {
    return searchLibraryBothMode(artist_name, n, on_streaming, { appendAliasHits: true });
  }

  const streamingPredicate = on_streaming !== undefined ? eq(library.on_streaming, on_streaming) : undefined;

  // Both fields set but different — keep the existing OR semantics, but
  // run on `library` directly so each side of the OR can use its trigram
  // index via BitmapOr instead of materializing the full view first.
  if (artist_name && album_title) {
    const trigramPredicate = sql`(${library.artist_name} % ${artist_name} OR ${library.album_title} % ${album_title})`;
    return fuzzyAlbumScopedSearch(
      streamingPredicate ? and(trigramPredicate, streamingPredicate) : trigramPredicate,
      sql`ROW(${library.artist_name} <-> ${artist_name}, ${library.album_title} <-> ${album_title})`,
      n
    );
  }

  // Single-column trigram path (Artists or Albums mode).
  const column = artist_name ? library.artist_name : library.album_title;
  const value = artist_name ?? album_title ?? null;
  const trigramPredicate = sql`${column} % ${value}`;
  return fuzzyAlbumScopedSearch(
    streamingPredicate ? and(trigramPredicate, streamingPredicate) : trigramPredicate,
    sql`${column} <-> ${value}`,
    n
  );
};

/**
 * Run a trigram predicate over `library` so `n` counts ALBUMS, not rotation
 * fan-out rows (BS#1162). `distance` is ranked ascending; `ROW(...)` compares
 * lexicographically, so the both-field path keeps its artist-then-album order.
 * It rides in `album_score`, which `toLibraryViewRow` strips from the result.
 */
async function fuzzyAlbumScopedSearch(
  where: SQL | undefined,
  distance: SQL,
  n: number
): Promise<TaggedLibraryViewEntry[]> {
  const rows = (await db.execute(
    albumScopedQuery({
      inner: sql`
        SELECT ${LIBRARY_VIEW_PROJECTION_RAW},
               ${distance} AS album_score,
               DENSE_RANK() OVER (ORDER BY ${distance} ASC, ${library.id} ASC) AS album_rank
        FROM ${library}
        ${LIBRARY_VIEW_JOINS_RAW}
        WHERE ${where}
      `,
      limit: n,
      outerOrderBy: sql`album_score ASC, id ASC`,
    })
  )) as unknown as Array<TaggedLibraryViewEntry & AlbumRankHelperColumns>;

  return rows.map(toLibraryViewRow) as TaggedLibraryViewEntry[];
}

/**
 * Public wire-format for a library_artist_view row: the six flat external-ID
 * columns are stripped and replaced with a nested `reconciled_identity`.
 * `matched_via` rides through when the row came from the catalog-track-search
 * cascade (CTA / LML `/lookup` fallback), otherwise absent.
 */
export type LibraryArtistViewResponse = Omit<
  LibraryArtistViewEntry,
  ReconciledIdentityKey | keyof DiscogsUnavailableSource | keyof RotationCardSource
> & {
  reconciled_identity: ReconciledIdentity | null;
  matched_via?: TrackMatchHint[];
  matched_via_alias?: ArtistMatchHint[];
  discogsUnavailable: boolean;
  discogsUnavailableNote: string | null;
  lastDiscogsRecheckAt: Date | null;
  card: RotationCardWire | null;
};

/**
 * Serialize a library_artist_view row for the wire (or any iterable of them).
 * Used at the read-endpoint boundary so the four `/library*` endpoints all
 * return the same nested-identity shape, regardless of whether they read the
 * view or join `artists` directly. Tagged rows (carrying `matched_via`)
 * preserve the tag through serialization. BS#1895: also renames the three
 * discogs-unavailable columns to their camelCase wire form. BS#2476: replaces
 * the four flat card columns with the nested `card` object, matching the
 * `AlbumSearchResultRow` mappers on the /library/query path.
 */
export function serializeLibraryArtistViewEntry(row: TaggedLibraryViewEntry): LibraryArtistViewResponse {
  return withRotationCard(
    withDiscogsUnavailableCamelCase(serializeReconciledIdentity(row))
  ) as LibraryArtistViewResponse;
}

/**
 * Look up the canonical `artist_name` for an `artists.id`. Used by addAlbum
 * (A.3) to denormalize the canonical name onto the library row so client-
 * supplied casing variants ("jessica pratt") never get persisted to library
 * out of sync with the `artists` row.
 */
export const getArtistNameById = async (artist_id: number): Promise<string | null> => {
  const response = await db
    .select({ artist_name: artists.artist_name })
    .from(artists)
    .where(eq(artists.id, artist_id))
    .limit(1);
  return response[0]?.artist_name ?? null;
};

/**
 * One (artist, genre) membership matching an artist prefix search.
 *
 * `code_number` is the artist's number *within* `genre_id`
 * (`genre_artist_crossreference.artist_genre_code`), which is why the genre
 * travels on the row: a multi-genre artist appears once per membership with a
 * different number each time, and library-wide the row would otherwise not say
 * which shelf its number belongs to. Mirrors `ArtistSearchMatch` in
 * `wxyc-shared/api.yaml`; both genre fields are always present.
 */
export type ArtistInGenreSearchRow = {
  id: number;
  artist_name: string;
  code_letters: string;
  code_number: number;
  code_comp_letter: string | null;
  genre_id: number;
  genre_name: string;
};

/**
 * Prefix search for catalogued artists, library-wide or scoped to one genre
 * (BS#2410). Backs the catalog add-entry autocomplete, which passes a genre,
 * and the rotation import screen's duplicate-artist guard, which cannot:
 * "is this artist already filed anywhere?" is not a per-genre question.
 *
 * A `null` `genre_id` drops the filter; the `genres` join stays either way, so
 * every row carries its genre in both modes.
 *
 * The limit applies to the membership join, not to distinct artists, so once
 * the filter drops a four-genre artist consumes four of the caller's slots.
 * It is clamped into 1..20 rather than rejected — the published contract
 * documents 20 as a ceiling, not a rejection threshold, and callers wanting
 * the widest window pass `limit=20`.
 */
export const searchArtistsInGenre = async (
  genre_id: number | null,
  q: string,
  limit: number
): Promise<ArtistInGenreSearchRow[]> => {
  const prefix = q.trim();
  // The 2-character floor applies to the FOLDED query (BS#2023): a lone
  // combining mark folds to '' (pattern `%`, every artist) and `e` + U+0301
  // folds to `e`, below the floor the controller enforced on the raw string.
  if (prefix.length < 2 || foldedQueryLength(prefix) < 2) {
    return [];
  }

  const cappedLimit = Math.min(20, Math.max(1, limit));

  // Fold both sides (BS#2023) so `Nilufer` finds `Nilüfer Yanya`; %/_ stay
  // literal so e.g. q='%a' can't short the prefix-search contract into a
  // contains-anything scan (review issue 14).
  const namePrefix = foldedPrefixLike(artists.artist_name, prefix);

  return (
    db
      .select({
        id: artists.id,
        artist_name: artists.artist_name,
        code_letters: artists.code_letters,
        code_number: genre_artist_crossreference.artist_genre_code,
        code_comp_letter: genre_artist_crossreference.code_comp_letter,
        genre_id: genre_artist_crossreference.genre_id,
        genre_name: genres.genre_name,
      })
      .from(artists)
      .innerJoin(genre_artist_crossreference, eq(genre_artist_crossreference.artist_id, artists.id))
      .innerJoin(genres, eq(genres.id, genre_artist_crossreference.genre_id))
      .where(genre_id === null ? namePrefix : and(eq(genre_artist_crossreference.genre_id, genre_id), namePrefix))
      // Artist name is the caller-visible order; the two tiebreaks only make
      // the LIMIT deterministic. Without them the rows dropped by a truncated
      // library-wide search would vary between identical requests, since
      // `artists` carries no unique constraint on the name and one artist can
      // now contribute several rows.
      .orderBy(asc(artists.artist_name), asc(artists.id), asc(genre_artist_crossreference.genre_id))
      .limit(cappedLimit)
  );
};

export const artistIdFromName = async (artist_name: string, genre_id: number): Promise<number> => {
  const response = await db
    .select({ id: artists.id })
    .from(artists)
    .innerJoin(genre_artist_crossreference, eq(genre_artist_crossreference.artist_id, artists.id))
    .where(
      and(
        // Unicode-form + diacritic + case insensitive match (BS#1897). The
        // former `lower(artist_name) = lower($name)` is collation-aware but NOT
        // Unicode-form aware: `Nilüfer Yanya` in NFC (`ü` = U+00FC) vs NFD (`u`
        // + U+0308) is byte-distinct and misses, so the caller falls through to
        // the artist insert and creates a duplicate `artists` row. `fold_artist_name`
        // (migration 0134) folds NFC/NFD/ASCII-fold/case onto one key on BOTH
        // sides — an app-side `.normalize('NFC')` on the input alone can't match
        // an NFD-stored row. Backed by `artists_fold_name_idx`. The genre
        // scoping below is preserved unchanged.
        sql`${FOLD_ARTIST_NAME_FN}(${artists.artist_name}) = ${FOLD_ARTIST_NAME_FN}(${artist_name})`,
        eq(genre_artist_crossreference.genre_id, genre_id)
      )
    )
    // Deterministic under `.limit(1)` (BS#2563 review). A genre can already
    // hold two fold-equal `artists` rows -- there is no constraint against it
    // (BS#2106) and legacy-import duplicates exist in production -- and
    // without an order the planner picks either one, so `POST /library`'s
    // find-or-create could attach two consecutive releases by the same artist
    // to two different `artist_id`s, splitting one shelf in half. Lowest id
    // wins, the same tiebreak `conflictingArtistIdForRename` below reports, so
    // the rename pre-check and this find-or-create name the same survivor.
    .orderBy(asc(artists.id))
    .limit(1);

  if (!response.length) {
    return 0;
  } else {
    return response[0].id;
  }
};

/** `genre_artist_crossreference` under its second role in the join below: the memberships of the artist BEING renamed. */
const renamingArtistMembership = alias(genre_artist_crossreference, 'renaming_artist_membership');

/**
 * Fold-equal name collision probe for a RENAME (BS#2563): is `artist_name`
 * already held by a DIFFERENT artist in ANY genre the artist being renamed is
 * filed in?
 *
 * Not `artistIdFromName` with a genre argument, and the difference is the
 * whole point. `addArtist` is genre-complete with one genre because it is
 * creating the artist in exactly one genre; a rename is global to the
 * `artists` row, so a single-genre probe asks the wrong question. Passing
 * `getArtistCardById`'s `genre_id` asks it in the wrong genre too: that
 * lookup deliberately collapses a multi-genre artist onto its LOWEST
 * `genre_id`, so an artist filed in genres 6 and 11 gets probed in 6 only and
 * a rename can manufacture the fold-equal pair in 11 that the 409 exists to
 * prevent. Artist identity in this catalog is genre-scoped, so the probe has
 * to span every membership.
 *
 * The self-join is what spans them: `genre_artist_crossreference` in its
 * first role carries the candidate conflicting artist's membership, and
 * `renamingArtistMembership` restricts that to genres the renamed artist is
 * also in. Own-id exclusion is in the query rather than a post-hoc
 * `!== artist_id` check by the caller, because a rename to a case/Unicode
 * variant of the artist's own name folds equal to ITSELF: a probe that could
 * return self would read as "no conflict" and mask a genuine duplicate in a
 * genre that already holds a fold-equal pair. Lowest id wins for the same
 * reason `artistIdFromName` above orders that way -- the id reported here is
 * the one that later find-or-creates will resolve to.
 *
 * Advisory only: no constraint backs the fold-equal invariant (BS#2106), so
 * this narrows the window rather than closing it.
 */
export const conflictingArtistIdForRename = async (artist_name: string, artist_id: number): Promise<number> => {
  const response = await db
    .select({ id: artists.id })
    .from(artists)
    .innerJoin(genre_artist_crossreference, eq(genre_artist_crossreference.artist_id, artists.id))
    .innerJoin(
      renamingArtistMembership,
      and(
        eq(renamingArtistMembership.artist_id, artist_id),
        eq(renamingArtistMembership.genre_id, genre_artist_crossreference.genre_id)
      )
    )
    .where(
      and(
        sql`${FOLD_ARTIST_NAME_FN}(${artists.artist_name}) = ${FOLD_ARTIST_NAME_FN}(${artist_name})`,
        ne(artists.id, artist_id)
      )
    )
    .orderBy(asc(artists.id))
    .limit(1);

  if (!response.length) {
    return 0;
  } else {
    return response[0].id;
  }
};

/**
 * The `addArtist` write: the `artists` row and its
 * `genre_artist_crossreference` filing in ONE transaction. An artist without
 * a crossreference is filed nowhere — invisible to every genre-scoped lookup
 * and to the very pre-checks that would prevent re-creating it — so a
 * crossreference failure (e.g. SQLSTATE 22003 on an out-of-range
 * `artist_genre_code`) must roll the artist row back rather than orphan it.
 *
 * Stores names NFC-canonical (BS#1897). The matcher folds NFC/NFD/ASCII-fold
 * together for *lookup*, but the *stored* form must be a single canonical
 * shape or later exact-equality consumers (e.g. the artist-identity ETL
 * match, BS#521) see spurious NFC/NFD splits. NFC preserves the diacritics
 * themselves, so the display string (bound by the librarian V/A invariant)
 * is unchanged — only the composition form is canonicalized. `code_letters`
 * and `alphabetical_name` can carry diacritics from the source, so they get
 * the same treatment for consistency with `artist_name`.
 */
// `outerTx` (BS#2474): threaded through by `POST /library/filings` so this
// write lands in the caller's own transaction instead of opening a second,
// unrelated one — see `DbTransaction`'s doc comment.
export const insertArtistWithGenreCrossreference = async (
  new_artist: NewArtist,
  genre_id: number,
  artist_genre_code: number,
  outerTx?: DbTransaction
): Promise<Artist> => {
  const normalized: NewArtist = {
    ...new_artist,
    artist_name: new_artist.artist_name.normalize('NFC'),
    alphabetical_name: new_artist.alphabetical_name.normalize('NFC'),
    code_letters: new_artist.code_letters.normalize('NFC'),
  };
  const run = async (tx: DbTransaction) => {
    const inserted = await tx.insert(artists).values(normalized).returning();
    const artist = inserted[0];
    await tx.insert(genre_artist_crossreference).values({ artist_id: artist.id, genre_id, artist_genre_code });
    return artist;
  };
  return outerTx ? run(outerTx) : db.transaction(run);
};

/**
 * Boolean-grade "is this code triple taken" probe backing `addArtist`'s
 * code-conflict pre-check. The triple is NOT unique (see `getArtistsByCode`
 * below), so the row this returns for a contested code is arbitrary — which is
 * fine here, because the caller only needs *an* owner to name in its 409. A
 * route whose contract is "who owns this code" must use the plural instead.
 */
/**
 * The `{ artist_id, artist_name, code_letters }` shape every code-owner lookup
 * answers in: `getArtistByCode`'s 409 conflict payload, `getArtistsByCode`'s
 * full owner list, and `getArtistById`. Named so the three cannot drift apart
 * silently — it is now the wire shape of a public endpoint, not just an
 * internal conflict payload.
 */
export type ArtistCodeOwner = {
  artist_id: number;
  artist_name: string;
  code_letters: string;
};

/**
 * `ArtistCodeOwner` plus the compilation letter of the slot it owns (BS#2835): the code triple alone cannot tell
 * the 27 lettered `V/A`/12/0 sections apart, so the by-code reads carry the section's own letter. NULL for every
 * artist that is not a lettered compilation section. Not folded into `ArtistCodeOwner`, which `getArtistById`
 * also answers in with no crossreference row to read it from.
 */
export type ArtistSlotOwner = ArtistCodeOwner & { code_comp_letter: string | null };

/**
 * The shared body of the two code-owner lookups. They differ only in the tail
 * (`.limit(1)` for the conflict probe, `.orderBy(...)` for the full list), so
 * the projection and the three-clause join predicate live here — a change to
 * either (filtering soft-deleted artists, say) can no longer land on one and
 * miss the other, leaving the 409 pre-check and the lookup disagreeing about
 * who owns a code.
 */
const artistCodeOwnerQuery = (code_letters: string, genre_id: number, artist_genre_code: number, tx?: DbTransaction) =>
  (tx ?? db)
    .select({
      artist_id: genre_artist_crossreference.artist_id,
      artist_name: artists.artist_name,
      code_letters: artists.code_letters,
      code_comp_letter: genre_artist_crossreference.code_comp_letter,
    })
    .from(genre_artist_crossreference)
    .innerJoin(artists, eq(genre_artist_crossreference.artist_id, artists.id))
    .where(
      and(
        eq(artists.code_letters, code_letters),
        eq(genre_artist_crossreference.genre_id, genre_id),
        eq(genre_artist_crossreference.artist_genre_code, artist_genre_code)
      )
    );

export const getArtistByCode = async (
  code_letters: string,
  genre_id: number,
  artist_genre_code: number
): Promise<ArtistSlotOwner | null> => {
  const response = await artistCodeOwnerQuery(code_letters, genre_id, artist_genre_code).limit(1);

  // return null if no artist found
  return response[0] ?? null;
};

/**
 * BS#2149: EVERY artist that owns `(code_letters, genre_id, artist_genre_code)`,
 * in a deterministic order.
 *
 * The triple is not unique and nothing in the schema makes it so: the only
 * unique index on `genre_artist_crossreference` is `artist_genre_key
 * (artist_id, genre_id)`, and `code_letters` lives on `artists`, one join away.
 * The production clone holds 13 collisions. The two largest are Various-Artists
 * filings — `V/A`/12/0 with 27 owners (`Soundtracks - <LETTER>`) and `V/A`/11/0
 * with 26 (`Various Artists - Rock - <LETTER>`) — and those are distinct shelf
 * buckets a librarian relies on staying separately reachable, so collapsing to
 * one row would be stably wrong for the other 26.
 *
 * But this is NOT a V/A-only phenomenon, and a V/A-only special case would not
 * cover it: the remaining **11 of 13** are ordinary artist codes with 2–3 owners
 * (`KU`/11/7 with 3; `WI`/7/31, `BL`/9/16, `PO`/15/22, `JE`/9/2, `AP`/11/24,
 * `OR`/11/39, `WH`/11/75, `SA`/4/4, `NO`/8/3, `SI`/15/20 with 2 each). Any code
 * can be contested, so every code gets the list treatment.
 *
 * Ordered `artist_name` then `id`: name first because the collision case is a
 * lettered V/A run whose alphabetical order IS its shelf order, and `id` as a
 * tiebreaker so the order is total (two artists can share a name) and repeated
 * calls agree.
 *
 * Deliberately a sibling of the singular `getArtistByCode` rather than a
 * widening of it: that one is `addArtist`'s conflict pre-check, where an
 * unordered LIMIT 1 is correct and cheaper, and re-pointing it would change the
 * `artist` payload of an existing 409.
 */
export const getArtistsByCode = async (
  code_letters: string,
  genre_id: number,
  artist_genre_code: number,
  tx?: DbTransaction
): Promise<ArtistSlotOwner[]> => {
  return artistCodeOwnerQuery(code_letters, genre_id, artist_genre_code, tx).orderBy(
    asc(artists.artist_name),
    asc(artists.id)
  );
};

/**
 * One member of a `(genre_id, code_letters)` call-number bucket: the
 * `ArtistCodeOwner` shape plus the number that artist actually holds.
 *
 * The number rides on the row here and deliberately does not on
 * `ArtistCodeOwner`. The fully-specified lookups filter to a single
 * `artist_genre_code`, so every row carries the caller's value by
 * construction; a bucket browse is asked precisely because the numbers differ
 * across the result set.
 */
export type ArtistCodeBucketMember = ArtistSlotOwner & { code_number: number };

/**
 * The one definition of "a row in the `(code_letters, genre_id)` bucket", as a bare `sql` fragment over
 * `genre_artist_crossreference` (`code_letters` lives on `artists`, one subquery away). A template and not a
 * `db.select` subquery so building it never touches `db`, which keeps `refileArtistInGenre`'s lock statement
 * on its transaction, and so a statement over the crossreference alone can use it, which is what lets a plain
 * `FOR UPDATE` lock only that table's rows. `artistCodeBucketQuery` (peek/browse) and the re-file's lock share it
 * as the bucket arm, so the bucket the lock covers and the bucket a librarian browses cannot drift apart. The lock
 * also covers the mover's own memberships (`OR artist_id = $a`), which the browse does not. The body is parenthesized
 * so it stays one operand under `or()`.
 */
const inArtistCodeBucket = (code_letters: string, genre_id: number) =>
  sql`(${genre_artist_crossreference.genre_id} = ${genre_id} AND ${genre_artist_crossreference.artist_id} IN (SELECT ${artists.id} FROM ${artists} WHERE ${artists.code_letters} = ${code_letters}))`;

/**
 * The shared body of the two reads over a `(code_letters, genre_id)` bucket:
 * `generateArtistNumber`, which takes the highest number in it and adds one,
 * and `browseArtistsInCodeBucket`, which returns the occupied set.
 *
 * Factored for the same reason as `artistCodeOwnerQuery` above, and with a
 * sharper failure mode: the peek assigns the next shelf code and the browse is
 * how a librarian verifies it, so the two disagreeing about which rows are in
 * the bucket is how a duplicate number gets handed out. The peek reads one
 * column of one row, which is why the wider projection costs it nothing.
 */
const artistCodeBucketQuery = (code_letters: string, genre_id: number) =>
  db
    .select({
      artist_id: genre_artist_crossreference.artist_id,
      artist_name: artists.artist_name,
      code_letters: artists.code_letters,
      code_number: genre_artist_crossreference.artist_genre_code,
      code_comp_letter: genre_artist_crossreference.code_comp_letter,
    })
    .from(genre_artist_crossreference)
    .innerJoin(artists, eq(genre_artist_crossreference.artist_id, artists.id))
    .where(inArtistCodeBucket(code_letters, genre_id));

/**
 * Ceiling on `?limit=` for the bucket browse, and the default when the caller
 * omits it — so omitting `limit` is "the largest page I could have asked for",
 * never "the whole table", matching `UNCATALOGUED_ROTATION_MAX_LIMIT`.
 *
 * 500 is chosen to sit above the real distribution rather than to trim it: in
 * the production clone the 24,091 memberships fall into 2,301 buckets whose
 * median size is 3, 99th percentile 137, and largest 263 (`Rock`/`MA`). So the
 * default page holds every bucket the station currently has, and the cap is a
 * guard against unbounded growth rather than a window a client has to page.
 * That matters for the browse's purpose — the librarian reads the highest
 * assigned number off the BOTTOM of the list, so a truncated page is not a
 * partial answer but a wrong one.
 */
export const ARTIST_CODE_BUCKET_MAX_LIMIT = 500;

/** Optional window over a bucket. `limit` defaults to the max above. */
export type ArtistCodeBucketPage = { limit?: number; offset?: number };

/**
 * BS#2489: every artist filed under `code_letters` in `genre_id`, ascending by
 * the number each one holds — `chooseLibraryCodeOrArtist.jsp`'s blank-call-
 * number path, which `LibraryCodeServlet` fell through to
 * `multipleArtistsDisplay.jsp` for.
 *
 * The number ordered on is `genre_artist_crossreference.artist_genre_code`
 * (the `7` in a `RO ME 7` card), NOT `library.code_number` (a release's number
 * within one artist). The two are different columns that both surface as
 * `code_number` in different projections; this browse answers artist/genre
 * memberships, not releases.
 *
 * `artist_genre_code` alone is not a total order — a bucket can file several
 * artists at one number (`V/A`/12/0 holds 27 in the production clone), so the
 * `artist_name`/`id` tiebreak that `getArtistsByCode` uses follows it, both to
 * make repeated calls agree and to keep `offset` paging from skipping or
 * repeating a row.
 */
export const browseArtistsInCodeBucket = async (
  code_letters: string,
  genre_id: number,
  page: ArtistCodeBucketPage = {}
): Promise<ArtistCodeBucketMember[]> => {
  const { limit = ARTIST_CODE_BUCKET_MAX_LIMIT, offset } = page;
  const windowed = artistCodeBucketQuery(code_letters, genre_id)
    .orderBy(asc(genre_artist_crossreference.artist_genre_code), asc(artists.artist_name), asc(artists.id))
    .limit(limit);

  return offset == null ? windowed : windowed.offset(offset);
};

/**
 * Look up an artist by id in the same `{ artist_id, artist_name, code_letters }`
 * shape `getArtistByCode` returns, so a 409 conflict payload can carry either
 * lookup's result through one consistent wire shape.
 */
export const getArtistById = async (artist_id: number, tx?: DbTransaction): Promise<ArtistCodeOwner | null> => {
  const response = await (tx ?? db)
    .select({
      artist_id: artists.id,
      artist_name: artists.artist_name,
      code_letters: artists.code_letters,
    })
    .from(artists)
    .where(eq(artists.id, artist_id))
    .limit(1);

  return response[0] ?? null;
};

export type ArtistCardRow = {
  artist_id: number;
  artist_name: string;
  alphabetical_name: string;
  genre_id: number;
  code_letters: string;
  code_artist_number: number;
  code_comp_letter: string | null;
};

/**
 * BS#2156 artist-card lookup: the full editable field set `/wxycdb`'s
 * `artistCardModify.jsp` displays for `GET /library/artists/:id`. Inner-joined
 * to `genre_artist_crossreference` for `genre_id` / `code_artist_number`, same
 * as `getArtistByCode`'s join shape. Returns null on an unknown `artist_id`.
 *
 * `artist_genre_key` is unique on `(artist_id, genre_id)`, not on `artist_id`
 * alone -- a legacy-imported artist filed under more than one genre has more
 * than one crossreference row, and this picks the lowest `genre_id`
 * deterministically rather than whichever the planner returns first. Every
 * artist created via `addArtist` only ever gets one row (there is no
 * multi-genre write path today), so this is dormant for new data, but it
 * cannot be assumed true of the legacy-imported catalog.
 */
export const getArtistCardById = async (artist_id: number): Promise<ArtistCardRow | null> => {
  const response = await db
    .select({
      artist_id: artists.id,
      artist_name: artists.artist_name,
      alphabetical_name: artists.alphabetical_name,
      genre_id: genre_artist_crossreference.genre_id,
      code_letters: artists.code_letters,
      code_artist_number: genre_artist_crossreference.artist_genre_code,
      code_comp_letter: genre_artist_crossreference.code_comp_letter,
    })
    .from(artists)
    .innerJoin(genre_artist_crossreference, eq(genre_artist_crossreference.artist_id, artists.id))
    .where(eq(artists.id, artist_id))
    .orderBy(asc(genre_artist_crossreference.genre_id))
    .limit(1);

  return response[0] ?? null;
};

/**
 * `getArtistCardById`, scoped to ONE genre membership instead of collapsing
 * a multi-genre artist onto its lowest `genre_id` (BS#2474). The composite
 * filing endpoint files its release under `release.genre_id`, so the artist
 * code it reports back must be the artist's code IN THAT GENRE — the
 * lowest-membership row can carry a different genre's call number, which is
 * the wrong shelf for the release just written. Returns null both for an
 * unknown `artist_id` and for an artist with no crossreference in
 * `genre_id`; the caller distinguishes the two with `getArtistById`.
 */
export const getArtistCardByIdInGenre = async (
  artist_id: number,
  genre_id: number,
  tx?: DbTransaction
): Promise<ArtistCardRow | null> => {
  const response = await (tx ?? db)
    .select({
      artist_id: artists.id,
      artist_name: artists.artist_name,
      alphabetical_name: artists.alphabetical_name,
      genre_id: genre_artist_crossreference.genre_id,
      code_letters: artists.code_letters,
      code_artist_number: genre_artist_crossreference.artist_genre_code,
      code_comp_letter: genre_artist_crossreference.code_comp_letter,
    })
    .from(artists)
    .innerJoin(genre_artist_crossreference, eq(genre_artist_crossreference.artist_id, artists.id))
    .where(and(eq(artists.id, artist_id), eq(genre_artist_crossreference.genre_id, genre_id)))
    .limit(1);

  return response[0] ?? null;
};

export type ArtistDependentCounts = {
  release_count: number;
  cross_reference_source_count: number;
  cross_reference_target_count: number;
  library_cross_reference_count: number;
  compilation_credit_count: number;
};

/**
 * BS#2597 -- the dependent counts behind BS#2562's `DELETE /library/artists/:id`
 * refusal. The first four are refusal predicates that issue enforces; this
 * exports them so it consumes rather than reimplements. The fifth,
 * `compilation_credit_count` (`compilation_track_artist.track_artist_id`), is
 * reported only -- that FK is `ON DELETE set null` (see the schema comment on
 * that column) and never blocks a delete.
 *
 * `getArtistCard` calls this on every artist-card read, so it is ONE
 * statement with five scalar subqueries rather than five round trips. Every
 * column filtered on here is indexed: `artist_id_idx` (library), the leading
 * column of `artist_crossref_source_target` (source_artist_id),
 * `library_id_artist_id` (artist_library_crossreference), and
 * `cta_track_artist_id_idx` (compilation_track_artist). The one exception is
 * `artist_crossreference.target_artist_id`, which is only the trailing column
 * of that composite unique index and has no index of its own to serve this
 * filter -- flagged on the issue rather than adding a migration here, since
 * the table is small (78 rows as of the 2026-08-11 measurement on
 * WXYC/wiki#89 -- see the doc comment above `sourceArtist` further down this
 * file, which cites the same measurement) and unindexed cost is currently
 * negligible.
 *
 * Optional `tx` (BS#2562): `deleteArtistFromDB`'s transaction calls this with
 * its own `tx` so the four refusal predicates are read against the SAME
 * locked snapshot the delete is about to act on, not a separate pre-lock
 * round trip against a row a concurrent writer could still change out from
 * under it. Same `(tx ?? db)` idiom as `generateAlbumCodeNumber` above.
 */
export const getArtistDependentCounts = async (
  artist_id: number,
  tx?: DbTransaction
): Promise<ArtistDependentCounts> => {
  const rows = (await (tx ?? db).execute(sql`
    SELECT
      (SELECT count(*)::int FROM ${library} WHERE ${library.artist_id} = ${artist_id}) AS release_count,
      (SELECT count(*)::int FROM ${artist_crossreference} WHERE ${artist_crossreference.source_artist_id} = ${artist_id}) AS cross_reference_source_count,
      (SELECT count(*)::int FROM ${artist_crossreference} WHERE ${artist_crossreference.target_artist_id} = ${artist_id}) AS cross_reference_target_count,
      (SELECT count(*)::int FROM ${artist_library_crossreference} WHERE ${artist_library_crossreference.artist_id} = ${artist_id}) AS library_cross_reference_count,
      (SELECT count(*)::int FROM ${compilation_track_artist} WHERE ${compilation_track_artist.track_artist_id} = ${artist_id}) AS compilation_credit_count
  `)) as unknown as ArtistDependentCounts[];

  return rows[0];
};

/** Partial-update payload for PATCH /library/artists/:id -- the two `modifyArtist` form fields. */
export type UpdateArtistRow = {
  artist_name?: string;
  alphabetical_name?: string;
};

/**
 * Applies the `modifyArtist` form's edit to `artists`. Normalizes both fields
 * to NFC on write, matching `insertArtistWithGenreCrossreference` (BS#1897) -- the stored form must
 * stay a single canonical composition or the `fold_artist_name` matcher's
 * exact-equality consumers see spurious NFC/NFD splits.
 */
export const updateArtistInDB = async (
  artist_id: number,
  updates: UpdateArtistRow
): Promise<{ id: number; artist_name: string; alphabetical_name: string } | undefined> => {
  // Column-checked (unlike a `Record<string, unknown>` accumulator) since
  // there are only ever these two optional columns to SET.
  const set = {
    last_modified: sql`NOW()`,
    ...(updates.artist_name !== undefined ? { artist_name: updates.artist_name.normalize('NFC') } : {}),
    ...(updates.alphabetical_name !== undefined
      ? { alphabetical_name: updates.alphabetical_name.normalize('NFC') }
      : {}),
  };

  const response = await db
    .update(artists)
    .set(set)
    .where(eq(artists.id, artist_id))
    .returning({ id: artists.id, artist_name: artists.artist_name, alphabetical_name: artists.alphabetical_name });
  return response[0];
};

export type DeleteArtistOutcome =
  | { outcome: 'deleted' }
  | { outcome: 'not_found' }
  | { outcome: 'lock_unavailable' }
  // The four refusals, in `/wxycdb`'s `ArtistAdminServlet.processDeleteArtist`
  // order (`ArtistAdminServlet.java:211-255`) -- refused rather than
  // cascaded, per the decision recorded on WXYC/dj-site#1571, mirroring
  // `deleteAlbumFromDB`'s own refuse-don't-cascade precedent.
  | { outcome: 'has_releases'; count: number }
  | { outcome: 'has_crossreference_as_source'; count: number }
  | { outcome: 'has_crossreference_as_target'; count: number }
  | { outcome: 'has_library_crossreference'; count: number };

/**
 * Structurally identical to `DeleteAlbumActor` -- see that alias's doc
 * comment for why this is an alias rather than a second declaration.
 */
export type DeleteArtistActor = CatalogDeleteActor;

/**
 * Same value and the same reason as `DELETE_ALBUM_LOCK_TIMEOUT_MS` -- below
 * Postgres's default 1s `deadlock_timeout`, so this delete is always the side
 * that stands down rather than the side that wins a deadlock arbitration --
 * but NOT against the same writer, and the difference matters to anyone asked
 * to raise the bound.
 *
 * The release delete yields to a live DJ. This one cannot: `flowsheet` stores
 * `artist_name` as a varchar and carries FKs to `shows`, `library`, `rotation`
 * and `labels` only, so a play insert never takes `FOR KEY SHARE` on an
 * `artists` row and can never contend with the `FOR UPDATE` below. The
 * contenders here are all machinery: `jobs/library-etl`'s `ensureArtist`
 * insert, `jobs/artist-identity-etl`'s artist UPDATE,
 * `jobs/artist-unicode-dedup`'s merge, and a concurrent `PATCH
 * /library/artists/:id`. Standing down to a batch job is still the right way
 * round -- a librarian can retry a click in a second, and a job that loses a
 * row mid-pass may skip it until its next scheduled run -- so the bound
 * stays; only the sentence justifying it needed to name a path that exists.
 */
export const DELETE_ARTIST_LOCK_TIMEOUT_MS = SUB_DEADLOCK_LOCK_TIMEOUT_MS;

export const REFILE_ARTIST_LOCK_TIMEOUT_MS = SUB_DEADLOCK_LOCK_TIMEOUT_MS;

export type ArtistRefileOutcome =
  | {
      outcome: 'refiled' | 'unchanged';
      card: ArtistCardRow;
      previous: number;
      previous_letters: string;
      previous_genre_id: number;
      releases_to_relabel: number;
    }
  | { outcome: 'artist_not_found' | 'not_filed' | 'lettered_section' | 'various_artists_section' | 'lock_unavailable' }
  | { outcome: 'already_filed' }
  | { outcome: 'letters_shared'; memberships: { genre_id: number; code_artist_number: number }[] }
  | { outcome: 'slot_taken'; occupant: FilingArtist };

/**
 * The request-shape 400 the service owns: nothing can be re-lettered into the shared Various Artists bucket. Called by
 * `refileArtistInGenre` before any lock, and by the controller ahead of its `genreExists` check so every 400 precedes
 * the 404.
 */
export const assertRefileLettersAllowed = (code_letters?: string): void => {
  if (code_letters !== undefined && isVariousArtists(code_letters.trim().toUpperCase())) {
    throw new WxycError(
      'Bad Request: code_letters names the Various Artists bucket, which cannot be re-lettered into',
      400
    );
  }
};

/**
 * BS#2643, BS#3035: re-file an artist's call number within ONE genre membership
 * (`genre_artist_crossreference.artist_genre_code`) and, when `code_letters` differs from the stored letters under
 * `trim().toUpperCase()`, re-letter the artist (`artists.code_letters`). Letters are artist-level, not per-membership,
 * so a letters change is refused (`letters_shared`) when the artist has another membership or any `library` row in
 * another genre. `to_genre_id` (a genre move, BS#3036) moves the membership and every `library` row filed in it to the
 * destination genre, refused (`already_filed`) when the artist already has a membership or a release at `(artist, to)`;
 * release `code_number`s are untouched, and `releases_to_relabel` is counted in the destination genre. A destination
 * equal to the source is no move. `library` stores neither value and `library_artist_view` composes them at read time, so every release
 * re-labels on its own (the physical labels are the librarian's follow-up, reported as `releases_to_relabel`). Each
 * write is only issued when its column changes, and a real write logs one `[library.refile]` JSON line after commit.
 *
 * One transaction, `lock_timeout` bounded (`REFILE_ARTIST_LOCK_TIMEOUT_MS`), so a live writer makes this stand down
 * (`lock_unavailable`) rather than queue indefinitely (the bound restarts on each new wait, so a hand-run job can still be
 * the side that hits the deadlock detector). **Lock design, in order:** (1) the artist's own `artists` row, `FOR NO KEY
 * UPDATE`, selected from `artists` alone, BEFORE the card is read -- `code_letters` names the bucket, so a read ahead of
 * the lock can check a stale bucket while a re-letter commits (and `NO KEY UPDATE` still admits the `KEY SHARE` an FK
 * insert takes). This is the same artists-row-then-crossreference order as `deleteArtistFromDB`. (2) The DESTINATION
 * shelf's advisory key, `pg_advisory_xact_lock(hashtextextended('artist-code-bucket:' || genre || ':' || letters, 0))`,
 * on every path: the row locks below only fence a bucket that already has rows, so without it two artists re-lettered
 * into the same slot of an EMPTY bucket would both pass the occupancy check and both write. (3) The whole destination
 * `(code_letters, destination genre)` bucket PLUS the artist's own crossreference rows (`artist_id = $a OR inArtistCodeBucket`),
 * in ONE statement over `genre_artist_crossreference` alone, `ORDER BY genre_id, artist_id`, plain `FOR UPDATE`. Alone,
 * so only that table's rows lock (a join would also lock up to 263 `artists` rows); never `.for('update', { of })`
 * (drizzle schema-qualifies the name and Postgres rejects it); one statement in a fixed order, so two concurrent
 * re-files in a bucket serialize instead of deadlocking on their own rows. Every read here runs on `tx`.
 *
 * For a genre move the moving `library` rows are then locked explicitly (`FOR NO KEY UPDATE`, ordered by id) before
 * any UPDATE. Without that, the `library` UPDATE would wait on a row a concurrent `PATCH /library/:id` holds while this
 * transaction already holds `library_watermark`, and that editor (waiting on the watermark in its statement trigger)
 * closes a deadlock cycle.
 *
 * **Invariant:** the `library_watermark` row (the statement-level trigger's UPDATE target, migrations 0104/0105/0185) is
 * the LAST lock a writing re-file takes, because every row lock above is taken before the first UPDATE. It is also a
 * catalog-wide write mutex held until commit, so a writing re-file waits on any open catalog write transaction.
 *
 * **Watermark cost:** a real re-file advances the catalog watermark once (the statement-level trigger from migration
 * 0105), a full catalog re-download for every poller, the cost a rename pays. The trigger fires even for a zero-row
 * UPDATE, so the no-op path issues no UPDATE at all. The occupancy check matches exact stored letters (prod holds no
 * non-canonical `code_letters`, measured 2026-10-07, and the artist-create paths now store the canonical form, BS#2199).
 *
 * **Residual race, accepted:** `addArtist` inserts into a bucket without taking these locks, so a create landing the
 * same triple at the same instant as a re-file is not prevented. That is the check-then-act window BS#2106 records for
 * `addArtist` itself, accepted on the same grounds; the unique constraint stays out of scope (BS#2033, BS#2106).
 * Also not prevented: a hand-run job (for example `artist-unicode-dedup`) that re-letters ANOTHER artist into this
 * bucket, uncommitted, is invisible to the occupancy check, and the re-file writes after the job commits. The
 * destination-shelf advisory key closes this for the endpoint's own re-letters, not for the jobs. The four hand-run
 * jobs (`library-etl`, `artist-unicode-dedup`, `artist-conflation-split`, `library-call-number-dedup`) take no advisory
 * key and some take the reverse lock order, so only `lock_timeout` protects against them. A manual run of
 * `jobs/library-etl` (needs `LEGACY_ETL_ALLOW_BACKWARDS_WRITE=1`) does not revert letters or numbers in place: its
 * `ensureArtist` (`jobs/library-etl/job.ts`) matches on lower(code_letters) + genre + number, so after a re-letter or
 * re-number it misses, INSERTs a duplicate artist at the old code, and the conflict-update repoints the release's
 * `library.artist_id` to it (WXYC/Backend-Service#2581); a genre move is subject to the same hazard.
 *
 * **Residual race, accepted:** a release write racing a genre move. `PATCH /library/:id` checks membership with the
 * unlocked `artistExistsInGenre`; if that passes for `(artist, from)` just before the move commits, the release lands
 * in `(artist, from)` afterwards with no membership row, and `library_artist_view` stops showing it. Locking the artists
 * row `FOR UPDATE` would only delay the orphan; closing it means the release writers lock the membership row, a change
 * to another endpoint. A 23505 on `artist_genre_key` (a concurrent membership insert at `(artist, to)`) maps to
 * `already_filed`.
 *
 * **Residual race, accepted:** the stray-release probe behind `letters_shared` is a plain read, and `POST /library`
 * accepts any `genre_id` for an `artist_id` with no membership check, so a release insert into another genre that is in
 * flight during a re-letter is not seen, and the new release then reads the new letters. The window is small and prod
 * holds no such releases; the real fix is release writers refusing a genre the artist is not filed in (BS#3038).
 */
export const refileArtistInGenre = async (
  artist_id: number,
  genre_id: number,
  target: number,
  code_letters?: string,
  to_genre_id?: number
): Promise<ArtistRefileOutcome> => {
  // A destination equal to the source is no move at all.
  const moveTo = to_genre_id !== undefined && to_genre_id !== genre_id ? to_genre_id : undefined;
  const destGenre = moveTo ?? genre_id;
  assertRefileLettersAllowed(code_letters);
  let written: Record<string, unknown> | undefined;
  try {
    const outcome = await db.transaction(async (tx): Promise<ArtistRefileOutcome> => {
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${REFILE_ARTIST_LOCK_TIMEOUT_MS}ms'`));

      // Lock the artist's own row FIRST, before anything reads `code_letters`: the bucket is derived from it, so a card
      // read ahead of the lock can name a bucket a concurrent commit has already left. `artists` alone, never joined.
      const [lockedArtist] = await tx
        .select({ id: artists.id })
        .from(artists)
        .where(eq(artists.id, artist_id))
        .for('no key update');
      if (!lockedArtist) return { outcome: 'artist_not_found' };

      const card = await getArtistCardByIdInGenre(artist_id, genre_id, tx);
      if (!card) return { outcome: 'not_filed' };

      // A letters change needs `normalize(sent) !== normalize(stored)`: sending the stored value back is never one.
      const normalizeLetters = (value: string) => value.trim().toUpperCase();
      const sentLetters = code_letters === undefined ? undefined : normalizeLetters(code_letters);
      const newLetters =
        sentLetters !== undefined && sentLetters !== normalizeLetters(card.code_letters) ? sentLetters : undefined;
      const lettersChange = newLetters !== undefined;
      const destLetters = newLetters ?? card.code_letters;

      // Destination-shelf advisory lock, on every path: the row locks below only fence a bucket that already has rows,
      // so two artists moving into the same slot of an EMPTY bucket would both pass the occupancy check.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended('artist-code-bucket:' || ${destGenre}::text || ':' || ${destLetters}::text, 0))`
      );

      const bucket = await tx
        .select({
          artist_id: genre_artist_crossreference.artist_id,
          genre_id: genre_artist_crossreference.genre_id,
          code_number: genre_artist_crossreference.artist_genre_code,
          code_comp_letter: genre_artist_crossreference.code_comp_letter,
        })
        .from(genre_artist_crossreference)
        .where(or(eq(genre_artist_crossreference.artist_id, artist_id), inArtistCodeBucket(destLetters, destGenre)))
        .orderBy(asc(genre_artist_crossreference.genre_id), asc(genre_artist_crossreference.artist_id))
        .for('update');
      const own = bucket.find((row) => row.artist_id === artist_id && row.genre_id === genre_id);
      if (!own) return { outcome: 'not_filed' };
      if (own.code_comp_letter !== null) return { outcome: 'lettered_section' };
      // BS#3022: a Various Artists bucket is shared by every compilation in the genre, so re-numbering it moves them
      // all. Decided before the no-op return (resubmitting its own number is a refusal too) and, like it, with no UPDATE.
      if (isVariousArtists(card.code_letters)) return { outcome: 'various_artists_section' };

      if (lettersChange) {
        const ownMemberships = bucket.filter((row) => row.artist_id === artist_id);
        const strayRelease = (await tx.execute(
          sql`SELECT 1 FROM ${library} WHERE ${library.artist_id} = ${artist_id} AND ${library.genre_id} <> ${genre_id} LIMIT 1`
        )) as unknown as unknown[];
        if (ownMemberships.length > 1 || strayRelease.length > 0) {
          return {
            outcome: 'letters_shared',
            memberships: ownMemberships.map((row) => ({ genre_id: row.genre_id, code_artist_number: row.code_number })),
          };
        }
      }

      if (moveTo !== undefined) {
        // D3: a membership OR a release already at (artist, to). The release probe covers releases left without a
        // membership row, whose call numbers would collide with the ones moved in.
        const releaseAtDestination = (await tx.execute(
          sql`SELECT 1 FROM ${library} WHERE ${library.artist_id} = ${artist_id} AND ${library.genre_id} = ${moveTo} LIMIT 1`
        )) as unknown as unknown[];
        if (
          bucket.some((row) => row.artist_id === artist_id && row.genre_id === moveTo) ||
          releaseAtDestination.length > 0
        ) {
          return { outcome: 'already_filed' };
        }
      }

      const previous = own.code_number;
      const previous_letters = card.code_letters;
      const countReleases = async (): Promise<number> => {
        const rows = (await tx.execute(
          sql`SELECT count(*)::int AS n FROM ${library} WHERE ${library.artist_id} = ${artist_id} AND ${library.genre_id} = ${destGenre}`
        )) as unknown as { n: number }[];
        return Number(rows[0]?.n ?? 0);
      };

      if (!lettersChange && moveTo === undefined && previous === target) {
        return {
          outcome: 'unchanged',
          card: { ...card, code_artist_number: previous },
          previous,
          previous_letters,
          previous_genre_id: genre_id,
          releases_to_relabel: await countReleases(),
        };
      }

      // The self-exclusion is defense in depth: a co-owner of this artist's own number is answered by the `unchanged`
      // return above, so `own` can only appear here if the locked row and the owner read disagree.
      const owners = (await getArtistsByCode(destLetters, destGenre, target, tx)).filter(
        (owner) => owner.artist_id !== artist_id
      );
      if (owners.length > 0) {
        const first = owners[0];
        return {
          outcome: 'slot_taken',
          occupant: {
            id: first.artist_id,
            artist_name: first.artist_name,
            code_letters: first.code_letters,
            code_artist_number: target,
            code_comp_letter: first.code_comp_letter,
            genre_id: destGenre,
          },
        };
      }

      // D4 step 7: lock the moving release rows BEFORE the first UPDATE. Otherwise the `library` UPDATE would wait on a
      // row a concurrent `PATCH /library/:id` holds while this transaction already holds `library_watermark`, and that
      // editor (holding the row, waiting on the watermark in its statement trigger) closes a deadlock cycle.
      if (moveTo !== undefined) {
        await tx.execute(
          sql`SELECT ${library.id} FROM ${library} WHERE ${library.artist_id} = ${artist_id} AND ${library.genre_id} = ${genre_id} ORDER BY ${library.id} FOR NO KEY UPDATE`
        );
      }

      if (lettersChange) {
        await tx
          .update(artists)
          .set({ code_letters: destLetters, last_modified: sql`NOW()` })
          .where(eq(artists.id, artist_id));
      }
      if (moveTo !== undefined || previous !== target) {
        await tx
          .update(genre_artist_crossreference)
          .set({ genre_id: destGenre, artist_genre_code: target })
          .where(
            and(
              eq(genre_artist_crossreference.artist_id, artist_id),
              eq(genre_artist_crossreference.genre_id, genre_id)
            )
          );
      }
      const moved =
        moveTo === undefined
          ? []
          : await tx
              .update(library)
              .set({ genre_id: destGenre, last_modified: sql`NOW()` })
              .where(and(eq(library.artist_id, artist_id), eq(library.genre_id, genre_id)))
              .returning({ id: library.id });
      // On a move the destination was empty (the already-filed probe), so the moved rows ARE the releases to relabel.
      const releasesToRelabel = moveTo === undefined ? await countReleases() : moved.length;
      written = {
        artist_id,
        before: { code_letters: previous_letters, genre_id, code_artist_number: previous },
        after: { code_letters: destLetters, genre_id: destGenre, code_artist_number: target },
        releases_moved: moved.length,
      };

      return {
        outcome: 'refiled',
        card: { ...card, code_letters: destLetters, genre_id: destGenre, code_artist_number: target },
        previous,
        previous_letters,
        previous_genre_id: genre_id,
        releases_to_relabel: releasesToRelabel,
      };
    });
    // Logged after commit so a rolled-back write leaves no record; the reverse re-file is the undo this line enables.
    if (written) console.log(`[library.refile] ${JSON.stringify(written)}`);
    return outcome;
  } catch (error) {
    // A concurrent writer inserting the (artist, to) membership after the unlocked-row check: a row that does not exist
    // yet cannot be locked, so the unique index is the backstop.
    if (extractSqlState(error) === '23505' && extractConstraintName(error) === 'artist_genre_key') {
      return { outcome: 'already_filed' };
    }
    if (isLockContentionError(error)) {
      getErrorReporter().addBreadcrumb({
        category: 'library.refile',
        level: 'warning',
        message: 'POST /library/artists/:id/refile stood down on lock contention',
        data: { artist_id, genre_id, to_genre_id: moveTo, code_letters, code: extractSqlState(error) },
      });
      return { outcome: 'lock_unavailable' };
    }
    throw error;
  }
};

/**
 * BS#2562: `DELETE /library/artists/:id`. Mirrors `deleteAlbumFromDB`'s
 * transaction shape -- bounded `lock_timeout`, `FOR UPDATE` on the row being
 * deleted, a snapshot captured before any delete statement runs -- over a
 * much smaller dependent set: no digital assets, no second table to lock, and
 * no denylist.
 *
 * **No denylist, and the reason is narrower than it looks.** The release
 * denylist exists against RESURRECTION: `library-etl` re-selects upstream by
 * `legacy_release_id` and would re-create a row the librarian deleted. An
 * artist has no such upstream key, so nothing re-creates it, and a tombstone
 * would guard nothing.
 *
 * It does NOT follow that the delete leaves no trace worth keeping, and one
 * consequence lands on the restore. Deleting the artist frees its
 * `(code_letters, genre_id, artist_genre_code)` filing code immediately, and
 * `generateArtistNumber` assigns the next artist in that bucket by MAX+1 --
 * so the very next create can be handed the freed number. `artist_genre_key`
 * is unique on `(artist_id, genre_id)`, not on the code, so nothing at the
 * database level rejects the duplicate; `getArtistsByCode` exists precisely
 * because one code can have several owners. A restore that re-inserts the
 * captured `artist_genre_code` verbatim would therefore file two artists at
 * one shelf code, and with no tombstone there is no record from which to
 * detect it. **An artist restore must re-check the code before re-inserting
 * it** -- relocate and say so, the way the release restore relocates a
 * `code_number` whose slot was taken -- rather than trusting the snapshot.
 *
 * **Why one lock is enough.** Every FK that targets `artists.id` -- all
 * twelve of them, cascade and set-null dependents included -- fires its own
 * insert-side check by taking `FOR KEY SHARE` on the referenced `artists`
 * row. Holding `FOR UPDATE` on that one row for the whole transaction
 * therefore fences every concurrent INSERT that would create a NEW dependent
 * (a fresh `library` row, a fresh `artist_crossreference`, and so on)
 * against the count check below, the same way `deleteAlbumFromDB`'s
 * `library`-row lock fences a concurrent `digital_asset` INSERT. Unlike that
 * function, no SECOND lock is needed here: both snapshot children
 * (`genre_artist_crossreference`, `compilation_track_artist`) are depth-1 --
 * their own FK points straight at `artists.id` -- so there is no
 * intermediate table whose row needs locking the way `rotation` does for the
 * release delete's `rotation_urls` grandchild capture.
 *
 * **Migration `0155`'s cascade invitation is declined on purpose** (see that
 * migration's own comment, and WXYC/Backend-Service#2239/#2562): `schema.ts`
 * once declared `onDelete: 'cascade'` on `genre_artist_crossreference.artist_id`
 * and `artist_library_crossreference.artist_id`, but the deployed
 * constraints have been plain `NO ACTION` since migration 0022, and #2239
 * corrected the schema to match rather than arming a cascade the database
 * never had. Re-declaring it here would let a future change silently widen
 * this delete's blast radius; `deleteAlbumFromDB` set the precedent of
 * resolving dependents explicitly instead, and the refusals below mean this
 * endpoint gains nothing from a cascade even for the two FKs that already
 * have one (`artist_crossreference.source_artist_id` /
 * `.target_artist_id`) -- by the time the DELETE runs, both counted
 * predicates are zero, so there is nothing left for that CASCADE to do.
 *
 * **`genre_artist_crossreference` is deleted explicitly, in full**, before
 * the artist row: `artist_genre_key` is unique on `(artist_id, genre_id)`,
 * not on `artist_id` alone, so a legacy-imported multi-genre artist holds
 * more than one row, and this FK carries no `onDelete` at all -- a
 * single-row (or zero-row) delete would leave the rest to raise a raw
 * FK-violation 500 on the artist DELETE below.
 * `compilation_track_artist.track_artist_id` needs no explicit delete: it is
 * `ON DELETE set null` (see that column's schema comment, and
 * `ArtistDependentCounts.compilation_credit_count`'s doc comment above) and
 * resolves itself.
 */
export const deleteArtistFromDB = async (
  artist_id: number,
  actor: DeleteArtistActor = {}
): Promise<DeleteArtistOutcome> => {
  try {
    return await runDeleteArtistTransaction(artist_id, actor);
  } catch (error) {
    if (isLockContentionError(error)) {
      // Not an error condition worth a Sentry issue, matching
      // `deleteAlbumFromDB` -- a live writer held the row and this
      // transaction stood down on purpose. Breadcrumb only.
      getErrorReporter().addBreadcrumb({
        category: 'library.delete',
        level: 'warning',
        message: 'DELETE /library/artists/:id stood down on lock contention',
        data: { artist_id, code: extractSqlState(error) },
      });
      return { outcome: 'lock_unavailable' };
    }
    throw error;
  }
};

const runDeleteArtistTransaction = async (
  artist_id: number,
  actor: DeleteArtistActor
): Promise<DeleteArtistOutcome> => {
  return db.transaction(async (tx) => {
    // Deliberately below the default 1s `deadlock_timeout` -- see
    // `DELETE_ARTIST_LOCK_TIMEOUT_MS`. `SET LOCAL` only scopes inside an
    // explicit transaction under the postgres-js driver, which is where this
    // runs.
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${DELETE_ARTIST_LOCK_TIMEOUT_MS}ms'`));

    const existing = await tx
      .select({ id: artists.id })
      .from(artists)
      .where(eq(artists.id, artist_id))
      .limit(1)
      .for('update');
    if (existing.length === 0) {
      return { outcome: 'not_found' };
    }

    // The four refusal predicates, in the servlet's own order -- run inside
    // this transaction, after the FOR UPDATE above, so they see the same
    // locked snapshot the delete below acts on rather than a separate
    // pre-lock read a concurrent writer could have raced. Reuses
    // `getArtistDependentCounts` (BS#2597) rather than reimplementing its
    // predicates -- see this function's docstring for why one lock covers
    // all four. `compilation_credit_count` is deliberately not consulted
    // here: it never refuses (see `ArtistDependentCounts`'s doc comment).
    const counts = await getArtistDependentCounts(artist_id, tx);
    if (counts.release_count > 0) {
      return { outcome: 'has_releases', count: counts.release_count };
    }
    if (counts.cross_reference_source_count > 0) {
      return { outcome: 'has_crossreference_as_source', count: counts.cross_reference_source_count };
    }
    if (counts.cross_reference_target_count > 0) {
      return { outcome: 'has_crossreference_as_target', count: counts.cross_reference_target_count };
    }
    if (counts.library_cross_reference_count > 0) {
      return { outcome: 'has_library_crossreference', count: counts.library_cross_reference_count };
    }

    // Capture BEFORE any delete runs, per `captureCatalogDeleteSnapshot`'s own
    // contract -- a failed capture rolls the whole delete back with it. The
    // artist row plus the two dependents this transaction actually resolves:
    // every `genre_artist_crossreference` row (deleted explicitly below) and
    // every `compilation_track_artist` row this artist's own FK is about to
    // null out.
    //
    // That accounts for six of the twelve FKs targeting `artists.id`: four are
    // covered by the refusals above (`library.artist_id`,
    // `artist_library_crossreference.artist_id`,
    // `artist_crossreference.source/target_artist_id`) and these two are
    // captured. The remaining SIX columns are excluded, and they split two
    // ways rather than one:
    //
    //   - `artist_search_alias.artist_id`, `artist_similar_artists.artist_id`,
    //     `artist_station_plays.artist_id` are `ON DELETE cascade` -- the rows
    //     go, and each table is rebuilt by its own job. This is F1's
    //     (BS#2560) derived-four case.
    //   - `artist_search_alias.related_artist_id`,
    //     `concerts.headlining_artist_id`, `concert_performers.artist_id` are
    //     `ON DELETE set null` -- the rows SURVIVE with the link gone, which
    //     is F1's `album_review_submissions` case, not its derived one.
    //
    // Two pointers at `artists.id` carry no FK at all and so appear in no
    // census of the twelve: `artist_similar_artists.neighbors` and
    // `discogs_artist_similar_artists.neighbors` store
    // `{ artist_id, weight }` jsonb, and that stored jsonb IS the
    // `Concert.similar_artists` wire shape. Deleting an artist that appears as
    // someone else's neighbor leaves the dead id being served by `GET
    // /concerts` until the nightly enrichment overwrite clears it. Left
    // dangling deliberately -- rewriting every neighbor array would widen this
    // transaction across an unbounded row set for a value a scheduled job
    // recomputes anyway -- and recorded here so the next reader knows it was
    // considered. `UNRECOVERABLE_ARTIST_DEPENDENTS` is what tells the archive
    // reader the same thing.
    await captureCatalogDeleteSnapshot(tx, {
      entityKind: 'artist',
      entityId: artist_id,
      entityIdColumn: artists.id,
      children: [genre_artist_crossreference.artist_id, compilation_track_artist.track_artist_id],
      actor,
    });

    await tx.delete(genre_artist_crossreference).where(eq(genre_artist_crossreference.artist_id, artist_id));
    await tx.delete(artists).where(eq(artists.id, artist_id));

    // The same second, independent record `deleteAlbumFromDB` writes, and it
    // is the WEAKER of the two records here, not the only one: the
    // `catalog_delete_snapshot` row captured three statements above already
    // carries `actor_user_id`, `actor_email`, `actor_role` and `captured_at`,
    // and `GET /library/deleted` serves them. That row is the durable trace.
    //
    // This line is emitted INSIDE the transaction, so a rollback can leave a
    // log line behind with no deletion to match it -- the wrong way round for
    // an audit trail to fail, and the reason it must not be read as
    // authoritative on its own. It is kept because it lands in the request log
    // with the surrounding request context, which the snapshot row has no
    // column for.
    console.warn(
      '[Library] artist hard delete',
      JSON.stringify({
        artist_id,
        actor_user_id: actor.userId ?? null,
        actor_email: actor.email ?? null,
        actor_role: actor.role ?? null,
      })
    );
    getErrorReporter().addBreadcrumb({
      category: 'library.delete',
      level: 'warning',
      message: 'DELETE /library/artists/:id hard-deleted an artist',
      data: { artist_id, actor_user_id: actor.userId ?? null },
    });

    return { outcome: 'deleted' };
  });
};

export type ArtistReleaseRow = {
  id: number;
  last_modified: Date;
  format_name: string;
  genre_id: number;
  code_letters: string;
  code_artist_number: number;
  code_comp_letter: string | null;
  code_number: number;
  code_volume_letters: string | null;
  album_title: string;
  alternate_artist_name: string | null;
};

/**
 * Join chain for one artist's release table (BS#2156). Shared verbatim by the
 * page query and its `total` count so the two can never disagree about which
 * rows are in scope.
 *
 * The `genre_artist_crossreference` join keys on BOTH `artist_id` AND
 * `library.genre_id`, matching `library_artist_view` (schema.ts),
 * `LIBRARY_VIEW_PROJECTION` above, and `getBinFromDB` (djs.service.ts). That
 * pair is not decoration: `artist_genre_code` (the `code_artist_number` half of
 * the call number) is GENRE-SCOPED, so an artist filed under several genres has
 * a different one per genre. Dropping the genre dimension makes the projected
 * call number incomplete and its rows mutually indistinguishable — artist 1087
 * ('Various Artists') spans 14 genres across 3,107 library rows, 2,961 of which
 * share a `code_number` with a sibling. `getArtistCardById` cannot supply the
 * missing piece either: it deliberately collapses to the lowest-`genre_id`
 * crossreference row.
 *
 * `genre_id` is OPTIONAL and scopes the row SET as well (BS#2637). Omitted,
 * the predicate is `artist_id` alone -- exactly what it was before the
 * parameter existed, not an `and()` of one condition, so a caller that does
 * not ask for a genre gets the same rows it got before. Supplied, it answers
 * ONE of a multi-genre artist's shelves: artist 431 ('Isis') is two unrelated
 * bands, a hip-hop act filed `IS 1` under Hiphop and a metal band filed
 * `IS 13` under Rock, and an `artist_id`-only page lists both on whichever
 * card the librarian opened. Filtering `library.genre_id` is sufficient
 * because the crossreference join above already keys on it, so the scope
 * cannot reintroduce a row from the other genre through that join.
 */
const artistReleasesQuery = (artist_id: number, genre_id?: number) =>
  db
    .select({
      id: library.id,
      last_modified: library.last_modified,
      format_name: format.format_name,
      genre_id: library.genre_id,
      code_letters: artists.code_letters,
      code_artist_number: genre_artist_crossreference.artist_genre_code,
      code_comp_letter: genre_artist_crossreference.code_comp_letter,
      code_number: library.code_number,
      code_volume_letters: library.code_volume_letters,
      album_title: library.album_title,
      alternate_artist_name: library.alternate_artist_name,
    })
    .from(library)
    .innerJoin(artists, eq(artists.id, library.artist_id))
    .innerJoin(format, eq(format.id, library.format_id))
    .innerJoin(
      genre_artist_crossreference,
      and(
        eq(genre_artist_crossreference.artist_id, library.artist_id),
        eq(genre_artist_crossreference.genre_id, library.genre_id)
      )
    )
    .where(
      genre_id === undefined
        ? eq(library.artist_id, artist_id)
        : and(eq(library.artist_id, artist_id), eq(library.genre_id, genre_id))
    );

/**
 * BS#2156: the release table on `/wxycdb`'s artist card
 * (`LibraryReleaseAccessor.getLibraryReleasesForArtist`) -- last-modified,
 * format, the full call number (`code_letters` off `artists`,
 * `code_artist_number` off the genre crossreference, `code_number` +
 * `code_volume_letters` off `library`), title, and alternate artist name.
 * Not sourced from `library_artist_view`: that view omits `last_modified` and
 * `alternate_artist_name`, so this joins the same underlying tables directly,
 * scoped to one artist instead of one album.
 *
 * Ordered by shelf order -- the physical filing order of the card catalog.
 * `code_number` ALONE is not that order and is not even deterministic: 4,179 of
 * 64,193 library rows share a `code_number` with a sibling under the same
 * artist, so the tiebreak carries `code_volume_letters` (the other half of the
 * physical call number, already projected here) and finally `id` as a total
 * order.
 *
 * `code_volume_letters` sorts `ASC NULLS FIRST` explicitly. Postgres's `ASC`
 * default is NULLS LAST, but the legacy query this mirrors
 * (`LibraryCatalogServlet.java:130-133`, `ORDER BY LR.CALL_NUMBERS ASC,
 * LR.CALL_LETTERS ASC`) runs on MySQL, where `ASC` is NULLS FIRST -- a bare
 * `asc()` here would put a lettered volume (`R 7A`, `R 7B`) ahead of its own
 * unlettered `R 7` within the same `code_number`, the reverse of the shelf.
 *
 * Offset-paginated, matching `GET /library/query`'s `page`/`limit` convention:
 * an unbounded projection hands any `catalog:read` DJ ~3,107 rows (~0.5-1 MB
 * of JSON) for artist 1087 on a freely repeatable request.
 */
export const getReleasesForArtist = async (
  artist_id: number,
  page: number,
  limit: number,
  genre_id?: number
): Promise<ArtistReleaseRow[]> => {
  return artistReleasesQuery(artist_id, genre_id)
    .orderBy(asc(library.code_number), sql`${library.code_volume_letters} ASC NULLS FIRST`, asc(library.id))
    .limit(limit)
    .offset(page * limit);
};

/**
 * Total release count for `getReleasesForArtist`'s page envelope (same join
 * scope). `genre_id` must be passed through whenever the page was scoped:
 * both read `artistReleasesQuery` so the predicate cannot drift, but a caller
 * that scopes only one of the two serves a filtered page under an unfiltered
 * `total` and a `totalPages` that overstates it.
 */
export const countReleasesForArtist = async (artist_id: number, genre_id?: number): Promise<number> => {
  const response = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(artistReleasesQuery(artist_id, genre_id).as('artist_releases'));

  return Number(response[0]?.count ?? 0);
};

/**
 * The two legacy cross-reference collections, read-only.
 *
 * `/wxycdb`'s admin menu carries two whole-collection views with no successor
 * anywhere in this service — `xrefsToLibraryCodes.jsp` over
 * `artist_crossreference` (artist -> artist, tubafrenzy's
 * `LIBRARY_CODE_CROSS_REFERENCE`) and `xrefsToLibraryReleases.jsp` over
 * `artist_library_crossreference` (artist -> release, tubafrenzy's
 * `RELEASE_CROSS_REFERENCE`). Both are READ paths only, and deliberately so:
 * WXYC/wiki#89 decision D5 freezes the artist-code cross-references at the
 * tubafrenzy cutover ("post-cutover artists don't gain aliases; unfreezing is
 * a future ticket") and drops the release cross-references outright. Adding a
 * write path here would unfreeze a set that decision deliberately froze.
 *
 * Both collections are small and bounded by that freeze — the 2026-08-11
 * prod measurement on WXYC/wiki#89 has 78 rows in `artist_crossreference`
 * (rising to at most 119, the source table's full size, once
 * `scripts/audit/bs_2117_crossref_backfill.sql` has loaded its 110 resolvable
 * pairs) and 22 in `artist_library_crossreference`. They are nonetheless
 * paginated rather than served whole: `jobs/library-etl` still upserts into
 * both on a 30-minute cron until the cutover, so the ceiling is a decision
 * rather than a constraint the query can rely on, and the page/limit envelope
 * costs a caller that wants everything exactly one parameter.
 */
const sourceArtist = alias(artists, 'source_artist');
const targetArtist = alias(artists, 'target_artist');

export type ArtistCrossReferenceRow = {
  source_artist_id: number;
  source_artist_name: string;
  target_artist_id: number;
  target_artist_name: string;
  target_code_letters: string;
  target_code_genre_id: number | null;
  target_code_artist_number: number | null;
  target_code_comp_letter: string | null;
  comment: string | null;
};

/**
 * One column of the TARGET artist's lowest-`genre_id` filing, as a correlated
 * scalar subquery.
 *
 * `artist_genre_key` is unique on `(artist_id, genre_id)` rather than on
 * `artist_id`, so a legacy artist filed under several genres owns several
 * `artist_genre_code`s — a join would fan one cross-reference row out into
 * several. `ORDER BY genre_id ASC LIMIT 1` collapses to the lowest `genre_id`,
 * matching `getArtistCardById`, so the code this view shows for an artist is
 * the code that artist's own card shows.
 *
 * Both projected columns go through this helper rather than being written out
 * twice, so `target_code_genre_id` and `target_code_artist_number` are
 * guaranteed to describe the SAME filing: the uniqueness of
 * `artist_genre_key` means "lowest `genre_id`" names exactly one row, and both
 * subqueries read it. Null for an artist with no `genre_artist_crossreference`
 * row at all.
 */
const targetLowestGenreFiling = <T extends number | string>(
  column: 'genre_id' | 'artist_genre_code' | 'code_comp_letter'
) => sql<T | null>`(
        SELECT gac.${sql.raw(column)}
        FROM ${genre_artist_crossreference} AS gac
        WHERE gac.artist_id = ${targetArtist.id}
        ORDER BY gac.genre_id ASC
        LIMIT 1
      )`;

/**
 * Join chain for `xrefsToLibraryCodes.jsp`'s four columns. Shared verbatim by
 * the page query and its `total` so the two cannot disagree about scope, the
 * same arrangement `artistReleasesQuery` uses.
 *
 * Both FKs are `NOT NULL` and `ON DELETE CASCADE` to `artists`, so neither
 * INNER JOIN can drop a row that the base table holds.
 *
 * Only the TARGET carries a call number, matching the JSP: its
 * "Cross-Referencing Artist" column renders a bare presentation name and its
 * "Cross-Referenced Library Code" column renders code + name.
 *
 * `target_code_genre_id` ships alongside the number, and has to. The JSP's
 * code column is `ArtistLibraryCode.getFullLibraryCode()` —
 * `genreName + " " + callLetters + " " + callNumbers`, e.g. `Rock BA 42` —
 * because a tubafrenzy cross-reference points at one `LIBRARY_CODE` row, which
 * IS one `(artist, genre)` placement. `artist_crossreference` stores only the
 * two artist ids (`jobs/library-etl` resolves by name plus `code_letters`;
 * `scripts/audit/bs_2117_crossref_backfill.sql` documents the rule), so the
 * placement the librarian chose is not recoverable and the subquery above
 * substitutes the lowest `genre_id`. Projecting that `genre_id` is what lets a
 * client label the filing it actually got instead of rendering a bare `BA 7`
 * where the JSP rendered `Jazz BA 7` — and it keeps this row consistent with
 * `ArtistCardRow` and `ReleaseCrossReferenceRow`, the other two call-number
 * projections in this service, both of which carry `genre_id`. The collapse
 * itself remains a divergence from the JSP, documented on both paths in
 * `app.yaml`.
 */
const artistCrossReferencesQuery = () =>
  db
    .select({
      source_artist_id: artist_crossreference.source_artist_id,
      source_artist_name: sourceArtist.artist_name,
      target_artist_id: artist_crossreference.target_artist_id,
      target_artist_name: targetArtist.artist_name,
      target_code_letters: targetArtist.code_letters,
      target_code_genre_id: targetLowestGenreFiling<number>('genre_id'),
      target_code_artist_number: targetLowestGenreFiling<number>('artist_genre_code'),
      target_code_comp_letter: targetLowestGenreFiling<string>('code_comp_letter'),
      comment: artist_crossreference.comment,
    })
    .from(artist_crossreference)
    .innerJoin(sourceArtist, eq(sourceArtist.id, artist_crossreference.source_artist_id))
    .innerJoin(targetArtist, eq(targetArtist.id, artist_crossreference.target_artist_id));

/**
 * One page of `artist_crossreference`, alphabetical by the cross-referencing
 * artist.
 *
 * **The PG mirror** has no primary key and no timestamp — its only unique
 * constraint is `artist_crossref_source_target` on the FK pair — so the sort
 * carries both FK columns after the name to reach a total order. Without that,
 * two artists sharing a `artist_name` (the legacy catalog has several) would
 * order arbitrarily and rows could repeat or vanish across page boundaries.
 * The name itself sorts under the database's default collation, which is what a
 * librarian reading an alphabetical list expects; determinism comes from the
 * id tiebreak, not from the collation.
 *
 * That is a property of the mirror, NOT of the upstream. tubafrenzy's
 * `LIBRARY_CODE_CROSS_REFERENCE` declares `PRIMARY KEY (ID)`,
 * `TIME_LAST_MODIFIED bigint` and `TIME_CREATED bigint`
 * (`scripts/dev/fixtures/wxycmusic-fixture.sql:251-257`), and the JSP's listing
 * is `findAllByModifiedDesc()` — `ORDER BY TIME_LAST_MODIFIED DESC`. So the
 * order a librarian actually worked in was newest-edit-first, and alphabetical
 * here is a DIFFERENT VIEW rather than a substitute for an order that never
 * existed. `jobs/library-etl`'s `fetchLegacyArtistCrossRefs` simply never
 * selects those three columns, which is why the mirror lacks them. Recovering
 * them is tracked separately and is time-bounded by the final tubafrenzy
 * mysqldump (see the `app.yaml` note on both paths); it is deliberately out of
 * scope here.
 */
export const getArtistCrossReferences = async (page: number, limit: number): Promise<ArtistCrossReferenceRow[]> => {
  return artistCrossReferencesQuery()
    .orderBy(
      asc(sourceArtist.artist_name),
      asc(artist_crossreference.source_artist_id),
      asc(artist_crossreference.target_artist_id)
    )
    .limit(limit)
    .offset(page * limit);
};

/** Total row count for `getArtistCrossReferences`' page envelope (same join scope). */
export const countArtistCrossReferences = async (): Promise<number> => {
  const response = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(artistCrossReferencesQuery().as('artist_cross_references'));

  return Number(response[0]?.count ?? 0);
};

const referencingArtist = alias(artists, 'referencing_artist');
const releaseArtist = alias(artists, 'release_artist');

export type ReleaseCrossReferenceRow = {
  artist_id: number;
  artist_name: string;
  library_id: number;
  album_title: string;
  album_artist_name: string | null;
  alternate_artist_name: string | null;
  format_name: string;
  genre_id: number;
  code_letters: string;
  code_artist_number: number | null;
  code_comp_letter: string | null;
  code_number: number;
  code_volume_letters: string | null;
  comment: string | null;
};

/**
 * Join chain for `xrefsToLibraryReleases.jsp`'s five columns, shared by the
 * page query and its `total`.
 *
 * TWO artist rows per cross-reference, aliased apart because they are usually
 * different artists: `referencing_artist` is the artist the cross-reference
 * hangs off (`artist_library_crossreference.artist_id`), `release_artist` is
 * whoever the cross-referenced release is filed under (`library.artist_id`).
 * That difference is the whole point of the table — "Barry Black" pointing at
 * an Eric Bachmann release — so collapsing them would lose the association
 * the row records. The call number belongs to the RELEASE, hence
 * `release_artist.code_letters`.
 *
 * `genre_artist_crossreference` is LEFT joined, unlike `artistReleasesQuery`'s
 * INNER join of the same pair. There the join is a scoping predicate over one
 * artist's shelf; here it supplies one display column, and this endpoint's job
 * is to show a frozen legacy set in full. An artist missing its genre
 * crossreference row would silently drop its cross-reference from a list
 * nothing else in the system can reproduce. The key is still the
 * `(artist_id, genre_id)` PAIR, because `artist_genre_code` is genre-scoped,
 * so the join cannot fan out.
 *
 * `album_artist_name` COALESCEs `library.artist_name` over the joined artist,
 * matching `getCatalogExportRows` — the denormalized column is the ETL's own
 * value for the release and wins where it is present.
 */
const releaseCrossReferencesQuery = () =>
  db
    .select({
      artist_id: artist_library_crossreference.artist_id,
      artist_name: referencingArtist.artist_name,
      library_id: artist_library_crossreference.library_id,
      album_title: library.album_title,
      album_artist_name: sql<string | null>`COALESCE(${library.artist_name}, ${releaseArtist.artist_name})`,
      alternate_artist_name: library.alternate_artist_name,
      format_name: format.format_name,
      genre_id: library.genre_id,
      code_letters: releaseArtist.code_letters,
      code_artist_number: genre_artist_crossreference.artist_genre_code,
      code_comp_letter: genre_artist_crossreference.code_comp_letter,
      code_number: library.code_number,
      code_volume_letters: library.code_volume_letters,
      comment: artist_library_crossreference.comment,
    })
    .from(artist_library_crossreference)
    .innerJoin(referencingArtist, eq(referencingArtist.id, artist_library_crossreference.artist_id))
    .innerJoin(library, eq(library.id, artist_library_crossreference.library_id))
    .innerJoin(releaseArtist, eq(releaseArtist.id, library.artist_id))
    .innerJoin(format, eq(format.id, library.format_id))
    .leftJoin(
      genre_artist_crossreference,
      and(
        eq(genre_artist_crossreference.artist_id, library.artist_id),
        eq(genre_artist_crossreference.genre_id, library.genre_id)
      )
    );

/**
 * One page of `artist_library_crossreference`, alphabetical by the
 * cross-referencing artist.
 *
 * Same no-primary-key situation as `getArtistCrossReferences`, and the same
 * caveat: it is true of the PG MIRROR, not of the upstream. The unique
 * constraint here is `library_id_artist_id` over the FK pair, so both FK
 * columns follow the name to make the order total and the pages stable.
 * tubafrenzy's `RELEASE_CROSS_REFERENCE` has `PRIMARY KEY (ID)` plus
 * `TIME_LAST_MODIFIED` / `TIME_CREATED`
 * (`scripts/dev/fixtures/wxycmusic-fixture.sql:291-297`) and its JSP likewise
 * lists via `findAllByModifiedDesc()`; `fetchLegacyReleaseCrossRefs` never
 * selects them.
 */
export const getReleaseCrossReferences = async (page: number, limit: number): Promise<ReleaseCrossReferenceRow[]> => {
  return releaseCrossReferencesQuery()
    .orderBy(
      asc(referencingArtist.artist_name),
      asc(artist_library_crossreference.artist_id),
      asc(artist_library_crossreference.library_id)
    )
    .limit(limit)
    .offset(page * limit);
};

/** Total row count for `getReleaseCrossReferences`' page envelope (same join scope). */
export const countReleaseCrossReferences = async (): Promise<number> => {
  const response = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(releaseCrossReferencesQuery().as('release_cross_references'));

  return Number(response[0]?.count ?? 0);
};

/** One entity captured by a delete, as `GET /library/deleted` (BS#2561) renders it. */
export type DeletedArchiveEntity = {
  entity_kind: string;
  table: string;
  row: Record<string, unknown> | null;
  /**
   * Per-child ROW COUNTS, not the rows (BS#2561 F2a review finding 1) — see
   * `childCounts` below for why.
   */
  children: Record<string, number>;
};

export type DeletedArchiveBatch = {
  batch_id: string;
  captured_at: Date;
  /**
   * Deliberately omits `catalog_delete_snapshot.actor_email`, which the
   * capture DOES store. `docs/pii.md` classifies `auth_user.email` as PII and
   * permits three read-site categories — authentication internals, roster
   * admin, email delivery — and an archive listing is none of them. dj-site
   * resolves a `user_id` to a display name through roster admin, which IS a
   * permitted site, so projecting the denormalized copy here would buy nothing
   * and would make this the column's first read site ever. Keep it that way:
   * the capture exists so a restore can attribute the delete, not so an
   * endpoint can echo an address.
   */
  actor: { user_id: string | null; role: string | null };
  entities: DeletedArchiveEntity[];
  unrecoverable: readonly string[];
  /**
   * Whether `POST /library/deleted/{batchId}/restore` may be attempted on this
   * batch (BS#2616) — `false` for a batch holding any `entity_kind`
   * outside `RESTORABLE_ENTITY_KINDS`, the same set the restore endpoint
   * refuses against, so the two cannot drift. An `artist` batch reads
   * `false` today: the artist delete writes one, but no replay plan exists
   * for it (see `RESTORE_PLAN`'s docstring). A multi-entity batch is
   * restorable only if EVERY entity it holds is, since the restore is
   * batch-scoped and refuses the whole batch on the first kind it can't
   * replay. Also `false` for a batch whose rows read back empty (a paging
   * defect, not a real zero-entity batch — `[].every(...)` is vacuously
   * true, which is the wrong default here) and for a batch whose captured
   * envelope is missing its entity row — the same corruption the restore
   * endpoint's `!plan || !envelope.entity.row` branch 500s on.
   *
   * **What this does NOT promise:** that a restore attempt will succeed.
   * `restorable: true` means "this batch's kind has a working replay plan
   * and a parseable envelope", not "this row will restore" — a restorable
   * batch can still answer `already_restored` (the wire name), `resolution_required`
   * (a shelf-slot conflict needing a client decision), `lock_unavailable`
   * (retryable), or `missing_reference` (a restored row's `NO ACTION`
   * reference to a row deleted since; PERMANENT today, since no endpoint puts
   * the missing row back under its captured id).
   * For the kind half, `false` IS a hard guarantee: the endpoint refuses every
   * batch holding an `entity_kind` outside `RESTORABLE_ENTITY_KINDS` with
   * `409 unrestorable_kind` before any row lock or write (BS#2616 follow-up
   * review finding 7). An envelope-corrupt batch also reads `false`, but
   * the kind check runs first: one holding an unrestorable kind still gets that
   * 409, and only one whose kinds all pass takes the lock and answers 500.
   */
  restorable: boolean;
};

/**
 * Name fields a librarian would recognize a deleted card by. Not field-scoped
 * like `GET /library/query`'s `q` — `catalog_delete_snapshot.captured` is
 * jsonb with no indexed text column, and the volume (a handful of deletes a
 * week, read a few times a month) doesn't justify extracting and indexing one
 * (BS#2561 decision comment).
 */
const DELETED_ARCHIVE_NAME_FIELDS = ['album_title', 'artist_name', 'alternate_artist_name'] as const;

// Parenthesized even though it is used as the sole predicate today: `sql.join`
// over `OR` composes wrong under a future `and(...)` otherwise (`a OR b AND c`
// binds tighter than the caller would expect). `ilikeEscaped` (not a bare
// ILIKE) so `%`/`_` in a librarian's search are matched literally rather than
// treated as wildcards, matching every other user-supplied ILIKE in this file.
const deletedArchiveSearchCondition = (search: string): SQL =>
  sql`(${sql.join(
    DELETED_ARCHIVE_NAME_FIELDS.map((field) =>
      ilikeEscaped(sql`${catalog_delete_snapshot.captured}->'entity'->'row'->>${field}`, search, 'contains')
    ),
    sql` OR `
  )})`;

/**
 * Projects a captured envelope's `children` from full rows to per-table
 * COUNTS (BS#2561 F2a review finding 1). `captureCatalogDeleteSnapshot`
 * reads every child with an UNPROJECTED `tx.select()` — correctly, because a
 * restore needs every column: `bins.dj_id`/`track_title`, `reviews.author`
 * plus the full review text, `album_critic_reviews.author`, and so on. That
 * is the capture's job, not this listing's. `GET /library/deleted` is
 * gated at `catalog: ['write']` only — the delete's own bar, not anything
 * that vets a principal to read who binned a release or another DJ's review
 * authorship — so handing back the envelope wholesale would make every
 * catalog-write principal a cross-user reader of that content. This is the
 * ADR-0011 standard `catalog_delete_snapshot`'s own docstring already
 * applies to `album_review_submissions` ("any second reader must carry the
 * same exclusion"), applied here to a second READ SURFACE instead of a
 * second captured table: a librarian sees "this release had 3 bin entries
 * and 1 review", never the bin entries or the review text themselves. Do
 * not "simplify" this back to echoing `envelope.children` — the capture
 * side (`captureCatalogDeleteSnapshot`, `catalog-delete-snapshot.ts`) is what
 * the restore endpoint reads, and it stays unprojected on purpose; only this
 * listing's projection changes here.
 * `Array.isArray` guards a malformed `children` value the same way
 * `parseCapturedEnvelope` itself does — a count of 0 rather than a thrown
 * error for one archive row.
 */
const childCounts = (children: Record<string, unknown[]>): Record<string, number> =>
  Object.fromEntries(Object.entries(children).map(([table, rows]) => [table, Array.isArray(rows) ? rows.length : 0]));

/**
 * One page of `GET /library/deleted`, newest batch first. Rows in
 * `catalog_delete_snapshot` group by `batch_id`: `captureCatalogDeleteSnapshot`
 * writes one row per captured entity, and a caller deleting several entities
 * under one delete passes the same `batchId` to each call so the rows group
 * together.
 *
 * Two queries, not one, so a page boundary can never split a batch across two
 * pages: the first pages DISTINCT `batch_id`s (`search`, when given, filters
 * this query — a batch qualifies if any one of its rows' entity matches), the
 * second fetches every row belonging to just that page's batch ids.
 *
 * `captured_at` in the first query is `max()` over the rows THIS query saw —
 * every row when `search` is absent, only the matching ones when it's
 * present. **No writer produces a multi-entity batch, so the `max` has one
 * input either way.** Both deletes capture exactly one entity: the release
 * delete captures one release, and the artist delete refuses outright on any
 * release the artist holds, so it can never capture the artist together with
 * its releases. A writer that did group several would make this read report
 * the matching entity's `captured_at` under a `search` rather than the batch's
 * own — the rows all being written in one transaction, the values are
 * identical anyway, so the difference is in the reasoning, not the result.
 */
export const getDeletedArchivePage = async (
  page: number,
  limit: number,
  search?: string
): Promise<DeletedArchiveBatch[]> => {
  const condition = search ? deletedArchiveSearchCondition(search) : undefined;

  const batchPage = await db
    .select({
      batch_id: catalog_delete_snapshot.batch_id,
      captured_at: sql<Date>`max(${catalog_delete_snapshot.captured_at})`,
    })
    .from(catalog_delete_snapshot)
    .where(condition)
    .groupBy(catalog_delete_snapshot.batch_id)
    .orderBy(desc(sql`max(${catalog_delete_snapshot.captured_at})`), desc(sql`max(${catalog_delete_snapshot.id})`))
    .limit(limit)
    .offset(page * limit);

  if (batchPage.length === 0) {
    return [];
  }

  const rows: CatalogDeleteSnapshot[] = await db
    .select()
    .from(catalog_delete_snapshot)
    .where(
      inArray(
        catalog_delete_snapshot.batch_id,
        batchPage.map((batch) => batch.batch_id)
      )
    );

  const rowsByBatch = new Map<string, CatalogDeleteSnapshot[]>();
  for (const row of rows) {
    rowsByBatch.set(row.batch_id, [...(rowsByBatch.get(row.batch_id) ?? []), row]);
  }

  return batchPage.map(({ batch_id, captured_at }) => {
    const ordered = orderBatchEntities(rowsByBatch.get(batch_id) ?? []);
    const [primary] = ordered;
    // Parsed once per row and reused below for both `entities` and
    // `restorable` (BS#2616 follow-up review, finding 7) -- the envelope
    // read was already happening for the `entities` projection, so folding
    // `restorable` into the same pass costs nothing extra and lets it see
    // the same `row` a corrupt envelope would leave null, not just the
    // entity_kind.
    const parsed = ordered.map((row) => ({ row, envelope: parseCapturedEnvelope(row.captured) }));
    return {
      batch_id,
      captured_at,
      actor: {
        user_id: primary?.actor_user_id ?? null,
        role: primary?.actor_role ?? null,
      },
      entities: parsed.map(({ row, envelope }) => ({
        entity_kind: row.entity_kind,
        table: envelope.entity.table,
        row: envelope.entity.row,
        children: childCounts(envelope.children),
      })),
      // Computed from the kinds this batch actually holds, not a constant:
      // a release and an artist lose entirely different dependents, and
      // handing an artist batch the release list would name tables the
      // delete never touched while staying silent about the five it did.
      unrecoverable: unrecoverableDependentsForKinds(ordered.map((row) => row.entity_kind)),
      // Two conservative-default corrections over the original `ordered.every(...)`
      // (BS#2616 follow-up review, findings 6 & 7):
      //   - `parsed.length > 0 &&` -- `Array.prototype.every` is vacuously true
      //     on an empty array, so a batch whose rows read back empty (the
      //     `rowsByBatch.get(batch_id) ?? []` fallback above) reported
      //     `restorable: true`, the opposite of this field's conservative
      //     default.
      //   - `envelope.entity.row !== null` -- `restorable` was decided on
      //     `entity_kind` alone, so a `library` batch whose captured envelope
      //     is corrupt (the same `entity.row === null` shape the restore
      //     endpoint's `!plan || !envelope.entity.row` branch 500s on) still
      //     listed as restorable, promising a restore the endpoint could not
      //     perform. Reuses the envelope already parsed above -- no extra read.
      restorable:
        parsed.length > 0 &&
        parsed.every(({ row, envelope }) => isRestorableEntityKind(row.entity_kind) && envelope.entity.row !== null),
    };
  });
};

/** Total batch count for `getDeletedArchivePage`'s page envelope (same search scope). */
export const countDeletedArchiveBatches = async (search?: string): Promise<number> => {
  const condition = search ? deletedArchiveSearchCondition(search) : undefined;
  const response = await db
    .select({ count: sql<number>`count(distinct ${catalog_delete_snapshot.batch_id})::int` })
    .from(catalog_delete_snapshot)
    .where(condition);

  return Number(response[0]?.count ?? 0);
};

// ---------------------------------------------------------------------------
// POST /library/deleted/:batchId/restore — BS#2585 (F2b), the write half of
// the archive listing above. The envelope reading is NOT re-implemented here:
// `parseCapturedEnvelope` and `orderBatchEntities`
// (`shared/database/src/catalog-delete-envelope.ts`) are the single reader,
// and this block is that module's second consumer.
// ---------------------------------------------------------------------------

/**
 * Serializes one restore against another, database-wide, for the whole
 * transaction. It is NOT a substitute for the row locks below — it exists for
 * the one thing a row lock cannot fence: the `next_free_code` arm reads
 * `MAX(code_number)` off a shelf and then inserts at `MAX + 1`, and Postgres
 * takes no lock that stops a second transaction reading the same MAX before
 * either insert lands. Two restores under one artist would then both claim the
 * same "free" slot — the exact read-then-insert race
 * `jobs/library-call-number-dedup/README.md` blames for the duplicate slots it
 * exists to clean up.
 *
 * Honest about what it does not cover: `POST /library` does not take this lock
 * (it calls `generateAlbumCodeNumber` and inserts, unlocked, by design — see
 * that function), so a librarian filing a new release at the same instant can
 * still land on the code a restore just picked. `generateAlbumCodeNumber`
 * becoming genre-scoped (BS#2587) widened this from a collision reachable
 * only for a single-genre artist to one reachable for any artist, since both
 * computations now key the same `(artist_id, genre_id)` shelf. Closing that
 * needs the uniqueness constraint on the slot tuple, which is step 4 of the
 * dedup job's README, not a lock this endpoint can take unilaterally.
 * Restores are rare and hand-driven, so serializing all of them behind one
 * key costs nothing.
 *
 * The key is allocated in the `ADVISORY_LOCK_KEYS` registry, which documents the shared lock space.
 */
export const RESTORE_BATCH_ADVISORY_LOCK_KEY = ADVISORY_LOCK_KEYS.restoreBatch;

/**
 * Same sub-`deadlock_timeout` bound, for the same reason, as
 * {@link DELETE_ALBUM_LOCK_TIMEOUT_MS} — see `SUB_DEADLOCK_LOCK_TIMEOUT_MS`'s
 * docstring for why the number lives in one place. It bounds the advisory-lock
 * wait too: `lock_timeout` applies to every lock the lock manager hands out,
 * advisory locks included, so a restore contending with anything at all gives
 * up with a retryable `55P03` (→ 503) rather than hanging or aborting the
 * other side.
 */
export const RESTORE_BATCH_LOCK_TIMEOUT_MS = SUB_DEADLOCK_LOCK_TIMEOUT_MS;

/** The two real answers to "your call code is taken now" — see `restoreDeletedBatch`. */
export type RestoreCodeResolution = 'next_free_code' | 'decline';

/** One captured entity whose call-number slot is occupied at restore time. */
export type RestoreSlotConflict = {
  /** `catalog_delete_snapshot.entity_id` — the `library.id` the card had when it was deleted. */
  entity_id: number;
  artist_id: number;
  genre_id: number;
  /** The card's ORIGINAL code number, still on the archive record whichever arm runs. */
  code_number: number;
  code_volume_letters: string | null;
  /** `library.id` of the release holding that slot today. */
  occupied_by_library_id: number;
  /** What the `next_free_code` arm would file the card under. */
  next_free_code_number: number;
};

/**
 * One way a restore departed from its snapshot: a `SET_NULL_REFERENCES` column
 * written NULL, or a captured row left out because its `CASCADE_DROP_REFERENCES`
 * parent is gone. Ids only, never names — `captured_value` is a string because
 * `auth_user.id` is text. Mirrors `RestoreDeviation` in `@wxyc/shared`'s `api.yaml`.
 */
export type RestoreDeviation = {
  kind: 'nulled' | 'dropped';
  table: string;
  row_id: number | null;
  /** The reference column that was nulled; `null` for a dropped row. */
  column: string | null;
  /** The referenced id the snapshot carried for that column (for `dropped`, the missing parent's id). */
  captured_value: string;
};

/**
 * The first captured reference whose `REFUSE_REFERENCES` target is gone.
 * Mirrors `RestoreMissingReferenceRefusal` in `@wxyc/shared`'s `api.yaml`
 * (this service stays on `@wxyc/shared` 5.x, so the shape is restated here).
 */
export type RestoreMissingReference = {
  table: string;
  /** The captured row's primary key; null for `artist_library_crossreference`, which has none. */
  row_id: number | null;
  column: string;
  target_table: string;
  captured_value: string;
};

export type RestoredEntity = {
  entity_kind: string;
  entity_id: number;
  table: string;
  /** The code the card came back under, non-null ONLY on the `next_free_code` arm. */
  relocated_code_number: number | null;
  /** Child table name -> rows actually re-inserted; a row left out of the replay is in `deviations`, not here. */
  children: Record<string, number>;
  /** Every way this entity's replay departed from the snapshot; empty when none did. */
  deviations: RestoreDeviation[];
};

export type RestoreBatchOutcome =
  | { outcome: 'not_found' }
  | { outcome: 'unrestorable_kind'; entity_kind: string }
  | { outcome: 'already_present'; entity_ids: number[] }
  | { outcome: 'resolution_required'; conflicts: RestoreSlotConflict[] }
  | { outcome: 'declined'; conflicts: RestoreSlotConflict[] }
  | { outcome: 'lock_unavailable' }
  | ({ outcome: 'missing_reference' } & RestoreMissingReference)
  | { outcome: 'restored'; entities: RestoredEntity[] };

/**
 * Replay plan per captured `entity.table`: the parent table, the column its
 * captured id lands in, and its children in FK order, parents first. Keyed on
 * the table name the envelope stores rather than on `entity_kind`, because
 * `entity.table` is what names the rows (`entity_kind` is the queryable label
 * — see `captureCatalogDeleteSnapshot`).
 *
 * The child ORDER is the load-bearing part: `rotation_urls.rotation_id`
 * references `rotation.id` and `digital_asset_file.asset_id` references
 * `digital_asset.id`, so each depth-2 table must follow its own parent or the
 * INSERT raises `23503` and takes the batch down with it. The list is exactly
 * `deleteAlbumFromDB`'s `children` list, re-ordered; keep the two in step.
 *
 * `artists` has no entry here, so an `artist` batch is not restorable even
 * though the artist delete now writes one. Two things it needs that this block
 * deliberately does not guess at: an artist's slot is
 * `genre_artist_crossreference.artist_genre_code` rather than a `library` call
 * number, so it needs its own conflict probe; and the delete frees that code
 * for immediate MAX+1 reuse with no tombstone, so re-inserting the captured
 * code verbatim can file two artists at one shelf slot (see
 * `deleteArtistFromDB`'s own docstring, which records that constraint).
 *
 * A batch holding several `library` entities under ONE artist and genre would
 * additionally need the `next_free_code` arm to arbitrate between them, which
 * no writer can produce: each delete captures exactly one entity.
 */
const RESTORE_PLAN: Record<
  string,
  {
    parent: PgTable;
    idColumn: PgColumn;
    /**
     * Every OTHER uniquely-indexed column the replay writes. Probed alongside
     * `idColumn` when deciding `already_present`, because the primary key is
     * not the only way the parent INSERT can collide.
     *
     * `library.legacy_release_id` is the case that makes this load-bearing:
     * `jobs/library-etl/README.md`'s documented recovery (clear the denylist
     * row, force a full re-sync) brings a deleted release back under a NEW
     * `library.id` while keeping its legacy id, so an id-only probe reports
     * absent, the restore proceeds, and the parent INSERT violates
     * `library_legacy_release_id_idx`. `23505` is not a lock-contention
     * SQLSTATE, so it escapes as an uncaught 500 with no explanation for the
     * librarian, and because it aborts before any child replay the batch is
     * left permanently unrestorable by this endpoint. Probing the column
     * instead answers the `409 already_restored` this endpoint already owns.
     *
     * A captured NULL is not probed: NULL never collides under a unique index.
     */
    uniqueKeys: ReadonlyArray<{ column: PgColumn; capturedField: string }>;
    children: ReadonlyArray<[string, PgTable]>;
  }
> = {
  library: {
    parent: library,
    idColumn: library.id,
    uniqueKeys: [{ column: library.legacy_release_id, capturedField: 'legacy_release_id' }],
    children: [
      ['rotation', rotation],
      ['rotation_urls', rotation_urls],
      ['digital_asset', digital_asset],
      ['digital_asset_file', digital_asset_file],
      ['artist_library_crossreference', artist_library_crossreference],
      ['compilation_track_artist', compilation_track_artist],
      ['library_urls', library_urls],
      // After `rotation` (`rotation_id`) and before `reviews` (`intake_item_id`).
      ['intake_items', intake_items],
      ['reviews', reviews],
      // After `reviews` (`review_id`); `review_prints.revision_id` needs `review_revisions` first.
      ['review_revisions', review_revisions],
      ['review_prints', review_prints],
      ['fcc_notes', fcc_notes],
      ['album_critic_reviews', album_critic_reviews],
      ['bins', bins],
    ],
  },
};

/**
 * Every nullable `ON DELETE SET NULL` foreign key on a table `RESTORE_PLAN`
 * replays, keyed by the replayed table's name and then by the referencing
 * column, valued by the column it points at. The replay writes NULL in place of
 * a captured value whose target row no longer exists: the outcome the delete
 * rule would have produced had the target been deleted while the row was live.
 * Without this the restore's own FK check fails and rolls the batch back, and
 * the snapshot is permanent, so the release could never be restored.
 *
 * `rotation.card_id` is reachable when a rotation card is deleted after the
 * release that used it; `compilation_track_artist.track_artist_id` when the
 * track's artist is deleted. The schema-derived guard in
 * `tests/unit/services/library.restoreSetNull.test.ts` fails when a new `SET NULL`
 * column on a replayed table is not declared here, when a declared target is
 * not the column the schema references, and when a target table the restore
 * also replays comes AFTER its referencing table in `RESTORE_PLAN` (the probe
 * would read it as gone). A self-referential column is fine: see
 * `nullDanglingSetNullReferences`.
 */
export const SET_NULL_REFERENCES: Record<string, Record<string, PgColumn>> = {
  rotation: { card_id: rotation_cards.id, moved_from_rotation_id: rotation.id },
  compilation_track_artist: { track_artist_id: artists.id },
  intake_items: {
    logged_by: auth_user.id,
    requested_dj_id: auth_user.id,
    requested_by: auth_user.id,
    checked_out_by: auth_user.id,
    cited_album_id: library.id,
    cited_submission_id: album_review_submissions.id,
    filed_by: auth_user.id,
    rotation_id: rotation.id,
    printed_by: auth_user.id,
    finalized_by: auth_user.id,
    accepted_review_id: reviews.id,
    accepted_by: auth_user.id,
  },
  reviews: {
    author_user_id: auth_user.id,
    recorded_by_user_id: auth_user.id,
    imported_from_submission_id: album_review_submissions.id,
    copied_from_submission_id: album_review_submissions.id,
  },
  review_revisions: { edited_by_user_id: auth_user.id },
  review_prints: { review_id: reviews.id, revision_id: review_revisions.id, printed_by: auth_user.id },
  fcc_notes: { reported_by_user_id: auth_user.id },
};

/**
 * The `SET_NULL_REFERENCES` columns whose target table the restore replays
 * AFTER the referencing one, so the replay cannot probe them in place.
 * `intake_items.accepted_review_id` is the only one: `reviews.intake_item_id`
 * is a CASCADE key into `intake_items`, so reviews cannot replay first. The
 * row is inserted with the column NULL and `reattachDeferredReferences` points
 * it back once `reviews` is in, reporting a `nulled` deviation for a review
 * that is gone. The order guard in `library.restoreSetNull.test.ts` names this
 * same column as its one exemption.
 */
export const DEFERRED_SET_NULL_REFERENCES: Record<string, Record<string, PgColumn>> = {
  intake_items: { accepted_review_id: reviews.id },
};

/**
 * Every `ON DELETE CASCADE` foreign key from a replayed table to a table the
 * restore does not replay, same shape as `SET_NULL_REFERENCES`. A captured row
 * whose target is gone is left out of the replay and reported as `dropped`: the
 * delete rule would have removed it along with its parent, and that delete
 * already happened. `bins.dj_id` is the case — a release in a DJ's bin, after
 * that DJ's account is removed. A table declared here must not itself be the
 * target of a replayed table's foreign key, because a dropped row's own
 * dependents would then have to be dropped too; the guard test checks this.
 */
export const CASCADE_DROP_REFERENCES: Record<string, Record<string, PgColumn>> = {
  bins: { dj_id: auth_user.id },
};

/**
 * Every `NO ACTION` foreign key (no `ON DELETE` clause, nullable or not) from a
 * replayed table to a table the restore does not replay. The delete rule would
 * have refused to remove the target while the row was live, so a restore
 * cannot honestly proceed once it is gone: it is refused with 409
 * `missing_reference` before anything is written (see `findMissingReference`).
 * Columns are listed in schema order, which is the order the refusal names them.
 */
export const REFUSE_REFERENCES: Record<string, Record<string, PgColumn>> = {
  library: { artist_id: artists.id, genre_id: genres.id, format_id: format.id, label_id: labels.id },
  rotation: { format_id: format.id, label_id: labels.id },
  digital_asset: { ripped_by: auth_user.id },
  digital_asset_file: { store_id: digital_asset_store.id },
  intake_items: { label_id: labels.id, format_id: format.id },
  artist_library_crossreference: { artist_id: artists.id },
};

/**
 * Every table `RESTORE_PLAN` replays, parent and children, by table name.
 * Exported only so the schema-derived guard can check `SET_NULL_REFERENCES`
 * against the real foreign keys of exactly those tables.
 */
export const RESTORE_PLAN_REPLAYED_TABLE_NAMES: readonly string[] = Object.keys(RESTORE_PLAN).flatMap((parent) => [
  parent,
  ...RESTORE_PLAN[parent].children.map(([name]) => name),
]);

/**
 * `entity_kind` -> the table name its captured envelope stores in
 * `entity.table` (BS#2616 follow-up review, finding 3). `RESTORE_PLAN` above
 * is keyed on `entity.table`, not `entity_kind` — see its own docstring for
 * why — and the two vocabularies genuinely differ:
 * `captureCatalogDeleteSnapshot` derives `entity.table` from
 * `getTableName(...)`, the DB table's own name (`artists`, plural), while
 * `entity_kind` is the caller-supplied label (`artist`, singular) this file
 * passes at capture time and that `GET /library/deleted` and this endpoint
 * both key their listing/refusal on. This is the one place that reconciles
 * the two, kept intentionally tiny: a table's name essentially never
 * changes, unlike "does this kind have a working restore plan", which is
 * exactly the question `RESTORABLE_ENTITY_KINDS` below derives instead of
 * restating.
 */
const ENTITY_KIND_TABLE_NAME: Record<string, string> = {
  library: 'library',
  artist: 'artists',
};

/**
 * `RESTORE_PLAN`'s own key set. Exported only so a test can assert
 * `RESTORABLE_ENTITY_KINDS` below actually tracks it — see that constant's
 * docstring — without exporting `RESTORE_PLAN` itself (which would leak live
 * Drizzle table/column objects past this module for no reader that needs
 * them).
 */
export const RESTORE_PLAN_TABLE_NAMES: readonly string[] = Object.keys(RESTORE_PLAN);

/**
 * The `entity_kind`s `POST /library/deleted/{batchId}/restore` has a replay
 * plan for (BS#2616) — DERIVED from `RESTORE_PLAN`'s own key set through
 * `ENTITY_KIND_TABLE_NAME` above, not hand-copied. A kind whose table gains
 * an entry in `RESTORE_PLAN` becomes restorable the moment that entry lands,
 * with nothing else to update; a kind whose table is removed loses
 * restorability the same way. `GET /library/deleted`'s `restorable` field
 * and this endpoint's refusal both read this ONE derived set, so they
 * cannot drift from each other OR from `RESTORE_PLAN` — the axis the BS#2616
 * follow-up review found the original hand-maintained constant was never
 * actually closed against. `artist` stays out of it until `RESTORE_PLAN`
 * gains an `'artists'` entry (see that constant's own docstring for why
 * that is not a quick addition), and any kind neither
 * `ENTITY_KIND_TABLE_NAME` nor `RESTORE_PLAN` has met yet is simply absent
 * rather than needing an explicit "unknown" entry.
 */
export const RESTORABLE_ENTITY_KINDS: readonly string[] = Object.keys(ENTITY_KIND_TABLE_NAME).filter((kind) =>
  RESTORE_PLAN_TABLE_NAMES.includes(ENTITY_KIND_TABLE_NAME[kind])
);

/**
 * Whether a batch holding this `entity_kind` can ever be restored. An
 * unrecognized kind reads as NOT restorable, matching `orderBatchEntities`:
 * a batch this module has never met sorts last instead of throwing, and here
 * it renders as unrestorable instead of restorable-by-default.
 */
export const isRestorableEntityKind = (kind: string): boolean => RESTORABLE_ENTITY_KINDS.includes(kind);

type LibrarySlot = { artist_id: number; genre_id: number; code_number: number; code_volume_letters: string | null };

/**
 * THE SLOT KEY's volume-letter fold, in JS: `upper(coalesce(letters, ''))`.
 * One expression, because two callers now need it -- `librarySlotKey` below
 * folds a whole slot tuple, and `peekArtistShelf` (BS#2588) folds one column
 * per shelf row. `librarySlotVolumeLetterMatchSql` below is the same rule in
 * SQL, which `findLibrarySlotOccupant` composes. A slot the peek reports
 * occupied therefore cannot disagree with what `librarySlotKey` matches as
 * taken, because both read the letter through here rather than through their
 * own copy of the fold; extend this and both follow.
 * `tests/unit/services/library.peekArtistShelf.test.ts` pins the peek side
 * against a case-mixed fixture.
 */
const foldVolumeLetters = (code_volume_letters: string | null): string => (code_volume_letters ?? '').toUpperCase();

/**
 * THE SLOT KEY: `(artist_id, genre_id, code_number,
 * upper(coalesce(code_volume_letters, '')))` — the physical shelf slot a call
 * number addresses, folded to one comparable string so the predicate that
 * narrows the shelf and the match that decides occupancy cannot drift apart.
 * Same key `jobs/library-call-number-dedup` merges on; its README carries the
 * full argument for both load-bearing parts. `genre_id` is in the key because
 * code letters are genre-scoped — an artist filed under two genres has two
 * shelves — and the volume letter folds to upper case because `D` and `d` are
 * one slot.
 *
 * **History: `albumCodeNumberTaken` used to key on `(artist_id, code_number)`
 * only.** Measured against production on 2026-09-18 that genre-blind key saw
 * 3,308 apparent collisions where this key sees 273 — 3,035 false positives
 * out of 64,359 rows. BS#2579 fixed it in place: it now asks
 * `findLibrarySlotOccupant` about this key. `generateAlbumCodeNumber` is genre-scoped too now (BS#2587), but
 * `probeLibrarySlot` still computes its own next-free code rather than
 * calling it, for two reasons that survive that change: it holds `FOR
 * UPDATE` on the shelf rows below, and its occupancy match is
 * volume-letter-aware, which a bare `MAX(code_number)` is not.
 */
export const librarySlotKey = (row: LibrarySlot): string =>
  `${row.artist_id}/${row.genre_id}/${row.code_number}/${foldVolumeLetters(row.code_volume_letters)}`;

/**
 * THE SLOT KEY's volume-letter fold, spelled once for SQL callers --
 * `findLibrarySlotOccupant` composes this instead of restating
 * `UPPER(COALESCE(...))`. `librarySlotKey` above is the JS side of the same
 * fold. `tests/unit/services/library.slotKey.sql.test.ts` pins each side
 * against its own literal -- this fragment's rendered text, and
 * `librarySlotKey`'s keys -- so changing one without the other goes red; that
 * the two agree *semantically* is the integration tier's job, not that
 * suite's.
 */
export const librarySlotVolumeLetterMatchSql = (column: PgColumn, value: string | null): SQL =>
  sql`UPPER(COALESCE(${column}, '')) = UPPER(COALESCE(${value}, ''))`;

/**
 * Reads the four slot columns out of a captured `library` row. `captured` is
 * `jsonb`, so every value arrives as JSON — `Number(...)` rather than a cast,
 * and a non-string volume letter reads as "no volume letter" rather than
 * stringifying whatever was there.
 */
const capturedLibrarySlot = (row: Record<string, unknown>): LibrarySlot => ({
  artist_id: Number(row.artist_id),
  genre_id: Number(row.genre_id),
  code_number: Number(row.code_number),
  code_volume_letters: typeof row.code_volume_letters === 'string' ? row.code_volume_letters : null,
});

/**
 * Is the card's old slot free, and if not, what is the next free code on that
 * shelf? One statement: the WHERE clause narrows to the shelf — the
 * `(artist_id, genre_id)` prefix of the slot key — and `librarySlotKey`
 * decides occupancy over the rows it returns, so the full genre-scoped tuple
 * is applied in both places from one definition.
 *
 * `FOR UPDATE` on the shelf rows, not on the absent slot: a slot nobody holds
 * has no row to lock, which is why the advisory lock above and not this lock
 * is what makes the `MAX + 1` read-then-insert safe. What this lock does buy
 * is that a librarian cannot RENUMBER a shelf row between the probe and the
 * replay, which would either hide a collision or invent one.
 */
const probeLibrarySlot = async (
  tx: DbTransaction,
  slot: LibrarySlot
): Promise<{ occupant: { id: number } | undefined; next_free_code_number: number }> => {
  const shelf = await tx
    .select({
      id: library.id,
      artist_id: library.artist_id,
      genre_id: library.genre_id,
      code_number: library.code_number,
      code_volume_letters: library.code_volume_letters,
    })
    .from(library)
    .where(and(eq(library.artist_id, slot.artist_id), eq(library.genre_id, slot.genre_id)))
    .for('update');

  const key = librarySlotKey(slot);
  const occupant = shelf.find((row) => librarySlotKey(row) === key);
  const highest = shelf.reduce((max, row) => Math.max(max, Number(row.code_number)), 0);
  return { occupant, next_free_code_number: highest + 1 };
};

/**
 * ONE READ of an artist's genre-scoped shelf, answering both halves of
 * `peekArtistReleaseNumber`'s response (BS#2588):
 *
 *   - `next_code_number` -- the call number `POST /library` would assign,
 *     `MAX(code_number) + 1`, 1 on an empty shelf.
 *   - `slots_in_use` -- the occupied volume letters at each `code_number`,
 *     keyed by the number as a string, `""` for the unlettered volume, a
 *     MEMBER of the set rather than an absence, so the client can answer
 *     "which letter is free at number N" without a second round trip.
 *
 * **One statement, not two.** `generateAlbumCodeNumber` computes the same
 * `MAX(code_number) + 1` with its own `ORDER BY code_number DESC LIMIT 1`
 * over the IDENTICAL predicate -- `(artist_id, genre_id)`, no other filter,
 * against a table with no soft-delete column -- so running both would fetch
 * one row this shelf read already holds, borrow a second pool connection per
 * peek, and leave the two halves free to disagree across a concurrent insert.
 * The derivation below is `generateAlbumCodeNumber`'s semantics exactly, not
 * `probeLibrarySlot`'s seed-0 reduce: the maximum of the rows in hand, or 1
 * when there are none, which is what `ORDER BY ... DESC LIMIT 1` returns for
 * a `NOT NULL smallint`. That the two agree is pinned end to end by
 * `tests/integration/library.spec.js`'s "previews MAX(code_number)+1 and
 * agrees with the next assignment", which POSTs the next release and asserts
 * the create path lands on the number this predicted.
 *
 * Reads the same shelf `probeLibrarySlot` locks for a write -- every row at
 * `(artist_id, genre_id)` -- but takes no `FOR UPDATE`, since this is a plain
 * preview, not a replay. Each row's letter folds through
 * `foldVolumeLetters`, the SAME expression `librarySlotKey` applies, so a
 * slot this reports occupied can never disagree with what `librarySlotKey`
 * would match as taken. Letters are de-duplicated per number into a SORTED
 * array, never reduced to a max, so the shape cannot depend on the order
 * Postgres happens to return rows in -- the defect WXYC/dj-site#1581 found in
 * a removed client-side helper.
 *
 * Cost note: `library` carries single-column `artist_id_idx` and
 * `genre_id_idx` and NO composite `(artist_id, genre_id)` index, so the rows
 * this examines are bounded by the artist's whole catalog across every genre,
 * not by the one shelf it returns. For the collapsed `Various Artists` artist
 * (3,113 releases) that is thousands of tuples to emit a few KB. The one
 * index would also serve `probeLibrarySlot` and `generateAlbumCodeNumber`,
 * which share the predicate; adding it is follow-up work, not this function's.
 */
export const peekArtistShelf = async (
  artist_id: number,
  genre_id: number
): Promise<{ next_code_number: number; slots_in_use: Record<string, string[]> }> => {
  const shelf = await db
    .select({ code_number: library.code_number, code_volume_letters: library.code_volume_letters })
    .from(library)
    .where(and(eq(library.artist_id, artist_id), eq(library.genre_id, genre_id)));

  const byNumber = new Map<string, Set<string>>();
  // `undefined`, not 0: an empty shelf previews 1, and a seeded 0 would also
  // swallow a non-positive `code_number` that `generateAlbumCodeNumber`'s
  // `ORDER BY ... DESC LIMIT 1` would have reported.
  let highest: number | undefined;
  for (const row of shelf) {
    const code_number = Number(row.code_number);
    if (highest === undefined || code_number > highest) {
      highest = code_number;
    }
    const letters = byNumber.get(String(row.code_number)) ?? new Set<string>();
    letters.add(foldVolumeLetters(row.code_volume_letters));
    byNumber.set(String(row.code_number), letters);
  }

  return {
    next_code_number: highest === undefined ? 1 : highest + 1,
    slots_in_use: Object.fromEntries([...byNumber].map(([code_number, letters]) => [code_number, [...letters].sort()])),
  };
};

/**
 * Real-slot occupancy check for `updateAlbum`'s genre-move guard (BS#2587
 * review, finding 1) -- reuses `librarySlotKey`'s TUPLE, not
 * `albumCodeNumberTaken`, whose genre-blind key sees 3,308 apparent
 * production collisions where this one sees 273. No `FOR UPDATE`, unlike
 * `probeLibrarySlot`: that lock guards a restore's whole-batch replay under
 * an advisory lock, which an ordinary PATCH never takes, so this is a plain
 * read -- a check-then-act race WXYC/Backend-Service#2589's unique index is
 * what closes, not this function. `exclude_library_id` drops the row being
 * edited, so a no-op re-save onto its own slot never refuses against itself;
 * it is optional because a create has no such row.
 *
 * Unlike `probeLibrarySlot`, which needs every row on the shelf for its
 * `MAX`, this needs exactly one row, so the match runs in SQL (`code_number`
 * plus a `code_volume_letters` predicate) instead of pulling the whole
 * `(artist_id, genre_id)` shelf into JS and scanning it -- for the collapsed
 * `Various Artists` artist (3,113 releases) a single genre shelf is hundreds
 * of rows, read on every genre-changing PATCH.
 *
 * The volume-letter match below is `librarySlotVolumeLetterMatchSql`, the SQL
 * side of `librarySlotKey`'s fold, and two guards cover it because they catch
 * different regressions. `tests/unit/services/library.slotKey.sql.test.ts`
 * renders THIS function's WHERE clause and requires that helper's text to
 * appear in it, so re-inlining the predicate here -- as a bare `=`, or with
 * `UPPER`/`COALESCE` dropped -- goes red with no database (tamper-verified in
 * both spellings). What the unit tier cannot do is execute SQL: that the fold
 * means the same thing in Postgres as in V8 is pinned by the integration case
 * at `tests/integration/library-update.spec.js` ("volume letters differing
 * only by case are still recognized as the same occupied slot"), which drives
 * a stored `'a'` against an incoming `'A'`.
 */
export const findLibrarySlotOccupant = async (
  artist_id: number,
  genre_id: number,
  code_number: number,
  code_volume_letters: string | null,
  exclude_library_id?: number
): Promise<{ id: number } | undefined> => {
  const [occupant] = await db
    .select({ id: library.id })
    .from(library)
    .where(
      and(
        eq(library.artist_id, artist_id),
        eq(library.genre_id, genre_id),
        eq(library.code_number, code_number),
        librarySlotVolumeLetterMatchSql(library.code_volume_letters, code_volume_letters),
        // Omitted on a create (`POST /library`), where there is no row of its own to skip; `and()` drops `undefined`.
        exclude_library_id === undefined ? undefined : ne(library.id, exclude_library_id)
      )
    )
    .limit(1);

  return occupant;
};

/** The captured rows that are real objects; anything else in a captured array is not a row. */
const capturedRecords = (rows: unknown[]): Record<string, unknown>[] =>
  rows.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null && !Array.isArray(row));

/** A captured row's primary key, or null for a row with no single-column `id` (`artist_library_crossreference`). */
const capturedRowId = (record: Record<string, unknown>): number | null =>
  typeof record.id === 'number' ? record.id : null;

/**
 * The captured values of `column` whose `target` row no longer exists. A value
 * resolves when its target is live OR is restored by this same insert: a target
 * from an EARLIER-replayed table is already live by now (same transaction), and
 * one in `table` itself (a self-referential column such as slice 16a's
 * `rotation.moved_from_rotation_id`) is answered from `records`, since Postgres
 * checks a non-deferrable FK at the end of the statement and accepts it in any
 * row order. A target table replayed AFTER `table` would read as gone; the
 * schema-derived guard in `tests/unit/services/library.restoreSetNull.test.ts`
 * rejects that order.
 *
 * One existence query for the column, covering every unresolved value, not one
 * per row. It takes `FOR KEY SHARE` — the lock the insert's own FK check would
 * take — so a target deleted concurrently either blocks behind this restore or,
 * once its delete commits, is reported missing here, instead of slipping in
 * between the probe and the insert as a `23503`.
 */
const missingTargetValues = async (
  tx: DbTransaction,
  table: PgTable,
  records: Record<string, unknown>[],
  column: string,
  target: PgColumn
): Promise<Set<unknown>> => {
  const captured = [...new Set(records.map((record) => record[column]).filter((value) => value != null))];
  const resolved = new Set(target.table === table ? records.map((record) => record[target.name]) : []);
  const unresolved = captured.filter((value) => !resolved.has(value));
  if (unresolved.length > 0) {
    const live = await tx
      .select({ value: target })
      .from(target.table)
      .where(inArray(target, unresolved))
      .for('key share');
    for (const row of live) resolved.add(row.value);
  }
  return new Set(unresolved.filter((value) => !resolved.has(value)));
};

/**
 * NULLs out any `SET_NULL_REFERENCES` column on `records` whose captured
 * value no longer resolves — the outcome `ON DELETE SET NULL` would have
 * produced had the target been deleted while this row was live. Mutates
 * `records` in place so `replayCapturedRows` can insert them unchanged
 * afterward, and answers one `nulled` deviation per nulled value: the restore
 * still succeeds, but the row did not come back exactly as captured (a
 * rotation row restored without its card filing). `references` defaults to
 * `tableName`'s `SET_NULL_REFERENCES` entry; a test passes its own. See
 * `missingTargetValues` for what counts as resolved and how the probe locks.
 */
export const nullDanglingSetNullReferences = async (
  tx: DbTransaction,
  tableName: string,
  table: PgTable,
  records: Record<string, unknown>[],
  references: Readonly<Record<string, PgColumn>> = SET_NULL_REFERENCES[tableName] ?? {}
): Promise<RestoreDeviation[]> => {
  const deviations: RestoreDeviation[] = [];
  for (const [column, target] of Object.entries(references)) {
    const missing = await missingTargetValues(tx, table, records, column, target);
    if (missing.size === 0) continue;
    for (const record of records) {
      if (record[column] != null && missing.has(record[column])) {
        deviations.push({
          kind: 'nulled',
          table: tableName,
          row_id: capturedRowId(record),
          column,
          captured_value: String(record[column]),
        });
        record[column] = null;
      }
    }
  }
  return deviations;
};

/**
 * Splits `records` into the rows to replay and a `dropped` deviation for each
 * row whose `CASCADE_DROP_REFERENCES` target is gone. The deviation's `column`
 * is null, because no reference was nulled — the row was left out — and its
 * `captured_value` is the missing parent's id. A row is reported once, for the
 * first column (in declaration order) whose target is missing.
 */
export const dropOrphanedCascadeRows = async (
  tx: DbTransaction,
  tableName: string,
  table: PgTable,
  records: Record<string, unknown>[],
  references: Readonly<Record<string, PgColumn>> = CASCADE_DROP_REFERENCES[tableName] ?? {}
): Promise<{ kept: Record<string, unknown>[]; deviations: RestoreDeviation[] }> => {
  let kept = records;
  const deviations: RestoreDeviation[] = [];
  for (const [column, target] of Object.entries(references)) {
    const missing = await missingTargetValues(tx, table, kept, column, target);
    if (missing.size === 0) continue;
    for (const record of kept) {
      if (record[column] != null && missing.has(record[column])) {
        deviations.push({
          kind: 'dropped',
          table: tableName,
          row_id: capturedRowId(record),
          column: null,
          captured_value: String(record[column]),
        });
      }
    }
    kept = kept.filter((record) => record[column] == null || !missing.has(record[column]));
  }
  return { kept, deviations };
};

/**
 * The first `REFUSE_REFERENCES` target missing for any captured row of any
 * entity in the batch, or undefined when every one resolves. Runs BEFORE the
 * first INSERT so a refusal writes nothing — returning one from inside the
 * replay would commit the half-restored release already inserted. Order is
 * fixed: entity, then `RESTORE_PLAN` order (the parent, then its children in
 * plan order), then column order, then the captured row order, so a retry after
 * a fix names the next missing reference.
 */
const findMissingReference = async (
  tx: DbTransaction,
  plans: ReadonlyArray<{
    tableName: string;
    plan: (typeof RESTORE_PLAN)[string];
    capturedRow: Record<string, unknown>;
    children: Record<string, unknown[]>;
  }>
): Promise<RestoreMissingReference | undefined> => {
  for (const { tableName, plan, capturedRow, children } of plans) {
    const tables: Array<[string, PgTable, Record<string, unknown>[]]> = [
      [tableName, plan.parent, [capturedRow]],
      ...plan.children.map(([name, table]): [string, PgTable, Record<string, unknown>[]] => [
        name,
        table,
        capturedRecords(children[name] ?? []),
      ]),
    ];
    for (const [name, table, records] of tables) {
      for (const [column, target] of Object.entries(REFUSE_REFERENCES[name] ?? {})) {
        const missing = await missingTargetValues(tx, table, records, column, target);
        const record = records.find((candidate) => candidate[column] != null && missing.has(candidate[column]));
        if (record) {
          return {
            table: name,
            row_id: capturedRowId(record),
            column,
            target_table: getTableConfig(target.table).name,
            captured_value: String(record[column]),
          };
        }
      }
    }
  }
  return undefined;
};

/**
 * Replays captured rows into one table and answers how many went in, plus every
 * deviation from the snapshot it made on the way (rows dropped, references
 * nulled).
 *
 * `jsonb_populate_recordset` does the typing, not TypeScript: `captured` is
 * `jsonb`, so every timestamp is an ISO string and every smallint a JSON
 * number, and handing those to a drizzle `.values()` would feed a string to a
 * column mapper expecting a `Date`. Postgres already knows each column's type
 * from the table's own composite type, so it coerces the whole recordset in
 * one statement per table.
 *
 * The column list is the captured row's OWN keys, which is exactly the
 * insertable column set: `captureCatalogDeleteSnapshot` selects every
 * non-generated column and omits generated ones (`library.search_doc`), which
 * are recomputed on insert and cannot be written. That symmetry is the
 * contract between the two halves — a bare `SELECT *` out of
 * `jsonb_populate_recordset` would try to write `search_doc` and fail. Rows
 * from one capture share one key set (they came from one `tx.select()`), so
 * the first row's keys speak for all of them.
 *
 * Every id is replayed VERBATIM, under the primary key the row had before the
 * delete, which is what keeps the children's FK values valid with no
 * rewriting. Safe because `library.id` and its children's ids are sequences:
 * a freed id sits below the sequence's high-water mark and is never reissued,
 * so nothing has taken it (`already_present` below is the check that says so
 * out loud). The sequences are deliberately NOT advanced — they are already
 * ahead of every id being replayed.
 *
 * A column the schema has since dropped, or gained as NOT NULL with no
 * default, makes this INSERT fail, which rolls the whole batch back. That is
 * the right outcome for an envelope that no longer fits the schema: a
 * half-restored card is worse than a declined one. A dangling `SET_NULL_REFERENCES`
 * value or `CASCADE_DROP_REFERENCES` row is not that case —
 * `nullDanglingSetNullReferences` and `dropOrphanedCascadeRows` resolve them
 * before the insert runs, rather than letting the FK check fail the batch.
 */
const replayCapturedRows = async (
  tx: DbTransaction,
  tableName: string,
  table: PgTable,
  rows: unknown[]
): Promise<{ replayed: number; deviations: RestoreDeviation[]; deferred: DeferredReference[] }> => {
  // Dropped first, so a row left out of the replay is not also reported nulled.
  const { kept: records, deviations } = await dropOrphanedCascadeRows(tx, tableName, table, capturedRecords(rows));
  if (records.length === 0) return { replayed: 0, deviations, deferred: [] };
  const columns = Object.keys(records[0]);
  if (columns.length === 0) return { replayed: 0, deviations, deferred: [] };

  // A deferred column goes in NULL and is pointed back by
  // `reattachDeferredReferences` once its target table has replayed.
  const deferredColumns = DEFERRED_SET_NULL_REFERENCES[tableName] ?? {};
  const deferred: DeferredReference[] = Object.entries(deferredColumns).flatMap(([column, target]) =>
    records.flatMap((record) => {
      const value = record[column];
      if (value == null) return [];
      record[column] = null;
      return [{ tableName, table, column, target, rowId: capturedRowId(record), value }];
    })
  );
  const probed = Object.fromEntries(
    Object.entries(SET_NULL_REFERENCES[tableName] ?? {}).filter(([column]) => !(column in deferredColumns))
  );
  deviations.push(...(await nullDanglingSetNullReferences(tx, tableName, table, records, probed)));

  const columnList = sql.join(
    columns.map((column) => sql.identifier(column)),
    sql`, `
  );
  await tx.execute(
    sql`INSERT INTO ${table} (${columnList}) SELECT ${columnList} FROM jsonb_populate_recordset(NULL::${table}, ${JSON.stringify(records)}::jsonb)`
  );
  return { replayed: records.length, deviations, deferred };
};

type DeferredReference = {
  tableName: string;
  table: PgTable;
  column: string;
  target: PgColumn;
  rowId: number | null;
  value: unknown;
};

/**
 * Points each deferred column back at its captured target now that the target
 * table has replayed, or reports a `nulled` deviation when that row is gone.
 */
const reattachDeferredReferences = async (
  tx: DbTransaction,
  deferred: readonly DeferredReference[]
): Promise<RestoreDeviation[]> => {
  const deviations: RestoreDeviation[] = [];
  for (const { tableName, table, column, target, rowId, value } of deferred) {
    const missing = await missingTargetValues(tx, table, [{ [column]: value }], column, target);
    if (missing.size > 0) {
      deviations.push({ kind: 'nulled', table: tableName, row_id: rowId, column, captured_value: String(value) });
    } else {
      await tx.execute(sql`UPDATE ${table} SET ${sql.identifier(column)} = ${value} WHERE id = ${rowId}`);
    }
  }
  return deviations;
};

/**
 * `POST /library/deleted/:batchId/restore` (BS#2585 / F2b) — replays one
 * captured delete batch back into the catalog.
 *
 * **Batch-scoped, not row-scoped.** An artist and its releases were deleted
 * together and have to come back together, or the releases return orphaned
 * under an artist id that no longer exists. `batchId` is the unit.
 *
 * **One transaction, FK order, parent first.** `orderBatchEntities` puts the
 * parent entity ahead of its children and {@link RESTORE_PLAN} puts each
 * depth-1 child ahead of its own grandchildren. Every failure — a conflict
 * that cannot be resolved, an FK that no longer resolves, a column the schema
 * has since dropped — rolls the entire batch back. No partial restore is
 * observable, because a half-restored artist is worse than a declined one.
 * Two kinds of dangling FK are NOT failures: a declared
 * `SET_NULL_REFERENCES` column whose target is gone comes back NULL, as its
 * delete rule would have left it (BS#2799), and a `CASCADE_DROP_REFERENCES` row
 * whose parent is gone is left out; both are reported as deviations. A
 * `REFUSE_REFERENCES` target that is gone refuses the batch with
 * `missing_reference` before the first INSERT (BS#2818).
 *
 * **The occupied slot is the ordinary path, not an edge case.** Retention is
 * permanent, so a card deleted three years ago usually finds its slot taken.
 * Both answers are real (`resolution`): `next_free_code` files it at the next
 * free code on that genre-scoped shelf, `decline` leaves it in the archive
 * untouched. Neither happens by default — a conflict with no `resolution` is
 * refused as `resolution_required` (400), never guessed at, because silently
 * relocating puts two cards on one shelf slot and silently refusing makes a
 * permanent archive useless. The card's original code stays on the archive
 * record either way: nothing here writes to `catalog_delete_snapshot`.
 *
 * `already_present` is checked BEFORE the slot probe, and the order matters:
 * a batch that was already restored has its own row sitting in its own slot,
 * so probing first would report the restored card as its own collision and
 * offer to relocate it.
 *
 * **The excluded dependents are not synthesized.** `album_metadata`,
 * `library_identity`, `library_identity_source`,
 * `uncovered_release_search_markers`, `library_track_index`,
 * `library_track_data`, `library_song_title_record` and `library_search_text`
 * are derived and their own jobs rebuild them; `album_review_submissions` is `ON DELETE SET NULL`, so the submission
 * survived the delete with a NULL `album_id` and there is nothing to replay.
 * They are absent from {@link RESTORE_PLAN} for that reason.
 * `unrecoverableDependentsForKinds` (`@wxyc/database`) is what names this
 * list on a `library` batch's listing; it dispatches a disjoint
 * five-table list for an `artist` batch instead, keyed on `entity_kind` — not
 * this list, and {@link RESTORE_PLAN} has no `artist` entry, so an artist
 * batch is never restored here. Nothing here reads
 * `album_review_submissions`: its `reviewer_raw` is PII behind ADR 0011's
 * enumerated-projection barrier, and re-pointing a surviving submission at a
 * restored release is its own issue with its own PII review — which would not
 * need to read that column either.
 *
 * **The ETL block is lifted.** The delete wrote the release's
 * `legacy_release_id` into `library_delete_denylist`; leaving that row behind
 * would make `jobs/library-etl`'s `reconcileDenylistedInserts` report the
 * restored release as a "stranded" resurrection and exit non-zero on every
 * run. The delete is keyed off `legacy_release_id`, which only a `library`
 * envelope carries, so an entity kind without one skips it without needing a
 * table check.
 *
 * `404` and the retryable `503` match `DELETE /library/:id` exactly — see
 * `deleteAlbumFromDB` for the lock-order argument the `lock_timeout` bound
 * rests on.
 */
export const restoreDeletedBatch = async (
  batchId: string,
  resolution?: RestoreCodeResolution
): Promise<RestoreBatchOutcome> => {
  try {
    return await runRestoreBatchTransaction(batchId, resolution);
  } catch (error) {
    if (isLockContentionError(error)) {
      // Same posture as the delete path: a deliberate stand-down, not a
      // Sentry issue. Breadcrumb only, so it shows as context later.
      getErrorReporter().addBreadcrumb({
        category: 'library.restore',
        level: 'warning',
        message: 'POST /library/deleted/:batchId/restore stood down on lock contention',
        data: { batch_id: batchId, code: extractSqlState(error) },
      });
      return { outcome: 'lock_unavailable' };
    }
    throw error;
  }
};

const runRestoreBatchTransaction = async (
  batchId: string,
  resolution?: RestoreCodeResolution
): Promise<RestoreBatchOutcome> => {
  const outcome: RestoreBatchOutcome = await db.transaction(async (tx) => {
    // Read and checked BEFORE the advisory lock below (BS#2616 follow-up
    // review, finding 8): this SELECT takes no lock of its own, so a batch
    // this function is about to refuse — permanently, not something a
    // client can fix by resubmitting or retrying — never queues behind, or
    // itself holds, the one global restore lock. Without this ordering a
    // refusal that can never write still contended for that lock and could
    // itself be preempted into a retryable `lock_unavailable` (503), which
    // would read as "try again" to a client for whom it never was.
    const snapshotRows: CatalogDeleteSnapshot[] = await tx
      .select()
      .from(catalog_delete_snapshot)
      .where(eq(catalog_delete_snapshot.batch_id, batchId));
    if (snapshotRows.length === 0) {
      return { outcome: 'not_found' };
    }

    const orderedRows = orderBatchEntities(snapshotRows);

    // A named, declared refusal for a batch holding a kind `RESTORE_PLAN`
    // has no entry for (BS#2616) — checked, and answered, before the
    // advisory lock (immediately below) and therefore before any row lock
    // or write in this function. `isRestorableEntityKind` is the exact set
    // `GET /library/deleted`'s `restorable` field reads, so a batch this
    // listing already promised was unrestorable never reaches the
    // `!plan` branch below, which stays reserved for a genuinely corrupt
    // envelope.
    const unrestorable = orderedRows.find((row) => !isRestorableEntityKind(row.entity_kind));
    if (unrestorable) {
      return { outcome: 'unrestorable_kind', entity_kind: unrestorable.entity_kind };
    }

    // Bound every lock wait, advisory lock included, below the default 1 s
    // `deadlock_timeout` — see RESTORE_BATCH_LOCK_TIMEOUT_MS. `SET LOCAL`
    // scopes to this transaction only. Reached only past both refusals
    // above, so a batch that can never write (not found, or an
    // unrestorable kind) never takes this lock.
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${RESTORE_BATCH_LOCK_TIMEOUT_MS}ms'`));
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${RESTORE_BATCH_ADVISORY_LOCK_KEY}::bigint)`);

    const plans = orderedRows.map((row) => {
      const envelope = parseCapturedEnvelope(row.captured);
      const plan = RESTORE_PLAN[envelope.entity.table];
      if (!plan || !envelope.entity.row) {
        // A corrupt envelope, not a client error: every row here was written
        // by `captureCatalogDeleteSnapshot`, and its `entity_kind` already
        // passed the restorability check above, so a missing plan or row
        // here means the captured data itself is broken, not merely
        // unsupported.
        throw new WxycError(
          `Cannot restore batch ${batchId}: entity ${row.entity_id} has no restorable '${envelope.entity.table}' row`,
          500
        );
      }
      return {
        row,
        plan,
        tableName: envelope.entity.table,
        capturedRow: envelope.entity.row,
        children: envelope.children,
      };
    });

    const alreadyPresent: number[] = [];
    for (const { row, plan, capturedRow } of plans) {
      const existing = await tx
        .select({ id: plan.idColumn })
        .from(plan.parent)
        .where(eq(plan.idColumn, row.entity_id))
        .limit(1)
        .for('update');
      if (existing.length > 0) {
        alreadyPresent.push(row.entity_id);
        continue;
      }
      // The primary key is not the only way the parent INSERT can collide: a
      // release re-imported after its delete returns under a NEW `library.id`
      // keeping its `legacy_release_id`, which is uniquely indexed. Probing
      // only the id would let the restore proceed and 500 on a 23505. See
      // `RESTORE_PLAN.uniqueKeys`.
      for (const { column, capturedField } of plan.uniqueKeys) {
        const captured = capturedRow[capturedField];
        if (captured === null || captured === undefined) continue;
        const collision = await tx
          .select({ id: plan.idColumn })
          .from(plan.parent)
          .where(eq(column, captured))
          .limit(1)
          .for('update');
        if (collision.length > 0) {
          alreadyPresent.push(row.entity_id);
          break;
        }
      }
    }
    if (alreadyPresent.length > 0) {
      return { outcome: 'already_present', entity_ids: alreadyPresent };
    }

    const conflicts: RestoreSlotConflict[] = [];
    const relocations = new Map<number, number>();
    for (const { row, capturedRow } of plans) {
      const slot = capturedLibrarySlot(capturedRow);
      const { occupant, next_free_code_number } = await probeLibrarySlot(tx, slot);
      if (!occupant) continue;
      conflicts.push({
        entity_id: row.entity_id,
        ...slot,
        occupied_by_library_id: occupant.id,
        next_free_code_number,
      });
      relocations.set(row.entity_id, next_free_code_number);
    }
    if (conflicts.length > 0) {
      // Nothing has been written at this point, so both refusals leave the
      // catalog exactly as they found it.
      if (resolution === undefined) return { outcome: 'resolution_required', conflicts };
      if (resolution === 'decline') return { outcome: 'declined', conflicts };
    }

    // The last point before the first INSERT. A returned value commits, so a
    // refusal for a missing NO ACTION target has to be reached here, with every
    // entity and child row probed, rather than from inside the replay below.
    const missingReference = await findMissingReference(tx, plans);
    if (missingReference) return { outcome: 'missing_reference', ...missingReference };

    const entities: RestoredEntity[] = [];
    for (const { row, plan, tableName, capturedRow, children } of plans) {
      const relocated = relocations.get(row.entity_id);
      const parent = await replayCapturedRows(tx, tableName, plan.parent, [
        relocated === undefined ? capturedRow : { ...capturedRow, code_number: relocated },
      ]);

      const replayed: Record<string, number> = {};
      const deviations = [...parent.deviations];
      const deferred: DeferredReference[] = [...parent.deferred];
      for (const [name, table] of plan.children) {
        const child = await replayCapturedRows(tx, name, table, children[name] ?? []);
        replayed[name] = child.replayed;
        deviations.push(...child.deviations);
        deferred.push(...child.deferred);
      }
      deviations.push(...(await reattachDeferredReferences(tx, deferred)));

      // A surviving denylist row would make `jobs/library-etl`'s
      // `reconcileDenylistedInserts` report this restore as a stranded
      // resurrection and exit non-zero on every run, so the row has to go.
      //
      // It is not a free clear, and this is the counterweight the first draft
      // of this function omitted. The denylist row is the ONLY thing keeping
      // `jobs/library-etl` off this `legacy_release_id`, and that job's
      // `LEGACY_SOURCED_LIBRARY_COLUMNS` refresh set includes BOTH
      // `code_number` and `code_volume_letters`. So once cleared, any later run
      // that re-selects the release upserts those columns from upstream —
      // `jobs/library-call-number-dedup/README.md` states the mechanism
      // outright: while that ETL is live it will overwrite a renumber.
      //
      // For a relocated restore that is a silent revert ONTO THE OCCUPIED SLOT
      // — two cards on one shelf slot, the exact outcome the two-armed
      // resolution exists to prevent. It is latent rather than active only
      // because the job is unscheduled and refuses to run without
      // `LEGACY_ETL_ALLOW_BACKWARDS_WRITE=1`; the forced full re-sync its own
      // README documents is the live path that would trip it. Nothing here can
      // stop that job, so the relocation is made LOUD instead of silent: a
      // relocated card is the one state where a subsequent re-sync is
      // destructive, and an operator who reads this warning before running one
      // can re-check the slot afterwards.
      const legacyReleaseId = Number(capturedRow.legacy_release_id);
      if (Number.isInteger(legacyReleaseId)) {
        await tx.delete(library_delete_denylist).where(eq(library_delete_denylist.legacy_release_id, legacyReleaseId));
        if (relocated != null) {
          console.warn(
            '[Library] restore relocated library_id=%d to code_number=%d and cleared its delete-denylist row; ' +
              'a library-etl run that re-selects legacy_release_id=%d would overwrite code_number/code_volume_letters ' +
              'from upstream and return it to the occupied slot',
            row.entity_id,
            relocated,
            legacyReleaseId
          );
        }
      }

      entities.push({
        entity_kind: row.entity_kind,
        entity_id: row.entity_id,
        table: tableName,
        relocated_code_number: relocated ?? null,
        children: replayed,
        deviations,
      });
    }

    return { outcome: 'restored', entities };
  });

  // Same two records as the delete, for the same reason: the archive row is
  // durable but unwatched, and an incident responder works from a time
  // window rather than a batch id. Emitted only once the transaction has
  // committed, so a restore that rolled back — including after a nulled
  // reference or a dropped row — leaves neither. The record carries every
  // entity's `deviations`: the one place the departures from the snapshot are
  // written down besides the 200.
  if (outcome.outcome === 'restored') {
    const { entities } = outcome;
    console.warn('[Library] restore', JSON.stringify({ batch_id: batchId, resolution: resolution ?? null, entities }));
    getErrorReporter().addBreadcrumb({
      category: 'library.restore',
      level: 'info',
      message: 'POST /library/deleted/:batchId/restore replayed a batch',
      data: {
        batch_id: batchId,
        entity_ids: entities.map((entity) => entity.entity_id),
        deviations: entities.flatMap((entity) => entity.deviations),
      },
    });
  }
  return outcome;
};

// `tx` (BS#2474): `POST /library/filings` runs this read inside its own
// transaction, where it must (a) see the artist row the create arm inserted
// moments earlier in that same, uncommitted transaction, and (b) not borrow a
// second pool connection while the transaction's own sits reserved — see
// `addToRotation`'s identity-read comment for the pool-wedge mechanics.
//
// `genre_id` is required, not optional (BS#2587): call numbers are
// genre-scoped shelves -- the dedup slot key `jobs/library-call-number-dedup`
// enforces is `(artist_id, genre_id, code_number, ...)` -- so a MAX(code_number)
// scoped to `artist_id` alone reads off whichever genre happens to hold the
// highest number and proposes a number from the wrong shelf for any artist
// filed under more than one genre. An optional genre would leave that defect
// reachable from the next caller that forgets to pass one, which is how it
// arrived here in the first place: `generateArtistNumber`, the very next
// function below, has always taken `genre_id` for the same reason.
export const generateAlbumCodeNumber = async (
  artist_id: number,
  genre_id: number,
  tx?: DbTransaction
): Promise<number> => {
  const response = await (tx ?? db)
    .select({ code_number: library.code_number })
    .from(library)
    .where(and(eq(library.artist_id, artist_id), eq(library.genre_id, genre_id)))
    .orderBy(desc(library.code_number))
    .limit(1);
  //in case this is the first album
  let code_number = 1;
  if (response.length) {
    code_number = response[0].code_number + 1; //otherwise we increment on the last value
  }
  return code_number;
};

export const generateArtistNumber = async (code_letters: string, genre_id: number): Promise<number> => {
  const response = await artistCodeBucketQuery(code_letters, genre_id)
    .orderBy(desc(genre_artist_crossreference.artist_genre_code))
    .limit(1);

  // default to being first artist in the genre
  let artist_genre_code = 1;
  if (response.length) {
    artist_genre_code = response[0].code_number + 1; //otherwise we increment on the last value
  }
  return artist_genre_code;
};

/**
 * Partial-update payload for PATCH /library/:id. Every field is optional —
 * `updateAlbumInDB` only SETs keys that are present, so omitted fields are
 * never overwritten (PR #1154 review: a title-typo fix must not reset
 * disc_quantity to 1 or wipe alternate_artist_name / label_id).
 */
export type UpdateAlbumRow = {
  album_title?: string;
  label?: string | null;
  label_id?: number | null;
  genre_id?: number;
  format_id?: number;
  artist_id?: number;
  artist_name?: string;
  alternate_artist_name?: string | null;
  // BS#2004: nullable credited album artist; null clears it.
  album_artist?: string | null;
  disc_quantity?: number;
  code_number?: number;
  code_volume_letters?: string | null;
  // BS#1281 (Not-on-Discogs 1a). `discogs_unavailable_note` accepts an
  // explicit null (clearing the note when the flag drops); the SET loop below
  // preserves null because `null !== undefined`.
  discogs_unavailable?: boolean;
  discogs_unavailable_note?: string | null;
};

export const updateAlbumInDB = async (album_id: number, updates: UpdateAlbumRow) => {
  const set: Record<string, unknown> = { last_modified: sql`NOW()` };
  for (const key of [
    'album_title',
    'label',
    'label_id',
    'genre_id',
    'format_id',
    'artist_id',
    'artist_name',
    'alternate_artist_name',
    'album_artist',
    'disc_quantity',
    'code_number',
    'code_volume_letters',
    'discogs_unavailable',
    'discogs_unavailable_note',
  ] as const) {
    if (updates[key] !== undefined) set[key] = updates[key];
  }
  // Reset the artwork negative marker when the edit changes the pair the
  // lookup keys on. `enrichWithArtwork` asks LML about `(artist_name,
  // album_title)`, so a correction to either — or to `artist_id`, the column
  // the denormalized `artist_name` is sourced from — makes a stored "LML has no
  // cover for this" into a statement about a release that no longer exists
  // under that name. `updateRotation` resets `tracklist_lookup_attempted_at` on
  // the same trigger for the same reason.
  //
  // This is not in tension with the refill-then-swap rule below: clearing a
  // marker strands nothing. It restores eligibility, so the worst case is one
  // re-asked lookup, where clearing `artwork_url` would blank a column no
  // recurring job repairs. The controller's post-write re-enrich is a single
  // best-effort attempt — without this reset, one miss there would suppress the
  // corrected row for the rest of the window.
  if (updates.album_title !== undefined || updates.artist_name !== undefined || updates.artist_id !== undefined) {
    set.artwork_lookup_attempted_at = null;
  }
  // Deliberately NOT nulling the LML-derived columns (on_streaming /
  // artwork_url / canonical_entity_*) here. The old reset-then-maybe-refill
  // shape permanently wiped enrichment whenever the post-write re-lookup was
  // skipped (LML unconfigured) or found no match (transient outage, or a
  // freeform-radio artist with no Discogs "direct" match) — and no recurring
  // job repairs those columns (BS#1549). The controller now re-fires
  // enrichment and overwrites each column only on a successful lookup
  // (refill-then-swap), so a failed/empty lookup leaves the prior values
  // intact instead of stranding the row blank.
  const result = await db.update(library).set(set).where(eq(library.id, album_id)).returning({ id: library.id });
  return result[0];
};

/** Raw library row used by PATCH /library/:id to diff incoming fields. */
export const getLibraryRowById = async (album_id: number) => {
  const rows = await db
    .select({
      id: library.id,
      artist_id: library.artist_id,
      genre_id: library.genre_id,
      format_id: library.format_id,
      album_title: library.album_title,
      label: library.label,
      label_id: library.label_id,
      alternate_artist_name: library.alternate_artist_name,
      // BS#2004: projected so the #1555 no-op guard can see it — without
      // this, `null !== undefined` reads every album_artist PATCH as a change.
      album_artist: library.album_artist,
      disc_quantity: library.disc_quantity,
      code_number: library.code_number,
      // BS#2564: the PATCH handler's no-op short-circuit (#1555) compares
      // every computed update against the pre-edit row, so a PATCH that
      // resubmits the already-stored code_volume_letters needs this to
      // detect "no change" instead of running a no-op UPDATE.
      code_volume_letters: library.code_volume_letters,
      artist_name: library.artist_name,
      // BS#1281: the PATCH handler reads the live flag to judge a note-only
      // edit against the `flag ⟺ note` invariant.
      discogs_unavailable: library.discogs_unavailable,
      discogs_unavailable_note: library.discogs_unavailable_note,
    })
    .from(library)
    .where(eq(library.id, album_id))
    .limit(1);
  return rows[0];
};

/**
 * Outcome of a manual `POST /library/:id/discogs-recheck` (BS#1283 / epic
 * #1280 sub-issue 3). Mirrors the outcome taxonomy of the daily
 * `jobs/library-discogs-unavailable-recheck` cron's per-row path (that
 * standalone job package can't import from `apps/backend`, so the logic
 * below is intentionally duplicated — same pattern as
 * `jobs/rotation-release-id-backfill/lml-fetch.ts`'s BS#1516 trust gate
 * "mirrors the coordinator... which this job can't use because it imports
 * lml-client directly").
 */
export type DiscogsRecheckOutcome =
  | { outcome: 'matched'; discogsReleaseId: number; confidence: number }
  | { outcome: 'low_confidence_match'; confidence: number }
  | { outcome: 'no_match' };

/** Same floor as the daily recheck cron's `CONFIDENCE_FLOOR` — see `jobs/library-discogs-unavailable-recheck/orchestrate.ts`'s module doc for the rationale (stricter than the runtime lookup path's confidence bands, closing the "Natanya adversarial loop"). */
const DISCOGS_RECHECK_CONFIDENCE_FLOOR = 0.95;

const stampDiscogsRecheckTimestamp = async (album_id: number): Promise<void> => {
  await db
    .update(library)
    .set({ last_discogs_recheck_at: sql`now()` })
    .where(eq(library.id, album_id));
};

/**
 * Force-asks LML for a fresh Discogs match on a `discogs_unavailable`-
 * flaggable release, bypassing the runtime BS#1293 gate via
 * `forceLookup: true`. Applies the same 0.95 confidence floor, transactional
 * high-confidence writer (NO `IS NULL` guard on the rotation UPDATE — the
 * sticky-false-match fix, see `jobs/library-discogs-unavailable-recheck/
 * writer.ts`'s module doc), and low-confidence Sentry counter as the daily
 * cron. Used by the manual `POST /library/:id/discogs-recheck` admin
 * endpoint so an MD can close the "embargo just lifted, want it now" gap
 * without waiting for the next cron tick.
 */
export const recheckDiscogsAvailability = async (
  album_id: number,
  artist_name: string,
  album_title: string
): Promise<DiscogsRecheckOutcome> => {
  const response = await lookupMetadata(artist_name, album_title, undefined, {
    forceLookup: true,
    caller: 'library-discogs-unavailable-recheck',
  });

  // Distinguish a transient LML timeout body (`{timeout:true, results:[]}`,
  // e.g. LML#370 cascade-exhaustion) from a definitive no-match — same guard
  // as the daily cron's `jobs/library-discogs-unavailable-recheck/lml-fetch
  // .ts`. Throw instead of stamping `last_discogs_recheck_at` / returning
  // `no_match`: a timeout body is not evidence of "no Discogs match", and
  // stamping it here would wrongly exclude the row from the cron's 7-day
  // recheck window for a full week over a purely transient LML failure. The
  // thrown error surfaces as a 5xx on the admin endpoint, which is retryable
  // immediately (unlike the week-long deferral a wrong stamp would cause).
  if (response.timeout) {
    throw new Error('LML lookup returned a timeout body; treating as transient so the row stays retryable');
  }

  const top = response.results?.[0];
  const releaseId = top?.artwork?.release_id;
  // `release_id: 0` is the BS#1185 streaming-only sentinel — not a linkable
  // Discogs release; treat as no_match, same as the cron's lml-fetch.ts.
  if (typeof releaseId !== 'number' || releaseId <= 0) {
    await stampDiscogsRecheckTimestamp(album_id);
    return { outcome: 'no_match' };
  }

  const rawConfidence = top?.artwork?.confidence;
  const confidence = typeof rawConfidence === 'number' ? rawConfidence : 0;

  if (confidence < DISCOGS_RECHECK_CONFIDENCE_FLOOR) {
    logCounter('lml.lookup.recheck.match_found_on_flagged', 1, {
      confidence,
      artist_name,
      album_title,
      library_id: album_id,
    });
    await stampDiscogsRecheckTimestamp(album_id);
    return { outcome: 'low_confidence_match', confidence };
  }

  const written = await db.transaction(async (tx) => {
    // No IS-NULL guard — BY DESIGN. See jobs/library-discogs-unavailable-
    // recheck/writer.ts's module doc for the sticky-false-match rationale.
    // rotation.album_id is not unique (re-bins/re-adds), so this updates
    // EVERY rotation row for the album, not just one.
    await tx
      .update(rotation)
      .set({
        discogs_release_id: releaseId,
        discogs_release_id_source: 'recheck_after_unavailable',
      })
      .where(eq(rotation.album_id, album_id));

    const libraryUpdated = await tx
      .update(library)
      .set({
        discogs_unavailable: false,
        discogs_unavailable_note: null,
        last_discogs_recheck_at: sql`now()`,
      })
      .where(eq(library.id, album_id))
      .returning({ id: library.id });

    return libraryUpdated.length === 1;
  });

  if (!written) {
    throw new WxycError('Album not found', 404);
  }

  return { outcome: 'matched', discogsReleaseId: releaseId, confidence };
};

export type DeleteAlbumOutcome =
  | { outcome: 'deleted' }
  | { outcome: 'not_found' }
  | { outcome: 'lock_unavailable' }
  | {
      // `digital_asset.library_id` is NOT NULL with no `onDelete` (no cascade
      // AND no set-null), so an unguarded delete raises a raw FK-violation
      // 500 rather than silently destroying anything — but a raw 500 is
      // still the wrong outcome for this endpoint's documented four-outcome
      // taxonomy (204 / 409 refused-on-the-merits / 503 retryable / 404).
      // This is that refusal, scoped to the asset statuses that are real
      // blockers — see `NON_BLOCKING_DIGITAL_ASSET_STATUS`.
      outcome: 'has_digital_assets';
      assets: Array<{ id: number; provenance: string; discNumber: number; status: string }>;
    };

export type FlowsheetPlayImpact =
  { outcome: 'not_found' } | { outcome: 'found'; direct: number; rotationLinked: number; legacyLinked: number };

/**
 * BS#2592 pre-delete read: the three disjoint flowsheet-play arms
 * `deleteAlbumFromDB` counted before BS#2565 removed the refusal they fed
 * (see `047ad9ae^`'s copy of this function for the original query shapes).
 * Reported separately and never summed — the legacy arm STRANDS a play
 * rather than unlinking it, so a sum would misstate what the delete does.
 * Takes no lock and must never be called from inside
 * `runDeleteAlbumTransaction`: it exists to inform a confirmation screen the
 * delete transaction has no reason to wait on.
 *
 * Two statements, not one: a library existence probe (needed for the 404 --
 * the legacy arm's predicate depends on `existing.legacy_release_id`, so the
 * aggregate can't even be built before this resolves), then a SINGLE
 * statement that computes all three arms against one row set in one
 * snapshot. That second statement is what the atomicity claim below is
 * about: earlier revisions of this function ran the three counts as three
 * independent autocommit statements with no shared snapshot, so a row could
 * move between arms mid-read and be double-counted — collapsing them into
 * one statement closes that window entirely, because Postgres evaluates
 * every clause of a single statement against the same snapshot. The
 * existence probe racing a concurrent delete is just the ordinary
 * 404-vs-410 race any read-before-write endpoint has; it feeds no count, so
 * it cannot reintroduce a cross-arm miscount.
 *
 * A first cut of this collapse (BS#2592 review round 1) ran the `FILTER`
 * aggregate straight over `flowsheet` with no `WHERE` at all — correct, but
 * a full scan of the ~2.6M-row / ~1.7GB heap on every call, past the 5s
 * `DB_STATEMENT_TIMEOUT_MS`. This shape bounds the scan to the release's own
 * plays with a `WITH candidate_rows AS (... UNION ... UNION ...)` CTE, one
 * branch per arm, each a standalone, single-predicate `SELECT` the planner
 * can satisfy from an existing index without any help from OR-clause
 * handling:
 *   - `WHERE flowsheet.album_id = $albumId` — `flowsheet_album_id_linked_idx`
 *     (partial, `WHERE album_id IS NOT NULL`; a bound equality on a non-null
 *     value implies the partial predicate).
 *   - `INNER JOIN rotation ON rotation.id = flowsheet.rotation_id AND
 *     rotation.album_id = $albumId` — driven from `rotation`'s own
 *     `album_id_idx` (a release has at most a handful of rotation rows
 *     across its kill/reactivate history), nested-loop-indexed into
 *     `flowsheet_rotation_id_idx` (partial, `WHERE rotation_id IS NOT
 *     NULL`) per matching rotation id. Deliberately a `JOIN`, not a bare
 *     `rotation_id IN (subquery)`: that shape sits fine on its own (as the
 *     `rotationLinked`/`legacyLinked` `FILTER`s below still use it,
 *     unchanged), but nested inside a flat `WHERE ... OR ... OR ...` a
 *     `SubLink` disjunct isn't one `match_clause_to_index` can turn into a
 *     bitmap index scan, and the whole `OR` falls back to a seq scan — the
 *     exact failure mode this rewrite exists to close. An explicit `JOIN`,
 *     as its own `UNION` branch rather than one arm of an `OR`, has no such
 *     ambiguity. An album with zero rotation rows makes this branch's
 *     `JOIN` match nothing — the empty-rotation-set case degrades to
 *     "contributes no candidate rows," with no special-casing needed.
 *   - `WHERE flowsheet.legacy_release_id = $legacyReleaseId` --
 *     `flowsheet_legacy_release_id_idx` (full index; also degrades safely
 *     to zero rows when `existing.legacy_release_id` is NULL, since `col =
 *     NULL` matches nothing).
 * `UNION` (not `UNION ALL`) is the actual bound: it dedups a row that
 * matches more than one branch — the routine tubafrenzy-webhook shape
 * where one row carries `album_id`, `rotation_id`, AND `legacy_release_id`
 * together — down to one `candidate_rows` entry, so `count(*) FILTER (...)`
 * below still counts real rows, not branch memberships. The three `FILTER`
 * predicates that partition `candidate_rows` into the disjoint arms are
 * SEMANTICALLY equivalent to the ones the prior revision ran directly over
 * `flowsheet` — every arm was re-checked against `047ad9ae^`, including NULL
 * `album_id`/`legacy_release_id` and the empty-rotation-set case — but they
 * are NOT textually unchanged, and the difference is load-bearing. The prior
 * revision interpolated Drizzle `Column` objects, which render
 * schema-qualified against `flowsheet`; these are bare identifiers that
 * resolve against `candidate_rows`' OUTPUT ALIASES. They therefore bind to
 * whatever `candidateRowProjection` names its keys, not to the table: rename
 * or re-alias a key there and these predicates must be re-read, not assumed
 * untouched.
 *
 * Rotation membership in those `FILTER` predicates is still a correlated
 * subquery (`rotation.album_id = ...`), not a JS-materialized id list: an
 * empty result set makes `IN (...)` false — never NULL — for every row
 * regardless of `flowsheet.rotation_id`'s own nullness, which is exactly
 * the "this album has no rotation rows" case a hand-written short-circuit
 * would otherwise need to special-case. Running over `candidate_rows`
 * instead of `flowsheet`, that subquery now evaluates against a handful of
 * rows rather than 2.6M, so its own index support is no longer
 * performance-critical.
 *
 * Staleness: this statement's own snapshot is internally consistent — the
 * three `FILTER`s partition ONE row set, so `direct` + `rotationLinked` +
 * `legacyLinked` never double-counts or drops a row that existed at the
 * moment this statement ran. What it does NOT guarantee is that these
 * numbers still hold by the time a librarian, having read them, clicks
 * delete: this is a standalone advisory read with no lock (deliberately --
 * see the function's opening paragraph), and `jobs/legacy-linkage-resolve`
 * runs every 30 minutes re-linking exactly this data. Its flowsheet pass
 * moves a row OUT of `legacyLinked` and INTO `direct` whenever
 * `library.legacy_release_id` newly resolves to a `library.id` (`UPDATE
 * flowsheet SET album_id = l.id ... WHERE album_id IS NULL`); its rotation
 * pass moves a row OUT of `legacyLinked` (or out of no arm at all) and INTO
 * `rotationLinked` whenever a previously-unlinked `rotation.album_id`
 * resolves the same way. Ordinary corrections (an MD re-pointing
 * `flowsheet.album_id` via `updateEntry`) can move a row again later still.
 * So: any of the three counts may differ, in either direction, by the time
 * the delete this read precedes actually runs — not a one-sided
 * undercount-only bound on `legacyLinked` alone, and not a guarantee this
 * function could only buy by taking a lock it deliberately does not take.
 */
export const getFlowsheetPlayImpact = async (album_id: number): Promise<FlowsheetPlayImpact> => {
  const [existing] = await db
    .select({ legacy_release_id: library.legacy_release_id })
    .from(library)
    .where(eq(library.id, album_id))
    .limit(1);
  if (!existing) {
    return { outcome: 'not_found' };
  }

  const rotationIdsForAlbum = db.select({ id: rotation.id }).from(rotation).where(eq(rotation.album_id, album_id));

  // Row shape the three `UNION`ed `SELECT`s below all share, in the same
  // column order, so they stay aligned by construction (see `rawProjection`'s
  // docblock on why that matters for a hand-written multi-branch query). `id`
  // is the PK and is what makes `UNION` (not `UNION ALL`) a correct row-level
  // dedup rather than a value-level one: a row is a genuine duplicate across
  // branches only if every column, `id` included, matches — which happens
  // exactly when it's the same physical row, never a coincidence. Kept local
  // to this call rather than hoisted to module scope: it is the only
  // consumer, and several unit tests supply their own minimal
  // `@wxyc/database` mock that only stocks the tables their own call graph
  // touches — a module-top-level reference to `flowsheet` would demand it
  // everywhere, for one caller's benefit.
  const candidateRowProjection = rawProjection({
    id: flowsheet.id,
    album_id: flowsheet.album_id,
    rotation_id: flowsheet.rotation_id,
    legacy_release_id: flowsheet.legacy_release_id,
  });

  const [counts] = (await db.execute(sql`
    WITH candidate_rows AS (
      SELECT ${candidateRowProjection}
      FROM ${flowsheet}
      WHERE ${flowsheet.album_id} = ${album_id}::int
      UNION
      SELECT ${candidateRowProjection}
      FROM ${flowsheet}
      INNER JOIN ${rotation} ON ${rotation.id} = ${flowsheet.rotation_id} AND ${rotation.album_id} = ${album_id}::int
      UNION
      SELECT ${candidateRowProjection}
      FROM ${flowsheet}
      WHERE ${flowsheet.legacy_release_id} = ${existing.legacy_release_id}::int
    )
    SELECT
      count(*) FILTER (WHERE album_id = ${album_id}::int)::int AS ${sql.identifier('direct')},
      count(*) FILTER (
        WHERE rotation_id IN (${rotationIdsForAlbum})
          AND album_id IS DISTINCT FROM ${album_id}::int
      )::int AS ${sql.identifier('rotationLinked')},
      count(*) FILTER (
        WHERE legacy_release_id = ${existing.legacy_release_id}::int
          AND album_id IS DISTINCT FROM ${album_id}::int
          AND (rotation_id IS NULL OR rotation_id NOT IN (${rotationIdsForAlbum}))
      )::int AS ${sql.identifier('legacyLinked')}
    FROM candidate_rows
  `)) as unknown as Array<{ direct: number; rotationLinked: number; legacyLinked: number }>;

  return {
    outcome: 'found',
    direct: Number(counts?.direct ?? 0),
    rotationLinked: Number(counts?.rotationLinked ?? 0),
    legacyLinked: Number(counts?.legacyLinked ?? 0),
  };
};

/**
 * The one `digital_asset.status` that does NOT make a release undeletable.
 *
 * The refusal exists because `digital_asset.library_id` is NOT NULL with no
 * `onDelete`, so the delete must either refuse or destroy the row — and for a
 * LIVE asset that row is rip evidence plus S3-backed `digital_asset_file`
 * keys nobody can casually re-enter. `'rejected'` is deliberately excluded: a
 * reviewer has already decided that asset is wrong, and NO endpoint in this
 * service can clear or delete a `digital_asset` row (the only
 * `delete(digital_asset*)` anywhere is `jobs/digital-archive-bind/write.ts`'s
 * `digital_asset_file` reopen sweep), so refusing on a rejected row would make
 * the release permanently undeletable through the API over evidence the
 * station already threw out — recoverable only by hand-written SQL against
 * prod. That state arises without anyone erring: `merge.ts` notes a merge
 * "can leave an album bound to a rejected asset".
 *
 * `jobs/library-call-number-dedup/merge.ts` already classifies this table as
 * RECOVERABLE and deletes through it on a merge — "BS#2319's bind job
 * discovers assets by scanning the store, so a re-run re-binds an orphan" —
 * logging the orphaned `object_key`s on the way out. This constant is the
 * narrower half of that same judgement: a live binding is worth refusing
 * over, a rejected one is not. Where merge.ts can only log the keys, this
 * delete captures the rejected `digital_asset` rows AND their
 * `digital_asset_file` rows into `catalog_delete_snapshot` first, so the
 * re-bind those objects are owed stays findable.
 *
 * Written as "everything except this value" rather than an allowlist of
 * blockers. `status` is a closed vocabulary today — `'needs_review' |
 * 'bound' | 'rejected'`, enforced by `digital_asset_status_ck` in migration
 * 0197 — but the CD-rip phase plans to widen it with `'pulled'` /
 * `'ripped'` / `'exception'`, so a status added by a later widening
 * migration blocks by default instead of silently becoming
 * deletable-through.
 */
export const NON_BLOCKING_DIGITAL_ASSET_STATUS = 'rejected';

/**
 * The authenticated subject that issued a delete, recorded on the denylist
 * row. Every field is optional: `AUTH_BYPASS` and malformed-but-accepted
 * tokens produce a partial (or empty) actor, and a missing attribution must
 * never be a reason to refuse the delete. Structurally identical to
 * `CatalogDeleteActor` (`@wxyc/database`) — an alias rather than a second
 * declaration, so the two stay in lockstep by construction.
 */
export type DeleteAlbumActor = CatalogDeleteActor;

/**
 * Bounds how long the delete will wait for the row locks it takes. Chosen
 * BELOW Postgres's default `deadlock_timeout` (1 s) on purpose — see the
 * lock-order discussion in `deleteAlbumFromDB`'s docstring, and
 * `SUB_DEADLOCK_LOCK_TIMEOUT_MS` for the shared rationale. A librarian's
 * delete is a rare, retryable administrative action; a live DJ's play insert
 * is not, so when the two contend this side is the one that gives up.
 */
export const DELETE_ALBUM_LOCK_TIMEOUT_MS = SUB_DEADLOCK_LOCK_TIMEOUT_MS;

/**
 * Hard-deletes a library release (BS#2112, D10 policy). BS#2565 (D1) removed
 * the 409 refusal D10 used to raise when the release carried `flowsheet`
 * plays, so the delete now proceeds regardless of what it carries. That does
 * not make the mechanism below irrelevant — with nothing left to refuse
 * over, what this docstring describes is no longer a justification for
 * stopping the delete, it is simply what happens: `flowsheet.album_id` is
 * `onDelete: 'set null'`, so the delete blanks it on every play that named
 * this release directly. That is the exact hazard the
 * WXYC/Backend-Service#2108 orphan audit exists to describe, now realized on
 * every delete rather than refused on.
 *
 * **The delete reaches a play through TWO paths, not one.** `rotation.album_id`
 * is `onDelete: 'cascade'` and `flowsheet.rotation_id` is `onDelete: 'set
 * null'`, so deleting a release also cascades its `rotation` row away and, as
 * a consequence, blanks `rotation_id` on every play that reached the release
 * only through that rotation entry. That is not an edge case: the tubafrenzy
 * webhook resolves `album_id` and `rotation_id` independently
 * (`internal.route.ts:321-325`), so a play routinely carries a `rotation_id`
 * with a NULL `album_id` — invisible to anything that only reads the direct
 * FK, and its provenance blanked just as thoroughly. Both SET NULLs are
 * UPDATEs on `flowsheet`, so each fires `bump_flowsheet_updated_at` and
 * `touch_flowsheet_watermark`, republishing untouched history to every
 * polling client — a side effect of the cascade, not of anything this
 * endpoint chooses to do.
 *
 * **A third path is stranded, not merely unlinked — and nothing here can see
 * it happen.** `flowsheet` also carries a bare `legacy_release_id` (no FK,
 * `flowsheet_legacy_release_id_idx` only): the tubafrenzy webhook writes it
 * on every entry, and `album_id` is resolved from it later, on a half-hourly
 * cron, by `jobs/legacy-linkage-resolve`. A play sitting in that window has a
 * NULL `album_id` and no `rotation_id`, so neither lock this transaction
 * takes (below) touches it — with no FK there is no RI check for a
 * `FOR UPDATE` to conflict with, so nothing here can detect, block, or even
 * see a webhook INSERT landing in that same instant. For the other two paths
 * that would only mean a slightly staler link; for this one it is stranded
 * unless the batch is restored, because deleting the release means the
 * denylist blocks any future `library` row from carrying that
 * `legacy_release_id` for the resolver to join to. A restore puts the
 * original row, and its legacy id, back and deletes the denylist row, after
 * which the resolver's flowsheet pass (`f.legacy_release_id =
 * l.legacy_release_id AND f.album_id IS NULL`, half-hourly) re-links the play.
 * The other two arms just lose their link — the play, and its provenance up to
 * that point, survive with `album_id` or `rotation_id` gone NULL. Until a
 * restore, this arm loses its only remaining path to ever gaining one at all.
 * That asymmetry is real, and this endpoint does nothing about it: it does
 * not detect the exposure, does not report it, and does not slow down for
 * it. A pre-delete read that tells a librarian what a delete would strand
 * needs to keep this arm apart from the other two for exactly that reason —
 * and that read is not this endpoint (see the controller docstring). Once
 * the resolver DOES turn a play's `legacy_release_id` into an `album_id`
 * before the delete reaches it, the exposure is over: setting `album_id`
 * fires the FK check, which takes `FOR KEY SHARE` on the library row this
 * transaction holds `FOR UPDATE`, fencing the resolver's own UPDATE exactly
 * like every other `album_id` writer below.
 *
 * **Concurrency.** There is no refusal left here for a check-then-act race to
 * undermine — nothing this transaction decides depends on whether a play
 * attached a moment before or after it ran. What the two `FOR UPDATE` locks
 * below still buy has nothing to do with plays: the lock on the `library`
 * row fences the `has_digital_assets` check-and-act against a concurrent
 * `digital_asset` INSERT (its FK check takes `FOR KEY SHARE` on the same
 * row), and the lock on the release's `rotation` rows fences the
 * `rotation_urls` capture's atomicity the same way — see the comments at
 * those two call sites for how. Both use `FOR UPDATE`, not
 * `FOR NO KEY UPDATE`: only `FOR UPDATE` conflicts with the `FOR KEY SHARE`
 * an inserting writer's FK check takes on the parent row.
 *
 * Holding those locks for the whole transaction has a side effect worth
 * naming even though nothing here depends on it: it serializes every writer
 * that attaches a play to this release THROUGH AN FK while the delete is in
 * flight, rather than letting one land mid-delete. `addTrack`
 * (`flowsheet.service.ts:926`), the tubafrenzy webhook's INSERT
 * (`internal.route.ts:505`), the scheduled resolver's drain UPDATE
 * (`jobs/legacy-linkage-resolve/job.ts:470`), and `linkRotationToAlbum`'s
 * retroactive play flip (this file, line 1852) each set `flowsheet.album_id`,
 * which fires an FK check taking `FOR KEY SHARE` on the library row —
 * conflicting with the `FOR UPDATE` this transaction already holds. That
 * enumeration is meant to be exhaustive, and it is what a reviewer reads to
 * decide whether some newly-added write site is already covered:
 * `linkRotationToAlbum`'s UPDATE is fenced exactly like the other three,
 * because setting `album_id` triggers the identical FK check. The
 * `rotation_id` path is fenced the identical way by the rotation-row lock —
 * its writers take `FOR KEY SHARE` on the `rotation` row and never touch the
 * `library` row at all, which is why one lock does not stand in for the other.
 *
 * **What that fencing guarantees, and the one path it cannot reach.** For the
 * two FK-backed paths the guarantee is total, and whichever side commits
 * first wins outright: land before this transaction's lock and the play is
 * cleanly blanked by the DELETE's own cascading SET NULL when it runs; try to
 * land after and the write blocks until this transaction finishes, then fails
 * its own FK check against a library row that is simply gone. Neither path
 * can end up half-linked. That is NOT a blanket guarantee about plays, and it
 * must not be read as one — the third path above lies entirely outside it. A
 * webhook INSERT whose `album_id` AND `rotation_id` both resolve NULL
 * (`internal.route.ts:495-503` documents why `resolveAlbumId` legitimately
 * returns NULL) fires no RI check at all, so it takes `FOR KEY SHARE` on
 * nothing, conflicts with neither lock, and commits freely inside the delete
 * window while naming the release by `legacy_release_id`. The cascade never
 * reaches that row — it matches only on `album_id`/`rotation_id` — and the
 * denylist row written here keeps the resolver from joining it to any future
 * `library` row. So a play CAN attach to a release mid-deletion and be left
 * naming a release that no longer exists, unless the batch is restored (the
 * restore puts the legacy id back, and the resolver then re-links it). No lock available
 * to this transaction prevents it, because there is no FK to lock against;
 * only a pre-delete read that shows a librarian what the delete would strand
 * can (see the controller docstring).
 *
 * **What the losing side pays, and where that is fixed.** Before BS#2565 a
 * release carrying legacy-linked plays was precisely the case that returned
 * 409, so the delete rolled back, released its locks, and the resolver
 * always won. Now the delete wins and the loser takes a raw SQLSTATE 23503.
 * For `jobs/legacy-linkage-resolve` that is now a STAND-DOWN, not a failed
 * run (BS#2594): its drain UPDATE runs inside `runGuardedDrain`, which
 * converts `LOCK_CONTENTION_SQLSTATES` — exactly {`55P03`, `40P01`}
 * (`shared/database/src/sqlstate.ts`) — into a clean `lock_contention`
 * stand-down, and separately converts a `23503` against one of the two FK
 * constraints this exact race can hit (`flowsheet_album_id_library_id_fk` /
 * `rotation_album_id_library_id_fk`, checked by constraint name via
 * `isRetiredLinkageCandidateError` in `jobs/legacy-linkage-resolve/
 * retired-candidate.ts`) into a `retired_candidate` stand-down — a SIBLING
 * conversion, not a widening of `LOCK_CONTENTION_SQLSTATES` itself, so a
 * `23503` on any OTHER constraint still rethrows and fails the run (pinned by
 * that job's unit test "does not mistake an unrelated wrapped error for lock
 * contention"). Its cohort still spans every release, so one librarian
 * delete still discards that run's linkage repair for the WHOLE pass —
 * Postgres reports only the one row it was checking when the delete
 * committed, not how many others in the cohort also point at a now-deleted
 * `library` row — and the next half-hourly run self-heals, same as before.
 * What changed is how that discard is reported: it is a `captureWarning`
 * under its own fingerprint, `legacy-linkage-resolve.retired_linkage_
 * candidate` (distinct from `lock_contention`'s), not a Sentry issue, and the
 * run withholds its heartbeat so a collision that keeps recurring still
 * escalates via the run-gap warning instead of going quiet. `addTrack` is
 * newly exposed the same way and is NOT fixed by this change — a DJ adding a
 * track to a release being deleted still gets an opaque FK-violation 500
 * where the base refused the delete instead; mapping that to a named client
 * error remains a separate change against `flowsheet.service.ts`. Do NOT
 * widen `LOCK_CONTENTION_SQLSTATES` itself to cover `23503`: that set is
 * shared by every lock-bounded writer in the service, and a real FK bug in
 * any of them would go silent — the retired-candidate conversion stays
 * scoped to exactly the two constraints named above.
 *
 * **Lock order, and why it is bounded rather than reasoned about.** This
 * transaction takes library-then-rotation. A single `flowsheet` INSERT
 * carrying BOTH `album_id` and `rotation_id` (`internal.route.ts:505`,
 * `flowsheet.service.ts:922`) takes the same two locks via its two RI checks,
 * in Postgres's trigger firing order — which is by trigger name, and RI
 * triggers are named `RI_ConstraintTrigger_c_<oid>`, so the order is really
 * constraint-creation order. Today that favours us: `flowsheet.album_id`'s FK
 * predates `flowsheet.rotation_id`'s (migration 0097), so the writer also
 * goes library-then-rotation and the two orders agree. But that is an
 * accident of OIDs, not an invariant — migration 0147 in this very PR drops
 * and re-adds a constraint, which is exactly the operation that reorders
 * them, and OIDs can wrap. If the order ever inverts, one side deadlocks, and
 * the side that loses might be a DJ's play insert mid-show.
 *
 * **The snapshot widens that footprint, and the same bound covers it.** The
 * capture takes `FOR SHARE` on every child row it reads (see
 * `captureCatalogDeleteSnapshot`), so the full order is library → rotation →
 * digital_asset → the release's intake items → each captured child, in the order
 * the `children` list gives.
 * That is a real widening — a DJ editing a bin note, or a librarian editing a
 * review, on THIS release now contends with the delete where before it did
 * not — and it is deliberate: without it such an edit commits between the
 * capture and the cascade and is destroyed with only its pre-edit version
 * snapshotted, which is the silent loss this whole feature exists to prevent.
 * The rotation and library locks need no order reasoning, for the reason above:
 * nothing there is ordered against, only bounded. The item and review locks DO
 * have an order, because the review writers that take two locks take the item
 * first and the review second: today `updateReview`, `submitReview` and
 * `deleteReview` through `lockReviewAfterItem` (`reviews.service.ts`); the print
 * (`printIntakeItem`, BS#2804) and review-accept (`acceptReview`, BS#2860) writers follow the same
 * order. So the delete takes its intake items `FOR UPDATE` in one ascending-`id`
 * statement, before `copyCitedCoverReviews` and before the capture's `FOR SHARE`
 * on any review: library, then items, then reviews. A writer that locked a
 * review and then an item would still deadlock with this delete.
 *
 * That order is what keeps the delete and the review writers out of a cycle; the
 * bound is only the backstop for a cycle some other writer could still build.
 * The transaction sets `lock_timeout` to {@link DELETE_ALBUM_LOCK_TIMEOUT_MS},
 * deliberately BELOW
 * the default 1 s `deadlock_timeout`, which makes this transaction give up
 * before the deadlock detector even runs — the librarian gets a clean,
 * retryable `lock_unavailable` (503) instead of the DJ getting an aborted
 * insert or a 35 s hang against the server timeout. `40P01` is mapped the
 * same way for the case where a non-default `deadlock_timeout` gets there
 * first. `SET LOCAL` only scopes inside an explicit transaction under the
 * postgres-js driver (see `shared/database/src/freetext-enumerate.ts`), which
 * is where this runs.
 *
 * **Durability.** The delete records the release's `legacy_release_id` in
 * `library_delete_denylist` in the same transaction. `jobs/library-etl`'s
 * `package.json` now declares `job-type: one-shot` (`cd8f058e`, wiki#89
 * Phase 3.5), so the deploy no longer re-registers its crontab entry — but
 * `cd8f058e`'s own commit message is explicit that it did not remove any
 * half-hourly crontab line already installed on a host ("the deploy only
 * ever installs crontab lines, never deletes them"), so whether that line still fires
 * anywhere is a separate, unverified fact this comment does not assume
 * either way. It does not need to: `loadDeleteDenylist`,
 * `isDeniedAtWriteTime`, and `reconcileDenylistedInserts` in `job.ts` all
 * consult this denylist row and skip a denylisted release on every
 * invocation — scheduled or by hand — so the release is NOT resurrected
 * while its row here survives. What actually re-inserts it is clearing that
 * row (see the un-delete recipe on `library_delete_denylist`'s own
 * docstring in `schema.ts`), not the job's schedule state. The same
 * transaction also writes a `catalog_delete_snapshot` row via
 * `captureCatalogDeleteSnapshot` (below) holding the `library` row ITSELF plus
 * every irreplaceable child, which is the actual undo path — the denylist only
 * ever protected the parent row from being REINSTATED, never recorded what it
 * said. That parent capture is not redundant with the ETL:
 * `jobs/library-etl` refreshes only `LEGACY_SOURCED_LIBRARY_COLUMNS`, so
 * `label`, `label_id`, `discogs_unavailable`, `discogs_unavailable_note` and
 * the LML-resolved columns were never recoverable from upstream at all — and
 * since the wiki#89 Phase 3.5 freeze there is no upstream row to re-import for
 * a release Backend minted itself (BS#1963 mints `legacy_release_id` from a
 * sequence), which is every release filed through the new classic UI. For
 * those, the ETL restore path cannot work, and this row is the only record of
 * what the release said.
 *
 * **Attribution.** `actor` is recorded on the denylist row. It is optional at
 * every field: a delete under `AUTH_BYPASS` records what it has. Losing the
 * audit trail is bad; refusing the librarian's delete because the token was
 * thin would be worse.
 *
 * **Cover-review copy (BS#2875).** A record that took its cover review from this
 * release (`intake_items.accepted_review_id` names one of the release's reviews,
 * and the record was not filed as this release) is given its own complete copy
 * of that review before anything is captured, by `copyCitedCoverReviews`
 * (`cited-review-copy.service.ts`): without it the cascade on `reviews.album_id`
 * would take the review and `ON DELETE SET NULL` would blank the record's
 * `accepted_review_id`. It runs after the `not_found` and `has_digital_assets`
 * returns, so a refused delete copies nothing, and takes its locks inside this
 * transaction under the same `lock_timeout`: the citing items are already held
 * from the items lock above, then the reviews to copy are taken `FOR SHARE` in
 * ascending `id`, so item rows are still taken before review rows.
 *
 * Four FKs are resolved explicitly inside the same transaction rather than
 * left to the schema, because each would otherwise fail the DELETE below
 * with a raw FK-violation error: `bins.album_id` (NOT NULL, no `onDelete`),
 * `library_identity` / `library_identity_source` (`library_id`, no
 * `onDelete`), and `artist_library_crossreference.library_id` — schema.ts
 * declares this last one `onDelete: 'cascade'`, but the live constraint
 * (migration 0022) was created `ON DELETE no action` and never migrated to
 * match; verified directly against `pg_constraint.confdeltype` on the dev
 * DB (BS#2112 review). Migration 0147 repairs the constraint; the explicit
 * delete stays so the endpoint is correct on any environment that has not
 * applied it yet. `digital_asset.library_id` is the same shape (NOT NULL, no
 * `onDelete`) and is resolved BOTH ways, on the asset's status: a LIVE asset
 * (anything but `'rejected'`) is audio-archive metadata (rip evidence,
 * S3-backed `digital_asset_file` rows) nobody can casually re-enter, so a
 * release bound to one is refused outright — see the `has_digital_assets`
 * outcome and `NON_BLOCKING_DIGITAL_ASSET_STATUS` below; a `'rejected'` asset
 * is snapshotted with its `digital_asset_file` rows and then deleted through,
 * because no endpoint can clear such a row and refusing on it would leave the
 * release permanently undeletable. `album_popularity.representative_library_id` is
 * nulled explicitly too — it names a library row but carries no FK at all,
 * so nothing would otherwise stop it dangling. Every other dependent
 * (`rotation`, `library_urls`, `album_metadata`, `album_critic_reviews`,
 * `reviews`, `compilation_track_artist`, `uncovered_release_search_markers`,
 * `intake_items` (`album_id`; its `cited_album_id` is `set null`), `review_prints`,
 * `fcc_notes`: real `onDelete: 'cascade'`; `album_review_submissions`: `onDelete: 'set
 * null'`, so that row SURVIVES the delete with a NULL link and is
 * deliberately NOT snapshotted — see the capture's own comment for that and
 * for the ADR-0011 PII reason it must stay out) is left to its own FK. `library_watermark` advances via the
 * `touch_library_watermark` trigger (migration 0104/0142, unqualified on
 * DELETE) — no app-level bump needed.
 *
 * `library_identity_history` is the one reference deliberately LEFT dangling.
 * It is one of the THREE FK-less pointers at `library.id` (`schema.ts`,
 * `integer().notNull()` with no `.references()`; the census of all three is on
 * `catalog_delete_snapshot` there), and it is a supersedure
 * audit log: the whole reason it carries no FK is that a history row has to
 * outlive the row it describes, so cascading or nulling it here would destroy
 * exactly the record an auditor came for. After a delete its `library_id`
 * resolves to nothing; a reader should treat that as "hard-deleted" — the
 * matching `catalog_delete_snapshot` row (entity kind `'library'`, this id,
 * who and when) is the corroborating evidence — not as corruption, and
 * an orphan scan over `library.id` must exclude it. Same reasoning is written
 * up on the table itself in `schema.ts` and in
 * `jobs/library-call-number-dedup/README.md`'s reference-site table, whose
 * `FK_TARGETS` repoints (rather than orphans) the column on a merge.
 */
export const deleteAlbumFromDB = async (
  album_id: number,
  actor: DeleteAlbumActor = {}
): Promise<DeleteAlbumOutcome> => {
  try {
    return await runDeleteAlbumTransaction(album_id, actor);
  } catch (error) {
    if (isLockContentionError(error)) {
      // Not an error condition worth a Sentry issue: it means a live writer
      // held the row and this transaction stood down on purpose. Breadcrumb
      // only, so it shows up as context if something else fails later.
      getErrorReporter().addBreadcrumb({
        category: 'library.delete',
        level: 'warning',
        message: 'DELETE /library/:id stood down on lock contention',
        data: { album_id, code: extractSqlState(error) },
      });
      return { outcome: 'lock_unavailable' };
    }
    throw error;
  }
};

const runDeleteAlbumTransaction = async (album_id: number, actor: DeleteAlbumActor): Promise<DeleteAlbumOutcome> => {
  return db.transaction(async (tx) => {
    // Bound every lock wait below. Deliberately under the default 1s
    // `deadlock_timeout` so this transaction is always the one that gives
    // up — see the lock-order paragraph in the docstring. `SET LOCAL` scopes
    // to this transaction only.
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${DELETE_ALBUM_LOCK_TIMEOUT_MS}ms'`));

    // FOR UPDATE, not FOR NO KEY UPDATE — see the docstring's Concurrency
    // paragraph. This is the lock that makes the has_digital_assets guard
    // below an atomic check-and-act against a concurrent digital_asset
    // INSERT, and that serializes any writer attaching flowsheet.album_id to
    // this release for as long as the delete is in flight.
    const existing = await tx
      .select({ id: library.id, legacy_release_id: library.legacy_release_id })
      .from(library)
      .where(eq(library.id, album_id))
      .limit(1)
      .for('update');
    if (existing.length === 0) {
      return { outcome: 'not_found' };
    }
    const { legacy_release_id } = existing[0];

    // Lock the release's rotation rows for the same reason: a writer setting
    // `flowsheet.rotation_id` takes FOR KEY SHARE on the ROTATION row, never
    // on the library row, so the lock above does not cover that path. Taken
    // for its lock alone — the rows themselves are unread, which is why
    // nothing binds the result. Load-bearing for the `rotation_urls` capture
    // below: an INSERT into `rotation_urls` takes FOR KEY SHARE on its
    // `rotation` row, not on `library`, so it is this `.for('update')` — not
    // the one above — that blocks a concurrent write from landing between
    // that capture's subquery and the cascade delete. Do not drop or move
    // this lock without re-checking that capture's atomicity.
    await tx.select({ id: rotation.id }).from(rotation).where(eq(rotation.album_id, album_id)).for('update');

    // Refuse before any delete runs when the release has a LIVE digital
    // asset. `digital_asset.library_id` is NOT NULL with no `onDelete` (no
    // cascade, no set-null), so an unguarded `DELETE FROM library` below
    // would raise a raw FK-violation 500 — the wrong outcome for this
    // endpoint's documented four-outcome taxonomy (204 / 409 refused on the
    // merits / 503 retryable / 404). Which statuses count as live, and why
    // `'rejected'` does not, is on `NON_BLOCKING_DIGITAL_ASSET_STATUS`.
    //
    // An INSERT into `digital_asset` needs no extra lock to be fenced: it
    // takes `FOR KEY SHARE` on the referenced `library` row via its own FK
    // check, which already conflicts with the `FOR UPDATE` this transaction
    // took on that row above, so a concurrent `jobs/digital-archive-bind`
    // write cannot land between this check and the DELETE. A status UPDATE is
    // NOT fenced that way — Postgres takes no lock on the parent row for an
    // UPDATE that leaves the FK column alone — so this SELECT takes
    // `FOR UPDATE` on the asset rows themselves. Without it, a reviewer
    // flipping a rejected asset to `'bound'` between this check and the
    // delete-through below would have their now-live asset destroyed.
    const digitalAssetRows = await tx
      .select({
        id: digital_asset.id,
        provenance: digital_asset.provenance,
        disc_number: digital_asset.disc_number,
        status: digital_asset.status,
      })
      .from(digital_asset)
      .where(eq(digital_asset.library_id, album_id))
      .for('update');
    const blockingAssets = digitalAssetRows.filter((row) => row.status !== NON_BLOCKING_DIGITAL_ASSET_STATUS);
    if (blockingAssets.length > 0) {
      return {
        outcome: 'has_digital_assets',
        assets: blockingAssets.map((row) => ({
          id: row.id,
          provenance: row.provenance,
          discNumber: row.disc_number,
          status: row.status,
        })),
      };
    }
    // Whatever is left is rejected, so the delete proceeds through it.
    const rejectedAssetIds = digitalAssetRows.map((row) => row.id);

    // Lock the release's intake items before any review is locked or copied:
    // the items filed as this release and the items whose accepted review is one
    // of its reviews, in one statement in ascending `id`. The review writers
    // lock their item and then their review (`lockReviewAfterItem`; the print
    // and accept writers, BS#2804 and BS#2860, do the same), so taking the
    // same order here (library, items, reviews) leaves the capture's and the
    // copy's later review locks no cycle to join. The review test is a subquery
    // so one table is in the `FROM` and a plain `.for('update')` works.
    await tx
      .select({ id: intake_items.id })
      .from(intake_items)
      .where(
        sql`${intake_items.album_id} = ${album_id} OR ${intake_items.accepted_review_id} IN (SELECT ${reviews.id} FROM ${reviews} WHERE ${reviews.album_id} = ${album_id})`
      )
      .orderBy(asc(intake_items.id))
      .for('update');

    // A record that took its cover review from this release keeps a complete
    // copy of it (BS#2875; see the docstring). After the refusals above, so a
    // refused delete copies nothing, and before the capture, so the originals
    // are captured as they stand and the copies, rows of surviving records, are
    // not.
    await copyCitedCoverReviews(tx, album_id);

    // Capture the release row ITSELF plus its irreplaceable children BEFORE
    // any delete runs, so a failed capture rolls back with the delete instead
    // of leaving the subtree unrecoverable. Each child is just its FK column —
    // the table it reads and the JSON key it lands under are derived from that
    // column, so a table/column mismatch is unrepresentable rather than merely
    // documented (see `CatalogDeleteChild`). `rotation_urls`,
    // `digital_asset_file` and `review_revisions` are the depth-2 children —
    // their FKs point at `rotation.id`, `digital_asset.id` and `reviews.id`,
    // not at `library.id`, so each rides along with its own parent's capture
    // via `via` rather than a second top-level entry keyed on `album_id`. The
    // first two grandchild captures are atomic only because of the
    // `.for('update')` taken on the release's `rotation` rows and on its
    // `digital_asset` rows above, not because of anything here — see the
    // notes on those locks. `review_revisions` has no such lock here: its
    // capture is atomic only because every revision writer that can race a
    // live capture goes through `writeReviewRevision` (`reviews.service.ts`),
    // which takes the review row `FOR UPDATE` itself before it reads the
    // highest revision, and that lock conflicts with the `FOR SHARE` the
    // `reviews.album_id` entry below takes on this release's reviews before
    // `review_revisions` is read. Two writers sit outside the helper. One is the
    // catalog restore, which replays captured `review_revisions` rows
    // directly (`replayCapturedRows`) under its own locks, beneath `reviews`
    // rows it inserts in the same transaction, which no concurrent capture
    // can see. The other is `copyCitedCoverReviews` (above, BS#2875), by design: a row copy keeps the original revision
    // numbers, editors and `edited_at`, which the helper would renumber and
    // restamp. It cannot race a capture for the same reason the restore
    // cannot: it inserts the copied revisions beneath a `reviews` row it
    // creates in the same transaction, which no concurrent capture can see,
    // while it holds `FOR SHARE` on the originals, which the helper's `FOR
    // UPDATE` waits behind. That writer-side lock is the invariant: a writer holding only
    // the FK's `FOR KEY SHARE` on the review could insert a revision between
    // this capture and the cascade, and the revision would be destroyed with
    // nothing in the snapshot. `album_metadata`,
    // `library_identity` + `library_identity_source`, and
    // `uncovered_release_search_markers` are deliberately NOT in this list
    // — see the `catalog_delete_snapshot` docstring in `schema.ts` for why
    // storing that derived, re-obtainable data would be a standing waste
    // under this table's permanent retention. `digital_asset` is likewise
    // absent: the check above refuses the delete outright rather than
    // letting it reach a captured child.
    //
    // `album_review_submissions` is absent for TWO independent reasons,
    // either of which is sufficient, and it must not be added back:
    //
    //   1. Nothing is lost by omitting it. Its `album_id` is
    //      `onDelete: 'set null'`, chosen precisely "so a library deletion
    //      can't take the submission with it" (`schema.ts`), so the row
    //      SURVIVES this delete with a NULL link. A capture would be a
    //      verbatim copy of a row still sitting in the live table.
    //   2. Capturing it BREACHES the ADR-0011 PII barrier. `reviewer_raw`
    //      holds real names collected under a form promise that "your name
    //      will not be shared", and the barrier is that each reader names its
    //      columns in an enumerated `select({...})` ("any other reader must
    //      carry the same exclusion"). `captureCatalogDeleteSnapshot` reads
    //      with an UNPROJECTED `tx.select()`, so listing this table here
    //      would copy `reviewer_raw` and `social_consent_raw` into a
    //      permanently-retained jsonb column with no redaction or purge
    //      path. This is about the archive TABLE: since BS#3132 an imported
    //      review's `reviews.author` and revision 1's `edited_by` hold the
    //      same name (`jobs/album-reviews-import`), and the `reviews` and
    //      `review_revisions` captures below DO keep it, as a station-only
    //      name of the class `docs/pii.md` gives any review's typed author.
    //
    // Reason 2 is not answerable by adding a projection here, because reason
    // 1 means there is nothing to restore in the first place.
    //
    await captureCatalogDeleteSnapshot(tx, {
      entityKind: 'library',
      entityId: album_id,
      entityIdColumn: library.id,
      children: [
        compilation_track_artist.library_id,
        library_urls.library_id,
        reviews.album_id,
        { column: review_revisions.review_id, via: { column: reviews.album_id, idColumn: reviews.id } },
        review_prints.album_id,
        fcc_notes.album_id,
        intake_items.album_id,
        album_critic_reviews.album_id,
        bins.album_id,
        rotation.album_id,
        { column: rotation_urls.rotation_id, via: { column: rotation.album_id, idColumn: rotation.id } },
        artist_library_crossreference.library_id,
        // Only rejected rows can reach here — the guard above refused
        // otherwise — and they are about to be deleted through. Their
        // `digital_asset_file` children carry the `object_key`s of the objects
        // the cascade leaves unreferenced in the store, which is what keeps
        // the re-bind they are owed findable afterwards.
        digital_asset.library_id,
        { column: digital_asset_file.asset_id, via: { column: digital_asset.library_id, idColumn: digital_asset.id } },
      ],
      actor,
    });

    // Tombstone BEFORE the delete, so the denylist row and the delete commit
    // or roll back together. Unconditional: `library.legacy_release_id` is
    // total and NOT NULL since migration 0137 (BS#1963 mints one from a
    // sequence for Backend-authored adds), so there is no id-less release to
    // branch on. `onConflictDoUpdate` rather than a bare insert because the
    // delete must never fail on a stale tombstone — a release deleted, then
    // un-deleted by clearing its denylist row and re-imported, then deleted
    // again would otherwise collide on the primary key.
    const attribution = {
      deleted_by_user_id: actor.userId ?? null,
      deleted_by_email: actor.email ?? null,
      deleted_by_role: actor.role ?? null,
    };
    await tx
      .insert(library_delete_denylist)
      .values({ legacy_release_id, library_id: album_id, ...attribution })
      .onConflictDoUpdate({
        target: library_delete_denylist.legacy_release_id,
        // A re-delete overwrites the attribution rather than keeping the
        // first one: the row describes the deletion currently in force, and
        // the librarian who re-deleted is the one accountable for it.
        set: { library_id: album_id, deleted_at: sql`now()`, ...attribution },
      });

    // Rejected assets, deleted through rather than refused over — see
    // `NON_BLOCKING_DIGITAL_ASSET_STATUS`. Scoped to the ids the guard above
    // LOCKED and the snapshot just captured, not to `library_id`: a row that
    // somehow appeared outside that set should raise the FK violation on the
    // `DELETE FROM library` below rather than be destroyed unseen.
    // `digital_asset_file.asset_id` is `onDelete: 'cascade'`, so the file rows
    // go with these — captured above, `object_key`s included.
    if (rejectedAssetIds.length > 0) {
      await tx.delete(digital_asset).where(inArray(digital_asset.id, rejectedAssetIds));
    }
    await tx.delete(bins).where(eq(bins.album_id, album_id));
    await tx.delete(library_identity_source).where(eq(library_identity_source.library_id, album_id));
    await tx.delete(library_identity).where(eq(library_identity.library_id, album_id));
    await tx.delete(artist_library_crossreference).where(eq(artist_library_crossreference.library_id, album_id));
    // No FK backs this column, so nothing else would stop it dangling at a
    // deleted id. At most one row per delete (`logical_album_key` is the PK
    // and a release is representative for at most one key), so no ANALYZE.
    await tx
      .update(album_popularity)
      .set({ representative_library_id: null })
      .where(eq(album_popularity.representative_library_id, album_id));
    await tx.delete(library).where(eq(library.id, album_id));

    // Second, independent record of the same fact. The denylist row is the
    // durable one, but it is a side table nobody is watching; this line puts
    // the deletion in the request log, where an incident responder looking at
    // a time window rather than at a release id will actually meet it. Emitted
    // inside the transaction, so a rollback can leave a log line with no
    // deletion behind it — the wrong way round for an audit trail to fail.
    console.warn(
      '[Library] hard delete',
      JSON.stringify({
        album_id,
        legacy_release_id,
        actor_user_id: attribution.deleted_by_user_id,
        actor_email: attribution.deleted_by_email,
        actor_role: attribution.deleted_by_role,
      })
    );
    getErrorReporter().addBreadcrumb({
      category: 'library.delete',
      level: 'warning',
      message: 'DELETE /library/:id hard-deleted a release',
      data: { album_id, legacy_release_id, actor_user_id: attribution.deleted_by_user_id },
    });

    return { outcome: 'deleted' };
  });
};

/**
 * True when the shelf slot `(artist_id, genre_id, code_number, volume letters)`
 * is held by a release other than `exclude_album_id` (BS#2579). Keyed on the
 * real slot via `findLibrarySlotOccupant` -- the old `(artist_id, code_number)`
 * key was genre-blind and saw 3,308 production collisions where this sees 273.
 */
export const albumCodeNumberTaken = async (
  artist_id: number,
  genre_id: number,
  code_number: number,
  code_volume_letters: string | null,
  exclude_album_id: number
): Promise<boolean> =>
  (await findLibrarySlotOccupant(artist_id, genre_id, code_number, code_volume_letters, exclude_album_id)) !==
  undefined;

export const artistExistsInGenre = async (artist_id: number, genre_id: number): Promise<boolean> => {
  const rows = await db
    .select({ artist_id: genre_artist_crossreference.artist_id })
    .from(genre_artist_crossreference)
    .where(
      and(eq(genre_artist_crossreference.artist_id, artist_id), eq(genre_artist_crossreference.genre_id, genre_id))
    )
    .limit(1);
  return rows.length > 0;
};

export const getAlbumFromDB = async (album_id: number) => {
  const album = await db
    .select({
      id: library.id,
      artist_id: library.artist_id,
      genre_id: library.genre_id,
      format_id: library.format_id,
      code_letters: artists.code_letters,
      code_artist_number: genre_artist_crossreference.artist_genre_code,
      code_comp_letter: genre_artist_crossreference.code_comp_letter,
      code_number: library.code_number,
      code_volume_letters: library.code_volume_letters,
      artist_name: artists.artist_name,
      alphabetical_name: artists.alphabetical_name,
      album_title: library.album_title,
      label: library.label,
      record_label: library.label,
      label_id: library.label_id,
      alternate_artist_name: library.alternate_artist_name,
      disc_quantity: library.disc_quantity,
      album_artist: library.album_artist,
      plays: library.plays,
      add_date: library.add_date,
      last_modified: library.last_modified,
      format_name: format.format_name,
      genre_name: genres.genre_name,
      date_lost: library.date_lost,
      date_found: library.date_found,
      on_streaming: library.on_streaming,
      discogs_artist_id: artists.discogs_artist_id,
      musicbrainz_artist_id: artists.musicbrainz_artist_id,
      wikidata_qid: artists.wikidata_qid,
      spotify_artist_id: artists.spotify_artist_id,
      apple_music_artist_id: artists.apple_music_artist_id,
      bandcamp_id: artists.bandcamp_id,
      // BS#2128: `library` is inner-joined below and this reads by
      // `library.id` directly, so the row (and its legacy id) always exists.
      legacy_release_id: library.legacy_release_id,
      // BS#1895: album-detail read surface (GET /library/info?album_id= —
      // the "GET /library/:id" surface in the issue's terms).
      discogs_unavailable: library.discogs_unavailable,
      discogs_unavailable_note: library.discogs_unavailable_note,
      last_discogs_recheck_at: library.last_discogs_recheck_at,
      // BS#2492: the release's definitive links, position-ordered — a
      // correlated `library_urls` subquery keyed on the release, with NO
      // rotation/CURRENT_DATE predicate, so they persist on the album detail
      // whether or not the release is rotating. `array_agg` over zero rows is
      // NULL, coalesced to `[]` so the wire always carries an array. Because
      // this feeds the `PUT /library/:id/urls` re-read, that write now echoes
      // the just-stored set (BS#2491's re-read loose end).
      urls: sql<
        string[]
      >`COALESCE((SELECT array_agg(${library_urls.url} ORDER BY ${library_urls.position}) FROM ${library_urls} WHERE ${library_urls.library_id} = ${library.id}), '{}'::text[])`,
    })
    .from(library)
    .innerJoin(artists, eq(artists.id, library.artist_id))
    .innerJoin(format, eq(format.id, library.format_id))
    .innerJoin(genres, eq(genres.id, library.genre_id))
    .innerJoin(
      genre_artist_crossreference,
      and(
        eq(genre_artist_crossreference.artist_id, library.artist_id),
        eq(genre_artist_crossreference.genre_id, library.genre_id)
      )
    )
    .where(eq(library.id, album_id))
    .limit(1);

  if (!album[0]) return undefined;
  return withDiscogsUnavailableCamelCase(serializeReconciledIdentity(album[0]));
};

/**
 * Resolve a Backend-Service catalog `library.id` (the serial PK) from a
 * tubafrenzy `LIBRARY_RELEASE.ID`, which BS stores in the separate
 * `library.legacy_release_id` column. Returns null for a 0/falsy legacy id or
 * when no catalog row carries it.
 *
 * The two id spaces are distinct: external callers (LML `library.db.id`,
 * `wxyc.info/libraryRelease?id=`, the request line) speak the legacy id, while
 * every BS catalog read is keyed on the serial. This is the single home for the
 * bridge — `routes/internal.route.ts` delegates here (BS#1880), matching the
 * `libraryId === legacy_release_id` convention documented on the `/proxy/library`
 * routes (`controllers/proxy.controller.ts`).
 */
export const getAlbumIdByLegacyId = async (legacyReleaseId: number): Promise<number | null> => {
  if (!legacyReleaseId) return null;
  const [row] = await db
    .select({ id: library.id })
    .from(library)
    .where(eq(library.legacy_release_id, legacyReleaseId))
    .limit(1);
  return row?.id ?? null;
};

/**
 * Fetch a catalog album by its tubafrenzy `legacy_release_id`, returning the
 * same shape as {@link getAlbumFromDB}. Returns undefined when the legacy id
 * resolves to no catalog row — e.g. a release present in the daily-rebuilt
 * `library.db` but not yet synced into BS Postgres.
 */
export const getAlbumByLegacyId = async (legacyReleaseId: number) => {
  const albumId = await getAlbumIdByLegacyId(legacyReleaseId);
  if (albumId === null) return undefined;
  return getAlbumFromDB(albumId);
};

/** Wire-shape of {@link getDiscogsUnavailableFlagsById}'s result. */
export type DiscogsUnavailableFlags = {
  discogsUnavailable: boolean;
  discogsUnavailableNote: string | null;
  lastDiscogsRecheckAt: Date | null;
};

/**
 * Fetch just the three BS#1281 discogs-unavailable columns for a
 * `library.id`, camelCased for the wire. BS#1895: the proxy iOS surface
 * (`GET /proxy/metadata/album`, `proxy.controller.ts#getAlbumMetadata`)
 * resolves an `album_id` against `flowsheet`/`album_metadata`, neither of
 * which carries this MD-set flag — it lives only on `library`. This is the
 * dedicated single-column lookup for that call site, deliberately narrower
 * than {@link getAlbumFromDB} (no joins to `artists`/`format`/`genres`) since
 * the proxy handler only needs the flag trio, not the full catalog row.
 * Returns `undefined` when `album_id` doesn't resolve to a library row.
 */
export const getDiscogsUnavailableFlagsById = async (
  album_id: number
): Promise<DiscogsUnavailableFlags | undefined> => {
  const rows = await db
    .select({
      discogs_unavailable: library.discogs_unavailable,
      discogs_unavailable_note: library.discogs_unavailable_note,
      last_discogs_recheck_at: library.last_discogs_recheck_at,
    })
    .from(library)
    .where(eq(library.id, album_id))
    .limit(1);
  const row = rows[0];
  if (!row) return undefined;
  return {
    discogsUnavailable: row.discogs_unavailable,
    discogsUnavailableNote: row.discogs_unavailable_note,
    lastDiscogsRecheckAt: row.last_discogs_recheck_at,
  };
};

/**
 * Shelf-location toggles. `date_lost` / `date_found` carry the whole state, and
 * neither deliberately writes `last_modified`: where a record sits on the shelf
 * is not a change to the catalogue record, and `last_modified` is what a
 * librarian sorts and audits "recently changed" by. Both routes are gated to
 * `catalog: ['read']` so any DJ pulling records fires them, which is why
 * stamping the column here buried every genuine edit.
 *
 * The omission costs the catalogue no freshness signal: `library_watermark` —
 * the catalog-export conditional-GET and gzip-cache key — is advanced by a
 * trigger narrowed to the columns the export projects (migration 0142), and
 * `last_modified`, `date_lost`, and `date_found` all sit outside that list.
 */
export const markAlbumMissing = async (album_id: number) => {
  const result = await db
    .update(library)
    .set({ date_lost: sql`NOW()`, date_found: null })
    .where(eq(library.id, album_id))
    .returning({ id: library.id });
  return result[0];
};

export const markAlbumFound = async (album_id: number) => {
  const result = await db
    .update(library)
    .set({ date_found: sql`NOW()` })
    .where(eq(library.id, album_id))
    .returning({ id: library.id });
  return result[0];
};

export const getGenresFromDB = async () => {
  const genreCollection = await db.select().from(genres);
  return genreCollection;
};

export const genreExists = async (genre_id: number): Promise<boolean> => {
  const rows = await db.select({ id: genres.id }).from(genres).where(eq(genres.id, genre_id)).limit(1);
  return rows.length > 0;
};

export const insertGenre = async (genre: NewGenre) => {
  const response = await db.insert(genres).values(genre).returning();
  return response[0];
};

/**
 * `YYYY-MM-DD` guard for the `rotation.add_date` / `rotation.kill_date`
 * write surfaces (`PATCH /library/rotation/:id`, `PATCH /library/rotation`).
 *
 * Shape AND calendar validity. The shape-only predecessor let `2026-09-31`
 * and `2026-13-01` through the 400 gate; Postgres then raised 22008
 * ("date/time field value out of range") and the caller got a 500 plus a
 * Sentry event for what is plainly a client mistake. The round-trip below
 * is the same one `parseIsoDay` in `bmi-performance.service.ts` uses: parse
 * as UTC midnight, then require the re-serialized ISO day to equal the
 * input, which rejects both NaN parses and silent rollovers.
 */
/**
 * `0001-01-01T00:00:00.000Z` as epoch ms — the earliest instant PostgreSQL's
 * `date` type can represent. Anything below it is a year-0 (or negative-year)
 * value that JS is happy to parse and PG rejects with SQLSTATE 22008.
 */
const MIN_PG_DATE_MS = -62135596800000;

export const isISODate = (date: string): boolean => {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const ms = Date.parse(`${date}T00:00:00.000Z`);
  if (Number.isNaN(ms)) return false;
  // JS has a year 0; PostgreSQL does not (1 BC is followed directly by 1 AD),
  // so every `0000-*` date raises 22008 "date/time field value out of range" —
  // the same 500 this round-trip exists to keep out. `Date.parse` accepts them
  // and `toISOString()` round-trips them cleanly, so the round-trip alone
  // cannot see it. Written as a literal rather than `Date.UTC(1, 0, 1)`, which
  // is 1901: `Date.UTC` maps years 0-99 onto 1900-1999.
  if (ms < MIN_PG_DATE_MS) return false;
  return new Date(ms).toISOString().slice(0, 10) === date;
};

// =============================================================================
// Request Line Enhanced Search Functions
// =============================================================================

/**
 * Convert a library_artist_view row to LibraryResult.
 */
function viewRowToLibraryResult(row: LibraryArtistViewEntry): LibraryResult {
  return {
    id: row.id,
    title: row.album_title,
    artist: row.artist_name,
    alphabeticalName: row.alphabetical_name,
    codeLetters: row.code_letters,
    codeArtistNumber: row.code_artist_number,
    codeNumber: row.code_number,
    codeVolumeLetters: row.code_volume_letters,
    codeCompLetter: row.code_comp_letter,
    genre: row.genre_name,
    format: row.format_name,
    onStreaming: row.on_streaming,
    reconciledIdentity: toReconciledIdentity(row),
  };
}

/**
 * Search the library catalog with flexible query options.
 *
 * Routes per the A.5 design:
 * - Free-text `query`: tsvector + plays ranking on `library.search_doc`,
 *   with a trigram fallback when tsvector returns 0 rows. The fallback is
 *   gated so pure-punctuation / single-char queries don't hit the DB twice.
 * - Single-column `artist` or `title`: existing trigram path on the
 *   matching column, but reading from `library` directly so the planner
 *   uses the per-column GIN index instead of forcing the 5-way view JOIN.
 *
 * @param query - Free text search query (artist and/or album)
 * @param artist - Artist name filter
 * @param title - Album/title filter
 * @param limit - Maximum results to return
 * @returns Array of enriched library results
 */
export async function searchLibrary(
  query?: string,
  artist?: string,
  title?: string,
  limit = 5,
  on_streaming?: boolean
): Promise<EnrichedLibraryResult[]> {
  await checkLibraryArtistNameHealth();

  // searchLibraryBothMode now owns the full cascade (tsvector → trigram → CTA
  // → LML); BS#972 unified the cascade location so the catalog read-path at
  // GET /library/ can reach it via fuzzySearchLibrary. Map view rows to
  // EnrichedLibraryResult and carry `matched_via` through.
  const rows = query
    ? await searchLibraryBothMode(query, limit, on_streaming)
    : artist || title
      ? await fuzzySearchLibrary(artist, title, limit, on_streaming)
      : [];

  return rows.map((row) => {
    const enriched = enrichLibraryResult(viewRowToLibraryResult(row));
    if (row.matched_via) enriched.matched_via = row.matched_via;
    if (row.matched_via_alias) enriched.matched_via_alias = row.matched_via_alias;
    return enriched;
  });
}

/**
 * Find a similar artist name in the library using fuzzy matching.
 *
 * Useful for correcting typos or spelling variants (e.g., "Color" vs "Colour").
 *
 * @param artistName - Artist name to match
 * @param threshold - Minimum similarity score (0.0 to 1.0) to accept
 * @returns Corrected artist name if a good match is found, null otherwise
 */
export async function findSimilarArtist(artistName: string, threshold = 0.85): Promise<string | null> {
  await checkLibraryArtistNameHealth();

  // Use pg_trgm similarity function to find close matches. Reads from
  // `library` directly so the planner uses the GIN trigram index on
  // `library.artist_name` (added in 0058) without materializing the view.
  const query = sql`
    SELECT DISTINCT ${library.artist_name} AS artist_name,
      similarity(${library.artist_name}, ${artistName}) as sim
    FROM ${library}
    WHERE similarity(${library.artist_name}, ${artistName}) > ${threshold}
    ORDER BY sim DESC
    LIMIT 1
  `;

  const response = await db.execute(query);
  const rows = response as unknown as Array<{ artist_name: string; sim: number }>;

  if (rows.length > 0) {
    const match = rows[0];
    // Only return if it's actually different (i.e., a correction)
    if (match.artist_name.toLowerCase() !== artistName.toLowerCase()) {
      console.log(
        `[Library] Corrected artist '${artistName}' to '${match.artist_name}' (similarity: ${match.sim.toFixed(2)})`
      );
      return match.artist_name;
    }
  }

  return null;
}

/**
 * Search for albums by title with fuzzy matching.
 *
 * Useful for cross-referencing Discogs album titles with the library.
 *
 * @param albumTitle - Album title to search for
 * @param limit - Maximum results to return
 * @returns Array of enriched library results
 */
export async function searchAlbumsByTitle(albumTitle: string, limit = 5): Promise<EnrichedLibraryResult[]> {
  await checkLibraryArtistNameHealth();

  const rows = (await libraryViewQuery()
    .where(sql`${library.album_title} % ${albumTitle}`)
    .orderBy(desc(sql`similarity(${library.album_title}, ${albumTitle})`))
    .limit(limit)) as unknown as LibraryArtistViewEntry[];

  return rows.map((row) => enrichLibraryResult(viewRowToLibraryResult(row)));
}

/**
 * Search the library for releases that contain a track matching `query`.
 *
 * Thin BS-side proxy for LML's `/api/v1/lookup` `SONG_AS_TRACK` strategy
 * (LML#301, catalog-track-search plan §4.2). LML cross-references the title
 * against Discogs, validates the track-on-release server-side, and ranks the
 * results; BS only:
 *
 *   1. Bridges each LML `library_item.id` (which equals BS
 *      `library.legacy_release_id` — 99.88% populated) to a BS `library.id`
 *      via the unique index `library_legacy_release_id_idx`.
 *   2. Excludes library rows already covered by `compilation_track_artist`
 *      for the same query — Track 1 (BS#817) surfaces those; this is the
 *      fallback strategy and should not double-count.
 *   3. Preserves LML's ordering. BS does not re-rank.
 *
 * LML HTTP errors propagate; the wrapper translates them to an empty result
 * for callers, but the throw lets the wrapper skip cache-poisoning. Catalog
 * search is the only consumer today and treats Track 2 as best-effort.
 *
 * Results are memoized by the wrapper in a process-local LRU (size 1000, TTL
 * 10 minutes, keyed by lowercased+trimmed query plus a hash of the
 * catalog-track-search flag state); see {@link searchLibraryByTrack}.
 *
 * Always materializes the full LML-bounded result; the caller's `limit` is
 * applied by the wrapper post-cache so a `limit=10` miss can serve a smaller
 * `limit=5` hit without a second LML round-trip.
 *
 * This function calls `lookupBySong` directly, not through
 * `LmlLookupCoordinator`, so it owns its own cache-admission check (BS#2765,
 * the `library-track-search` half of BS#2528). `cacheable` is `false` — the
 * result is still returned to the CURRENT search unchanged — for a
 * client-side limiter/breaker shed (`shedReasonOf`; `lookupBySong` shares the
 * coordinator's `defaultLimiter`, so a shed can resolve here too, just
 * without a throw to hide it) or a caller-relative LML reply
 * (`isCallerRelativeDegradation` — a budget timeout, or a `degraded_reason`
 * other than `upstream_unavailable`). Caching either would replay one
 * caller's own circumstances to every other DJ searching the same title for
 * the cache's TTL.
 *
 * @param query - Track-title query
 * @returns `results` (enriched library results with `matched_via` populated)
 *   plus `cacheable`, telling the wrapper whether this reply may be written
 *   to `trackSearchCache`.
 * @throws Whatever `lookupBySong` throws — the wrapper handles the boundary.
 */
async function searchLibraryByTrackUncachedOrThrow(
  query: string
): Promise<{ results: TaggedLibraryViewEntry[]; cacheable: boolean; incomplete: boolean }> {
  const response = await lookupBySong(query, {
    caller: 'library-track-search',
  });

  // Checked separately: `shedReasonOf` reads `.outcome`, which
  // `isCallerRelativeDegradation` can't see (`timeout`/`degraded` are
  // `false` on a shed reply by construction).
  const cacheable = !shedReasonOf(response) && !isCallerRelativeDegradation(response);
  const incomplete = Boolean(shedReasonOf(response) || response.timeout || response.degraded);

  const items = response.results ?? [];
  if (items.length === 0) return { results: [], cacheable, incomplete };

  // LML's library_item.id is the legacy MySQL surrogate; BS stores it as
  // library.legacy_release_id. Bridge that to BS library.id so callers get
  // the row id their controllers and dj-site links expect.
  const legacyIds = items.map((item) => item.library_item?.id).filter((id): id is number => typeof id === 'number');
  if (legacyIds.length === 0) return { results: [], cacheable, incomplete };

  // Read the view shape, which carries legacy_release_id (BS#2128), so we
  // can re-order BS rows in LML's response order below.
  const rows = (await db
    .select(LIBRARY_VIEW_PROJECTION)
    .from(library)
    .innerJoin(artists, eq(artists.id, library.artist_id))
    .innerJoin(format, eq(format.id, library.format_id))
    .innerJoin(genres, eq(genres.id, library.genre_id))
    .innerJoin(
      genre_artist_crossreference,
      and(
        eq(genre_artist_crossreference.artist_id, library.artist_id),
        eq(genre_artist_crossreference.genre_id, library.genre_id)
      )
    )
    .leftJoin(rotation, sql`${rotation.album_id} = ${library.id} AND ${rotationActiveSql()}`)
    .leftJoin(rotation_cards, eq(rotation_cards.id, rotation.card_id))
    .where(inArray(library.legacy_release_id, legacyIds))
    // Bound by the LML response size (already capped server-side). The
    // wrapper trims to caller's `limit` post-cache so the cached entry can
    // serve any smaller caller-`limit` from a single LML + JOIN round-trip.
    .limit(legacyIds.length)) as unknown as Array<LibraryArtistViewEntry & { legacy_release_id: number }>;

  // CTA-covered library rows are Track 1's responsibility; filter them out so
  // the read layer doesn't double-surface compilations alongside curated CTA
  // hits.
  const ctaRows =
    rows.length === 0
      ? []
      : ((await db
          .select({ library_id: compilation_track_artist.library_id })
          .from(compilation_track_artist)
          .where(
            and(
              inArray(
                compilation_track_artist.library_id,
                rows.map((r) => r.id)
              ),
              ilikeEscaped(compilation_track_artist.track_title, query, 'contains')
            )
          )) as Array<{ library_id: number }>);
  const ctaCovered = new Set(ctaRows.map((r) => r.library_id));

  // Index BS rows by legacy_release_id so we can emit them in LML's order.
  const rowsByLegacyId = new Map<number, LibraryArtistViewEntry & { legacy_release_id: number }>();
  for (const row of rows) {
    if (row.legacy_release_id != null) {
      rowsByLegacyId.set(row.legacy_release_id, row);
    }
  }

  const results: TaggedLibraryViewEntry[] = [];
  for (const item of items) {
    const legacyId = item.library_item?.id;
    if (legacyId == null) continue;
    const row = rowsByLegacyId.get(legacyId);
    if (!row) continue;
    if (ctaCovered.has(row.id)) continue;
    const tagged: TaggedLibraryViewEntry = { ...row };
    if (item.matched_via && item.matched_via.length > 0) {
      tagged.matched_via = item.matched_via;
    }
    results.push(tagged);
  }
  return { results, cacheable, incomplete };
}

// --- Track 2 result cache ---
//
// LML's /lookup is the slowest hop in the cascade (HTTP + 3-tier cache), and
// the BS-side bridge query is a 5-way join. Memoizing the final mapped
// EnrichedLibraryResult[] lets repeat searches skip both. Key includes a hash
// of the catalog-track-search feature flags so a flag flip invalidates the
// cache implicitly (the next call generates a new key prefix).
//
// `limit` is intentionally NOT part of the cache key. `searchLibraryByTrack`
// stores the full LML-bounded result set (LML already caps server-side; the
// BS JOIN binds to `legacyIds.length`) and slices to the caller's `limit` at
// read time. This lets a `limit=10` miss serve a subsequent `limit=5` hit
// without a second LML round-trip.
//
// BS#2765: keyed only on `(query, flag-state)`, no per-caller dimension, so
// admission excludes any reply shaped by the ASKING request rather than the
// catalog — see `searchLibraryByTrackUncachedOrThrow`'s `cacheable` field.
//
// Mirrors the LRUCache shape used in artworkCache (apps/backend/controllers/
// proxy.controller.ts). Plan reference:
// https://github.com/WXYC/wiki/blob/main/plans/catalog-track-search.md#103-latency--cache-budget

const trackSearchCache = new LRUCache<string, TaggedLibraryViewEntry[]>({
  max: 1000,
  ttl: 1000 * 60 * 10, // 10 minutes
  // BS#989: count capacity-driven displacements for the periodic eviction
  // emit. `reason === 'evict'` excludes TTL expiry / explicit delete / set
  // replacement — see cache-stats.ts's module doc.
  dispose: (_value, _key, reason) => {
    if (reason === 'evict') recordCacheEviction('track_search');
  },
});

/**
 * Registered for the once-per-minute cache-stats periodic emit (BS#989) —
 * see `startPeriodicEmit` wiring in `apps/backend/app.ts`.
 */
export function libraryServiceCachesForPeriodicEmit(): RegisteredCache[] {
  return [{ name: 'track_search', cache: trackSearchCache }];
}

function getFlagStateHash(): string {
  const c = getCatalogTrackSearchConfig();
  return `${c.ctaEnabled ? '1' : '0'}${c.discogsEnabled ? '1' : '0'}`;
}

function trackSearchCacheKey(query: string): string {
  return `${query.toLowerCase().trim()}:${getFlagStateHash()}`;
}

/**
 * Test-only hook for clearing the Track 2 LRU between cases. Production code
 * relies on TTL expiry + flag-state-hash invalidation; tests need a way to
 * reset state between `beforeEach` runs.
 *
 * NOTE: this cache is module-scoped, so any test file that exercises the
 * Track 2 cascade (directly or transitively) must call this in its own
 * `beforeEach` — otherwise cache state leaks across files within the same
 * Jest worker. The global unit setup (tests/setup/unit.setup.ts) deliberately
 * stays free of service imports; per-file discipline is the contract.
 */
export function __resetTrackSearchCacheForTests(): void {
  trackSearchCache.clear();
}

/**
 * Memoized wrapper around {@link searchLibraryByTrackUncachedOrThrow}. Cache hits
 * return the mapped `EnrichedLibraryResult[]` (BS rows, `matched_via`, LML
 * ordering) without touching LML or the BS PG JOIN.
 *
 * **Telemetry (BS#828, BS#989, BS#3402).** Counts the cache touch via
 * `recordCacheLookup('track_search', ...)`, which aggregates hits and misses
 * into a periodic `cache.lookup` log line (see `cache-stats.ts`). Also wraps
 * the call in a `catalog.track_search` Sentry span carrying
 * `track_search.master_lookup_ms` (LML hop only — 0 on cache hit, set by the
 * inner via the active span on miss) and `track_search.latency_ms` (total).
 * Callers up the cascade in `searchLibrary` must not add their own
 * instrumentation.
 *
 * LML failures are NOT cached: if `lookupBySong` rejects, the wrapper returns
 * `[]` straight through without polluting the cache. A genuine empty LML
 * response (no matching releases) IS cached — both because that's the
 * expected steady-state for nonsense queries and because re-running the
 * round-trip every time would defeat the cache's purpose.
 *
 * BS#2765: admission also depends on the uncached call's `cacheable` flag,
 * not just whether it threw — a caller-relative reply (see
 * {@link searchLibraryByTrackUncachedOrThrow}) still returns to THIS search
 * unchanged but is withheld from `trackSearchCache` so it isn't replayed to
 * a different DJ's identical query for the remaining TTL.
 *
 * The returned array is a shallow copy of the cached entry, so callers can
 * sort or mutate without bleeding into subsequent hits.
 *
 * @param query - Track-title query
 * @param limit - Maximum results to return
 * @returns Array of enriched library results with `matched_via` populated
 */
export async function searchLibraryByTrackRaw(
  query: string,
  limit: number,
  onRun?: CatalogFallback['onLml']
): Promise<TaggedLibraryViewEntry[]> {
  // `cacheable` starts false so neither the catch arm (LML threw) nor the
  // cache-hit arm (the inner call never runs) reaches `trackSearchCache.set`
  // below.
  let cacheable = false;
  let failed = false;
  let results: TaggedLibraryViewEntry[];

  const key = trackSearchCacheKey(query);
  const cached = trackSearchCache.get(key);
  const cacheHit = cached !== undefined;
  if (cacheHit) {
    results = cached.slice(0, limit);
  } else {
    // Fetch the full LML-bounded result; the cache stores the un-sliced array.
    try {
      const outcome = await searchLibraryByTrackUncachedOrThrow(query);
      results = outcome.results;
      cacheable = outcome.cacheable;
      failed = outcome.incomplete;
    } catch {
      results = [];
      failed = true;
    }
    if (cacheable) {
      trackSearchCache.set(key, results);
    }
    results = results.slice(0, limit);
  }
  // BS#989: chokepoint cache-stats count — placed after the possible
  // `.set()` above so the recorded `cache_size` reflects the post-touch
  // occupancy.
  recordCacheLookup('track_search', cacheHit, trackSearchCache);
  onRun?.({ rowCount: results.length, failed, cacheHit });

  return results;
}

/**
 * Enriched-shape wrapper around {@link searchLibraryByTrackRaw}. Returns
 * `EnrichedLibraryResult[]` for request-line callers; catalog callers use the
 * raw form via `searchLibraryBothMode`.
 */
export async function searchLibraryByTrack(query: string, limit: number): Promise<EnrichedLibraryResult[]> {
  const rows = await searchLibraryByTrackRaw(query, limit);
  return rows.map((row) => {
    const enriched = enrichLibraryResult(viewRowToLibraryResult(row));
    if (row.matched_via) enriched.matched_via = row.matched_via;
    return enriched;
  });
}

/**
 * Search the library for releases by a specific artist.
 *
 * @param artistName - Artist name to search for
 * @param limit - Maximum results to return
 * @returns Array of enriched library results
 */
export async function searchByArtist(artistName: string, limit = 5): Promise<EnrichedLibraryResult[]> {
  await checkLibraryArtistNameHealth();

  const { enabled: aliasEnabled, minSimilarity: aliasMinSimilarity } = getCatalogSearchAliasConfig();

  if (!aliasEnabled) {
    const rows = (await libraryViewQuery()
      .where(sql`${library.artist_name} % ${artistName}`)
      .orderBy(desc(sql`similarity(${library.artist_name}, ${artistName})`))
      .limit(limit)) as unknown as LibraryArtistViewEntry[];

    return rows.map((row) => enrichLibraryResult(viewRowToLibraryResult(row)));
  }

  // Alias-enabled: ALT1 UNION ALL (BS#1318). Single-column trigram on
  // `library.artist_name` as branch (a); branch (b) joins the CTE on
  // `artist_id` and excludes rows already matched by (a). GREATEST collapses
  // to MAX of two terms since there's no album_title predicate here.
  //
  // Wrap the UNION ALL in a subquery so the outer ORDER BY can use
  // expression-shaped terms (`similarity(...)`); Postgres forbids
  // expression ORDER BY directly on a UNION result.
  //
  // BS#2020: same fuzzy-alias-last tier as `searchLibraryByTrigramBoth`, and
  // it bites harder here — this path has no `album_title` term to rank on and
  // its default `limit` is 5, so one artist's alias fan-out can exceed the
  // whole response. That cuts both ways, which is why the tier exempts exact
  // variants: with no OFFSET on this path, demoting one deletes it. See that
  // function and `buildFuzzyAliasTier` for the full rationale.
  const trigramPredicate = sql`${library.artist_name} % ${artistName}`;
  const rows = (await db.execute(sql`
    ${buildAliasHitsCte(artistName, aliasMinSimilarity)}
    SELECT * FROM (
      (
        SELECT ${LIBRARY_VIEW_PROJECTION_RAW}${ALIAS_HITS_PROJECTION_NULLS}
        FROM ${library}
        ${LIBRARY_VIEW_JOINS_RAW}
        WHERE ${trigramPredicate}
      )
      UNION ALL
      (
        SELECT ${LIBRARY_VIEW_PROJECTION_RAW}${ALIAS_HITS_PROJECTION}
        FROM ${library}
        ${LIBRARY_VIEW_JOINS_RAW}
        INNER JOIN alias_hits ON alias_hits.artist_id = ${library.artist_id}
        WHERE NOT ${trigramPredicate}
      )
    ) alias_search
    ORDER BY ${buildFuzzyAliasTier()}, GREATEST(
      similarity(artist_name, ${artistName}),
      COALESCE(alias_max_sim, 0)
    ) DESC, ${buildDirectMatchTieBreak()}, id ASC
    LIMIT ${limit}
  `)) as unknown as (LibraryArtistViewEntry & AliasHitFields)[];

  return rows.map((row) => {
    const tagged = attachAliasHint(row);
    const enriched = enrichLibraryResult(viewRowToLibraryResult(tagged));
    if (tagged.matched_via_alias) enriched.matched_via_alias = tagged.matched_via_alias;
    return enriched;
  });
}

/**
 * Row shape returned by `searchLibraryByCTA`: the standard `LibraryArtistViewEntry`
 * projection plus the matched track_title and artist_name from
 * `compilation_track_artist`. One row per matched CTA entry; grouped to one
 * EnrichedLibraryResult per library_id in TS.
 */
type CTASearchRow = LibraryArtistViewEntry & {
  cta_track_title: string | null;
  cta_artist_name: string;
  /**
   * The `DENSE_RANK()` window the outer `SELECT *` hands back with the rest of
   * the row. Declared so the grouping pass's destructure has to name it to
   * strip it — see the strip site at the end of `searchLibraryByCTARaw`.
   */
  library_rank: number;
};

/**
 * Search the library for compilation tracks whose `track_title` or
 * `artist_name` matches `query` via ILIKE. Returns raw library_artist_view
 * rows (one per matched release) with `matched_via` attached. Used by
 * `searchLibraryBothMode` as the Track 1 (CTA) cascade layer; the enriched
 * wrapper {@link searchLibraryByCTA} maps these to `EnrichedLibraryResult[]`
 * for request-line callers.
 *
 * Returning tagged view rows (rather than enriched results) lets catalog
 * read-paths reuse the wire-shape serializer (`serializeLibraryArtistViewEntry`)
 * without losing `add_date`, `label`, `artwork_url`, etc. (BS#972).
 *
 * @param query - Free text query matched against `track_title` and `artist_name`
 * @param limit - Maximum results to return (counts library rows, not CTA rows)
 * @param on_streaming - Optional filter on `library.on_streaming`
 * @param catalog - Set by the shared matcher's chain, which chooses releases by plays, then id (see {@link CatalogFallback})
 * @returns Array of tagged view rows with `matched_via` populated
 */
export async function searchLibraryByCTARaw(
  query: string,
  limit: number,
  on_streaming?: boolean,
  catalog?: CatalogFallback
): Promise<TaggedLibraryViewEntry[]> {
  const trimmed = query.trim();
  // Mirror searchLibraryBothMode's guard: pure-punctuation queries (`!!!`,
  // `---`) would otherwise run an unanchored ILIKE scan over every CTA row.
  if (trimmed.length === 0 || !hasAlphanumeric(trimmed)) return [];

  await checkLibraryArtistNameHealth();

  const matchPredicate = sql`(${ilikeEscaped(compilation_track_artist.track_title, trimmed, 'contains')} OR ${ilikeEscaped(compilation_track_artist.artist_name, trimmed, 'contains')})`;
  const streamingPredicate = on_streaming !== undefined ? sql` AND ${library.on_streaming} = ${on_streaming}` : sql``;
  const filter = catalog?.filter ? sql` AND ${catalog.filter}` : sql``;
  const order = catalog ? sql`${catalogPlays()} DESC, ${library.id}` : sql`${library.id}`;

  // Raw SQL because we need both the library_artist_view projection and the
  // matched-track columns from `compilation_track_artist` in a single row,
  // which the chained `libraryViewQuery` shape can't express. `limit` is
  // applied per-library-row (via the `DENSE_RANK` window) so that callers
  // get N releases even when a single release contributes multiple hints.
  const queryStmt = sql`
    SELECT * FROM (
      SELECT
        ${LIBRARY_VIEW_PROJECTION_RAW},
        ${compilation_track_artist.track_title} AS cta_track_title,
        ${compilation_track_artist.artist_name} AS cta_artist_name,
        DENSE_RANK() OVER (ORDER BY ${order}) AS library_rank
      FROM ${compilation_track_artist}
      INNER JOIN ${library} ON ${library.id} = ${compilation_track_artist.library_id}
      ${LIBRARY_VIEW_JOINS_RAW}${catalog ? catalogPlaysJoin() : sql``}
      WHERE ${matchPredicate}${streamingPredicate}${filter}
    ) ranked
    WHERE library_rank <= ${limit}
    ORDER BY library_rank, cta_track_title
  `;

  const rows = (await db.execute(queryStmt)) as unknown as CTASearchRow[];
  if (rows.length === 0) return [];

  // Group CTA rows by library_id: one EnrichedLibraryResult per release with
  // a `matched_via` hint per CTA row. Preserves the first-seen ordering so
  // callers see the same DB sort.
  const byLibraryId = new Map<number, { row: CTASearchRow; hints: TrackMatchHint[] }>();
  for (const row of rows) {
    const existing = byLibraryId.get(row.id);
    const hint: TrackMatchHint = {
      title: row.cta_track_title ?? '',
      artist_credit: row.cta_artist_name,
      source: 'cta',
      confidence: 1.0,
    };
    if (existing) {
      existing.hints.push(hint);
    } else {
      byLibraryId.set(row.id, { row, hints: [hint] });
    }
  }

  return Array.from(byLibraryId.values()).map(({ row, hints }) => {
    // Strip the query-only columns so the returned row conforms to
    // `LibraryArtistViewEntry`: the two CTA join columns, and `library_rank`,
    // which the outer `SELECT *` returns alongside them. The wire-shape
    // serializer spreads whatever it is handed, so anything left here reaches
    // the `GET /library/` response next to `matched_via`.
    //
    // Deliberately unasserted (BS#2231): the rest object satisfies
    // `TaggedLibraryViewEntry` structurally, so a field that `CTASearchRow`
    // stops carrying is a compile error here. The `as TaggedLibraryViewEntry`
    // this used to end with suppressed exactly that check. Two things it still
    // can't check, both because a raw `db.execute` result is cast rather than
    // inferred: whether the SQL populated the declared fields (what pinning
    // the shared projection above is for), and whether it returned fields
    // `CTASearchRow` doesn't declare — which is why `library_rank` is declared
    // there rather than left to the cast to hide.
    const { cta_track_title: _t, cta_artist_name: _a, library_rank: _rank, ...viewRow } = row;
    return { ...viewRow, matched_via: hints };
  });
}

/**
 * Enriched-shape wrapper around {@link searchLibraryByCTARaw}. Returns
 * `EnrichedLibraryResult[]` for request-line callers that compose with the
 * other search strategies (`searchAlbumsByTitle`, `searchByArtist`).
 */
export async function searchLibraryByCTA(
  query: string,
  limit: number,
  on_streaming?: boolean
): Promise<EnrichedLibraryResult[]> {
  const rows = await searchLibraryByCTARaw(query, limit, on_streaming);
  return rows.map((row) => {
    const enriched = enrichLibraryResult(viewRowToLibraryResult(row));
    if (row.matched_via) enriched.matched_via = row.matched_via;
    return enriched;
  });
}

/**
 * Filter library results to only include those matching the artist.
 *
 * Requires the searched artist name to appear at the START of the result's
 * artist field (case-insensitive). This prevents false positives like
 * "Toy" matching "Chew Toy" while still allowing "Various" to match
 * "Various Artists - Rock - D".
 *
 * @param results - List of library items from search
 * @param artist - Artist name to filter by
 * @returns Filtered list containing only items where artist matches
 */
export function filterResultsByArtist(
  results: EnrichedLibraryResult[],
  artist: string | null | undefined
): EnrichedLibraryResult[] {
  if (!artist) {
    return results;
  }

  const artistLower = artist.toLowerCase();
  const filtered = results.filter((item) => {
    const itemArtist = (item.artist || '').toLowerCase();
    // Check if result's artist starts with searched artist
    return itemArtist.startsWith(artistLower);
  });

  if (filtered.length < results.length) {
    console.log(`[Library] Filtered ${results.length} results to ${filtered.length} matching artist '${artist}'`);
  }

  return filtered;
}
