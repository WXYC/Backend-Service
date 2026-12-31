import { jest } from '@jest/globals';
import { db } from '@wxyc/database';
import { searchLibrary } from '../../../apps/backend/services/library-search.service';
import {
  __resetSearchExamplesForTests,
  getSearchExamples,
} from '../../../apps/backend/services/library-search-examples.service';
import { eligibleOn, quoted, ranked, type Play } from '../../../apps/backend/utils/search-example-candidates';
import { resetConfig as resetSharedMatcherConfig } from '../../../apps/backend/config/catalogSharedMatcher';
import { resetConfig as resetTrackIndexConfig } from '../../../apps/backend/config/catalogTrackIndexMatch';

jest.mock('../../../apps/backend/services/library-search.service', () => ({ searchLibrary: jest.fn() }));

type Row = { id: number; artist_id: number; label?: string; matched_via?: { title: string }[] };
type Answer = { results: Row[]; total: number; closest_spelling?: boolean };

const NOW = new Date('2026-12-30T17:00:00Z');
const NEXT_DAY = new Date('2026-12-31T17:00:00Z');
const DAY = '2026-12-30';

/** The first `count` artist ids that may be used on `DAY`. */
const eligibleIds = (count: number, day = DAY): number[] => {
  const ids: number[] = [];
  for (let id = 1; ids.length < count; id++) {
    if (eligibleOn(day, id)) {
      ids.push(id);
    }
  }
  return ids;
};
const [FIRST, SECOND] = eligibleIds(2);
const LABEL = ['duophonic', 'sonamos', 'merge', 'domino', 'matador', 'kranky'].find((name) => eligibleOn(DAY, name));

const play = (artistId: number, artistName: string, over: Partial<Play> & { codeLetters?: string } = {}) => ({
  albumId: artistId + 1000,
  artistId,
  artistName,
  albumTitle: 'ab',
  label: null,
  trackTitle: null,
  codeLetters: 'ST',
  ...over,
});

const search = searchLibrary as unknown as jest.Mock<(params: { q: string }) => Promise<Answer>>;
const readPlays = db.selectDistinct as unknown as jest.Mock;
const readTracks = db.select as unknown as jest.Mock;

const none: Answer = { results: [], total: 0 };
const answer = (rows: Row[], total = rows.length, closest_spelling?: boolean): Answer => ({
  results: rows,
  total,
  ...(closest_spelling && { closest_spelling }),
});
const by = (artistId: number, over: Partial<Row> = {}): Row => ({ id: artistId + 1000, artist_id: artistId, ...over });

/** A read whose `where`, the last call of the chain, gives `rows`. */
const read = (rows: () => Promise<unknown>) => {
  const chain = { from: () => chain, innerJoin: () => chain, where: rows };
  return chain;
};

const seed = (plays: ReturnType<typeof play>[], tracks: Record<number, string[]> = {}) => {
  readPlays.mockImplementation(() => read(() => Promise.resolve(plays)));
  readTracks.mockImplementation(() =>
    read(() =>
      Promise.resolve(
        Object.entries(tracks).map(([id, titles]) => ({
          library_id: Number(id),
          tracks: titles.map((title) => ({ title, position: '1', artist_credits: [] })),
        }))
      )
    )
  );
};

const answers = (byQuery: Record<string, Answer>) => {
  search.mockImplementation(({ q }) => Promise.resolve(byQuery[q] ?? none));
};

const searched = () => search.mock.calls.map(([params]) => params.q);

const setFlag = (name: string, on: boolean) => {
  process.env[name] = on ? 'true' : 'false';
  resetSharedMatcherConfig();
  resetTrackIndexConfig();
};

beforeEach(() => {
  __resetSearchExamplesForTests();
  setFlag('CATALOG_SHARED_MATCHER_ENABLED', true);
  setFlag('CATALOG_TRACK_INDEX_MATCH_ENABLED', true);
  search.mockReset();
  readPlays.mockReset();
  readTracks.mockReset();
  seed([]);
  answers({});
});

afterAll(() => {
  delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
  delete process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED;
  resetSharedMatcherConfig();
  resetTrackIndexConfig();
});

