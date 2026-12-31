import { sql, SQL, asc, desc, eq, and, or, isNull, isNotNull, gt, lt, lte, gte, inArray } from 'drizzle-orm';
import { getErrorReporter } from '@wxyc/observability';
import WxycError from '../utils/error.js';
import {
  entryEditScope,
  mayEditShow,
  showEditableUntil,
  ShowEditCaller,
  ShowEditScope,
  ShowEditTarget,
} from '../utils/may-edit-show.js';
import {
  db,
  FSEntry,
  NewFSEntry,
  Show,
  ShowDJ,
  User,
  shows,
  artists,
  user,
  flowsheet,
  flowsheet_watermark,
  labels,
  library,
  rotation,
  show_djs,
  library_artist_view,
  specialty_shows,
  album_metadata,
  normalizeFreetextArtist,
  nyCalendarDate,
  nyStartOfDay,
  resolveDjDisplayName,
  resolveShowDjName,
  showDjNameOverride,
  lastLoggedShowEntryOrderBy,
  lastLoggedShowEntryOrderBySql,
  type LinkageSource,
} from '@wxyc/database';
import {
  ALBUM_METADATA_PROJECTION,
  suppressMislabeledStreamingUrls,
  fillSynthesizedSearchUrls,
} from '../utils/album-metadata-projection.js';
import { rotationBinExpr } from '../utils/sql-rotation-bin.js';
import { generateMissingBreakpoints, nearestStationHour, MAX_AUTO_BREAKPOINTS } from '../utils/breakpoint-generator.js';
import { keepsLabelLink } from '../utils/label-name.js';
import { getUpcomingShowsMapsCached } from './concerts.service.js';
import { lookupCriticReviewsByAlbumIds } from './album-metadata-lookup.service.js';
import { getConfig as getCriticReviewsConfig } from '../config/criticReviews.js';
import { effectiveRequestMode, RequestMode, RequestModeSource, SpotlightRole } from './flowsheet/request-mode.js';
import { type SpecialtyShowRef, toSpecialtyShowRef } from './flowsheet/specialty-ref.js';
import { assertSpecialtyTaggable } from './specialty-shows.service.js';
import * as flowsheetSpotlightConfig from '../config/flowsheetSpotlight.js';
import { assertNoTrackFields, composeSpotlightMessage } from './flowsheet/spotlight.js';
import { IFSEntry, ShowMetadata, UpdateRequestBody } from '../controllers/flowsheet.controller.js';
import { PgSelect, PgSelectKind, PgSelectQueryBuilder, PgUpdateSetSource, QueryBuilder } from 'drizzle-orm/pg-core';

/**
 * The PII-safe DJ-name chain now lives in `@wxyc/database` (`dj-name.ts`), so
 * `jobs/` writers can apply the identical decision instead of re-deriving it
 * in SQL — the drift BS#2119's review caught in `flowsheet-april-gap-import`.
 * Re-exported here so every existing import site (and its tests) keeps
 * resolving against this module. See the shared module for the full rules.
 */
export { resolveDjDisplayName, resolveShowDjName };

/**
 * Compute the next play_order value for a new flowsheet entry within a given
 * show. play_order is manually managed (not a serial/sequence) and is scoped
 * per show — tubafrenzy's webhook writes per-show play_orders (1, 2, 3, ...)
 * and Backend-Service inserts must continue that sequence rather than picking
 * up the global table max. Without the `WHERE show_id = ?` predicate a brand
 * new track in show B would inherit `max + 1` from a prior show A's late
 * additions, producing the discontinuous play_order sequence that breaks
 * dj-site's optimistic update + cache reconciliation (#693).
 */
const nextPlayOrder = async (showId: number, executor: Pick<typeof db, 'select'> = db): Promise<number> => {
  const result = await executor
    .select({ max: sql<number>`coalesce(max(${flowsheet.play_order}), 0)` })
    .from(flowsheet)
    .where(eq(flowsheet.show_id, showId));
  return result[0].max + 1;
};

/**
 * Get the timestamp of the last flowsheet modification, sourced from the
 * single-row `flowsheet_watermark` sibling table. Replaces the prior
 * process-local `lastModifiedAt: Date` (BS#902 / Epic F F1) which broke
 * under multi-instance BS — each pod kept its own watermark, so an iOS
 * poll fanned across pods would either 304 against a stranger's value or
 * 200-with-redundant-data on pod swap.
 *
 * Why the sibling table rather than `MAX(flowsheet.updated_at)`:
 * `MAX(...)` retreats when the row currently holding the MAX is DELETEd —
 * a polling client's prior If-Modified-Since would 304 against the older
 * surviving MAX and miss the deletion until the next INSERT/UPDATE pushed
 * the watermark back above the prior peak. The sibling row is touched by
 * an AFTER INSERT/UPDATE/DELETE STATEMENT trigger on `flowsheet` (see
 * migration 0084), so the watermark advances on every mutation including
 * deletes and never moves backward. Enrichment-worker UPDATEs fire the
 * same trigger, closing BS#628 by transitivity.
 *
 * Returns the epoch (`new Date(0)`) only as a defensive fallback — the
 * migration seeds the singleton row at apply time, so in production the
 * SELECT always returns exactly one row.
 *
 * ET-midnight fold (BS#1607): the effective watermark is
 * `max(flowsheet_watermark, nyStartOfDay(now))`. The V2 feed's per-playcut
 * `upcoming_show` enrichment (`attachUpcomingShows`) filters
 * `concerts.starts_on >= nyCalendarDate(now)`, so the cached-GET response
 * depends on the wall-clock ET date, not only on flowsheet writes. Without
 * this fold, after ET midnight with no overnight flowsheet write a
 * now-past show's CTA would keep rendering (a client's pre-midnight
 * If-Modified-Since would 304 against a stale watermark). Maxing in the
 * start-of-today ET instant jumps the watermark forward at midnight, so the
 * first request past midnight gets a fresh 200 and the feed is recomputed —
 * dropping the past show. `concerts`-table INSERT/UPDATE/DELETE advances the
 * watermark directly (migration 0114's trigger), covering the stale-add case;
 * this fold covers the stale-drop case, which no write signals.
 *
 * The fold applies to every route wired to `flowsheetConditionalGet`
 * (`GET /flowsheet` and `GET /flowsheet/latest`); the accepted cost is one
 * extra unconditional refetch per client per ET day. `now` is injectable
 * (defaults to `new Date()`) so the midnight rollover is unit-testable
 * deterministically.
 */
export const getLastModifiedAt = async (now: Date = new Date()): Promise<Date> => {
  const result = await db.select({ at: flowsheet_watermark.last_modified_at }).from(flowsheet_watermark).limit(1);
  const watermark = result[0]?.at ?? new Date(0);
  const startOfEtDay = nyStartOfDay(now);
  return watermark.getTime() >= startOfEtDay.getTime() ? watermark : startOfEtDay;
};

// Any select builder, dynamic or not: drizzle's `_` metadata minus the two flags that differ between them.
type SelectLike = { _: Omit<PgSelect['_'], 'dynamic' | 'excludedMethods'> };

// Drizzle offers `.leftJoin` only on a builder typed as dynamic (`$dynamic()`), and its types for the plain
// builders the call sites hold do not satisfy a generic constraint once a join has been applied. Dynamic mode
// is a type-level flag (no runtime object differs), so this alias reads a builder's type as its dynamic twin.
type AsDynamicSelect<T extends SelectLike> = PgSelectKind<
  T['_']['hkt'],
  T['_']['tableName'],
  T['_']['selection'],
  T['_']['selectMode'],
  T['_']['nullabilityMap'],
  true,
  never,
  T['_']['result'],
  T['_']['selectedFields']
>;

// The join set FSEntryFieldsRaw requires, in order (BS#2510). The return type of this chain is what
// `withFlowsheetEntryJoins` hands back, so the joined columns keep drizzle's `| null` row types.
function joinFlowsheetEntryTables<D extends PgSelect>(qb: D) {
  return (
    qb
      // Deliberately unwindowed (BS#2183) — rotation_id is the writer's assertion and
      // outranks date arithmetic; see rotationBinExpr's header in ../utils/sql-rotation-bin.js.
      .leftJoin(rotation, eq(rotation.id, flowsheet.rotation_id))
      .leftJoin(library, eq(library.id, flowsheet.album_id))
      .leftJoin(album_metadata, eq(album_metadata.album_id, flowsheet.album_id))
      // Must follow the `rotation` join: FSEntryFieldsRaw.rotation_label keys on
      // rotation.label_id (BS#2505).
      .leftJoin(labels, eq(labels.id, rotation.label_id))
  );
}

type FlowsheetEntryJoined<T extends SelectLike> =
  AsDynamicSelect<T> extends infer D extends PgSelect ? ReturnType<typeof joinFlowsheetEntryTables<D>> : never;

// Apply to a builder already `from`ed on `flowsheet` (or on a page subquery inner-joined to it) so the
// projection and its joins change together. The builder is returned as-is at runtime.
export function withFlowsheetEntryJoins<T extends SelectLike>(qb: T): FlowsheetEntryJoined<T> {
  return joinFlowsheetEntryTables(qb as unknown as PgSelect) as FlowsheetEntryJoined<T>;
}

// SQL query fields (flat structure from database)
//
// Adding a client-facing column here (or emitting it in transformToV2)? Also
// add it to CLIENT_FACING_FLOWSHEET_COLUMNS in ../utils/flowsheet-projection.ts
// (BS#1513), or the mutation/peek echoes won't carry it.
const FSEntryFieldsRaw = {
  id: flowsheet.id,
  show_id: flowsheet.show_id,
  album_id: flowsheet.album_id,
  entry_type: flowsheet.entry_type,
  artist_name: flowsheet.artist_name,
  album_title: flowsheet.album_title,
  track_title: flowsheet.track_title,
  track_position: flowsheet.track_position,
  record_label: flowsheet.record_label,
  label_id: flowsheet.label_id,
  // The rotation release's CANONICAL label, resolved `flowsheet.rotation_id ->
  // rotation.label_id -> labels.label_name` (BS#2505). Distinct from
  // `record_label` directly above, which is the free text a DJ typed mid-show
  // and stays the unchanged snapshot and fallback: 2.5% of rotation releases
  // carry more than one label spelling across their weekly plays, and the
  // airplay report names each ranked line from the FIRST linked entry, so one
  // variant names the whole line. Sourcing from the release removes the
  // spelling contest at the root — there is no contest once every play of a
  // release reads one linked row.
  //
  // NULL until BS#2412 backfills `rotation.label_id` from tubafrenzy's
  // `COMPANY_ID`, and NULL forever for a release whose label never resolved to
  // a `labels` row. The consumer falls back to `record_label`.
  //
  // The `labels` join keys on `rotation.label_id`, so it must follow the
  // `rotation` join in `withFlowsheetEntryJoins` above. Like that join it is deliberately
  // UNWINDOWED: a killed release with plays in the window still resolves its
  // label, matching the primary FK lane's "the writer's assertion outranks date
  // arithmetic" rule (BS#2183).
  rotation_label: labels.label_name,
  rotation_id: flowsheet.rotation_id,
  // Resolution decision and full rationale (BS#2183, BS#2080, the measured
  // blast radius, the six call sites that share the decision, and why the
  // fifth — `playlist-proxy.service.ts`'s batched form — is deliberately NOT
  // this fragment) live on `rotationBinExpr`'s header in
  // `../utils/sql-rotation-bin.js`. Requires the `leftJoin(rotation,
  // rotation.id = flowsheet.rotation_id)` that `withFlowsheetEntryJoins` (above) applies.
  rotation_bin: rotationBinExpr(),
  // Resolved catalog artist for the played release, via the flowsheet ->
  // library FK join `withFlowsheetEntryJoins` (above) applies on every read path
  // (`leftJoin(library, library.id = flowsheet.album_id)`). NULL for
  // free-form entries (no album_id) and for library rows with no artist link.
  // Two roles: (1) the batch key the V2 feed uses to attach the per-playcut
  // `upcoming_show` enrichment (BS#1607), matched against
  // `concerts.headlining_artist_id` (same `artists.id` space); and (2) since
  // BS#1625, a client-facing wire field — `transformToV2` projects it onto
  // the V2 track shape as `artist_id` for the iOS On Tour likes match.
  artist_id: library.artist_id,
  request_flag: flowsheet.request_flag,
  segue: flowsheet.segue,
  message: flowsheet.message,
  play_order: flowsheet.play_order,
  legacy_entry_id: flowsheet.legacy_entry_id,
  legacy_release_id: flowsheet.legacy_release_id,
  add_time: flowsheet.add_time,
  dj_name: flowsheet.dj_name,
  linkage_source: flowsheet.linkage_source,
  linkage_confidence: flowsheet.linkage_confidence,
  linked_at: flowsheet.linked_at,
  // Metadata: COALESCE album_metadata.col over flowsheet.col so the read
  // path projects the per-album row when present (Epic D / BS#897). The
  // inline columns on flowsheet stay populated through D3; once D4 drops
  // them, the COALESCE collapses to the album_metadata side. Free-form
  // entries (album_id IS NULL) miss the join and fall through to the
  // inline flowsheet values.
  //
  // Lifted verbatim into `../utils/album-metadata-projection.ts` (BS#2103) so
  // the legacy `GET /playlists/recentEntries?v=2` payload derives the same
  // values from the same SQL instead of re-deriving them. Field order is
  // unchanged (artwork_url first). Edit it there, not here.
  ...ALBUM_METADATA_PROJECTION,
  on_streaming: library.on_streaming,
  // BS#1908 (Not-on-Discogs epic #1280): the MD-set discogs-unavailable flag,
  // mirroring BS#1895's other read surfaces onto the V2 flowsheet album embed.
  // Sourced directly off the already-joined `library` row below (see
  // leftJoin(library, ...) in `withFlowsheetEntryJoins`, above)
  // rather than a per-row call to `getDiscogsUnavailableFlagsById` — that
  // single-id helper is BS#1895's proxy-path lookup and would reintroduce the
  // N+1 the flowsheet read path forbids. A library-linked row picks the flag up
  // as part of this SAME query; a non-library row (freeform track with no
  // album_id, message/talkset/breakpoint/marker rows) gets SQL NULL from the
  // LEFT JOIN miss, which transformToV2 reads as "omit the field" per the
  // published contract (boolean-when-present, not required).
  discogs_unavailable: library.discogs_unavailable,
  discogs_unavailable_note: library.discogs_unavailable_note,
  metadata_status: flowsheet.metadata_status,
  enriching_since: flowsheet.enriching_since,
  // tubafrenzy's authoritative top-of-hour for breakpoint rows (BS#1449); NULL
  // on every other type. transformToV2 emits it only on the breakpoint case.
  radio_hour: flowsheet.radio_hour,
  spotlight_role: flowsheet.spotlight_role,
  spotlight_name: flowsheet.spotlight_name,
};

// Raw result type from SQL query
export type FSEntryRaw = {
  id: number;
  show_id: number | null;
  album_id: number | null;
  entry_type: string;
  artist_name: string | null;
  album_title: string | null;
  track_title: string | null;
  track_position: string | null;
  record_label: string | null;
  label_id: number | null;
  /** `labels.label_name` via `rotation.label_id`; null when unlinked (BS#2505). */
  rotation_label: string | null;
  rotation_id: number | null;
  rotation_bin: string | null;
  artist_id: number | null;
  request_flag: boolean | null;
  segue: boolean | null;
  message: string | null;
  play_order: number | null;
  legacy_entry_id: number | null;
  legacy_release_id: number | null;
  add_time: Date | null;
  dj_name: string | null;
  linkage_source: LinkageSource | null;
  linkage_confidence: number | null;
  linked_at: Date | null;
  artwork_url: string | null;
  discogs_url: string | null;
  release_year: number | null;
  spotify_url: string | null;
  apple_music_url: string | null;
  youtube_music_url: string | null;
  bandcamp_url: string | null;
  soundcloud_url: string | null;
  artist_bio: string | null;
  artist_wikipedia_url: string | null;
  genres: string[] | null;
  styles: string[] | null;
  on_streaming: boolean | null;
  // BS#1908: null when the LEFT JOIN to `library` misses (no album_id, or an
  // album_id with no matching library row); a joined row always yields a
  // real boolean (the column is NOT NULL on `library`).
  discogs_unavailable: boolean | null;
  discogs_unavailable_note: string | null;
  metadata_status: FSEntry['metadata_status'];
  enriching_since: Date | null;
  radio_hour: Date | null;
  /** Optional so a caller that builds a raw row by hand need not name a column only spotlight rows fill. */
  spotlight_role?: FSEntry['spotlight_role'];
  spotlight_name?: string | null;
};

/**
 * Transform flat SQL result to nested IFSEntry structure.
 *
 * Exported so the BS#1714 serve-seam host guard can be unit-tested directly:
 * this is the single producer of every IFSEntry that reaches the `/flowsheet`
 * (top-level fields) and `/v2/flowsheet` (`transformToV2`, nested `metadata`)
 * read paths, so guarding the two hardwired streaming URLs here covers both.
 *
 * It is NOT, however, the single producer of every flowsheet-shaped payload:
 * the mutation/peek echoes (`projectFlowsheetEntry`) and the SSE `liveFs:update`
 * channel (`pickClientFacingColumns`) project straight off the DB/CDC row and
 * never come through here. They therefore do not get #2339's search-URL fill —
 * see the header of `utils/album-metadata-projection.ts` for why that asymmetry
 * is safe.
 */
export const transformToIFSEntry = (raw: FSEntryRaw): IFSEntry => {
  // BS#1714 host guard, shared with the legacy recentEntries serializer
  // (BS#2103) — see `suppressMislabeledStreamingUrls`. Applied once and
  // reused for both the top-level field and the nested `metadata` object
  // below.
  const { spotify_url: guardedSpotifyUrl, apple_music_url: guardedAppleMusicUrl } =
    suppressMislabeledStreamingUrls(raw);
  // #2339: request-time-only fill for whatever the host guard just left
  // absent, mirroring `GET /proxy/metadata/album`'s degradation so the same
  // album doesn't grey out its streaming buttons on this endpoint alone. Runs
  // AFTER the host guard so a suppressed mislabeled URL degrades the same way
  // an outright-missing one does. GATED: the fill only fires for a row whose
  // post-guard values already carry at least one real streaming URL — shipped
  // iOS 3.2 skips its live `/proxy/metadata/album` fetch on
  // `inline.streaming.hasAny`, so filling a zero-streaming row would suppress
  // the fallback that is the only thing serving it any metadata at all. See
  // `fillSynthesizedSearchUrls` for the full rationale. Never persisted —
  // this only touches the values below, not `raw` or any DB write.
  const { spotify_url, apple_music_url, youtube_music_url, bandcamp_url, soundcloud_url } = fillSynthesizedSearchUrls(
    {
      spotify_url: guardedSpotifyUrl,
      apple_music_url: guardedAppleMusicUrl,
      youtube_music_url: raw.youtube_music_url,
      bandcamp_url: raw.bandcamp_url,
      soundcloud_url: raw.soundcloud_url,
    },
    { artist_name: raw.artist_name, album_title: raw.album_title, track_title: raw.track_title }
  );
  return {
    id: raw.id,
    show_id: raw.show_id,
    album_id: raw.album_id,
    legacy_entry_id: raw.legacy_entry_id ?? null,
    legacy_release_id: raw.legacy_release_id ?? null,
    entry_type: raw.entry_type as FSEntry['entry_type'],
    artist_name: raw.artist_name,
    album_title: raw.album_title,
    track_title: raw.track_title,
    track_position: raw.track_position,
    record_label: raw.record_label,
    label_id: raw.label_id,
    rotation_label: raw.rotation_label,
    rotation_id: raw.rotation_id,
    rotation_bin: raw.rotation_bin,
    artist_id: raw.artist_id ?? null,
    request_flag: raw.request_flag ?? false,
    segue: raw.segue ?? false,
    message: raw.message,
    play_order: raw.play_order ?? 0,
    add_time: raw.add_time ?? new Date(),
    dj_name: raw.dj_name,
    linkage_source: raw.linkage_source,
    linkage_confidence: raw.linkage_confidence,
    linked_at: raw.linked_at,
    // Metadata columns (on FSEntry since they're on the flowsheet table)
    artwork_url: raw.artwork_url,
    discogs_url: raw.discogs_url,
    release_year: raw.release_year,
    spotify_url,
    apple_music_url,
    youtube_music_url,
    bandcamp_url,
    soundcloud_url,
    artist_bio: raw.artist_bio,
    artist_wikipedia_url: raw.artist_wikipedia_url,
    on_streaming: raw.on_streaming ?? null,
    // BS#1908: pass through as-is (no `?? null` collapse needed beyond the
    // type already being nullable) — see FSEntryRaw's docstring for the
    // "null means no library row" contract transformToV2 relies on.
    discogs_unavailable: raw.discogs_unavailable ?? null,
    discogs_unavailable_note: raw.discogs_unavailable_note ?? null,
    metadata_status: raw.metadata_status,
    enriching_since: raw.enriching_since,
    radio_hour: raw.radio_hour ?? null,
    spotlight_role: raw.spotlight_role ?? null,
    spotlight_name: raw.spotlight_name ?? null,
    // Nested metadata view (used by transformToV2). genres/styles are
    // album_metadata-only fields (BS#1441) and so live here, NOT as top-level
    // IFSEntry/FSEntry fields (that type mirrors the flowsheet table).
    metadata: {
      artwork_url: raw.artwork_url,
      discogs_url: raw.discogs_url,
      release_year: raw.release_year,
      spotify_url,
      apple_music_url,
      youtube_music_url,
      bandcamp_url,
      soundcloud_url,
      artist_bio: raw.artist_bio,
      artist_wikipedia_url: raw.artist_wikipedia_url,
      genres: raw.genres,
      styles: raw.styles,
    },
  };
};

