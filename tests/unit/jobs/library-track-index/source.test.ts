/**
 * jobs/library-track-index: the pure rules. How compilation rows become tracks,
 * and which row one record should hold given everything known about it.
 */

import { describe, it, expect } from '@jest/globals';
import {
  albumTracks,
  compilationTracks,
  decide,
  emptiesTracks,
  fingerprintOf,
  pinLost,
  type Known,
} from '../../../../jobs/library-track-index/source';

/** `[row id, title, position, artist]` as `compilation_track_artist` holds them, all on record 7. */
type CtaRow = [number, string | null, string | null, string];

const compiled = (rows: CtaRow[]) =>
  compilationTracks(
    rows.map(([id, title, position, artist_name]) => ({ library_id: 7, id, title, position, artist_name }))
  ).get(7) ?? [];

const out = (title: string, position: string | null, ...artist_credits: string[]) => ({
  title,
  position,
  artist_credits,
});

describe('compilation rows as tracks', () => {
  it.each<[string, CtaRow[], ReturnType<typeof out>[]]>([
    [
      'one track of rows with the same title and position, a credit per row in row id order',
      [
        [2, 'Cybele', 'A1', 'Stereolab'],
        [1, 'Cybele', 'A1', 'Cat Power'],
      ],
      [out('Cybele', 'A1', 'Cat Power', 'Stereolab')],
    ],
    [
      'a track each for rows with no position, although the title is shared',
      [
        [1, 'Intro', null, 'Stereolab'],
        [2, 'Intro', null, 'Juana Molina'],
      ],
      [out('Intro', null, 'Stereolab'), out('Intro', null, 'Juana Molina')],
    ],
    [
      'a blank position as none',
      [
        [1, 'Intro', '', 'Stereolab'],
        [2, 'Intro', '  ', 'Juana Molina'],
      ],
      [out('Intro', null, 'Stereolab'), out('Intro', null, 'Juana Molina')],
    ],
    [
      'a track each for one title at two positions',
      [
        [1, 'Intro', 'A1', 'Stereolab'],
        [2, 'Intro', 'B1', 'Juana Molina'],
      ],
      [out('Intro', 'A1', 'Stereolab'), out('Intro', 'B1', 'Juana Molina')],
    ],
    [
      'a track each for one title at two positions, or two titles at one',
      [
        [1, 'Intro', 'A1', 'Stereolab'],
        [2, 'Intro', 'B1', 'Stereolab'],
        [3, 'eras', 'A1', 'Juana Molina'],
      ],
      [out('Intro', 'A1', 'Stereolab'), out('eras', 'A1', 'Juana Molina'), out('Intro', 'B1', 'Stereolab')],
    ],
    [
      'by position with none last, then title, then row id',
      [
        [1, 'b', null, 'Cat Power'],
        [5, 'a', null, 'Cat Power'],
        [3, 'z', 'A1', 'Cat Power'],
        [4, 'a', null, 'Stereolab'],
        [2, 'y', 'A2', 'Cat Power'],
      ],
      [
        out('z', 'A1', 'Cat Power'),
        out('y', 'A2', 'Cat Power'),
        out('a', null, 'Stereolab'),
        out('a', null, 'Cat Power'),
        out('b', null, 'Cat Power'),
      ],
    ],
    [
      'nothing for a NULL or blank title',
      [
        [1, null, 'A1', 'Stereolab'],
        [2, '', 'A2', 'Stereolab'],
        [3, '   ', 'A3', 'Stereolab'],
      ],
      [],
    ],
    [
      'a title cut at 500 characters',
      [[1, 'a'.repeat(501), 'A1', 'Cat Power']],
      [out('a'.repeat(500), 'A1', 'Cat Power')],
    ],
  ])('makes %s', (_name, rows, tracks) => {
    expect(compiled(rows)).toEqual(tracks);
    // The order of the rows as read must not change the fingerprint.
    expect(fingerprintOf(compiled([...rows].reverse()))).toBe(fingerprintOf(tracks));
  });
});