describe('each line and its check', () => {
  const song = [play(FIRST, 'Juana Molina', { albumTitle: 'DOGA', trackTitle: 'La Paradoja' })];
  const songTracks = { [FIRST + 1000]: ['La Paradoja'] };
  const hit = by(FIRST, { matched_via: [{ title: 'La Paradoja' }] });

  it.each([
    ['passes with the record and its title', answer([by(SECOND), hit]), 'la paradoja'],
    ['fails without the record', answer([by(SECOND, { matched_via: [{ title: 'La Paradoja' }] })]), undefined],
    ['fails without that title', answer([by(FIRST, { matched_via: [{ title: 'Another One' }] })]), undefined],
    ['fails with no matched_via', answer([by(FIRST)]), undefined],
    ['fails on a closest spelling', answer([hit], 1, true), undefined],
    ['fails with no rows', none, undefined],
  ])('song %s', async (_case, result, expected) => {
    seed(song, songTracks);
    answers({ 'la paradoja': result });

    expect((await getSearchExamples(NOW)).examples.song).toBe(expected);
    expect(search).toHaveBeenCalledWith({ q: 'la paradoja', page: 0, limit: 10, sort: 'relevance', order: 'asc' });
  });

  it.each([
    ['is one word', 'Paradoja', 'DOGA'],
    ['is the artist', 'Juana Molina', 'DOGA'],
    ['is the album', 'Wed Twenty One', 'Wed Twenty One'],
  ])('song passes over a title that %s', async (_case, trackTitle, albumTitle) => {
    seed([play(FIRST, 'Juana Molina', { trackTitle, albumTitle })], { [FIRST + 1000]: [trackTitle] });

    await getSearchExamples(NOW);

    expect(searched()).not.toContain(trackTitle.toLowerCase());
  });

  it('never searches a title the record’s track list lacks', async () => {
    seed(song, { [FIRST + 1000]: ['Another One'] });

    await getSearchExamples(NOW);

    expect(searched()).not.toContain('la paradoja');
  });

  it.each([
    ['passes when the first row is by the artist', answer([by(FIRST), by(SECOND)]), '"juana molina"'],
    ['fails when another artist leads', answer([by(SECOND), by(FIRST)]), undefined],
    ['fails on a closest spelling', answer([by(FIRST)], 1, true), undefined],
    ['fails with no rows', none, undefined],
  ])('phrase %s', async (_case, result, expected) => {
    seed([play(FIRST, 'Juana Molina')]);
    answers({ '"juana molina"': result });

    expect((await getSearchExamples(NOW)).examples.phrase).toBe(expected);
  });

  const without = [play(FIRST, 'Stereolab', { albumTitle: 'Dots (Loops) of Stereolab' })];

  it.each([
    ['passes with a smaller total', answer([by(FIRST)], 2), answer([by(FIRST)], 5), 'stereolab NOT'],
    ['fails when another artist leads', answer([by(SECOND)], 2), answer([by(FIRST)], 5), undefined],
    ['fails when nothing is left out', answer([by(FIRST)], 5), answer([by(FIRST)], 5), undefined],
    ['fails with no rows', none, answer([by(FIRST)], 5), undefined],
    ['fails on a closest spelling', answer([by(FIRST)], 2, true), answer([by(FIRST)], 5), undefined],
    ['fails when the name alone is only close', answer([by(FIRST)], 2), answer([by(FIRST)], 5, true), undefined],
  ])('without %s', async (_case, left, alone, expected) => {
    seed(without);
    answers({ stereolab: alone, 'stereolab NOT dots': left, 'stereolab NOT loops': left });

    const example = (await getSearchExamples(NOW)).examples.without;

    expect(example?.split(' ').slice(0, 2).join(' ')).toBe(expected);
    // Words of four letters or more, from the album title, that the artist's name lacks.
    for (const q of searched().filter((text) => text.includes(' NOT '))) {
      expect(['stereolab NOT dots', 'stereolab NOT loops']).toContain(q);
    }
    expect(searched().filter((q) => q === 'stereolab').length).toBeLessThanOrEqual(1);
  });

  const pair = [play(FIRST, 'Cat Power'), play(SECOND, 'Stereolab')];
  const names = ranked(
    DAY,
    'either',
    [
      { id: FIRST, name: 'cat power' },
      { id: SECOND, name: 'stereolab' },
    ],
    (artist) => artist.id
  ).map((artist) => quoted(artist.name));
  const either = names.join(' OR ');

  it.each([
    ['passes when it finds more than each alone', answer([by(FIRST)], 7), answer([by(SECOND)], 4), either],
    ['fails when it finds no more than one alone', answer([by(FIRST)], 4), answer([by(SECOND)], 4), undefined],
    ['fails on a closest spelling', answer([by(FIRST)], 7, true), answer([by(SECOND)], 4), undefined],
    ['fails with no rows', none, answer([by(SECOND)], 4), undefined],
    ['fails when one alone is only close', answer([by(FIRST)], 7), answer([by(SECOND)], 4, true), undefined],
  ])('either %s', async (_case, both, stereolab, expected) => {
    seed(pair);
    // Led by the other artist, so the phrase line does not take Cat Power first.
    answers({ '"cat power"': answer([by(SECOND)], 3), stereolab, [either]: both });

    expect((await getSearchExamples(NOW)).examples.either).toBe(expected);
  });

  const labelled = [play(FIRST, 'Cat', { label: `${LABEL.toUpperCase()} Records` })];
  const rows = (label: string) => [by(FIRST, { label }), by(SECOND, { label: `${LABEL} Records` })];

  it.each([
    ['passes with five on the label', answer(rows(LABEL), 5), `label:${LABEL}`],
    ['fails with four', answer(rows(LABEL), 4), undefined],
    ['fails when a row is on another label', answer(rows('Drag City'), 9), undefined],
    ['fails on a closest spelling', answer(rows(LABEL), 9, true), undefined],
    ['fails with no rows', none, undefined],
  ])('label %s', async (_case, result, expected) => {
    seed(labelled);
    answers({ [`label:${LABEL}`]: result });

    expect((await getSearchExamples(NOW)).examples.label).toBe(expected);
  });

  it.each([
    ['two words', 'Drag City'],
    ['self-released', 'self-released'],
    ['unknown', 'Unknown'],
    ['the artist’s name', 'Stereolab Records'],
    ['only the word left off', 'Records'],
  ])('label passes over %s', async (_case, label) => {
    seed([play(FIRST, 'Stereolab', { label })]);

    await getSearchExamples(NOW);

    expect(searched().filter((q) => q.startsWith('label:'))).toEqual([]);
  });

  it.each([
    ['a compilation by its name', 'Various Artists', 'ST'],
    ['a soundtrack filing by its code letters', 'Soundtracks - P', 'V/A'],
    ['a filing in the old code letters', 'Compilations Latin', 'Z-C'],
  ])('leaves %s out of every line', async (_case, artistName, codeLetters) => {
    seed(
      [
        play(FIRST, artistName, {
          codeLetters,
          albumTitle: 'Edits Volume',
          label: LABEL,
          trackTitle: 'Call Your Name',
        }),
      ],
      { [FIRST + 1000]: ['Call Your Name'] }
    );

    expect((await getSearchExamples(NOW)).examples).toEqual({});
    expect(search).not.toHaveBeenCalled();
  });
});

