/** Count how the rule does over the listed records (BS#2672). Pure. */

import { checkEvidence, type Agreement, type CatalogRecord, type RotationText } from './corroborate.js';

/** What {@link measureRule} counts. */
export interface RuleMeasure {
  /** Ids asked about. */
  listed: number;
  /** Of those, ids with a record. The share is `passed / found`. */
  found: number;
  passed: number;
  /**
   * Failed records by the checks their closest row (the one missing fewest)
   * missed. A record can count under several.
   */
  failed: Record<keyof Agreement, number>;
}

const CHECKS = ['artist', 'title', 'liveRemix', 'numbers'] as const;

/**
 * Run the rule over the listed records.
 *
 * @param listed - `legacy_release_id`s to judge
 * @param records - the records that exist, by id
 * @param evidence - each record's rotation rows, by id
 */
export function measureRule(
  listed: readonly number[],
  records: ReadonlyMap<number, CatalogRecord>,
  evidence: ReadonlyMap<number, readonly RotationText[]>
): RuleMeasure {
  const measure: RuleMeasure = {
    listed: listed.length,
    found: 0,
    passed: 0,
    failed: { artist: 0, title: 0, liveRemix: 0, numbers: 0 },
  };
  for (const id of listed) {
    const record = records.get(id);
    if (record === undefined) {
      continue;
    }
    measure.found++;
    const missed = (evidence.get(id) ?? []).map((row) => {
      const agreement = checkEvidence(row, record);
      return CHECKS.filter((check) => !agreement[check]);
    });
    const closest = missed.sort((a, b) => a.length - b.length)[0];
    if (closest?.length === 0) {
      measure.passed++;
      continue;
    }
    for (const check of closest ?? []) {
      measure.failed[check]++;
    }
  }
  return measure;
}
