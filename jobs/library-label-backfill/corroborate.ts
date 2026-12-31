/**
 * Decide whether a rotation row supports writing its label onto a library
 * record (BS#2672).
 *
 * A rotation row's link to a record is not curated, so its own artist and title
 * are compared with the record's. A wrong label is worse than a blank one:
 * every doubtful case fails. Everything here is pure.
 */

import { foldArtistName } from '@wxyc/database';

import {
  FORMAT_MARKING,
  NUMBER_WORDS,
  SIMILARITY_THRESHOLD,
  similarity,
  titleTokens,
} from '../library-call-number-dedup/classify.js';
import { isVariousArtistsCredit } from '../va-apple-music-url-remediation/va-artist.js';

/** The library record's own text; `null` where the column is. */
export interface CatalogRecord {
  /** `COALESCE(library.artist_name, artists.artist_name)`. */
  artistName: string | null;
  alternateArtistName: string | null;
  albumArtist: string | null;
  albumTitle: string | null;
}

/** The artist and title a rotation row carries. */
export interface RotationText {
  artistName: string;
  albumTitle: string;
}

/** Which of the four checks a row passed against a record. */
export interface Agreement {
  artist: boolean;
  title: boolean;
  /** `live`, and any spelling of `remix`, appear on both titles or neither. */
  liveRemix: boolean;
  /** Both titles name the same numbers and letters. */
  numbers: boolean;
}

/** `vol.` and `Volume` are one word. The short forms are too short to be a title alone. */
const ABBREVIATIONS: ReadonlyMap<string, string> = new Map([
  ['volume', 'vol'],
  ['volumes', 'vols'],
  ['part', 'pt'],
  ['parts', 'pts'],
]);
const NUMBERING_WORDS: ReadonlySet<string> = new Set(ABBREVIATIONS.values());

/** Numbers `NUMBER_WORDS` does not hold. Ordinals keep their suffix, apart from bare numbers. */
const MORE_NUMBER_WORDS: ReadonlyMap<string, string> = new Map(
  (
    'eleven:11 twelve:12 thirteen:13 fourteen:14 fifteen:15 sixteen:16 seventeen:17 eighteen:18 nineteen:19 twenty:20 ' +
    'first:1st second:2nd third:3rd fourth:4th fifth:5th sixth:6th seventh:7th eighth:8th ninth:9th tenth:10th'
  )
    .split(' ')
    .map((pair) => pair.split(':') as [string, string])
);

/** Roman numerals 1 to 39. Nothing with L, C, D or M, so `mix` is a word. */
const ROMAN = /^(x{0,3})(ix|iv|v?i{0,3})$/;
const ROMAN_UNITS = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix'];
/** A word of one letter: a numeral, a part's letter or a word. */
const LONE_LETTER = /^[a-z]$/;

/** A token as a number when it is a Roman numeral. A lone one counts only after `vol` or `pt`. */
const fromRoman = (token: string, previous: string | undefined): string => {
  const match = ROMAN.exec(token);
  if (!match || (LONE_LETTER.test(token) && !NUMBERING_WORDS.has(previous ?? ''))) {
    return token;
  }
  return String(match[1].length * 10 + ROMAN_UNITS.indexOf(match[2]));
};

const asDigits = (tokens: readonly string[]): string[] =>
  tokens
    .map((t) => NUMBER_WORDS.get(t) ?? MORE_NUMBER_WORDS.get(t) ?? ABBREVIATIONS.get(t) ?? t)
    .map((t, i, all) => fromRoman(t, all[i - 1]));

/** `remix`, `re-mixed`, `re mixes` and `rmx`, but not `premix`. */
const REMIX = /\b(?:re[\s\u2010-\u2015-]*mix(?:es|ed|ing)?|rmx)\b/;
const LIVE = /\blive\b/;

/**
 * Folded text ready to split into words: apostrophes and dotted initials closed
 * up, and every quote dropped that is not an inch mark. `FORMAT_MARKING` allows
 * a space before the quote, so in `Vol. 7 "Dub"` it would read the 7 as a disc
 * size.
 */
