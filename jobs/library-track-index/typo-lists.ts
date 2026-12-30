/**
 * The four lists for correcting a mistyped song title (BS#3989), kept equal to
 * what the stored `library`, `library_track_data` and `library_track_index` rows
 * give. All the set work is SQL: no list is loaded into the job's memory.
 *
 * Each list is brought in line by one statement, so it is changed in one
 * transaction and a reader never sees it half built. Only the difference is
 * written: rows no longer wanted are deleted, and the rows the list does not
 * already hold exactly are upserted. No conflicting row is locked for an equal
 * one, which would be a write.
 */

import { sql, type SQL } from 'drizzle-orm';
import {
  db,
  foldedText,
  library,
  library_search_text,
  library_song_title,
  library_song_title_record,
  library_song_word,
  library_track_data,
  library_track_index,
} from '@wxyc/database';
import { errorMessageWithCause, type createJobLogger } from '@wxyc/observability/job-logger';

type Log = ReturnType<typeof createJobLogger>['log'];

/** How many rows of one list a run added, removed and changed, or on a dry run would. */
export interface ListChanges {
  added: number;
  removed: number;
  changed: number;
}

interface TypoList {
  name: string;
  table:
    | typeof library_song_title_record
    | typeof library_song_title
    | typeof library_song_word
    | typeof library_search_text;
  /** The primary key columns. */
  key: string[];
  /** The one other column, if there is one. */
  value?: string;
  /** Whether `library_id` references `library`, so that a row may only be written for a record that still exists. */
  ofRecord: boolean;
  /** Every row the list should hold. `titleRecords` is what the title list is counted from. */
  wanted: (titleRecords: SQL) => SQL;
}

const recordTitles = (): SQL => sql`
  SELECT DISTINCT ${library_track_data.library_id} AS library_id, ${foldedText(sql`t.track ->> 'title'`)} AS title
  FROM ${library_track_data} CROSS JOIN LATERAL jsonb_array_elements(${library_track_data.tracks}) AS t(track)
  WHERE t.track ->> 'title' ~ '[[:alnum:]]'`;

