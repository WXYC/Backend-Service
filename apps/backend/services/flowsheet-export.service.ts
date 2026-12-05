/**
 * Allowlisted, keyset-paginated NDJSON export of flowsheet, shows, specialty_shows, and rotation
 * for the read-only catalog-explorer service (WXYC/catalog-explorer).
 *
 * Every column on each exported table must be explicitly classified as `'export'` or `'exclude'`
 * below. TypeScript enforces exhaustiveness against the Drizzle schema at compile time, and
 * `tests/unit/services/flowsheet-export.service.test.ts` enforces it at runtime against
 * `getTableColumns(...)` so a newly added PII or internal column can never leak by default.
 *
 * Excluded columns include `shows.legacy_dj_name` (839 known real-name rows per `docs/pii.md`),
 * `shows.primary_dj_id` / `shows.legacy_dj_id` (user identifiers), and all `auth_*` / `show_djs`
 * tables (never exported).
 */

import { and, asc, gt, lte } from 'drizzle-orm';
import { db, flowsheet, rotation, shows, specialty_shows } from '@wxyc/database';

export type ColumnPolicy = 'export' | 'exclude';

export const FLOWSHEET_COLUMN_POLICY = {
  // Exported music/broadcast metadata (PII-free; dj_name was scrubbed of legal names in BS#2281)
  id: 'export',
  show_id: 'export',
  album_id: 'export',
  legacy_release_id: 'export',
  rotation_id: 'export',
  entry_type: 'export',
  track_title: 'export',
  track_position: 'export',
  album_title: 'export',
  artist_name: 'export',
  record_label: 'export',
  label_id: 'export',
  play_order: 'export',
  request_flag: 'export',
  segue: 'export',
  message: 'export',
  spotlight_role: 'export',
  spotlight_name: 'export',
  add_time: 'export',
  radio_hour: 'export',
  dj_name: 'export',
  release_year: 'export',
  composer: 'export',
  // Excluded: bulky/redundant enrichment fields, internal pipeline markers, PG search artifact
  legacy_entry_id: 'exclude',
  updated_at: 'exclude',
  artwork_url: 'exclude',
  discogs_url: 'exclude',
  spotify_url: 'exclude',
  apple_music_url: 'exclude',
  youtube_music_url: 'exclude',
  bandcamp_url: 'exclude',
  soundcloud_url: 'exclude',
  artist_bio: 'exclude',
  artist_wikipedia_url: 'exclude',
  linkage_source: 'exclude',
  linkage_confidence: 'exclude',
  linked_at: 'exclude',
  composer_source: 'exclude',
  legacy_link_attempted_at: 'exclude',
  metadata_attempt_at: 'exclude',
  metadata_status: 'exclude',
  enriching_since: 'exclude',
  no_match_recheck_attempted_at: 'exclude',
  no_match_evidence: 'exclude',
  search_doc: 'exclude',
} as const satisfies Record<keyof typeof flowsheet.$inferSelect, ColumnPolicy>;

export const SHOWS_COLUMN_POLICY = {
  id: 'export',
  specialty_id: 'export',
  legacy_show_id: 'export',
  dj_name_override: 'export',
  show_name: 'export',
  request_mode: 'export',
  start_time: 'export',
  end_time: 'export',
  // Excluded: user IDs and legacy_dj_name (839 known real-name rows per docs/pii.md)
  primary_dj_id: 'exclude',
  legacy_dj_name: 'exclude',
  legacy_dj_id: 'exclude',
} as const satisfies Record<keyof typeof shows.$inferSelect, ColumnPolicy>;

export const SPECIALTY_SHOWS_COLUMN_POLICY = {
  id: 'export',
  specialty_name: 'export',
  description: 'export',
  slug: 'export',
  short_name: 'export',
  tagline: 'export',
  logs_playcuts: 'export',
  active: 'export',
  // Excluded: UI configuration JSON and internal timestamps
  add_date: 'exclude',
  last_modified: 'exclude',
  default_spotlight_role: 'exclude',
  default_request_mode: 'exclude',
  artwork: 'exclude',
  accent_color: 'exclude',
  slots: 'exclude',
} as const satisfies Record<keyof typeof specialty_shows.$inferSelect, ColumnPolicy>;

