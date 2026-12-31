/**
 * The share of listed records that pass the rule, and what the rest failed on
 * (BS#2672).
 */

import type { CatalogRecord, RotationText } from '../../../../jobs/library-label-backfill/corroborate';
import { measureRule } from '../../../../jobs/library-label-backfill/measure-rule';

const record = (albumTitle: string): CatalogRecord => ({
  artistName: 'Juana Molina',
  alternateArtistName: null,
  albumArtist: null,
  albumTitle,
});

const row = (albumTitle: string, artistName = 'Juana Molina'): RotationText => ({ artistName, albumTitle });

describe('measureRule', () => {
  it('counts listed records in the catalog, and the checks the closest row of each failure missed', () => {
    const records = new Map([
      [1, record('DOGA')],
      [2, record('Houdini Live')],
      [3, record('Segundo')],
    ]);
    const evidence = new Map([
      [1, [row('DOGA')]],
      [2, [row('Intuition', 'Laub'), row('Houdini')]],
      [3, [row('Halo Two', 'Cat Power')]],
    ]);

    expect(measureRule([1, 2, 3, 4], records, evidence)).toEqual({
      listed: 4,
      found: 3,
      passed: 1,
      failed: { artist: 1, title: 1, liveRemix: 1, numbers: 1 },
    });
  });
});
