import { describe, expect, it } from '@jest/globals';

import {
  checkGates,
  planFill,
  unrecorded,
  type Expected,
  type LiveRecord,
  type MappingRow,
  type Plan,
  type PlanInput,
} from '../../../../jobs/library-label-backfill/plan';

const record = (id: number, over: Partial<LiveRecord> = {}): LiveRecord => ({
  id,
  legacyReleaseId: id * 10,
  artistName: 'Juana Molina',
  alternateArtistName: null,
  albumArtist: null,
  albumTitle: 'DOGA',
  label: null,
  labelId: null,
  ...over,
});

const input = (over: Partial<PlanInput> = {}): PlanInput => ({
  mapping: [{ legacyReleaseId: 10, labelName: 'Sonamos' }],
  evidence: [{ legacyReleaseId: 10, rotationReleaseId: 1, artistName: 'Juana Molina', albumTitle: 'DOGA' }],
  records: [record(1)],
  labels: [],
  activeRotation: [],
  ...over,
});

/** Several listed records that all match the same row, one label name each. */
const many = (names: string[]): PlanInput =>
  input({
    mapping: names.map((labelName, i): MappingRow => ({ legacyReleaseId: (i + 1) * 10, labelName })),
    evidence: names.map((_, i) => ({
      legacyReleaseId: (i + 1) * 10,
      rotationReleaseId: i + 1,
      artistName: 'Juana Molina',
      albumTitle: 'DOGA',
    })),
    records: names.map((_, i) => record(i + 1)),
  });

describe('planFill', () => {
  it('plans a label for a record whose rotation row agrees', () => {
    const plan = planFill(input());

    expect(plan.writes).toEqual([{ id: 1, legacyReleaseId: 10, label: 'Sonamos', labelId: null }]);
    expect(plan.counts).toMatchObject({ listed: 1, found: 1, labelled: 0, passing: 1, planned: 1 });
  });

  it.each([
    ['a row that disagrees', { records: [record(1, { albumTitle: 'Segundo' })] }, { failedRule: 1, passing: 0 }],
    ['no rotation row', { evidence: [] }, { failedRule: 1, passing: 0 }],
    ['a record with a label', { records: [record(1, { label: 'Domino' })] }, { labelled: 1, passing: 1 }],
    ['a record with only a label id', { records: [record(1, { labelId: 4 })] }, { labelled: 1, passing: 1 }],
    ['a record with an empty label', { records: [record(1, { label: '' })] }, { labelled: 1, passing: 1 }],
    ['an id that does not exist', { records: [] }, { found: 0, missing: 1, passing: 0 }],
    [
      'a name that means no label',
      { mapping: [{ legacyReleaseId: 10, labelName: 'No Label' }] },
      { blankName: 1, passing: 1 },
    ],
    [
      'an active rotation row with another label',
      { activeRotation: [{ albumId: 1, label: 'Crammed Discs' }] },
      { rotationHeld: 1, passing: 1 },
    ],
  ])('leaves %s alone', (_case, over, counts) => {
    const plan = planFill(input(over as Partial<PlanInput>));

    expect(plan.writes).toEqual([]);
    expect(plan.counts).toMatchObject({ ...counts, planned: 0 });
  });

  it('skips ids in the range the Backend mints', () => {
    const plan = planFill(
      input({
        mapping: [{ legacyReleaseId: 1_000_000, labelName: 'Sonamos' }],
        records: [record(1, { legacyReleaseId: 1_000_000 })],
      })
    );

    expect(plan.writes).toEqual([]);
    expect(plan.counts).toMatchObject({ listed: 1, found: 0, backendRange: 1, missing: 0 });
  });

  it.each([
    ['the same label in another case', ' SONAMOS '],
    ['no label of its own', null],
    ['a blank label of its own', '  '],
  ])('fills a record whose active rotation row has %s', (_case, label) => {
    expect(planFill(input({ activeRotation: [{ albumId: 1, label }] })).writes).toHaveLength(1);
  });

  it.each([
    [
      'the row spelled like the most-used name',
      ['Drag City', 'Drag City', 'DRAG CITY'],
      [
        { id: 3, name: 'drag city' },
        { id: 9, name: 'Drag City' },
      ],
      { label: 'Drag City', labelId: 9 },
    ],
    [
      'else the lowest-id row equal without regard to case',
      ['Drag City'],
      [
        { id: 9, name: 'DRAG CITY' },
        { id: 3, name: 'drag city' },
      ],
      { label: 'drag city', labelId: 3 },
    ],
    [
      'else a new row with that spelling',
      ['drag city', 'Drag City', 'Drag City'],
      [],
      { label: 'Drag City', labelId: null },
    ],
    ['a tie by code-point order', ['drag city', 'Drag City'], [], { label: 'Drag City', labelId: null }],
    [
      'one spelling for every self-released name',
      ['s/r', 'Self Released'],
      [],
      { label: 'self-released', labelId: null },
    ],
  ])('writes one label per name: %s', (_case, names, labels, expected) => {
    const plan = planFill({ ...many(names), labels });

    expect(plan.writes).toHaveLength(names.length);
    for (const write of plan.writes) {
      expect(write).toMatchObject(expected);
    }
  });
});

