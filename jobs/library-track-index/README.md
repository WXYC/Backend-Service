# library-track-index

Fills the two tables catalog track search reads from, out of each record's pinned Discogs tracklist, which LML serves by `library.legacy_release_id`.

## Running it

| Arguments     | What it does                       |
| ------------- | ---------------------------------- |
| none          | counting pass, then write pass     |
| `--dry-run`   | counting pass only; writes nothing |
| anything else | refused, exit 1                    |

`LIBRARY_TRACK_INDEX_REFRESH_ENABLED` must be `true` for either; otherwise the job logs that nothing was read or written and exits 0. It also needs `LIBRARY_METADATA_URL`, `LML_API_KEY` and the `DB_*` settings. It is a one-shot with no schedule.

```sh
docker run --rm --env-file .env -e LIBRARY_TRACK_INDEX_REFRESH_ENABLED=true <image> [--dry-run]
```

## Which id is which

LML is asked by `library.legacy_release_id`. Both tables are keyed on `library.id`. The two number spaces overlap, so writing under the wrong one does not fail: it attaches the tracks to a different record.

## Rows

- A record has a row in `library_track_data` and in `library_track_index`, or in neither. Each page is written in one transaction.
- A record is unchanged, and nothing is written, when the fingerprint of its tracks, `source`, `source_batch` and `discogs_release_id` all match. When only the last three differ, `library_track_data` is updated and `library_track_index` is left alone; a pair deleted since it was read is not recreated by that update. A data row with no index row is written again in both tables, unless LML returns nothing to replace its tracks with.
- Titles are cut at 500 characters.
- A pin whose release is in the discogs-cache with no tracks gets a row with an empty list.
- No pin, a release outside the cache, or an empty tracklist never replaces a row that has tracks. The record is logged (`kept`) with the reason.
- Nothing is deleted.

## Pins set by a music director

A pin's batch can be `md-<user id>`. Changing such a pin can remove the record's rows from both tables. A missing pair of rows is rebuilt from the current pin by the next run; there is nothing to repair by hand.

## Failures

A failed LML request or database statement ends the run with exit 1. Pages already written stay, and `ANALYZE` still runs over them. Running the job again is safe.
