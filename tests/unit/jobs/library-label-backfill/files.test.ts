import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';

import { LABEL_REFERENCES } from '../../../../apps/backend/services/label-references.service';
import { EXPECTED } from '../../../../jobs/library-label-backfill/expected';
import { parseFiles, parseLabelMapping } from '../../../../jobs/library-label-backfill/files';
import { LABEL_REFERENCE_TABLES } from '../../../../jobs/library-label-backfill/plan';

const HEADER = 'legacy_release_id\tlabel_name\tcompany_id\tcompany_ids\trotation_rows\n';
const EVIDENCE = 'legacy_release_id\trotation_release_id\tartist_name\talbum_title\n27\t1\tJuana Molina\tDOGA\n';
const JOB_DIR = join(__dirname, '../../../../jobs/library-label-backfill');

describe('parseLabelMapping', () => {
  it('reads each record and its label', () => {
    expect(parseLabelMapping(`${HEADER}27\tSonamos\t1\t1\t1\n28\t"Shadow"\t2\t2,3\t4\n`)).toEqual([
      { legacyReleaseId: 27, labelName: 'Sonamos' },
      { legacyReleaseId: 28, labelName: '"Shadow"' },
    ]);
  });

  it.each([
    ['another header', 'a\tb\n', /header/],
    ['no final newline', `${HEADER}27\tSonamos\t1\t1\t1`, /newline/],
    ['a short line', `${HEADER}27\tSonamos\n`, /line 2/],
    ['an id that is not a number', `${HEADER}x\tSonamos\t1\t1\t1\n`, /line 2/],
    ['a record twice', `${HEADER}27\tA\t1\t1\t1\n27\tB\t2\t2\t1\n`, /twice/],
  ])('refuses %s', (_case, text, message) => {
    expect(() => parseLabelMapping(text)).toThrow(message);
  });
});

describe('parseFiles', () => {
  it('parses both files and takes their checksums', () => {
    const mapping = `${HEADER}27\tSonamos\t1\t1\t1\n`;
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');

    const files = parseFiles(Buffer.from(mapping), Buffer.from(EVIDENCE));

    expect(files.mapping).toHaveLength(1);
    expect(files.evidence).toHaveLength(1);
    expect(files.checksums).toEqual({ mappingSha256: sha(mapping), evidenceSha256: sha(EVIDENCE) });
  });
});

describe('the recorded constants', () => {
  it('hold the checksums of the committed files', () => {
    const [mapping, evidence] = ['label-mapping.tsv', 'label-evidence.tsv'].map((f) => readFileSync(join(JOB_DIR, f)));

    expect(EXPECTED).toMatchObject(parseFiles(mapping, evidence).checksums);
  });
});

describe('the tables undo looks in before removing a label', () => {
  it('are every table the labels service counts as referring to one', () => {
    expect([...LABEL_REFERENCE_TABLES].sort()).toEqual(LABEL_REFERENCES.map((r) => r.source).sort());
  });
});
