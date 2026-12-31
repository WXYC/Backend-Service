/**
 * The per-rotation-row evidence behind `label-mapping.tsv` (BS#2672).
 *
 * A rotation row's link to a library record is not curated, so a later step
 * compares each row's own artist and title with the live record. This suite
 * pins which rows are written, and that their text survives the file intact.
 */

import {
  companyIdOf,
  escapeTsvField,
  formatLabelEvidence,
  parseLabelEvidence,
  toEvidenceRow,
  unescapeTsvField,
  type EvidenceRow,
} from '../../../../jobs/library-label-backfill/evidence';
import type { Company } from '../../../../jobs/library-label-backfill/resolve';
import type { DumpRow } from '../../../../jobs/library-label-backfill/dump';

const companies = new Map<number, Company>([
  [10, { id: 10, name: 'Sonamos' }],
  [11, { id: 11, name: 'Drag City' }],
]);

/** A `ROTATION_RELEASE` row with only the columns the evidence reads. */
const dumpRow = (id: number, artist: string | null, title: string | null, companyId: string | null): DumpRow => {
  const row: DumpRow = Array<string | null>(22).fill(null);
  row[0] = String(id);
  row[1] = artist;
  row[3] = title;
  row[7] = companyId;
  return row;
};

const evidenceRow = (
  legacyReleaseId: number,
  rotationReleaseId: number,
  artistName = 'a',
  albumTitle = 'b'
): EvidenceRow => ({ legacyReleaseId, rotationReleaseId, artistName, albumTitle });

const HEADER = 'legacy_release_id\trotation_release_id\tartist_name\talbum_title\n';

describe('companyIdOf', () => {
  it.each([
    ['10', 10],
    [null, null],
    ['0', null],
    ['9999', null],
    ['', null],
  ])('reads COMPANY_ID %p as %p', (raw, expected) => {
    expect(companyIdOf(dumpRow(1, 'a', 'b', raw), companies)).toBe(expected);
  });
});

describe('toEvidenceRow', () => {
  it('reads the ids and the row’s own artist and title', () => {
    expect(toEvidenceRow(dumpRow(7, 'Juana Molina', 'DOGA', '10'), 500)).toEqual(
      evidenceRow(500, 7, 'Juana Molina', 'DOGA')
    );
  });

  it('reads a NULL artist and title as empty', () => {
    expect(toEvidenceRow(dumpRow(7, null, null, '10'), 500)).toEqual(evidenceRow(500, 7, '', ''));
  });
});

describe('formatLabelEvidence', () => {
  it('sorts by legacy_release_id then rotation_release_id, numerically', () => {
    const rows = [
      evidenceRow(100, 30, 'Stereolab', 'Dots and Loops'),
      evidenceRow(9, 100, 'Jessica Pratt', 'On Your Own Love Again'),
      evidenceRow(100, 4, 'Stereolab', 'Dots & Loops'),
    ];
    expect(formatLabelEvidence(rows, new Set([9, 100]))).toBe(
      `${HEADER}9\t100\tJessica Pratt\tOn Your Own Love Again\n100\t4\tStereolab\tDots & Loops\n100\t30\tStereolab\tDots and Loops\n`
    );
  });

  it('leaves out the rows of a record outside the resolved set', () => {
    const rows = [evidenceRow(100, 1), evidenceRow(200, 2)];
    expect(formatLabelEvidence(rows, new Set([200]))).toBe(`${HEADER}200\t2\ta\tb\n`);
  });
});

const AWKWARD = [
  'tab\there',
  'line\nbreak',
  'carriage\r\nreturn',
  'back\\slash',
  'literal \\t \\n is not a tab',
  'trailing backslash\\',
  '"double" and \'single\' quotes',
  'Nilüfer Yanya / Csillagrablók / Hermanos Gutiérrez',
  '  padded  ',
  '',
];

describe('TSV escaping', () => {
  it('leaves ordinary text, quotes and accents as they are', () => {
    expect(escapeTsvField('Sonic "Youth" Gutiérrez')).toBe('Sonic "Youth" Gutiérrez');
  });

  it.each(['\\q', 'dangling\\'])('rejects the malformed field %p', (field) => {
    expect(() => unescapeTsvField(field)).toThrow(/escape/);
  });
});

describe('parseLabelEvidence', () => {
  it('returns what formatLabelEvidence was given', () => {
    const rows = AWKWARD.map((value, i) => ({
      legacyReleaseId: 1,
      rotationReleaseId: i + 1,
      artistName: value,
      albumTitle: AWKWARD[AWKWARD.length - 1 - i],
    }));
    const text = formatLabelEvidence(rows, new Set([1]));
    expect(text.split('\n')).toHaveLength(rows.length + 2);
    expect(text).not.toContain('\r');
    expect(parseLabelEvidence(text)).toEqual(rows);
  });

  it('reads a header-only file as no rows', () => {
    expect(parseLabelEvidence(HEADER)).toEqual([]);
  });

  it.each([
    ['an empty file', ''],
    ['another header', 'legacy_release_id\tlabel_name\n'],
    ['a truncated file', `${HEADER}1\t2\ta\tb`],
    ['a short line', `${HEADER}1\t2\ta\n`],
    ['a long line', `${HEADER}1\t2\ta\tb\tc\n`],
    ['a non-numeric id', `${HEADER}x\t2\ta\tb\n`],
    ['an empty id', `${HEADER}1\t\ta\tb\n`],
  ])('throws on %s', (_case, text) => {
    expect(() => parseLabelEvidence(text)).toThrow();
  });
});
