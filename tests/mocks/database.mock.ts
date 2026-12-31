/**
 * Hand-written double of `@wxyc/database` for the unit suite
 * (`jest.unit.config.ts` maps both the bare `@wxyc/database` specifier and any
 * path resolving to `shared/database/src/client` here).
 *
 * ## Column sentinels are TABLE-QUALIFIED: `'<table>.<column>'`
 *
 * Every table double maps each column to the string `'<table>.<column>'` —
 * `rotation.format_id === 'rotation.format_id'`. Production code under unit
 * test interpolates these where it would interpolate a real `PgColumn`, so a
 * sentinel is what a test sees when it inspects a projection's values, an
 * `onConflictDoUpdate` target, or a rendered SQL fragment's bound params.
 *
 * The qualifier is load-bearing, not decoration. These sentinels used to be
 * the bare column NAME (`label_id`), which made `library.label_id` and
 * `rotation.label_id` the same string — 49 column-name values were shared by
 * more than one double. Any assertion phrased over a projection's *values*
 * was therefore blind to a wrong-table substitution, and the one test whose
 * whole purpose is catching that (`library.service.uncataloguedRotation.test.ts`'s
 * referent rule, guarding that `GET /library/rotation/:id` publishes
 * rotation's own columns and never the joined library release's) was passing
 * only because the missing columns happened to be ABSENT from the `library`
 * double. Filling the double in would have silently disarmed it. See BS#2448.
 *
 * Two consequences worth knowing before editing:
 *
 *   - The qualifier, not the key, is what distinguishes two doubles. The
 *     `user` double deliberately keeps its camelCase key → snake_case DB name
 *     mapping (`emailVerified: 'user.email_verified'`), so a sentinel's
 *     suffix is the DB column name and need not equal its key.
 *   - `tests/utils/render-sql.ts`'s `isMockTableShape` recognizes a table
 *     double by "every value is a dotted string sharing one qualifier". A new
 *     double whose values are not qualified will make `renderSql` throw on
 *     every statement that interpolates it.
 *
 * ## Known drift
 *
 * This file is hand-maintained and is NOT complete: several doubles are
 * missing columns their real table has, and some are bare `{}`. A missing
 * column reads as `undefined`, and `toHaveBeenCalledWith({ col: undefined })`
 * matches a call that omitted the key entirely — so an assertion about a
 * column the double lacks passes vacuously. Add the column you need rather
 * than working around its absence.
 */
import { jest } from '@jest/globals';
import { desc, sql } from 'drizzle-orm';
// Local binding for use within this file (the `export { ... } from '...'`
// re-export further down forwards the same names to consumers but does not
// itself introduce a usable local identifier).
import { requireNonNegativeInt } from '../../shared/database/src/env-parsers.js';

type MockQueryChain = {
  select: jest.Mock;
  selectDistinct: jest.Mock;
  selectDistinctOn: jest.Mock;
  from: jest.Mock;
  where: jest.Mock;
  innerJoin: jest.Mock;
  leftJoin: jest.Mock;
  groupBy: jest.Mock;
  as: jest.Mock;
  orderBy: jest.Mock;
  for: jest.Mock;
  limit: jest.Mock;
  offset: jest.Mock;
  insert: jest.Mock;
  values: jest.Mock;
  onConflictDoNothing: jest.Mock;
  onConflictDoUpdate: jest.Mock;
  returning: jest.Mock;
  update: jest.Mock;
  set: jest.Mock;
  delete: jest.Mock;
  execute: jest.Mock;
};

export function createMockQueryChain(resolvedValue: unknown = []): MockQueryChain {
  const chain: MockQueryChain = {} as MockQueryChain;

  const chainMethods = [
    'select',
    'selectDistinct',
    'selectDistinctOn',
    'from',
    'where',
    'innerJoin',
    'leftJoin',
    // `groupBy` is part of the query builder this stub models (BS#2235's
    // `buildOpenShowsQuery` is the first caller here); without it an aggregate
    // read fails as "groupBy is not a function" rather than returning the chain.
    'groupBy',
    // `.as(alias)` closes a subquery so it can be selected FROM. BS#2235's
    // `buildOpenShowsQuery` is the first caller here; without it a subquery
    // build fails as "as is not a function" rather than returning the chain.
    'as',
    'orderBy',
    // `.for('update')` — the row-lock clause. Chained BEFORE the terminal
    // `.limit()` in production code so fixtures that resolve via an
    // overridden `.limit()` keep working unchanged.
    'for',
    'limit',
    'insert',
    'values',
    'update',
    'set',
    'delete',
    'onConflictDoNothing',
    'onConflictDoUpdate',
    'offset',
  ];

  chainMethods.forEach((method) => {
    (chain as Record<string, jest.Mock>)[method] = jest.fn().mockReturnValue(chain);
  });

  (chain as Record<string, jest.Mock>).returning = jest.fn().mockResolvedValue(resolvedValue);
  (chain as Record<string, jest.Mock>).execute = jest.fn().mockResolvedValue(resolvedValue);

  return chain;
}

export function createMockDb() {
  const mockChain = createMockQueryChain();
  const mockDb = {
    select: mockChain.select,
    selectDistinct: mockChain.selectDistinct,
    selectDistinctOn: mockChain.selectDistinctOn,
    insert: mockChain.insert,
    update: mockChain.update,
    delete: mockChain.delete,
    execute: mockChain.execute,
    transaction: jest.fn(async (fn: (tx: unknown) => Promise<void>) => fn(mockDb)),
    _chain: mockChain,
  };
  return mockDb;
}

// Mock database client
export const db = createMockDb();