const readable = (text: string): string =>
  foldArtistName(text)
    .replace(/(?<!\d)(?:"|''|“|″)(.*?)(?:"|''|”|″)/g, ' $1 ')
    .replace(/(?<!\d)(?:"|''|”|″)/g, ' ')
    .replace(/(?<=[a-z])['’](?=[a-z])/g, '')
    .replace(/\b(?:[a-z]\.){2,}/g, (initials) => initials.replace(/\./g, ''));

/** A title's words, without format decoration. The remix words have their own check. */
const titleWords = (title: string): string[] =>
  asDigits(titleTokens(readable(title).replace(new RegExp(REMIX, 'g'), ' ')));

/** Other spellings of the words that name a generation. */
const GENERATIONS: ReadonlyMap<string, string> = new Map([
  ['junior', 'jr'],
  ['jnr', 'jr'],
  ['senior', 'sr'],
  ['snr', 'sr'],
]);

/** An artist name's words. All of them are the name, apart from `the` and `and`. */
const artistWords = (name: string): string[] =>
  asDigits(
    readable(name)
      .split(/[^a-z0-9]+/)
      .filter((t) => t !== '' && t !== 'the' && t !== 'and')
      .map((t) => GENERATIONS.get(t) ?? t)
  );

/**
 * What numbers or letters some words, in order: digits, lone letters, and `vol`
 * or `pt`, which catches a number written in a way not read here.
 */
const numbering = (tokens: readonly string[]): string =>
  tokens
    .flatMap((t) =>
      LONE_LETTER.test(t) || NUMBERING_WORDS.has(t)
        ? [t]
        : (t.match(/\d+/g) ?? []).map((digits) => String(Number(digits)))
    )
    .join();

/** The text itself, folded, for comparisons that must not lose anything. */
const asWritten = (text: string): string => foldArtistName(text).replace(/\s+/g, ' ').trim();

/** Whether folding would throw letters away: any outside a-z and 0-9 once accents are gone. */
const losesLetters = (text: string): boolean => /(?![a-z0-9])[\p{L}\p{N}]/u.test(asWritten(text));

/** Compare two texts by their words, or whole when splitting them would lose letters. */
const compare = (a: string, b: string, byWords: () => boolean): boolean =>
  losesLetters(a) || losesLetters(b) ? asWritten(a) === asWritten(b) : byWords();

/** Whether one added, missing or changed character at most separates two words. */
const oneEditApart = (a: string, b: string): boolean => {
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  let at = 0;
  while (at < shorter.length && shorter[at] === longer[at]) {
    at++;
  }
  return shorter.slice(at + (shorter.length === longer.length ? 1 : 0)) === longer.slice(at + 1);
};

/**
 * Whether two different words are one word mistyped. They start with the same
 * letter, since a change there makes another word (`Incomplete`, `Mountain`),
 * and are long enough that one letter is not the difference between two words.
 */
const isTypo = (a: string, b: string): boolean =>
  a[0] === b[0] && Math.min(a.length, b.length) >= 5 && oneEditApart(a, b) && similarity(a, b) >= SIMILARITY_THRESHOLD;

type SameWords = (a: readonly string[], b: readonly string[]) => boolean;

/** Equal once joined. No words is no evidence. */
const sameExactly: SameWords = (a, b) => a.length > 0 && a.join('') === b.join('');

/** The same exactly, or the same number of words with only typos between them. */
const sameSpelling: SameWords = (a, b) =>
  sameExactly(a, b) ||
  (a.length > 0 && a.length === b.length && a.every((word, i) => word === b[i] || isTypo(word, b[i])));

/** Whether words are enough to stand for a longer name: two that are not numbering, or one of five characters. */
const isEnough = (tokens: readonly string[], two: boolean): boolean => {
  const meaningful = tokens.filter((t) => !NUMBERING_WORDS.has(t) && !LONE_LETTER.test(t) && !/^\d+$/.test(t));
  return meaningful.length >= 2 || (!two && (meaningful[0]?.length ?? 0) >= 5);
};

/** Words that name a generation, so both artist names have them or neither. */
const generation = (tokens: readonly string[]): string => tokens.filter((t) => t === 'jr' || t === 'sr').join();

/** Whether the shorter artist name, of two words or more, is an unbroken run of the longer. */
const isPartOfName = (a: readonly string[], b: readonly string[]): boolean => {
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return (
    generation(a) === generation(b) &&
    isEnough(shorter, true) &&
    longer.some((_, start) => shorter.every((word, i) => longer[start + i] === word))
  );
};

/** A near match of two artist names: a typo apart, or one part of the other (`Matthew Shipp Duo`). */
const nearOrPart: SameWords = (a, b) => sameSpelling(a, b) || isPartOfName(a, b);

/** Whether two credits are one artist, by `same`. A various-artists credit matches only another. */
const sameArtist = (a: string, b: string, same: SameWords): boolean => {
  if (isVariousArtistsCredit(a) || isVariousArtistsCredit(b)) {
    return isVariousArtistsCredit(a) && isVariousArtistsCredit(b);
  }
  return compare(a, b, () => {
    const [x, y] = [artistWords(a), artistWords(b)];
    return numbering(x) === numbering(y) && same(x, y);
  });
};

/** Where a subtitle may begin: `:` `;` `(` `[`, or a dash with a space after it. */
const SUBTITLE_MARK = /[:;([]|(?<=[\s\p{L}\p{N}])[-–—](?=\s)/gu;

/** Whether `longer` is `title` followed by a subtitle. */
const isSubtitled = (title: string, longer: string, two: boolean): boolean => {
  const words = titleWords(title);
  const text = asWritten(longer);
  return (
    isEnough(words, two) &&
    [...text.matchAll(SUBTITLE_MARK)].some((mark) => sameSpelling(titleWords(text.slice(0, mark.index)), words))
  );
};

/**
 * Words that make a title another record, so both titles have them or neither:
 * those `titleTokens` drops that are more than a format or grammar, then those
 * a subtitle uses to name another version. `live` and remixes have their own
 * check.
 */
const VERSION_WORDS: ReadonlySet<string> = new Set(
  (
    'clean dirty lyric version extended bonus track tracks missing double fulllength ' +
    'instrumental instrumentals acoustic demo demos dub concert ' +
    'singles mix mixes edit edits versions unplugged outtakes covers karaoke'
  ).split(' ')
);

const versionWords = (title: string): string =>
  // Remixes have their own check, and `re-mix` is not a `mix`.
  [
    ...new Set(
      asWritten(title)
        .replace(new RegExp(REMIX, 'g'), ' ')
        .match(/[a-z0-9]+/g)
    ),
  ]
    .filter((word) => VERSION_WORDS.has(word))
    .sort()
    .join();

/** `1967-1972`, `1967-72` and `'67-'72`. A two-digit end is not a disc size. */
const YEAR_RANGE =
  /(?:\b(?:19|20)|['’])(\d\d)\s*[-–—]\s*(?:(?:19|20)\d\d\b|['’]?(\d\d)\b(?!\s*(?:"|''|”|″|-?\s*inch)))/g;
/** A title without its year ranges. A short end is later than the start, or in the next century. */
const undated = (title: string): string =>
  title.replace(YEAR_RANGE, (range, from: string, to?: string) =>
    to === undefined || to > from || (from >= '70' && to < '30') ? ' ' : range
  );

/**
 * Whether two titles name one record: the same words, or one the other with a
 * subtitle. A year range on one side only is ignored.
 */
const sameTitle = (a: string, b: string, two: boolean): boolean => {
  const [x, y] = undated(a) !== a && undated(b) !== b ? [a, b] : [undated(a), undated(b)];
  return compare(
    x,
    y,
    () =>
      versionWords(x) === versionWords(y) &&
      (sameSpelling(titleWords(x), titleWords(y)) || isSubtitled(x, y, two) || isSubtitled(y, x, two))
  );
};

const SELF_TITLED = /\bs\s*\/\s*t\b|\bself[\s-]*titled\b/;
/** What may stand beside a title without making it another one. */
const BESIDE_A_TITLE = /[()[\]{}]|\b(?:cd|lp|ep|single|maxi|vinyl|disc|promo|reissue|remastered)\b/g;

/** A title without its format markings, brackets and plain format words. */
const bare = (title: string): string =>
  readable(title).replace(FORMAT_MARKING, ' ').replace(BESIDE_A_TITLE, ' ').trim();

/** Whether a title mentions the mark, read before folding drops the slash. */
const mentionsSelfTitled = (title: string): boolean => SELF_TITLED.test(asWritten(title));

/** Whether a title is the mark and nothing else of substance. */
const isSelfTitled = (title: string): boolean => {
  const rest = bare(title);
  return SELF_TITLED.exec(rest)?.[0] === rest;
};

const recordArtists = (record: CatalogRecord): string[] =>
  [record.artistName, record.alternateArtistName, record.albumArtist].filter((name) => name !== null);

/**
 * On a self-titled record, by mark or by name, the title says nothing the
 * artist does not, so the row must name that very artist: `Prince` is not
 * `Prince Buster`, and no typo is allowed.
 */
const artistAgrees = (row: RotationText, record: CatalogRecord): boolean => {
  const recordTitle = record.albumTitle ?? '';
  const artists = recordArtists(record);
  const namedFor = artists.filter((name) => sameArtist(recordTitle, name, sameSpelling));
  const selfTitled = namedFor.length > 0 || isSelfTitled(row.albumTitle) || isSelfTitled(recordTitle);
  const same = selfTitled ? sameExactly : nearOrPart;
  return (namedFor.length > 0 ? namedFor : artists).some((name) => sameArtist(name, row.artistName, same));
};

/**
 * A row marked self-titled matches a record that is marked too or is named for
 * its artist. A title mentioning the mark is never compared as words: `s` and
 * `t` are inside many titles. Between two compilations, a title needs two
 * words to stand for a subtitled one.
 */
const titleAgrees = (row: RotationText, record: CatalogRecord): boolean => {
  const recordTitle = record.albumTitle ?? '';
  const artists = recordArtists(record);
  if (mentionsSelfTitled(row.albumTitle) || mentionsSelfTitled(recordTitle)) {
    // Every compilation is by "Various Artists", so the mark on one says nothing.
    return (
      !isVariousArtistsCredit(row.artistName) &&
      isSelfTitled(row.albumTitle) &&
      (isSelfTitled(recordTitle) || artists.some((name) => sameArtist(recordTitle, name, sameSpelling)))
    );
  }
  const compilation = isVariousArtistsCredit(row.artistName) && artists.some(isVariousArtistsCredit);
  return sameTitle(row.albumTitle, recordTitle, compilation);
};

const liveRemixAgrees = (a: string, b: string): boolean => {
  const [x, y] = [foldArtistName(a), foldArtistName(b)];
  return [LIVE, REMIX].every((marker) => marker.test(x) === marker.test(y));
};

/** Letters `titleTokens` drops as words: an `a` that ends the title or the part before a subtitle, and `w` not `w/`. */
const droppedLetters = (title: string): string =>
  [
    readable(title)
      .split(SUBTITLE_MARK)
      .some((part) => /\ba\W*$/.test(bare(part))) && 'a',
    /\bw\b(?!\/)/.test(readable(title)) && 'w',
  ]
    .filter(Boolean)
    .join();

/**
 * The numbering of a title, apart from format sizes and year ranges, with the
 * letters `titleTokens` drops. The `s` and `t` of the self-titled mark are not
 * letters in it.
 */
const numberingOf = (title: string): string => {
  if (isSelfTitled(title)) {
    return ';';
  }
  return `${numbering(titleWords(undated(title)))};${droppedLetters(title)}`;
};

/** Compare one rotation row with one record, check by check. */
export const checkEvidence = (row: RotationText, record: CatalogRecord): Agreement => ({
  artist: artistAgrees(row, record),
  title: titleAgrees(row, record),
  liveRemix: liveRemixAgrees(row.albumTitle, record.albumTitle ?? ''),
  numbers: numberingOf(row.albumTitle) === numberingOf(record.albumTitle ?? ''),
});

/** A record passes when one of its rows passes all four checks. */
export const recordPasses = (rows: readonly RotationText[], record: CatalogRecord): boolean =>
  rows.some((row) => Object.values(checkEvidence(row, record)).every(Boolean));
