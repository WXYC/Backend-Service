/**
 * Repair of one stored string that was UTF-8, got decoded as CP1252 (Windows-1252) and was stored again, so that
 * `Nação` reads `NaÃ§Ã£o`. Pure; no imports.
 *
 * Reversing it means turning each character back into its CP1252 byte and decoding those bytes as UTF-8. Correct text
 * almost never survives that: `ó` alone is not valid UTF-8. The exceptions are why the result is also checked against
 * the scripts a music catalog is written in, since `JOSÉ’S` is byte-for-byte valid UTF-8 for `JOSɒS`.
 */

export type TextRepair = { status: 'clean' } | { status: 'repaired'; value: string } | { status: 'unrepairable' };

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

/** Damage still present after one pass: the text was mangled more than once, or the pass produced nonsense. */
const STILL_DAMAGED = new RegExp(`[ÃÂ][${CONTINUATION}]`);

/**
 * Code point ranges a repaired name or title may use beyond ASCII. Narrow on purpose inside the low blocks: the gaps
 * are where an accented capital followed by punctuation would land (`É’` is U+0252, `ß“` is U+07D3). A repair outside
 * these ranges is reported for a person to look at, never written.
 */
const PLAUSIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00a0, 0x017f], // Latin-1 supplement, Latin Extended-A
  [0x0192, 0x0192], // ƒ
  [0x01a0, 0x01b0], // Vietnamese ơ, ư
  [0x01cd, 0x01dc], // pinyin
  [0x0218, 0x021b], // Romanian ș, ț
  [0x02b0, 0x02ff], // spacing modifiers, ʻokina
  [0x0300, 0x030c], // combining accents
  [0x0323, 0x0323],
  [0x0327, 0x0328],
  [0x0384, 0x03ce], // Greek
  [0x0400, 0x045f], // Cyrillic
  [0x0490, 0x0491],
  [0x05d0, 0x05ea], // Hebrew
  [0x0621, 0x064a], // Arabic
  [0x0e01, 0x0e5b], // Thai
  [0x1e00, 0x1fff], // Latin Extended Additional, Greek Extended
  [0x2000, 0x2bff], // punctuation, currency, letterlike, arrows, symbols
  [0x3000, 0x9fff], // kana, CJK
  [0xac00, 0xd7af], // Hangul
  [0xfb00, 0xfb4f], // ligatures
  [0xfe00, 0xfe0f], // variation selectors
  [0xff00, 0xffef], // half- and full-width forms
  [0x1f000, 0x1faff], // emoji
  [0x20000, 0x2fa1f], // CJK extensions
];

const isPlausible = (text: string): boolean =>
  [...text].every((char) => {
    const codePoint = char.codePointAt(0)!;
    return codePoint < 0x80 || PLAUSIBLE_RANGES.some(([low, high]) => codePoint >= low && codePoint <= high);
  });

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The bytes `text` came from, decoded as UTF-8; null when some character has no byte or the bytes are not UTF-8. */
function reverseMisdecoding(text: string): string | null {
  const bytes: number[] = [];
  for (const char of text) {
    const byte = toByte(char.codePointAt(0)!);
    if (byte === undefined) return null;
    bytes.push(byte);
  }
  try {
    return utf8.decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/**
 * Classify one stored string. `clean` carries no damage signature, `repaired` gives the text it should have been, and
 * `unrepairable` carries the signature but cannot be reversed with confidence, which includes correct text such as
 * `Âme`. Only `repaired` may ever be written. The whole string is reversed or none of it is.
 */
export function repairText(stored: string): TextRepair {
  if (!SUSPECT.test(stored)) return { status: 'clean' };
  const value = reverseMisdecoding(stored);
  if (value === null || !isPlausible(value) || STILL_DAMAGED.test(value)) return { status: 'unrepairable' };
  return { status: 'repaired', value };
}
