/**
 * The unit half of the shared matcher's accented records: what one process keeps between searches, and which records it
 * names for a typed text. The statement itself, and that a write to `library` moves the version, are pinned against
 * Postgres in tests/integration/library-query-shared-matcher-name-accents.spec.js.
 */
import { jest } from '@jest/globals';
import type { AccentedRecords } from '../../../apps/backend/services/library-accented-records.service';

type Execute = jest.Mock<(query: unknown) => Promise<unknown[]>>;

// [id, its names folded]
const RECORDS: [number, string][] = [
  [1, 'george antheil ballet mecanique'],
  [2, 'the cripple lillies la bete'],
];
const row = (version: string, records?: [number, string][]) => ({
  version,
  records: records ? JSON.stringify(records) : null,
});

describe('readAccentedRecords', () => {
  let execute: Execute;
  let read: () => Promise<AccentedRecords>;

  // A fresh module, so that nothing is kept from the case before, and the database double it was loaded with.
  beforeEach(async () => {
    jest.resetModules();
    execute = (await import('@wxyc/database')).db.execute as unknown as Execute;
    execute.mockReset();
    ({ readAccentedRecords: read } = await import('../../../apps/backend/services/library-accented-records.service'));
  });

  it.each([
    ['keeps the records while the version stands', [row('7', RECORDS), row('7')], ['{1,2}', '{1,2}']],
    ['takes the records of a new version', [row('7', RECORDS), row('8', [[3, 'olé']])], ['{1,2}', '{3}']],
    ['names none when no record is accented', [row('7', []), row('7')], [undefined, undefined]],
    ['names none when there is no watermark row', [undefined], [undefined]],
  ])('%s', async (_label, rows, expected) => {
    for (const answer of rows) {
      execute.mockResolvedValueOnce(answer ? [answer] : []);
    }
    const answers = [];
    for (const _row of rows) {
      // No letter or digit narrows nothing.
      answers.push((await read())('!!!'));
    }

    expect(answers).toEqual(expected);
    expect(execute).toHaveBeenCalledTimes(rows.length);
  });

  it.each([
    ['mecanique', '{1}'],
    ['MECAN', '{1}'],
    ['la', '{2}'],
    ['the-bete', '{2}'],
    ['ballet bete', undefined],
    ['stereolab', undefined],
    // A text outside ASCII is folded by the database alone, so it narrows nothing here.
    ['mécanique', '{1,2}'],
  ])('%j can be held only by %s', async (typed, expected) => {
    execute.mockResolvedValueOnce([row('7', RECORDS)]);

    expect((await read())(typed)).toBe(expected);
  });
});