describe('checkGates', () => {
  const expected: Expected = { mappingSha256: 'aa', evidenceSha256: 'bb', sharePercent: 90 };
  const actual = { mappingSha256: 'aa', evidenceSha256: 'bb' };
  const plan = (over: Partial<Plan['counts']> = {}, writes: Plan['writes'] = []): Plan => ({
    writes,
    counts: {
      listed: 100,
      found: 100,
      missing: 0,
      backendRange: 0,
      labelled: 0,
      failedRule: 10,
      blankName: 0,
      rotationHeld: 0,
      passing: 90,
      planned: writes.length,
      ...over,
    },
  });
  const write = (label: string, labelId: number | null = 1) => ({ id: 1, legacyReleaseId: 10, label, labelId });

  it('passes a plan that matches the record', () => {
    expect(checkGates(expected, actual, plan({}, [write('Sonamos')]))).toEqual([]);
  });

  it.each([
    ['the mapping checksum differs', { ...actual, mappingSha256: 'cc' }, plan({}, [write('a')]), /label-mapping.tsv/],
    [
      'the evidence checksum differs',
      { ...actual, evidenceSha256: 'cc' },
      plan({}, [write('a')]),
      /label-evidence.tsv/,
    ],
    ['the share is too low', actual, plan({ passing: 84 }, [write('a')]), /share/],
    ['the share is too high', actual, plan({ passing: 96 }, [write('a')]), /share/],
    ['no listed record is found', actual, plan({ found: 0, passing: 0 }, [write('a')]), /share/],
    ['one name has two label ids', actual, plan({}, [write('Merge', 1), write('merge', 2)]), /two label/],
    ['one name would be created twice', actual, plan({}, [write('Merge', null), write('MERGE', null)]), /two label/],
    ['a label is too long', actual, plan({}, [write('x'.repeat(129))]), /128/],
    ['a label is blank', actual, plan({}, [write('  ')]), /blank/],
    ['the plan is empty on an unlabelled catalog', actual, plan(), /empty/],
  ])('fails when %s', (_case, checksums, failing, message) => {
    const failures = checkGates(expected, checksums, failing);

    expect(failures).toEqual([expect.stringMatching(message)]);
  });

  it.each([85, 95])('accepts a share 5 points away (%i)', (passing) => {
    expect(checkGates(expected, actual, plan({ passing }, [write('a')]))).toEqual([]);
  });

  it('accepts an empty plan when the catalog is already filled', () => {
    expect(checkGates(expected, actual, plan({ labelled: 86, passing: 90 }))).toEqual([]);
  });

  it('accepts a label of exactly 128 characters, counted as the column counts them', () => {
    expect(checkGates(expected, actual, plan({}, [write('𝄞'.repeat(128))]))).toEqual([]);
  });

  it.each(['mappingSha256', 'evidenceSha256', 'sharePercent'] as const)('refuses while %s is not recorded', (key) => {
    expect(checkGates({ ...expected, [key]: null }, actual, plan({}, [write('a')]))).toEqual([
      expect.stringContaining(key),
    ]);
  });
});

describe('unrecorded', () => {
  it('names every constant still to be recorded', () => {
    expect(unrecorded({ mappingSha256: 'aa', evidenceSha256: null, sharePercent: null })).toEqual([
      expect.stringContaining('evidenceSha256'),
      expect.stringContaining('sharePercent'),
    ]);
  });
});
