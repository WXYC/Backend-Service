/**
 * Repair of one stored string that was UTF-8, got decoded as CP1252 (Windows-1252) and was stored again, so that
 * `Nação` reads `NaÃ§Ã£o`. Pure; no imports.
 *
 * Reversing it means turning each character back into its CP1252 byte and decoding those bytes as UTF-8. Correct text
 * almost never survives that: `ó` alone is not valid UTF-8. The exceptions are accented capitals before punctuation
 * (`ZOË’S` is byte-for-byte valid UTF-8 for `ZO˒S`), so a reversal also says whether the text alone settles it.
 */

export type TextRepair =
  | { status: 'clean' }
  | { status: 'repaired'; value: string; certain: boolean }
  | { status: 'twice_damaged' }
  | { status: 'unrepairable' };

/**
 * CP1252's printable characters in 0x80-0x9F, by byte. Its five undefined bytes (0x81, 0x8D, 0x8F, 0x90, 0x9D) are
 * absent: a decoder passes them through as the C1 control with the same number, which `toByte` handles with every other
 * character up to U+00FF.
 */
const CP1252_HIGH: Record<number, number> = {
  0x80: 0x20ac,
  0x82: 0x201a,
  0x83: 0x0192,
  0x84: 0x201e,
  0x85: 0x2026,
  0x86: 0x2020,
  0x87: 0x2021,
  0x88: 0x02c6,
  0x89: 0x2030,
  0x8a: 0x0160,
  0x8b: 0x2039,
  0x8c: 0x0152,
  0x8e: 0x017d,
  0x91: 0x2018,
  0x92: 0x2019,
  0x93: 0x201c,
  0x94: 0x201d,
  0x95: 0x2022,
  0x96: 0x2013,
  0x97: 0x2014,
  0x98: 0x02dc,
  0x99: 0x2122,
  0x9a: 0x0161,
  0x9b: 0x203a,
  0x9c: 0x0153,
  0x9e: 0x017e,
  0x9f: 0x0178,
};

const BYTE_BY_CHAR = new Map(Object.entries(CP1252_HIGH).map(([byte, codePoint]) => [codePoint, Number(byte)]));

const toByte = (codePoint: number): number | undefined =>
  BYTE_BY_CHAR.get(codePoint) ?? (codePoint <= 0xff ? codePoint : undefined);

/** Every character that stands for a UTF-8 continuation byte (0x80-0xBF), as a regex class body. */
const CONTINUATION = `\\u0080-\\u00bf${[...BYTE_BY_CHAR]
  .filter(([, byte]) => byte <= 0xbf)
  .map(([codePoint]) => `\\u${codePoint.toString(16).padStart(4, '0')}`)
  .join('')}`;

/** What a string has to contain to be looked at: `Ã` or `Â`, or a UTF-8 lead byte followed by a continuation byte. */
const SUSPECT = new RegExp(`[ÃÂ]|[\\u00c2-\\u00f4][${CONTINUATION}]`);

/** A mangled `Ã` or `Â`, the commonest sign that damage is still present after one pass. */
const STILL_DAMAGED = new RegExp(`[ÃÂ][${CONTINUATION}]`);

/** A whole mangled multi-byte sequence anywhere in a string, so a part damaged twice does not hide behind the rest. */
const SEQUENCE = new RegExp(
  `[\\u00c2-\\u00df][${CONTINUATION}]|[\\u00e0-\\u00ef][${CONTINUATION}]{2}|[\\u00f0-\\u00f4][${CONTINUATION}]{3}`
);

/**
 * A stored pair that correct text can also hold: a capital from `Ã` to `È` (the leads that reverse to Latin letters)
 * and then a mark that ordinarily follows a word, as in `AMANHÃ…` or `BLÅ’S`. After a lower-case letter it is damage
 * (`WaÅ‚`), and so it is before one unless a capital comes first (`Å“uvre`).
 */
const PAIR = '[Ã-È][\\u00a0«»‘’‚“”„…–—‹›•†‡™]';
const AMBIGUOUS_PAIR = new RegExp(`(?<=\\p{Lu})${PAIR}|(?<!\\p{Ll})${PAIR}(?!\\p{Ll})`, 'u');

/** The Latin letters names are written in. The rest of the Latin blocks is where correct text lands when reversed. */
const LATIN = 'A-Za-zªµºÀ-ÖØ-öø-ſƒƠơƯưȘ-țḀ-ỿ';

/** A word of one script. A script other than Latin needs two letters: a lone one is what correct text reverses to. */
const WORD = new RegExp(
  `^(?:[${LATIN}]+|\\p{Script=Greek}{2,}|\\p{Script=Cyrillic}{2,}|\\p{Script=Hebrew}{2,}|\\p{Script=Arabic}{2,}|` +
    `\\p{Script=Thai}{2,}|\\p{Script=Hangul}{2,}|[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}ー々]{2,})$`,
  'u'
);

/** Punctuation, spaces, symbols and numerals a name may carry. Modifier symbols and combining marks are left out. */
const SYMBOL =
  /^(?!\p{Sk})(?=[\p{P}\p{S}\p{Zs}\p{No}])[\u00a0-\u00ff\u2000-\u2bff\u3000-\u303f\uff00-\uffef\u{1f000}-\u{1faff}]$/u;

const WORDS = /\p{L}+/gu;

const isExpected = (text: string): boolean =>
  (text.match(WORDS) ?? []).every((word) => WORD.test(word)) &&
  [...text.replace(WORDS, '')].every((char) => char < '\u0080' || SYMBOL.test(char));

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The bytes `text` came from, decoded as UTF-8; null when some character has no byte or the bytes are not UTF-8. */
function reverseMisdecoding(text: string): string | null {
  const bytes: number[] = [];
  for (const char of text) {
    const byte = toByte(char.codePointAt(0)!);
    if (byte === undefined) {
      return null;
    }
    bytes.push(byte);
  }
  try {
    return utf8.decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/** True when the result of one pass is still damaged: it holds a mangled `Ã` or `Â`, or it can be reversed again. */
const isStillDamaged = (value: string): boolean => {
  if (STILL_DAMAGED.test(value)) {
    return true;
  }
  const again = reverseMisdecoding(value);
  return again !== null && again !== value;
};

/**
 * Classify one stored string. `clean` carries no damage signature. `repaired` gives the text it reverses to, and
 * `certain` is false where the stored string may as well be correct: such a reversal may only be written when a clean
 * row already holds it. `twice_damaged` and `unrepairable` are never written. The whole string is reversed or none of
 * it is.
 */
export function repairText(stored: string): TextRepair {
  if (!SUSPECT.test(stored)) {
    return { status: 'clean' };
  }
  const value = reverseMisdecoding(stored);
  if (value === null) {
    return { status: 'unrepairable' };
  }
  if (isStillDamaged(value)) {
    return { status: 'twice_damaged' };
  }
  const certain = !AMBIGUOUS_PAIR.test(stored) && !SEQUENCE.test(value) && isExpected(value);
  return { status: 'repaired', value, certain };
}