/**
 * Resolve the DJ name for a show using the priority:
 *   1. `shows.dj_name_override` (per-show operator-intent override, BS#1321)
 *   2. `auth_user.dj_name` (filtered for the literal "Anonymous", see
 *      `resolveDjDisplayName`)
 *   3. `shows.legacy_dj_name` (tubafrenzy-owned; "DJ name at time of the
 *      show for shows whose primary_dj_id couldn't be resolved")
 *
 * Used by the live insert path (step 5b.2) to denormalize the resolved value
 * onto each new flowsheet row so search no longer needs to join shows -> auth_user.
 *
 * The override is at the top of the chain because operators set it on the
 * join body when they want a per-show display name (guest hosts, alumni
 * one-offs, on-air name corrections) — they expect it to take effect for
 * the whole show, not just the show_start marker. Pre-BS#1321 the override
 * only landed on the marker row + `shows.legacy_dj_name`, and any subsequent
 * track row for a DJ with a non-Anonymous `auth_user.dj_name` reverted to
 * `auth_user.dj_name` (priority 1 won), producing within-show inconsistency.
 *
 * Filters the literal "Anonymous" out of `auth_user.dj_name` via
 * `resolveDjDisplayName`. See #1286/#1288 for the Anonymous filtering
 * rationale; #1321 for the override-precedence promotion.
 *
 * The override itself is not "Anonymous"-filtered: an operator who types
 * the literal "Anonymous" into the override surface has chosen that string
 * on purpose. The pre-existing `auth_user.dj_name` filter was a workaround
 * for an upstream onboarding bug that wrote "Anonymous" automatically;
 * the override is operator-supplied, so we trust it verbatim.
 *
 * `auth_user.name` is intentionally NOT in the chain — it's a derived
 * display handle/username (backfill: jobs/auth-user-name-backfill), not
 * the canonical value; `auth_user.real_name` is the sole legal-name
 * carrier (PII) and was never an input here either. See docs/pii.md and
 * `resolveDjDisplayName`'s docstring.
 */
export const resolveDjNameForShow = async (show: Show): Promise<string | null> => {
  const primaryDjId = (show.primary_dj_id as string | null | undefined) ?? null;
  const base = {
    dj_name_override: (show.dj_name_override as string | null | undefined) ?? null,
    legacy_dj_name: (show.legacy_dj_name as string | null | undefined) ?? null,
    primary_dj_id: primaryDjId,
  };

  // Skip the lookup entirely when the chain can't reach it — an override wins
  // outright, and a show with no linked DJ has no row to fetch. Both tests
  // defer to the shared definitions rather than restating them: a copy of the
  // override rule here is exactly the drift the extraction exists to prevent.
  if (showDjNameOverride(base.dj_name_override) !== null || primaryDjId == null) {
    return resolveShowDjName({ ...base, user: null });
  }

  const rows = await db.select({ djName: user.djName }).from(user).where(eq(user.id, primaryDjId)).limit(1);
  return resolveShowDjName({ ...base, user: rows[0] ?? null });
};

/**
 * Estimate total flowsheet entries for pagination.
 *
 * Reads `pg_class.reltuples`, the planner's row-count estimate maintained by
 * autovacuum/ANALYZE. Constant-time vs. an exact `count(*)` which would
 * sequentially scan ~2.6M rows and routinely exceed the 5s per-statement
 * timeout on this RDS instance — that's the immediate cause of
 * `/flowsheet?page=0&limit=20` 500ing under live load. The estimate is
 * typically within a few hundred of the true count, which is fine for a
 * paginated UI's "Page X of N" display; pages near the upper bound may shift
 * by one as autovacuum lags.
 *
 * `reltuples = -1` is the "never analyzed" sentinel; treat it as 0. The same
 * goes for a missing row (no permissions on `pg_class` would surface as an
 * error from the surrounding query, not as a missing row).
 *
 * Re-evaluation trigger: revisit when `flowsheet` exceeds ~5M rows (currently
 * ~2.6M). At that scale the ±1% planner estimate drifts ±50k per page bucket
 * and the UI's "Page X of N" starts skipping numbers visibly. Alternatives at
 * that point, cheapest to costliest: (1) drop `totalPages` from the response
 * and let clients infer "more pages?" from `results.length === limit`,
 * (2) refresh a materialized count on a cron, (3) bump the RDS instance class
 * so an exact `COUNT(*)` fits the 5s statement timeout. (Storage size bumps
 * are not on the table — gp3 conversions are reversible, sizing up is not.)
 */
export const getEntryCount = async (): Promise<number> => {
  const schema = process.env.WXYC_SCHEMA_NAME ?? 'wxyc_schema';
  const result = await db.execute(
    sql`SELECT GREATEST(reltuples::bigint, 0)::int AS count
        FROM pg_class
        WHERE relname = 'flowsheet'
          AND relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = ${schema})`
  );
  const row = (result as unknown as Array<{ count: number }>)[0];
  return Number(row?.count ?? 0);
};

/**
 * Gets flowsheet entries by page with metadata joins.
 *
 * BS#1960: deferred-join / late-row-lookup rewrite. The naive form —
 * OFFSET/LIMIT applied to the fully-joined query — makes Postgres compute
 * the joined row (3 LEFT JOINs against rotation/library/album_metadata) for
 * every one of the `offset` discarded rows before it can discard them.
 * Latency grew ~11ms per discarded row and the endpoint 500'd once `offset`
 * passed ~450-500, hitting this RDS instance's 5s statement_timeout — plain
 * OFFSET-with-joins pagination pathology.
 *
 * The fix: resolve the page of `flowsheet.id`s FIRST, against a bare-table
 * subquery (no joins touched), then join only that already-bounded `limit`-
 * row set. `page` is a subquery-in-FROM (`.as('page')`).
 *
 * BS#2133 (parent #2118 site 1): ordered by `add_time DESC, id DESC`, not
 * `id DESC` alone. `flowsheet.id` is a serial PK — insertion order, not
 * airtime order — so a historical insert (backfill, gap import, repair)
 * receives the highest ids in the table and previously sorted as the newest
 * content on this, the default page of the public unauthenticated
 * `GET /flowsheet` — and on `getLatest` (`flowsheet.controller.ts`,
 * `GET /flowsheet/latest`), the OTHER caller of this function
 * (`getEntriesByPage(0, 1)`). This function now serves two different
 * contracts under one query: "page N of the flowsheet" and "the single
 * latest entry." Both move from "most recently inserted" to "most recently
 * aired" with this change — an improvement for `getLatest` specifically,
 * since "latest" reads naturally as airtime, not insertion order.
 *
 * `id` stays as an explicit tie-break because `add_time` is not unique: it
 * defaults to `now()`, which is `transaction_timestamp()` — every row
 * written by the same statement (e.g. a bulk `INSERT ... SELECT`) shares one
 * `add_time`, so without the tie-break those rows would have no defined
 * relative order.
 *
 * TWO DIFFERENT CLOCKS FEED `add_time`, AND THIS SORT KEY NOW MIXES THEM.
 * The tubafrenzy webhook (`markerTimestamp` in
 * `apps/backend/routes/internal.route.ts` — see that assignment's own doc
 * comment) sets `add_time` from `entry.startTime` when that field parses to
 * a usable timestamp no more than `FUTURE_TIMESTAMP_TOLERANCE_MS` ahead of
 * the delivery clock (BS#2143), and from the delivery clock itself
 * otherwise, for EVERY entry type it inserts — but per the BS#351
 * gap-import findings, only `show_start`/`show_end` marker rows carry a
 * non-zero `startTime` in tubafrenzy; ordinary track rows have
 * `startTime = 0` (tubafrenzy's "not set" sentinel) and fall through to the
 * delivery clock. So MARKER rows get tubafrenzy's EVENT clock and
 * TRACK rows get Backend's DELIVERY clock — two different clocks landing in
 * the same column, and now the same sort key. Consequence: on a webhook
 * delivery lag, a show's `show_end` marker can carry an `add_time` EARLIER
 * than the delivery timestamp of that same show's own final track, so the
 * marker now sorts BELOW the track on page 0 (and `getLatest` /
 * `GET /flowsheet/latest` would return the track instead of the sign-off).
 * Under plain `id DESC` this was structurally impossible — insertion order
 * always put the marker last. This is a known, accepted consequence of the
 * new key, not something this change fixes; the divergence between the two
 * clocks is unbounded (tubafrenzy delivery lag), not sub-second.
 *
 * Measured 2026-08-13 (see BS#2133): below the `MAX_OFFSET` cache cliff
 * (`flowsheet.controller.ts`) this ordering costs the same order of
 * magnitude as the old `id DESC` shape (single-digit-to-teens ms warm); no
 * composite index was added — see `MAX_OFFSET`'s comment for why.
 *
 * The inner `ORDER BY ... OFFSET ... LIMIT` picks the page; the outer
 * `ORDER BY` re-establishes the SAME order after the join (a join doesn't
 * guarantee it preserves the subquery's row order). The inner and outer
 * clauses must always change together — changing only one silently breaks
 * pagination.
 */
export const getEntriesByPage = async (offset: number, limit: number): Promise<IFSEntry[]> => {
  const page = db
    .select({ id: flowsheet.id })
    .from(flowsheet)
    .orderBy(desc(flowsheet.add_time), desc(flowsheet.id))
    .offset(offset)
    .limit(limit)
    .as('page');

  const raw = await withFlowsheetEntryJoins(
    db.select(FSEntryFieldsRaw).from(page).innerJoin(flowsheet, eq(flowsheet.id, page.id))
  ).orderBy(desc(flowsheet.add_time), desc(flowsheet.id));

  return raw.map(transformToIFSEntry);
};

/**
 * Entries whose `flowsheet.id` falls in `[startId, endId]`, newest id first.
 *
 * AN ID WINDOW IS NOT A TIME WINDOW, AND STOPPED APPROXIMATING ONE (BS#2118,
 * explicitly accepted). The `start_id`/`end_id` contract is literally an id
 * range — that is the wire shape, not an implementation detail — so unlike
 * `getEntriesByPage` above this function is NOT re-scoped to `add_time`;
 * doing so would answer a different question than the one it was asked.
 *
 * What changed is the informal reading a caller could previously get away
 * with. While every insert was a live one, ids advanced with wall-clock time,
 * so an id window was a usable stand-in for a time window and the controller
 * markets this as the "genuine deep-history pull" path. A historical insert
 * (backfill, gap import, repair) breaks that correspondence permanently and
 * in both directions: the imported rows take head-era ids, so they are
 * unreachable through any id window covering the era they actually aired in,
 * and they interleave into head-era windows where they did not air. #2119's
 * April cohort is exactly this — those 403 rows answer to head-era ids, not
 * April ones.
 *
 * For a genuine time window, use `GET /flowsheet/range` /
 * `getEntriesInTimeWindow` below, which windows on `add_time` and was built
 * (BS#2062) for that question. This function stays id-shaped for the callers
 * that genuinely want ids.
 */
export const getEntriesByRange = async (startId: number, endId: number): Promise<IFSEntry[]> => {
  // play_order is per-show after #693; id is globally monotonic across shows
  // in INSERTION order (see the header — not airtime order).
  const raw = await withFlowsheetEntryJoins(db.select(FSEntryFieldsRaw).from(flowsheet))
    .where(and(gte(flowsheet.id, startId), lte(flowsheet.id, endId)))
    .orderBy(desc(flowsheet.id));

  return raw.map(transformToIFSEntry);
};

/** One show overlapping a `GET /flowsheet/range` window — the public-safe projection. */
export type FlowsheetRangeShow = {
  id: number;
  show_name: string | null;
  dj_name: string | null;
  specialty_id: number | null;
  specialty: SpecialtyShowRef | null;
  start_time: Date;
  end_time: Date | null;
};

/**
 * Every flowsheet entry logged in the half-open window `[start, end)` (BS#2062).
 *
 * Distinct from `getEntriesByRange` above, which windows on `flowsheet.id`.
 * This one windows on `add_time` and returns EVERY entry type — the
 * show_start / show_end markers and breakpoints are exactly what let a
 * consumer segment a day into shows, so the `entry_type = 'track'` partial
 * index cannot serve it. Migration 0144 adds the unpartitioned
 * `flowsheet_add_time_idx` this relies on; without it the planner falls back
 * to a full scan of the ~1.7 GB heap.
 *
 * Ordered by `add_time` ASC, tie-broken on `id` ASC — NOT `play_order`, which
 * is assigned per-show by two independent writers and therefore repeats
 * across the many shows a window spans (ordering by it interleaves them).
 * `id` is globally monotonic, the same reason `getEntriesByShow` ties on it
 * after the 2026-05-01 reordering incident.
 */
export const getEntriesInTimeWindow = async (start: Date, end: Date): Promise<IFSEntry[]> => {
  const raw = await withFlowsheetEntryJoins(db.select(FSEntryFieldsRaw).from(flowsheet))
    .where(and(gte(flowsheet.add_time, start), lt(flowsheet.add_time, end)))
    .orderBy(asc(flowsheet.add_time), asc(flowsheet.id));

  return raw.map(transformToIFSEntry);
};

/** The `FlowsheetRangeShow` select shared by the window read and `getRangeShowsByIds`; callers add `where`/`orderBy`. */
const selectRangeShows = () =>
  db
    .select({
      id: shows.id,
      show_name: shows.show_name,
      specialty_id: shows.specialty_id,
      specialty: specialty_shows,
      start_time: shows.start_time,
      end_time: shows.end_time,
      dj_name_override: shows.dj_name_override,
      legacy_dj_name: shows.legacy_dj_name,
      primary_dj_id: shows.primary_dj_id,
      user_id: user.id,
      user_dj_name: user.djName,
    })
    .from(shows)
    .leftJoin(user, eq(user.id, shows.primary_dj_id))
    .leftJoin(specialty_shows, eq(specialty_shows.id, shows.specialty_id));

const toRangeShows = (rows: Awaited<ReturnType<typeof selectRangeShows>>): FlowsheetRangeShow[] =>
  rows.map((row) => ({
    id: row.id,
    show_name: row.show_name ?? null,
    dj_name: resolveShowDjName({
      dj_name_override: row.dj_name_override ?? null,
      legacy_dj_name: row.legacy_dj_name ?? null,
      primary_dj_id: row.primary_dj_id ?? null,
      user: row.user_id == null ? null : { djName: row.user_dj_name ?? null },
    }),
    specialty_id: row.specialty_id ?? null,
    specialty: toSpecialtyShowRef(row.specialty),
    start_time: row.start_time,
    end_time: row.end_time ?? null,
  }));

/**
 * Every show overlapping the window `[start, end)` (BS#2062), ordered by
 * `start_time` ASC.
 *
 * Overlap, not containment: a show that spans midnight belongs to both days.
 * A closed show `[start_time, end_time)` intersects when it starts before the
 * window ends and ends after the window starts.
 *
 * **A NULL `end_time` is not "still on the air."** It has two causes that this
 * column cannot distinguish: the show is genuinely live, or its `show_end`
 * delivery was dropped and the column stayed NULL permanently (nothing
 * re-closes it on a schedule — BS#2065). Reading NULL as open-ended would make
 * every one of those orphaned historical shows intersect every window forever,
 * so an open-ended show is included on its timestamps only when `start_time`
 * falls inside the window.
 *
 * That timestamp rule alone is not sufficient, which is what the third arm is
 * for. An overnight show that signed on at 22:00 and is still live at 01:00
 * fails both timestamp arms for today's window — `end_time` is NULL and
 * `start_time` is in yesterday — yet `getEntriesInTimeWindow` still returns
 * its post-midnight entries, each carrying that `show_id`. api.yaml promises
 * the opposite ("Matches `FlowsheetRangeEntry.show_id` for every entry
 * belonging to this show"; "Segment on `show_id`"), so dropping the show hands
 * `archive` an unresolvable id. The same gap swallows every dropped-`show_end`
 * show that still has entries in the asked-for window. Including any show an
 * in-window entry references closes it, and does so without re-admitting the
 * orphaned shows the NULL rule exists to exclude: an orphan with no entries
 * here is still absent. The subquery windows on `add_time`, so it is served by
 * the same `flowsheet_add_time_idx` (migration 0144) the entries read uses.
 *
 * The DJ handle is resolved through the shared `resolveShowDjName` chain with
 * the user row LEFT JOINed in — one query for the whole window, not one per
 * show. `user.id` is selected alongside `djName` specifically to tell "no user
 * row" from "user row with an unusable djName"; the chain treats them
 * differently.
 */
export const getShowsInTimeWindow = async (start: Date, end: Date): Promise<FlowsheetRangeShow[]> => {
  const rows = await selectRangeShows()
    .where(
      or(
        // Strict `>`: two half-open intervals [a,b) and [c,d) intersect iff
        // a < d AND c < b, so a show that ended exactly at the window's
        // first instant does not overlap it.
        and(isNotNull(shows.end_time), lt(shows.start_time, end), gt(shows.end_time, start)),
        and(isNull(shows.end_time), gte(shows.start_time, start), lt(shows.start_time, end)),
        // Referenced by an entry in this window (see the docstring): the arm
        // that keeps `entries[].show_id` resolvable when the timestamps alone
        // would drop the show. Built with the typed query builder rather than
        // a raw `sql` template on purpose — the postgres-js driver's
        // timestamptz serializer override mangles a JS Date passed through
        // `${...}`, and the column-aware encoder is what sidesteps it.
        inArray(
          shows.id,
          db
            .selectDistinct({ id: flowsheet.show_id })
            .from(flowsheet)
            .where(and(isNotNull(flowsheet.show_id), gte(flowsheet.add_time, start), lt(flowsheet.add_time, end)))
        )
      )
    )
    // `id` is a deterministic tie-break for shows sharing a start_time; the
    // contract only specifies start_time ordering, and an unstable secondary
    // order would reshuffle between identical requests.
    .orderBy(asc(shows.start_time), asc(shows.id));

  return toRangeShows(rows);
};

/** The `FlowsheetRangeShow` projection of the shows with these ids, ordered like the window read. */
export const getRangeShowsByIds = async (ids: number[]): Promise<FlowsheetRangeShow[]> =>
  toRangeShows(await selectRangeShows().where(inArray(shows.id, ids)).orderBy(asc(shows.start_time), asc(shows.id)));

export const getEntriesByShow = async (...show_ids: number[]): Promise<IFSEntry[]> => {
  if (show_ids.length === 0) return [];

  const raw = await withFlowsheetEntryJoins(db.select(FSEntryFieldsRaw).from(flowsheet))
    .where(inArray(flowsheet.show_id, show_ids))
    // play_order can collide within a show: the tubafrenzy webhook and the
    // dj-site live-insert path assign it independently and the schema
    // intentionally allows overlap (no per-show UNIQUE — see schema.ts). Tied
    // rows must therefore break on a stable secondary key, or the live
    // flowsheet reshuffles between polls (the "randomly rearranging" report).
    // flowsheet.id is globally monotonic, so it orders the two writers'
    // entries deterministically at every shared play_order.
    .orderBy(desc(flowsheet.play_order), desc(flowsheet.id));

  return raw.map(transformToIFSEntry);
};

export const addTrack = async (
  entry: Omit<NewFSEntry, 'play_order'>,
  executor: Pick<typeof db, 'select' | 'insert'> = db
): Promise<FSEntry> => {
  /*
    TODO: logic for updating album playcount
  */
  // if (entry.artist_name || entry.album_title || entry.record_label) {
  //   const qb = new QueryBuilder();
  //   let query = qb.select().from(library_artist_view).$dynamic();
  //   query = withAlbumTitle(withArtistName(query, entry.artist_name), entry.album_title);
  //   console.log(query.toSQL());
  //   // query = withAlbumTitle(query, entry.album_title);
  //   // console.log(query.toSQL());
  //   query = withLabel(query, entry.record_label);
  //   console.log(query.toSQL());

  //   const matching_albums: LibraryArtistViewEntry[] = await db.execute(query);

  //   if (matching_albums.length > 0) {
  //     const matching_album_ids = matching_albums.map((album: LibraryArtistViewEntry) => {
  //       return album.id;
  //     });

  //     await db
  //       .update(library)
  //       .set({ last_modified: sql`current_timestamp()`, plays: sql`${library.plays} + 1` })
  //       .where(inArray(library.id, matching_album_ids));
  //   }
  // }

  if (entry.show_id == null) {
    throw new WxycError('Cannot add flowsheet entry without show_id', 400);
  }
  const play_order = await nextPlayOrder(entry.show_id, executor);
  const response = await executor
    .insert(flowsheet)
    .values({ ...entry, play_order })
    .returning();
  return response[0];
};

/**
 * Insert the breakpoint a DJ pressed for the current hour, tolerating the case
 * where that hour is already marked.
 *
 * BS#2569 put a partial unique index on `(show_id, radio_hour)` for breakpoint
 * rows. This path was the one writer that did not tolerate it, and the
 * collision is ordinary rather than exotic because the two hour-resolvers
 * disagree by construction: `generateMissingBreakpoints` FLOORS while
 * `nearestStationHour` ROUNDS. A track logged at 2:05 PM makes the fill write
 * the 2:00 PM marker, and a DJ pressing Breakpoint any time before 2:30 PM
 * rounds onto the same hour. Through `addTrack` — a plain insert — that raised
 * 23505, and since a postgres error carries no `status`, `errorHandler`
 * answered a bare 500 for an hour that was in fact already marked.
 *
 * Idempotence is the correct outcome, not an error: the DJ asked for the hour
 * to be marked, and it is. So the conflict is tolerated and the marker that
 * already stands is returned.
 *
 * `created` exists so the caller can keep the BS#2621 rule — broadcast a
 * refetch for rows that actually committed, and only those. A suppressed
 * insert committed nothing, so it must not push a `marker-add`.
 *
 * The conflict clause is deliberately UNTARGETED. The only other unique index
 * this row could collide on is `flowsheet_legacy_entry_id_idx`, and a
 * dj-site-originated marker leaves `legacy_entry_id` NULL, which never
 * conflicts. Naming a target would mean restating the partial index's
 * predicate here, a second copy to drift from `schema.ts`.
 *
 * Not folded into `addTrack`: that helper serves every insert path, and a
 * blanket `onConflictDoNothing()` there would silently swallow conflicts this
 * reasoning does not cover and hand back `undefined` typed as an entry.
 */
