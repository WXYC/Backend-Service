/**
 * Decide what a run writes, and whether it may write at all (BS#2672).
 * Everything here is pure; `run.ts` reads the rows and does the writing.
 */

import { recordPasses, type CatalogRecord } from './corroborate.js';
import type { EvidenceRow } from './evidence.js';
import { foldCompanyName, groupLabelNames } from './resolve.js';

/** `legacy_release_id`s from here up are minted by the Backend and are never listed records. */
export const BACKEND_ID_FLOOR = 1_000_000;
/** The width of `library.label` and `labels.label_name`, in characters. */
const LABEL_MAX_LENGTH = 128;
/** How far, in percentage points, a run's share may be from the measured one. */
const SHARE_TOLERANCE = 5;

/** One line of `label-mapping.tsv`. */
export interface MappingRow {
  legacyReleaseId: number;
  labelName: string;
}

/** A listed record as the catalog holds it now. */
export interface LiveRecord extends CatalogRecord {
  /** `library.id`. */
  id: number;
  legacyReleaseId: number;
  label: string | null;
  labelId: number | null;
}

/** A `labels` row. */
export interface LabelRow {
  id: number;
  name: string;
}

/** An active rotation row of a record. */
export interface RotationLabel {
  albumId: number;
  /** `rotation.record_label`, the row's own text. */
  label: string | null;
}

export interface PlanInput {
  mapping: readonly MappingRow[];
  evidence: readonly EvidenceRow[];
  records: readonly LiveRecord[];
  labels: readonly LabelRow[];
  activeRotation: readonly RotationLabel[];
}

export interface PlannedWrite {
  /** `library.id`. */
  id: number;
  legacyReleaseId: number;
  label: string;
  /** The `labels` row to point at, or `null` when this run has to create it. */
  labelId: number | null;
}

export interface PlanCounts {
  listed: number;
  /** Listed records that exist in the catalog. The share is `passing / found`. */
  found: number;
  missing: number;
  /** Listed ids of {@link BACKEND_ID_FLOOR} and up, which are skipped. */
  backendRange: number;
  /** Found records that already have a label. */
  labelled: number;
  /** Unlabelled records no rotation row supports. */
  failedRule: number;
  /** Supported records whose name says there is no label. */
  blankName: number;
  /** Supported records an active rotation row holds back. */
  rotationHeld: number;
  /** Labelled records, plus unlabelled ones the rule supports. */
  passing: number;
  planned: number;
}

export interface Plan {
  writes: PlannedWrite[];
  counts: PlanCounts;
}

export interface Checksums {
  mappingSha256: string;
  evidenceSha256: string;
}

/** What a run is held to; `null` is not yet known. */
export type Expected = { [K in keyof Checksums]: string | null } & { sharePercent: number | null };

/**
 * The tables whose `label_id` points at `labels.id`. Undo removes a label the
 * run created only when none of them, and no child label, refers to it. A unit
 * test holds this to the labels service's `LABEL_REFERENCES`.
 */
export const LABEL_REFERENCE_TABLES = ['library', 'rotation', 'flowsheet', 'intake_items'] as const;

const isLabelled = (record: LiveRecord): boolean => record.label !== null || record.labelId !== null;

/** The row each written text goes to: the one spelled like it, else the oldest equal without regard to case. */
const labelRowsFor = (labels: readonly LabelRow[]) => {
  const exact = new Map<string, LabelRow>();
  const folded = new Map<string, LabelRow>();
  for (const row of [...labels].sort((a, b) => a.id - b.id)) {
    exact.set(row.name, row);
    if (!folded.has(foldCompanyName(row.name))) {
      folded.set(foldCompanyName(row.name), row);
    }
  }
  return (text: string): LabelRow | undefined => exact.get(text) ?? folded.get(foldCompanyName(text));
};

/** Whether an active rotation row shows its own label, which a filled one would replace. */
const holdsOtherLabel = (own: readonly (string | null)[], label: string): boolean =>
  own.some((text) => text !== null && text.trim() !== '' && foldCompanyName(text) !== foldCompanyName(label));

const groupBy = <T>(rows: readonly T[], key: (row: T) => number): Map<number, T[]> => {
  const groups = new Map<number, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) {
      group.push(row);
    } else {
      groups.set(key(row), [row]);
    }
  }
  return groups;
};

