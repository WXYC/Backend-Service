# library-track-index

Fills the two tables catalog track search reads from, out of each record's pinned Discogs tracklist, which LML serves by `library.legacy_release_id`.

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

## Rows

- A record has a row in `library_track_data` and in `library_track_index`, or in neither. Each page is written in one transaction.
- A record is unchanged, and nothing is written, when the fingerprint of its tracks, `source`, `source_batch` and `discogs_release_id` all match. When only the last three differ, `library_track_data` is updated and `library_track_index` is left alone; a pair deleted since it was read is not recreated by that update. A data row with no index row is written again in both tables, unless LML returns nothing to replace its tracks with.
- Titles are cut at 500 characters, and the text `search_doc` is built from at 256 KiB, below what `to_tsvector` accepts. A record over that is logged (`text_capped`); its `tracks` are stored whole.
- A pin whose release is in the discogs-cache with no tracks gets a row with an empty list.
- No pin, a release outside the cache, or an empty tracklist never replaces a row that has tracks. The record is logged (`kept`) with the reason, with `indexed: false` when it has no index row.
- A record deleted from `library` while the run is in progress is skipped and counted (`record_gone`).

## Deletes

A record whose pin is gone loses its `override` rows, `library_track_data` first, after the last page has been written, so a run that fails on any page deletes nothing. Each batch of records is asked about once more just before its transaction, and one that has a pin again is kept (`pin_added`). Rows from another source are never deleted, nor are the rows of a record flagged `discogs_unavailable`. A release outside the cache or an empty tracklist never deletes anything.

## Floors

Both are decided from the counting pass, so that a damaged cache cannot empty the index. The count floor is then checked once more against the write pass.

- **Pass floor:** at least 99% of pins are in the discogs-cache with a track. Below it, or with no pins at all, nothing is written or deleted and the run exits 1.
- **Count floor:** the pins in the discogs-cache are at least 95% of the `library_track_data` rows that name a release, counted before the write pass. Below it, the write pass runs, the deletes are held and the run then exits 1, naming both counts and the number held.
- **Count floor, again:** before the first delete, the write pass's own count of pins in the discogs-cache must meet the same 95%, so pins lost after the counting pass hold the deletes too. It is checked only when there is something to delete.
- **First run:** with no such row yet, deletes are held and the run succeeds.

A count floor refusal repeats every night while the rows it protects stay, because they are what the next run compares against. If the pins were removed on purpose, someone has to remove those rows by hand.

## Pins set by a music director

A pin's batch can be `md-<user id>`. Changing such a pin can remove the record's rows from both tables. A missing pair of rows is rebuilt from the current pin by the next run; there is nothing to repair by hand.

## Failures

A failed LML request or database statement, and a floor that refuses the run, end it with exit 1. Pages already written and batches already deleted stay, and `ANALYZE` still runs over them. Running the job again is safe.
