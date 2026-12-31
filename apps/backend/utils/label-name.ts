/** Label-name comparisons shared by the writes that pair a label's text with a `label_id`. */

/**
 * Whether a stored label name and a sent `record_label` name the same label (BS#3583): case-insensitive, as the label search's `ILIKE` is,
 * on text trimmed in JavaScript. JS `trim()` strips every Unicode whitespace (tab, newline, NBSP), as `normalizeOptionalText` does to
 * `record_label`; Postgres `trim()` strips only spaces, so a name stored with a trailing NBSP would never match in SQL.
 */
export const sameLabelName = (stored: string, sent: string) =>
  stored.trim().toLowerCase() === sent.trim().toLowerCase();