describe('an album metadata tracklist as tracks', () => {
  it.each<[string, unknown, ReturnType<typeof out>[]]>([
    [
      'the title, position and artists of each element, in the order given, without the duration',
      [
        { title: 'Back, Baby', position: 'B1', duration: '3:30', artists: ['Jessica Pratt', 'Cat Power'] },
        { title: 'eras', position: 'A1', duration: '4:02', artists: [] },
      ],
      [out('Back, Baby', 'B1', 'Jessica Pratt', 'Cat Power'), out('eras', 'A1')],
    ],
    ['no position and no credits where none are given', [{ title: 'eras' }], [out('eras', null)]],
    [
      'no position of a blank or non-string one',
      [
        { title: 'a', position: ' ' },
        { title: 'b', position: 2 },
      ],
      [out('a', null), out('b', null)],
    ],
    ['no credits of artists that are not a list', [{ title: 'eras', artists: 'Stereolab' }], [out('eras', null)]],
    [
      'no credit of a blank or non-string artist',
      [{ title: 'eras', artists: ['', ' ', null, 7, { name: 'x' }, 'Stereolab'] }],
      [out('eras', null, 'Stereolab')],
    ],
    [
      'nothing of an element that is not an object with a title',
      [null, 'eras', 7, [], {}, { title: null }, { title: '  ' }, { title: 7 }, { title: 'Cybele' }],
      [out('Cybele', null)],
    ],
    ['a title cut at 500 characters', [{ title: 'a'.repeat(501) }], [out('a'.repeat(500), null)]],
    ['nothing of an empty list', [], []],
    ['nothing of no tracklist', null, []],
    ['nothing of a record with no album metadata', undefined, []],
    ['nothing of an object', { title: 'eras' }, []],
    ['nothing of a string', 'eras', []],
  ])('makes %s', (_name, tracklist, tracks) => {
    expect(albumTracks(tracklist)).toEqual(tracks);
  });
});

const pinned = (in_cache: boolean, ...titles: string[]) => ({
  discogs_release_id: 55,
  source: 'alex-l-2026',
  in_cache,
  tracks: titles.map((title, i) => ({ sequence: i + 1, position: 'A1', title, artist_credits: [] })),
});

const PIN = pinned(true, 'from the pin');
const EMPTY_PIN = pinned(true);
const UNCACHED = pinned(false);
const CTA = [out('from the compilation', null, 'Stereolab')];

const ALBUM = [out('from the album metadata', 'A1')];

const held = (source: string, release: number | null, tracks = [out('old', null)]) => ({
  source,
  source_batch: source === 'override' ? 'alex-l-2026' : null,
  discogs_release_id: release,
  fingerprint: fingerprintOf(tracks),
});

/** `leave` the stored row, hold `none`, or the row as `source/first title/release/batch`. */
const outcome = ({ row }: ReturnType<typeof decide>) =>
  row === undefined
    ? 'leave'
    : row === null
      ? 'none'
      : `${row.source}/${row.tracks[0]?.title ?? ''}/${row.discogs_release_id}/${row.source_batch}`;

const CTA_PINNED = 'compilation/from the compilation/55/null';
const CTA_BARE = 'compilation/from the compilation/null/null';
const FROM_PIN = 'override/from the pin/55/alex-l-2026';
const FROM_ALBUM = 'album_metadata/from the album metadata/null/null';

type Verdict = [outcome: string, flags?: { later?: true; kept?: string }];
type Case = [name: string, known: Partial<Known>, waiting: Verdict, allowed?: Verdict];

const later = { later: true } as const;

