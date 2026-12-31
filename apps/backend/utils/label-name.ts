/** Label-name comparisons shared by the writes that pair a label's text with a `label_id`. */

/**
 * Whether a stored label name and a sent `record_label` name the same label (BS#3583): case-insensitive, as the label search's `ILIKE` is,
 * on text trimmed in JavaScript. JS `trim()` strips every Unicode whitespace (tab, newline, NBSP), as `normalizeOptionalText` does to
 * `record_label`; Postgres `trim()` strips only spaces, so a name stored with a trailing NBSP would never match in SQL.
 */
export const sameLabelName = (stored: string, sent: string) =>
  stored.trim().toLowerCase() === sent.trim().toLowerCase();

/** A request body is not type-checked, so label text may arrive as something other than a string. */
const labelText = (value: unknown) => (typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value));

/**
 * Whether label text sent for a flowsheet play leaves the label of the text it replaces unchanged (BS#4008), so that the `label_id` beside it
 * may stay. `null`, empty and whitespace-only text are all blank: blank over blank is unchanged (`rewriteNameCopies` allows a `label_id` beside
 * NULL text, and an editor may resend that as ""), while blank on one side only is a change. A play whose text and `label_id` disagree has
 * the text overwritten by a rename of that label.
 */
export const keepsLabelLink = (previous: string | null, sent: unknown) =>
  sameLabelName(labelText(previous), labelText(sent));
