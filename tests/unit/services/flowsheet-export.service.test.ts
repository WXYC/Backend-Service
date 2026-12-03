import type { Table } from 'drizzle-orm';
import {
  EXPORTABLE_TABLES,
  FLOWSHEET_COLUMN_POLICY,
  ROTATION_COLUMN_POLICY,
  SHOWS_COLUMN_POLICY,
  SPECIALTY_SHOWS_COLUMN_POLICY,
  TABLE_POLICIES,
  getExportedColumnNames,
  isExportableTable,
  projectExportRow,
  serializeExportNdjson,
} from '../../../apps/backend/services/flowsheet-export.service';

// Load real drizzle-orm + real schema (unit tests auto-mock both) so the allowlist
// exhaustiveness check runs against the actual PostgreSQL table definitions.
const realDrizzle = jest.requireActual<{
  getTableColumns: (table: Table) => Record<string, unknown>;
}>('drizzle-orm');
const realSchema = jest.requireActual<{
  flowsheet: Table;
  shows: Table;
  specialty_shows: Table;
  rotation: Table;
}>('../../../shared/database/src/schema');

describe('flowsheet-export column allowlist & PII guard', () => {
  const tables: Record<(typeof EXPORTABLE_TABLES)[number], Table> = {
    flowsheet: realSchema.flowsheet,
    shows: realSchema.shows,
    specialty_shows: realSchema.specialty_shows,
    rotation: realSchema.rotation,
  };

  it.each(EXPORTABLE_TABLES)('classifies every column in %s without omissions or stale keys', (tableName) => {
    const schemaCols = Object.keys(realDrizzle.getTableColumns(tables[tableName])).sort();
    const policyCols = Object.keys(TABLE_POLICIES[tableName]).sort();
    expect(policyCols).toEqual(schemaCols);
  });

  it('excludes PII and user-identifier columns from shows', () => {
    expect(SHOWS_COLUMN_POLICY.legacy_dj_name).toBe('exclude');
    expect(SHOWS_COLUMN_POLICY.primary_dj_id).toBe('exclude');
    expect(SHOWS_COLUMN_POLICY.legacy_dj_id).toBe('exclude');
    const exported = new Set(getExportedColumnNames('shows'));
    expect(exported.has('legacy_dj_name')).toBe(false);
    expect(exported.has('primary_dj_id')).toBe(false);
    expect(exported.has('legacy_dj_id')).toBe(false);
  });

  it('excludes bulky and internal columns from flowsheet', () => {
    expect(FLOWSHEET_COLUMN_POLICY.search_doc).toBe('exclude');
    expect(FLOWSHEET_COLUMN_POLICY.no_match_evidence).toBe('exclude');
    expect(FLOWSHEET_COLUMN_POLICY.artist_bio).toBe('exclude');
    expect(FLOWSHEET_COLUMN_POLICY.dj_name).toBe('export');
  });

  it('excludes internal UI and resolver columns from specialty_shows and rotation', () => {
    expect(SPECIALTY_SHOWS_COLUMN_POLICY.artwork).toBe('exclude');
    expect(ROTATION_COLUMN_POLICY.discogs_release_id_resolve_attempted_at).toBe('exclude');
  });

  it('projects only allowlisted keys and strips any extra fields on a row', () => {
    const row = {
      id: 42,
      specialty_id: 1,
      legacy_show_id: 99,
      dj_name_override: 'DJ Test',
      show_name: 'Late Night',
      request_mode: 'open',
      start_time: new Date('2026-12-01T00:00:00.000Z'),
      end_time: null,
      // Excluded PII fields injected to verify explicit projection strips them:
      legacy_dj_name: 'Real Legal Name',
      primary_dj_id: 'user_secret_123',
      legacy_dj_id: 777,
      email: 'dj@example.com',
    };

    const projected = projectExportRow('shows', row);
    expect(projected).toEqual({
      id: 42,
      specialty_id: 1,
      legacy_show_id: 99,
      dj_name_override: 'DJ Test',
      show_name: 'Late Night',
      request_mode: 'open',
      start_time: '2026-12-01T00:00:00.000Z',
      end_time: null,
    });
    expect('legacy_dj_name' in projected).toBe(false);
    expect('primary_dj_id' in projected).toBe(false);
    expect('email' in projected).toBe(false);
  });

  it('serializes NDJSON with one JSON object per line and empty string for empty pages', () => {
    expect(serializeExportNdjson('shows', [])).toBe('');
    const ndjson = serializeExportNdjson('specialty_shows', [
      {
        id: 1,
        specialty_name: 'Backyard BBQ',
        description: 'Local music',
        slug: 'bbq',
        short_name: 'BBQ',
        tagline: 'NC bands',
        logs_playcuts: true,
        active: true,
        artwork: { secret: 'ignored' },
      },
    ]);
    const lines = ndjson.trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.specialty_name).toBe('Backyard BBQ');
    expect(parsed.artwork).toBeUndefined();
  });

  it('validates exportable table names', () => {
    expect(isExportableTable('flowsheet')).toBe(true);
    expect(isExportableTable('shows')).toBe(true);
    expect(isExportableTable('specialty_shows')).toBe(true);
    expect(isExportableTable('rotation')).toBe(true);
    expect(isExportableTable('auth_user')).toBe(false);
    expect(isExportableTable('show_djs')).toBe(false);
    expect(isExportableTable(undefined)).toBe(false);
  });
});
