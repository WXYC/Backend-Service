/**
 * The fold of accent-insensitive text search, built in SQL so that what is stored and what is typed cannot fold
 * differently. It is `fold_artist_name` (migration 0134: NFD, strip the Combining Diacritical Marks U+0300–U+036F,
 * lowercase), followed by two things a search needs and artist identity must not have:
 *
 * - NFC, so that what NFD took apart and the strip left alone (Japanese voiced marks, Korean syllables) is whole
 *   again; the text search would otherwise split a word at them.
 * - A plain spelling for the letters that have no decomposition: `ø` `ł` `đ` become `o` `l` `d`, and `ß` `æ` `œ`
 *   become `ss` `ae` `oe`.
 *
 * Punctuation and spaces are left as they are. NFD does rewrite a few symbols that are a base and a mark: `≠` folds
 * to `=`, and `≮` to `<`.
 */
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

const SCHEMA = (process.env.WXYC_SCHEMA_NAME || 'wxyc_schema').replace(/"/g, '""');
// Built per call: a unit test's `drizzle-orm` double may have no `sql.raw` when this module is loaded.
const foldArtistNameFn = () => sql.raw(`"${SCHEMA}"."fold_artist_name"`);

/** The fold of a text value: a column, an expression or a bound parameter cast to `text`. */
export const foldedText = (value: SQLWrapper): SQL =>
  sql`translate(replace(replace(replace(normalize(${foldArtistNameFn()}(${value}), NFC), 'ß', 'ss'), 'æ', 'ae'), 'œ', 'oe'), 'øłđ', 'old')`;

// Every printable ASCII character is its own fold, but for case, which the text search ignores anyway.
const ASCII = /^[ -~\t\n\r]*$/;

/**
 * A typed word, or a query built from one, as it is compared with folded text. ASCII is passed through, so that a
 * word without an accent costs what it did before there was a fold.
 */
export const foldedTerm = (text: string): SQL | string => (ASCII.test(text) ? text : foldedText(sql`${text}::text`));
