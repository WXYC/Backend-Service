/**
 * Read what the rule's measurement needs from the archived tubafrenzy dump
 * (BS#2672): the listed library records as the archive holds them, and the
 * rotation rows that supplied each one a label.
 *
 * Column positions are read from each table's own `CREATE TABLE` in the dump. A
 * column added after a table was created sits at its end, so a position written
 * down from any other copy of the schema may be wrong.
 */

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';

import { loadCompanies } from './companies.js';
import type { CatalogRecord } from './corroborate.js';
import { iterTableRows } from './dump.js';
import { companyIdOf, toEvidenceRow, type EvidenceRow } from './evidence.js';

const TABLES = ['COMPANY', 'LIBRARY_CODE', 'LIBRARY_RELEASE', 'ROTATION_RELEASE'] as const;
type Table = (typeof TABLES)[number];

/** Positions `evidence.ts` reads by number, checked against the DDL. */
const EVIDENCE_COLUMNS: ReadonlyArray<[string, number]> = [
  ['ID', 0],
  ['ARTIST_PRESENTATION_NAME', 1],
  ['TITLE', 3],
  ['COMPANY_ID', 7],
];

/** Each wanted table's column names, in order, from the dump's DDL. */
async function readColumns(dumpPath: string): Promise<Map<string, string[]>> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator-supplied dump path, read-only
  const input = createReadStream(dumpPath).pipe(createGunzip());
  const columns = new Map<string, string[]>();
  let current: string[] | null = null;

  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    const created = /^CREATE TABLE `(\w+)` \(/.exec(line);
    if (created) {
      current = (TABLES as readonly string[]).includes(created[1]) ? [] : null;
      if (current) {
        columns.set(created[1], current);
      }
    } else if (current) {
      const column = /^\s*`(\w+)` /.exec(line);
      if (column) {
        current.push(column[1]);
      } else if (line.startsWith(')')) {
        current = null;
        if (columns.size === TABLES.length) {
          break;
        }
      }
    }
  }
  input.destroy();
  return columns;
}

/** What {@link loadArchive} reads, both keyed on `legacy_release_id`. */
export interface Archive {
  /** The listed records that exist in the dump. */
  records: Map<number, CatalogRecord>;
  /** The rotation rows naming a listed record whose company resolves. */
  evidence: Map<number, EvidenceRow[]>;
}

/**
 * @param dumpPath - the gzipped mysqldump
 * @param listed - the `legacy_release_id`s to read
 * @throws when a table has no DDL, a required column is missing, or a
 *         `ROTATION_RELEASE` column `evidence.ts` reads has moved
 */
export async function loadArchive(dumpPath: string, listed: ReadonlySet<number>): Promise<Archive> {
  const columns = await readColumns(dumpPath);
  const columnsOf = (table: Table): string[] => {
    const found = columns.get(table);
    if (!found) {
      throw new Error(`no CREATE TABLE for ${table} in ${dumpPath}`);
    }
    return found;
  };
  const position = (table: Table, column: string): number => {
    const at = columnsOf(table).indexOf(column);
    if (at === -1) {
      throw new Error(`${table} has no column ${column}`);
    }
    return at;
  };
  for (const [column, expected] of EVIDENCE_COLUMNS) {
    if (position('ROTATION_RELEASE', column) !== expected) {
      throw new Error(`ROTATION_RELEASE.${column} is not at position ${expected}, where evidence.ts reads it`);
    }
  }

  const { companies } = await loadCompanies(dumpPath, {
    id: position('COMPANY', 'ID'),
    name: position('COMPANY', 'NAME'),
  });

  const artists = new Map<string, string | null>();
  const codeId = position('LIBRARY_CODE', 'ID');
  const presentationName = position('LIBRARY_CODE', 'PRESENTATION_NAME');
  for await (const row of iterTableRows(dumpPath, 'LIBRARY_CODE')) {
    artists.set(row[codeId] ?? '', row[presentationName]);
  }

  const records = new Map<number, CatalogRecord>();
  const release = {
    id: position('LIBRARY_RELEASE', 'ID'),
    title: position('LIBRARY_RELEASE', 'TITLE'),
    codeId: position('LIBRARY_RELEASE', 'LIBRARY_CODE_ID'),
    // Later additions: a dump without them simply has no such names.
    alternateArtist: columnsOf('LIBRARY_RELEASE').indexOf('ALTERNATE_ARTIST_NAME'),
    albumArtist: columnsOf('LIBRARY_RELEASE').indexOf('ALBUM_ARTIST'),
  };
  for await (const row of iterTableRows(dumpPath, 'LIBRARY_RELEASE')) {
    const id = Number(row[release.id]);
    if (!listed.has(id)) {
      continue;
    }
    records.set(id, {
      artistName: artists.get(row[release.codeId] ?? '') ?? null,
      alternateArtistName: row[release.alternateArtist] ?? null,
      albumArtist: row[release.albumArtist] ?? null,
      albumTitle: row[release.title],
    });
  }

  const evidence = new Map<number, EvidenceRow[]>();
  const libraryReleaseId = position('ROTATION_RELEASE', 'LIBRARY_RELEASE_ID');
  for await (const row of iterTableRows(dumpPath, 'ROTATION_RELEASE')) {
    const id = Number(row[libraryReleaseId]);
    if (!listed.has(id) || companyIdOf(row, companies) === null) {
      continue;
    }
    const rows = evidence.get(id) ?? [];
    rows.push(toEvidenceRow(row, id));
    evidence.set(id, rows);
  }

  return { records, evidence };
}
