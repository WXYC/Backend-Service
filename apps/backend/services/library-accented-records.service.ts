/**
 * The records the shared catalog matcher must also compare accent folded: those whose artist name, album title, label
 * or alternate artist name holds a character outside ASCII. A name filed in ASCII is its own fold but for case, so
 * folding the typed text finds it; these need their stored side folded too, and are few enough to compare one by one.
 *
 * No index says which they are, so finding them reads all of `library`. Each process keeps the answer, with their
 * folded names, until the catalog watermark row is written again, which any write of those four columns does (its
 * trigger) in the writer's own transaction. The row's version (`xmin`) is compared, not its timestamp: two overlapping
 * writes can leave the timestamp as it was.
 */
import { sql } from 'drizzle-orm';
import { db, foldedText, library, library_watermark } from '@wxyc/database';

/**
 * The accented records whose names can hold `typed`, as a Postgres array literal (`{1,2}`), or `undefined` when none
 * can. It only narrows what the database then tests, so it keeps every record that could match: for ASCII text, those
 * whose folded names hold each of its runs of letters and digits. Other text is folded by the database alone, so it
 * keeps them all.
 */
export type AccentedRecords = (typed: string) => string | undefined;

const ASCII = /^[ -~\t\n\r]*$/;

let kept: { version: string; records: [id: number, names: string][] } | undefined;

const among =
  (records: [number, string][]): AccentedRecords =>
  (typed) => {
    const runs = ASCII.test(typed) ? (typed.toLowerCase().match(/[a-z0-9]+/g) ?? []) : [];
    const ids = records.filter(([, names]) => runs.every((run) => names.includes(run))).map(([id]) => id);
    return ids.length > 0 ? `{${ids.join(',')}}` : undefined;
  };

/**
 * One statement reads the watermark's version and, only when it has moved, the records, so the two come from one
 * snapshot.
 */
export async function readAccentedRecords(): Promise<AccentedRecords> {
  const known = kept;
  const columns = sql`${library.artist_name}, ${library.album_title}, ${library.label}, ${library.alternate_artist_name}`;
  const [row] = (await db.execute(sql`
    SELECT watermark.xmin::text AS version,
      CASE WHEN watermark.xmin::text IS DISTINCT FROM ${known?.version ?? null}::text THEN (
        SELECT COALESCE(json_agg(json_build_array(${library.id}, ${foldedText(sql`concat_ws(' ', ${columns})`)})
          ORDER BY ${library.id}), '[]')::text
        FROM ${library} WHERE octet_length(concat(${columns})) <> char_length(concat(${columns}))
      ) END AS records
    FROM ${library_watermark} AS watermark`)) as unknown as { version: string; records: string | null }[];
  if (!row) return among([]);
  const records = row.records === null ? known?.records : (JSON.parse(row.records) as [number, string][]);
  if (!records) return among([]);
  kept = { version: row.version, records };
  return among(records);
}