// Mock table schemas. See this file's header for the table-qualified
// sentinel convention and the drift caveat.
export const anonymous_devices = {};
export const user_activity = {};
// Filled in (rather than left bare `{}`) by BS#2448 alongside `format`: two
// EMPTY doubles are structurally identical under jest, so
// `expect(chain.from).toHaveBeenCalledWith(labels)` was satisfied by a call
// that passed `format` — or `schedule`, or `cronjob_runs`. That is a distinct
// vacuity from the missing-column one, and it is fixed by the doubles simply
// having contents. The remaining bare doubles are recorded as drift, not as
// intent.
export const labels = {
  id: 'labels.id',
  label_name: 'labels.label_name',
  parent_label_id: 'labels.parent_label_id',
};
export const library = {
  id: 'library.id',
  artist_id: 'library.artist_id',
  // BS#2585: the genre-scoped call-number slot key
  // `(artist_id, genre_id, code_number, upper(coalesce(code_volume_letters, '')))`
  // that `restoreDeletedBatch`'s conflict probe keys on. Present so an assertion
  // over that predicate compares real sentinels rather than three `undefined`s,
  // which would match a genre-blind predicate just as happily.
  genre_id: 'library.genre_id',
  // BS#3741: the shared catalog matcher filters, sorts and counts on `library`
  // itself, so the columns it matches and sorts by are present rather than
  // reading as `undefined` and rendering as nothing.
  format_id: 'library.format_id',
  album_title: 'library.album_title',
  label: 'library.label',
  alternate_artist_name: 'library.alternate_artist_name',
  add_date: 'library.add_date',
  date_lost: 'library.date_lost',
  date_found: 'library.date_found',
  code_number: 'library.code_number',
  code_volume_letters: 'library.code_volume_letters',
  legacy_release_id: 'library.legacy_release_id',
  on_streaming: 'library.on_streaming',
  artwork_url: 'library.artwork_url',
  artwork_lookup_attempted_at: 'library.artwork_lookup_attempted_at',
  artist_name: 'library.artist_name',
  search_doc: 'library.search_doc',
  canonical_entity_id: 'library.canonical_entity_id',
  canonical_entity_confidence: 'library.canonical_entity_confidence',
  canonical_entity_resolved_at: 'library.canonical_entity_resolved_at',
  discogs_unavailable: 'library.discogs_unavailable',
  discogs_unavailable_note: 'library.discogs_unavailable_note',
  last_discogs_recheck_at: 'library.last_discogs_recheck_at',
};
// BS#2112. Written by `deleteAlbumFromDB` in the same transaction as the
// delete; read by `jobs/library-etl`. Its only consumer is the ETL — no read
// path filters on it.
export const library_delete_denylist = {
  legacy_release_id: 'library_delete_denylist.legacy_release_id',
  library_id: 'library_delete_denylist.library_id',
  deleted_at: 'library_delete_denylist.deleted_at',
};
// BS#2560. Written by `captureCatalogDeleteSnapshot` in the same transaction
// as a catalog delete; permanent retention, no consumer yet (a restore
// replay is future work).
export const catalog_delete_snapshot = {
  id: 'catalog_delete_snapshot.id',
  batch_id: 'catalog_delete_snapshot.batch_id',
  entity_kind: 'catalog_delete_snapshot.entity_kind',
  entity_id: 'catalog_delete_snapshot.entity_id',
  captured: 'catalog_delete_snapshot.captured',
  captured_at: 'catalog_delete_snapshot.captured_at',
  actor_user_id: 'catalog_delete_snapshot.actor_user_id',
  actor_email: 'catalog_delete_snapshot.actor_email',
  actor_role: 'catalog_delete_snapshot.actor_role',
};
// BS#2560. The unit suite maps the whole `@wxyc/database` module to this
// file, so the capture helper needs a double or `deleteAlbumFromDB` throws
// before reaching the behaviour those tests assert. Resolves void, like the
// real one; assert on the call args when a test cares what was captured.
export const captureCatalogDeleteSnapshot = jest.fn().mockResolvedValue(undefined);
// BS#2561. `library.service.ts`'s `GET /library/deleted` helpers import these
// from `catalog-delete-envelope.ts` (a pure module -- no DB dependency of its
// own), so the double just needs to exist for that import to resolve; tests
// that care about the real ordering/parsing logic import the real module
// directly (`tests/unit/database/catalog-delete-envelope.test.ts`), same
// convention as `catalog-delete-snapshot.test.ts`.
export const parseCapturedEnvelope = jest.fn((captured: unknown) => captured);
export const orderBatchEntities = jest.fn((rows: unknown[]) => rows);
export const UNRECOVERABLE_DEPENDENTS = [
  'album_metadata',
  'library_identity',
  'library_identity_source',
  'uncovered_release_search_markers',
  'album_review_submissions',
  'library_track_index',
  'library_track_data',
  'library_song_title_record',
  'library_search_text',
];
export const UNRECOVERABLE_ARTIST_DEPENDENTS = [
  'artist_search_alias',
  'artist_similar_artists',
  'artist_station_plays',
  'concerts',
  'concert_performers',
];
// The one envelope export this double forwards to the REAL implementation
// rather than stubbing. The two above are stubbed as literals because they are
// data a fixture compares against; this is a per-`entity_kind` LOOKUP, and a
// stub returning a fixed list would make every service-level assertion about
// `unrecoverable` green regardless of which kind the batch holds -- which is
// the exact defect the function was added to fix. Safe to import for real: the
// module is pure, with no DB dependency of its own.
//
// `isRestorableEntityKind` used to be re-exported here too, but moved with
// `RESTORABLE_ENTITY_KINDS` into `apps/backend/services/library.service.ts`
// (BS#2616 follow-up review, finding 10) -- it is no longer a
// `@wxyc/database` export for this double to forward.
export { unrecoverableDependentsForKinds } from '../../shared/database/src/catalog-delete-envelope';
export const album_popularity = {
  logical_album_key: 'album_popularity.logical_album_key',
  plays: 'album_popularity.plays',
  linked_plays: 'album_popularity.linked_plays',
  freetext_plays: 'album_popularity.freetext_plays',
  representative_library_id: 'album_popularity.representative_library_id',
};
export const artists = {
  id: 'artists.id',
  artist_name: 'artists.artist_name',
  discogs_artist_id: 'artists.discogs_artist_id',
  code_letters: 'artists.code_letters',
};
export const genres = {
  id: 'genres.id',
  genre_name: 'genres.genre_name',
};
// See the note on `labels` above for why this one is filled in.
export const format = {
  id: 'format.id',
  format_name: 'format.format_name',
  // The drizzle property is `date_added`; the DB column is `add_date`. The
  // sentinel's suffix is the DB name, like `user.emailVerified`'s.
  date_added: 'format.add_date',
};
export const digital_asset_store = {
  id: 'digital_asset_store.id',
  name: 'digital_asset_store.name',
};
// BS#2560. `deleteAlbumFromDB` now reads this table to refuse a delete with
// 409 rather than raise a raw FK-violation 500 when a release has a bound
// asset (`digital_asset.library_id` has no `onDelete` at all).
export const digital_asset = {
  id: 'digital_asset.id',
  library_id: 'digital_asset.library_id',
  provenance: 'digital_asset.provenance',
  disc_number: 'digital_asset.disc_number',
  status: 'digital_asset.status',
};
export const digital_asset_file = {
  id: 'digital_asset_file.id',
  asset_id: 'digital_asset_file.asset_id',
  store_id: 'digital_asset_file.store_id',
  object_key: 'digital_asset_file.object_key',
  codec: 'digital_asset_file.codec',
  bitrate_kbps: 'digital_asset_file.bitrate_kbps',
  track_number: 'digital_asset_file.track_number',
  title: 'digital_asset_file.title',
  duration_secs: 'digital_asset_file.duration_secs',
  md5: 'digital_asset_file.md5',
};
export const catalog_export_flag_state = {
  name: 'catalog_export_flag_state.name',
  value: 'catalog_export_flag_state.value',
  changed_at: 'catalog_export_flag_state.changed_at',
};
export const rotation = {
  id: 'rotation.id',
  album_id: 'rotation.album_id',
  moved_from_rotation_id: 'rotation.moved_from_rotation_id',
  legacy_rotation_id: 'rotation.legacy_rotation_id',
  legacy_library_release_id: 'rotation.legacy_library_release_id',
  rotation_bin: 'rotation.rotation_bin',
  add_date: 'rotation.add_date',
  kill_date: 'rotation.kill_date',
  artist_name: 'rotation.artist_name',
  album_title: 'rotation.album_title',
  record_label: 'rotation.record_label',
  // BS#2409 added both columns to `schema.ts` but not to this double, so a
  // `rotation.format_id` reference resolved to `undefined` here — and
  // `toHaveBeenCalledWith({ format_id: undefined })` matches a call that
  // omitted the key entirely, which would have let the BS#2410 projection
  // widening pass its own pins while writing nothing.
  format_id: 'rotation.format_id',
  label_id: 'rotation.label_id',
  discogs_release_id: 'rotation.discogs_release_id',
  discogs_release_id_resolve_attempted_at: 'rotation.discogs_release_id_resolve_attempted_at',
  tracklist_lookup_attempted_at: 'rotation.tracklist_lookup_attempted_at',
  // BS#2471: nullable FK to rotation_cards.id, unbackfilled in this PR (#2477).
  card_id: 'rotation.card_id',
};
/**
 * Double of schema.ts's canonical active-rotation predicate (BS#2479). Built
 * with the same `` sql`...` `` shape over this file's sentinel columns, so a
 * unit-rendered query shows the identical `rotation.kill_date IS NULL OR
 * rotation.kill_date > CURRENT_DATE` text the real fragment produces — a
 * fresh fragment per call, mirroring the real definition.
 */
