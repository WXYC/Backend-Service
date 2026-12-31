/**
 * The pure half of the daily example searches (`library-search-examples.service.ts`): which station day it is, which
 * plays and texts may be used, and in what order. Nothing here is random or depends on the order rows were read in, so
 * a restart picks the same set.
 */
import { createHash } from 'node:crypto';
import { nyCalendarDate, nyWallClockToUtc } from '@wxyc/database';
import {
  BLOCKED_STEMS,
  BLOCKED_WORDS,
  INNOCENT_PHRASES,
  TWO_WORD_TERMS,
  WHOLE_TEXT_TERMS,
} from './search-example-blocked-words.js';

/** When the set changes, on the station's clock. */
const CHANGE_AT = '06:00';
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 7;

/** A track play, linked to a record, as an example can use it. Names and label are the catalog's. */
export type Play = {
  albumId: number;
  artistId: number;
  artistName: string;
  albumTitle: string;
  label: string | null;
  trackTitle: string | null;
};

/** Days since 1970-01-01. */
const dayNumber = (day: string): number => Date.parse(`${day}T00:00:00Z`) / DAY_MS;

const addDays = (day: string, days: number): string =>
  new Date((dayNumber(day) + days) * DAY_MS).toISOString().slice(0, 10);

/** The `YYYY-MM-DD` station day of an instant: before 6:00 AM Eastern, it is still the day before. */
export function stationDay(now: Date): string {
  const date = nyCalendarDate(now);
  // Not six hours taken from `now`: that is an hour off on the days the clocks change.
  return now < nyWallClockToUtc(date, CHANGE_AT) ? addDays(date, -1) : date;
}

/** The plays a station day's set is drawn from: `[from, to)`, the seven days up to 6:00 AM that day. */
export function playWindow(day: string): { from: Date; to: Date } {
  return {
    from: nyWallClockToUtc(addDays(day, -WINDOW_DAYS), CHANGE_AT),
    to: nyWallClockToUtc(day, CHANGE_AT),
  };
}

const ANY_BUT_LETTERS_AND_DIGITS = /[^\p{L}\p{N}]+/gu;

/** A word as written, and, if it ends in `in`, as the `ing` it may stand for (`pimpin'`). */
const readings = (word: string): string[] => (word.endsWith('in') ? [word, `${word}g`] : [word]);

/**
 * Whether the block list holds a text back, read lower case and without accents. It is split into words at anything
 * that is not a letter or digit; each spaced part is also read with its punctuation taken out, so that a hyphen does
 * not hide a compound; and neighbouring words are read joined, for the terms written as two.
 */
const isBlocked = (text: string): boolean => {
  const lower = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  if (WHOLE_TEXT_TERMS.has(lower)) {
    return true;
  }
  const plain = lower.replace(INNOCENT_PHRASES, ' ');
  const split = plain.split(ANY_BUT_LETTERS_AND_DIGITS).filter(Boolean);
  const stripped = plain.split(' ').map((part) => part.replace(ANY_BUT_LETTERS_AND_DIGITS, ''));
  const pairs = split
    .slice(1)
    .flatMap((word, i) => readings(split[i]).flatMap((first) => readings(word).map((second) => first + second)));
  return (
    [...split, ...stripped]
      .flatMap(readings)
      .some(
        (word) => BLOCKED_WORDS.has(word) || TWO_WORD_TERMS.has(word) || BLOCKED_STEMS.some((stem) => stem.test(word))
      ) || pairs.some((pair) => TWO_WORD_TERMS.has(pair))
  );
};

const USABLE_CHARACTERS = /^[\p{L}\p{N} '’-]+$/u;
const OPERATOR_WORD = /^(and|or|not)$/i;

/**
 * Whether a text may stand in an example: 3 to 30 characters of letters, digits, spaces, apostrophes and hyphens, at
 * least one letter, no word the search reads as an operator, and no blocked word.
 */
export function isUsable(text: string): boolean {
  const composed = text.normalize('NFC');
  const length = [...composed].length;
  return (
    length >= 3 &&
    length <= 30 &&
    USABLE_CHARACTERS.test(composed) &&
    /\p{L}/u.test(composed) &&
    !composed.split(' ').some((word) => OPERATOR_WORD.test(word)) &&
    !isBlocked(composed)
  );
}

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

/** An artist id or label name is taken only on days of one parity, so never two days running. */
export function eligibleOn(day: string, key: string | number): boolean {
  return sha256(String(key))[0] % 2 === dayNumber(day) % 2;
}

/** `items` in a line's order for a day. Keys must be distinct, or ties keep the input's order. */
export function ranked<T>(day: string, line: string, items: T[], key: (item: T) => string | number): T[] {
  return items
    .map((item) => ({ item, hash: sha256(`${day}|${line}|${key(item)}`).toString('hex') }))
    .sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
    .map(({ item }) => item);
}

/** A name as one search term: in quotes if it has more than one word. */
export function quoted(name: string): string {
  return name.includes(' ') ? `"${name}"` : name;
}
