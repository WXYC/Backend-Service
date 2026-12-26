# library-track-index

Fills the two tables catalog track search reads from, out of each record's compilation credits, pinned Discogs tracklist (which LML serves by `library.legacy_release_id`) or album metadata.

## Running it

| Arguments     | What it does                                                                                                            |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| none          | counting pass, then write pass, then deletes                                                                            |
| `--dry-run`   | counting pass only; writes nothing, reports `pass_floor_holds`, `count_floor_holds`, `would_delete` and `held`, exits 0 |
| anything else | refused, exit 1                                                                                                         |

`LIBRARY_TRACK_INDEX_REFRESH_ENABLED` must be `true` for either; otherwise the job logs that nothing was read or written and exits 0. It also needs `LIBRARY_METADATA_URL`, `LML_API_KEY` and the `DB_*` settings. It is a cron job, run with no arguments at 13:37 UTC every day (5:37 AM PST, 6:37 AM PDT), capped at 512m; with the variable unset each run does nothing.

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

A count floor refusal repeats every night while the rows it protects stay, because they are what the next run compares against. If the pins were removed on purpose, follow [Removing a batch of pins on purpose](#removing-a-batch-of-pins-on-purpose).

## Removing a batch of pins on purpose

A batch is the pins of one `source` in LML's `lml_cache.library_release_override`. The job removes the rows of a small batch by itself. A batch that takes the pins below 95% of the rows naming a release is refused every night by the count floor, and these steps let it through: they clear the release number on the batch's rows, so the floor stops counting them, and the job then judges and removes each record itself.

Do not delete the rows by hand: the two tables have no foreign key to each other, so a `library_track_data` row deleted alone leaves its `library_track_index` row, and `compilation` rows of a pinned record hold no `source_batch`, so a filter on it misses them. Do not lower the floor: it is what stops a damaged pin source from emptying the index, and a changed floor would be in the image the cron runs every night.

Do steps 2 to 6 away from 13:37 UTC (5:37 AM PST, 6:37 AM PDT), and start while no run is in progress: a run that read the pins before step 2 can write the release numbers back. If no pins would be left at all, the pass floor refuses every run and these steps do not help.

1. Save the batch's pins before removing anything, in `psql` on the discogs-cache. The file is also the backup. Its `library_id` is `library.legacy_release_id`, not `library.id`. Keep the `\copy` on one line.

   ```sql
   \copy (SELECT library_id, discogs_release_id, source, note, created_at, updated_at FROM lml_cache.library_release_override WHERE source = '<batch>') TO 'batch.csv' CSV
   ```

2. Remove the pins, still on the discogs-cache. The `DELETE` must report as many rows as the file holds, and the count must be 0.

   ```sql
   DELETE FROM lml_cache.library_release_override WHERE source = '<batch>';
   SELECT count(*) FROM lml_cache.library_release_override WHERE source = '<batch>';
   ```

3. In one `psql` session on the Backend-Service database, which steps 4 and 5 go on using, load the file and count the rows that rest on it.

   ```sql
   \set batch '<batch>'
   CREATE TEMP TABLE removed_pins (legacy_release_id integer PRIMARY KEY, discogs_release_id integer NOT NULL, source text, note text, created_at timestamptz, updated_at timestamptz);
   \copy removed_pins FROM 'batch.csv' CSV
   SELECT d.source, d.source_batch, count(*)::int AS count
   FROM removed_pins r
   JOIN wxyc_schema.library l ON l.legacy_release_id = r.legacy_release_id
   JOIN wxyc_schema.library_track_data d ON d.library_id = l.id
   WHERE d.discogs_release_id = r.discogs_release_id AND (d.source_batch = :'batch' OR d.source_batch IS NULL)
   GROUP BY d.source, d.source_batch
   ORDER BY d.source, d.source_batch;
   ```

   Expect `override` rows of this batch, `compilation` rows (they hold no batch) and perhaps a few `override` rows with none.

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

   Go on only if the dry run's `finished` line has `pass_floor_holds`, `count_floor_holds` and `deletes_allowed` true, `held` 0, and `removed_pins` no larger than the number of `override` rows in step 3 (both kinds) plus the count above. That count is rows from another pin than the saved one: an older release or batch, or a pin set again since. A larger `removed_pins` means that pins outside the batch are missing too: find out why first. A smaller one means that listed records have a pin again or have since been flagged `discogs_unavailable`. `would_delete` can be smaller than `removed_pins`, because some records move to another source.

6. Run the job, or leave it to the nightly run if `LIBRARY_TRACK_INDEX_REFRESH_ENABLED` is set for it. Each record moves to its compilation or album metadata tracks, or loses both rows.

To undo, put the pins back from the file, with the same `source`, in `psql` on the discogs-cache. A record pinned again since keeps its newer pin. The next run rebuilds the rows of the pins whose release is in the discogs-cache.

```sql
CREATE TEMP TABLE restored_pins (LIKE lml_cache.library_release_override);
\copy restored_pins (library_id, discogs_release_id, source, note, created_at, updated_at) FROM 'batch.csv' CSV
INSERT INTO lml_cache.library_release_override SELECT * FROM restored_pins ON CONFLICT (library_id) DO NOTHING;
```

## Pins set by a music director

A pin's batch can be `md-<user id>`. Changing such a pin can remove the record's rows from both tables. A missing pair of rows is rebuilt from the current pin by the next run; there is nothing to repair by hand.

## Failures

A failed LML request or database statement, and a floor that refuses the run, end it with exit 1. Pages already written and batches already settled stay, and `ANALYZE` still runs over them. Running the job again is safe.