export const rotationActiveSql = () => sql`(${rotation.kill_date} IS NULL OR ${rotation.kill_date} > CURRENT_DATE)`;
export const rotationKilledSql = () => sql`${rotation.kill_date} IS NOT NULL`;
export const rotation_cards = {
  id: 'rotation_cards.id',
  bin: 'rotation_cards.bin',
  number: 'rotation_cards.number',
  name: 'rotation_cards.name',
  last_changed_at: 'rotation_cards.last_changed_at',
};
export const rotation_urls = {
  id: 'rotation_urls.id',
  rotation_id: 'rotation_urls.rotation_id',
  url: 'rotation_urls.url',
  position: 'rotation_urls.position',
};
export const library_urls = {
  id: 'library_urls.id',
  library_id: 'library_urls.library_id',
  url: 'library_urls.url',
  position: 'library_urls.position',
};
export const library_identity = {
  library_id: 'library_identity.library_id',
  discogs_release_id: 'library_identity.discogs_release_id',
};
export const library_identity_source = {
  library_id: 'library_identity_source.library_id',
  source: 'library_identity_source.source',
  external_id: 'library_identity_source.external_id',
};
export const library_artist_view = {
  // BS#3741: the matcher's flag-off test reads the all-field predicate's columns.
  id: 'library_artist_view.id',
  artist_name: 'library_artist_view.artist_name',
  album_title: 'library_artist_view.album_title',
  label: 'library_artist_view.label',
  on_streaming: 'library_artist_view.on_streaming',
  artist_id: 'library_artist_view.artist_id',
  code_volume_letters: 'library_artist_view.code_volume_letters',
  code_comp_letter: 'library_artist_view.code_comp_letter',
  rotation_bin: 'library_artist_view.rotation_bin',
  genre_id: 'library_artist_view.genre_id',
  card_id: 'library_artist_view.card_id',
  card_bin: 'library_artist_view.card_bin',
  card_number: 'library_artist_view.card_number',
  card_name: 'library_artist_view.card_name',
};
export const artist_search_alias = {
  artist_id: 'artist_search_alias.artist_id',
  source: 'artist_search_alias.source',
  variant: 'artist_search_alias.variant',
  related_artist_id: 'artist_search_alias.related_artist_id',
  external_subject_id: 'artist_search_alias.external_subject_id',
  external_object_id: 'artist_search_alias.external_object_id',
  active: 'artist_search_alias.active',
  method: 'artist_search_alias.method',
  confidence: 'artist_search_alias.confidence',
  last_verified_at: 'artist_search_alias.last_verified_at',
};
export const venues = {
  id: 'venues.id',
  slug: 'venues.slug',
  name: 'venues.name',
  city: 'venues.city',
  state: 'venues.state',
  address: 'venues.address',
  added_at: 'venues.added_at',
  last_modified: 'venues.last_modified',
};
export const concerts = {
  id: 'concerts.id',
  source: 'concerts.source',
  source_id: 'concerts.source_id',
  venue_id: 'concerts.venue_id',
  starts_on: 'concerts.starts_on',
  starts_at: 'concerts.starts_at',
  doors_at: 'concerts.doors_at',
  headlining_artist_raw: 'concerts.headlining_artist_raw',
  title: 'concerts.title',
  headlining_artist_id: 'concerts.headlining_artist_id',
  headlining_discogs_artist_id: 'concerts.headlining_discogs_artist_id',
  headlining_discogs_artist_id_source: 'concerts.headlining_discogs_artist_id_source',
  artist_resolve_attempted_at: 'concerts.artist_resolve_attempted_at',
  supporting_artists_raw: 'concerts.supporting_artists_raw',
  ticket_url: 'concerts.ticket_url',
  image_url: 'concerts.image_url',
  price_min: 'concerts.price_min',
  price_max: 'concerts.price_max',
  age_restriction: 'concerts.age_restriction',
  status: 'concerts.status',
  removed_at: 'concerts.removed_at',
  raw_data: 'concerts.raw_data',
  scraped_at: 'concerts.scraped_at',
  first_scraped_at: 'concerts.first_scraped_at',
  has_resolved_support: 'concerts.has_resolved_support',
  is_live_music: 'concerts.is_live_music',
  last_modified: 'concerts.last_modified',
};
// Named `concertPerformers` (camelCase) to match the real export in
// shared/database/src/schema.ts — unlike most multi-word tables in this
// mock file (e.g. `artist_search_alias`), the real schema.ts binding for
// `concert_performers` is camelCase.
export const concertPerformers = {
  id: 'concertPerformers.id',
  concert_id: 'concertPerformers.concert_id',
  raw_name: 'concertPerformers.raw_name',
  role: 'concertPerformers.role',
  artist_id: 'concertPerformers.artist_id',
  discogs_artist_id: 'concertPerformers.discogs_artist_id',
  discogs_artist_id_source: 'concertPerformers.discogs_artist_id_source',
  artist_resolve_attempted_at: 'concertPerformers.artist_resolve_attempted_at',
  removed_at: 'concertPerformers.removed_at',
  created_at: 'concertPerformers.created_at',
};
export const album_plays = {
  album_id: 'album_plays.album_id',
  plays: 'album_plays.plays',
};
export const flowsheet = {
  id: 'flowsheet.id',
  show_id: 'flowsheet.show_id',
  album_id: 'flowsheet.album_id',
  legacy_entry_id: 'flowsheet.legacy_entry_id',
  legacy_release_id: 'flowsheet.legacy_release_id',
  legacy_link_attempted_at: 'flowsheet.legacy_link_attempted_at',
  metadata_attempt_at: 'flowsheet.metadata_attempt_at',
  entry_type: 'flowsheet.entry_type',
  track_title: 'flowsheet.track_title',
  album_title: 'flowsheet.album_title',
  artist_name: 'flowsheet.artist_name',
  record_label: 'flowsheet.record_label',
  label_id: 'flowsheet.label_id',
  rotation_id: 'flowsheet.rotation_id',
  play_order: 'flowsheet.play_order',
  request_flag: 'flowsheet.request_flag',
  segue: 'flowsheet.segue',
  message: 'flowsheet.message',
  spotlight_role: 'flowsheet.spotlight_role',
  spotlight_name: 'flowsheet.spotlight_name',
  add_time: 'flowsheet.add_time',
  updated_at: 'flowsheet.updated_at',
  artwork_url: 'flowsheet.artwork_url',
  discogs_url: 'flowsheet.discogs_url',
  release_year: 'flowsheet.release_year',
  spotify_url: 'flowsheet.spotify_url',
  apple_music_url: 'flowsheet.apple_music_url',
  youtube_music_url: 'flowsheet.youtube_music_url',
  bandcamp_url: 'flowsheet.bandcamp_url',
  soundcloud_url: 'flowsheet.soundcloud_url',
  artist_bio: 'flowsheet.artist_bio',
  artist_wikipedia_url: 'flowsheet.artist_wikipedia_url',
  dj_name: 'flowsheet.dj_name',
  metadata_status: 'flowsheet.metadata_status',
  enriching_since: 'flowsheet.enriching_since',
  // BS#2176: retry marker for jobs/flowsheet-no-match-recheck. See
  // shared/database/src/schema.ts + migration 0151.
  no_match_recheck_attempted_at: 'flowsheet.no_match_recheck_attempted_at',
  // BS#2606: durable evidence of the LML response that produced a terminal
  // enriched_no_match write. See shared/database/src/schema.ts + migration 0173.
  no_match_evidence: 'flowsheet.no_match_evidence',
  linkage_source: 'flowsheet.linkage_source',
  linkage_confidence: 'flowsheet.linkage_confidence',
  linked_at: 'flowsheet.linked_at',
  search_doc: 'flowsheet.search_doc',
};
export const flowsheet_watermark = {
  id: 'flowsheet_watermark.id',
  last_modified_at: 'flowsheet_watermark.last_modified_at',
};
export const library_watermark = {
  id: 'library_watermark.id',
  last_modified_at: 'library_watermark.last_modified_at',
};
export const rotation_thresholds = {
  id: 'rotation_thresholds.id',
  window_days_h: 'rotation_thresholds.window_days_h',
  window_days_m: 'rotation_thresholds.window_days_m',
  window_days_l: 'rotation_thresholds.window_days_l',
  window_days_s: 'rotation_thresholds.window_days_s',
  card_stale_days: 'rotation_thresholds.card_stale_days',
};
export const album_metadata = {
  album_id: 'album_metadata.album_id',
  artwork_url: 'album_metadata.artwork_url',
  discogs_url: 'album_metadata.discogs_url',
  release_year: 'album_metadata.release_year',
  spotify_url: 'album_metadata.spotify_url',
  apple_music_url: 'album_metadata.apple_music_url',
  youtube_music_url: 'album_metadata.youtube_music_url',
  bandcamp_url: 'album_metadata.bandcamp_url',
  soundcloud_url: 'album_metadata.soundcloud_url',
  artist_bio: 'album_metadata.artist_bio',
  artist_wikipedia_url: 'album_metadata.artist_wikipedia_url',
  discogs_artist_id: 'album_metadata.discogs_artist_id',
  label: 'album_metadata.label',
  full_release_date: 'album_metadata.full_release_date',
  genres: 'album_metadata.genres',
  styles: 'album_metadata.styles',
  tracklist: 'album_metadata.tracklist',
  artist_image_url: 'album_metadata.artist_image_url',
  bio_tokens: 'album_metadata.bio_tokens',
  // BS#1915: per-service streaming resolution status + shared re-ask
  // attempt counter — see shared/database/src/schema.ts and
  // apps/enrichment-worker/enrich.ts (mergeStreamingField).
  spotify_status: 'album_metadata.spotify_status',
  apple_music_status: 'album_metadata.apple_music_status',
  bandcamp_status: 'album_metadata.bandcamp_status',
  streaming_reask_attempts: 'album_metadata.streaming_reask_attempts',
  updated_at: 'album_metadata.updated_at',
};
export const album_metadata_reask_backup = {
  id: 'album_metadata_reask_backup.id',
  run_id: 'album_metadata_reask_backup.run_id',
  target_table: 'album_metadata_reask_backup.target_table',
  row_id: 'album_metadata_reask_backup.row_id',
  album_id: 'album_metadata_reask_backup.album_id',
  before_image: 'album_metadata_reask_backup.before_image',
  after_image: 'album_metadata_reask_backup.after_image',
  provenance: 'album_metadata_reask_backup.provenance',
  written_at: 'album_metadata_reask_backup.written_at',
};
export const library_discogs_release_change = {
  id: 'library_discogs_release_change.id',
  album_id: 'library_discogs_release_change.album_id',
  actor_user_id: 'library_discogs_release_change.actor_user_id',
  changed_at: 'library_discogs_release_change.changed_at',
  old_discogs_release_id: 'library_discogs_release_change.old_discogs_release_id',
  new_discogs_release_id: 'library_discogs_release_change.new_discogs_release_id',
  replaced_pin_discogs_release_id: 'library_discogs_release_change.replaced_pin_discogs_release_id',
  replaced_pin_source: 'library_discogs_release_change.replaced_pin_source',
};
export const library_discogs_release_change_before = {
  change_id: 'library_discogs_release_change_before.change_id',
  before_image: 'library_discogs_release_change_before.before_image',
};
export const artist_metadata = {
  discogs_artist_id: 'artist_metadata.discogs_artist_id',
  genres: 'artist_metadata.genres',
  styles: 'artist_metadata.styles',
  updated_at: 'artist_metadata.updated_at',
};
export const artist_similar_artists = {
  artist_id: 'artist_similar_artists.artist_id',
  neighbors: 'artist_similar_artists.neighbors',
  updated_at: 'artist_similar_artists.updated_at',
};
export const artist_station_plays = {
  artist_id: 'artist_station_plays.artist_id',
  plays: 'artist_station_plays.plays',
  updated_at: 'artist_station_plays.updated_at',
};
export const discogs_artist_similar_artists = {
  discogs_artist_id: 'discogs_artist_similar_artists.discogs_artist_id',
  neighbors: 'discogs_artist_similar_artists.neighbors',
  updated_at: 'discogs_artist_similar_artists.updated_at',
};
export const flowsheet_freetext_resolution = {
  norm_artist: 'flowsheet_freetext_resolution.norm_artist',
  norm_album: 'flowsheet_freetext_resolution.norm_album',
  discogs_release_id: 'flowsheet_freetext_resolution.discogs_release_id',
  discogs_master_id: 'flowsheet_freetext_resolution.discogs_master_id',
  match_confidence: 'flowsheet_freetext_resolution.match_confidence',
  match_source: 'flowsheet_freetext_resolution.match_source',
  attempt_at: 'flowsheet_freetext_resolution.attempt_at',
  resolved_at: 'flowsheet_freetext_resolution.resolved_at',
};
// Read by the ADR-0011 review-archive endpoint. Deliberately NOT read by
// `deleteAlbumFromDB`: the delete leaves the row in place (`onDelete: 'set
// null'`) and snapshotting it would copy `reviewer_raw`/`social_consent_raw`
// into permanently-retained storage — see the exclusion note in
// `library.service.ts`'s capture and on `catalog_delete_snapshot`.
export const album_review_submissions = {
  id: 'album_review_submissions.id',
  album_id: 'album_review_submissions.album_id',
  artist_name: 'album_review_submissions.artist_name',
  album_title: 'album_review_submissions.album_title',
  record_label: 'album_review_submissions.record_label',
  artist_blurb: 'album_review_submissions.artist_blurb',
  review: 'album_review_submissions.review',
  recommended_tracks: 'album_review_submissions.recommended_tracks',
  buzzwords: 'album_review_submissions.buzzwords',
  fcc_violations: 'album_review_submissions.fcc_violations',
  review_purpose: 'album_review_submissions.review_purpose',
  reviewer_raw: 'album_review_submissions.reviewer_raw',
  social_consent_raw: 'album_review_submissions.social_consent_raw',
  social_consent: 'album_review_submissions.social_consent',
  released_within_six_months: 'album_review_submissions.released_within_six_months',
  rotated: 'album_review_submissions.rotated',
  submitted_at: 'album_review_submissions.submitted_at',
  source: 'album_review_submissions.source',
  source_key: 'album_review_submissions.source_key',
  norm_artist: 'album_review_submissions.norm_artist',
  norm_album: 'album_review_submissions.norm_album',
  add_date: 'album_review_submissions.add_date',
  last_modified: 'album_review_submissions.last_modified',
};
// BS#2560. `deleteAlbumFromDB` now reads this table to snapshot the DJ
// reviews a delete would destroy, so the unit suite needs the double;
// it was an allowlisted absent double until that read existed.
export const reviews = {
  id: 'reviews.id',
  album_id: 'reviews.album_id',
  review: 'reviews.review',
  add_date: 'reviews.add_date',
  last_modified: 'reviews.last_modified',
  author: 'reviews.author',
  intake_item_id: 'reviews.intake_item_id',
  author_user_id: 'reviews.author_user_id',
  recorded_by_user_id: 'reviews.recorded_by_user_id',
  medium: 'reviews.medium',
  artist_blurb: 'reviews.artist_blurb',
  buzzwords: 'reviews.buzzwords',
  recommended_tracks: 'reviews.recommended_tracks',
  fcc: 'reviews.fcc',
  status: 'reviews.status',
  submitted_at: 'reviews.submitted_at',
  publish_website: 'reviews.publish_website',
  publish_apps: 'reviews.publish_apps',
  publish_instagram: 'reviews.publish_instagram',
  credit: 'reviews.credit',
  imported_from_submission_id: 'reviews.imported_from_submission_id',
  copied_from_submission_id: 'reviews.copied_from_submission_id',
};
export const album_critic_reviews = {
  id: 'album_critic_reviews.id',
  album_id: 'album_critic_reviews.album_id',
  source: 'album_critic_reviews.source',
  source_url: 'album_critic_reviews.source_url',
  snippet: 'album_critic_reviews.snippet',
  author: 'album_critic_reviews.author',
  published_at: 'album_critic_reviews.published_at',
  rating: 'album_critic_reviews.rating',
  discogs_release_id: 'album_critic_reviews.discogs_release_id',
  source_key: 'album_critic_reviews.source_key',
  created_at: 'album_critic_reviews.created_at',
  last_modified: 'album_critic_reviews.last_modified',
};
// jobs/uncovered-release-list's "searched, found nothing" marker (BS#1877,
// ADR 0013). See schema.ts's doc comment on uncovered_release_search_markers
// for why this is a dedicated table rather than a source_key convention on
// album_critic_reviews.
export const uncovered_release_search_markers = {
  id: 'uncovered_release_search_markers.id',
  album_id: 'uncovered_release_search_markers.album_id',
  first_handed_off_at: 'uncovered_release_search_markers.first_handed_off_at',
  last_handed_off_at: 'uncovered_release_search_markers.last_handed_off_at',
  handoff_count: 'uncovered_release_search_markers.handoff_count',
};
// Slice 5 of BS#2791 (intake_items / intake_item_passes). See schema.ts for the
// delete rules: album_id cascades, cited_album_id and every auth_user reference
// set null.
export const intake_items = {
  id: 'intake_items.id',
  artist_name: 'intake_items.artist_name',
  album_title: 'intake_items.album_title',
  record_label: 'intake_items.record_label',
  label_id: 'intake_items.label_id',
  format_id: 'intake_items.format_id',
  digital: 'intake_items.digital',
  discogs_release_id: 'intake_items.discogs_release_id',
  spotify_url: 'intake_items.spotify_url',
  apple_music_url: 'intake_items.apple_music_url',
  bandcamp_url: 'intake_items.bandcamp_url',
  bandcamp_url_entered: 'intake_items.bandcamp_url_entered',
  links_checked_at: 'intake_items.links_checked_at',
  state: 'intake_items.state',
  logged_by: 'intake_items.logged_by',
  logged_at: 'intake_items.logged_at',
  requested_dj_id: 'intake_items.requested_dj_id',
  requested_by: 'intake_items.requested_by',
  requested_at: 'intake_items.requested_at',
  checked_out_by: 'intake_items.checked_out_by',
  checked_out_at: 'intake_items.checked_out_at',
  cited_album_id: 'intake_items.cited_album_id',
  cited_submission_id: 'intake_items.cited_submission_id',
  album_id: 'intake_items.album_id',
  filed_by: 'intake_items.filed_by',
  filed_at: 'intake_items.filed_at',
  rotation_id: 'intake_items.rotation_id',
  printed_by: 'intake_items.printed_by',
  printed_at: 'intake_items.printed_at',
  finalized_by: 'intake_items.finalized_by',
  finalized_at: 'intake_items.finalized_at',
  accepted_review_id: 'intake_items.accepted_review_id',
  accepted_by: 'intake_items.accepted_by',
  accepted_at: 'intake_items.accepted_at',
};
export const intake_item_passes = {
  id: 'intake_item_passes.id',
  intake_item_id: 'intake_item_passes.intake_item_id',
  dj_id: 'intake_item_passes.dj_id',
  passed_at: 'intake_item_passes.passed_at',
};
// Slice 9b of BS#2791. See schema.ts for the delete rules.
export const review_revisions = {
  id: 'review_revisions.id',
  review_id: 'review_revisions.review_id',
  revision: 'review_revisions.revision',
  edited_by: 'review_revisions.edited_by',
  edited_by_user_id: 'review_revisions.edited_by_user_id',
  edited_at: 'review_revisions.edited_at',
  review: 'review_revisions.review',
  artist_blurb: 'review_revisions.artist_blurb',
  buzzwords: 'review_revisions.buzzwords',
  recommended_tracks: 'review_revisions.recommended_tracks',
  fcc: 'review_revisions.fcc',
};
export const review_prints = {
  id: 'review_prints.id',
  intake_item_id: 'review_prints.intake_item_id',
  album_id: 'review_prints.album_id',
  review_id: 'review_prints.review_id',
  revision_id: 'review_prints.revision_id',
  printed_by: 'review_prints.printed_by',
  printed_at: 'review_prints.printed_at',
};
export const fcc_notes = {
  id: 'fcc_notes.id',
  album_id: 'fcc_notes.album_id',
  intake_item_id: 'fcc_notes.intake_item_id',
  track: 'fcc_notes.track',
  note: 'fcc_notes.note',
  status: 'fcc_notes.status',
  reported_by: 'fcc_notes.reported_by',
  reported_by_user_id: 'fcc_notes.reported_by_user_id',
  reported_at: 'fcc_notes.reported_at',
  confirmed_by: 'fcc_notes.confirmed_by',
  confirmed_at: 'fcc_notes.confirmed_at',
};
export const flowsheet_linkage_review = {
  id: 'flowsheet_linkage_review.id',
  flowsheet_id: 'flowsheet_linkage_review.flowsheet_id',
  candidate_library_ids: 'flowsheet_linkage_review.candidate_library_ids',
  candidate_confidences: 'flowsheet_linkage_review.candidate_confidences',
  suggested_action: 'flowsheet_linkage_review.suggested_action',
  created_at: 'flowsheet_linkage_review.created_at',
  reviewed_at: 'flowsheet_linkage_review.reviewed_at',
  reviewed_decision: 'flowsheet_linkage_review.reviewed_decision',
};
export const bins = {
  id: 'bins.id',
  dj_id: 'bins.dj_id',
  album_id: 'bins.album_id',
  track_title: 'bins.track_title',
};
export const shows = {
  id: 'shows.id',
  primary_dj_id: 'shows.primary_dj_id',
  legacy_dj_name: 'shows.legacy_dj_name',
  legacy_dj_id: 'shows.legacy_dj_id',
  legacy_show_id: 'shows.legacy_show_id',
  dj_name_override: 'shows.dj_name_override',
  start_time: 'shows.start_time',
  end_time: 'shows.end_time',
  show_name: 'shows.show_name',
  request_mode: 'shows.request_mode',
  specialty_id: 'shows.specialty_id',
};
export const show_djs = {
  show_id: 'show_djs.show_id',
  dj_id: 'show_djs.dj_id',
  active: 'show_djs.active',
};
export const user = {
  id: 'user.id',
  name: 'user.name',
  email: 'user.email',
  emailVerified: 'user.email_verified',
  image: 'user.image',
  createdAt: 'user.created_at',
  updatedAt: 'user.updated_at',
  role: 'user.role',
  banned: 'user.banned',
  banReason: 'user.ban_reason',
  banExpires: 'user.ban_expires',
  username: 'user.username',
  displayUsername: 'user.display_username',
  realName: 'user.real_name',
  djName: 'user.dj_name',
  appSkin: 'user.app_skin',
  isAnonymous: 'user.is_anonymous',
  capabilities: 'user.capabilities',
};
export const session = {
  id: 'session.id',
  userId: 'session.user_id',
  expiresAt: 'session.expires_at',
  token: 'session.token',
  createdAt: 'session.created_at',
  updatedAt: 'session.updated_at',
  ipAddress: 'session.ip_address',
  userAgent: 'session.user_agent',
  impersonatedBy: 'session.impersonated_by',
  activeOrganizationId: 'session.active_organization_id',
  deviceFlowExpiresAt: 'session.device_flow_expires_at',
  roleCeiling: 'session.role_ceiling',
};
export const banned_fingerprints = {
  fingerprint: 'banned_fingerprints.fingerprint',
  banned_at: 'banned_fingerprints.banned_at',
  ban_reason: 'banned_fingerprints.ban_reason',
  ban_expires_at: 'banned_fingerprints.ban_expires_at',
  banned_by_user_id: 'banned_fingerprints.banned_by_user_id',
};
export const slack_ban_moderators = {
  slack_user_id: 'slack_ban_moderators.slack_user_id',
  added_at: 'slack_ban_moderators.added_at',
  added_by_slack_user_id: 'slack_ban_moderators.added_by_slack_user_id',
};
export const listener_requests = {
  id: 'listener_requests.id',
  fingerprint: 'listener_requests.fingerprint',
  anonymous_user_id: 'listener_requests.anonymous_user_id',
  slack_channel_id: 'listener_requests.slack_channel_id',
  slack_ts: 'listener_requests.slack_ts',
  created_at: 'listener_requests.created_at',
  expires_at: 'listener_requests.expires_at',
  status: 'listener_requests.status',
  anonymized_at: 'listener_requests.anonymized_at',
};
export const listener_request_replies = {
  id: 'listener_request_replies.id',
  request_id: 'listener_request_replies.request_id',
  body: 'listener_request_replies.body',
  sender_kind: 'listener_request_replies.sender_kind',
  sent_by_slack_user_id: 'listener_request_replies.sent_by_slack_user_id',
  on_air_dj_name: 'listener_request_replies.on_air_dj_name',
  created_at: 'listener_request_replies.created_at',
  retracted_at: 'listener_request_replies.retracted_at',
  retracted_by_slack_user_id: 'listener_request_replies.retracted_by_slack_user_id',
  push_state: 'listener_request_replies.push_state',
};
export const listener_push_tokens = {
  provider: 'listener_push_tokens.provider',
  token: 'listener_push_tokens.token',
  user_id: 'listener_push_tokens.user_id',
  environment: 'listener_push_tokens.environment',
  bundle_id: 'listener_push_tokens.bundle_id',
  created_at: 'listener_push_tokens.created_at',
  updated_at: 'listener_push_tokens.updated_at',
  last_delivered_at: 'listener_push_tokens.last_delivered_at',
  invalidated_at: 'listener_push_tokens.invalidated_at',
  invalidation_reason: 'listener_push_tokens.invalidation_reason',
};
export const account_audit_event = {
  id: 'account_audit_event.id',
  occurredAt: 'account_audit_event.occurred_at',
  action: 'account_audit_event.action',
  actorUserId: 'account_audit_event.actor_user_id',
  impersonatorUserId: 'account_audit_event.impersonator_user_id',
  subjectUserId: 'account_audit_event.subject_user_id',
  outcome: 'account_audit_event.outcome',
  errorCode: 'account_audit_event.error_code',
  ipHash: 'account_audit_event.ip_hash',
  source: 'account_audit_event.source',
};
export const specialty_shows = {
  id: 'specialty_shows.id',
  specialty_name: 'specialty_shows.specialty_name',
  description: 'specialty_shows.description',
  last_modified: 'specialty_shows.last_modified',
  slug: 'specialty_shows.slug',
  short_name: 'specialty_shows.short_name',
  tagline: 'specialty_shows.tagline',
  logs_playcuts: 'specialty_shows.logs_playcuts',
  default_spotlight_role: 'specialty_shows.default_spotlight_role',
  default_request_mode: 'specialty_shows.default_request_mode',
  artwork: 'specialty_shows.artwork',
  accent_color: 'specialty_shows.accent_color',
  slots: 'specialty_shows.slots',
  active: 'specialty_shows.active',
};
export const schedule = {};
export const artist_crossreference = {
  source_artist_id: 'artist_crossreference.source_artist_id',
  target_artist_id: 'artist_crossreference.target_artist_id',
};
export const artist_library_crossreference = {
  artist_id: 'artist_library_crossreference.artist_id',
  library_id: 'artist_library_crossreference.library_id',
};
export const compilation_track_artist = {
  id: 'compilation_track_artist.id',
  library_id: 'compilation_track_artist.library_id',
  artist_name: 'compilation_track_artist.artist_name',
  track_title: 'compilation_track_artist.track_title',
  track_position: 'compilation_track_artist.track_position',
  // BS#1990 (#801 S1) / migration 0140 — the per-track artist
  // canonicalization link. Mirrored here so the S2 consumer arm's unit tests
  // can't assert against a row shape the real table could never produce.
  track_artist_id: 'compilation_track_artist.track_artist_id',
  track_artist_link_confidence: 'compilation_track_artist.track_artist_link_confidence',
  track_artist_link_method: 'compilation_track_artist.track_artist_link_method',
};
export const library_track_index = {
  library_id: 'library_track_index.library_id',
  search_doc: 'library_track_index.search_doc',
};
export const library_song_title_record = {
  library_id: 'library_song_title_record.library_id',
  title: 'library_song_title_record.title',
};
export const library_song_title = {
  title: 'library_song_title.title',
  records: 'library_song_title.records',
};
export const library_song_word = {
  word: 'library_song_word.word',
  records: 'library_song_word.records',
};
export const library_search_text = {
  library_id: 'library_search_text.library_id',
  search_doc: 'library_search_text.search_doc',
};
export const library_track_data = {
  library_id: 'library_track_data.library_id',
  source: 'library_track_data.source',
  source_batch: 'library_track_data.source_batch',
  discogs_release_id: 'library_track_data.discogs_release_id',
  tracks: 'library_track_data.tracks',
  fingerprint: 'library_track_data.fingerprint',
  refreshed_at: 'library_track_data.refreshed_at',
};
export const genre_artist_crossreference = {
  artist_id: 'genre_artist_crossreference.artist_id',
  genre_id: 'genre_artist_crossreference.genre_id',
  artist_genre_code: 'genre_artist_crossreference.artist_genre_code',
  code_comp_letter: 'genre_artist_crossreference.code_comp_letter',
};

