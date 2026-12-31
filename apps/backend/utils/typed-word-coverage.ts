/**
 * Whether texts account for every word typed, for the ranking of mistyped song titles
 * (`library-song-title-typo.service.ts`). Words are compared here, in the API, on text already folded by the database
 * (`foldedText`), and are split where the word correction splits them: at anything that is not a letter or digit.
 */
import { MAX_OPERANDS } from './tsquery.js';

/** The shortest typed word that is compared one edit away: shorter words have too many spellings within one edit. */
export const MIN_EDITED_LENGTH = 3;
/** The longest typed word that is compared one edit away. */
export const MAX_EDITED_LENGTH = 32;
/** The `pg_trgm` similarity of two words at which one stands for the other. */
const WORD_SIMILARITY_THRESHOLD = 0.5;
/** Typed words that need no counterpart. */
export const EXCEPTED_WORDS: ReadonlySet<string> = new Set(['the', 'a', 'an', 'and', 'of', 'to', 'in', 'on']);

const words = (text: string): string[] => text.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '');

/** The trigrams `pg_trgm` takes from one word: of its characters, with two spaces before and one after. */
const trigrams = (characters: string[]): Set<string> => {
  const padded = [' ', ' ', ...characters, ' '];
  return new Set(Array.from({ length: padded.length - 2 }, (_, i) => padded.slice(i, i + 3).join('')));
};

const similarity = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  let shared = 0;
  for (const trigram of a) {
    if (b.has(trigram)) {
      shared += 1;
    }
  }
  return shared / (a.size + b.size - shared);
};

/** Whether two different words are one deletion, insertion, replacement or swap of neighbours apart. */
const isOneEdit = (a: string[], b: string[]): boolean => {
  if (Math.abs(a.length - b.length) > 1) {
    return false;
  }
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let at = 0;
  while (at < short.length && short[at] === long[at]) {
    at += 1;
  }
  const restMatches = (inShort: number, inLong: number) =>
    short.slice(inShort).join('') === long.slice(inLong).join('');
  if (short.length < long.length) {
    return restMatches(at, at + 1);
  }
  const swapped = short[at] === long[at + 1] && short[at + 1] === long[at];
  return restMatches(at + 1, at + 1) || (swapped && restMatches(at + 2, at + 2));
};

/**
 * A test of whether `texts`, taken together, hold a counterpart of every word of `typed`, but for the excepted words:
 * the same word, a word one edit away (for a typed word of {@link MIN_EDITED_LENGTH} to {@link MAX_EDITED_LENGTH}
 * characters), or a word {@link WORD_SIMILARITY_THRESHOLD} similar or more. With no word left to account for, any
 * texts pass. Only the last `MAX_OPERANDS` distinct words are accounted for, as the word correction corrects only
 * those. Each distinct word of the texts is compared once, however many texts the test is given.
 *
 * @param typed The typed text, folded.
 */
export function typedWordCoverage(typed: string): (texts: readonly (string | null)[]) => boolean {
  const lastFirst = words(typed)
    .filter((word) => !EXCEPTED_WORDS.has(word))
    .reverse();
  const wanted = [...new Set(lastFirst)].slice(0, MAX_OPERANDS).map((word) => {
    const characters = Array.from(word);
    return { word, characters, trigrams: trigrams(characters) };
  });
  const compared = new Map<string, number[]>();

  /** Which of the wanted words `word` stands for. */
  const counterparts = (word: string): number[] => {
    let found = compared.get(word);
    if (found === undefined) {
      const characters = Array.from(word);
      const grams = trigrams(characters);
      found = wanted.flatMap((want, i) => {
        const editable = want.characters.length >= MIN_EDITED_LENGTH && want.characters.length <= MAX_EDITED_LENGTH;
        const matches =
          want.word === word ||
          (editable && isOneEdit(want.characters, characters)) ||
          similarity(want.trigrams, grams) >= WORD_SIMILARITY_THRESHOLD;
        return matches ? [i] : [];
      });
      compared.set(word, found);
    }
    return found;
  };

  return (texts) => {
    const found = new Set(texts.flatMap((text) => words(text ?? '').flatMap(counterparts)));
    return found.size === wanted.length;
  };
}