export const addHourlyBreakpoint = async (
  entry: Omit<NewFSEntry, 'play_order'>,
  executor: Pick<typeof db, 'select' | 'insert'> = db
): Promise<{ entry: FSEntry; created: boolean }> => {
  if (entry.show_id == null) {
    throw new WxycError('Cannot add flowsheet entry without show_id', 400);
  }
  const play_order = await nextPlayOrder(entry.show_id, executor);
  const inserted = await executor
    .insert(flowsheet)
    .values({ ...entry, play_order })
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) {
    return { entry: inserted[0], created: true };
  }

  // Suppressed: another writer (the hourly fill, a co-host's tab, or a
  // tubafrenzy delivery) already owns this hour. Hand back its row.
  const existing = await executor
    .select()
    .from(flowsheet)
    .where(
      and(
        eq(flowsheet.show_id, entry.show_id),
        eq(flowsheet.entry_type, 'breakpoint'),
        entry.radio_hour == null ? isNull(flowsheet.radio_hour) : eq(flowsheet.radio_hour, entry.radio_hour)
      )
    )
    .limit(1);
  if (existing[0]) {
    return { entry: existing[0], created: false };
  }

  // Only reachable if the row that won the conflict was deleted between the
  // INSERT and this lookup. Raise rather than return `undefined` typed as an
  // entry, which would surface further downstream and far less legibly.
  throw new WxycError('Breakpoint for this hour was removed while it was being added; retry.', 409);
};

/**
 * When a show ended, or null while it is on the air: `end_time`, or the time of a `show_end` marker that is the show's
 * newest row when the column was never written (BS#2065). Every read of the edit window starts here.
 */
const resolveShowEndedAt = async (
  show: Pick<Show, 'id' | 'end_time'>,
  executor: Pick<typeof db, 'select'> = db
): Promise<Date | null> => {
  if (show.end_time !== null) {
    return show.end_time;
  }
  const newest = await lastLoggedEntry(show.id, executor);
  return newest?.entry_type === 'show_end' ? newest.add_time : null;
};

/**
 * Reads what `mayEditShow` decides on, plus the show's current `specialty_id`, or `undefined` when no such show exists.
 * Callers read it inside the transaction of the write it authorizes. `lock` holds the show row, so a sign-off cannot
 * commit between the decision and the write. It is FOR NO KEY UPDATE, which excludes `endShow`'s own updates of the row
 * but not the foreign-key check of an insert into the show: FOR UPDATE would make a plain add wait here, and let it land
 * after a sign-off it would otherwise have beaten.
 */
export const loadShowEditTarget = async (
  executor: Pick<typeof db, 'select'>,
  show_id: number,
  { lock = false }: { lock?: boolean } = {}
): Promise<(ShowEditTarget & { specialty_id: number | null }) | undefined> => {
  const query = executor
    .select({ end_time: shows.end_time, specialty_id: shows.specialty_id })
    .from(shows)
    .where(eq(shows.id, show_id));
  const [show] = lock ? await query.for('no key update') : await query;
  if (!show) {
    return undefined;
  }
  const ended_at = await resolveShowEndedAt({ id: show_id, end_time: show.end_time }, executor);
  // `endShow` clears `active` on every membership row, so on an ended show the flag no longer says who was on it.
  const dj_ids = (await getDJsInShow(show_id, ended_at === null, executor)).map((dj) => dj.id);
  return { ended_at, dj_ids, specialty_id: show.specialty_id ?? null };
};

/** Throws the denial `mayEditShow` returns. `caller` is null under the development-only AUTH_BYPASS. */
const assertMayEditShow = (caller: ShowEditCaller | null, target: ShowEditTarget, scope: ShowEditScope): void => {
  if (caller === null) {
    return;
  }
  const decision = mayEditShow(caller, target, scope);
  if (decision.allowed === false) {
    throw new WxycError(decision.message, decision.status, decision.code && { code: decision.code });
  }
};

/**
 * Row-scoped write gate (BS#3438, BS#3455, BS#3678). The row-keyed writes name a row by id, so each calls this against
 * the row's own `show_id`, read inside the write's transaction, and `mayEditShow` decides. It also refuses the show's
 * markers to its own DJs once the show has ended (BS#2701). A NULL `show_id` or a missing show is no show at all, so
 * there is nothing for a manager to be allowed on: it is decided as an open show with no members, the non-member 400,
 * for every caller (BS#3678 decision; the shortcut covers shows, not orphan rows).
 *
 * Returns true when the caller is finishing an ended show as one of its DJs, whose moves `changeOrder` limits.
 */
const assertCallerMayWriteRow = async (
  trx: Pick<typeof db, 'select'>,
  row: Pick<FSEntry, 'show_id' | 'entry_type'>,
  caller: ShowEditCaller | null,
  options?: { lock?: boolean }
): Promise<boolean> => {
  if (caller === null) {
    return false;
  }
  const target = row.show_id === null ? undefined : await loadShowEditTarget(trx, row.show_id, options);
  if (!target) {
    assertMayEditShow({ ...caller, canManageFlowsheet: false }, { ended_at: null, dj_ids: [] }, 'entries');
    return false;
  }
  assertMayEditShow(caller, target, entryEditScope(row.entry_type));
  return target.ended_at !== null && !caller.canManageFlowsheet;
};

/** What decides whether an entry may be added to the show it names. A row without an `entry_type` is a track. */
type NamedShowEntry = { show_id: number; entry_type?: FSEntry['entry_type'] };

/**
 * Authorizes adding an entry to the show a request names (BS#2701), before anything is written. 404 when there is no
 * such show; otherwise `mayEditShow` decides. This only spares a refused caller the work of building the row: the show
 * may end at any moment after it, so whether it is still on the air is for `addEntryToNamedShow` alone to say.
 */
export const authorizeNamedShow = async (entry: NamedShowEntry, caller: ShowEditCaller | null): Promise<Show> => {
  const { show_id } = entry;
  const [show] = await Promise.all([getShowById(show_id), assertMayAddToShow(db, entry, caller)]);
  if (!show) {
    throw new WxycError(`Show ${show_id} not found`, 404);
  }
  return show;
};

/**
 * Refuses the add when `caller` may not make it (404 when there is no such show), and returns whether the show has ended.
 */
const assertMayAddToShow = async (
  executor: Pick<typeof db, 'select'>,
  { show_id, entry_type }: NamedShowEntry,
  caller: ShowEditCaller | null,
  options?: { lock?: boolean }
): Promise<boolean> => {
  const target = await loadShowEditTarget(executor, show_id, options);
  if (!target) {
    throw new WxycError(`Show ${show_id} not found`, 404);
  }
  assertMayEditShow(caller, target, entryEditScope(entry_type));
  return target.ended_at !== null;
};

/**
 * Adds an entry to the show a request names, open or ended (BS#2701). Authorizes and writes in one transaction that
 * holds the show row, which `endShow` takes twice: to claim the show, and again to write its closing markers. An add
 * therefore comes before both, between them, or after both, and never sees only some of the markers.
 *
 * On the air, the hours the show missed are filled first (`filled` counts them) and `created` is false only when a
 * breakpoint's hour was already marked. Otherwise the entry is `late`: it is placed among the show's own rows instead of
 * being stamped now, and nothing is filled, because the hours since belong to whoever is on the air.
 */
export const addEntryToNamedShow = async (
  entry: Omit<NewFSEntry, 'play_order'> & { show_id: number },
  caller: ShowEditCaller | null,
  { show, now, callerMarksCurrentHour }: { show: Show; now: Date; callerMarksCurrentHour: boolean }
): Promise<{ entry: FSEntry; created: boolean; late: boolean; filled: number }> =>
  db.transaction(async (trx) => {
    const ended = await assertMayAddToShow(trx, entry, caller, { lock: true });
    // A show nobody closed is off the air too, once a newer one has started.
    const late = ended || (await getLatestShow(trx))?.id !== entry.show_id;
    if (!late) {
      const filled = await fillMissingHourlyBreakpoints(show, entry.dj_name ?? null, {
        now,
        callerMarksCurrentHour,
        trx,
      });
      return callerMarksCurrentHour
        ? { ...(await addHourlyBreakpoint(entry, trx)), late, filled }
        : { entry: await addTrack(entry, trx), created: true, late, filled };
    }
    // The body has no field for the hour a breakpoint marks, and the current one is not this show's. Recovering a
    // missed marker is BS#2568. Compared as a string for the reason `entryEditScope` gives.
    if (String(entry.entry_type) === 'breakpoint') {
      throw new WxycError('Bad Request: a breakpoint cannot be added to a show that is not on the air', 400);
    }
    return { entry: await insertLateEntry(trx, entry, ended), created: true, late, filled: 0 };
  });

/**
 * The rows that close an ended show: its `show_end`, and the co-host `dj_leave` rows `endShow` stamped with the same
 * instant (a co-host who left earlier is not one). Undefined when the show has no `show_end`. The instant travels as
 * text, because a JS `Date` drops microseconds.
 */
const findClosingMarkers = async (
  trx: Pick<typeof db, 'select'>,
  show_id: number
): Promise<{ closed_at: string; isClosing: SQL } | undefined> => {
  const [end] = await trx
    .select({ id: flowsheet.id, at: sql<string>`${flowsheet.add_time}::text` })
    .from(flowsheet)
    .where(and(eq(flowsheet.show_id, show_id), eq(flowsheet.entry_type, 'show_end')))
    .orderBy(desc(flowsheet.add_time), desc(flowsheet.id))
    .limit(1);
  return (
    end && {
      closed_at: end.at,
      isClosing: sql`(${flowsheet.id} = ${end.id} OR (${flowsheet.entry_type} = 'dj_leave' AND ${flowsheet.add_time} = ${end.at}::timestamptz))`,
    }
  );
};

/**
 * Inserts an entry into a show that is no longer on the air, after the show's last entry and before the markers that
 * close it, in both orders the flowsheet is read in: `add_time, id` (the public feed) and `play_order, id` (one show).
 * The caller's transaction holds the show row, so late entries are placed one at a time and never while `endShow` is
 * writing the markers: this sees all of them or none.
 *
 * It takes the last entry's own `add_time`. Its id is higher, so it sorts after that entry, and any number of late
 * entries share the instant and stay in the order they were added. The closing markers have lower ids, so they must be
 * strictly later: when they are not, which is what a takeover leaves, they move to one microsecond after it and
 * `shows.end_time` follows. Later entries find them already there, so the end of the edit window does not creep.
 *
 * The show that came next bounds it. An add that raced a takeover can leave the old show's last entry after that show's
 * start, and following it there would put a late entry in the live show. Only a show that started once this one had
 * ended came next: one that started earlier, or at the same instant, overlaps this show's ordinary entries (production
 * has both), and bounding by it would put the late entry among them or before them. A show nobody closed has no bound.
 * Nothing goes before the show's own start.
 *
 * All timestamp arithmetic is in SQL and values travel as text: a JS `Date` drops the microseconds that decide the
 * order (BS#3807).
 */
const insertLateEntry = async (
  trx: Pick<typeof db, 'select' | 'insert' | 'update'>,
  entry: Omit<NewFSEntry, 'play_order'> & { show_id: number },
  ended: boolean
): Promise<FSEntry> => {
  const inShow = eq(flowsheet.show_id, entry.show_id);
  const markers = ended ? await findClosingMarkers(trx, entry.show_id) : undefined;
  const closing = markers?.isClosing ?? sql`false`;

  const started = sql`(SELECT ${shows.start_time} FROM ${shows} WHERE ${shows.id} = ${entry.show_id})`;
  // The later of the two records of the end; either can be missing, and `greatest` skips a NULL.
  const endedAt = sql`greatest(
    (SELECT ${shows.end_time} FROM ${shows} WHERE ${shows.id} = ${entry.show_id}), ${markers?.closed_at ?? null}::timestamptz)`;
  const nextStart = sql`(SELECT min(${shows.start_time}) FROM ${shows}
    WHERE ${shows.start_time} >= ${endedAt} AND ${shows.id} <> ${entry.show_id})`;
  const [place] = await trx
    .select({
      // Two microseconds before the next show leaves one for the closing markers.
      at: sql<string>`greatest(${started}, least(
        coalesce(max(${flowsheet.add_time}) FILTER (WHERE NOT ${closing}), ${started}),
        ${nextStart} - interval '2 microseconds'
      ))::text`,
      play_order: sql<number>`coalesce(max(${flowsheet.play_order}) FILTER (WHERE NOT ${closing}), 0)::int + 1`,
      closing_play_order: sql<number | null>`min(${flowsheet.play_order}) FILTER (WHERE ${closing})`,
    })
    .from(flowsheet)
    .where(inShow);
  const at = sql`${place.at}::timestamptz`;

  if (markers) {
    const shift = Math.max(0, place.play_order + 1 - (place.closing_play_order ?? 0));
    // The closing markers all carry `closed_at`, so one new instant serves them and the show.
    const closesAt = sql`greatest(${markers.closed_at}::timestamptz, ${at} + interval '1 microsecond')`;
    await trx
      .update(flowsheet)
      .set({ add_time: closesAt, play_order: sql`${flowsheet.play_order} + ${shift}::int` })
      .where(and(inShow, closing));
    // Also fills an `end_time` that was never written: the new row's higher id hides the marker that said it ended.
    await trx
      .update(shows)
      .set({ end_time: closesAt })
      .where(and(eq(shows.id, entry.show_id), or(isNull(shows.end_time), sql`${shows.end_time} < ${closesAt}`)));
  }

  const [inserted] = await trx
    .insert(flowsheet)
    .values({ ...entry, add_time: at, play_order: place.play_order })
    .returning();
  return inserted;
};

export type ShowDetailsPatch = {
  specialty_id?: number | null;
  show_name?: string | null;
  request_mode?: RequestMode | null;
};

/**
 * Tags or corrects an existing show (BS#3456). The target is read and written in one transaction. Writes no flowsheet
 * row; the `shows` statement trigger moves the watermark. The caller serializes the response with `getRangeShowsByIds`.
 */
export const updateShowDetails = async (
  show_id: number,
  caller: ShowEditCaller | null,
  patch: ShowDetailsPatch
): Promise<void> => {
  await db.transaction(async (trx) => {
    const target = await loadShowEditTarget(trx, show_id, { lock: true });
    if (!target) {
      throw new WxycError('Not Found: no show with that id', 404);
    }
    // `details`, not `entries`: the program and title close to the show's own DJs as soon as it ends (BS#2701).
    assertMayEditShow(caller, target, 'details');
    await assertSpecialtyTaggable(patch.specialty_id, target.specialty_id);
    if (Object.keys(patch).length > 0) {
      await trx.update(shows).set(patch).where(eq(shows.id, show_id));
    }
  });
};

/** Seam for BS#3467: called once the tag change has committed, so the dated-poster binding lands here. */
export const afterShowTagged = async (_show_id: number, _specialty_id: number | null): Promise<void> => {};

// Returns undefined when no row matches entry_id (double delete / stale id);
// the controller maps that to a 404 (PR #1532 review).
export const removeTrack = async (entry_id: number, caller: ShowEditCaller | null): Promise<FSEntry | undefined> => {
  /*
    TODO: logic for updating album playcount
   */
  // const entry = await db.select().from(flowsheet).where(eq(flowsheet.id, entry_id)).limit(1);

  // if (entry.length === 0) {
  //   throw new Error('Entry not found');
  // }

  // const qb = new QueryBuilder();
  // const query = withArtistName(
  //   withAlbumTitle(
  //     withLabel(qb.select().from(library_artist_view).$dynamic(), entry[0].record_label),
  //     entry[0].album_title
  //   ),
  //   entry[0].artist_name
  // );

  // const matching_albums: LibraryArtistViewEntry[] = await db.execute(query);

  // if (matching_albums.length > 0) {
  //   const matching_album_ids = matching_albums.map((album: LibraryArtistViewEntry) => {
  //     return album.id;
  //   });

  //   await db
  //     .update(library)
  //     .set({ last_modified: sql`current_timestamp()`, plays: sql`${library.plays} - 1` })
  //     .where(inArray(library.id, matching_album_ids));
  // }

  return db.transaction(async (trx) => {
    const [row] = await trx
      .select({ show_id: flowsheet.show_id, entry_type: flowsheet.entry_type })
      .from(flowsheet)
      .where(eq(flowsheet.id, entry_id))
      .for('update');
    if (!row) {
      return undefined;
    }
    await assertCallerMayWriteRow(trx, row, caller);
    const response = await trx.delete(flowsheet).where(eq(flowsheet.id, entry_id)).returning();
    return response[0];
  });
};

/**
 * The instant to treat as "the show's last marker" when auto-filling hourly
 * breakpoints (BS#2516): the show's most recently logged breakpoint (by
 * insertion order, matching `lastLoggedShowEntryOrderBy`'s convention),
 * falling back to the hour that row's `add_time` NAMES when `radio_hour` is
 * absent, and to the show's own `start_time` when it has no breakpoint at all
 * yet. Always read fresh from the database — the working hour must never be
 * trusted from client input (the half of tubafrenzy#554 this repo inherits).
 *
 * The two fallbacks are deliberately asymmetric, and the asymmetry is the
 * whole correctness argument:
 *
 *   - `add_time` on a breakpoint is `nearestStationHour`-rounded, because that
 *     row NAMES an hour it was logged either side of. A `radio_hour`-less
 *     breakpoint has this shape: a press at 6:58 PM stores "7:00 PM Breakpoint"
 *     with a 6:58 PM `add_time` and a NULL `radio_hour`. This arm is now a
 *     HISTORICAL one — BS#2567 made `addEntry` stamp `radio_hour` on every
 *     client-submitted breakpoint, so the rows it still serves are the ones
 *     written before that shipped, plus everything predating the BS#1449
 *     backfill. It stays load-bearing for exactly that population; do not read
 *     it as describing what the live write path does today. Flooring it would report
 *     6:00 PM as the last marked hour and generate a SECOND 7:00 PM marker on
 *     the next add — the duplicate #2516 requires be impossible, and the exact
 *     boundary error `schema.ts` cites as `radio_hour`'s reason to exist.
 *   - `start_time` is NOT rounded. It names no hour; it is just when the show
 *     began, and `generateMissingBreakpoints` floors it like any other plain
 *     instant. Rounding it would swallow a legitimate marker: a show starting
 *     at 6:55 PM genuinely spans the 7:00 PM boundary.
 *
 * WHAT `lastLoggedShowEntryOrderBy` COSTS HERE. Its docstring asks each call
 * site to state the consequence of `id DESC` meaning INSERTION order, not
 * airtime: a row written later always wins, whatever hour it names. For this
 * call site that is the right answer for every writer that exists — the fill
 * inserts in ascending hour order, and neither dj-site control can address a
 * past hour, so the highest-id breakpoint is also the latest-hour one. It is
 * wrong for a marker inserted out of order after the fact (a historical import
 * into a live show), which would drag the watermark backwards and re-generate
 * hours the show already has. That is the same accepted exposure BS#2118 names,
 * bounded the same way: historical imports run outside a live window.
 */
export const getBreakpointWatermark = async (show: Show, executor: Pick<typeof db, 'select'> = db): Promise<Date> => {
  const rows = await executor
    .select({ radio_hour: flowsheet.radio_hour, add_time: flowsheet.add_time })
    .from(flowsheet)
    .where(and(eq(flowsheet.show_id, show.id), eq(flowsheet.entry_type, 'breakpoint')))
    .orderBy(...lastLoggedShowEntryOrderBy())
    .limit(1);
  const lastBreakpoint = rows[0];
  if (lastBreakpoint?.radio_hour) return lastBreakpoint.radio_hour;
  if (lastBreakpoint?.add_time) return nearestStationHour(lastBreakpoint.add_time);
  return show.start_time;
};

/**
 * How many markers one fill may emit before it is worth a Sentry warning.
 * Three means the show went two full hours with nothing logged; at that point
 * the catch-up is describing an absence, not a busy DJ. Well below
 * `MAX_AUTO_BREAKPOINTS` on purpose — a clamped fill is the loudest case, not
 * the only one worth seeing.
 */
const LONG_CATCH_UP_WARN_THRESHOLD = 3;

