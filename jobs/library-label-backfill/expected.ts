/**
 * What a run must match before it writes (BS#2672). A `null` is not yet known,
 * and both the dry run and `--execute` refuse while any is left.
 */

import type { Expected } from './plan.js';

export const EXPECTED: Expected = {
  /** SHA-256 of `label-mapping.tsv`. */
  mappingSha256: '374f0e47c7e86690476dcb9cdc31910db32829217b13e3dec5f6ce77037b197f',
  /** SHA-256 of `label-evidence.tsv`, once it is generated and committed. */
  evidenceSha256: null,
  /** The `share` line `measure.ts` prints for the archived dump, in percent. */
  sharePercent: null,
};