// Pure ETL utility functions (copied from etl-utils.ts to avoid importing the real DB client)
export const epochMsToDate = (epochMs: number | null): Date | null => {
  if (epochMs == null || epochMs === 0 || !Number.isFinite(epochMs)) return null;
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime()) ? null : date;
};

// BS#2143 future-timestamp bound. Mirrors
// shared/database/src/legacy/etl-utils.ts verbatim — kept in sync by hand
// like the rest of this file's "pure ETL utility functions" section; see
// tests/unit/database/etl-utils.test.ts for the real-module test that pins
// the actual implementation these callers depend on at runtime.
export const FUTURE_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;
export const isBeyondFutureTolerance = (date: Date | null, now: Date = new Date()): boolean => {
  if (date === null) return false;
  return date.getTime() - now.getTime() > FUTURE_TIMESTAMP_TOLERANCE_MS;
};

// BS#1090: truncate on codepoint boundaries (Array.from), not UTF-16 code
// units (String.prototype.slice) — mirrors the real fix in
// shared/database/src/legacy/etl-utils.ts so this mock doesn't drift back
// into re-introducing the surrogate-pair-splitting bug for every caller
// that resolves `@wxyc/database` to this mock under unit tests.
export const truncate = (value: string | null | undefined, maxLength: number): string | null => {
  if (!value || value.trim().length === 0) return null;
  const trimmed = value.trim();
  const codepoints = Array.from(trimmed);
  return codepoints.length <= maxLength ? trimmed : codepoints.slice(0, maxLength).join('');
};

