/**
 * Classification of damaged `compilation_track_artist` rows: which are deleted because the right text is already
 * there, which are rewritten, and which are only reported.
 */

import {
  countPlan,
  manifestLine,
  planRepair,
  type CreditRow,
} from '../../../../jobs/compilation-credit-encoding-repair/plan';

const row = (id: number, overrides: Partial<CreditRow> = {}): CreditRow => ({
  id,
  library_id: 2295,
  track_position: '2-10',
  artist_name: 'Juana Molina',
  track_title: 'la paradoja',
  track_artist_id: null,
  track_artist_link_confidence: null,
  track_artist_link_method: null,
  ...overrides,
});

const clean = { artist_name: 'Nilüfer Yanya', track_title: 'Eternità' };
const damaged = { artist_name: 'NilÃ¼fer Yanya', track_title: 'EternitÃ\u00a0' };

const actions = (rows: CreditRow[]) => planRepair(rows).map((p) => [p.row.id, p.action, p.twin_id]);

describe('planRepair', () => {
  it.each<[string, CreditRow[], unknown[][]]>([
    ['a clean twin at the same position', [row(1, clean), row(2, damaged)], [[2, 'delete', 1]]],
    [
      'a clean twin where both positions are NULL',
      [row(1, { ...clean, track_position: null }), row(2, { ...damaged, track_position: null })],
      [[2, 'delete', 1]],
    ],
    [
      'the same credit at another position, which an update would collide with',
      [row(1, { ...clean, track_position: '7' }), row(2, damaged)],
      [[2, 'update_would_collide', 1]],
    ],
    ['no twin', [row(2, damaged)], [[2, 'update', null]]],
    [
      'a matching row in another compilation',
      [row(1, { ...clean, library_id: 9 }), row(2, damaged)],
      [[2, 'update', null]],
    ],
    [
      'two damaged rows that repair to one credit',
      [row(3, { ...damaged, track_title: 'EternitÃ\u00a0' }), row(2, { ...damaged, track_title: 'Eternità' })],
      [
        [2, 'update', null],
        [3, 'update_would_collide', 2],
      ],
    ],
    [
      'a titleless credit with a clean twin',
      [row(1, { ...clean, track_title: null }), row(2, { ...damaged, track_title: null })],
      [[2, 'delete', 1]],
    ],
    [
      'only the title damaged, with a twin',
      [row(1, clean), row(2, { ...clean, track_title: 'EternitÃ\u00a0' })],
      [[2, 'delete', 1]],
    ],
    ['only the artist damaged, without a twin', [row(2, { artist_name: 'RÃ¶big' })], [[2, 'update', null]]],
    ['correct text that carries the signature', [row(1, { artist_name: 'Âme' })], [[1, 'unrepairable', null]]],
    ['correct text', [row(1, clean), row(2, { artist_name: 'Cláudia Franco' })], []],
    ['an uncertain reversal without a twin', [row(1, { artist_name: 'ZOË’S KITCHEN' })], [[1, 'needs_review', null]]],
    [
      'an uncertain reversal with a clean twin',
      [row(1, { artist_name: 'AMANHÅ' }), row(2, { artist_name: 'AMANHÃ…' })],
      [[2, 'delete', 1]],
    ],
    [
      'an uncertain reversal whose clean twin is at another position',
      [row(1, { artist_name: 'AMANHÅ', track_position: '7' }), row(2, { artist_name: 'AMANHÃ…' })],
      [[2, 'update_would_collide', 1]],
    ],
    [
      'an uncertain reversal that only another damaged row agrees with',
      [row(2, { artist_name: 'AMANHÃ\u0085' }), row(3, { artist_name: 'AMANHÃ…' })],
      [
        [2, 'update', null],
        [3, 'needs_review', null],
      ],
    ],
    [
      'a certain artist beside an uncertain title, without a twin',
      [row(1, { artist_name: 'NilÃ¼fer Yanya', track_title: 'CHEZ JOSÉ’S' })],
      [[1, 'needs_review', null]],
    ],
    [
      'a certain artist beside a correct title that looks uncertain, with a twin',
      [
        row(1, { artist_name: 'Nilüfer Yanya', track_title: 'CHEZ JOSÉ’S' }),
        row(2, { artist_name: 'NilÃ¼fer Yanya', track_title: 'CHEZ JOSÉ’S' }),
      ],
      [
        [1, 'needs_review', null],
        [2, 'delete', 1],
      ],
    ],
    [
      'the full repair ahead of a row that is itself deleted',
      [
        row(1, { artist_name: 'Nilüfer Yanya', track_title: 'MÜ– Live' }),
        row(2, { artist_name: 'Nilüfer Yanya', track_title: 'M\u0716 Live' }),
        row(3, { artist_name: 'NilÃ¼fer Yanya', track_title: 'MÜ– Live' }),
      ],
      [
        [1, 'delete', 2],
        [3, 'delete', 2],
      ],
    ],
    [
      'text damaged twice beside the same text damaged once',
      [row(1, { artist_name: 'WaÅ‚Ä™sa' }), row(2, { artist_name: 'WaÃ…â€šÃ„â„¢sa' })],
      [
        [1, 'update', null],
        [2, 'unrepairable', null],
      ],
    ],
    [
      'a certain artist beside a title damaged twice',
      [row(1, { artist_name: 'NilÃ¼fer Yanya', track_title: 'WaÃ…â€šÃ„â„¢sa' })],
      [[1, 'unrepairable', null]],
    ],
  ])('classifies %s', (_label, rows, expected) => {
    expect(actions(rows)).toEqual(expected);
  });

  it('repairs one field and keeps a field it cannot repair as stored', () => {
    const [planned] = planRepair([row(2, { artist_name: 'NilÃ¼fer Yanya', track_title: 'Insomnia (Âme Remix)' })]);

    expect(planned).toMatchObject({
      action: 'update',
      repaired_artist_name: 'Nilüfer Yanya',
      repaired_track_title: 'Insomnia (Âme Remix)',
      unrepairable_fields: ['track_title'],
    });
  });

  it('counts collisions as deletes', () => {
    const plan = planRepair([
      row(1, clean),
      row(2, damaged),
      row(3, { ...damaged, track_position: '9', library_id: 4 }),
      row(4, { ...clean, track_position: '1', library_id: 4 }),
      row(5, { artist_name: 'RÃ¶big' }),
      row(6, { artist_name: 'Âme' }),
      row(7, { artist_name: 'BLÅ’S' }),
    ]);

    expect(countPlan(plan)).toEqual({
      delete: 1,
      update: 1,
      update_would_collide: 1,
      unrepairable: 1,
      needs_review: 1,
      deletes: 2,
      updates: 1,
    });
  });

  it('writes the whole stored row into the manifest, so a deleted row can be put back', () => {
    const stored = row(2, {
      ...damaged,
      track_artist_id: 11,
      track_artist_link_confidence: 0.5,
      track_artist_link_method: 'librarian',
    });
    const [planned] = planRepair([row(1, clean), stored]);

    expect(JSON.parse(manifestLine(planned))).toEqual({
      action: 'delete',
      twin_id: 1,
      twin_track_position: '2-10',
      ...stored,
      repaired_artist_name: 'Nilüfer Yanya',
      repaired_track_title: 'Eternità',
      unrepairable_fields: [],
    });
  });
});