export const ROTATION_COLUMN_POLICY = {
  id: 'export',
  album_id: 'export',
  legacy_library_release_id: 'export',
  rotation_bin: 'export',
  add_date: 'export',
  kill_date: 'export',
  artist_name: 'export',
  album_title: 'export',
  record_label: 'export',
  format_id: 'export',
  label_id: 'export',
  discogs_release_id: 'export',
  // Excluded: internal workflow / resolver markers
  moved_from_rotation_id: 'exclude',
  legacy_rotation_id: 'exclude',
  discogs_release_id_source: 'exclude',
  discogs_release_id_resolve_attempted_at: 'exclude',
  tracklist_lookup_attempted_at: 'exclude',
  lml_identity_id: 'exclude',
  card_id: 'exclude',
} as const satisfies Record<keyof typeof rotation.$inferSelect, ColumnPolicy>;

export const EXPORTABLE_TABLES = ['flowsheet', 'shows', 'specialty_shows', 'rotation'] as const;
export type ExportableTable = (typeof EXPORTABLE_TABLES)[number];

export const DEFAULT_EXPORT_LIMIT = 50_000;
export const MAX_EXPORT_LIMIT = 50_000;

export const TABLE_POLICIES: Record<ExportableTable, Record<string, ColumnPolicy>> = {
  flowsheet: FLOWSHEET_COLUMN_POLICY,
  shows: SHOWS_COLUMN_POLICY,
  specialty_shows: SPECIALTY_SHOWS_COLUMN_POLICY,
  rotation: ROTATION_COLUMN_POLICY,
};

const TABLE_SCHEMAS = {
  flowsheet,
  shows,
  specialty_shows,
  rotation,
} as const;

export function isExportableTable(value: unknown): value is ExportableTable {
  return typeof value === 'string' && (EXPORTABLE_TABLES as readonly string[]).includes(value);
}

export function getExportedColumnNames(tableName: ExportableTable): string[] {
  const policy = TABLE_POLICIES[tableName];
  return Object.entries(policy)
    .filter(([, decision]) => decision === 'export')
    .map(([col]) => col);
}

function buildSelectProjection(tableName: ExportableTable): Record<string, unknown> {
  const tableColumns = TABLE_SCHEMAS[tableName] as unknown as Record<string, unknown>;
  const projection: Record<string, unknown> = {};
  for (const col of getExportedColumnNames(tableName)) {
    projection[col] = tableColumns[col];
  }
  return projection;
}

export function projectExportRow(tableName: ExportableTable, row: Record<string, unknown>): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const col of getExportedColumnNames(tableName)) {
    const val = row[col];
    projected[col] = val instanceof Date ? val.toISOString() : (val ?? null);
  }
  return projected;
}

export function serializeExportNdjson(tableName: ExportableTable, rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return '';
  return `${rows.map((row) => JSON.stringify(projectExportRow(tableName, row))).join('\n')}\n`;
}

export interface FlowsheetExportPage {
  ndjson: string;
  rowCount: number;
  nextCursor: number | null;
}

/**
 * Fetch one keyset-paginated page (`id > afterId`, optionally `id <= maxId`) of an allowlisted
 * table, selecting and projecting only columns marked `'export'` in `TABLE_POLICIES`.
 */
export async function getExportPage(
  tableName: ExportableTable,
  afterId: number,
  limit: number,
  maxId?: number
): Promise<FlowsheetExportPage> {
  const table = TABLE_SCHEMAS[tableName];
  const projection = buildSelectProjection(tableName);
  const whereClause = maxId !== undefined ? and(gt(table.id, afterId), lte(table.id, maxId)) : gt(table.id, afterId);

  const fetched = (await db
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .select(projection as any)
    .from(table)
    .where(whereClause)
    .orderBy(asc(table.id))
    .limit(limit + 1)) as Record<string, unknown>[];

  const hasMore = fetched.length > limit;
  const pageRows = hasMore ? fetched.slice(0, limit) : fetched;
  const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : undefined;
  const nextCursor = hasMore && lastRow ? Number(lastRow.id) : null;

  return {
    ndjson: serializeExportNdjson(tableName, pageRows),
    rowCount: pageRows.length,
    nextCursor,
  };
}