/** Plan the writes. Spellings are chosen over the whole list, so a later run chooses the same ones. */
export function planFill({ mapping, evidence, records, labels, activeRotation }: PlanInput): Plan {
  const written = groupLabelNames(mapping.map((row) => row.labelName));
  const rowFor = labelRowsFor(labels);
  const byLegacyId = new Map(records.map((record) => [record.legacyReleaseId, record]));
  const rows = groupBy(evidence, (row) => row.legacyReleaseId);
  const rotation = groupBy(activeRotation, (row) => row.albumId);

  const writes: PlannedWrite[] = [];
  const counts: PlanCounts = {
    listed: mapping.length,
    found: 0,
    missing: 0,
    backendRange: 0,
    labelled: 0,
    failedRule: 0,
    blankName: 0,
    rotationHeld: 0,
    passing: 0,
    planned: 0,
  };
  for (const { legacyReleaseId, labelName } of mapping) {
    if (legacyReleaseId >= BACKEND_ID_FLOOR) {
      counts.backendRange++;
      continue;
    }
    const record = byLegacyId.get(legacyReleaseId);
    if (record === undefined) {
      counts.missing++;
      continue;
    }
    counts.found++;
    if (isLabelled(record)) {
      counts.labelled++;
      counts.passing++;
      continue;
    }
    if (!recordPasses(rows.get(legacyReleaseId) ?? [], record)) {
      counts.failedRule++;
      continue;
    }
    counts.passing++;
    const text = written.get(labelName) ?? null;
    if (text === null) {
      counts.blankName++;
      continue;
    }
    const row = rowFor(text);
    const label = row?.name ?? text;
    if (
      holdsOtherLabel(
        (rotation.get(record.id) ?? []).map((r) => r.label),
        label
      )
    ) {
      counts.rotationHeld++;
      continue;
    }
    writes.push({ id: record.id, legacyReleaseId, label, labelId: row?.id ?? null });
  }
  counts.planned = writes.length;
  return { writes, counts };
}

/** Names that, ignoring case, would end on two `labels` rows or be created twice. */
const splitNames = (writes: readonly PlannedWrite[]): number => {
  const targets = new Map<string, Set<number | string>>();
  for (const { label, labelId } of writes) {
    const name = foldCompanyName(label);
    targets.set(name, (targets.get(name) ?? new Set()).add(labelId ?? `new:${label}`));
  }
  return [...targets.values()].filter((ids) => ids.size > 1).length;
};

/** One reason for each constant not yet recorded in code; a run with any reads nothing. */
export const unrecorded = (expected: Expected): string[] =>
  Object.entries(expected)
    .filter(([, value]) => value === null)
    .map(([key]) => `${key} is not recorded in expected.ts`);

/**
 * Every reason this run may not write; an empty list lets it.
 *
 * @param expected - what was recorded in code
 * @param actual - the checksums of the files being read
 * @param plan - the plan made from the live catalog
 */
export function checkGates(expected: Expected, actual: Checksums, { writes, counts }: Plan): string[] {
  const missing = unrecorded(expected);
  if (missing.length > 0) {
    return missing;
  }
  const failures: string[] = [];
  const files = [
    ['mappingSha256', 'label-mapping.tsv'],
    ['evidenceSha256', 'label-evidence.tsv'],
  ] as const;
  for (const [key, file] of files) {
    if (actual[key] !== expected[key]) {
      failures.push(`${file} has checksum ${actual[key]}, not the recorded ${expected[key]}`);
    }
  }

  const measured = expected.sharePercent as number;
  const isNear = (records: number): boolean =>
    counts.found > 0 && Math.abs((records / counts.found) * 100 - measured) <= SHARE_TOLERANCE;
  const describe = (records: number): string =>
    `${records} of ${counts.found} found records, against ${measured}% measured`;
  if (!isNear(counts.passing)) {
    failures.push(`the share that passes is more than ${SHARE_TOLERANCE} points off: ${describe(counts.passing)}`);
  } else if (writes.length === 0 && !isNear(counts.labelled)) {
    failures.push(`the plan is empty but the catalog is not already filled: labelled ${describe(counts.labelled)}`);
  }

  const split = splitNames(writes);
  if (split > 0) {
    failures.push(`${split} label name(s) would end on two label rows`);
  }
  const blank = writes.filter((w) => w.label.trim() === '').length;
  if (blank > 0) {
    failures.push(`${blank} planned label(s) are blank`);
  }
  const long = writes.filter((w) => [...w.label].length > LABEL_MAX_LENGTH).length;
  if (long > 0) {
    failures.push(`${long} planned label(s) are longer than ${LABEL_MAX_LENGTH} characters`);
  }
  return failures;
}
