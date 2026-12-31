/** Read the two committed files a run is planned from (BS#2672). Pure. */

import { createHash } from 'node:crypto';

import { parseLabelEvidence, type EvidenceRow } from './evidence.js';
import type { Checksums, MappingRow } from './plan.js';

const MAPPING_HEADER = 'legacy_release_id\tlabel_name\tcompany_id\tcompany_ids\trotation_rows';

/** Both files, parsed, with the checksums of the bytes they were parsed from. */
export interface Files {
  mapping: MappingRow[];
  evidence: EvidenceRow[];
  checksums: Checksums;
}

/**
 * @param text - the whole of `label-mapping.tsv`; nothing in it is escaped
 * @throws on any other header, a missing final newline, a line without five
 *         fields, an id that is not a positive integer, or a record listed twice
 */
export function parseLabelMapping(text: string): MappingRow[] {
  const lines = text.split('\n');
  if (lines.shift() !== MAPPING_HEADER || lines.pop() !== '') {
    throw new Error('not a complete label-mapping.tsv: wrong header or missing final newline');
  }
  const seen = new Set<number>();
  return lines.map((line, i) => {
    const fields = line.split('\t');
    const legacyReleaseId = Number(fields[0]);
    if (fields.length !== 5 || !Number.isInteger(legacyReleaseId) || legacyReleaseId <= 0) {
      throw new Error(`malformed label-mapping.tsv line ${i + 2}`);
    }
    if (seen.has(legacyReleaseId)) {
      throw new Error(`label-mapping.tsv lists record ${legacyReleaseId} twice`);
    }
    seen.add(legacyReleaseId);
    return { legacyReleaseId, labelName: fields[1] };
  });
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Parse both files and take their checksums. */
export function parseFiles(mapping: Buffer, evidence: Buffer): Files {
  return {
    mapping: parseLabelMapping(mapping.toString('utf8')),
    evidence: parseLabelEvidence(evidence.toString('utf8')),
    checksums: { mappingSha256: sha256(mapping), evidenceSha256: sha256(evidence) },
  };
}