export const parseTabRow = (line: string, columnCount: number): string[] | null => {
  const columns = line.split('\t');
  return columns.length === columnCount ? columns : null;
};

export const toNullable = (value: string): string | null => {
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed === 'NULL' ? null : trimmed;
};

// ETL cronjob tracking and lifecycle (from etl-utils.ts)
export const getLastRunTimestamp = jest.fn().mockResolvedValue(null);
export const updateLastRun = jest.fn().mockResolvedValue(undefined);
export const runPollingLoop = jest.fn().mockResolvedValue(undefined);
export const closeDatabaseConnection = jest.fn().mockResolvedValue(undefined);
export const cronjob_runs = {};

// Account-modification audit trail (from account-audit.ts, BS#2536).
// jest.fn() stubs, not real implementations — without these, a caller under
// unit test that imports either export resolves `undefined` and throws.
export const recordAccountAuditEvent = jest.fn().mockResolvedValue(undefined);
export const pruneAccountAuditEvents = jest.fn().mockResolvedValue(0);

// Mock enum
export const flowsheetEntryTypeEnum = () => ({});

// Real enum value lists (BS#3620): services derive REQUEST_MODES / SPOTLIGHT_ROLES from these at import time.
export const requestLineModeEnum = Object.assign(() => ({}), {
  enumValues: ['requests', 'feedback', 'closed'] as const,
});
export const spotlightRoleEnum = Object.assign(() => ({}), {
  enumValues: ['performer', 'dj', 'reader', 'guest', 'host'] as const,
});