/** Each case is judged with the pin-drop not yet allowed, and allowed; one verdict means both are the same. */
const cases: Case[] = [
  // Source order.
  ['compilation rows and a pin', { compilation: CTA, pin: PIN }, [CTA_PINNED]],
  ['a pin alone', { pin: PIN }, [FROM_PIN]],
  ['compilation rows alone', { compilation: CTA }, [CTA_BARE]],
  ['nothing at all', {}, ['none']],
  // Album metadata, the last source.
  ['album metadata alone', { album: ALBUM }, [FROM_ALBUM]],
  ['compilation rows and album metadata', { compilation: CTA, album: ALBUM }, [CTA_BARE]],
  ['a pin and album metadata', { pin: PIN, album: ALBUM }, [FROM_PIN]],
  ['an empty pinned tracklist and album metadata', { pin: EMPTY_PIN, album: ALBUM }, ['override//55/alex-l-2026']],
  ['a pin outside the cache and album metadata', { pin: UNCACHED, album: ALBUM }, ['none']],
  ['a flagged record with album metadata', { flagged: true, album: ALBUM }, ['none']],
  [
    'a flagged record with an album metadata row',
    { flagged: true, album: ALBUM, stored: held('album_metadata', null) },
    ['none'],
  ],
  ['an album metadata row whose tracklist is gone', { stored: held('album_metadata', null) }, ['none']],
  [
    'an album metadata row and a pin outside the cache',
    { pin: UNCACHED, album: ALBUM, stored: held('album_metadata', null) },
    ['none'],
  ],
  [
    'an album metadata row and an empty pinned tracklist',
    { pin: EMPTY_PIN, album: ALBUM, stored: held('album_metadata', null) },
    ['override//55/alex-l-2026'],
  ],
  [
    'an override row whose pin is gone, with album metadata',
    { album: ALBUM, stored: held('override', 55) },
    ['leave', later],
    [FROM_ALBUM],
  ],
  [
    'compilation rows removed and the pin gone, with album metadata',
    { album: ALBUM, stored: held('compilation', 55) },
    ['override//55/null', later],
    [FROM_ALBUM],
  ],
  // The not-on-Discogs flag.
  ['a flagged record with compilation rows', { flagged: true, compilation: CTA }, [CTA_BARE]],
  ['a flagged record with nothing', { flagged: true }, ['none']],
  ['a flagged record with an override row', { flagged: true, stored: held('override', 55) }, ['none']],
  [
    'a flagged record whose stored release is left on a compilation row',
    { flagged: true, compilation: CTA, stored: held('compilation', 55) },
    [CTA_BARE],
  ],
  // The release number on a compilation row.
  [
    'compilation rows and a pin outside the cache',
    { compilation: CTA, pin: UNCACHED, stored: held('compilation', 55) },
    [CTA_PINNED],
  ],
  [
    'compilation rows added over an override row whose pin left the cache',
    { compilation: CTA, pin: UNCACHED, stored: held('override', 55) },
    [CTA_PINNED],
  ],
  ['compilation rows, a pin outside the cache and no row', { compilation: CTA, pin: UNCACHED }, [CTA_BARE]],
  ['compilation rows and an empty pinned tracklist', { compilation: CTA, pin: EMPTY_PIN }, [CTA_PINNED]],
  [
    'compilation rows whose pin is gone',
    { compilation: CTA, stored: held('compilation', 55) },
    [CTA_PINNED, later],
    [CTA_BARE],
  ],
  [
    'compilation rows over an override row whose pin is gone',
    { compilation: CTA, stored: held('override', 55) },
    [CTA_PINNED, later],
    [CTA_BARE],
  ],
  ['compilation rows that never had a pin', { compilation: CTA, stored: held('compilation', null) }, [CTA_BARE]],
  // Compilation rows removed.
  ['compilation rows removed, pin in the cache', { pin: PIN, stored: held('compilation', 55) }, [FROM_PIN]],
  [
    'compilation rows removed, empty pinned tracklist',
    { pin: EMPTY_PIN, stored: held('compilation', 55) },
    ['override//55/alex-l-2026'],
  ],
  [
    'compilation rows removed, pin outside the cache',
    { pin: UNCACHED, stored: held('compilation', 55) },
    ['override//55/alex-l-2026'],
  ],
  [
    'compilation rows removed, pin outside the cache, no stored release',
    { pin: UNCACHED, stored: held('compilation', null) },
    ['none'],
  ],
  ['compilation rows removed, nothing left', { stored: held('compilation', null) }, ['none']],
  [
    'compilation rows removed and the pin gone',
    { stored: held('compilation', 55) },
    ['override//55/null', later],
    ['none'],
  ],
  // A removed pin.
  ['an override pin gone', { stored: held('override', 55) }, ['leave', later], ['none']],
  ['an override row with no release and no pin', { stored: held('override', null) }, ['leave', later], ['none']],
  ['a pin outside the cache and no row', { pin: UNCACHED }, ['none']],
  // The kept rule: a stored override row of an unflagged record only.
  [
    'an override row and a pin outside the cache',
    { pin: UNCACHED, stored: held('override', 55) },
    ['leave', { kept: 'not_in_cache' }],
  ],
  [
    'an override row and an empty tracklist',
    { pin: EMPTY_PIN, stored: held('override', 55) },
    ['leave', { kept: 'empty_tracklist' }],
  ],
  ['an empty override row and a pin outside the cache', { pin: UNCACHED, stored: held('override', 55, []) }, ['leave']],
  [
    'an empty override row and an empty tracklist',
    { pin: EMPTY_PIN, stored: held('override', 55, []) },
    ['override//55/alex-l-2026'],
  ],
];