/**
 * Inserts any top-of-hour breakpoints the show missed between its last
 * marker and now (bounded by `generateMissingBreakpoints`'s cap), in
 * ascending hour order. Intended to run once per `POST /flowsheet`, ahead of
 * the caller's own entry, so a DJ signing on mid-hour still gets the hour
 * markers they missed without having to remember to add them by hand.
 *
 * Best-effort by construction, and the caller depends on that: an hour marker
 * is an annotation on the show, not a precondition for recording a play, so a
 * DB blip here degrades to a missing marker rather than a DJ who cannot log
 * their track. Same asymmetric-fallback disposition as the LML-timeout degrade
 * (BS#873) and the library-linkage degrade (BS#1680). Nothing is lost by
 * swallowing: the whole fill is one statement, so a failure writes nothing and
 * the next add recomputes the same range from the same watermark.
 *
 * ONE multi-row INSERT rather than a loop over `addTrack`, with `play_order`
 * taken from a single `nextPlayOrder` and walked — the shape
 * `jobs/flowsheet-etl`, `jobs/flowsheet-april-gap-import` and
 * `jobs/flowsheet-show-split` already use for bulk flowsheet writes. Latency is
 * not the reason (even a capped fill is ~250 ms against a 35 s budget): each
 * INSERT statement fires `touch_flowsheet_watermark` (migration 0084), an
 * AFTER-STATEMENT trigger that takes an exclusive lock on the single
 * `flowsheet_watermark` row EVERY flowsheet write in the fleet contends on. A
 * 25-statement burst would take that global lock 25 times inside one DJ's
 * request, and the trigger's `+ interval '1 second'` floor would push
 * `last_modified_at` — the `Last-Modified` every iOS/dj-site poller conditions
 * on — some 24 seconds into the future. One statement, one fire, no drift.
 * (`cdc_flowsheet` is FOR EACH ROW, so the CDC fan-out is unchanged either way.)
 *
 * A long catch-up is reported at warning level. One or two markers is the
 * ordinary case — a DJ who went a while between logs. Three or more means the
 * show went two hours without a single entry, which in practice means either a
 * show left open and silent or a watermark that was clamped outright
 * (`generated === MAX_AUTO_BREAKPOINTS`). Both are the 2026-05-19 shape
 * (WXYC/tubafrenzy#552), and what that incident most lacked was anyone
 * noticing before a DJ complained.
 *
 * Deliberately the ONLY writer that fills. `startShow`, `endShow`,
 * `createJoinNotification` and `createLeaveNotification` all insert into
 * `flowsheet` without calling this, and the tubafrenzy webhook and the
 * `jobs/flowsheet-*` importers must never call it — they mirror or reconstruct
 * rows that already carry their own markers, so filling there would double-mark
 * history. The consequence to know: a show that ran past the hour and then
 * signed off never gets that final marker, because no add follows. That falls
 * out of the "on add" decision in #2516, not from an oversight here.
 *
 * `callerMarksCurrentHour` is set when the request this runs ahead of is
 * ITSELF adding a breakpoint. dj-site's control posts `{ message, entry_type }`
 * with no `radio_hour`, and its duplicate guard only consults the client's
 * polled copy of the flowsheet — so at 7:05 PM with the last marker at 6:00 PM
 * the server would generate its own "7:00 PM Breakpoint" and then write the
 * DJ's identical one, two rows from one click. With the flag set the fill stops
 * below the hour the caller is claiming (`nearestStationHour(now)`, the same
 * rounding dj-site labelled the row with) instead of skipping entirely, so a DJ
 * marking 9:00 PM at 8:40 still gets the 8:00 PM hour they missed.
 *
 * `now` defaults to the real clock. `addEntry` passes its own `new Date()`
 * rather than letting it default, and must keep doing so (BS#2567): it stamps
 * the caller's `radio_hour` from the same instant, and two separate reads a DB
 * round-trip apart can land either side of :30 and round to different hours —
 * the fill stopping below 6:00 PM while the caller's row claims 7:00 PM leaves
 * the 6:00 PM marker unwritten by either. Whoever passes it, the instant is
 * always read from the server's own clock; a client-supplied hour is the
 * #2516 defect and never reaches here.
 *
 * Resolves to the number of marker rows the INSERT landed, so `addEntry` can
 * push a live-fs `refetch` when the fill wrote markers the CDC bridges never
 * broadcast (BS#2621). The swallow-failures contract above is unchanged: the
 * catch path resolves 0 — a failed fill wrote nothing for clients to fetch —
 * and callers still must not treat the fill as a precondition.
 *
 * `trx` runs the fill inside the caller's transaction (BS#2701), on a savepoint: a failed statement aborts the
 * transaction it runs in even when the error is caught, and would take the DJ's entry down with it. The count is then
 * of markers that commit only if that transaction does.
 */
export const fillMissingHourlyBreakpoints = async (
  show: Show,
  dj_name: string | null,
  {
    now = new Date(),
    callerMarksCurrentHour = false,
    trx,
  }: { now?: Date; callerMarksCurrentHour?: boolean; trx?: Pick<typeof db, 'transaction'> } = {}
): Promise<number> => {
  const fill = async (executor: Pick<typeof db, 'select' | 'insert'>): Promise<number> => {
    const watermark = await getBreakpointWatermark(show, executor);
    const ceiling = callerMarksCurrentHour ? new Date(nearestStationHour(now).getTime() - 1) : now;
    const missing = generateMissingBreakpoints(watermark, ceiling);

    if (missing.length >= LONG_CATCH_UP_WARN_THRESHOLD) {
      getErrorReporter().captureMessage('Hourly breakpoint fill ran an unusually long catch-up', {
        level: 'warning',
        tags: { subsystem: 'auto-hour-breakpoints' },
        extra: {
          show_id: show.id,
          watermark: watermark.toISOString(),
          generated: missing.length,
          clamped: missing.length === MAX_AUTO_BREAKPOINTS,
        },
      });
    }

    if (missing.length === 0) return 0;

    // `play_order` collides freely within a show by design (no per-show UNIQUE
    // — see schema.ts), and reads tie-break on `flowsheet.id`, so walking one
    // base is no more collision-prone than re-reading MAX per row would be.
    const basePlayOrder = await nextPlayOrder(show.id, executor);
    // BS#2569: the watermark is re-derived per request, so a *stale* one is
    // impossible but a *concurrent* one is not -- two requests on the same
    // show can both read the last breakpoint before either has inserted, and
    // both then generate the same hour. Against the partial unique index on
    // (show_id, radio_hour) the loser's INSERT raises, and while the catch
    // below would swallow it, that discards the whole batch: the markers that
    // did NOT collide are lost with it, and the show keeps the hole this fill
    // exists to close. Per-row conflict tolerance is the correct outcome
    // instead -- the other request already wrote that marker.
    //
    // The count is what RETURNING hands back, not `missing.length`: the
    // caller broadcasts a refetch for "the markers the fill committed"
    // (BS#2621), and a row dropped by the conflict was not committed.
    const inserted = await executor
      .insert(flowsheet)
      .values(
        missing.map(({ radio_hour, message }, index) => ({
          artist_name: '',
          album_title: '',
          track_title: '',
          entry_type: 'breakpoint' as const,
          message,
          radio_hour,
          show_id: show.id,
          dj_name,
          play_order: basePlayOrder + index,
        }))
      )
      .onConflictDoNothing()
      .returning({ id: flowsheet.id });
    return inserted.length;
  };

  try {
    return trx ? await trx.transaction(fill) : await fill(db);
  } catch (err) {
    getErrorReporter().captureException(err, {
      tags: { subsystem: 'auto-hour-breakpoints' },
      extra: { show_id: show.id },
    });
    return 0;
  }
};

function withArtistName<T extends PgSelectQueryBuilder>(qb: T, artist_name: string | null | undefined) {
  if (artist_name) {
    return qb.where(eq(library_artist_view.artist_name, artist_name));
  }
  return qb;
}

function withAlbumTitle<T extends PgSelectQueryBuilder>(qb: T, album_title: string | null | undefined) {
  if (album_title) {
    return qb.where(eq(library_artist_view.album_title, album_title));
  }
  return qb;
}

function withLabel<T extends PgSelectQueryBuilder>(qb: T, label: string | null | undefined) {
  if (label) {
    return qb.where(eq(library_artist_view.label, label));
  }
  return qb;
}

