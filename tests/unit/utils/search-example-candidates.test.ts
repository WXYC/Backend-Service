import { createHash } from 'node:crypto';
import {
  eligibleOn,
  isUsable,
  playWindow,
  quoted,
  ranked,
  stationDay,
} from '../../../apps/backend/utils/search-example-candidates';
import { BLOCKED_STEMS } from '../../../apps/backend/utils/search-example-blocked-words';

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

  // Whole words of the list, with their inflections.
  it.each(
    [
      ['the butts', 'the vibrators', 'easy hoes', 'rapeman', 'dickwad', 'dickcheese', 'sexual', 'sexuality', 'erotic'],
      ['erotica', 'orgy', 'orgies', 'nipples', 'stripper', 'prostitute', 'pimps', 'pimping', 'mofo', 'bugger'],
      ['badasses', 'dumbasses', 'jackasses', 'bitching', 'pissing', 'wanked', 'boobs', 'turds', 'scumbags'],
      ['ejaculates', 'fisting', 'dry humping', 'minge'],
      // A spared phrase spares only itself.
      ['negro', 'helado negro shit', 'negro gallo'],
    ].flat()
  )('refuses %p', (text) => {
    expect(isUsable(text)).toBe(false);
  });

  // Compounds no list could hold, caught by a stem.
  it.each(
    [
      ['butthole surfers', 'fuckemos', 'goatwhore', 'shitmat', 'junglepussy', 'starfuckers', 'crucifucks', 'mindfuck'],
      ['goreshit', 'whorehouse', 'whoredom', 'cuntz', 'goddammit', 'bullshits', 'motherfucka', 'bassholes', 'fucked'],
      ['shitting', 'shittiest', 'bitches', 'pornography', 'orgasmatron', 'bastardsong', 'scunthorpe cunts'],
    ].flat()
  )('refuses %p', (text) => {
    expect(isUsable(text)).toBe(false);
  });

  // Terms written as two words.
  it.each(
    [
      ['blow job', 'blow jobs', 'the blow job', 'hand job', 'Rim Job', 'foot job', 'gang bang', 'gang banging'],
      ['jerk off', 'jerking off', 'jack off', 'circle jerk', 'jerkoff', 'camel toe', 'nut sack', 'ball sack'],
      ['deep throat', 'china man', 'rag head', 'towel head', 'porch monkey', 'jungle bunny', 'gang-bang', 'jerk-off'],
      // Ordinary English, so held only as the whole text or with a hyphen.
      ['hard on', 'Hard Ons', 'strap on', 'hard-on', 'unicorn hard-on', 'the hard-ons', 'strap-ons', 'hardon'],
    ].flat()
  )('refuses %p', (text) => {
    expect(isUsable(text)).toBe(false);
  });

  // Words and spellings the list has to name.
  it.each(
    [
      ['niguh', 'niguhs', 'niguz', 'nigguh', 'nigguz', 'clits', 'chinaman', 'chinamen', 'kaffir', 'wigger'],
      ['fukkin', 'fukk', 'fukking', 'motherfukka', 'muthafukka', 'muthafuka', 'phucking'],
      // Letters run onto a spared phrase or reading.
      ['honky-tonkass', 'honky tonkass', 'shitastic', 'shitoff', 'shitsuck'],
      ['yamashit', 'takeshit', 'mashit', 'shitamachine'],
    ].flat()
  )('refuses %p', (text) => {
    expect(isUsable(text)).toBe(false);
  });

  it.each(
    [
      ['too hard on me', 'so hard on us', 'strap on your boots', 'a good job', 'job blow', 'the rim of it'],
      ['jerk chicken', 'china girl', 'fukkatsu', 'wiggins', 'honky tonkin', 'doo wops', 'yamashita tatsuro'],
      ['matsushita', 'kinoshita', 'kazuashita', 'yoshitoshi', 'yoshitaka', 'takeshita', 'fushitsusha'],
    ].flat()
  )('takes %p', (text) => {
    expect(isUsable(text)).toBe(true);
  });

  it.each(
    [
      ['the space negros', 'motherfu', 'superpowerpusssy', 'pussssy'],
      ['porch monkeys', 'jungle bunnies', 'half breeds', 'halfbreeds', 'nutsacks', 'nut sacks'],
      ['gang banger', 'gang bangers', 'gangbanger', 'jacked off', 'jacks off', 'phuk', 'phukk'],
      ['a hard on', 'My Hard On'],
      // Listed once, as a two-word term or by the stem.
      ['ballsack', 'chinaman', 'deepthroat', 'halfbreed', 'nutsack', 'raghead', 'ragheads', 'towelhead'],
      ['towelheads', 'shitass', 'shitasses'],
    ].flat()
  )('refuses %p', (text) => {
    expect(isUsable(text)).toBe(false);
  });

  // Common spellings of listed words.
  it.each(
    [
      ["big pimpin'", 'pimpin', 'pissin', 'rapin', 'humpin', 'wankin', 'jackin off', 'jerkin off', 'gang bangin'],
      ['sexxx', 'sexxy', 'sexxxy', 'xxx', 'XXXX', 'fatass', 'fatasses', 'dickface', 'dickfaces', 'cocksuck'],
      ['cocksucker', 'cocksuckers', 'cocksucking', 'cocksuckin', 'trannie', 'fagot', 'fagots', 'negress'],
      ['negresses', 'nignog', 'nignogs', 'nig-nog'],
    ].flat()
  )('refuses %p', (text) => {
    expect(isUsable(text)).toBe(false);
  });

  it.each([
    'cumin',
    'basin street',
    'robin',
    'latin',
    'martin',
    'cabin',
    'muffin',
    'assassin',
    'fagotto',
    'jerkin',
    'xxi',
  ])('takes %p, which only looks close', (text) => {
    expect(isUsable(text)).toBe(true);
  });

  it.each(['mother-fucker', 'blow-job', 'hand-job', 'butt-hole', 'ass-hole', "mind'fuck", 'shit-head'])(
    'refuses %p, joined or split at its punctuation',
    (text) => {
      expect(isUsable(text)).toBe(false);
    }
  );

  it.each(BLOCKED_STEMS.map((stem) => stem.source).filter((source) => /^[a-z]+$/.test(source)))(
    'refuses any word holding the stem %p',
    (stem) => {
      expect(isUsable(`xx${stem}xx`)).toBe(false);
    }
  );

  it.each(
    [
      [
        'scunthorpe',
        'hancock',
        'peacock',
        'buzzcocks',
        'essex',
        'ron sexsmith',
        'dickinson',
        'cockburn',
        'butterfield',
      ],
      ['grape', 'therapist', 'classic', 'bass', 'john lee hooker', 'the shaggs', 'supersuckers', 'the homosexuals'],
      // Ordinary names and genres that hold a listed word.
      ['van dyke parks', 'helado negro', 'sonido gallo negro', 'honky tonk heroes', 'honky-tonk man', 'doo wop gold'],
      ['doo-wop'],
      ['yamashita', 'fushitsusha', 'yoshitomo', 'pussycat dolls', 'heterotic', 'phoenix', 'cucumber', 'nightingale'],
    ].flat()
  )('takes %p', (text) => {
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
