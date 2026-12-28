# compilation-credit-encoding-repair

One-shot repair for [BS#1996](https://github.com/WXYC/Backend-Service/issues/1996): text in `compilation_track_artist` that was UTF-8, got decoded as CP1252 and was stored again, so `Nação Zumbi` reads `NaÃ§Ã£o Zumbi`. A compilation credit stored that way cannot be found by its correct spelling.

It covers `compilation_track_artist` only. The same damage in other tables is [BS#2382](https://github.com/WXYC/Backend-Service/issues/2382)'s.

## What counts as damaged

Each of `artist_name` and `track_title` is judged on its own (`repair.ts`). A field reverses when its characters map back to CP1252 bytes that are valid UTF-8. CP1252's five undefined bytes (0x81, 0x8D, 0x8F, 0x90, 0x9D) are read back from the C1 controls they were stored as.

Correct text can pass that test: `ZOË’S` reverses to `ZO˒S`. So a reversal is written on one of two grounds.

- **A clean twin.** A row on the same record already holds exactly the reversed text, and needs no certain repair of its own. That is evidence independent of the damaged string.
- **The text alone, when it is certain.** All of the following must hold.
  - Every letter is a Latin letter that names are written in, or belongs to a word of one other script with at least two letters (Han, hiragana and katakana count as one script).
  - Every other non-ASCII character is punctuation, a space, a symbol or a numeral. A spacing modifier letter, a modifier symbol or a combining mark is never certain.
  - The result holds no further mangled multi-byte sequence.
  - The stored text holds no pair that correct text could also hold: a capital from `Ã` to `È` and then a mark that usually follows a word (a quotation mark, apostrophe, ellipsis, dash, guillemet, bullet, dagger, `™` or no-break space). The pair counts when a capital comes before it, or when no lower-case letter touches it on either side.

Anything else is left as stored:

- **needs a person** (`needs_review`): the field reverses, but not certainly, and there is no clean twin;
- **unrepairable**: the field does not reverse (`Âme`, `SÃO PAULO`, a value that lost a byte or sits beside correct accented text), or it was damaged twice, which shows as a result that still holds a mangled `Ã` or `Â` or that can be reversed again. A row with a field damaged twice is left whole.

Both lists include correct text, so they are expected to be non-empty after a successful run.

## What happens to each row

The table allows one row per `(library_id, artist_name, track_title)`, with a NULL title counting as a value. `plan.ts` gives every damaged row one action.

- `delete`: the record already has a **twin**. A twin is another row on the same `library_id`, itself needing no certain repair, that stores exactly the repaired `artist_name` and `track_title` at the same `track_position` (NULL equals NULL for both).
- `update_would_collide`: also deleted. The repaired text is already taken on that record, either by a row at another position or by another damaged row that will be rewritten to it (the lowest id is the one rewritten).
- `update`: nothing on the record holds the repaired text and every damaged field of the row is repaired, so the row is rewritten in place.
- `needs_review`: never written and never deleted. The manifest shows what the reversal would be.
- `unrepairable`: nothing in the row can be reversed, or a field was damaged twice. Never written.

`--expect-deletes` is the total of `delete` and `update_would_collide`.

A row is never rewritten in part. It is `needs_review` as a whole when no row holds its exact repaired text and any of these applies:

- one field reverses and the other does not (`unrepairable_fields` names the other);
- a field reverses but not certainly (`uncertain_fields` names it);
- a repaired row would be written with leading or trailing whitespace, a no-break space included, in either field;
- a clean row on the same record holds the same text apart from such whitespace (`twin_id` names that row).

A twin must hold the repaired text exactly, so a field that does not reverse has to be identical in both rows for the damaged one to be deleted. When one field is certain and the other is not, a clean twin holding either the full reversal or the certain field beside the other as stored is enough.

## The manifest

One JSON object per line for every row in the plan, those never written included: the action, the stored row with all its columns, the repaired text, the twin's id and position, and the names of the unrepairable and uncertain fields. It is the backup of the before-state. It goes to `--manifest <path>`, or to stdout in a dry run without that flag. The job never overwrites an existing file, and `--execute` saves the manifest before it writes anything.

## Reviewing the manifest

Do this on the dry run's manifest, before `--execute`.

Compare each `update` row and each `needs_review` row with the other rows of its record (`library_id`). A clean copy of the same credit can be there and still not be a twin, for instance when the damaged copy also lost a byte.

The counts will not match those in BS#1996. The issue's count looked only for `Ã` and `Â`, while the job also finds damaged Greek, Cyrillic, Japanese and typographic punctuation.

- `needs_review` rows: compare `repaired_artist_name` and `repaired_track_title` with the stored values. Fix real damage by hand. Leave correct text alone.
- Some strings read the same as correct text and as damage, so no rule can tell them apart: an accented capital (`Ã`, `Ä`, `Å`) directly before curly punctuation. `AMANHÃ…` is also how `AMANHÅ` looks once damaged, and `BLÅ’S` how `BLŒS` does. The job writes these only where a clean twin exists.
- `update` rows: the job still reads an accented capital before any other symbol as damage (`Ã©` as `é`, and so also a correct `Ã®` as `î`). Scan the list for an all-capitals value that was right as stored.
- `update_would_collide` rows are deleted, and the kept row may lack something the deleted one has. Compare `track_position` with `twin_track_position`, and look for a non-null `track_artist_id`. The kept row is the one with id `twin_id`, which the manifest does not repeat in full.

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

# 3. Dry run again. Expect 0 to update. A few rows can show as deletes: see below.
docker run --rm --env-file .env -v "$PWD/repair:/out" <image> --manifest /out/after.jsonl 2>&1 | tee repair/after.log
```

The dry run in step 3 can plan a few deletes. A row rewritten in step 2 is clean from then on, so it can be the exact twin of a row that step 2 only reported. Review those like the first run's before executing again, with a new manifest path so `before.jsonl` is kept.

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

- `tests/unit/jobs/compilation-credit-encoding-repair/` — the text repair and its acceptance rule, the classification and the argument parsing.
- `tests/integration/compilation-credit-encoding-repair.spec.js` — the dry run and execute against a real Postgres, using the built `dist/run.cjs` (`npm run build --workspace=@wxyc/compilation-credit-encoding-repair` first).
