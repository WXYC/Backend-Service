/**
 * The pure half of the daily example searches (`library-search-examples.service.ts`): which station day it is, which
 * plays and texts may be used, and in what order. Nothing here is random or depends on the order rows were read in, so
 * a restart picks the same set.
 */
import { createHash } from 'node:crypto';
import { nyCalendarDate, nyWallClockToUtc } from '@wxyc/database';
import { BLOCKED_STEMS, BLOCKED_WORDS, INNOCENT_PHRASES } from './search-example-blocked-words.js';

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

/**
 * The words the block list is asked about, lower case and without accents: the text split at anything that is not a
 * letter or digit, and each spaced part with its punctuation taken out, so that a hyphen does not hide a compound.
 */
const plainWords = (text: string): string[] => {
  const plain = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(INNOCENT_PHRASES, ' ');
  return [
    ...plain.split(ANY_BUT_LETTERS_AND_DIGITS),
    ...plain.split(' ').map((part) => part.replace(ANY_BUT_LETTERS_AND_DIGITS, '')),
  ];
};

const isBlocked = (word: string): boolean => BLOCKED_WORDS.has(word) || BLOCKED_STEMS.some((stem) => stem.test(word));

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
    !plainWords(composed).some(isBlocked)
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