// B-2.3 multi-match tie-break. Tests that drive the linkage call sites
// (B-2.1 forward path, B-2.2 backfill) override this per-test to control
// which library_id the tie-break "picks".
export const pickPrimaryLibraryRow = jest.fn<(libraryIds: number[]) => Promise<number | null>>();

// Mirror the real defaults so resolvers fall back to numbers, not undefined.
// Drift is pinned by `tests/unit/database/live-activity.test.ts`.
export const LIVE_ACTIVITY_LOOKBACK_SECONDS_DEFAULT = 60;
export const LIVE_ACTIVITY_PAUSE_MS_DEFAULT = 30_000;
export type CheckLiveActivityFn = (lookbackSeconds: number) => Promise<boolean>;
export const checkLiveActivity = jest.fn<CheckLiveActivityFn>().mockResolvedValue(false);

// Mirrors of shared/database/src/live-activity.ts's BS#2147 additions
// (`resolveLiveActivityPauseMs`, `resolveLiveActivityMaxPauseMs`,
// `buildWaitForQuietPeriod`, `buildDefaultSleep`,
// `LiveActivityPauseCeilingExceededError`, and the constants), plus BS#2552's
// `checkReadPath`, `resolveLiveActivityReadPathCeilingMs` and `describeQuietPeriodPause`. NOT
// re-exported from source: that module's `checkLiveActivity` import pulls in
// `./client.js`, which throws synchronously on missing DB env vars for every
// suite that resolves `@wxyc/database` to this mock (the same reason
// `truncate` / `isBeyondFutureTolerance` / `epochMsToDate` below are
// hand-duplicated rather than re-exported).
//
// This copy must stay BYTE-IDENTICAL to the real module — the four
// constants below, the `buildWaitForQuietPeriod` / `buildDefaultSleep`
// function bodies, the `resolveLiveActivityPauseMs` / `resolveLiveActivityMaxPauseMs`
// resolvers, and the `LiveActivityPauseCeilingExceededError` class (all via
// `Function.prototype.toString()`) are pinned against the real ones by
// `tests/unit/database/live-activity.test.ts`, which imports both directly
// by relative path. Prior to BS#2147 review round 2 (finding 7), that drift
// test pinned only two of the four constants and never touched the loop
// bodies at all, so the real module's throw-on-exhaustion fix (findings 1+2)
// would have shipped invisible to every job suite that resolves
// `@wxyc/database` to this mock. Prior to review round 2, LOW finding 5, the
// resolvers and the error class were ALSO unpinned despite this comment's
// blanket "must stay BYTE-IDENTICAL" claim — this comment previously (and
// wrongly) implied full coverage on both occasions. Any edit to the real
// module's `buildWaitForQuietPeriod`/`buildDefaultSleep`/
// `resolveLiveActivityPauseMs`/`resolveLiveActivityMaxPauseMs`/
// `LiveActivityPauseCeilingExceededError` MUST be copied here verbatim,
// comments included, or the drift test fails.
export const LIVE_ACTIVITY_MIN_PAUSE_MS = 1_000;
export const LIVE_ACTIVITY_MAX_PAUSE_MS_DEFAULT = 1_800_000;
export const LIVE_ACTIVITY_MAX_PAUSE_MS_ENV = 'LIVE_ACTIVITY_MAX_PAUSE_MS';
export const LIVE_ACTIVITY_READ_PATH_CEILING_MS_DEFAULT = 5_000;
export const LIVE_ACTIVITY_READ_PATH_CEILING_MS_ENV = 'LIVE_ACTIVITY_READ_PATH_CEILING_MS';
export const LIVE_ACTIVITY_READ_PATH_URL = 'http://wxyc.info/playlists/recentEntries?v=2&n=50';
export type CheckReadPathFn = (ceilingMs: number) => Promise<boolean>;

export const resolveLiveActivityPauseMs = (
  raw: string | undefined,
  envName: string = 'LIVE_ACTIVITY_PAUSE_MS'
): number => {
  const resolved = requireNonNegativeInt(raw, envName, LIVE_ACTIVITY_PAUSE_MS_DEFAULT, { unit: 'ms' });
  if (resolved < LIVE_ACTIVITY_MIN_PAUSE_MS) {
    throw new Error(
      `Invalid ${envName}=${JSON.stringify(raw)}: must be >= ${LIVE_ACTIVITY_MIN_PAUSE_MS} (ms), or unset for the ` +
        `${LIVE_ACTIVITY_PAUSE_MS_DEFAULT}ms default. A value below the floor turns the cooperative-pause re-probe ` +
        'loop into a hot loop against the database instead of disabling it — use LIVE_ACTIVITY_LOOKBACK_SECONDS=0 ' +
        'to disable the DJ-activity pause, and LIVE_ACTIVITY_READ_PATH_CEILING_MS=0 to disable the read-path guard.'
    );
  }
  return resolved;
};

export const resolveLiveActivityMaxPauseMs = (
  raw: string | undefined,
  envName: string = LIVE_ACTIVITY_MAX_PAUSE_MS_ENV
): number =>
  requireNonNegativeInt(raw, envName, LIVE_ACTIVITY_MAX_PAUSE_MS_DEFAULT, {
    unit: 'ms',
    note: 'Cumulative pause budget for one waitForQuietPeriod call chain. 0 = uncapped; keep non-zero in production.',
  });

export class LiveActivityPauseCeilingExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveActivityPauseCeilingExceededError';
  }
}

export interface WaitForQuietPeriodPauseInfo {
  lookbackSeconds: number;
  pauseMs: number;
  pausedMs: number;
  reason: 'dj-activity' | 'read-path';
}

