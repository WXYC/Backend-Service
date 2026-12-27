/**
 * The filter a track's folded text must pass before it is parsed, for one typed word. Against Postgres, the ranking it
 * must not change is pinned in tests/integration/library-query-shared-matcher-one-song.spec.js.
 */
import { mayHoldWord } from '../../../apps/backend/services/library-one-song.service';
import { renderSql } from '../../utils/render-sql';

/** The word-boundary pattern the filter binds, if it has one. */
const boundaryOf = (word: string): string | undefined =>
  (mayHoldWord(word) as unknown as { values: unknown[] }).values.find(
    (value): value is string => typeof value === 'string'
  );

describe('mayHoldWord', () => {
  test.each([
    ['st', '(^|[^a-z])st([^a-z]|$)'],
    ['ST', '(^|[^a-z])st([^a-z]|$)'],
    ['x', '(^|[^a-z])x([^a-z]|$)'],
    ['3', '(^|[^0-9])3([^0-9]|$)'],
    ['13', '(^|[^0-9])13([^0-9]|$)'],
    ['u2', '(^|[^a-z])u2([^0-9]|$)'],
    ['2x', '(^|[^0-9])2x([^a-z]|$)'],
  ])('%j is also tested as a whole word, after the substring', (word, pattern) => {
    expect(boundaryOf(word)).toBe(pattern);
    expect(renderSql(mayHoldWord(word))).toMatch(/strpos\(folded, \(SELECT lexeme[\s\S]*\) > 0 AND folded ~ /);
  });

  test.each(['the', 'lion', 'né', 'ø', '中', 'o)', 'p.', '!!', '.*', 'a|', 'to be', 'ab\n', ''])(
    '%j is tested as a substring alone',
    (word) => {
      expect(boundaryOf(word)).toBeUndefined();
      expect(renderSql(mayHoldWord(word))).toContain('strpos(folded, (SELECT lexeme');
      expect(renderSql(mayHoldWord(word))).not.toContain('~');
    }
  );

  // Each text is one the database reads the word from, so the pattern must keep it.
  test.each([
    ['st', 'st. ti'],
    ['st', 'ti,st'],
    ['x', 'frazzit +2x'],
    ['x', '1e5x'],
    ['3', 'a-3b'],
    ['u2', 'u2'],
    ['st', '中st中'],
  ])('%j passes %j', (word, text) => {
    expect(new RegExp(boundaryOf(word) ?? '(?!)').test(text)).toBe(true);
  });

  test.each([
    ['st', 'last tide'],
    ['ti', 'tomato time'],
    ['x', 'xylophone box'],
    ['3', '13 34'],
    ['u2', 'fu2 u23'],
  ])('%j rejects %j', (word, text) => {
    expect(new RegExp(boundaryOf(word) ?? '(?!)').test(text)).toBe(false);
  });
});
