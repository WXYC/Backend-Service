# compilation-credit-encoding-repair

One-shot repair for [BS#1996](https://github.com/WXYC/Backend-Service/issues/1996): text in `compilation_track_artist` that was UTF-8, got decoded as CP1252 and was stored again, so `Nação Zumbi` reads `NaÃ§Ã£o Zumbi`. A compilation credit stored that way cannot be found by its correct spelling.

It covers `compilation_track_artist` only. The same damage in other tables is [BS#2382](https://github.com/WXYC/Backend-Service/issues/2382)'s.

## What counts as damaged

Each of `artist_name` and `track_title` is judged on its own (`repair.ts`). A field is repaired when its characters map back to CP1252 bytes that are valid UTF-8, and the result uses only characters a music catalog is written in. CP1252's five undefined bytes (0x81, 0x8D, 0x8F, 0x90, 0x9D) are read back from the C1 controls they were stored as.

A field that looks damaged but fails either test is **unrepairable**: it is listed and never written. That list includes correct text such as `Âme`, so a non-empty list after a successful run is expected. Three kinds of value end up there:

- correct text that happens to carry the signature (`Âme`, `SÃO PAULO`, `JOSÉ’S`);
- damage that cannot be reversed as a whole, because it lost a byte or sits beside correct accented text in one field;
- damage applied more than once, or a repair that lands in a script the job does not accept.

## What happens to each row

The table allows one row per `(library_id, artist_name, track_title)`, with a NULL title counting as a value. `plan.ts` gives every damaged row one action.

- `delete`: the record already has a **twin**. A twin is another row on the same `library_id`, itself needing no repair, that stores exactly the repaired `artist_name` and `track_title` at the same `track_position` (NULL equals NULL for both).
- `update_would_collide`: also deleted. The repaired text is already taken on that record, either by a row at another position or by another damaged row that will be rewritten to it (the lowest id is the one rewritten).
- `update`: nothing on the record holds the repaired text, so the row is rewritten in place.
- `unrepairable`: reported only.

`--expect-deletes` is the total of `delete` and `update_would_collide`. When one field of a row is repairable and the other is not, the row is repaired or deleted on the repairable field, the other stays as stored, and the manifest names it in `unrepairable_fields`.

## The manifest

One JSON object per line for every row in the plan, unrepairable ones included: the action, the stored row with all its columns, the repaired text, and the twin's id and position. It is the backup of the before-state. It goes to `--manifest <path>`, or to stdout in a dry run without that flag. The job never overwrites an existing file, and `--execute` saves the manifest before it writes anything.

## Writing safely

`--execute` needs `--expect-deletes`, `--expect-updates` and `--manifest`. It reads with row locks, plans, and refuses with exit 1 if either count differs from the reviewed one. The writes are one transaction. Each repeats the values that were read, so a row changed in between is skipped; an update also requires the new text to be free and a delete requires another row to hold it. Skipped rows are counted in the log and make the run exit 1. `ANALYZE` follows the commit.

The write fires the CDC trigger once per row, and holds the catalog watermark row until the commit, so other catalog writes wait for the few seconds it takes. Run it at a quiet time.

## Running it

**The production run is a hand step, and its deletes need the maintainer's approval** (BS#1996). Before it, confirm that nothing still writes these rows: `jobs/library-etl` refuses to run by default, and must stay that way.

Manual Build & Deploy with `target=compilation-credit-encoding-repair` and `rebuild=true`, then on EC2:

```sh
mkdir -p repair

# 1. Dry run. Writes nothing to the database. Review repair/plan.jsonl and the counts.
docker run --rm --env-file .env -v "$PWD/repair:/out" <image> --manifest /out/plan.jsonl 2>&1 | tee repair/dry-run.log

# 2. Execute, with the two counts the dry run printed.
docker run --rm --env-file .env -v "$PWD/repair:/out" <image> --execute --expect-deletes <deletes> --expect-updates <updates> --manifest /out/before.jsonl 2>&1 | tee repair/execute.log

# 3. Dry run again. Expect 0 to delete, 0 to update, and only the unrepairable rows.
docker run --rm --env-file .env -v "$PWD/repair:/out" <image> --manifest /out/after.jsonl 2>&1 | tee repair/after.log
```

Copy `repair/` off the host and keep it: `before.jsonl` is the only copy of the deleted rows.

Environment: the standard `DB_*` variables. The schema is `WXYC_SCHEMA_NAME`, or `wxyc_schema` when unset.

## Restoring

From `psql`, in the directory holding `before.jsonl`:

```sql
BEGIN;
CREATE TEMP TABLE m (line jsonb) ON COMMIT DROP;
\copy m FROM 'before.jsonl' WITH (FORMAT csv, QUOTE E'\x01', DELIMITER E'\x02')

INSERT INTO wxyc_schema.compilation_track_artist
SELECT (jsonb_populate_record(NULL::wxyc_schema.compilation_track_artist, line)).*
  FROM m WHERE line->>'action' IN ('delete', 'update_would_collide');

UPDATE wxyc_schema.compilation_track_artist c
   SET artist_name = line->>'artist_name', track_title = line->>'track_title'
  FROM m WHERE line->>'action' = 'update' AND c.id = (line->>'id')::int;
COMMIT;

ANALYZE wxyc_schema.compilation_track_artist;
```

## Tests

- `tests/unit/jobs/compilation-credit-encoding-repair/` — the text repair, the classification and the argument parsing.
- `tests/integration/compilation-credit-encoding-repair.spec.js` — the dry run and execute against a real Postgres, using the built `dist/run.cjs` (`npm run build --workspace=@wxyc/compilation-credit-encoding-repair` first).