describe('a whole set', () => {
  const artistNames = [
    'Juana Molina',
    'Jessica Pratt',
    'Cat Power',
    'Nilüfer Yanya',
    'Duke Ellington',
    'Hermanos Gutiérrez',
    'Stereolab',
    'Autechre',
  ];
  const ids = eligibleIds(artistNames.length);
  const plays = ids.map((id, i) =>
    play(id, artistNames[i], { albumTitle: `Harbor Album${i}`, label: LABEL, trackTitle: `Slow Morning ${i}` })
  );
  const tracks = Object.fromEntries(plays.map((p) => [p.albumId, [p.trackTitle]]));

  /** A catalog in which every check passes. */
  const everythingPasses = () => {
    search.mockImplementation(({ q }) => {
      if (q.startsWith('label:')) {
        return Promise.resolve(answer([by(ids[0], { label: LABEL })], 5));
      }
      const song = plays.find((p) => p.trackTitle.toLowerCase() === q);
      if (song) {
        return Promise.resolve(answer([by(song.artistId, { matched_via: [{ title: song.trackTitle }] })]));
      }
      const named = plays.find((p) => q.replaceAll('"', '').startsWith(p.artistName.toLowerCase()));
      const total = q.includes(' OR ') ? 9 : q.includes(' NOT ') ? 1 : 3;
      return Promise.resolve(answer([by(named.artistId)], total));
    });
  };

  beforeEach(() => {
    seed(plays, tracks);
    everythingPasses();
  });

  it('has all five lines, the date and no artist twice', async () => {
    const { date, examples } = await getSearchExamples(NOW);

    expect(date).toBe(DAY);
    expect(Object.keys(examples).sort()).toEqual(['either', 'label', 'phrase', 'song', 'without']);
    const texts = [examples.phrase, examples.without, examples.either].join(' ');
    const songArtist = plays.find((p) => p.trackTitle.toLowerCase() === examples.song);
    const appearances = plays.map(
      (p) => texts.split(p.artistName.toLowerCase()).length - 1 + (p === songArtist ? 1 : 0)
    );
    expect(Math.max(...appearances)).toBe(1);
  });

  it('does not depend on the order the rows were read in', async () => {
    const first = await getSearchExamples(NOW);
    __resetSearchExamplesForTests();
    seed([...plays].reverse(), tracks);

    expect(await getSearchExamples(NOW)).toEqual(first);
  });

  it('builds once for two calls at once and keeps it for the day', async () => {
    const [first, second] = await Promise.all([getSearchExamples(NOW), getSearchExamples(NOW)]);
    const third = await getSearchExamples(new Date('2026-12-31T10:59:00Z'));

    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(readPlays).toHaveBeenCalledTimes(1);
  });

  it('builds again on the next station day', async () => {
    await getSearchExamples(NOW);
    const next = await getSearchExamples(NEXT_DAY);

    expect(next.date).toBe('2026-12-31');
    expect(readPlays).toHaveBeenCalledTimes(2);
  });

  it('reads and searches nothing with the shared matcher off', async () => {
    setFlag('CATALOG_SHARED_MATCHER_ENABLED', false);

    expect(await getSearchExamples(NOW)).toEqual({ date: DAY, examples: {} });
    expect(readPlays).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it('has no song and searches no title with track matching off', async () => {
    setFlag('CATALOG_TRACK_INDEX_MATCH_ENABLED', false);

    const { examples } = await getSearchExamples(NOW);

    expect(examples.song).toBeUndefined();
    expect(examples.phrase).toBeDefined();
    expect(searched().filter((q) => q.includes('slow morning'))).toEqual([]);
  });

  it('stops at 20 searches when every check fails', async () => {
    answers({});

    expect((await getSearchExamples(NOW)).examples).toEqual({});
    expect(search).toHaveBeenCalledTimes(20);
  });

  it('leaves out a line with no pick', async () => {
    seed(
      plays.map((p) => ({ ...p, label: null })),
      tracks
    );

    expect((await getSearchExamples(NOW)).examples).not.toHaveProperty('label');
  });

  it.each([
    ['a song title', { trackTitle: 'Shit Morning' }],
    ['an artist name', { artistName: 'The Shit Birds' }],
    ['the word after NOT', { albumTitle: 'Bullshit Weather' }],
    ['a label', { label: 'Shit Records' }],
  ])('never searches or returns a blocked word in %s', async (_case, over) => {
    const spoiled = plays.map((p) => ({ ...p, ...over }));
    seed(spoiled, Object.fromEntries(spoiled.map((p) => [p.albumId, [p.trackTitle]])));
    answers({});

    const { examples } = await getSearchExamples(NOW);

    expect([...searched(), ...Object.values(examples)].filter((text) => /shit/i.test(text))).toEqual([]);
  });

  describe('a failed build', () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: NOW });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('is kept for 60 seconds and then built again', async () => {
      readPlays.mockImplementationOnce(() => read(() => Promise.reject(new Error('down'))));
      await expect(getSearchExamples(NOW)).rejects.toThrow('down');

      jest.advanceTimersByTime(59_000);
      await expect(getSearchExamples(NOW)).rejects.toThrow('down');
      expect(readPlays).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(1_000);
      await expect(getSearchExamples(NOW)).resolves.toHaveProperty('date', DAY);
      expect(readPlays).toHaveBeenCalledTimes(2);
    });

    it('of the day before that fails late leaves the new day’s entry alone', async () => {
      let fail: (error: Error) => void = () => {};
      readPlays.mockImplementationOnce(() => read(() => new Promise((_resolve, reject) => (fail = reject))));
      const old = getSearchExamples(NOW);
      await getSearchExamples(NEXT_DAY);
      fail(new Error('late'));
      await expect(old).rejects.toThrow('late');

      jest.advanceTimersByTime(120_000);
      await getSearchExamples(NEXT_DAY);

      expect(readPlays).toHaveBeenCalledTimes(2);
    });
  });
});
