# library-track-index

Fills the two tables catalog track search reads from, out of each record's compilation credits, pinned Discogs tracklist (which LML serves by `library.legacy_release_id`) or album metadata. With a second switch on, it also keeps [the four lists](#typo-lists) for correcting a mistyped song title.

## Running it

| Arguments     | What it does                                                                                                            |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| none          | counting pass, then write pass, then deletes                                                                            |
| `--dry-run`   | counting pass only; writes nothing, reports `pass_floor_holds`, `count_floor_holds`, `would_delete` and `held`, exits 0 |
| anything else | refused, exit 1                                                                                                         |

`LIBRARY_TRACK_INDEX_REFRESH_ENABLED` must be `true` for either; otherwise the job logs that nothing was read or written and exits 0. It also needs `LIBRARY_METADATA_URL`, `LML_API_KEY` and the `DB_*` settings. It is a cron job, run with no arguments at 13:37 UTC every day (5:37 AM PST, 6:37 AM PDT), capped at 512m; with the variable unset each run does nothing. Production has had it set to `true` since 2026-12-28.

`LIBRARY_TRACK_INDEX_TYPO_LISTS_ENABLED` must also be `true` for the job to touch [the typo lists](#typo-lists). It defaults off, and with it off the job never names those tables.

```sh
docker run --rm --env-file .env -e LIBRARY_TRACK_INDEX_REFRESH_ENABLED=true <image> [--dry-run]
```

## Which id is which

LML is asked by `library.legacy_release_id`. Both tables are keyed on `library.id`. The two number spaces overlap, so writing under the wrong one does not fail: it attaches the tracks to a different record.

## Sources

A record's tracks come from the first of these it has:

1. `compilation_track_artist` rows. Every row counts. Rows with one title and one position are one track with one credit per row; a row with no position is its own track; a row with no title is skipped. Tracks are ordered by position (none last), title and row id.
2. Its pinned Discogs tracklist.
3. `album_metadata.tracklist`, only for a record with no pin. A pin outside the discogs-cache, or one with an empty tracklist, is still a pin. Each element gives a title, a position and artist credits; `duration` is not read. An element with no usable title is skipped, and a tracklist that is malformed or yields no track counts as none.

A record flagged `discogs_unavailable` is not sent to LML and takes neither a pinned tracklist nor an album metadata one, both of which come from Discogs. It keeps its compilation rows.

## Rows

- A record has a row in `library_track_data` and in `library_track_index`, or in neither. Each page is written in one transaction.
- `source` is `compilation`, `override` or `album_metadata`. `source_batch` is set on `override` rows only. `discogs_release_id` is the pin's release on `override` rows and on `compilation` rows of a pinned record, else NULL, so the count floor's previous number never counts an `album_metadata` row.
- A record is unchanged, and nothing is written, when the fingerprint of its tracks, `source`, `source_batch` and `discogs_release_id` all match. When only the last three differ, `library_track_data` is updated and `library_track_index` is left alone; a pair deleted since it was read is not recreated by that update. A data row with no index row is written again in both tables, unless the job is leaving the stored row as it is.
- `search_doc` is built from each distinct title and credit once, so it says which words and phrases a record holds and not how often: do not rank on it.
- The text `search_doc` is built from is accent folded, by `foldedText` (`shared/database/src/fold-text.ts`), which the matcher also applies to the typed words: `fold_artist_name` (NFD, the marks U+0300–U+036F stripped, lowercase), recomposed to NFC, with `ø` `ł` `đ` `ß` `æ` `œ` spelled `o` `l` `d` `ss` `ae` `oe`. Punctuation stays. So a `.` or `/` directly before an accented letter no longer splits the word, exactly as for the plain spelling: `Noche/Águila` is one token, and `águila` alone does not find it. `tracks` are stored as spelled.
- It keeps an empty word position between one title or credit and the next, so the matcher's phrases (`he's` is `he` then `s`) match only inside one of them. A `<` is indexed as a space.
- A change to how `search_doc` is built does not reach records already indexed. It must rebuild `search_doc` from the `tracks` stored in `library_track_data`. Deleting the index rows is not enough: the run writes most of them again, but not those of records it logs as `kept`, which would drop out of track search.
- A tsvector holds no position above 16,383, and every later word is given that one, so phrases past it do not match while single words do. It also holds no more than 256 positions for one word, so a phrase can be missed where one of its words is very frequent in a record.
- Titles are cut at 500 characters, and the text `search_doc` is built from at 256 KiB, below what `to_tsvector` accepts. A record over that is logged (`text_capped`); its `tracks` are stored whole.
- A pin whose release is in the discogs-cache with no tracks gets a row with an empty list.
- A release outside the cache or an empty tracklist never replaces an `override` row that has tracks, unless the record is flagged. The record is logged (`kept`) with the reason, with `indexed: false` when it has no index row.
- A release number is not lost because LML returned less. When a pin's release is outside the cache, a `compilation` row keeps the stored number, and a record whose compilation rows were removed keeps it on an `override` row with no tracks.
- A record deleted from `library` while the run is in progress is skipped and counted (`record_gone`).

## Deletes and lost pins

A record with no source left loses both rows. A record whose pin is gone moves to its next source, or loses its rows. A record whose compilation rows were removed, or whose album metadata tracks have given way to a pin, with no tracklist to replace them, is emptied. All of these happen after the last page has been written, so a run that fails on any page deletes and empties nothing. Each batch of records is asked about once more, then judged again and written inside one transaction: one that has a pin again is kept (`pin_added`), and one whose flag changed during the run is left for the next run.

A lost pin waits for the floors below. Until they allow it, the record does not move to album metadata and the stored release number stays: an `override` row is left as it is, a `compilation` row keeps its number, and a record whose compilation rows were removed is emptied but keeps it. Such a record is counted in `held` and logged (`kept`, reason `no_pin`), with a message that says whether the run left its stored tracks alone or, having rewritten or emptied them, kept only the release number. Only a pin already gone when its page was read can be dropped in that run: one that goes between the page and the second visit is held too.

Changes that do not depend on the discogs-cache do not wait for the count floor or a first run: compilation rows added, edited or removed, album metadata changed or removed, and dropping the Discogs-derived rows of a flagged record.

## Floors

Both are decided from the counting pass, so that a damaged cache cannot empty the index. The count floor is then checked once more against the write pass.

- **Pass floor:** at least 99% of pins are in the discogs-cache with a track. Below it, or with no pins at all, nothing from any source is written or deleted and the run exits 1.
- **Count floor:** the pins in the discogs-cache are at least 95% of the `library_track_data` rows that name a release, counted before the write pass. Below it, the write pass runs, lost pins are held and the run then exits 1, naming both counts and the number held.
- **Count floor, again:** before acting on the first lost pin, the write pass's own count of pins in the discogs-cache must meet the same 95%, so pins lost after the counting pass are held too. It is checked only when a pin was lost.
- **First run:** with no such row yet, lost pins are held and the run succeeds.

Flagging many indexed records in one day can fail the count floor that night, because their rows are still counted when it is checked and are deleted by the same run. The next night compares against what is left.

A count floor refusal repeats every night while the rows it protects stay, because they are what the next run compares against. If the pins were removed on purpose, or are about to be, follow [Removing a batch of pins on purpose](#removing-a-batch-of-pins-on-purpose).

## Removing a batch of pins on purpose

A batch is the pins of one `source` in LML's `lml_cache.library_release_override`. The job removes the rows of a small batch by itself. A batch that takes the pins below 95% of the rows naming a release is refused every night by the count floor, and these steps let it through: they clear the release number on the batch's rows, so the floor stops counting them, and the job then judges and removes each record itself.

Do not delete the rows by hand: the two tables have no foreign key to each other, so a `library_track_data` row deleted alone leaves its `library_track_index` row, and `compilation` rows of a pinned record hold no `source_batch`, so a filter on it misses them. Do not lower the floor: it is what stops a damaged pin source from emptying the index, and a changed floor would be in the image the cron runs every night.

Do steps 2 to 6 away from 13:37 UTC (5:37 AM PST, 6:37 AM PDT), and start while no run is in progress: a run that read the pins before step 2 can write the release numbers back. If no pins would be left at all, the pass floor refuses every run and these steps do not help.

1. Save the batch's pins before removing anything, in `psql` on the discogs-cache. The file is also the backup, and `<file>` below is its name, one not used before, such as `pins-<batch>-<date>.csv`; `set -C` keeps an existing file from being overwritten. Its `library_id` is `library.legacy_release_id`, not `library.id`. Keep the `\copy` on one line.

   ```sql
   \copy (SELECT library_id, discogs_release_id, source, note, created_at, updated_at FROM lml_cache.library_release_override WHERE source = '<batch>') TO PROGRAM 'set -C && cat > <file>' CSV
   ```

   Stop on any error, and on `COPY 0`: the batch name is wrong, or [the pins are already gone](#if-the-pins-are-already-gone).

2. Remove the saved pins, and only those, still on the discogs-cache. `DELETE` must report the same number as both `COPY` lines, and the count must be 0: `COMMIT` if so, `ROLLBACK` if not. Answer at once: until you do, a music director cannot change the pins of these records.

   ```sql
   BEGIN;
   CREATE TEMP TABLE saved_pins (LIKE lml_cache.library_release_override) ON COMMIT DROP;
   \copy saved_pins (library_id, discogs_release_id, source, note, created_at, updated_at) FROM '<file>' CSV
   DELETE FROM lml_cache.library_release_override o USING saved_pins s
   WHERE o.library_id = s.library_id AND o.discogs_release_id = s.discogs_release_id AND o.source = s.source;
   SELECT count(*) FROM lml_cache.library_release_override WHERE source = '<batch>';
   ```

3. In one `psql` session on the Backend-Service database, which steps 4 and 5 go on using, load the file and count the rows that rest on it.

   ```sql
   \set batch '<batch>'
   CREATE TEMP TABLE removed_pins (legacy_release_id integer PRIMARY KEY, discogs_release_id integer NOT NULL, source text, note text, created_at timestamptz, updated_at timestamptz);
   \copy removed_pins FROM '<file>' CSV
   SELECT d.source, d.source_batch, count(*)::int AS count
   FROM removed_pins r
   JOIN wxyc_schema.library l ON l.legacy_release_id = r.legacy_release_id
   JOIN wxyc_schema.library_track_data d ON d.library_id = l.id
   WHERE d.discogs_release_id = r.discogs_release_id AND (d.source_batch = :'batch' OR d.source_batch IS NULL)
   GROUP BY d.source, d.source_batch
   ORDER BY d.source, d.source_batch;
   ```

   Expect `override` rows of this batch, `compilation` rows (they hold no batch) and perhaps a few `override` rows with none. Write the counts down: step 5 needs them, and after step 4's `COMMIT` this query no longer finds these rows.

4. Clear the release number on those rows. `UPDATE` must report the total of step 3's counts: `COMMIT` if it does, `ROLLBACK` if not.

   ```sql
   BEGIN;
   UPDATE wxyc_schema.library_track_data d SET discogs_release_id = NULL
   FROM removed_pins r
   JOIN wxyc_schema.library l ON l.legacy_release_id = r.legacy_release_id
   WHERE d.library_id = l.id AND d.discogs_release_id = r.discogs_release_id
     AND (d.source_batch = :'batch' OR d.source_batch IS NULL);
   ```

5. Count the listed records whose row still names a release, then make a [dry run](#running-it).

   ```sql
   SELECT count(*)::int AS count
   FROM removed_pins r
   JOIN wxyc_schema.library l ON l.legacy_release_id = r.legacy_release_id
   JOIN wxyc_schema.library_track_data d ON d.library_id = l.id
   WHERE d.discogs_release_id IS NOT NULL;
   ```

   Go on only if the dry run's `finished` line passes all of these:

   - `pass_floor_holds` is true. If not, the pins still in LML are not in the discogs-cache with a track: fix that first.
   - `count_floor_holds` and `deletes_allowed` are true and `held` is 0. If not, step 4 was not committed, or more pins are missing than are listed.
   - `removed_pins` is at least the number of `override` rows in step 3 (both kinds), less any listed records you know were pinned again or flagged `discogs_unavailable` since. Fewer, 0 above all, means the LML the job asks still has the pins: do step 2 on its own discogs-cache, then the dry run again (from step 3 if the job has run since). With no `override` rows in step 3 this cannot tell.
   - `removed_pins` is at most that number of `override` rows plus the count above. More means pins outside the batch are missing: find out why first. Put back a pin lost by accident; if each was removed on purpose, go on.

6. Run the job, or leave it to the nightly run if `LIBRARY_TRACK_INDEX_REFRESH_ENABLED` is set for it. Each record moves to its compilation or album metadata tracks, or loses both rows.

To undo, put the pins back from the saved file in `psql` on the discogs-cache. A record pinned again since keeps its newer pin. The next run rebuilds the rows of the pins whose release is in the discogs-cache.

```sql
CREATE TEMP TABLE restored_pins AS TABLE lml_cache.library_release_override WITH NO DATA;
\copy restored_pins (library_id, discogs_release_id, source, note, created_at, updated_at) FROM '<file>' CSV
INSERT INTO lml_cache.library_release_override SELECT * FROM restored_pins WHERE source IS NOT NULL ON CONFLICT (library_id) DO NOTHING;
```

A list rebuilt for pins already gone can hold rows with no source, which this leaves out. Put one back only once you know its batch, with `UPDATE restored_pins SET source = '<batch>' WHERE library_id = <id>;` before the `INSERT`.

### If the pins are already gone

With step 1's file, go on at step 3. With another copy of the pins (a seed file, a database backup), put them back and start at step 1. With neither, build the list from the rows Backend-Service still stores: those that name a release, hold this batch or none, and have no pin in LML now.

On the discogs-cache, save the ids that still have a pin:

```sql
\copy (SELECT library_id FROM lml_cache.library_release_override) TO 'current.csv' CSV
```

On the Backend-Service database, run step 3's `\set` and `CREATE TEMP TABLE`, then this in place of its `\copy`:

```sql
CREATE TEMP TABLE current_pins (legacy_release_id integer PRIMARY KEY);
\copy current_pins FROM 'current.csv' CSV
INSERT INTO removed_pins (legacy_release_id, discogs_release_id, source, created_at, updated_at)
SELECT l.legacy_release_id, d.discogs_release_id, d.source_batch, now(), now()
FROM wxyc_schema.library l
JOIN wxyc_schema.library_track_data d ON d.library_id = l.id
WHERE d.discogs_release_id IS NOT NULL AND (d.source_batch = :'batch' OR d.source_batch IS NULL)
  AND NOT EXISTS (SELECT 1 FROM current_pins c WHERE c.legacy_release_id = l.legacy_release_id);
SELECT legacy_release_id, discogs_release_id FROM removed_pins WHERE source IS NULL ORDER BY legacy_release_id;
```

Judge the rows that last `SELECT` lists. They have no batch, so one may be another batch's lost pin. That record would keep its tracks and lose its release number, which only the saved file would still hold, and no later check shows it. If one is not this batch's, set its pin again in LML and rebuild the list in a new session. Then save the list, which is the only record of these pins once the job has run, and go on with step 3's `SELECT`.

```sql
\copy (SELECT * FROM removed_pins) TO PROGRAM 'set -C && cat > <file>' CSV
```

## Pins set by a music director

A pin's batch can be `md-<user id>`. Changing such a pin can remove the record's rows from both tables. A missing pair of rows is rebuilt from the current pin by the next run; there is nothing to repair by hand.

## Typo lists

While `LIBRARY_TRACK_INDEX_TYPO_LISTS_ENABLED` is strictly `true`, the job keeps four tables that catalog search reads to correct a mistyped song title, while `CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED` is on. Production has had the lists switch set to `true` since 2026-12-29, and the search setting on since 2026-12-30. The statements are in `typo-lists.ts`.

| Table                       | One row per                            | Holds                                                                                                     |
| --------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `library_song_title_record` | record and distinct title              | the titles of `library_track_data.tracks` that hold a letter or digit, accent folded by `foldedText`      |
| `library_song_title`        | distinct title                         | how many records hold it; a GIN trigram index serves `title % <typed>`                                    |
| `library_song_word`         | distinct word of `library_track_index` | how many records hold it; words of 2 or more characters, letters and digits only, not all digits          |
| `library_search_text`       | `library` record, tracks or not        | the folded `artist_name`, `album_title` and `alternate_artist_name`, then the record's track `search_doc` |

- They are brought in line once the write pass has finished, deletes included, with what the stored `library`, `library_track_data` and `library_track_index` rows give. So the first run with the switch on fills them for every record, later runs repair any drift, and a record added or renamed during the day reaches them on the next run.
- Each table is changed by one statement, so in one transaction and with no `TRUNCATE` or table swap: a reader sees it as it was or as it is now. The four are not one transaction together.
- Only the difference is written. A run on an unchanged catalog writes and locks no row in them. Each changed table is `ANALYZE`d.
- A refused pass floor, or a failed page, leaves them alone. When the count floor holds deletes, they are brought in line first and the run then exits 1.
- A failed statement exits 1 and leaves its table, and the ones after it, as they were. Running the job again is safe.
- A change to `foldedText` reaches them by itself on the next run, since every row is computed again.
- `--dry-run` reports `typo_lists`: per table, the rows a run would add, remove and change. It compares with the rows stored now, so it does not include what that run's write pass would change first. A dry run whose pass floor does not hold reports none, since a run would not touch the tables.
- The GIN indexes keep new entries in a pending list until autovacuum merges it, which slows trigram searches a little after a large night.

## Failures

A failed LML request or database statement, and a floor that refuses the run, end it with exit 1. Pages already written and batches already settled stay, and `ANALYZE` still runs over them. Running the job again is safe.