// Schema-qualified `text_match_key(text)` (migration 0191, BS#3064), derived from `WXYC_SCHEMA_NAME` the same
// way `FOLD_ARTIST_NAME_FN` in utils/sql-like.ts is so the per-worker test schema resolves.
const TEXT_MATCH_SCHEMA = (process.env.WXYC_SCHEMA_NAME || 'wxyc_schema').replace(/"/g, '""');
export const TEXT_MATCH_KEY_FN = sql.raw(`"${TEXT_MATCH_SCHEMA}"."text_match_key"`);
const TEXT_MATCH_CANDIDATE_LIMIT = 10;
const CLEARED_LINK = { linkage_source: null, linkage_confidence: null, linked_at: null } as const;

export type TextMatchLookupOptions = {
  executor?: Pick<typeof db, 'select'>;
  currentAlbumId?: number | null;
};

/**
 * Library rows whose album title and artist name both key (`text_match_key`) equal to the given text. Joins
 * `artists` rather than reading the nullable `library.artist_name`, and ignores `alternate_artist_name` and
 * `album_artist`, matching `scripts/direct-link-flowsheet.sql`. A symbols-only name keys to `''`, so both
 * legs are guarded `<> ''`.
 *
 * `options.executor` defaults to the pool `db`, which is right only for a caller outside a transaction: a caller
 * holding one must not borrow a second pool connection (BS#2474). It passes a savepoint
 * (`trx.transaction((sp) => ...)`), not the bare transaction handle: a failed query on the bare handle aborts the
 * transaction (25P02) even when the error is caught (BS#3065).
 * `options.currentAlbumId` sorts that row first, so the candidate cap can never truncate it out of a
 * keep-the-current-link check.
 */
export const buildLibraryReleasesByTextQuery = (
  artist_name: string,
  album_title: string,
  { executor = db, currentAlbumId = null }: TextMatchLookupOptions = {}
) => {
  const albumKey = sql`${TEXT_MATCH_KEY_FN}(${album_title}::text)`;
  const artistKey = sql`${TEXT_MATCH_KEY_FN}(${artist_name}::text)`;
  return executor
    .select({ id: library.id })
    .from(library)
    .innerJoin(artists, eq(artists.id, library.artist_id))
    .where(
      and(
        sql`${TEXT_MATCH_KEY_FN}(${library.album_title}) = ${albumKey}`,
        sql`${TEXT_MATCH_KEY_FN}(${artists.artist_name}) = ${artistKey}`,
        sql`${albumKey} <> ''`,
        sql`${artistKey} <> ''`
      )
    )
    .orderBy(...(currentAlbumId == null ? [] : [desc(sql`(${library.id} = ${currentAlbumId})`)]), library.id)
    .limit(TEXT_MATCH_CANDIDATE_LIMIT);
};

/**
 * Ids of the matching library rows: none, one, or several when the catalog is ambiguous. Throws on DB error. See
 * `buildLibraryReleasesByTextQuery` for `options`: a caller inside a transaction passes a savepoint, never the pool.
 */
export const findLibraryReleasesByText = async (
  artist_name: string,
  album_title: string,
  options?: TextMatchLookupOptions
): Promise<number[]> => (await buildLibraryReleasesByTextQuery(artist_name, album_title, options)).map((row) => row.id);

// Returns undefined when the UPDATE matches no row (entry deleted out from
// under the edit); the controller maps that to a 404 (PR #1532 review).
export const updateEntry = async (
  entry_id: number,
  entry: UpdateRequestBody,
  caller: ShowEditCaller | null
): Promise<FSEntry | undefined> => {
  // Defense in depth (BS#1099): construct the update object from named
  // fields so even if a future controller starts passing the raw body,
  // mass-assignment of internal columns (metadata_status, legacy_entry_id,
  // show_id, play_order, linkage_*, etc.) is blocked at this boundary too.
  const updateSet: UpdateRequestBody = {};
  if (entry.artist_name !== undefined) updateSet.artist_name = entry.artist_name;
  if (entry.album_title !== undefined) updateSet.album_title = entry.album_title;
  if (entry.track_title !== undefined) updateSet.track_title = entry.track_title;
  if (entry.track_position !== undefined) updateSet.track_position = entry.track_position;
  if (entry.record_label !== undefined) updateSet.record_label = entry.record_label;
  if (entry.label_id !== undefined) updateSet.label_id = entry.label_id;
  if (entry.album_id !== undefined) updateSet.album_id = entry.album_id;
  if (entry.rotation_id !== undefined) updateSet.rotation_id = entry.rotation_id;
  if (entry.request_flag !== undefined) updateSet.request_flag = entry.request_flag;
  if (entry.segue !== undefined) updateSet.segue = entry.segue;
  if (entry.message !== undefined) updateSet.message = entry.message;
  if (entry.spotlight_role !== undefined) {
    updateSet.spotlight_role = entry.spotlight_role;
  }
  if (entry.spotlight_name !== undefined) {
    updateSet.spotlight_name = entry.spotlight_name;
  }

  // Provenance stamps are server-side only, through this internally-typed set merged into the one
  // UPDATE; `UpdateRequestBody` must never carry linkage columns (BS#1099). The pre-read is FOR UPDATE
  // so two one-field PATCHes in flight each merge against the other's committed field (BS#3065).
  return db.transaction(async (trx) => {
    const [current] = await trx
      .select({
        show_id: flowsheet.show_id,
        entry_type: flowsheet.entry_type,
        artist_name: flowsheet.artist_name,
        album_title: flowsheet.album_title,
        record_label: flowsheet.record_label,
        album_id: flowsheet.album_id,
        linkage_source: flowsheet.linkage_source,
        spotlight_role: flowsheet.spotlight_role,
        spotlight_name: flowsheet.spotlight_name,
      })
      .from(flowsheet)
      .where(eq(flowsheet.id, entry_id))
      .for('update')
      .limit(1);
    if (!current) {
      return undefined;
    }
    await assertCallerMayWriteRow(trx, current, caller);

    // BS#3459: a spotlight is never a play, so the two row types do not share fields. Its `message` is always the
    // server's composition of the merged role and name; a client-sent one is dropped.
    if (current.entry_type === 'spotlight') {
      assertNoTrackFields(entry);
      updateSet.message = composeSpotlightMessage(
        updateSet.spotlight_role ?? current.spotlight_role!,
        updateSet.spotlight_name ?? current.spotlight_name!
      );
    } else if (updateSet.spotlight_role !== undefined || updateSet.spotlight_name !== undefined) {
      throw new WxycError('Bad Request, only a spotlight entry has spotlight_role or spotlight_name', 400);
    }

    let linkSet: PgUpdateSetSource<typeof flowsheet> = {};
    if (entry.album_id != null) {
      linkSet = { linkage_source: 'dj_bin_pick', linkage_confidence: null, linked_at: sql`now()` };
    } else if (entry.album_id === null) {
      linkSet = CLEARED_LINK;
    } else if (
      // Fires on a CHANGE, not on the patch carrying the field: editors resend unchanged artist/album on every save.
      ((entry.artist_name !== undefined && entry.artist_name !== current.artist_name) ||
        (entry.album_title !== undefined && entry.album_title !== current.album_title)) &&
      current.entry_type === 'track' &&
      (current.album_id == null || current.linkage_source === 'direct_text_match')
    ) {
      try {
        // On a savepoint of `trx`, not the pool and not bare `trx` (BS#3065). A bare `db` read here would borrow a
        // SECOND pool connection while this one sits reserved — the wedge case being every pool connection held
        // by an edit awaiting a pool read none of them can be granted (BS#2474; `addToRotation`'s identity-read
        // comment in library.service.ts has the mechanics). A failed read on bare `trx` would abort the
        // transaction (25P02) and take the UPDATE down with it; the savepoint rolls back alone.
        const ids = await trx.transaction((sp) =>
          findLibraryReleasesByText(
            (entry.artist_name !== undefined ? entry.artist_name : current.artist_name) ?? '',
            (entry.album_title !== undefined ? entry.album_title : current.album_title) ?? '',
            { executor: sp, currentAlbumId: current.album_id }
          )
        );
        if (ids.length === 1) {
          linkSet = {
            album_id: ids[0],
            linkage_source: 'direct_text_match',
            linkage_confidence: 1,
            linked_at: sql`now()`,
          };
        } else if (current.album_id == null || !ids.includes(current.album_id)) {
          linkSet = { album_id: null, ...CLEARED_LINK };
        }
      } catch (err) {
        // The text edit still applies and the link is left as it was; a failed lookup never fails the PATCH.
        getErrorReporter().captureException(err, {
          tags: { tool: 'flowsheet', subsystem: 'text-linkage' },
          extra: { entry_id },
        });
      }
    }

    // A `label_id` the patch does not name must not outlive the text it belongs to (BS#4008).
    const labelSet =
      entry.record_label !== undefined &&
      entry.label_id === undefined &&
      !keepsLabelLink(current.record_label, entry.record_label)
        ? { label_id: null }
        : {};

    const response = await trx
      .update(flowsheet)
      .set({ ...updateSet, ...labelSet, ...linkSet })
      .where(eq(flowsheet.id, entry_id))
      .returning();
    return response[0];
  });
};

export const startShow = async (
  dj_id: string,
  show_name?: string,
  specialty_id?: number,
  dj_name_override?: string
): Promise<Show> => {
  const dj_info = (await db.select().from(user).where(eq(user.id, dj_id)).limit(1))[0];

  if (!dj_info) {
    throw new WxycError(`DJ with id '${dj_id}' not found`, 404);
  }

  // BS#1295/BS#1321: per-show display-name override. The controller already
  // trimmed and length-checked; re-trim here as a defense-in-depth (the
  // service is also called directly from tests / future call sites that may
  // bypass the controller). Empty / whitespace-only override falls through
  // to the resolveDjDisplayName path — preserving today's behavior.
  //
  // BS#1321 redirects the persistence target from `shows.legacy_dj_name` to
  // a dedicated `shows.dj_name_override` column. `legacy_dj_name` is owned
  // by jobs/flowsheet-etl (it gets overwritten on every tubafrenzy upsert
  // tick — see job.ts line 346), so an override that lived there only
  // survived until the next sync window. The new column is
  // Backend-Service-only and is checked at the top of
  // `resolveDjNameForShow`'s precedence chain so every subsequent track
  // row reflects it for the rest of the show. See migration 0090 for the
  // full rationale.
  const trimmed_override = dj_name_override?.trim() ?? '';
  const effective_override = trimmed_override.length > 0 ? trimmed_override : null;

  const new_show = await db
    .insert(shows)
    .values({
      primary_dj_id: dj_id,
      specialty_id: specialty_id,
      show_name: show_name,
      dj_name_override: effective_override ?? undefined,
    })
    .returning();

  await db
    .insert(show_djs)
    .values({
      show_id: new_show[0].id,
      dj_id: dj_id,
    })
    .returning();

  // Override (when present) wins outright over the helper-resolved name.
  // When the override is absent, fall back to the centralized resolution
  // helper that handles `auth_user.dj_name`, the "Anonymous" literal, and
  // the `auth_user.name` fallback (WXYC/Backend-Service#1286, epic #1288).
  const display_dj_name = effective_override ?? resolveDjDisplayName(dj_info.djName ?? null);
  const now = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
  // Asymmetric fallback (epic #1288): when the DJ name is unresolvable we
  // still want a marker row so consumers know the show began. The wording
  // degrades from "Start of Show: <name> joined the set at ${time}" to a
  // bare "Start of show: ${time}".
  // BS#2846: flowsheet.message is varchar(250) but the override may be up to
  // 255 code points, so cut the name (by code point) until the whole marker
  // fits. The suffix stays intact; the full name lives on dj_name and
  // shows.dj_name_override.
  const marker_prefix = 'Start of Show: ';
  const marker_suffix = ` joined the set at ${now}`;
  const marker_name_budget = 250 - marker_prefix.length - marker_suffix.length;
  const message = display_dj_name
    ? `${marker_prefix}${Array.from(display_dj_name).slice(0, marker_name_budget).join('')}${marker_suffix}`
    : `Start of show: ${now}`;

  await db.insert(flowsheet).values({
    show_id: new_show[0].id,
    entry_type: 'show_start',
    dj_name: display_dj_name,
    play_order: await nextPlayOrder(new_show[0].id),
    message,
  });

  return new_show[0];
};

/**
 * Adds a DJ to a show as a co-host. `joined` is true when a `show_djs` row was
 * inserted or reactivated (the membership change) and false for an
 * already-active retried press, which writes nothing. It deliberately tracks
 * the membership change, not whether a `dj_join` marker landed: a nameless DJ
 * gets no marker but is still newly live, and callers use `joined` to decide
 * whether to push a refetch.
 */
export const addDJToShow = async (dj_id: string, current_show: Show): Promise<{ show_dj: ShowDJ; joined: boolean }> => {
  let joined = false;
  let show_dj_instance = await db
    .select()
    .from(show_djs)
    .where(and(eq(show_djs.show_id, current_show.id), eq(show_djs.dj_id, dj_id)))
    .limit(1);

  if (!show_dj_instance || show_dj_instance.length === 0) {
    const new_instance = await db
      .insert(show_djs)
      .values({
        show_id: current_show.id,
        dj_id: dj_id,
      })
      .returning();

    show_dj_instance = new_instance;
    joined = true;

    // -- Add DJ Joined to Flowsheet --
    await createJoinNotification(dj_id, current_show.id);
    // --------------------------------
  } else if (show_dj_instance[0].active == false) {
    const new_instance = await db
      .update(show_djs)
      .set({ active: true })
      .where(and(eq(show_djs.show_id, current_show.id), eq(show_djs.dj_id, dj_id)))
      .returning();

    show_dj_instance = new_instance;
    joined = true;

    // -- Add DJ Joined to Flowsheet --
    await createJoinNotification(dj_id, current_show.id);
    // --------------------------------
  }

  return { show_dj: show_dj_instance[0], joined };
};

const createJoinNotification = async (id: string, show_id: number): Promise<FSEntry | null> => {
  const dj = (await db.select().from(user).where(eq(user.id, id)).limit(1))[0];

  const display_dj_name = resolveDjDisplayName(dj?.djName ?? null);

  // Asymmetric fallback (epic #1288): a nameless mid-show join is a degraded
  // state. The marker is suppressed rather than written — better logged than
  // rendered to the public on-air playlist — and a Sentry warning carries
  // dj_id + show_id so the cause is debuggable.
  if (!display_dj_name) {
    getErrorReporter().captureMessage('Suppressed dj_join marker: DJ display name unresolvable', {
      level: 'warning',
      tags: { tool: 'flowsheet', entry_type: 'dj_join' },
      extra: { dj_id: id, show_id },
    });
    return null;
  }

  const notification = await db
    .insert(flowsheet)
    .values({
      show_id: show_id,
      entry_type: 'dj_join',
      dj_name: display_dj_name,
      play_order: await nextPlayOrder(show_id),
      message: `${display_dj_name} joined the set!`,
    })
    .returning();

  return notification[0];
};

export const endShow = async (currentShow: Show, endedAt: Date = new Date()): Promise<Show> => {
  //Add leave notification for all remaining guest djs;
  //Update their active state and set show end time.
  //
  // `endedAt` is one instant for the `end_time` column, the `show_end`
  // marker's `add_time`, its rendered message, and every co-host `dj_leave`
  // marker — so a closed show cannot disagree with its own markers about when
  // it ended.
  //
  // It is a parameter because "the show ended" and "right now" are the same
  // instant only on the live sign-off path. `POST /flowsheet/shows/:id/force-end`
  // (BS#2235) closes shows that stopped broadcasting long ago — production's open
  // backlog reaches back to 2006 — and stamping `now()` on one of those is not a
  // cosmetic inaccuracy. Two public reads consume these timestamps:
  //
  //   1. `getShowsInTimeWindow` (backing `GET /flowsheet/range`, which
  //      archive.wxyc.org reads) admits a closed show when
  //      `start_time < windowEnd AND end_time > windowStart`. A show stamped
  //      `start_time = 2006, end_time = now` satisfies that for EVERY day in
  //      between, so closing the backlog would inject bogus multi-decade shows
  //      into every archive page.
  //   2. `getEntriesByPage` orders globally by `add_time DESC, id DESC` and
  //      serves both `GET /flowsheet` page 0 and `GET /flowsheet/latest`. A
  //      `show_end` marker written with `add_time = now()` for a 2006 show
  //      becomes the newest entry on the public flowsheet.
  //
  // The operator path passes the instant the show actually stopped, derived
  // from its last logged entry (`resolveShowEndInstant`). The live path passes
  // nothing and keeps `new Date()` — byte-identical to the pre-BS#2235
  // behavior. Deriving it unconditionally here would be wrong: a DJ signing
  // off twenty minutes after their last logged track really did stay on the
  // air for those twenty minutes.

  // A NULL `primary_dj_id` no longer aborts the close (BS#2093, decided by
  // BS#2235). It used to `throw new Error('Primary DJ not found')`, which made
  // such a show permanently un-endable: `shows.primary_dj_id` is
  // `onDelete: 'set null'`, so deleting a DJ's account orphans every show they
  // ran, and the entire legacy ETL cohort (2,813 of production's 2,814 open
  // shows as of 2026-08-21) carries NULL here by construction — those shows
  // are exactly the ones the operator-close endpoint exists to reach.
  //
  // Nothing below actually needs the id: the `show_djs` deactivation already
  // skips only the primary (a NULL one matches no row, so every membership
  // deactivates and every co-host gets a leave marker, which is correct for an
  // ownerless show), and the `show_end` marker already has a degraded
  // no-name wording for an unresolvable DJ. `POST /flowsheet/end` cannot
  // observe the change: it reaches here only when `req.body.dj_id ===
  // currentShow.primary_dj_id`, and `dj_id` is cross-checked against
  // `req.auth.id`, so the primary is non-null on that path by construction.
  const primary_dj_id = currentShow.primary_dj_id;

  // Claim the show FIRST, before any other write.
  //
  // Two things follow from the ordering, both of which were broken when the
  // end_time UPDATE ran last (BS#1119 follow-up review):
  //
  //   1. `end_time IS NULL` makes this a compare-and-set. The controller's own
  //      `currentShow.end_time !== null` guard only rejects a second end after
  //      the first COMMITS; a double-click has both requests reading a live
  //      show, and without the CAS both wrote a `show_end` marker and both
  //      returned 200, so the mirror signed off tubafrenzy twice. The loser
  //      now gets an empty `.returning()` and the same 400 the controller
  //      raises — a non-2xx response, which the mirror middleware skips.
  //   2. Committing end_time before the marker closes the co-host write
  //      window. Writing the marker first left the show ACTIVE while the
  //      marker existed, so a racing `POST /flowsheet` passed the active-show
  //      check and landed after it — appearing in tubafrenzy after
  //      END_OF_SHOW, since tubafrenzy assigns SEQUENCE server-side. Ending
  //      the show first makes that add fail its own guard.
  const finalized = await db
    .update(shows)
    .set({ end_time: endedAt })
    .where(and(eq(shows.id, currentShow.id), isNull(shows.end_time)))
    .returning();

  const finalizedShow = finalized[0];
  if (!finalizedShow) {
    // Someone else ended this show between the controller's read and here.
    throw new WxycError('Bad Request: No active show session found.', 400);
  }

  const remaining_djs = await db
    .select()
    .from(show_djs)
    .where(and(eq(show_djs.show_id, currentShow.id), eq(show_djs.active, true)));

  // Outside the marker transaction, so that a failure there still leaves nobody
  // marked active on a show that has ended.
  for (const dj of remaining_djs as ShowDJ[]) {
    await db
      .update(show_djs)
      .set({ active: false })
      .where(and(eq(show_djs.show_id, currentShow.id), eq(show_djs.dj_id, dj.dj_id)));
  }

  // Resolved through the SHARED chain (`dj_name_override` -> the linked
  // account's handle -> `legacy_dj_name`), not the bare `auth_user.dj_name`
  // read this used to do. Two things that read fixed:
  //
  //   - A show carrying a `dj_name_override` (BS#1321) put the override on its
  //     `show_start` marker and on every track row, then reverted to
  //     `auth_user.dj_name` here — the one within-show inconsistency BS#1321
  //     set out to remove, left behind on the closing marker.
  //   - A show with a NULL `primary_dj_id` has no user row to read at all, so
  //     the old form resolved `null` for the ENTIRE legacy cohort (2,813 of
  //     production's 2,814 open shows on 2026-08-21) and wrote a nameless
  //     `End of show:` marker among sibling rows that do carry the handle.
  //
  // Still PII-safe by construction: `auth_user.name` is not an input to the
  // chain (see `resolveShowDjName`).
  const display_dj_name = await resolveDjNameForShow(currentShow);

  // All the closing markers in one transaction that holds the show row, which
  // `addEntryToNamedShow` and `changeOrder` also lock (BS#2701): they see every
  // marker or none, and so never mistake a co-host's `dj_leave` for an ordinary
  // entry or share a `play_order` with `show_end`. The claim above stays
  // outside: in here it would be invisible until the commit, and a plain
  // `POST /flowsheet` would pass its open-show check for that whole time.
  return db.transaction(async (trx) => {
    // Takes the row lock, and settles when the show ended. An add that held the
    // row just before the claim is later than an `endedAt` computed before it
    // committed, and must not sort after the sign-off. Rounded up to the
    // millisecond for the reason `resolveShowEndInstant` gives.
    const [locked] = await trx
      .update(shows)
      .set({
        end_time: sql`greatest(${shows.end_time}, (SELECT date_trunc('milliseconds', max(${flowsheet.add_time}) + interval '999 microseconds') FROM ${flowsheet} WHERE ${flowsheet.show_id} = ${currentShow.id}))`,
      })
      .where(eq(shows.id, currentShow.id))
      .returning();
    const closedShow = locked ?? finalizedShow;
    const closedAt = locked?.end_time ?? endedAt;

    // Sequential, not `Promise.all`: each marker reads `nextPlayOrder` before
    // inserting, so a fan-out gave every co-host the same value (BS#2236). A
    // plain add that passed its open-show check before the claim can still land
    // among these: its insert neither re-checks end_time nor takes the row.
    for (const dj of remaining_djs as ShowDJ[]) {
      if (dj.dj_id !== primary_dj_id) {
        await createLeaveNotification(dj.dj_id, currentShow.id, closedAt, trx);
      }
    }

    const closedAtLocal = closedAt.toLocaleString('en-US', { timeZone: 'America/New_York' });
    // Symmetric to startShow: keep the row, degrade the wording to bare
    // "End of show: ${time}" when the name is unresolvable (epic #1288).
    const message = display_dj_name
      ? `End of Show: ${display_dj_name} left the set at ${closedAtLocal}`
      : `End of show: ${closedAtLocal}`;

    await trx.insert(flowsheet).values({
      show_id: currentShow.id,
      entry_type: 'show_end',
      dj_name: display_dj_name,
      // Explicit, not the `defaultNow()`. See EndShowOptions: this column is the
      // public flowsheet's global sort key.
      add_time: closedAt,
      play_order: await nextPlayOrder(currentShow.id, trx),
      message,
    });

    // Return the row the UPDATE above wrote — never a re-read. The previous
    // `return (await getLatestShow())!` raced a concurrent POST /flowsheet/join:
    // a show N+1 created between the UPDATE and the re-read is what got
    // returned, and the mirror middleware then signed off the WRONG, still-live
    // show in tubafrenzy while show N's signoff was silently dropped (BS#1119
    // follow-up review).
    return closedShow;
  });
};

export const leaveShow = async (dj_id: string, currentShow: Show): Promise<ShowDJ> => {
  const update_result = (
    await db
      .update(show_djs)
      .set({ active: false })
      .where(and(eq(show_djs.show_id, currentShow.id), eq(show_djs.dj_id, dj_id)))
      .returning()
  )[0];

  // In case gaurds further up the line of logic fail
  if (update_result === undefined) {
    throw new WxycError('Bad Request: DJ not a member of show', 400);
  }

  // -- Add DJ Left to Flowsheet --
  await createLeaveNotification(dj_id, currentShow.id);
  // -------------------------------

  return update_result;
};

const createLeaveNotification = async (
  dj_id: string,
  show_id: number,
  addTime?: Date,
  executor: Pick<typeof db, 'select' | 'insert'> = db
): Promise<FSEntry | null> => {
  const dj = (await executor.select().from(user).where(eq(user.id, dj_id)).limit(1))[0];

  const display_dj_name = resolveDjDisplayName(dj?.djName ?? null);

  // Symmetric to createJoinNotification: suppress the row and log a Sentry
  // warning when the DJ name is unresolvable (epic #1288).
  if (!display_dj_name) {
    getErrorReporter().captureMessage('Suppressed dj_leave marker: DJ display name unresolvable', {
      level: 'warning',
      tags: { tool: 'flowsheet', entry_type: 'dj_leave' },
      extra: { dj_id, show_id },
    });
    return null;
  }

  const notification = await executor
    .insert(flowsheet)
    .values({
      show_id: show_id,
      entry_type: 'dj_leave',
      dj_name: display_dj_name,
      // Omitted on the live path so the `defaultNow()` applies, exactly as
      // before; supplied by `endShow`'s operator path so a co-host's leave
      // marker lands with the show it belongs to rather than at the top of
      // today's flowsheet (see EndShowOptions).
      ...(addTime ? { add_time: addTime } : {}),
      play_order: await nextPlayOrder(show_id, executor),
      message: `${display_dj_name} left the set!`,
    })
    .returning();

  return notification[0];
};

export const getNShows = async (
  numberOfShows: number = 1,
  page: number = 0,
  executor: Pick<typeof db, 'select'> = db
): Promise<Show[]> => {
  return await executor
    .select()
    .from(shows)
    .orderBy(desc(shows.id))
    .offset(page * numberOfShows)
    .limit(numberOfShows);
};

export const getLatestShow = async (executor: Pick<typeof db, 'select'> = db): Promise<Show | undefined> => {
  return (await getNShows(1, 0, executor))[0];
};

/**
 * Operator close for abandoned shows (BS#2235). Backs
 * `GET /flowsheet/open-shows`, the replacement for tubafrenzy's
 * `EndShowServlet` path, which retires 2026-09-07. It closes a show; what
 * "Resume a Show" also allowed, fixing a past show's entries, is the edit
 * window in `mayEditShow` (BS#2701).
 */

/** Fewer entries than this on a non-current open show reads as abandoned. */
export const LIKELY_ABANDONED_ENTRY_THRESHOLD = 4;

/** Default lookback for `GET /flowsheet/open-shows`, in hours (7 days). */
export const OPEN_SHOWS_DEFAULT_WINDOW_HOURS = 168;

/**
 * Hard ceiling on the caller-supplied lookback, in hours — 30 years.
 *
 * Sized to REACH the tail, not to fence it off. The first cut was 8,760 (one
 * year), which made `older_open_show_count` a number describing rows no legal
 * request could ever list: production's open shows start in 2006. A count an
 * operator cannot act on is worse than no count. The ceiling is kept only so
 * the parameter has a bound at all; what actually bounds the response is
 * `limit`, and the partial index on `(start_time) WHERE end_time IS NULL`
 * makes the widest scan cheap (2,814 qualifying rows of 72,736 on 2026-08-21).
 */
export const OPEN_SHOWS_MAX_WINDOW_HOURS = 262_800;

/** Rows returned per request when the caller does not say. */
export const OPEN_SHOWS_DEFAULT_LIMIT = 100;

/** Hard ceiling on `limit`. */
export const OPEN_SHOWS_MAX_LIMIT = 500;

export type OpenShow = {
  id: number;
  primary_dj_id: string | null;
  dj_name: string | null;
  show_name: string | null;
  start_time: Date;
  legacy_show_id: number | null;
  entry_count: number;
  /** True for the show every on-air read resolves to — `max(shows.id)`. */
  is_current: boolean;
  likely_abandoned: boolean;
  /** The show's own `shows.specialty_id`; null for a freeform show. */
  specialty_id: number | null;
  /** The program behind `specialty_id`, retired ones included so a manager can clear them. */
  specialty: SpecialtyShowRef | null;
};

export type OpenShowsResult = {
  shows: OpenShow[];
  /**
   * How many open shows the window holds in total, before `limit` truncates.
   * `shows.length < total_in_window` is the only way a caller can tell it is
   * looking at a partial answer — without it, a truncated page is
   * indistinguishable from a complete one.
   */
  total_in_window: number;
  /**
   * Open shows that started before the window. Reported as a count, never a
   * list — see `getOpenShows`.
   */
  older_open_show_count: number;
};

/**
 * The query behind `GET /flowsheet/open-shows`, exported so a unit test can
 * render its SQL without a live Postgres.
 *
 * ONE statement, one round trip — never the per-show count tubafrenzy's
 * unreachable `FixRadioShowListServlet` made by calling `getNumberOfEntries`
 * from inside its iteration. That is the invariant; the shape below is how it
 * is bought.
 *
 * **The page is truncated BEFORE anything joins to it.** The first cut wrote
 * this as a single `LEFT JOIN flowsheet … GROUP BY … LIMIT`, which reads
 * correctly and behaves badly at exactly the request this endpoint tells
 * operators to make. `LIMIT` after `GROUP BY` cannot push down: Postgres has
 * to build every group before it can sort by `(start_time, id)` and truncate.
 * At the widened window the docstring on `getOpenShows` recommends for
 * reaching the 2006 tail, that is all 2,814 open shows fanned out across
 * ~100k `flowsheet` rows — and since neither `flowsheet_show_id_idx` nor
 * `flowsheet_show_id_play_order_idx` carries `flowsheet.id`, `count(id)`
 * forces a heap fetch for every one of them, ~4% of a 1.7 GB table in random
 * order, on a `db.t3.micro` with a 5 s statement timeout — to then discard
 * 2,714 of the 2,814 groups. Limiting `shows` first bounds the work at
 * `limit` rows (≤ 500) regardless of how wide the window is opened.
 *
 * The count is then a correlated `count(*)` per page row. That is NOT the
 * legacy N+1: the legacy defect was N+1 *round trips*, and this is still one
 * statement. `count(*)` needs no column value, so each subquery is an
 * index-only scan of `flowsheet_show_id_idx` — no heap fetches at all, where
 * the grouped form paid one per joined row.
 *
 * `user` is LEFT JOINed so the shared `resolveShowDjName` chain runs in JS on
 * columns fetched once, rather than one `resolveDjNameForShow` query per show
 * — the same trade `getShowsInTimeWindow` (BS#2062) makes. `user.id` is
 * selected alongside `djName` because the chain distinguishes "no user row"
 * from "user row with an unusable djName". It joins against the already-
 * truncated page for the same reason the count does, and so does
 * `specialty_shows` (BS#3680): the page carries `shows.specialty_id`, the
 * catalog row is looked up after the `LIMIT`.
 */
export const buildOpenShowsQuery = (windowFloor: Date, limit: number = OPEN_SHOWS_DEFAULT_LIMIT) => {
  // Served end to end by `shows_open_start_time_idx` (migration 0154): the
  // partial predicate is the filter, and the indexed key is both the range
  // bound and the sort, so this is an index-only scan truncated at `limit`.
  //
  // Oldest first: the most-stale show is the one an operator came here to
  // close. `id` is a deterministic tie-break for the second-granularity
  // collisions the legacy ETL produces (see the 00:55:35/00:55:41 pairs in
  // production's open-show tail).
  const page = db
    .select({
      id: shows.id,
      primary_dj_id: shows.primary_dj_id,
      show_name: shows.show_name,
      start_time: shows.start_time,
      legacy_show_id: shows.legacy_show_id,
      dj_name_override: shows.dj_name_override,
      legacy_dj_name: shows.legacy_dj_name,
      specialty_id: shows.specialty_id,
    })
    .from(shows)
    .where(and(isNull(shows.end_time), gte(shows.start_time, windowFloor)))
    .orderBy(asc(shows.start_time), asc(shows.id))
    .limit(limit)
    .as('page');

  return (
    db
      .select({
        id: page.id,
        primary_dj_id: page.primary_dj_id,
        show_name: page.show_name,
        start_time: page.start_time,
        legacy_show_id: page.legacy_show_id,
        dj_name_override: page.dj_name_override,
        legacy_dj_name: page.legacy_dj_name,
        user_id: user.id,
        user_dj_name: user.djName,
        specialty_id: page.specialty_id,
        specialty: specialty_shows,
        entry_count: sql<number>`(SELECT count(*) FROM ${flowsheet} WHERE ${flowsheet.show_id} = ${page.id})::int`,
      })
      .from(page)
      .leftJoin(user, eq(user.id, page.primary_dj_id))
      .leftJoin(specialty_shows, eq(specialty_shows.id, page.specialty_id))
      // The subquery already emitted the page in order; re-stating it here is
      // what makes the ordering a property of THIS statement rather than of an
      // unordered-by-definition subquery the planner is free to reshuffle.
      .orderBy(asc(page.start_time), asc(page.id))
  );
};

/**
 * Every open show that started within `windowHours`, oldest first, plus a
 * count of the older ones.
 *
 * **Why there is a window at all.** The ticket's first cut was "every show
 * with `end_time IS NULL`". Measured against production on 2026-08-21 that is
 * 2,814 rows, of which exactly ONE started in the last 90 days: 2,813 are
 * legacy ETL imports whose `show_end` never arrived (`primary_dj_id IS NULL`
 * for all but one of them), stretching back to 2006. Oldest-first over the
 * unwindowed set therefore buries the one actionable show under two decades
 * of orphans — the same reasoning that made `countHistoricalOpenShows` in the
 * since-removed `jobs/legacy-mirror-reconcile` count-only rather than list
 * them (BS#2403). The tail is
 * reported as `older_open_show_count` so an operator can see it exists, and
 * reached by widening `window_hours` when they actually want it.
 *
 * The two counts and the `getLatestShow` pivot are separate statements. The
 * "one grouped query" constraint is about not re-introducing the per-show
 * entry-count N+1 — a scalar aggregate over the same indexed predicate is not
 * that, and all four run concurrently.
 */
export const getOpenShows = async (
  windowHours: number = OPEN_SHOWS_DEFAULT_WINDOW_HOURS,
  limit: number = OPEN_SHOWS_DEFAULT_LIMIT
): Promise<OpenShowsResult> => {
  const windowFloor = new Date(Date.now() - windowHours * 60 * 60 * 1000);

  const [rows, counts, latestShow] = await Promise.all([
    buildOpenShowsQuery(windowFloor, limit),
    // Both sides of the window in one pass over `shows_open_start_time_idx`.
    // The `gte`/`lt` operators are embedded rather than the bare `windowFloor`
    // so the column-aware timestamptz encoder still applies — interpolating the
    // Date directly hits the postgres-js serializer trap documented on
    // `getShowsInTimeWindow`.
    db
      .select({
        in_window: sql<number>`count(*) FILTER (WHERE ${gte(shows.start_time, windowFloor)})::int`,
        older: sql<number>`count(*) FILTER (WHERE ${lt(shows.start_time, windowFloor)})::int`,
      })
      .from(shows)
      .where(isNull(shows.end_time)),
    getLatestShow(),
  ]);

  const latestShowId = latestShow?.id ?? null;

  // `is_current` is NOT a bare `id === max(shows.id)` test, and the difference
  // is the whole cohort this endpoint serves. `jobs/legacy-mirror-reconcile`
  // paid for this correction first (BS#2068, before BS#2403 removed it): a show whose `show_end`
  // webhook delivery was lost keeps its marker, never gets `end_time` stamped,
  // and — until someone else goes live — holds `max(shows.id)`. Under the bare
  // test it reports `is_current: true`, which suppresses `likely_abandoned`
  // and makes `force-end` demand `?force=true` for precisely the show the
  // nightly detector flagged as needing to be closed.
  //
  // `isLatestEntryShowEnd` is the same terminal-marker signal the reconcile
  // job's `newestEntryType = 'show_end'` arm reads. Its docstring warns it is
  // not self-safe without an `end_time` guard; every row here comes from a
  // predicate that already required `end_time IS NULL`.
  //
  // At most ONE extra query, and only when the newest show is on this page —
  // `is_current` can be true for exactly one row by construction.
  const latestOnPage = latestShowId !== null && rows.some((row) => row.id === latestShowId);
  const currentShowId = latestOnPage && !(await isLatestEntryShowEnd(latestShowId!)) ? latestShowId : null;

  return {
    shows: rows.map((row) => {
      const is_current = currentShowId !== null && row.id === currentShowId;
      return {
        id: row.id,
        primary_dj_id: row.primary_dj_id ?? null,
        dj_name: resolveShowDjName({
          dj_name_override: row.dj_name_override ?? null,
          legacy_dj_name: row.legacy_dj_name ?? null,
          primary_dj_id: row.primary_dj_id ?? null,
          user: row.user_id == null ? null : { djName: row.user_dj_name ?? null },
        }),
        show_name: row.show_name ?? null,
        start_time: row.start_time,
        legacy_show_id: row.legacy_show_id ?? null,
        entry_count: row.entry_count,
        is_current,
        likely_abandoned: !is_current && row.entry_count < LIKELY_ABANDONED_ENTRY_THRESHOLD,
        specialty_id: row.specialty_id ?? null,
        specialty: toSpecialtyShowRef(row.specialty),
      };
    }),
    total_in_window: counts[0]?.in_window ?? 0,
    older_open_show_count: counts[0]?.older ?? 0,
  };
};

/**
 * When a show actually stopped broadcasting: its latest flowsheet `add_time`,
 * floored at `start_time`, falling back to `start_time` when it logged nothing.
 *
 * This is the instant `POST /flowsheet/shows/:id/force-end` hands `endShow`,
 * and the reason that parameter exists at all — see `endShow` for what `now()`
 * does to `GET /flowsheet/range` and to the public flowsheet's global sort
 * when the show being closed is from 2006.
 *
 * `MAX(add_time)`, deliberately NOT `lastLoggedShowEntryOrderBy`'s "add_time of
 * the highest-id row". The two answer different questions and this one wants
 * AIRTIME: `flowsheet.id` is insertion order, so a backfilled or gap-imported
 * row (BS#2118, BS#2119) holds the highest id while carrying the `add_time` of
 * whenever it really aired. The control-flow gates that ask "is this show's
 * last row the sign-off marker?" correctly use insertion order; "when did this
 * stop" is the display-surface question BS#2132/#2133 moved to airtime.
 *
 * Floored at `start_time` because a closed show with `end_time < start_time` is
 * an interval that cannot overlap anything, which would make it invisible to
 * `getShowsInTimeWindow` on the very day it aired. Legacy rows carrying an
 * `add_time` earlier than their show's `start_time` are not hypothetical — the
 * webhook derives `add_time` from tubafrenzy's `startTime` when that parses
 * (BS#2143), against a `shows.start_time` the ETL set separately.
 *
 * PRECISION: rounded UP to the next whole millisecond, never truncated
 * (BS#3807). `add_time` and `start_time` are `timestamptz` and keep
 * microseconds; a JavaScript `Date` keeps milliseconds. Read straight into a
 * `Date`, `max(add_time)` lost its sub-millisecond part, so `endShow` stamped
 * the `show_end` marker and every co-host `dj_leave` up to 999 µs BELOW the
 * entry they were meant to tie with, and `getEntriesByPage`'s
 * `add_time DESC, id DESC` order put the show's last song after its sign-off
 * (160 of 848 sign-offs in the 90 days to 2026-11-14). Rounding up keeps the
 * result representable as a `Date` and puts the markers strictly above the last
 * entry. It also keeps the force-end `ended_at` floor honest: the floor is this
 * instant, so an operator can type it exactly, and the truncated instant below
 * the last entry is refused.
 *
 * So the rounding and the floor are both done in SQL, on the stored values: the
 * `Show` passed in has already been through a `Date`, so its `start_time` is
 * truncated too. `extract(epoch ...)` is `numeric` (exact) on PostgreSQL 14+,
 * and `greatest` ignores the NULL `max` of a show with no entries.
 */
export const resolveShowEndInstant = async (show: Show): Promise<Date> => {
  const stored = sql`greatest(max(${flowsheet.add_time}), (select ${shows.start_time} from ${shows} where ${shows.id} = ${show.id}))`;
  const rows = await db
    .select({ endMs: sql<string | null>`ceil(extract(epoch from ${stored}) * 1000)::bigint` })
    .from(flowsheet)
    .where(eq(flowsheet.show_id, show.id));

  // "No entries at all" and "last entry predates start_time" have the same
  // answer, which `greatest` already gives. The JS floor only matters if the
  // show row cannot be read back, where the caller's `start_time` is all there is.
  const startedAt = new Date(show.start_time);
  const endMs = rows[0]?.endMs;
  const latest = endMs === null || endMs === undefined ? startedAt : new Date(Number(endMs));

  return latest.getTime() > startedAt.getTime() ? latest : startedAt;
};

/** One show by primary key, for the operator-close path's existence check. */
export const getShowById = async (show_id: number): Promise<Show | undefined> => {
  return (await db.select().from(shows).where(eq(shows.id, show_id)).limit(1))[0];
};

/**
 * True when the most-recently-INSERTED flowsheet entry belonging to `showId`
 * is a `show_end` marker.
 *
 * Belt-and-braces guard for `joinShow` (BS#1861 option (b)). The tubafrenzy
 * webhook's stub-show flow can leave `shows.end_time` NULL for a window
 * after a legacy sign-off (`resolveShow`'s "Create a stub show" comment in
 * apps/backend/routes/internal.route.ts) — the webhook now also sets
 * `end_time` at write time as a fast-path (BS#1861 option (a)), but this is
 * a second, independent signal: a show whose last entry is `show_end` is
 * closed regardless of what `end_time` currently holds, so `joinShow` can
 * still route a go-live in that window to a new show even if the fast-path
 * write above raced or was somehow missed.
 *
 * Ordered by `id DESC` (insertion order), not `play_order DESC` —
 * `changeOrder` can renumber `play_order` for track reordering within a
 * show, but marker rows are never reordered.
 *
 * ITS OWN PREMISE IS FALSE FOR A HISTORICALLY-INSERTED SHOW — `id DESC` is
 * insertion order, NOT airtime order, so this is not a general "newest entry
 * in this show" query (BS#2118 site 5). A historical insert (backfill, gap
 * import, repair) into an ALREADY-CLOSED show receives an id higher than
 * that show's real terminal `show_end` marker, so this then answers `false`
 * for a show that is, in fact, closed. #2119's April gap-import cohort is
 * exactly this case: 403 rows land in 18 shows that already hold `show_end`
 * markers, and post-import this function would return `false` for all 18 if
 * it were ever called on them.
 *
 * It never is, and that — not caller intent — is what makes the cohort
 * inert. `joinShow` (`flowsheet.controller.ts`) only calls this function
 * inside its own `current_show.end_time === null &&` short-circuit, gating
 * on the SAME `end_time` fast-path this function's header comment describes
 * as independent of it; `current_show` itself comes from `getLatestShow` ->
 * `ORDER BY shows.id DESC LIMIT 1`, so `joinShow` always evaluates the
 * newest-by-insertion show, not a caller-chosen one. Measured 2026-08-12
 * (`plans/bs351-april-flowsheet-gap-import.md`): all 18 of #2119's affected
 * shows already carry a non-null `shows.end_time`, so `joinShow` never
 * reaches this function for any of them — the short-circuit short-circuits
 * before the stale answer would matter. Safety today lives entirely in that
 * caller-side `end_time` check, not in this function. A future caller of
 * `isLatestEntryShowEnd` without an equivalent `end_time` guard would be
 * exposed to the false-premise failure mode above; do not assume this
 * function is self-safe. For a general recency check on a row a historical
 * import could touch, order by `add_time` instead (see `getEntriesByPage`'s
 * comment for why `add_time` needs an explicit `id` tie-break too).
 *
 * A late entry (BS#2701) is such a historical insert, made in routine use: it takes the highest id of an ended show.
 * `insertLateEntry` therefore writes `end_time` in the same transaction when it was NULL, so the guard still holds.
 *
 * Callers: `joinShow`, `getOpenShows` and `forceEndShow`. Each guards on `end_time` being NULL, as does
 * `resolveShowEndedAt`, which reads the same row for the edit gates (BS#3455).
 */
export const isLatestEntryShowEnd = async (showId: number): Promise<boolean> =>
  (await lastLoggedEntry(showId))?.entry_type === 'show_end';

/** The row most recently INSERTED into a show. See `isLatestEntryShowEnd` for what that does and does not answer. */
const lastLoggedEntry = async (
  showId: number,
  executor: Pick<typeof db, 'select'> = db
): Promise<Pick<FSEntry, 'entry_type' | 'add_time'> | undefined> => {
  const [latest] = await executor
    .select({ entry_type: flowsheet.entry_type, add_time: flowsheet.add_time })
    .from(flowsheet)
    .where(eq(flowsheet.show_id, showId))
    // `id DESC` — see `lastLoggedShowEntryOrderBy` (@wxyc/database) for the
    // shared rationale this and its sibling (site 7 below) hold in one place.
    // A third site lived in jobs/legacy-mirror-reconcile until BS#2403.
    .orderBy(...lastLoggedShowEntryOrderBy())
    .limit(1);
  return latest;
};

/**
 * Opportunistic `shows.end_time` backfill for a show whose terminal flowsheet
 * entry is a `show_end` marker but whose `end_time` never got stamped
 * (BS#2065). Returns the number of rows closed (0 or 1).
 *
 * Why this exists: the tubafrenzy webhook's `show_end` fast-path
 * (`internal.route.ts`, BS#1861 option (a)) writes the marker row and
 * `shows.end_time` from one clock reading per delivery. Since WXYC/wiki#88
 * Phase 3 unscheduled `flowsheet-etl`, that write is the ONLY thing that ever
 * closes a webhook-originated show — a delivery lost to a tubafrenzy restart,
 * a 500, or a network blip leaves the marker present and the column NULL, and
 * nothing repairs it. `addEntry` and `leaveShow` gate on the column, so the
 * departed DJ's show reads as live until the next show starts.
 *
 * The `WHERE end_time IS NULL` guard is carried over verbatim from that
 * fast-path and is load-bearing for the same reason: a later delivery of the
 * same `show_end`, or the deliberate authoritative pass in the Phase 6a window
 * (#1543 item 3, which repairs `end_time` alongside `start_time` from the
 * final tubafrenzy dump), must never be overwritten by a worse value.
 *
 * The written value is the marker row's own `add_time`, re-read inside the
 * statement rather than passed in — so the column stays consistent with the
 * marker's timestamp exactly as the fast-path leaves it, and the marker-type
 * check is re-evaluated atomically with the write (no TOCTOU against the
 * caller's separate `isLatestEntryShowEnd` read).
 *
 * Complement, never a substitute, for `GET /flowsheet/open-shows` (BS#2235):
 * this only fires when someone next goes live, so a show nobody joins after
 * stays open until an operator looks. That endpoint is what remains of the
 * nightly BS#2065 detector in `jobs/legacy-mirror-reconcile`, removed with the
 * mirror in BS#2403 — same cohort, pulled on demand instead of pushed.
 *
 * BEST-EFFORT BY CONSTRUCTION. A DB error is reported to Sentry and swallowed,
 * returning 0. Its caller is `joinShow`, sitting between the BS#1861 option
 * (b) guard's read and the start-vs-join decision that guard drives: letting a
 * failed cosmetic backfill throw would 500 a go-live that (b) was about to
 * route correctly, turning the acute hazard (b) exists to prevent back on. The
 * detector still reports the show, so nothing is lost by failing quietly here.
 */
export const closeShowFromTerminalShowEndMarker = async (showId: number): Promise<number> => {
  // Last row LOGGED for this show — `id DESC`, in lockstep with
  // `isLatestEntryShowEnd` above (BS#2118 sites 5 and 7). The shared
  // rationale for the key, and what accepting it exposes, lives once in
  // `lastLoggedShowEntryOrderBy` (@wxyc/database) rather than in four
  // near-identical copies.
  //
  // THE LOCKSTEP IS LOAD-BEARING HERE SPECIFICALLY. This statement re-reads
  // the marker-type check atomically with its own write precisely so there is
  // no TOCTOU against the caller's separate `isLatestEntryShowEnd` read (see
  // the header above), and that guarantee holds only while both sides sort by
  // the same key. Change one and you must change the other in the same
  // commit — which is what the shared helper now makes hard to get wrong.
  const newestAddTime = sql`(SELECT ${flowsheet.add_time} FROM ${flowsheet}
      WHERE ${flowsheet.show_id} = ${showId} ORDER BY ${lastLoggedShowEntryOrderBySql()} LIMIT 1)`;
  const newestEntryType = sql`(SELECT ${flowsheet.entry_type} FROM ${flowsheet}
      WHERE ${flowsheet.show_id} = ${showId} ORDER BY ${lastLoggedShowEntryOrderBySql()} LIMIT 1)`;

  try {
    const closed = await db
      .update(shows)
      .set({ end_time: newestAddTime })
      .where(and(eq(shows.id, showId), isNull(shows.end_time), sql`${newestEntryType} = 'show_end'`))
      .returning({ id: shows.id });

    return closed.length;
  } catch (err) {
    getErrorReporter().captureException(err, {
      tags: { subsystem: 'close-show-from-show-end-marker' },
      extra: { show_id: showId },
    });
    return 0;
  }
};

// `isDjAlreadyActiveOnShow(show, dj_id)` — "the primary DJ OR a co-host whose
// `show_djs.active` is true" — was removed by BS#2405 along with its last
// caller. It was `joinShow`'s branch (c) guard (BS#1861 option (c)), and its
// one-word-too-wide answer WAS the bug: because branch (c) returned 200 before
// reaching the intent contract, every active co-host was permanently unable to
// end a show or start their own (2026-09-08, show 1951325, 1h44m). Branch (c)
// now compares `dj_id === current_show.primary_dj_id` inline. Deleted rather
// than left dead so nothing offers a ready-made, tested answer to a question
// the routing must not ask: `addDJToShow` is already idempotent for an active
// co-host, so ownership is the only case that ever needed an explicit check.

/**
 * Display name shown on air for a live show whose DJ we cannot name — an
 * anonymous human at the controls. The most common cause is a tubafrenzy
 * sign-on with a blank `djHandle`, which leaves `shows.legacy_dj_name` null:
 * a human is genuinely live, we just don't have their handle. We surface the
 * station brand rather than lie about automation. See `getOnAirDJName`.
 */
export const ANONYMOUS_ON_AIR_NAME = 'WXYC';

/**
 * The display name of an active `show_djs` member of `showId`, or null when the
 * show has no account members with a resolvable handle.
 *
 * Ordered by `auth_user.id` purely for determinism — `show_djs` carries no join
 * timestamp and no serial id, so there is no "who arrived first" to read
 * (BS#2237). With no `primary_dj_id` to prefer, any stable order beats a
 * plan-dependent one.
 *
 * The comparison is a plain relational one, NOT `localeCompare`: the sort's
 * only job is to be the same on every host, and `localeCompare` without an
 * explicit locale is collation-dependent, so it would make the banner's choice
 * of DJ depend on the container's ICU data — the one property this sort exists
 * to guarantee.
 *
 * Scoped to the LIVE on-air read. Deliberately not folded into
 * `resolveDjNameForShow`, which also feeds the archive and the write path:
 * changing the shared chain would rewrite the names on historical shows.
 */
const activeMemberOnAirName = async (showId: number): Promise<string | null> => {
  const members = await getDJsInShow(showId, true);
  const named = members
    .map((m) => ({ id: String(m.id), name: resolveDjDisplayName((m.djName as string | null | undefined) ?? null) }))
    .filter((m): m is { id: string; name: string } => !!m.name && m.name.trim().length > 0)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return named[0]?.name ?? null;
};

/** The open show as `on_air` reports it: public handle, show id and title, and the program the DJ signed on as. */
export type OnAirShow = {
  dj_name: string;
  show_id: number;
  show_name: string | null;
  specialty: SpecialtyShowRef | null;
  /** What the request line is for (BS#3471); absent when computing it failed. */
  request_line?: { mode: RequestMode; source: RequestModeSource };
  /** The newest spotlight row of the open show, `null` when it has none; absent while the flag is off or the read failed. */
  spotlight?: Record<string, unknown> | null;
};

/**
 * Resolve the open show as `on_air` reports it (display name, show id, title and
 * specialty), or `null` when the station is on automation.
 *
 * Backs the `on_air` field on the default paginated GET /flowsheet response.
 * A show is "on air" when the latest show (`MAX(shows.id)`) has no `end_time`;
 * its display name comes from `resolveDjNameForShow`, the same precedence chain
 * (`dj_name_override` → primary DJ's `user.djName` → `legacy_dj_name`) used to
 * denormalize DJ names onto flowsheet rows.
 *
 * The invariant callers rely on: **an open show is a human on air, so it always
 * returns a non-null name; `null` is reserved exclusively for automation (no
 * open show).** When the open show has no resolvable name — an anonymous human,
 * e.g. a tubafrenzy sign-on with a blank `djHandle` — this returns
 * `ANONYMOUS_ON_AIR_NAME` ("WXYC") rather than `null`. Downstream, a name
 * renders the banner and `null` renders "AUTO DJ"; collapsing the anonymous
 * case to `null` was the "AUTO DJ while a human DJ is live" bug for handleless
 * sign-ons.
 *
 * Does NOT derive the name from the `show_djs` join table the way
 * `getDJsInCurrentShow`/`getOnAirStatusForDJ` do: tubafrenzy-mirrored shows have
 * no `show_djs` rows (the DJ has no Backend-Service account), so a join-table
 * read reports automation for essentially every legacy live show — the same
 * class of bug. `legacy_dj_name` is the authoritative identity for those shows,
 * and `resolveDjNameForShow` already reads it.
 *
 * It does consult the join table in ONE narrow case (BS#2233): a show with no
 * override and no `primary_dj_id`, where the chain would otherwise fall through
 * to `legacy_dj_name` even though `show_djs` holds an active account member.
 * See the comment at the branch. That is a preference between two identities
 * this function already had access to, not a return to deriving from the join
 * table — a show with no account rows still resolves exactly as before.
 *
 * Known limitation (inherited from the `getLatestShow`-based on-air endpoints):
 * legacy/tubafrenzy shows are created open (`end_time: null`) and closed later by
 * the ETL. Between a legacy show actually ending and the ETL stamping `end_time`,
 * this reports that show as live — i.e. `on_air` can name a just-departed DJ (or
 * "WXYC") during real automation. That is the lesser evil versus the
 * false-"Auto DJ" bug, and it is the practical limit of the "`null` means
 * automation" guarantee.
 *
 * @returns the {@link OnAirShow}: `dj_name` is a resolved DJ handle, or
 *   `ANONYMOUS_ON_AIR_NAME` when the open show has no resolvable name — or
 *   `null` only when no show is open (automation).
 */
export const getOnAir = async (): Promise<OnAirShow | null> => {
  // One read: the latest show with its catalog row LEFT JOINed, so the program
  // comes from the show's own `specialty_id`, never from the catalog's slots.
  const latest = (
    await db
      .select({ show: shows, specialty: specialty_shows })
      .from(shows)
      .leftJoin(specialty_shows, eq(specialty_shows.id, shows.specialty_id))
      .orderBy(desc(shows.id))
      .limit(1)
  )[0];
  const latest_show = latest?.show;
  if (!latest_show || latest_show.end_time !== null) {
    return null;
  }

  // The one place this read departs from the shared chain (BS#2233).
  //
  // With no override and no `primary_dj_id`, `resolveDjNameForShow`
  // short-circuits to `shows.legacy_dj_name` — the handle of whoever tubafrenzy
  // recorded when the show opened. That is the correct answer for a legacy show
  // with no Backend accounts on it (the DJ MONSTER case this function was
  // written for), and the wrong one the moment a real account joins that show:
  // `show_djs` then holds someone who is demonstrably at the controls, while
  // the banner keeps naming a DJ who may have left hours ago. `djs-on-air`
  // already prefers account rows for exactly this reason (`getOnAirDJs`), so
  // before this the two on-air endpoints disagreed on precisely the shows where
  // the answer mattered.
  //
  // Only consulted in that short-circuit: an override is operator-supplied and
  // outranks everything, and a linked primary DJ is a real answer from the
  // chain. So a BS-native show pays no extra query.
  const hasOverride = showDjNameOverride((latest_show.dj_name_override as string | null | undefined) ?? null) !== null;
  const memberName =
    !hasOverride && (latest_show.primary_dj_id as string | null | undefined) == null
      ? await activeMemberOnAirName(latest_show.id)
      : null;

  const resolved = memberName ?? (await resolveDjNameForShow(latest_show))?.trim();
  // BS#3460: the newest spotlight of this show, read once here for both `spotlight` and the request line's third input
  // (BS#3472). Best-effort: a failed read drops the key and the rule, never the banner; the key stays out while the flag is off.
  let spotlight: OnAirShow['spotlight'];
  let spotlightRole: SpotlightRole | null = null;
  if (flowsheetSpotlightConfig.getConfig().enabled) {
    try {
      const [row] = await db
        .select({
          id: flowsheet.id,
          show_id: flowsheet.show_id,
          play_order: flowsheet.play_order,
          add_time: flowsheet.add_time,
          entry_type: flowsheet.entry_type,
          spotlight_role: flowsheet.spotlight_role,
          spotlight_name: flowsheet.spotlight_name,
          message: flowsheet.message,
        })
        .from(flowsheet)
        .where(and(eq(flowsheet.show_id, latest_show.id), eq(flowsheet.entry_type, 'spotlight')))
        .orderBy(desc(flowsheet.add_time), desc(flowsheet.id))
        .limit(1);
      spotlight = row ? toV2SpotlightEntry(row) : null;
      spotlightRole = row?.spotlight_role ?? null;
    } catch (error) {
      getErrorReporter().captureException(error);
    }
  }
  // Best-effort like `on_air` itself: a failure drops `request_line`, never the banner.
  let request_line: OnAirShow['request_line'];
  try {
    request_line = effectiveRequestMode(latest_show, latest.specialty, spotlightRole);
  } catch (error) {
    getErrorReporter().captureException(error);
  }
  return {
    dj_name: resolved && resolved.length > 0 ? resolved : ANONYMOUS_ON_AIR_NAME,
    show_id: latest_show.id,
    show_name: latest_show.show_name ?? null,
    specialty: toSpecialtyShowRef(latest.specialty),
    ...(request_line && { request_line }),
    ...(spotlight !== undefined && { spotlight }),
  };
};

/** `getOnAir`'s display name alone: a handle (or `ANONYMOUS_ON_AIR_NAME`) while a show is open, `null` on automation. */
export const getOnAirDJName = async (): Promise<string | null> => (await getOnAir())?.dj_name ?? null;

/**
 * Whether the given user account is on air right now. Backs GET /flowsheet/on-air.
 *
 * This is a per-*user* liveness check: it asks whether `dj_id` is an active
 * member of the open show's `show_djs` join. It therefore cannot answer for
 * legacy/tubafrenzy-mirrored shows, whose on-air DJ has no `auth_user` row and
 * no `show_djs` membership (their identity is `shows.legacy_dj_name`) — there is
 * simply no `dj_id` to pass. The endpoint that surfaces legacy on-air identity
 * is GET /flowsheet/djs-on-air via `getOnAirDJs`; this one is intentionally left
 * account-scoped (BS#1547).
 */
export const getOnAirStatusForDJ = async (dj_id: string): Promise<boolean> => {
  const latest_show = await getLatestShow();
  if (!latest_show || latest_show.end_time !== null) {
    return false;
  }

  const show_djs = await getDJsInShow(latest_show.id, true);
  return show_djs.some((dj) => dj.id == dj_id);
};

export const getDJsInCurrentShow = async (): Promise<User[]> => {
  const current_show = await getLatestShow();
  if (!current_show || current_show.end_time !== null) {
    return [];
  }

  return getDJsInShow(current_show.id, true);
};

/**
 * One DJ on one show, as the wire carries them. `id` is nullable because a
 * legacy/tubafrenzy DJ has no `auth_user` row; see wxyc-shared `OnAirDJ`
 * (BS#1547).
 */
export type ShowDJHandle = { id: string | null; dj_name: string | null };

/**
 * Which handles a show is named by, as a pure decision.
 *
 * Account rows win outright when the show has any: each yields its
 * `auth_user.id` and its Anonymous-filtered handle (a filtered-away name is
 * `dj_name: null` against a real `id`, which is what `djs-on-air` has always
 * reported). A show with NO account rows is legacy/tubafrenzy-mirrored, and its
 * identity is the show-level chain's answer — one entry with a `null` id, or an
 * empty list when even that is unresolvable.
 *
 * Extracted from `getOnAirDJs` by BS#2435 so `getRecentShows` applies the
 * identical decision instead of a parallel copy: the two endpoints report on
 * the same show whenever a DJ opens the sign-on page while someone is live, and
 * a second copy of this precedence is how they would come to disagree. Same
 * reasoning as the `resolveShowDjName` (BS#2119) and `recomputeHasResolvedSupport`
 * (BS#1763) extractions — two consumers, one decision.
 *
 * `showLevelName` is the caller's already-resolved show-level name, not a show
 * row: the live read resolves it lazily (`resolveDjNameForShow`, one query) and
 * the windowed read resolves it from a column it already JOINed in. Passing the
 * resolved value keeps this function free of the query builder and of the
 * question of how many round trips the caller could afford.
 */
export const composeShowDJList = (
  accountDJs: Array<{ id: string; djName: string | null }>,
  showLevelName: string | null
): ShowDJHandle[] => {
  if (accountDJs.length > 0) {
    return accountDJs.map((dj) => ({ id: dj.id, dj_name: resolveDjDisplayName(dj.djName ?? null) }));
  }
  return showLevelName ? [{ id: null, dj_name: showLevelName }] : [];
};

/**
 * The on-air DJ list backing GET /flowsheet/djs-on-air.
 *
 * When the open show has active `show_djs` rows (DJs with Backend-Service
 * accounts, including co-hosts), returns each with their `auth_user.id` string
 * and Anonymous-filtered `dj_name` (a filtered-away name yields `dj_name: null`,
 * as it always has).
 *
 * Order is part of the contract (BS#2237): the show's `primary_dj_id` DJ comes
 * first, then the rest ascending by `auth_user.id`. The underlying query has no
 * ORDER BY, so without this the row order is plan-dependent and the list could
 * reshuffle between polls. The id tiebreak is the same plain relational
 * (code-unit, NOT `localeCompare`) comparator `activeMemberOnAirName` uses, so
 * when the show has no primary DJ the first entry here is the DJ whose name the
 * `getOnAirDJName` banner shows (apart from members with no resolvable name,
 * which the banner skips and this list keeps).
 *
 * When the open show has NO account rows, it is a legacy/tubafrenzy-mirrored
 * show whose DJ identity lives in `shows.legacy_dj_name`. Those shows previously
 * reported an empty list (the "Off Air while a human DJ is live" bug); here they
 * surface a single entry resolved via `resolveDjNameForShow` — the same
 * precedence chain (`dj_name_override` → primary DJ's `user.djName` →
 * `legacy_dj_name`) that `getOnAirDJName` uses for the banner — with a `null`
 * `id` because there is no user account. Returns `[]` when off air (no open
 * show) or when the open legacy show has no resolvable name.
 *
 * The precedence itself lives in `composeShowDJList`, shared with
 * `getRecentShows` (BS#2435). `resolveDjNameForShow` is only paid for when the
 * account arm is empty — it is a second query, and a BS-native show never needs
 * it.
 */
export const getOnAirDJs = async (): Promise<ShowDJHandle[]> => {
  const current_show = await getLatestShow();
  if (!current_show || current_show.end_time !== null) {
    return [];
  }

  const accountDJs = await getDJsInShow(current_show.id, true);
  // Legacy/tubafrenzy-mirrored show: no account rows; identity is legacy_dj_name.
  const showLevelName = accountDJs.length > 0 ? null : await resolveDjNameForShow(current_show);
  // getDJsInShow's user query has no ORDER BY, so the row order is plan-dependent
  // and the banner could reshuffle between polls (BS#2237): primary first, then id.
  const primaryId = current_show.primary_dj_id ?? null;
  const ordered = [...accountDJs].sort(
    (a, b) => Number(b.id === primaryId) - Number(a.id === primaryId) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
  return composeShowDJList(
    ordered.map((dj) => ({ id: dj.id as string, djName: (dj.djName as string | null | undefined) ?? null })),
    showLevelName
  );
};

/** Lookback when the caller does not say — the shift a DJ is taking over from. */
export const RECENT_SHOWS_DEFAULT_WINDOW_HOURS = 24;

/**
 * Hard ceiling on `window_hours`: one week.
 *
 * Deliberately far below `OPEN_SHOWS_MAX_WINDOW_HOURS` (which reaches 2006).
 * This is a handoff read — "who had the room for the last few hours" — and the
 * page consuming it renders every row. The archive walk is
 * `GET /flowsheet/playlist` (BS#2399), which is paged and indexed for it.
 */
export const RECENT_SHOWS_MAX_WINDOW_HOURS = 168;

/**
 * Structural cap on rows, applied as a SQL `LIMIT` rather than exposed as a
 * query parameter.
 *
 * There is no `limit` on this endpoint because the ordering makes one
 * unnecessary: newest-first means truncation drops the OLDEST shows in the
 * window, which are the least useful ones to a DJ arriving for a shift. A week
 * of WXYC is well under this figure, so the cap is a backstop against a
 * pathological window rather than a routine paging mechanism.
 */
export const RECENT_SHOWS_MAX_ROWS = 200;

export type RecentShow = {
  id: number;
  show_name: string | null;
  start_time: Date;
  /** `null` while the show is still on the air, or when its sign-off was lost. */
  end_time: Date | null;
  /**
   * Who had the room. Empty when the show carries no account rows AND no
   * resolvable show-level handle — the show still appears, so a consumer can
   * render "unknown" against real times rather than silently losing the row.
   */
  djs: ShowDJHandle[];
};

export type RecentShowsResult = { shows: RecentShow[] };

/**
 * The `shows` page behind `GET /flowsheet/shows/recent`, exported so a unit
 * test can render its SQL without a live Postgres.
 *
 * Served by `shows_start_time_id_idx` (BS#2399): the filter, the range bound
 * and the sort are all the indexed `(start_time, id)` key, scanned backwards
 * and stopped at `limit`. Note it is NOT `shows_open_start_time_idx` (BS#2235),
 * which is partial on `end_time IS NULL` — that index covers the 4% of rows
 * this read is least interested in, since a show that has ENDED is exactly what
 * a DJ taking over wants to see.
 *
 * `user` is LEFT JOINed so the shared `resolveShowDjName` chain runs in JS over
 * columns fetched once, rather than one `resolveDjNameForShow` query per show —
 * the same trade `getShowsInTimeWindow` (BS#2062) and `buildOpenShowsQuery`
 * (BS#2235) make. `user.id` is selected alongside `djName` because the chain
 * distinguishes "no user row" from "user row with an unusable djName".
 *
 * Unlike `buildOpenShowsQuery` this needs no pre-truncated subquery: nothing
 * here aggregates or fans out, so the `LIMIT` sits directly on top of an
 * ordered index scan and the 1:1 join to `auth_user` rides along bounded.
 */
export const buildRecentShowsQuery = (windowFloor: Date) =>
  db
    .select({
      id: shows.id,
      show_name: shows.show_name,
      start_time: shows.start_time,
      end_time: shows.end_time,
      dj_name_override: shows.dj_name_override,
      legacy_dj_name: shows.legacy_dj_name,
      primary_dj_id: shows.primary_dj_id,
      user_id: user.id,
      user_dj_name: user.djName,
    })
    .from(shows)
    .leftJoin(user, eq(user.id, shows.primary_dj_id))
    .where(gte(shows.start_time, windowFloor))
    .orderBy(desc(shows.start_time), desc(shows.id))
    .limit(RECENT_SHOWS_MAX_ROWS);

/**
 * `show_djs` membership for a whole page of shows, in ONE statement — exported
 * alongside its sibling so a unit test can pin that property.
 *
 * `active` is deliberately NOT filtered, which is where this read parts company
 * with `getDJsInShow(id, true)` behind `djs-on-air`. That flag answers "is this
 * DJ in the room right now", and `endShow` clears it on every remaining
 * membership at close. So on a closed show it no longer separates "left early"
 * from "stayed to the end" — it only records that the show ended, which every
 * closed row here has done. Filtering it would empty the member list for every
 * properly-ended show and fall through to the show-level chain, reporting one
 * `{ id: null }` primary where the co-hosts were — and `id: null` is documented
 * as meaning "legacy DJ with no account", which these DJs are not. The
 * historical read `getShowMetadata` avoids the same trap by passing
 * `getDJsInShow(id, false)`.
 *
 * Ordered by `(show_id, auth_user.id)` purely for determinism — `show_djs`
 * carries no join timestamp and no serial id, so there is no "who arrived
 * first" to read (BS#2237). The comparison is relational, not `localeCompare`,
 * for the reason `activeMemberOnAirName` gives: the sort's only job is to be
 * the same on every host.
 */
export const buildRecentShowDJsQuery = (showIds: number[]) =>
  db
    .select({ show_id: show_djs.show_id, id: user.id, djName: user.djName })
    .from(show_djs)
    .innerJoin(user, eq(user.id, show_djs.dj_id))
    .where(inArray(show_djs.show_id, showIds))
    .orderBy(asc(show_djs.show_id), asc(user.id));

/**
 * Recent shows and who was on them, newest first — the handoff read behind
 * `GET /flowsheet/shows/recent` (BS#2435).
 *
 * The question neither neighbour answers. `djs-on-air` reports who is on NOW
 * and goes empty the moment a show ends; `open-shows` (BS#2235) lists only
 * shows still open and is gated to `flowsheet: ['manage']`. A DJ arriving for a
 * shift wants neither — they want the last few hours, closed shows included.
 *
 * **Handles, never legal names.** The request this came from asked for DJs'
 * real names on a licensing argument the ticket takes apart: the tubafrenzy
 * control it cites was a "Resume a Show" picker whose `djID` was hardcoded to
 * zero, over a rolling 24 hours that retained nothing. Handles answer "who had
 * the room", which is the operational question. Neither query selects
 * `auth_user.real_name`, and no chain reachable from here reads it. That is the
 * claim this makes and the only one it can: `shows.legacy_dj_name` feeds
 * `resolveShowDjName`, and docs/pii.md records 839 of those values as roster
 * legal names, so a legacy show's handle is not provably real-name-free by
 * construction the way the account arm is (unreachable at the 168 h ceiling
 * today — every such show predates it).
 *
 * Two statements for the whole page, never one per show: the bounded `shows`
 * window, then one `show_djs` read scoped to the ids that survived it. The
 * membership read is skipped entirely on an empty page — drizzle compiles
 * `inArray(col, [])` to a literal `false`, so it would be a round trip that
 * cannot return a row (the same short-circuit `getDJsInShow` makes).
 */
export const getRecentShows = async (
  windowHours: number = RECENT_SHOWS_DEFAULT_WINDOW_HOURS
): Promise<RecentShowsResult> => {
  const windowFloor = new Date(Date.now() - windowHours * 60 * 60 * 1000);
  const rows = await buildRecentShowsQuery(windowFloor);
  if (rows.length === 0) return { shows: [] };

  const members = await buildRecentShowDJsQuery(rows.map((row) => row.id));
  const membersByShow = new Map<number, Array<{ id: string; djName: string | null }>>();
  for (const member of members) {
    const bucket = membersByShow.get(member.show_id);
    const entry = { id: member.id, djName: member.djName ?? null };
    if (bucket) bucket.push(entry);
    else membersByShow.set(member.show_id, [entry]);
  }

  return {
    shows: rows.map((row) => ({
      id: row.id,
      show_name: row.show_name ?? null,
      start_time: row.start_time,
      end_time: row.end_time ?? null,
      djs: composeShowDJList(
        membersByShow.get(row.id) ?? [],
        resolveShowDjName({
          dj_name_override: row.dj_name_override ?? null,
          legacy_dj_name: row.legacy_dj_name ?? null,
          primary_dj_id: row.primary_dj_id ?? null,
          user: row.user_id == null ? null : { djName: row.user_dj_name ?? null },
        })
      ),
    })),
  };
};

export const getDJsInShow = async (
  show_id: number,
  activeOnly: boolean,
  executor: Pick<typeof db, 'select'> = db
): Promise<User[]> => {
  let showDJsInstance: ShowDJ[];
  if (activeOnly) {
    showDJsInstance = await executor
      .select()
      .from(show_djs)
      .where(and(eq(show_djs.show_id, show_id), eq(show_djs.active, true)));
  } else {
    showDJsInstance = await executor.select().from(show_djs).where(eq(show_djs.show_id, show_id));
  }

  const dj_ids = showDJsInstance.map((dj) => {
    return dj.dj_id;
  });

  // Drizzle compiles `inArray(col, [])` to a literal `false`, so without this
  // the no-members case still pays a round trip to a query that cannot return
  // a row. It is the COMMON case, not a corner: every tubafrenzy-mirrored show
  // has zero `show_djs` rows, and BS#2233 put this call on `getOnAirDJName`'s
  // path — which `GET /flowsheet` and the v2 playlist proxy both run per
  // request.
  if (dj_ids.length === 0) return [];

  return await executor.select().from(user).where(inArray(user.id, dj_ids));
};

export const getAlbumFromDB = async (album_id: number) => {
  const album = await db
    .select({
      artist_id: library.artist_id,
      artist_name: artists.artist_name,
      album_title: library.album_title,
      record_label: library.label,
      label_id: library.label_id,
    })
    .from(library)
    .innerJoin(artists, eq(artists.id, library.artist_id))
    .where(eq(library.id, album_id))
    .limit(1);

  return album[0];
};

/**
 * Where a move lands for a DJ finishing an ended show: never above `show_start`, never past the closing markers. Both
 * limits are counted without the moved row, as `position_new` is, so a move past the end lands last among the entries.
 */
const limitToEntries = async (
  trx: Pick<typeof db, 'select'>,
  show_id: number,
  position_old: number,
  position_new: number
): Promise<number> => {
  const closing = (await findClosingMarkers(trx, show_id))?.isClosing ?? sql`false`;
  const position = sql`${flowsheet.play_order} - (${flowsheet.play_order} > ${position_old}::int)::int`;
  const [{ first, last }] = await trx
    .select({
      first: sql<number | null>`max(${position}) FILTER (WHERE ${flowsheet.entry_type} = 'show_start') + 1`,
      last: sql<number | null>`min(${position}) FILTER (WHERE ${closing})`,
    })
    .from(flowsheet)
    .where(eq(flowsheet.show_id, show_id));
  return Math.min(Math.max(position_new, first ?? position_new), last ?? position_new);
};

// We use entry_id in order to avoid a race condition here.
// Using the id ensures we are pointing to a specific entry.
// Returns undefined when the post-commit confirmation read finds the row gone
// (a concurrent delete landed after the reorder transaction committed); the
// controller maps that to a 404 (PR #1532 review). A missing row at
// transaction START still throws the 404 WxycError inside the transaction.
export const changeOrder = async (
  entry_id: number,
  position_requested: number,
  caller: ShowEditCaller | null
): Promise<FSEntry | undefined> => {
  await db.transaction(
    async (trx) => {
      const [entry] = await trx
        .select({ show_id: flowsheet.show_id, entry_type: flowsheet.entry_type })
        .from(flowsheet)
        .where(eq(flowsheet.id, entry_id))
        .limit(1);

      if (!entry) {
        throw new WxycError(`Flowsheet entry ${entry_id} not found`, 404);
      }

      // Holds the show row, so the limits below cannot move under a late add or a sign-off writing its markers
      // (BS#2701). Taken before the entry's row, the order those two use: the other way round could deadlock.
      const finishing = await assertCallerMayWriteRow(trx, entry, caller, { lock: true });

      // Defensive: every flowsheet row has show_id post-#693. Be loud, not
      // silent, if the invariant ever breaks — an unscoped bump UPDATE
      // (#712) corrupts cross-show play_order ranges in ways that don't
      // surface until much later.
      const { show_id } = entry;
      if (show_id == null) {
        throw new WxycError(`Flowsheet entry ${entry_id} has no show_id`, 500);
      }

      const [current] = await trx
        .select({ play_order: flowsheet.play_order })
        .from(flowsheet)
        .where(and(eq(flowsheet.id, entry_id), eq(flowsheet.show_id, show_id)))
        .limit(1)
        .for('update');

      if (!current) {
        throw new WxycError(`Flowsheet entry ${entry_id} not found`, 404);
      }

      const position_old = current.play_order;
      const position_new = finishing
        ? await limitToEntries(trx, show_id, position_old, position_requested)
        : position_requested;

      if (position_new < position_old) {
        await trx
          .update(flowsheet)
          .set({ play_order: sql`play_order + 1` })
          .where(
            and(
              eq(flowsheet.show_id, show_id),
              gte(flowsheet.play_order, position_new),
              lte(flowsheet.play_order, position_old - 1)
            )
          );
      } else if (position_new > position_old) {
        await trx
          .update(flowsheet)
          .set({ play_order: sql`play_order - 1` })
          .where(
            and(
              eq(flowsheet.show_id, show_id),
              gte(flowsheet.play_order, position_old + 1),
              lte(flowsheet.play_order, position_new)
            )
          );
      }

      await trx.update(flowsheet).set({ play_order: position_new }).where(eq(flowsheet.id, entry_id));
    },
    {
      isolationLevel: 'read committed',
      accessMode: 'read write',
      deferrable: true,
    }
  );

  // Filter by id, not play_order — post-#693 multiple shows legitimately
  // share play_order values, so `WHERE play_order = ? LIMIT 1` could
  // surface a row from a different show.
  const response = await db.select().from(flowsheet).where(eq(flowsheet.id, entry_id)).limit(1);

  return response[0];
};

/**
 * Every `show_djs` member of a show (active or departed) with its membership
 * flag, in `getDJsInShow`'s user order. `getDJsInShow` returns `User[]` and so
 * drops `active`; it stays as is for its other callers.
 */
const getShowDJsWithActive = async (show_id: number): Promise<{ user: User; active: boolean }[]> => {
  const memberships = await db.select().from(show_djs).where(eq(show_djs.show_id, show_id));
  if (memberships.length === 0) {
    return [];
  }
  const users = await db
    .select()
    .from(user)
    .where(
      inArray(
        user.id,
        memberships.map((m) => m.dj_id)
      )
    );
  const activeById = new Map(memberships.map((m) => [m.dj_id, m.active]));
  return users.map((u) => ({ user: u, active: activeById.get(u.id) ?? false }));
};

/**
 * Gets show metadata (DJs, specialty show name) without fetching entries.
 * Returns `undefined` when `show_id` doesn't exist (BS#1113) — mirrors the
 * `library.service.ts:getAlbumFromDB` convention; the controller translates
 * this to a 404.
 */
export const getShowMetadata = async (show_id: number): Promise<ShowMetadata | undefined> => {
  const show = await db.select().from(shows).where(eq(shows.id, show_id));

  if (!show[0]) return undefined;

  const showDJs = (await getShowDJsWithActive(show_id)).map(({ user: dj, active }) => ({
    id: dj.id,
    dj_name: resolveDjDisplayName(dj.djName ?? null),
    active,
  }));

  let specialty_show_name = '';
  let specialty: SpecialtyShowRef | null = null;
  if (show[0].specialty_id != null) {
    const specialty_show = await db.select().from(specialty_shows).where(eq(specialty_shows.id, show[0].specialty_id));
    specialty_show_name = specialty_show[0].specialty_name;
    specialty = toSpecialtyShowRef(specialty_show[0]);
  }

  return {
    ...show[0],
    specialty_show_name: specialty_show_name,
    specialty,
    show_djs: showDJs,
    editable_until: showEditableUntil(await resolveShowEndedAt(show[0])),
  };
};

/**
 * The ids of the shows either side of one show in airtime order, as
 * `GET /flowsheet/playlist?show_id=` publishes them.
 *
 * `null` means "there is no show that way" — the ends of the archive. It is
 * never a sentinel id: tubafrenzy ended both of its neighbour queries in
 * `.orElse(0)`, so the oldest show's "<< Previous Show" linked to
 * `radioShowID=0` and threw `RadioShowDoesNotExistException` at whoever
 * followed it. That is the one thing here that deliberately diverges from the
 * legacy behavior this endpoint otherwise reproduces.
 */
export type AdjacentShowIds = {
  previous_show_id: number | null;
  next_show_id: number | null;
};

/**
 * One direction of the archive walk, exported so a unit test can render its
 * SQL without a live Postgres.
 *
 * **Airtime order, not id order.** tubafrenzy walked `MIN(ID) WHERE ID >` /
 * `MAX(ID) WHERE ID <` and was right to: it hand-assigned `MAX(ID)+1` at
 * signon, so id order WAS creation order. That stopped being true through the
 * ETL import — measured against production on 2026-09-08, 32 of 72,893 shows
 * have a lower id than a show that aired earlier. An id walk would therefore
 * hand "Next Show" a show from the past at 32 boundaries.
 *
 * **The comparison is a row value, and that is not a stylistic choice.**
 * `start_time` has no uniqueness constraint (`defaultNow().notNull()`), and the
 * live tie-generator is still accruing: the tubafrenzy webhook stamps NOW() at
 * delivery, not airtime. Production holds a five-show tie group today. A
 * strict `>` on the bare column skips every member of a tie at once — the walk
 * would step over all five — where `(start_time, id) > ($1, $2)` orders within
 * the tie and lands on the next one. Same form as the flowsheet search
 * cursor's `(add_time, id)` predicate, and for the same reason.
 *
 * **No `end_time` predicate, in either direction.** A NULL `end_time` is not
 * "still on the air" — of production's 2,814 open shows, 2,813 are legacy ETL
 * imports whose `show_end` never arrived, stretching back to 2006. Skipping
 * open shows would hide those 2,813 from the walk to hide the one live show,
 * and linking to the live show is what tubafrenzy did.
 *
 * Served end to end by `shows_start_time_id_idx` (migration 0163): the indexed
 * key is both the range bound and the sort, and `id` is the only column
 * selected, so each direction is an index-only scan stopping at one row.
 */
export const buildAdjacentShowQuery = (direction: 'previous' | 'next', show_id: number) => {
  const comparison = direction === 'previous' ? sql`<` : sql`>`;
  const order = direction === 'previous' ? desc : asc;

  return (
    db
      .select({ id: shows.id })
      .from(shows)
      // The pivot's `start_time` is read inside the statement, never bound from
      // a JS `Date`. `shows.start_time` defaults to `now()`, which Postgres
      // stores at microsecond precision, and `Date.toISOString()` renders only
      // milliseconds — so a bound pivot is strictly earlier than the row it
      // came from, the row satisfies its own `>` predicate on the first element
      // of the row value, and `next` returns the show already being viewed.
      // Every show `startShow` creates takes the default, so that truncation is
      // the ordinary case, not an edge one. (ETL rows are `epochMsToDate`
      // -aligned and would have hidden it.) The subquery is a primary-key
      // lookup, so it costs one extra index hit and removes the whole class.
      .where(
        sql`(${shows.start_time}, ${shows.id}) ${comparison} ((select ${shows.start_time} from ${shows} where ${shows.id} = ${show_id}), ${show_id})`
      )
      .orderBy(order(shows.start_time), order(shows.id))
      .limit(1)
  );
};

/**
 * Both neighbours of one show, for the archive walk behind
 * `GET /flowsheet/playlist?show_id=`. See {@link buildAdjacentShowQuery} for
 * why the order is `(start_time, id)` and why nothing filters on `end_time`.
 *
 * Two statements, run concurrently — a single statement would need a UNION of
 * the same two index scans, and each direction has its own sort order.
 */
export const getAdjacentShowIds = async (show_id: number): Promise<AdjacentShowIds> => {
  // Same "strictly additive, must never break the response" contract
  // `attachCriticReviews` applies, and for the same reason: this rides the
  // `GET /flowsheet/playlist` round trip, where an unguarded rejection would
  // 500 the whole archived show — every entry, the DJ, the date — over two
  // decorative navigation links. A statement timeout or a lock wait on
  // `shows` degrades to "you are at the end of the archive", which is the
  // meaning null already carries at both real ends.
  try {
    const [previous, next] = await Promise.all([
      buildAdjacentShowQuery('previous', show_id),
      buildAdjacentShowQuery('next', show_id),
    ]);

    return {
      previous_show_id: previous[0]?.id ?? null,
      next_show_id: next[0]?.id ?? null,
    };
  } catch (err) {
    getErrorReporter().captureException(err, {
      tags: { subsystem: 'adjacent-shows' },
      extra: { show_id },
    });
    return { previous_show_id: null, next_show_id: null };
  }
};

/**
 * Transform a V1 flowsheet entry to V2 discriminated union format.
 * Removes irrelevant fields based on entry_type for cleaner API responses.
 */
/**
 * The minimal row shape {@link attachUpcomingShows} reads and writes — a
 * structural subset of `IFSEntry`, so the `/flowsheet` read paths satisfy it
 * unchanged. Stated as a `Pick` (not a hand-written literal) so a rename on
 * `IFSEntry` is a compile error here rather than a silent fork.
 *
 * It exists because BS#2103 attaches the same enrichment to the legacy
 * `recentEntries?v=2` payload, whose rows are not `IFSEntry`s. Widening the
 * parameter is a type-level change only: the runtime body is untouched.
 */
export type UpcomingShowAttachable = Pick<IFSEntry, 'entry_type' | 'artist_id' | 'artist_name' | 'upcoming_show'>;

/**
 * Attach the per-playcut `upcoming_show` enrichment to a feed page of entries
 * (BS#1607, widened to a hybrid id-arm ∪ name-arm match in BS#1613; touring-
 * events Phase 3).
 *
 * Batched — ONE indexed concerts query for the whole page via
 * `getUpcomingShowsMapsCached`, never one per row (the no-N+1 guarantee; project
 * #32 perf posture). And that query only fires on a cold build: the wrapper
 * memoizes the maps per ET day for a short TTL (BS#1616), so the hot poll path
 * (`getLatest`) skips the concerts scan entirely on warm reads. Each track row
 * resolves through two arms, id first:
 *   1. id arm — `byArtistId.get(artist_id)`: the album-resolved catalog artist
 *      (`flowsheet.album_id → library.artist_id`) matched a resolved concert.
 *      Precise; the sole BS#1607 path, kept as-is (regression-guarded).
 *   2. name arm (BS#1613) — `byNormName.get(normalizeFreetextArtist(artist_name))`:
 *      catches FREE-TEXT plays (no `album_id`, so no `artist_id`) and CLEAN
 *      UNRESOLVED concerts (touring artists absent from our catalog). Uses the
 *      free-text match SSOT (`normalizeArtistName` + collapse internal
 *      whitespace + trim) — the SAME normalizer the concert side keys with, so
 *      incidental spacing can't split the key and the two sides are provably
 *      drift-free.
 *
 * The name arm keys only on a non-empty `artist_name` (`?.trim()`), so a blank
 * free-text name can't form a `''` key that collides. Rows that match neither
 * arm are returned unchanged (`upcoming_show` stays absent) — the wire shape is
 * byte-identical to pre-1607 for the no-match case (additive/optional field).
 *
 * "Today" is America/New_York (`nyCalendarDate`), matching `GET /concerts`'s
 * default `from`: `starts_on` is a venue-local calendar date, so a UTC "today"
 * would flip the window at 8 PM Eastern and prematurely drop tonight's shows.
 *
 * Returns the same array reference with the matched entries mutated in place;
 * the caller maps the result through `transformToV2`, which reads
 * `entry.upcoming_show`.
 */
export const attachUpcomingShows = async <T extends UpcomingShowAttachable>(entries: T[]): Promise<T[]> => {
  // Skip the DB only when NO track row could match either arm: a track matches
  // the id arm with a non-null artist_id, or the name arm with a non-empty
  // artist_name. (Almost every track carries a name, so this mainly short-
  // circuits all-marker pages.)
  // `entry?.` guards a transient nullish array element (Sentry
  // BACKEND-SERVICE-2T / BS#1864) — statically every element of `entries`
  // should be a real IFSEntry, but a bad element must not 500 the prefilter.
  const hasMatchableTrack = entries.some(
    (entry) => entry?.entry_type === 'track' && (entry.artist_id !== null || !!entry.artist_name?.trim())
  );
  if (!hasMatchableTrack) {
    return entries;
  }

  const { byArtistId, byNormName } = await getUpcomingShowsMapsCached(nyCalendarDate(new Date()));

  for (const entry of entries) {
    // Same defensive guard as the prefilter above (Sentry BACKEND-SERVICE-2T /
    // BS#1864): skip a falsy element instead of reading `.entry_type` off it.
    if (!entry || entry.entry_type !== 'track') {
      continue;
    }
    const byId = entry.artist_id !== null ? byArtistId.get(entry.artist_id) : undefined;
    const byName =
      byId === undefined && entry.artist_name?.trim()
        ? byNormName.get(normalizeFreetextArtist(entry.artist_name))
        : undefined;
    const show = byId ?? byName;
    if (show !== undefined) {
      entry.upcoming_show = show;
    }
  }
  return entries;
};

/**
 * The minimal row shape {@link attachCriticReviews} reads and writes. Same
 * `Pick`-of-`IFSEntry` rationale as {@link UpcomingShowAttachable} above.
 */
export type CriticReviewAttachable = Pick<IFSEntry, 'entry_type' | 'album_id' | 'critic_reviews'>;

/**
 * Attach batched critic-review snippets to a feed page of entries
 * (album-critic-reviews slice, ADR 0012; BS#1870). Modeled directly on
 * {@link attachUpcomingShows} — same "batch a page, mutate in place" shape —
 * but deliberately narrower in two ways:
 *
 *   1. **Id-arm only.** Keys strictly on the track's resolved `album_id`
 *      (`flowsheet.album_id`, populated only for library-linked plays) via
 *      {@link lookupCriticReviewsByAlbumIds}. There is NO name-arm fallback
 *      like `attachUpcomingShows`'s BS#1613 hybrid — a review must never
 *      attach by fuzzy artist-name match, only by the exact linked album,
 *      mirroring the `album-critic-reviews-etl` writer's own exact-match
 *      ceiling (it never guesses an album for a review either).
 *   2. **Flag-gated.** Early-returns without touching the DB when
 *      `getCriticReviewsConfig().enabled` is false — the same
 *      `CRITIC_REVIEWS_ENABLED` gate `proxy.controller.ts`'s
 *      `/proxy/metadata/album` handler uses. Default off, so this attach adds
 *      zero queries to the hot public flowsheet path until an operator opts
 *      in (Post-launch service hardening / project #32 posture).
 *   3. **Fails open.** The lookup + fan-out runs inside its own try/catch:
 *      a DB error is reported via `Sentry.captureException` and swallowed,
 *      returning `entries` unmodified (no `critic_reviews` attached) rather
 *      than rejecting. This is called `Promise.all`'d with
 *      `attachUpcomingShows` at every `GET /flowsheet` call site, and
 *      `CRITIC_REVIEWS_ENABLED` is already on in prod, so an unguarded
 *      rejection here would 500 the hottest public endpoint on a mere
 *      `album_critic_reviews` blip — the same "strictly additive, must never
 *      break the response" contract `proxy.controller.ts` applies to this
 *      identical lookup on the metadata-proxy serve path.
 *
 * Batched — ONE indexed `album_critic_reviews` query for the whole page via
 * `lookupCriticReviewsByAlbumIds`, never one per row (the same no-N+1
 * guarantee `attachUpcomingShows` documents). Unlike the concerts maps, this
 * is NOT memoized: the key set (the page's distinct `album_id`s) varies per
 * page and the query is a plain indexed lookup, so a short-TTL cache would
 * mostly miss while adding bookkeeping for no real savings.
 *
 * Watermark/staleness note (document, don't engineer): `GET /flowsheet` and
 * `GET /flowsheet/latest` 304 on the flowsheet watermark (`conditionalGet`,
 * BS#902/BS#1689). The weekly `album-critic-reviews-etl` (BS#1830) writes
 * only `album_critic_reviews` and does not advance that watermark, so a
 * freshly-written review can stay masked behind a stale 304 until the next
 * ordinary flowsheet mutation — potentially minutes during a live broadcast.
 * This is accepted: unlike the concerts ET-midnight fold (which corrects a
 * genuine correctness cliff — a past show's CTA would otherwise render
 * indefinitely), a late-surfacing review is a freshness lag with no
 * incorrect state, so it is not worth folding into the watermark.
 *
 * Returns the same array reference with matched entries mutated in place;
 * the caller maps the result through `transformToV2`, which reads
 * `entry.critic_reviews`.
 */
export const attachCriticReviews = async <T extends CriticReviewAttachable>(entries: T[]): Promise<T[]> => {
  if (!getCriticReviewsConfig().enabled) {
    return entries;
  }

  // Same defensive `entry?.` guard as attachUpcomingShows's prefilter
  // (Sentry BACKEND-SERVICE-2T / BS#1864): a transient nullish array element
  // must not throw here either.
  const hasLinkedTrack = entries.some((entry) => entry?.entry_type === 'track' && entry.album_id !== null);
  if (!hasLinkedTrack) {
    return entries;
  }

  const albumIds = [
    ...new Set(
      entries
        .filter((entry): entry is T & { album_id: number } => {
          return !!entry && entry.entry_type === 'track' && entry.album_id !== null;
        })
        .map((entry) => entry.album_id)
    ),
  ];

  // Same "strictly additive, must never break the response" contract
  // proxy.controller.ts's `/proxy/metadata/album` handler applies to this
  // exact lookup (see its comment there). Here the stakes are higher: this
  // runs Promise.all'd with attachUpcomingShows at all 5 GET /flowsheet call
  // sites, and CRITIC_REVIEWS_ENABLED is already true in prod, so an
  // unguarded rejection here would 500 the hottest public endpoint on a mere
  // album_critic_reviews DB blip. Degrade to "no cards" instead: report to
  // Sentry and hand the page back untouched.
  try {
    const reviewsByAlbumId = await lookupCriticReviewsByAlbumIds(albumIds);

    for (const entry of entries) {
      if (!entry || entry.entry_type !== 'track' || entry.album_id === null) {
        continue;
      }
      const reviews = reviewsByAlbumId.get(entry.album_id);
      if (reviews !== undefined && reviews.length > 0) {
        entry.critic_reviews = reviews;
      }
    }
  } catch (err) {
    getErrorReporter().captureException(err, {
      tags: { subsystem: 'attach-critic-reviews' },
      extra: { album_id_count: albumIds.length },
    });
  }
  return entries;
};

/** The V2 spotlight shape (`FlowsheetV2SpotlightEntry`), shared by the entries projection and `on_air.spotlight`. */
const toV2SpotlightEntry = (
  row: Pick<
    IFSEntry,
    'id' | 'show_id' | 'play_order' | 'add_time' | 'entry_type' | 'spotlight_role' | 'spotlight_name' | 'message'
  >
): Record<string, unknown> => ({
  id: row.id,
  show_id: row.show_id,
  play_order: row.play_order,
  add_time: row.add_time,
  entry_type: row.entry_type,
  spotlight_role: row.spotlight_role,
  spotlight_name: row.spotlight_name,
  message: row.message,
});

export const transformToV2 = (entry: IFSEntry): Record<string, unknown> => {
  const baseFields = {
    id: entry.id,
    show_id: entry.show_id,
    play_order: entry.play_order,
    add_time: entry.add_time,
    entry_type: entry.entry_type,
  };

  // For marker entry types (show_start, show_end, dj_join, dj_leave), dj_name is
  // surfaced directly from the flowsheet.dj_name column — see the v2 contract in
  // apps/backend/app.yaml. Track entries do not include dj_name in the v2 payload
  // (the artist_name / album_title / track_title fields carry the relevant
  // attribution); flowsheet.dj_name on track rows exists solely for the search
  // service's hot path (search.service.ts, originally steps 5b.1-5b.3).
  switch (entry.entry_type) {
    case 'track':
      return {
        ...baseFields,
        album_id: entry.album_id,
        rotation_id: entry.rotation_id,
        // Resolved catalog artist id (flowsheet.album_id -> library.artist_id),
        // already computed on the read path (FSEntryFieldsRaw). Additive,
        // nullable wire field (BS#1625): null for free-form entries (no
        // album_id) and library rows with no artist link. Shares the artists.id
        // keyspace with concerts.headlining_artist_id / upcoming_show, so the
        // iOS On Tour likes match can intersect a liked playcut against
        // concert headliners. SSOT: FlowsheetV2TrackEntry.artist_id (wxyc-shared
        // api.yaml 1.19.0).
        artist_id: entry.artist_id ?? null,
        artist_name: entry.artist_name,
        album_title: entry.album_title,
        track_title: entry.track_title,
        track_position: entry.track_position ?? null,
        record_label: entry.record_label,
        label_id: entry.label_id,
        // BS#2505: the rotation release's canonical label, for the weekly
        // airplay report. Additive and nullable — `record_label` above is
        // unchanged and remains the fallback, so a consumer that ignores this
        // field sees exactly its pre-2505 shape.
        rotation_label: entry.rotation_label,
        request_flag: entry.request_flag,
        segue: entry.segue,
        rotation_bin: entry.rotation_bin,
        artwork_url: entry.metadata?.artwork_url ?? null,
        discogs_url: entry.metadata?.discogs_url ?? null,
        release_year: entry.metadata?.release_year ?? null,
        spotify_url: entry.metadata?.spotify_url ?? null,
        apple_music_url: entry.metadata?.apple_music_url ?? null,
        youtube_music_url: entry.metadata?.youtube_music_url ?? null,
        bandcamp_url: entry.metadata?.bandcamp_url ?? null,
        soundcloud_url: entry.metadata?.soundcloud_url ?? null,
        artist_bio: entry.metadata?.artist_bio ?? null,
        artist_wikipedia_url: entry.metadata?.artist_wikipedia_url ?? null,
        // Arrays coerce empty→null (unlike the sibling scalars' plain `?? null`):
        // a `'{}'` album_metadata row carries no information, so it collapses to
        // the same `null` the contract uses for "absent". See BS#1441 rationale.
        genres: entry.metadata?.genres?.length ? entry.metadata.genres : null,
        styles: entry.metadata?.styles?.length ? entry.metadata.styles : null,
        on_streaming: entry.on_streaming ?? null,
        // BS#1908 (Not-on-Discogs epic #1280): MD-set discogs-unavailable flag
        // on the V2 flowsheet album embed, matching BS#1895's other read
        // surfaces and the already-published wxyc-shared@3.2.0 contract
        // (FlowsheetEntryResponse.discogsUnavailable — boolean, NOT required;
        // discogsUnavailableNote — nullable string). Wire is deliberately
        // camelCase (the `withDiscogsUnavailableCamelCase` convention),
        // unlike the snake_case siblings above. Emitted only when this track
        // resolved to a library row (`entry.discogs_unavailable !== null`) —
        // a freeform/unlinked track omits the field entirely rather than
        // sending `null`/`false`, mirroring the upcoming_show/critic_reviews
        // present-or-absent projection pattern below. The note is emitted
        // independently whenever non-null (a library row can have the flag
        // set with no note, or not have a library row at all — both leave
        // discogs_unavailable_note null, so this single check covers both).
        ...(entry.discogs_unavailable !== null ? { discogsUnavailable: entry.discogs_unavailable } : {}),
        ...(entry.discogs_unavailable_note !== null ? { discogsUnavailableNote: entry.discogs_unavailable_note } : {}),
        // BS#891. iOS branches on this to decide whether to render inline
        // metadata or fall back to the proxy-fetch path
        // (WXYC/wxyc-ios-64#270). Always present on track rows once the
        // column ships; `pending` is the default for newly-inserted rows.
        metadata_status: entry.metadata_status,
        // Per-playcut upcoming-show enrichment (BS#1607). The key is emitted
        // ONLY when `attachUpcomingShows` matched a curated upcoming concert
        // for this track's artist — a no-match track row is byte-identical to
        // its pre-1607 shape (the parity requirement), and iOS decodes the
        // absent field as "no touring CTA". The SSOT field is optional +
        // nullable, so this present-or-absent projection is spec-conformant.
        ...(entry.upcoming_show ? { upcoming_show: entry.upcoming_show } : {}),
        // Batched critic-review snippets (BS#1870). Emitted ONLY when
        // `attachCriticReviews` found at least one seeded review for this
        // track's `album_id` (flag on + a linked album with reviews) — absent
        // otherwise, so a no-match or flag-off track row is byte-identical to
        // its pre-1870 shape. Mirrors the `upcoming_show` present-or-absent
        // projection above.
        ...(entry.critic_reviews && entry.critic_reviews.length > 0 ? { critic_reviews: entry.critic_reviews } : {}),
      };

    case 'show_start':
    case 'show_end': {
      const timestamp = entry.add_time ? entry.add_time.toLocaleString('en-US', { timeZone: 'America/New_York' }) : '';
      return {
        ...baseFields,
        dj_name: entry.dj_name ?? '',
        timestamp,
      };
    }

    case 'dj_join':
    case 'dj_leave':
      return {
        ...baseFields,
        dj_name: entry.dj_name ?? '',
      };

    case 'talkset':
    case 'message':
      return {
        ...baseFields,
        message: entry.message,
      };

    case 'spotlight':
      return toV2SpotlightEntry(entry);

    case 'breakpoint':
      return {
        ...baseFields,
        message: entry.message,
        // The authoritative top-of-hour (BS#1449). Date here; res.json emits ISO
        // (or null). Clients format this instead of the early add_time.
        radio_hour: entry.radio_hour,
      };

    default: {
      // Fallback for unknown types - return all fields
      const { metadata, ...rest } = entry;
      return { ...rest, ...metadata };
    }
  }
};