export interface WaitForQuietPeriodOptions {
  lookbackSeconds: number;
  pauseMs: number;
  probe?: CheckLiveActivityFn;
  shouldStop?: () => boolean;
  onPause?: (info: WaitForQuietPeriodPauseInfo) => void;
  onProbeError?: (err: unknown) => void;
  onBudgetExhausted?: (pausedMs: number) => void;
  readPathProbe?: CheckReadPathFn;
  readPathCeilingMs?: number;
  maxTotalPauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export const buildDefaultSleep = (shouldStop: () => boolean): ((ms: number) => Promise<void>) => {
  return async (ms: number): Promise<void> => {
    if (ms <= 0) return;
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (shouldStop()) return;
      const remaining = deadline - Date.now();
      const tick = Math.min(500, remaining);
      await new Promise<void>((resolve) => setTimeout(resolve, tick));
    }
  };
};

export const resolveLiveActivityReadPathCeilingMs = (
  raw: string | undefined,
  envName: string = LIVE_ACTIVITY_READ_PATH_CEILING_MS_ENV
): number =>
  requireNonNegativeInt(raw, envName, LIVE_ACTIVITY_READ_PATH_CEILING_MS_DEFAULT, {
    unit: 'ms',
    note: 'Latency ceiling for the read-path guard probe. 0 disables the guard; keep it on for any bulk flowsheet writer.',
  });

/**
 * One read-path probe (BS#2552): `GET LIVE_ACTIVITY_READ_PATH_URL` — the
 * fleet's own `?v=2&n=50` shape, never `/healthcheck`, which only tests DB
 * connectivity and stays green through exactly this failure. Resolves `true`
 * (degraded) on a non-2xx, on a response (headers plus body) slower than
 * `ceilingMs`, or on any error. It fails CLOSED, unlike the DJ-activity
 * probe: a timeout is the breach signal. Never throws. `fetchImpl` is
 * injectable for tests.
 */
export const checkReadPath = async (ceilingMs: number, fetchImpl: typeof fetch = fetch): Promise<boolean> => {
  try {
    const res = await fetchImpl(LIVE_ACTIVITY_READ_PATH_URL, { signal: AbortSignal.timeout(ceilingMs) });
    await res.arrayBuffer();
    return !res.ok;
  } catch {
    return true;
  }
};

export const describeQuietPeriodPause = (reason: WaitForQuietPeriodPauseInfo['reason']): string =>
  reason === 'read-path' ? 'flowsheet read path degraded' : 'live flowsheet activity detected';

export const buildWaitForQuietPeriod = (opts: WaitForQuietPeriodOptions): (() => Promise<boolean>) => {
  const {
    lookbackSeconds,
    pauseMs,
    probe = checkLiveActivity,
    shouldStop = () => false,
    onPause,
    onProbeError,
    onBudgetExhausted,
    readPathProbe = checkReadPath,
    readPathCeilingMs = resolveLiveActivityReadPathCeilingMs(process.env[LIVE_ACTIVITY_READ_PATH_CEILING_MS_ENV]),
    maxTotalPauseMs = LIVE_ACTIVITY_MAX_PAUSE_MS_DEFAULT,
    sleep = buildDefaultSleep(shouldStop),
    now = () => performance.now(),
  } = opts;

  let pausedMs = 0;

  const safeProbe = async (): Promise<boolean> => {
    try {
      return await probe(lookbackSeconds);
    } catch (err) {
      onProbeError?.(err);
      return false;
    }
  };

  // A healthy verdict is reused for `pauseMs`, so per-row callers send at most one probe per window. A breach is
  // never cached: every re-check during a pause probes again.
  let lastHealthyReadPathAt: number | null = null;

  const readPathDegraded = async (): Promise<boolean> => {
    if (lastHealthyReadPathAt !== null && now() - lastHealthyReadPathAt < pauseMs) {
      return false;
    }
    let degraded: boolean;
    try {
      degraded = await readPathProbe(readPathCeilingMs);
    } catch {
      degraded = true;
    }
    lastHealthyReadPathAt = degraded ? null : now();
    return degraded;
  };

  return async (): Promise<boolean> => {
    if (lookbackSeconds <= 0 && readPathCeilingMs <= 0) {
      return false;
    }

    while (true) {
      const loopStart = now();
      let reason: WaitForQuietPeriodPauseInfo['reason'] | null = null;
      if (lookbackSeconds > 0 && (await safeProbe())) {
        reason = 'dj-activity';
        // A healthy read-path verdict from before a DJ pause is stale once the DJ goes quiet.
        lastHealthyReadPathAt = null;
      } else if (readPathCeilingMs > 0 && (await readPathDegraded())) {
        reason = 'read-path';
      }
      if (reason === null) {
        return shouldStop();
      }
      if (shouldStop()) return true;

      if (maxTotalPauseMs > 0 && pausedMs >= maxTotalPauseMs) {
        onBudgetExhausted?.(pausedMs);
        throw new LiveActivityPauseCeilingExceededError(
          `Cooperative-pause budget exceeded: paused ${pausedMs}ms against a ${maxTotalPauseMs}ms ceiling ` +
            '(LIVE_ACTIVITY_MAX_PAUSE_MS); aborting instead of pausing indefinitely while DJs remain active or the read path stays degraded.'
        );
      }

      onPause?.({ lookbackSeconds, pauseMs, pausedMs, reason });
      await sleep(pauseMs);
      pausedMs += now() - loopStart;
    }
  };
};

// Stub of shared/database/src/concerts-recompute.ts's `recomputeHasResolvedSupport`
// (BS#1763). Consumers (jobs/concerts-artist-resolver's job.ts via its thin
// recompute.ts shim, jobs/concerts-artist-lml-resolver's job.ts directly) only
// need a controllable resolved value here — the real SQL-shape contract is
// pinned against the actual module by tests/unit/database/concerts-recompute.test.ts.
export type RecomputeOutcome = { updated: number; updated_true: number; updated_false: number };
export const recomputeHasResolvedSupport = jest
  .fn<() => Promise<RecomputeOutcome>>()
  .mockResolvedValue({ updated: 0, updated_true: 0, updated_false: 0 });

// Stub of shared/database/src/album-resolve.ts's `resolveLinkedAlbumId`
// (BS#1829, extracted from apps/backend/services/album-metadata-lookup.
// service.ts). Consumers (the service's thin re-export, scripts/
// seed-critic-reviews.ts, and eventually jobs/album-critic-reviews-etl)
// only need a controllable resolved value here — the real lookup-key +
// ORDER BY contract is pinned against the actual module by
// tests/unit/database/album-resolve.test.ts.
export const resolveLinkedAlbumId = jest
  .fn<(artistName: string, releaseTitle?: string) => Promise<number | null>>()
  .mockResolvedValue(null);

// Stub of shared/database/src/album-resolve.ts's `selectLinkedFlowsheetRow`
// (BS#1827, local-first playcut details — folded from a separate
// resolveLinkedFlowsheetBase into this combined-row shape in round 2 of the
// same slice, eliminating the two-query re-resolution race). The one
// consumer today (the service's thin re-export, read by
// apps/backend/controllers/proxy.controller.ts) only needs a controllable
// resolved value here — the real lookup-key + ORDER BY contract is pinned
// against the actual module by tests/unit/database/album-resolve.test.ts.
export interface LinkedFlowsheetRow {
  album_id: number;
  record_label: string | null;
  label_id: number | null;
  metadata_status: string;
}
export const selectLinkedFlowsheetRow = jest
  .fn<(artistName: string, releaseTitle?: string) => Promise<LinkedFlowsheetRow | null>>()
  .mockResolvedValue(null);

export { requirePositiveInt, requireNonNegativeInt } from '../../shared/database/src/env-parsers.js';
// BS#2173: re-exported (not re-declared) so the mock cannot drift from the real
// bin list. Safe because rotation-bin.ts is pure — no drizzle, no schema.ts,
// which is why that module exists separately from schema.ts in the first place.
export { ROTATION_BINS, parseRotationBin } from '../../shared/database/src/rotation-bin.js';
export type { RotationBin, RotationBinParse } from '../../shared/database/src/rotation-bin.js';
export type { IntParserOptions } from '../../shared/database/src/env-parsers.js';

// Same pure-module-path rationale: `advisory-lock-keys` (BS#2059) is a bare const map, so the
// mock forwards the real registry and a hand-copied one cannot drift.
export { ADVISORY_LOCK_KEYS, RETIRED_ADVISORY_LOCK_KEYS } from '../../shared/database/src/advisory-lock-keys.js';

// Same pure-module-path rationale as the env parsers above: `fold-artist-name`
// has no runtime deps, so re-exporting it directly (never via the `@wxyc/database`
// barrel) keeps `client.js` out of the mock. BS#2000's V/A arbiter layers the
// leading-anchored compilation rule on top of this exact fold so the SQL
// candidate net and the TS arbiter can't drift.
export { foldArtistName } from '../../shared/database/src/fold-artist-name.js';
export { foldedText, foldedTerm } from '../../shared/database/src/fold-text.js';

// Same pure-module-path rationale: `intArrayLiteral` (BS#2010) has no
// runtime deps either, so the unit tests for its six call sites see the
// REAL validating implementation, not a jest.fn() stub.
export { intArrayLiteral } from '../../shared/database/src/int-array-literal.js';

