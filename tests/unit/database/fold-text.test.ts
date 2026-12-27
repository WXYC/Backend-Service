import { describe, expect, it } from '@jest/globals';
import { foldedTerm } from '../../../shared/database/src/fold-text';

// What the fold does is pinned against Postgres, in the matcher's track accent spec.
describe('foldedTerm', () => {
  it.each(['corazon', "'Corazon':*", "'o)))' & 'ac/dc'", 'two words'])('passes ASCII through: %j', (text) => {
    expect(foldedTerm(text)).toBe(text);
  });

  it.each(['corazón', 'corazón'.normalize('NFD'), "'Mø':*", '≠'])('folds anything else in SQL: %j', (text) => {
    expect(typeof foldedTerm(text)).toBe('object');
  });
});