describe('the row one record should hold', () => {
  it.each(cases)('%s', (_name, over, waiting, allowed = waiting) => {
    const known: Known = { library_id: 7, flagged: false, pin: null, compilation: [], album: [], ...over };

    for (const [mayDropPin, [expected, flags = {}]] of [
      [false, waiting],
      [true, allowed],
    ] as const) {
      const verdict = decide(known, mayDropPin);

      expect([mayDropPin, outcome(verdict)]).toEqual([mayDropPin, expected]);
      expect({ later: verdict.later ?? false, kept: verdict.kept }).toEqual({
        later: flags.later ?? false,
        kept: flags.kept,
      });
      if (verdict.row) {
        expect(verdict.row).toMatchObject({ library_id: 7, fingerprint: fingerprintOf(verdict.row.tracks) });
      }
    }
    // A record waits for the floors exactly when its pin is lost.
    expect(decide(known, false).later ?? false).toBe(pinLost(known));
  });
});

describe('a verdict that empties the stored tracks', () => {
  const judge = (over: Partial<Known>, mayDropPin = false) => {
    const known: Known = { library_id: 7, flagged: false, pin: null, compilation: [], album: [], ...over };
    return emptiesTracks(known, decide(known, mayDropPin));
  };

  it.each<[string, Partial<Known>, boolean]>([
    ['compilation rows removed, empty pinned tracklist', { pin: EMPTY_PIN, stored: held('compilation', 55) }, true],
    ['compilation rows removed, pin outside the cache', { pin: UNCACHED, stored: held('compilation', 55) }, true],
    ['compilation rows removed and the pin held', { stored: held('compilation', 55) }, true],
    ['album metadata and an empty pinned tracklist', { pin: EMPTY_PIN, stored: held('album_metadata', null) }, true],
    ['album metadata and a pin outside the cache', { pin: UNCACHED, stored: held('album_metadata', null) }, false],
    ['compilation rows still there', { compilation: CTA, stored: held('compilation', 55) }, false],
    ['an override row and an empty pinned tracklist', { pin: EMPTY_PIN, stored: held('override', 55) }, false],
    ['an empty override row', { pin: EMPTY_PIN, stored: held('override', 55, []) }, false],
    ['no stored row', { pin: EMPTY_PIN }, false],
  ])('%s', (_name, over, empties) => {
    expect(judge(over)).toBe(empties);
  });

  // `decide` never gives an override row with tracks an empty one, so the rule needs no source.
  it('is never true of an override row with tracks', () => {
    for (const pin of [null, PIN, EMPTY_PIN, UNCACHED]) {
      for (const flagged of [false, true]) {
        for (const compilation of [[], CTA]) {
          for (const album of [[], ALBUM]) {
            for (const mayDropPin of [false, true]) {
              for (const release of [null, 55]) {
                const over = { pin, flagged, compilation, album, stored: held('override', release) };
                expect([over, judge(over, mayDropPin)]).toEqual([over, false]);
              }
            }
          }
        }
      }
    }
  });
});
