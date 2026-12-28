# 0015 — Catalog free-text search retires the tsquery operator surface

`websearch_to_tsquery` gave the catalog tsvector tier three operators nobody chose: a leading `-` before a token means exclusion, a bare `or` between terms means disjunction, and a `"quoted phrase"` means a tsquery phrase match. They arrived free with the parser when the tier was written. They are not wholly undocumented: [`docs/catalog-search/README.md`](../catalog-search/README.md) records two of the three, but only as a reason the parser was chosen — it is "forgiving — it understands quoted phrases, `OR`, leading/trailing junk — and never raises on user input". That is a note about parser tolerance, not a contract anyone specified. No test pins any of the three. And dj-site does not merely leave them undocumented — it **advertises them**: the classic catalog search box renders a "Search tips" modal (`dj-site` `src/components/experiences/classic/catalog/SearchForm.tsx`) telling the DJ that `"double quotes signify an exact phrase"`, that `AND`/`OR`/`NOT` "can be used", and that `*` does wildcard matching. Measured on PG 18.6, exactly two of those five tips are true today — quoted phrases (`'cat' <-> 'power'`) and `OR` (`'cat' | 'power'`) — and they are two of the three operators this ADR retires. The other three are already false: `AND` lexes to `'a' & 'and' & 'b'`, `NOT` to `'rolling' & 'not' & 'stones'`, and `elect*` to plain `'elect'`. (That README sentence and this modal both describe the parser this ADR retires; the README belongs to WXYC/Backend-Service#670, the modal needs its own dj-site change, tracked as WXYC/dj-site#1662.)

That gap — no specified contract, no test, and a UI describing behaviour nobody had committed to — stopped being free the moment `websearch_to_tsquery` itself stopped being the query builder. WXYC/Backend-Service#670 replaces the tsvector tier's query construction with a last-token prefix builder, and a hand-built builder has to decide what a leading `-` means — deliberately here, or implicitly in whatever the builder happens to do. WXYC/Backend-Service#2709 is what implicit looks like: it inverted the operator rather than merely dropping it. Measured against `websearch_to_tsquery` on PG 18:

```sql-claim
websearch_to_tsquery('simple', '-autechre stereolab')  ->  !'autechre' & 'stereolab'
```

A leading `-` excludes today. Under the #2709 builder, `stereolab -transient` went from `'stereolab' & !'transient'` (excluded) to `'stereolab':* & 'transient':*` (required) — the same input flipped from "must not contain" to "must contain." Bare `or` and quoted-phrase adjacency were lost in the same PR, but "read as literal text" is the wrong account of why. None of the three was in the builder's metacharacter class, so each survived the sanitizer into a quoted lexeme — and there `to_tsquery` re-lexes the quoted token and **discards `-` and `"` as blanks**. That is why the measured output above is `'transient':*` and not `'-transient':*`: the character is dropped, not preserved, and dropping a negation is exactly what leaves a live required term behind. Only the word `or` is genuinely read as literal text, becoming an ordinary AND'd token.

There is a second, independent reason to settle the quoted case specifically. A quoted term on the sibling `/library/query` surface means **whole-value** equality against the field, not a tsquery phrase — a contract specified in WXYC/Backend-Service#2398 and made case-insensitive by PR #2700. (WXYC/Backend-Service#2702 is a separate alias-UNION widening bug on the same endpoint; its own body says the whole-value behaviour "shipped and is not in question here", so it is not the origin of this contract.) A DJ who quotes `"cat power"` today gets a tsquery phrase match on `GET /library` and a whole-value match on `GET /library/query` — two meanings for the same syntax on two catalog surfaces, which is worse than the syntax not being supported on either.

## Decision

This section holds for the request line, and for `GET /library` while `CATALOG_SHARED_MATCHER_ENABLED` is off or the request is not one text in both fields; [the amendment below](#amendment-get-library-on-the-shared-matcher) covers the rest.

The catalog free-text surface (`GET /library`, `searchLibraryByTsvector` in [`apps/backend/services/library.service.ts`](../../apps/backend/services/library.service.ts)) retires all three operators. Two of them **were** advertised to DJs, in a modal that is already three-fifths wrong, so this is a deliberate removal of working behaviour rather than the tidying-away of something nobody knew about. It is worth doing anyway: the operators were never specified as a contract, no test pins them, a hand-built builder has to decide their fate regardless, and leaving that decision implicit is what produced the #2709 inversion. What the removal buys is a contract that is true; what it costs is two tips that must come out of dj-site's modal, tracked as WXYC/dj-site#1662. That ticket is the other half of this decision: until it lands, the modal describes behaviour the surface no longer has. The three decisions:

<!-- @rule id=catalog-tsquery-no-exclusion enforced-by=tests/integration/library.search-prefix-tsvector.spec.js added=2026-09-28 incidents=#2709 -->

- **A leading `-` is not exclusion.** A token that starts with `-` is treated as an ordinary search token, not a negation.

<!-- @rule id=catalog-tsquery-no-or enforced-by=tests/integration/library.search-prefix-tsvector.spec.js added=2026-09-28 incidents=#2709 -->

- **A bare `or` is not disjunction.** The word `or` between terms is treated as an ordinary AND'd token like any other, not a disjunction operator.

<!-- @rule id=catalog-tsquery-no-phrase enforced-by=tests/integration/library.search-prefix-tsvector.spec.js added=2026-09-28 incidents=#2709 -->

- **A `"quoted"` term is not a tsquery phrase.** Quote characters carry no query-building meaning on this surface. This removes the _tsquery-phrase_ form of the divergence from `/library/query`, not the divergence itself: `"cat power"` remains a whole-value match there and two AND'd tokens here, so the two surfaces still do not agree. What they no longer do is build _conflicting tsquery-shaped_ meanings for the same syntax. Whether `/library/query`'s whole-value behaviour should extend to `GET /library` is a separate, unmade decision.

**Scope.** This ADR governs the catalog free-text surface only. The flowsheet surface (`GET /flowsheet/search`) is **not** a mirror of it, and it would be wrong to assume the same three operators are in play there in the same shape. That endpoint runs every `q` through `parseSearchQuery` before any SQL is built ([`apps/backend/services/search.service.ts`](../../apps/backend/services/search.service.ts)), so a quoted term becomes `exact: true` and routes to a whole-value `ilikeEscaped(..., 'exact')` — already `/library/query`'s contract, never reaching a tsquery builder at all — and a bare `or` is normally tokenized as its own condition (its own space-delimited BARE_VALUE) rather than handed to a builder inside a multi-term string, so it never has the chance to be misread as an operator the way the catalog's did in #2709. `shouldUseTsvector`'s under-3-character floor, which routes a short `all`-field token to the trigram ILIKE branch instead of any tsquery builder, is **flowsheet-only** — the catalog's `searchLibraryByTsvector` has no equivalent gate; it tries the tsvector branch unconditionally (down to a single alphanumeric character) and falls back to trigram only when tsvector returns zero rows. A short token such as `-a` was checked against both surfaces (BS#2726): it is `'a':*` (a positive prefix match, not an exclusion) via `buildPrefixTsquery` on `GET /library`, and a positive `ILIKE '%-a%'` on `GET /flowsheet/search` (never reaching a tsquery builder at all, on either side of BS#2726, because of the length floor) — the same non-exclusion verdict by two different mechanisms, not the opposite verdicts an earlier draft of this document claimed.

WXYC/Backend-Service#2726 moved the flowsheet surface's own tsvector branch onto this same builder (`buildPrefixTsquery(value).exactTsquery`, replacing a direct `websearch_to_tsquery` call), for an unrelated reason — closing the four field-seam gaps in `flowsheet.search_doc`'s five-segment generated column. The effect on this ADR's operators is real but narrower than "inherits the same three retirements": because the flowsheet parser already splits `q` into separate space-delimited conditions before any value reaches a tsquery builder, a bare `or` or a quoted phrase essentially never reaches `buildPrefixTsquery` carrying more than one token in the first place on the ordinary path — the multi-token AND/`<->` retirements this ADR is about are a catalog-surface concern, not something flowsheet queries exercise in practice. "On the ordinary path" is doing real work in that sentence: the flowsheet parser's own split is on the literal space character only, so a query joined by a different whitespace byte (a tab) is never split into separate conditions and DOES reach the builder carrying multiple tokens — `docs/playlist-search/README.md`'s "actual user-visible change" section has the measured tab-joined `or` example. What does port cleanly, because it applies to a single token exactly the way the catalog decision above does, is the leading-hyphen retirement:

<!-- @rule id=flowsheet-tsquery-no-exclusion enforced-by=tests/integration/flowsheet-search-seams.spec.js added=2026-09-29 incidents=#2726 -->

- **On `GET /flowsheet/search`, a leading `-` is not exclusion either**, for a 3+ character `all`-field query (`shouldUseTsvector` still gates the tsvector branch). Same mechanism as the catalog decision above, ported by sharing the builder rather than decided independently.

**WXYC/Backend-Service#2712 gave the flowsheet surface its own reader of `buildPrefixTsquery(value).tsquery`** — the prefixed half this ADR's catalog surface already used — but only in a second, fallback search tier (`'prefix'`), tried only when the default whole-word tier (`'word'`) finds nothing, and only for one condition per query: the "typing term" `buildWhereClause`'s `findTypingTermIndex` names (`search.service.ts`). This is not a fourth retired operator and does not change anything this ADR decided: `:*` is appended by the builder based on the condition's POSITION in the parsed query (last eligible bare term), never by a literal `*` the DJ typed — a literal `*` is still in `TSQUERY_METACHARACTERS` and is still neutralized to a token separator on both surfaces, so `elect*` still lexes to plain `'elect'` on flowsheet exactly as it does on the catalog (see the ADR's opening measurement). The three retirements above — leading `-`, bare `or`, quoted phrase — are unaffected: #2712 changes which of `tsquery`/`exactTsquery` a condition's PREDICATE reads, and only in the fallback tier, not how `buildPrefixTsquery` tokenizes or sanitizes its input, and not the `'word'` tier at all (byte-identical to this ADR's own era). See `docs/playlist-search/README.md`'s "Tiered matching and the cascade" section for the mechanism.

**WXYC/Backend-Service#2712 adds a third tier, `'substring'`, tried after `'prefix'` finds nothing.** It touches none of this ADR's decisions either: it never calls `buildPrefixTsquery` at all for a condition it widens — it OR's that condition's existing `'word'`-tier predicate (built the same way, same sanitizer, same three retirements) against the four-column ILIKE-contains predicate the trigram fallback already used. The widened predicate is substring matching (plain ILIKE), not a new tsquery operator and not pg_trgm similarity — see `docs/playlist-search/README.md`'s "Tiered matching and the cascade" section for the fallback-cost reasoning.

## Amendment: GET /library on the shared matcher

Decided by WXYC/Backend-Service#3747, and it settles what the quoted bullet above left as a separate, unmade decision. With `CATALOG_SHARED_MATCHER_ENABLED` on, a `GET /library` request whose `artist_name` and `album_title` are the same non-blank text is searched by the matcher behind `GET /library/query`, and read by its parser. So that classic and modern search alike, the text means there what it means as `q`.

<!-- @rule id=catalog-shared-matcher-operators enforced-by=tests/integration/library.search-prefix-tsvector.spec.js added=2026-12-26 -->

- **With the flag on, `GET /library` has the shared parser's operators.** A quoted term is its words together and in order in one name ([below](#quoted-terms-on-the-shared-matcher)); upper-case `OR` and `NOT` are operators, and `artist:`, `album:` and `label:` scope a term. A lower-case `or` is still a word and a leading `-` is still not exclusion.

The costs are accepted: a name holding `OR`, `NOT` or one of those prefixes in that spelling is read as syntax, and a query over 16 terms with `NOT`, `OR`, a field or a quoted term is a 400 here too. A quoted term, and so a name typed wholly inside quote marks, is compared as one phrase (next two sections). Text that leaves no term (`NOT &`) returns nothing, not the browse page `GET /library/query` gives. Differing fields, a single field and the request line keep the decision above.

## A mixed quoted query on the shared matcher

With `CATALOG_SHARED_MATCHER_ENABLED` on, a quoted term is a phrase, and some artist names and album titles are filed with quote marks inside them (`Eddie "Lockjaw" Davis`). Read by the shared parser, such a name is split into a phrase and the words around it, which need not all match. The maintainer decided on 2026-12-26 that the matcher searches again with the quote marks removed, rather than accepting the loss. A first search that names something stands: it already holds every name with the quoted words together and the others anywhere, the name as filed among them. The second search is for a query whose first names nothing.

<!-- @rule id=catalog-shared-matcher-unquoted-retry enforced-by=tests/integration/library-shared-matcher-quotes.spec.js added=2026-12-26 -->

- **A mixed quoted query with no name match is searched once more as bare words.** It applies only to a query whose terms are all positive, joined by `AND` and without a field, with at least one term quoted and at least one bare. It runs at most once, before any fallback. Neither alias records nor track matches stop it: only a name match does (levels 1 to 3), so that a name whose words are not where the query puts them is found when some track happens to match. Its answer stands when it names a record, or when the first answer is empty and it holds other records, such as an artist's variant filed with quote marks; otherwise the first answer stands. Quoted blanks leave no word, and are not searched again. A query with `NOT`, `OR` or a field term is never searched again: the words of a quoted phrase could take it past the 16-term limit, and the second search would refuse a query the first accepted. A query that is entirely quoted is not searched again.
- **One quoted term also matches the text as typed.** Some titles are filed wholly in quote marks, or with only an opening one. For a query of one positive quoted term without a field, the matcher also takes the typed text, quote marks included, as a whole value, so such a title is found when typed as filed. The typed text is compared as a whole value only. Under `relevance`, a record whose artist name, album title, label or alternate artist name is that value comes ahead of one equal to the text without the marks (WXYC/Backend-Service#3921). Curly quote marks and a quoted term with a field (`album:"Live"`) get neither.

The quoted values are split into words and are not parsed again, so a quoted `OR` or `artist:` stays text. Exact names are still compared with the query as typed, which puts a name filed with the quote marks first. The fallbacks still see the quoted term, so they do not run.

## Quoted terms on the shared matcher

Decided by the maintainer on 2026-12-27 (WXYC/Backend-Service#3939). Until then a quoted term had to be a whole name, so `"Jesus Price"` found nothing for the record _Jesus Price Superstar_, which the classic catalog's old search, ignoring the marks, does find.

<!-- @rule id=catalog-shared-matcher-quoted-phrase enforced-by=tests/integration/library-shared-matcher-phrases.spec.js added=2026-12-27 -->

- **A quoted term is its words, together and in order, anywhere in one name.** The names are the artist name, album title, label and alternate artist name, or the one a field names; each is tested alone, so no phrase runs from one into the next. Words are runs of letters and digits, split the same way in the typed and the filed text, so `"ac dc"` finds "AC/DC" and `"d'angelo"` finds "D’Angelo", but `"acdc"` finds neither "AC/DC" nor a part of a word. It also compares as a whole value, which is all a term with no letter or digit (`"!!!"`) does. The rule holds inside `OR` and after `NOT`, which therefore excludes every name holding the phrase. Under `relevance`, a name equal to the quoted text comes first, then one equal apart from accents, punctuation and spaces, then the rest; for a term without a field those two compare artist name, album title and alternate artist name, not label. In a query of bare words and quoted terms without a field, joined by `AND`, a name equal to the whole typed text, quote marks ignored as punctuation, goes ahead of both, so that a name filed with quote marks leads.

The accepted catch: `"Love"` also finds "Love Supreme", so quotes no longer limit a search to one exact name. Quoted terms still match no other name's similarity, no closest spelling and no LML lookup (WXYC/Backend-Service#2702).

The name test does not read `library.search_doc`, whose parser keeps "AC/DC" and "R.E.M." as one word each. The trigram indexes find the names holding the term's runs of letters and digits in order, and only those are split into words. A term whose words all have one or two characters gives the indexes nothing to look up, so every record is read; the names as filed are then tested by regular expression before they are split, which lowers that cost but leaves it above that of the same words unquoted.

## Quoted terms in song titles

With `CATALOG_TRACK_INDEX_MATCH_ENABLED` on as well (WXYC/Backend-Service#3759), a quoted term without a field is also looked for in track titles and credits, and `track:` looks there alone, unquoted as a bare word does or quoted as a phrase.

<!-- @rule id=catalog-shared-matcher-track-phrases enforced-by=tests/integration/library-shared-matcher-track-phrases.spec.js added=2026-12-27 -->

- **A quoted term holds in one title or credit that has its words together and in order.** A title or credit typed as it is stored is found. Both are subject to the limits below. Under `relevance`, a record found by the term in a name stays where the name puts it; one found only in a track is on level 4, among the song matches ([below](#order-of-song-matches)).

The phrase is read from `library_track_index.search_doc`, so punctuation is read as the text search reads it, not as the name test splits it. The value is searched both as typed and with each run of anything but letters and digits as a space, which leaves these differences from names:

- A title filed `AC/DC`, `D.O.A.` or with another mark that the text search keeps inside one word is found by that spelling, but not by `ac dc` or `d o a`, nor by one half of it.
- A title filed with a hyphen (`Rock-n-Roll`) is found by its words, spaced or hyphenated, but not by a phrase that runs from the word before it into its parts (`before rock n roll`); typing the hyphen finds it.
- A number that is not an ASCII digit, such as `½`, is not read: `"8½"` also finds a title with `8` alone.
- The text search reads letters and ASCII digits. A title holding neither outside an HTML entity (`!!!`, `½`, `&amp;`, digits of another script) is not found, and a quoted value holding neither (`"!!!"`) is answered by names alone; `track:"!!!"` finds nothing. `<` is blanked in a quoted value as it is in the indexed text, so `"<Interlude>"` finds the title stored that way. An unquoted word is read as typed, so there a tag (`<b>`) is not read. An unquoted `track:` word the search reads nothing of is ignored as a bare one is, so that `track:Rock track:& track:Roll` is `track:Rock track:Roll`; an `OR` branch of nothing else matches nothing, as does a word of combining accents alone, which the accent fold empties.
- The text search keeps at most 255 positions for a word in one record. Where more than 255 titles or credits of a record share a word, a phrase with that word in a later one is missed.
- It numbers positions up to 16,383 and stores every later word at 16,383. In a record with more words than that, a later phrase can be missed, and words of two different titles can be matched as a phrase.

## Order of song matches

Decided by the maintainer for WXYC/Backend-Service#3948. A record that only its track data brings in (levels 4 and 5) is a song match. All song matches used to form one family after the alias records, so a record with a song holding every typed word could rank behind records of an artist whose other name merely resembled the text, and behind a much played compilation that had the words on different songs.

<!-- @rule id=catalog-shared-matcher-one-song enforced-by=tests/integration/library-query-shared-matcher-one-song.spec.js added=2026-12-27 -->

- **A one-song match ranks ahead of alias records and of the other song matches.** With the track flag on, the families are names, one-song matches, alias records, other song matches, in that order; closest-spelling guesses, where the query gets them, come after the one-song matches ([below](#the-closest-spelling-guess-beside-song-matches)). A song is one track's title together with its artist credits.

What one song must hold is what the names do not: each bare word, quoted phrase and `track:` term that the record's own artist name and album title do not hold. A word found only in the label or the alternate artist name has to be on the song too, and a `track:` term is never held by a name. A bare word of three or more letters and digits may match the start of a word of the song, a shorter one only a whole word, as for any song match; one-song matches with whole words come first.

- **`OR`.** Each branch is tested by itself, with its own terms, and only for a branch the record matches, so that a branch's `NOT` and field terms keep their meaning. The record takes its best branch.
- **One term to a branch.** Where no branch has two words, quoted phrases or `track:` terms, the song that brought a record in holds them, so every song match is a one-song match. A one-word search therefore ranks its song matches ahead of its alias records.
- **A very long list is not read.** A record with more than 200 songs is not a one-song match where its list would have to be read: it stays an alias record or one of the other song matches. Where the search index alone settles it (one term to a branch, or one term the names lack) the length does not matter. Such records are few (167 of 59,859 on a full-size copy of the catalog) and hold most of the songs the read would go through.
- **Alias records.** A record that a variant brings in and that is also a one-song match is a one-song match. Under `relevance`, a record with a variant equal to the whole query is placed with the names whatever else it is.
- **Order and places.** A column sort reorders within a family's level and never across families. One-song matches take the places kept for song matches on the first page before the other song matches do, and no new places are kept.
- **A track list that cannot be read.** Where the list has to be read and is not a JSON array, or a track's `artist_credits` is there and is not one, the record is not a one-song match. It does not fail the search.

Which records a query holds, and so `total`, does not change: this is order only. With the track flag off nothing changes.

## The closest-spelling guess beside song matches

Decided by the maintainer for WXYC/Backend-Service#3949. The guess ran only when no name or track matched, so with track data searched, one loose song match on any record removed the artist or album that a small slip in the typed text was aimed at: an extra "The", a note in brackets, a missing apostrophe.

<!-- @rule id=catalog-shared-matcher-guess-beside-songs enforced-by=tests/integration/library-query-shared-matcher-guess.spec.js added=2026-12-27 -->

- **Only a name match stops the closest-spelling guess.** With the track flag on, a query that gets a guess gets it beside its song matches, of either kind, unless a name matches. A name match is a record whose artist name, album title, label or alternate artist name hold every word (levels 1 to 3). The filters apply first, so a name they leave out stops nothing.
- **Another name that is exactly the typed text does not stop it.** Its records keep their place among the names under `relevance`, but the guess is made with or without song matches, as it is with the track flag off, where only a match on levels 1 to 3 counts (WXYC/Backend-Service#1885). So the rule with songs searched is the rule without them plus the song families.

With no name match the page holds one-song matches, then guesses, then other names, then other song matches. Under `relevance`, records of an other name that is exactly the typed text come ahead of all of these, as they do without a guess; they are no guess however they are spelled. A record that is both a one-song match and a guess is a one-song match; one that is a guess and also found by another name or by words spread over several songs is a guess. Each record appears once, and `total` counts it once.

- **The guess itself does not change.** It is for the same queries (bare words, 2 characters or more, not `missing=true`), compares the same text to the same names with the same floor, and returns at most one page of records, so `total` depends on the page size where guesses are cut off. Under `relevance` the guesses come closest first, then by plays and `id`; a column sort orders them as it does the other families.
- **Places.** On the first page guesses take the places the one-song matches leave, less those kept for alias and song matches. Later pages hold the remaining names, one-song matches, guesses, aliases and other song matches, in that order.
- **The later steps do not run more often.** Compilation track credits and LML run, as before, only when no name or track matches. A query with neither runs the whole chain, the guess first.

The guess is part of the matcher's page statement, and is read there only when a track matches and no record is on levels 1 to 3. A search that such a record matches does not run it, and the merge holds no more than one page of guesses however many songs match. The statement the guess adds reads the record ids and their rank alone, and must pick what the closest-spelling step picks on its own, in its order.

## Accents on the shared matcher

With `CATALOG_SHARED_MATCHER_ENABLED` on, a name is found by whichever spelling is typed and whichever is filed (WXYC/Backend-Service#3931). This is a rule about which records match, so it holds for every term the matcher reads.

<!-- @rule id=catalog-shared-matcher-accents enforced-by=tests/integration/library-query-shared-matcher-name-accents.spec.js added=2026-12-27 -->

- **Accents are ignored in names, typed or filed.** Artist name, album title, label, alternate artist name, track titles and credits are compared with accents folded (`foldedText`, `shared/database/src/fold-text.ts`), for bare words, field terms, quoted terms and the terms under `NOT` alike. The typed spelling also matches everything it would without the fold. Under `relevance` the order is the one punctuation already has: a name equal to the typed text comes first, then a name equal once accents, punctuation and spaces are ignored, then the rest.

Alias variants are compared as filed, and only one direction is covered (WXYC/Backend-Service#3936).

<!-- @rule id=catalog-shared-matcher-accented-variant enforced-by=tests/integration/library-query-shared-matcher-name-accents.spec.js added=2026-12-27 -->

- **An accented query is exactly a variant filed plain.** A variant matches as a whole value when it equals the text as typed or its fold, so `Hüsker Dü` finds the variant `Husker Du`, ranks its artist as it does for that spelling, and reports it in `matched_via_alias`. When the variant equal to the text as typed is filed too and matches, it is the one reported (a decomposed query counts its composed form as typed). A variant filed with an accent is not found by the plain spelling: that needs the stored side folded. Similarity still compares the text as typed.

What the closest-spelling and other fallbacks compare is unchanged too. A search that accents alone had kept from a name now answers with the name and does not reach them.

Names are stored as filed. The typed word is folded in the query, which reaches every name filed in ASCII. A record filed with any other character is also compared folded on its own side; no index or column marks these, so the matcher reads their ids and folded names once and keeps them until the catalog watermark is written again (`library-accented-records.service.ts`).

## The mechanic: quoting already retires it — do not strip, and do not sanitize

Retiring `-` needs **no new code**, and both obvious implementations are wrong. What actually kills the operator is the builder quoting every token: `to_tsquery` then never sees a bare `-` in operator position, and when it re-lexes the quoted token it discards a leading `-` as a blank (`ts_debug('simple','-transient')` → `blank '-'` + `asciiword transient`). That is the same discard described above, and it is why #2709 produced a _required_ term instead of a preserved `!`. The operator is dead by construction.

**Do not add `-` to the sanitizer's metacharacter class.** The metacharacter class is what the sanitizer uses to _split_ input into tokens — a character in that class is replaced with a space, so it becomes a token separator rather than being deleted in place. No such sanitizer exists on `main` today: the tier still calls `websearch_to_tsquery` directly, and the builder is introduced by WXYC/Backend-Service#670. In that builder the class is `&`, `|`, `!`, `(`, `)`, `<`, `>`, `:`, `*` and `\` — ten characters, and note that `"` is **not** among them, which is exactly why #2709 lost quoted-phrase adjacency rather than raising on it. **This ADR requires #670 to add `"` to that class**, which is a new obligation rather than a description of existing code; the reason is in the Consequences — the backslash included because a trailing `\` inside a quoted lexeme escapes its own closing quote and raises `42601` — so none of them can reach `to_tsquery` as a live operator. Adding `-` there would split on every hyphen, including interior ones. Interior hyphens are lexeme content, not punctuation to strip: `Chuquimamani-Condori` lexes under the `simple` config to the compound plus its two parts, which is exactly the shape migration `0178` (WXYC/Backend-Service#2714) bought a position gap in `library.search_doc` to protect — a hyphenated token produces a within-field adjacency chain that has to keep matching. Splitting on every `-` globally would destroy that compound before it ever reached the tsvector predicate, breaking the name the position-gap work exists to keep matching.

**Do not strip a leading `-` either.** It reads like the careful thing to do and it is measurably worse than doing nothing. For every token whose second character is a letter the strip is a pure no-op, because the lexer has already discarded the `-`. Measured on PG 18.6:

```sql-claim
to_tsquery('simple', $$'-transient':*$$)       ->  'transient':*          -- identical to 'transient':*
to_tsquery('simple', $$'--foo':*$$)            ->  'foo':*                -- identical to 'foo':*
to_tsquery('simple', $$'-zoviet-france':*$$)   ->  'zoviet-france':* <-> 'zoviet':* <-> 'france':*
```

The strip changes the emitted query in exactly one class — a `-` followed by a **digit**, which the `simple` parser lexes as a signed `int` that keeps its sign — and there it breaks matching that works today:

```sql-claim
to_tsquery('simple', $$'-3d':*$$)                                               ->  '-3':* <-> 'd':*
to_tsvector('simple', 'Minus 5 -3d World') @@ to_tsquery('simple', $$'-3d':*$$)  ->  true
to_tsquery('simple', $$'3d':*$$)                                                ->  '3d':*
to_tsvector('simple', 'Minus 5 -3d World') @@ to_tsquery('simple', $$'3d':*$$)   ->  false   -- same document
```

So a strip does nothing in the case it was written for and silently drops results in the only case it touches. The builder should leave the token alone.

## Consequences

- `stereolab -transient` and `stereolab transient` now search identically: both are two AND'd search tokens. There is no way to exclude a term on this surface after this ADR, by design — reintroducing exclusion is a future decision, not an oversight, and would need its own ADR given the #2709 inversion history.
- `cat or power` is three AND'd tokens, not a disjunction. A DJ who types `or` expecting "either" gets a narrower, not broader, result set — same posture as any other stray word.

<!-- @rule id=catalog-tsquery-strip-doublequote enforced-by=tests/integration/library.search-prefix-tsvector.spec.js added=2026-09-28 incidents=#2709 -->

- `"cat power"` and `cat power` now search identically on `GET /library`. Quote characters are inert **because the sanitizer strips them**, not on their own: an unstripped interior `"` survives into the quoted lexeme and the lexer treats it as a separator, so `'cat"power':*` emits `'cat':* <-> 'power':*` — an adjacency, not an AND. Measured: `to_tsvector('simple','Cat Great Power')` matches `'cat':* & 'power':*` but **not** `'cat"power':*`. Stripping `"` is therefore part of this contract, not housekeeping. This says nothing about `/library/query`'s whole-value posture, which is untouched by this ADR.
- The builder in WXYC/Backend-Service#670 is written against this contract from the start rather than inventing one at implementation time — the failure mode this ADR exists to close.

<!-- @rule id=catalog-tsquery-never-strip-leading-hyphen enforced-by=tests/integration/library.search-prefix-tsvector.spec.js added=2026-09-28 incidents=#2709 -->

- This contract has no enforcement point until that builder lands, and its tests are where it must be pinned. The load-bearing test is the one that fails when an interior `-` is split — `Chuquimamani-Condori` must still match every prefix of itself. A test asserting that a leading `-` is _removed from the emitted string_ would be actively harmful: it would certify the signed-integer regression above. Assert on match behaviour, not on the emitted query text.
- The two removals need their own pins, since they are live advertised behaviour and nothing currently guards them: one asserting that `cat or power` does **not** return the union of `cat` and `power` — note it does not return the same rows as `cat power` either: `or` becomes an ordinary required token, so the query narrows to nothing on a catalog with no literal "or" (measured: `cat power` → 2 rows, `cat or power` → 0). Assert the absence of the union, not equality. And one asserting `"cat power"` returns the same rows as `cat power` (no phrase), which does hold exactly. Without these, the ADR repairs the "no specified contract" half of its own diagnosis and leaves the "no test" half exactly as it found it.
- `docs/catalog-search/README.md` gets a pointer to this ADR; the prose describing the builder itself belongs to #670, not here.

## Appendix: the prose claims, executable

The three blocks above are `sql-claim` blocks, which `tests/integration/doc-sql-claims.spec.js` runs against Postgres on every integration run (grammar: `tests/utils/sql-claims.js`). Every measured claim made in prose elsewhere in this ADR that a single scalar expression can settle is restated here in the same form, so that none of them depends on a reviewer choosing to re-run it. Three kinds cannot be, and stay prose: the row counts measured against the catalog (they need table data), the `ts_debug` token listing (it returns a set), and the `42601` a trailing backslash raises (the grammar asserts values, not errors). The prose above is the argument; this block is only the evidence.

```sql-claim
-- Context: how websearch_to_tsquery reads the dj-site "Search tips". Quotes and OR are live operators; AND, NOT and * are not.
websearch_to_tsquery('simple', '"cat power"')         ->  'cat' <-> 'power'
websearch_to_tsquery('simple', 'cat OR power')        ->  'cat' | 'power'
websearch_to_tsquery('simple', 'cat or power')        ->  'cat' | 'power'   -- a bare lower-case `or` disjoins too
websearch_to_tsquery('simple', 'a AND b')             ->  'a' & 'and' & 'b'
websearch_to_tsquery('simple', 'rolling NOT stones')  ->  'rolling' & 'not' & 'stones'
websearch_to_tsquery('simple', 'elect*')              ->  'elect'
-- Context: the #2709 inversion of `stereolab -transient`, from excluded to required.
websearch_to_tsquery('simple', 'stereolab -transient')    ->  'stereolab' & !'transient'
to_tsquery('simple', $$'stereolab':* & '-transient':*$$)  ->  'stereolab':* & 'transient':*
-- Scope: `-a` is an exclusion under websearch_to_tsquery (the flowsheet side of that divergence is an endpoint behaviour, so it stays prose).
websearch_to_tsquery('simple', '-a')  ->  !'a'
-- Decision: an interior hyphen lexes to the compound plus its two parts.
to_tsvector('simple', 'Chuquimamani-Condori')  ->  'chuquimamani':2 'chuquimamani-condori':1 'condori':3
-- Consequences: an unstripped interior `"` is a separator, so it builds an adjacency rather than an AND.
to_tsquery('simple', $$'cat"power':*$$)                                                    ->  'cat':* <-> 'power':*
to_tsvector('simple', 'Cat Great Power') @@ to_tsquery('simple', $$'cat':* & 'power':*$$)  ->  true
to_tsvector('simple', 'Cat Great Power') @@ to_tsquery('simple', $$'cat"power':*$$)        ->  false
```
