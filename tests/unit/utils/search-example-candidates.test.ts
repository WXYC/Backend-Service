import { createHash } from 'node:crypto';
import {
  eligibleOn,
  isUsable,
  playWindow,
  quoted,
  ranked,
  stationDay,
} from '../../../apps/backend/utils/search-example-candidates';

describe('stationDay', () => {
  it.each([
    ['2026-12-30T10:59:00Z', '2026-12-29'],
    ['2026-12-30T11:00:00Z', '2026-12-30'],
    ['2026-07-01T09:59:00Z', '2026-06-30'],
    ['2026-07-01T10:00:00Z', '2026-07-01'],
    ['2027-03-14T10:00:00Z', '2027-03-14'],
    ['2027-11-07T10:59:00Z', '2027-11-06'],
    ['2027-11-07T11:00:00Z', '2027-11-07'],
  ])('%s is %s', (now, day) => {
    expect(stationDay(new Date(now))).toBe(day);
  });
});

describe('playWindow', () => {
  it.each([
    ['2026-12-30', '2026-12-23T11:00:00.000Z', '2026-12-30T11:00:00.000Z'],
    // Across the spring change the two ends have different offsets.
    ['2027-03-16', '2027-03-09T11:00:00.000Z', '2027-03-16T10:00:00.000Z'],
    ['2027-11-09', '2027-11-02T10:00:00.000Z', '2027-11-09T11:00:00.000Z'],
  ])('the window of %s', (day, from, to) => {
    const window = playWindow(day);
    expect(window.from.toISOString()).toBe(from);
    expect(window.to.toISOString()).toBe(to);
  });
});

describe('isUsable', () => {
  it.each(['cat power', 'nilüfer yanya', "o'rourke", 'nilüfer'.normalize('NFD'), 'back to the old'])(
    'takes %p',
    (text) => {
      expect(isUsable(text)).toBe(true);
    }
  );

  it.each([
    'eddie "lockjaw" davis',
    'NOT Waving',
    'simon and garfunkel',
    'this or that',
    'ac/dc',
    'label:x',
    'back, baby',
    'ab',
    '1999',
    'a'.repeat(31),
  ])('refuses %p', (text) => {
    expect(isUsable(text)).toBe(false);
  });

  it.each(['shit', 'SHIT', 'shít', 'bull-shit', 'the piss artists'])('refuses the blocked word in %p', (text) => {
    expect(isUsable(text)).toBe(false);
  });

  it.each(['scunthorpe', 'hancock'])('takes %p, which only contains a blocked word', (text) => {
    expect(isUsable(text)).toBe(true);
  });
});

describe('eligibleOn', () => {
  it('takes an artist on exactly one of any two days in a row', () => {
    const days = ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'];
    for (let id = 1; id <= 200; id++) {
      for (let i = 1; i < days.length; i++) {
        expect([eligibleOn(days[i - 1], id), eligibleOn(days[i], id)].filter(Boolean)).toHaveLength(1);
      }
    }
  });

  it('compares the first byte of the key hash with the day number', () => {
    const byte = createHash('sha256').update('17').digest()[0];
    const dayNumber = Date.parse('2026-12-30T00:00:00Z') / 86_400_000;
    expect(eligibleOn('2026-12-30', 17)).toBe(byte % 2 === dayNumber % 2);
  });
});

describe('ranked', () => {
  const items = ['stereolab', 'juana molina', 'cat power', 'jessica pratt', 'duke ellington', 'nilüfer yanya'];
  const key = (item: string) => item;

  it('gives the same order for shuffled input', () => {
    const shuffled = [items[3], items[0], items[5], items[1], items[4], items[2]];
    expect(ranked('2026-12-30', 'phrase', shuffled, key)).toEqual(ranked('2026-12-30', 'phrase', items, key));
  });

  it('gives another order on another day and on another line', () => {
    const today = ranked('2026-12-30', 'phrase', items, key);
    expect(ranked('2026-12-31', 'phrase', items, key)).not.toEqual(today);
    expect(ranked('2026-12-30', 'either', items, key)).not.toEqual(today);
  });

  it('leaves its input alone', () => {
    const input = [...items];
    ranked('2026-12-30', 'phrase', input, key);
    expect(input).toEqual(items);
  });
});

describe('quoted', () => {
  it.each([
    ['cat power', '"cat power"'],
    ['stereolab', 'stereolab'],
  ])('%s is %s', (name, result) => {
    expect(quoted(name)).toBe(result);
  });
});
