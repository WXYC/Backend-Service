# library-label-backfill

Resolves a canonical record label per library card from tubafrenzy's acquisition record ([BS#2669](https://github.com/WXYC/Backend-Service/issues/2669)), then fills `wxyc_schema.library.label` and `.label_id` where a machine check supports it ([BS#2672](https://github.com/WXYC/Backend-Service/issues/2672)).

Two halves, run separately:

- **The generator** (`job.ts`, run with tsx) writes nothing to any database. It opens no connection at all. It reads a gzipped `mysqldump` off local disk and emits three TSVs plus `REPORT.md` into this directory.
- **The fill** (`apply.ts`, the Docker image) applies `label-mapping.tsv` and `label-evidence.tsv` to the catalog. See [Filling the catalog](#filling-the-catalog). No person reviews the list, the counts or the run; the automatic gates stand in.

## Why it exists

`wxyc_schema.library.label` and `.label_id` have been 100% NULL since the schema was written — 0 of 64,193 rows. That is not an ETL bug: tubafrenzy's `LIBRARY_RELEASE` has no label column, so `jobs/library-etl` has nothing to map from.

The gap is load-bearing in three places: `library-search.service.ts`'s `buildAllFieldMatch` ILIKEs `label` on every query and the disjunct matches nothing; [BS#871](https://github.com/WXYC/Backend-Service/issues/871)'s `search_doc` weight and trigram index would ship inert; and `discogs-etl`'s top-priority `label_match` dedup key is rebuilt each run from an unresolved _set_ of flowsheet labels, so one mistyped entry can promote the wrong pressing.

## The source: `ROTATION_RELEASE`, not the flowsheet

`ROTATION_RELEASE` records something the station acquired. It carries a `LIBRARY_RELEASE_ID` column and a `COMPANY_ID` foreign key into `COMPANY`, whose `NAME` is the label. Reading those two tables — 21,641 + 7,246 rows — covers 17,175 cards and resolves 17,088 of them.

Because the label arrives as a **foreign key rather than free text**, this route needs no spelling normalization, no modal vote and no unanimity rule, and it supplies `library.label_id` directly instead of matching strings against `wxyc_schema.labels`. It also dissolves the compound-label problem, since `COMPANY_ID` is singular where a copied string is `Honest Jons/Astralwerks`.

### The link to the library record is not curated

The label on a rotation row comes from the acquisition record, but the row's `LIBRARY_RELEASE_ID` is not itself an acquisition fact: 17,794 of the 17,795 linked rows were last modified on 2026-03-29, which suggests a script made the links, and some are wrong. So the mapping alone is not enough to write a label. `label-evidence.tsv` carries each supplying row's own artist and title, and a later step ([BS#2672](https://github.com/WXYC/Backend-Service/issues/2672)) compares them with the live record.

### The one piece of text handling, and why

`COMPANY` holds 7,246 rows but only 5,964 distinct names. A label re-acquired years later was often entered as a fresh row, so "atlantic" exists as ids 123, 6446 and 6486. Grouping a card's rotation rows by raw `COMPANY_ID` would call 51 cards conflicted when every id names the same label, so comparison is by **case-folded `COMPANY.NAME`** — trim plus lowercase, nothing else. Seven of those cards differ only in letter case, which is why the fold is case-insensitive rather than exact.

That is a case-insensitive comparison of curated foreign-key targets, not the punctuation-stripping, suffix-dropping, diacritic-folding rule free text would need. `foldCompanyName` deliberately leaves `Sub-Pop` and `Sub Pop` distinct.

**BS#2672 must collapse the duplication rather than carry it across** — three "Atlantic" rows in `wxyc_schema.labels` would reintroduce the same problem on the Backend side. `label-mapping.tsv` carries a `company_ids` column listing every id behind each resolved name so the write side can see what it is collapsing.

## Why DJ-typed labels are excluded

`FLOWSHEET_ENTRY_PROD.LABEL_NAME` pools two provenances under one column name. Rotation-linked plays carry a label the system **copied** off the `ROTATION_RELEASE` record (100.0% fill — a copy, not diligence); everything else is free text a DJ typed per play (84.0% fill). Excluding the second costs 22,820 cards that nothing else covers, which is not a small number.

It is excluded anyway, and the reason is provenance rather than volume. A DJ-typed label describes whatever object was in that DJ's hands; nothing records whether that was the library's copy, and `library.label` exists to answer "which pressing does WXYC hold". So an unverifiable label is not weak evidence — it is the wrong kind of evidence.

The cost asymmetry settles it. A **missing** label makes `label_match` abstain, the status quo for 100% of cards today, costing nothing. A **wrong** label promotes the wrong pressing station-wide and is indistinguishable from a right one downstream. `resolve.ts` uses that same reasoning to abstain on conflicting labels; applying it to conflicts but not to provenance was the inconsistency an earlier revision of this job shipped.

If the trade is revisited, the DJ-typed route belongs in a **separate, separately-reviewed mapping with its own confidence column** — not merged into this one, where it would be indistinguishable from an acquisition record.

## Running the generator

```bash
npx tsx jobs/library-label-backfill/job.ts --dump /path/to/wxycmusic-backup-<date>.sql.gz
```

| flag                     | meaning                                                                                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dump <path>`          | **required.** The `mysqldump` `.sql.gz` to read.                                                                                                               |
| `--out <dir>`            | Output directory (default: this directory).                                                                                                                    |
| `--clone <path>`         | A `pg_dump --data-only` clone of `wxyc_schema.library`, used only to report how many mapped cards still have a live row. Defaults to `dev_env/seed-clone.sql`. |
| `--skip-excluded-census` | Skip the `FLOWSHEET_ENTRY_PROD` pass that measures the excluded DJ-typed population.                                                                           |

The mapping itself reads only `ROTATION_RELEASE` and `COMPANY` and takes seconds. The default run also scans the 2.6M-row flowsheet — **purely to measure the population this job excludes**, which the report has to state — and that pass is what makes a full run take ~4 minutes. `--skip-excluded-census` drops it.

## Which artefact was used

The authoritative final capture named by BS#2669 is

```
s3://wxyc-archive/legacy/tubafrenzy/2026-09-16/wxycmusic-backup-2026-09-16-135233.sql.gz
sha256 533bb48da9dc89aa354849a6eebe8ab348da67e0ffc9e5a3941607925d46bad1
```

reachable with the `wxyc-api` AWS profile. **Verify by re-hashing a streamed copy** — the stored `ChecksumSHA256` is a 17-part multipart composite and is not comparable.

The committed artefacts were generated from the 2026-09-21 re-dump, sha256 `aa289593f7652e77c2e83e5ce81a70c44ebe9ca1a04cd0da64a89e835fbfb95e`. **The two files are identical in content**, which is verified rather than assumed: both are 142,256,283 bytes, and their gzip digests differ only because mysqldump writes a "Dump completed on" line and gzip stores an mtime. Strip the comment and blank lines and hash what remains —

```sh
gzip -dc <dump>.sql.gz | sed '/^--/d; /^$/d' | shasum -a 256
```

— and both yield `8fb365f1692594c7e08e1939773d4948ff43d99ca7dd741340bb44e44d8b8f9e`. The database has been frozen since 2026-09-16 13:09 PDT, so the two captures record the same state and re-running against the S3 object reproduces these figures exactly. Nothing needs regenerating before BS#2672; the artefact is named because provenance is worth recording.

## Output

| file                  | contents                                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `label-mapping.tsv`   | The mapping. `legacy_release_id` → `label_name` + `company_id`, plus every duplicate `COMPANY` id behind that name and the rotation-row count. |
| `label-conflicts.tsv` | Cards whose re-adds name two or more different labels. **No value** — see above.                                                               |
| `label-evidence.tsv`  | One line per rotation row behind `label-mapping.tsv`: the row's own artist and title. See below.                                               |
| `REPORT.md`           | Coverage, the `COMPANY` duplication finding, `ALTERNATE_LABEL_NAME` handling, the excluded DJ-typed population, and all 87 conflicts in full.  |

TSV rather than CSV so no field needs quoting. In the mapping and conflicts files nothing is escaped: a `COMPANY.NAME` cannot contain a tab, and the conflicts file's JSON column nests cleanly without doubling quotes. Keys are `legacy_release_id` (tubafrenzy `LIBRARY_RELEASE_ID`), never `library.id` — resolving to `library.id` needs production and belongs to BS#2672.

### `label-evidence.tsv`

Columns: `legacy_release_id`, `rotation_release_id` (`ROTATION_RELEASE.ID`), `artist_name` (`ARTIST_PRESENTATION_NAME`), `album_title` (`TITLE`). A row is written when its record is in `label-mapping.tsv` (so never for a conflicted one) and its own `COMPANY_ID` resolves to a named `COMPANY` row. Lines are sorted by `legacy_release_id`, then `rotation_release_id`. NULL text is an empty field, and text is not trimmed.

The two text fields are typed by hand in tubafrenzy, so a backslash, tab, line feed or carriage return in them is written as `\\`, `\t`, `\n` or `\r`. Read the file with `parseLabelEvidence` from `evidence.ts`, which reverses this and throws on a truncated or malformed file.

## The rule, and measuring it

`corroborate.ts` decides whether a rotation row supports writing its label onto a record ([BS#2672](https://github.com/WXYC/Backend-Service/issues/2672)). A record passes when one of its rows passes all four checks:

1. **Artist**: the row's artist is the record's artist, alternate artist or album artist, or one of the two names is part of the other, two words or more. Every word of a name counts apart from `the` and `and`, and both names give the same numbers. A various-artists credit matches only another.
2. **Title**: both are the same title, allowing a typo in a long word, or one is the other followed by a subtitle set off by punctuation. Words that name another version (instrumental, dub, clean and the like) are on both or neither.
3. **Live and remix**: both titles say so or neither does.
4. **Numbers**: both titles give the same numbers and lone letters in the same order, apart from format sizes and year ranges. Digits, number words and Roman numerals are read alike.

A self-titled record, marked `s/t` or named for its artist, asks more of the artist, because its title is no separate evidence: the row must name that artist exactly, apart from accents, case, punctuation and `the`, with no typo and not as part of a longer name. Elsewhere a typo in the artist is allowed. A marked row matches only a record that is marked too or titled with its artist's name, and a mark on a compilation is no evidence.

Text in another script, or with letters that have no plain form, matches only the same text. Anything with nothing left to compare passes nothing.

`resolve.ts`'s `groupLabelNames` chooses the text to write: one spelling per name regardless of case, the self-released spellings as `self-released`, and nothing for `no label` and `none`.

To print the share of listed records that pass, run this from the repository root against the dump named under "Which artefact was used":

```bash
npm run build --workspace=@wxyc/database
DB_HOST=unused DB_NAME=unused DB_USERNAME=unused DB_PASSWORD=unused \
  npx tsx jobs/library-label-backfill/measure.ts --dump /path/to/wxycmusic-backup-<date>.sql.gz
```

The build and the four placeholder variables are needed because the fold and the various-artists check are imported through `@wxyc/database`, which refuses to load without them. Nothing connects to a database.

A record not in the dump counts in neither side of the share. A record is counted by these four checks alone: the share ignores the rule that holds back records in active rotation, and the blank names. **Measured 2026-12-31 on the archived dump: 14,797 of the 17,082 records found pass, 86.62%.** The other 2,285 stay blank; by the checks each one's closest row missed (a record can count under several), 704 on the artist, 1,538 on the title, 50 on live or remix and 694 on numbers.

## Filling the catalog

```bash
docker run --rm --env-file .env -v <folder>:/out <image> --manifest /out/dry-run.jsonl
docker run --rm --env-file .env -v <folder>:/out <image> --execute --manifest /out/before.jsonl
```

Run the second command only if the first exits 0. Run between 2:00 and 2:45 AM Pacific or at another quiet time: the transaction holds the catalog watermark row, so other catalog edits wait for it (new plays do not wait on its row locks), and the `cdc_library` trigger sends one notification per row in one commit. 3:00 AM Pacific is taken by the nightly backup. The image holds the two TSVs, so build it from a commit that has both.

| argument            | meaning                                                                               |
| ------------------- | ------------------------------------------------------------------------------------- |
| `--manifest <path>` | Plan, check the gates and save the manifest. A file that exists is never overwritten. |
| `--execute`         | Write. Without it nothing in the database changes.                                    |
| `--undo <manifest>` | Reverse the run that saved this manifest. Also needs `--execute` to write.            |

**What is written.** A listed record is filled when it has no label, one of its rotation rows passes [the rule](#the-rule-and-measuring-it) against its live text, its name is not `no label` or `none`, and no active rotation row of it shows a different label of its own (ignoring case). Ids of 1,000,000 and up are the Backend's own and are skipped. Each name goes to one `labels` row: the one spelled like the group's most-used spelling, else the lowest-id one equal without regard to case, else a new one. `library.label` is that row's `label_name`.

**Gates**, checked in both modes; a failed one exits 1 and writes nothing:

- A checksum or the measured share in `expected.ts` is still `null`.
- Either TSV differs from its recorded checksum.
- The share of found listed records that pass the rule (already labelled ones included) is more than 5 points from the recorded share.
- A label name would end on two `labels` rows, or a planned label is blank or over 128 characters.
- Nothing is planned although the share of found records already labelled is not within those 5 points. After a full fill this passes, so a second run writes nothing and exits 0. If records held back by rotation or a blank name ever exceeded the tolerance, a second run would refuse; nothing is written either way.

After the writes and before the commit the rows are read back, and the run rolls back unless every planned record holds what was planned and as many other listed records are labelled as before.

**Locks.** `labels` is locked against other writers for the transaction, and the planned records are locked in id order with `FOR NO KEY UPDATE`, then read and planned again, so an edit made in between is judged as it now stands. `FOR UPDATE` would make a new play of any of these records wait on its foreign key.

**Undo** clears `label` and `label_id` only where both still hold what was written. A `labels` row the run created is removed only when it still has that name and no `library`, `rotation`, `flowsheet` or `intake_items` row and no child label points at it; a play added since keeps its label and so keeps the row.

## `ALTERNATE_LABEL_NAME`

Ignored. Of the 17,795 card-linked rotation rows, 13 carry one, and **none** of those lack a resolvable `COMPANY_ID` — so using it as a fallback would add **0 cards**. It is free text rather than an identity, so it is not worth reintroducing text handling for zero coverage. The job recomputes that count on every run, so if a future capture changes it the report will say so.

## The parser

`dump.ts` hand-rolls the `mysqldump` VALUES tokenizer rather than using `wxyc_etl.parser.iter_table_rows`, the Rust parser the sibling ETL repos use. That binding is Python-only, is not installed here, and Backend-Service has no Python in CI at all — adding a PyO3 wheel and a Python test lane for one read-only analysis costs more than it buys.

The two mitigations for "hand-rolled is fragile":

1. `parseValuesClause` is a pure function and every escaping rule it claims is enumerated in `tests/unit/jobs/library-label-backfill/dump.test.ts` — backslash escapes, doubled quotes, `\%`/`\_` preservation, structural characters inside strings, and the malformed inputs it must **throw** on rather than return a short row for.
2. The run reproduces BS#2669's independently measured figures exactly: 21,641 `ROTATION_RELEASE` rows, 17,795 linked, 17,636 with a resolvable company, 7,246 `COMPANY` rows, 17,175 cards covered, 17,088 resolved. A parser that mis-tokenized would not land on all six.

## Testing

```bash
npx jest --config jest.unit.config.ts tests/unit/jobs/library-label-backfill
```

`dump.ts`, `resolve.ts`, `evidence.ts`, `corroborate.ts`, `measure-rule.ts`, `archive.ts`, `plan.ts`, `manifest.ts`, `args.ts` and `files.ts` are covered there and are type-checked in CI as a side effect (ts-jest compiles them through `tests/tsconfig.json`). `run.ts` is covered by `tests/integration/library-label-backfill.spec.js`, which loads the built `dist/run.cjs` (`npm run build --workspace=@wxyc/library-label-backfill`). `job.ts` (argument parsing, the census pass and file writing), `measure.ts` and `apply.ts` are not imported by any test; the repo's root `typecheck` skips `jobs/**` by convention, but CI's `Type check: jobs` step covers it. To check locally after editing it, run `npm run typecheck --workspace=jobs/library-label-backfill`.
