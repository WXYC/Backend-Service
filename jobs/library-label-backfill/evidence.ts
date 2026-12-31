/**
 * The per-rotation-row evidence behind `label-mapping.tsv` (BS#2672).
 *
 * The link from a `ROTATION_RELEASE` row to a library record is not a curated
 * fact, and some links are wrong. `label-mapping.tsv` holds only ids and label
 * names, so this second file carries each supplying row's own artist and title
 * for a later step to compare with the live record.
 *
 * The file is a header line and one line per row, four tab-separated fields,
 * every line ending in `\n`. In the two text fields a backslash, tab, line feed
 * and carriage return are written as `\\`, `\t`, `\n` and `\r`; everything else
 * is verbatim. {@link parseLabelEvidence} reverses it.
 */

import type { DumpRow } from './dump';
import type { Company } from './resolve';

/** 0-based `ROTATION_RELEASE` column positions, per the table's DDL in the dump. */
const RR_ID = 0;
const RR_ARTIST_PRESENTATION_NAME = 1;
const RR_TITLE = 3;
const RR_COMPANY_ID = 7;

const HEADER = 'legacy_release_id\trotation_release_id\tartist_name\talbum_title';

/** One rotation row that supplied a label to a library record. */
export interface EvidenceRow {
  /** `ROTATION_RELEASE.LIBRARY_RELEASE_ID`. */
  legacyReleaseId: number;
  /** `ROTATION_RELEASE.ID`. */
  rotationReleaseId: number;
  /** `ROTATION_RELEASE.ARTIST_PRESENTATION_NAME`, untrimmed; `''` for NULL. */
  artistName: string;
  /** `ROTATION_RELEASE.TITLE`, untrimmed; `''` for NULL. */
  albumTitle: string;
}

/**
 * The row's `COMPANY_ID` when it resolves to a named `COMPANY` row.
 *
 * @param row - a `ROTATION_RELEASE` row
 * @param companies - `COMPANY_ID` → row, holding only rows with a name
 */
export function companyIdOf(row: DumpRow, companies: ReadonlyMap<number, Company>): number | null {
  const raw = row[RR_COMPANY_ID];
  const id = raw === null ? Number.NaN : Number(raw);
  return Number.isInteger(id) && id > 0 && companies.has(id) ? id : null;
}

/**
 * Read a `ROTATION_RELEASE` row that supplied a label as evidence. The caller
 * decides that it did: the row names a library record and its company resolves.
 *
 * @param row - a `ROTATION_RELEASE` row
 * @param legacyReleaseId - the library record the row names
 */
export function toEvidenceRow(row: DumpRow, legacyReleaseId: number): EvidenceRow {
  return {
    legacyReleaseId,
    rotationReleaseId: Number(row[RR_ID]),
    artistName: row[RR_ARTIST_PRESENTATION_NAME] ?? '',
    albumTitle: row[RR_TITLE] ?? '',
  };
}

const ESCAPES = new Map([
  ['\\', '\\\\'],
  ['\t', '\\t'],
  ['\n', '\\n'],
  ['\r', '\\r'],
]);
const UNESCAPES = new Map([...ESCAPES].map(([raw, escaped]) => [escaped, raw]));

/** Make a text value safe to sit in one field of one line. */
export function escapeTsvField(value: string): string {
  return value.replace(/[\\\t\n\r]/g, (c) => ESCAPES.get(c) ?? c);
}

/**
 * Reverse {@link escapeTsvField}.
 *
 * @throws on a backslash that does not start one of its four escapes
 */
export function unescapeTsvField(field: string): string {
  return field.replace(/\\[\s\S]?/g, (escaped) => {
    const raw = UNESCAPES.get(escaped);
    if (raw === undefined) {
      throw new Error(`unknown escape ${JSON.stringify(escaped)} in TSV field`);
    }
    return raw;
  });
}

/**
 * Render `label-evidence.tsv`.
 *
 * @param rows - candidate rows, in any order
 * @param resolved - `legacy_release_id`s written to `label-mapping.tsv`; rows of
 *                   any other record are left out
 * @returns the file's text, sorted by `legacy_release_id` then
 *          `rotation_release_id`
 */
export function formatLabelEvidence(rows: readonly EvidenceRow[], resolved: ReadonlySet<number>): string {
  const lines = rows
    .filter((r) => resolved.has(r.legacyReleaseId))
    .sort((a, b) => a.legacyReleaseId - b.legacyReleaseId || a.rotationReleaseId - b.rotationReleaseId)
    .map((r) =>
      [r.legacyReleaseId, r.rotationReleaseId, escapeTsvField(r.artistName), escapeTsvField(r.albumTitle)].join('\t')
    );
  return [HEADER, ...lines].join('\n') + '\n';
}

/**
 * Read the text of `label-evidence.tsv`.
 *
 * @param text - the whole file
 * @returns one entry per data line, in file order
 * @throws on any other header, a missing final newline, a line without four
 *         fields, a non-positive or non-integer id, or a malformed escape
 */
export function parseLabelEvidence(text: string): EvidenceRow[] {
  const lines = text.split('\n');
  if (lines.shift() !== HEADER || lines.pop() !== '') {
    throw new Error('not a complete label-evidence.tsv: wrong header or missing final newline');
  }
  return lines.map((line, i) => {
    const fields = line.split('\t');
    const [legacyReleaseId, rotationReleaseId] = [Number(fields[0]), Number(fields[1])];
    if (fields.length !== 4 || ![legacyReleaseId, rotationReleaseId].every((id) => Number.isInteger(id) && id > 0)) {
      throw new Error(`malformed label-evidence.tsv line ${i + 2}`);
    }
    return {
      legacyReleaseId,
      rotationReleaseId,
      artistName: unescapeTsvField(fields[2]),
      albumTitle: unescapeTsvField(fields[3]),
    };
  });
}