// Same pure-module-path rationale, and it matters more here than anywhere
// else in this block: `extractSqlState` exists precisely because a MOCK
// cannot reproduce drizzle's `DrizzleQueryError` wrapper, so a stub would
// let a consumer's test pass against a classifier that reads nothing in
// production — the exact defect the extraction was made to kill.
export {
  extractConstraintName,
  extractSqlState,
  isLockContentionError,
  LOCK_CONTENTION_SQLSTATES,
  SUB_DEADLOCK_LOCK_TIMEOUT_MS,
} from '../../shared/database/src/sqlstate.js';

// Same pure-module-path rationale for the PII-safe DJ-name chain (BS#2119
// review). It matters more here than for the other pure re-exports: a stub
// would let a consumer's test pass while the real chain disagrees, which is
// precisely the drift the extraction exists to prevent. The job tests assert
// their resolver AGAINST `resolveShowDjName`, so it must be the real one.
export {
  resolveDjDisplayName,
  showDjNameOverride,
  resolveShowDjName,
  deriveUserPublicName,
} from '../../shared/database/src/dj-name.js';

// The one list of filed intake states (BS#3164): the real module, a plain array with a type-only import of the schema. The
// two readers (intake.service and the album-reviews import) take it from @wxyc/database, and
// tests/unit/jobs/album-reviews-import/citation-skip.test.ts imports it from there under this double, so the export stays.
export { FILED_STATES } from '../../shared/database/src/intake-filed-states.js';

// Stubs of shared/database/src/staff-name.ts (BS#3051). Not a source re-export:
// the real module closes over the REAL `user` table, which would pull the real
// schema (and the real drizzle-orm it needs) into every suite that loads this
// mock. The decision itself — the fragment text and the fallback — is pinned
// against SOURCE in tests/unit/database/staff-name.test.ts.
export const AUTHOR_MAX = 128;
export const snapshotAuthor = (name: string | null | undefined) =>
  name == null ? null : [...name].slice(0, AUTHOR_MAX).join('');
export const staffNameSql = jest.fn(
  (account: { realName: unknown; name: unknown }) => sql`coalesce(${account.realName}, ${account.name})`
);
export const readStaffName = jest.fn((_handle: unknown, _userId: string): Promise<string | null> =>
  Promise.resolve(null)
);

// Stubs of shared/database/src/last-logged-show-entry.ts (BS#2118 sites
// 5/7/8). NOT re-exported from source, unlike the pure dj-name chain above:
// the real module closes over the REAL `flowsheet` schema object, while
// consumers' assertions here compare against the MOCK `flowsheet` defined in
// this file, so a source re-export would make every shape-pin compare two
// different column objects. These stubs mirror the real implementations
// exactly, over the mock's own table object.
//
// The real module's behavior — including that it renders byte-identically to
// the hand-written fragments it replaced, and that it rejects an unsafe
// alias — is covered against SOURCE in
// tests/unit/database/last-logged-show-entry.test.ts, which unmocks
// drizzle-orm and imports the module directly.
export const lastLoggedShowEntryOrderBy = (): readonly [unknown] => [desc(flowsheet.id)];
export const lastLoggedShowEntryOrderBySql = (alias?: string): unknown =>
  alias ? sql`${sql.raw(alias)}.id DESC` : sql`${flowsheet.id} DESC`;

// Re-export the pure `RawPair` TYPE from source (type-only — erased at
// compile time, no runtime import, so it can't pull in the module's `db`
// dependency below).
export type { RawPair } from '../../shared/database/src/freetext-enumerate.js';

// Self-contained MOCK of shared/database/src/freetext-enumerate.ts's
// `enumerateFreetextPairs` (BS#1799 extraction from
// jobs/catalog-popularity-freetext-resolve/job.ts). Can't re-export the VALUE
// from source the way the pure normalizers above are (contrast
// normalizeArtistName/freetextPairKey/etc.): its `./client.js` import is a bare
// relative specifier that the `^.*/shared/database/src/client(\.js)?$` mapper
// entry below does NOT match (that regex requires the literal specifier to
// already contain "/shared/database/src/client", which a same-directory `./`
// import never does) — re-exporting it would load the REAL
// shared/database/src/client.ts unconditionally at THIS file's own import
// time and throw on missing DB env vars for every suite that imports
// `@wxyc/database`. This mock instead calls straight through THIS file's own
// `db` mock (the same `db.transaction` -> two `db.execute` calls -> row-
// mapping shape as the real function) so job.ts's `runResolve` unit tests,
// which drive `db.execute` with a sequenced `mockResolvedValueOnce` queue,
// keep consuming it in the same order unchanged. The real SQL-shape contract
// is pinned against the actual module directly by
// tests/unit/database/freetext-enumerate.test.ts.
//
// Wrapped in `jest.fn(...)` (BS#1822) so job.test.ts can assert `runResolve`
// threads `options.minPlays` into this call (`.mock.calls`) without needing to
// duplicate the real floor/order-by SQL logic here — that contract is pinned
// against the actual module by tests/unit/database/freetext-enumerate.test.ts
// and the real-PG integration spec. `clearMocks: true` in jest.unit.config.ts
// resets `.mock.calls` between tests but preserves this factory-supplied
// implementation (only `mockReset()`, not `mockClear()`, would drop it).
export const enumerateFreetextPairs = jest.fn(
  async (_timeoutMs?: number, _minPlays?: number): Promise<Array<{ artist: string; album: string; song: string }>> => {
    return db.transaction(async (tx: unknown) => {
      const { execute } = tx as { execute: (arg: unknown) => Promise<unknown> };
      await execute({}); // SET LOCAL statement_timeout placeholder
      const rows = (await execute({})) as Array<{
        artist_name: string;
        album_title: string;
        track_title: string | null;
      }>;
      return rows.map((r) => ({
        artist: String(r.artist_name),
        album: String(r.album_title),
        song: (r.track_title ?? '').trim(),
      }));
    }) as unknown as Promise<Array<{ artist: string; album: string; song: string }>>;
  }
);

// Pure normalizers (no DB dependency) re-exported from source so consumer jobs
// resolving @wxyc/database via this mock still get the real implementation.
export { normalizeArtistName } from '../../shared/database/src/normalize-artist-name.js';
export { normalizeAlbumTitle } from '../../shared/database/src/normalize-album-title.js';
export {
  CO_BILL_DELIMITER,
  freetextPairKey,
  normalizeFreetextArtist,
} from '../../shared/database/src/freetext-norm.js';
export { NY_TIME_ZONE, nyCalendarDate, nyStartOfDay, nyWallClockToUtc } from '../../shared/database/src/ny-time.js';

// Self-contained STUB of shared/database/src/concerts-sql.ts. The real
// module imports schema.ts, which calls drizzle's `eq` at module scope (a
// view definition) — re-exporting it here would break every suite that
// per-file-mocks 'drizzle-orm' with a partial factory (e.g. the
// album-plays/popularity-refresh suites). The stub mirrors the real
// fragment under the tests/__mocks__/drizzle-orm.ts sql-tag shape; the
// REAL module's text and column bindings are pinned by
// tests/unit/database/concerts-sql.test.ts.
export const headliningArtistIdConflictClear = (): { sql: readonly string[]; values: unknown[] } => ({
  sql: ['CASE WHEN ', ' IS DISTINCT FROM excluded."headlining_artist_raw" THEN NULL ELSE ', ' END'],
  values: ['<concerts.headlining_artist_raw>', '<concerts.headlining_artist_id>'],
});

export const imageUrlConflictCoalesce = (): { sql: readonly string[]; values: unknown[] } => ({
  sql: ['COALESCE(excluded."image_url", ', ')'],
  values: ['<concerts.image_url>'],
});

// Mock types
export type AnonymousDevice = {
  id: number;
  deviceId: string;
  createdAt: Date;
  lastSeenAt: Date;
  blocked: boolean;
  blockedAt: Date | null;
  blockedReason: string | null;
  requestCount: number;
};

export type Label = {
  id: number;
  label_name: string;
  parent_label_id: number | null;
};

export type NewLabel = Partial<Label>;

export type FSEntry = {
  id: number;
  show_id: number | null;
  album_id: number | null;
  rotation_id: number | null;
  legacy_entry_id: number | null;
  entry_type: string;
  track_title: string | null;
  album_title: string | null;
  artist_name: string | null;
  record_label: string | null;
  label_id: number | null;
  play_order: number;
  request_flag: boolean;
  segue: boolean;
  message: string | null;
  add_time: Date;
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
  dj_name: string | null;
  linkage_source: string | null;
  linkage_confidence: number | null;
  linked_at: Date | null;
};

export type NewFSEntry = Partial<FSEntry>;
export type Show = Record<string, unknown>;
export type ShowDJ = Record<string, unknown>;
export type User = Record<string, unknown>;

export type BinEntry = {
  id: number;
  dj_id: string;
  album_id: number;
  track_title: string | null;
};
export type NewBinEntry = Omit<BinEntry, 'id'>;
export type NewShift = Record<string, unknown>;