/** `ts_stat` takes its query as text, so the schema is named by hand. */
const indexQuery = () => {
  const schema = (process.env.WXYC_SCHEMA_NAME || 'wxyc_schema').replace(/"/g, '""');
  return `SELECT search_doc FROM "${schema}"."library_track_index"`;
};

/** In the order they are brought in line: the title list is counted from the per-record titles. */
const lists = (): TypoList[] => [
  {
    name: 'library_song_title_record',
    table: library_song_title_record,
    key: ['library_id', 'title'],
    ofRecord: true,
    wanted: () => recordTitles(),
  },
  {
    name: 'library_song_title',
    table: library_song_title,
    key: ['title'],
    value: 'records',
    ofRecord: false,
    wanted: (titleRecords) => sql`SELECT title, count(*)::integer AS records FROM ${titleRecords} GROUP BY title`,
  },
  {
    name: 'library_song_word',
    table: library_song_word,
    key: ['word'],
    value: 'records',
    ofRecord: false,
    wanted: () => sql`
      SELECT word, ndoc AS records FROM ts_stat(${indexQuery()})
      WHERE length(word) >= 2 AND word ~ '^[[:alnum:]]+$' AND word !~ '^[0-9]+$'`,
  },
  {
    name: 'library_search_text',
    table: library_search_text,
    key: ['library_id'],
    value: 'search_doc',
    ofRecord: true,
    wanted: () => sql`
      SELECT ${library.id} AS library_id,
        to_tsvector('simple', ${foldedText(
          sql`concat_ws(' ', ${library.artist_name}, ${library.album_title}, ${library.alternate_artist_name})`
        )}) || COALESCE(${library_track_index.search_doc}, ''::tsvector) AS search_doc
      FROM ${library} LEFT JOIN ${library_track_index} ON ${library_track_index.library_id} = ${library.id}`,
  },
];

const columnsOf = ({ key, value }: TypoList) => sql.raw([...key, ...(value ? [value] : [])].join(', '));

const sameKey = ({ key }: TypoList, left: string, right: string) =>
  sql.raw(key.map((column) => `${left}.${column} = ${right}.${column}`).join(' AND '));

/** Delete the rows no longer wanted and upsert the new and changed ones, and count both. */
const reconcileStatement = (list: TypoList): SQL => {
  const { table, key, value, ofRecord } = list;
  const columns = columnsOf(list);
  const difference = sql`SELECT ${columns} FROM wanted EXCEPT SELECT ${columns} FROM ${table}`;
  // A record can be deleted while the run is in progress: lock the ones written for, and skip those gone.
  const rows = ofRecord
    ? sql`SELECT d.* FROM (${difference}) AS d JOIN ${library} AS l ON l.id = d.library_id FOR KEY SHARE OF l`
    : difference;
  const onConflict = value ? sql.raw(`DO UPDATE SET ${value} = excluded.${value}`) : sql.raw('DO NOTHING');
  return sql`
    WITH wanted AS MATERIALIZED (${list.wanted(sql`${library_song_title_record}`)}),
    gone AS (
      DELETE FROM ${table} AS s WHERE NOT EXISTS (SELECT 1 FROM wanted AS w WHERE ${sameKey(list, 'w', 's')})
      RETURNING 1
    ),
    put AS (
      INSERT INTO ${table} (${columns}) ${rows}
      ON CONFLICT (${sql.raw(key.join(', '))}) ${onConflict}
      RETURNING (xmax = 0) AS added
    )
    SELECT
      (SELECT count(*) FROM put WHERE added)::int AS added,
      (SELECT count(*) FROM gone)::int AS removed,
      (SELECT count(*) FROM put WHERE NOT added)::int AS changed`;
};

/** What {@link reconcileStatement} would do, read only. */
const previewStatement = (list: TypoList): SQL => {
  const { table, key, value } = list;
  const [first] = key;
  const changed = value
    ? sql.raw(`w.${first} IS NOT NULL AND s.${first} IS NOT NULL AND w.${value} IS DISTINCT FROM s.${value}`)
    : sql.raw('false');
  return sql`
    WITH wanted AS MATERIALIZED (${list.wanted(sql`(${recordTitles()}) AS titles`)})
    SELECT
      count(*) FILTER (WHERE ${sql.raw(`s.${first}`)} IS NULL)::int AS added,
      count(*) FILTER (WHERE ${sql.raw(`w.${first}`)} IS NULL)::int AS removed,
      count(*) FILTER (WHERE ${changed})::int AS changed
    FROM wanted AS w FULL JOIN ${table} AS s ON ${sameKey(list, 'w', 's')}`;
};

const countsOf = async (statement: SQL): Promise<ListChanges> => {
  const [counts] = (await db.execute(statement)) as unknown as ListChanges[];
  return counts;
};

/**
 * Bring the four lists in line with the stored rows, then ANALYZE those that
 * changed, a failed run's included. A failure leaves its list, and those after
 * it, as they were.
 */
export const reconcileTypoLists = async (log: Log): Promise<Record<string, ListChanges>> => {
  const done: Record<string, ListChanges> = {};
  const written: SQL[] = [];
  const analyze = async () => {
    if (written.length > 0) {
      await db.execute(sql`ANALYZE ${sql.join(written, sql`, `)}`);
    }
  };
  try {
    for (const list of lists()) {
      const counts = await countsOf(reconcileStatement(list));
      done[list.name] = counts;
      if (counts.added + counts.removed + counts.changed > 0) {
        written.push(sql`${list.table}`);
      }
      log('info', 'typo_list', `${list.name} is in line`, { ...counts });
    }
  } catch (err) {
    // The run's own failure is the one to report.
    await analyze().catch((analyzeErr: unknown) => {
      log('warn', 'analyze_failed', `ANALYZE failed: ${errorMessageWithCause(analyzeErr)}`);
    });
    throw err;
  }
  await analyze();
  return done;
};

/**
 * Per list, what {@link reconcileTypoLists} would do to it against the rows
 * stored now. It does not foresee what a write pass would change first.
 */
export const previewTypoLists = async (): Promise<Record<string, ListChanges>> => {
  const found: Record<string, ListChanges> = {};
  for (const list of lists()) {
    found[list.name] = await countsOf(previewStatement(list));
  }
  return found;
};
