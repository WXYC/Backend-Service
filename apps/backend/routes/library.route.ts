import { requirePermissions } from '@wxyc/authentication';
import { Router } from 'express';
import * as libraryController from '../controllers/library.controller.js';
import * as requestLineController from '../controllers/requestLine.controller.js';
import { trackActivity } from '../middleware/trackActivity.js';
import { conditionalGet } from '../middleware/conditionalGet.js';
import { getCatalogLastModifiedAt } from '../services/library.service.js';

export const library_route = Router();

// -----------------------------------------------------------------------
// Three library-search variants (BS#980)
// -----------------------------------------------------------------------
//
// This router mounts three GET endpoints that all search the catalog but
// serve different callers with different auth, query shapes, and response
// shapes. Read the docstring on each handler before adding a fourth or
// changing one of these three:
//
//   - `GET /search` -> `requestLineController.searchLibraryEndpoint`. Public
//     (any JWT, no `catalog:*` permission) — backs the request-line flow.
//     Free-text `query` and/or `artist`/`title`; returns a `{ success,
//     results, total, query }` envelope.
//   - `GET /` -> `libraryController.searchForAlbum`. `catalog:read` —
//     backs dj-site's "classic" experience catalog search (plus the
//     streaming-only "Browse Exclusive Albums" view). `artist_name` /
//     `album_title` / `on_streaming`; returns a bare result array.
//   - `GET /query` -> `libraryController.searchLibraryQueryEndpoint`.
//     `catalog:read` — backs dj-site's "modern" experience query-builder
//     panel (Catalog Track Search project, WXYC/projects/30), client-gated
//     there by `NEXT_PUBLIC_CATALOG_TRACK_SEARCH_UI_ENABLED`. Field-scoped
//     `q` syntax (`artist:`, `album:`, `label:`) plus sort/filter/offset
//     pagination; returns a `{ results, total, page, totalPages }` page.
//
// All three ultimately share the same tsvector + trigram + CTA/LML fallback
// cascade for plain-text queries (`searchLibraryBothMode` /
// `library-search.service.ts`'s cascade gate) — they differ in how a caller
// reaches that cascade and how the result is shaped on the wire, not in the
// underlying catalog data. While `CATALOG_SHARED_MATCHER_ENABLED` is on, `GET /`
// with one text in both fields and `GET /query` run the shared matcher instead,
// and `GET /search` keeps the cascade above. As of this writing all three are live production
// surfaces for distinct callers; none is a deprecated shim.
//
// `GET /search-examples` is not a fourth search: it answers with example queries for the
// panel beside `GET /query`, taken from recent plays and checked through the same search.

// Public library search endpoint (for request line feature)
// Requires JWT auth but no specific role/permissions
library_route.get('/search', requirePermissions({}), trackActivity, requestLineController.searchLibraryEndpoint);

library_route.get('/', requirePermissions({ catalog: ['read'] }), libraryController.searchForAlbum);

library_route.get('/query', requirePermissions({ catalog: ['read'] }), libraryController.searchLibraryQueryEndpoint);

library_route.get(
  '/search-examples',
  requirePermissions({ catalog: ['read'] }),
  libraryController.getLibrarySearchExamples
);

// Catalog bulk export (BS#1468 / Epic F, parent #1466). `conditionalGet` gates
// `304` on the library_watermark so a client that has cloned the catalog
// re-pulls only when it changes (~daily). Same `catalog:read` auth as the other
// catalog reads.
library_route.get(
  '/catalog',
  requirePermissions({ catalog: ['read'] }),
  conditionalGet(getCatalogLastModifiedAt),
  libraryController.exportCatalog
);

// CTA sibling of the catalog export (BS#1965): compilation_track_artist rows for
// the Backend-sourced library.db producer (discogs-etl#351). Same `catalog:read`
// auth, same `library_watermark` conditional-GET.
//
// REGISTRATION ORDER IS LOAD-BEARING — keep this next to the '/catalog' literal
// above, ahead of the '/:id' routes. The competing route is not '/catalog' (two
// distinct literals never shadow each other, in any order); it is the TEMPLATED
// GET '/:id/compilation-tracks' further down, which matches this same URL with
// id === 'catalog'. Registered after it, Express hands this request to that
// handler, `Number('catalog')` is NaN, and the producer gets a 4xx/5xx — with no
// auth-layer signal to distinguish it, since both routes carry the identical
// catalog:['read'] permission. The integration spec's 200 from this path is what
// proves the ordering holds.
library_route.get(
  '/catalog/compilation-tracks',
  requirePermissions({ catalog: ['read'] }),
  conditionalGet(getCatalogLastModifiedAt),
  libraryController.exportCompilationTracks
);

// BMI played-works export (BS#1500 — tubafrenzy `recentBMI` successor). Gated
// to MD/SM via `catalog:['write']` (DJs/members lack it), which is exactly the
// librarian/MD submission audience with no new permission minted. Keyed on a
// real `?from=&to=` date range. Output *format* + artist-proxy default are
// finalized in #1507; the range/filter/coverage contract lands here.
library_route.get(
  '/bmi-performance-list',
  requirePermissions({ catalog: ['write'] }),
  libraryController.exportBmiPerformanceList
);

// BS#2561 (F2a): the catalog-delete archive `DELETE /library/:id` writes to
// `catalog_delete_snapshot`. `catalog: ['write']` matches the delete itself —
// the archive holds deleted-card contents plus the deleter's identity, audit
// data per `library_delete_denylist`'s docstring, not a DJ-facing read.
//
// A bare literal, mounted like `/catalog` and `/bmi-performance-list` above.
// It does NOT need the registration-order treatment those routes' neighbors
// carry: this router registers no `GET '/:id'` at all (only `patch` and
// `delete` on `/:id`, further down), and Express matches method as well as
// path, so there is no templated GET for a literal `/deleted` to collide
// with. That would change if a `GET '/:id'` is ever added to this router.
library_route.get('/deleted', requirePermissions({ catalog: ['write'] }), libraryController.listDeletedArchive);

// BS#2585 (F2b): the write half of the archive above — replay one captured
// batch back into the catalog. Same `catalog: ['write']` bar as the listing and
// as the `DELETE /library/:id` that wrote the row.
//
// Registered next to its sibling for locality, not for precedence: at three
// segments with a literal head and a literal tail it cannot be shadowed by, nor
// shadow, any route this router declares (the only templated POST that shares a
// head is `POST '/:id/compilation-tracks'`, which is two segments). The
// registration-order trap documented above `/catalog/compilation-tracks` does
// not apply here; it would if a `POST '/:a/:b/:c'` were ever added.
library_route.post(
  '/deleted/:batchId/restore',
  requirePermissions({ catalog: ['write'] }),
  libraryController.restoreDeletedBatch
);

// The two legacy cross-reference listings — successors to `/wxycdb`'s
// `xrefsToLibraryCodes.jsp` and `xrefsToLibraryReleases.jsp`. Read-only: both
// sets are frozen (artist codes) or dropped (releases) by WXYC/wiki#89's
// decision D5, so no write sibling belongs on this router.
//
// `catalog: ['write']` on a READ, deliberately, and for the same reason
// `/bmi-performance-list` above carries it: `mainmenu.jsp:32-38` wraps both of
// these links in `<c:if test="${user.hasAdminAccess()}">`, unlike Missing
// Releases and the rotation links right below them, which sit outside it. That
// flag is tubafrenzy's librarian/MD tier, and `catalog: ['write']` is the
// grant that selects musicDirector + stationManager here — the same pair —
// without minting a statement key. `catalog: ['read']` would hand every DJ and
// `member` a screen the legacy system gated; a new `catalog: ['admin']`-style
// key would have to be decided for all four roles (auth.roles.ts) to express a
// tier that already exists. `/artists/search` and `/artists/peek-code` set the
// same precedent for an admin-gated read.
//
// Two honest caveats on that argument. First, `hasAdminAccess()` does NOT
// partition tubafrenzy's admin menu the way "everything in that block is
// MD-gated here" implies. The `<c:if>` holds FOUR links, and the two that are
// not these already have BS read successors at `catalog: ['read']`: "Add, Edit,
// & Delete Artists & Releases" → `GET /library/artists/:id`,
// `/artists/:id/releases`, `/artists/by-code`; "Manage Labels" → `GET /labels`,
// `/labels/info`, `/labels/search` (only the label POST is at `write`). So the
// inference from that block supports two of its four links, and for the other
// two this repo has already decided the opposite way.
// Second, `auth.roles.ts` says three separate times that borrowing a permission
// key because it "happens to select the right roles today" is the thing not to
// do, and that is exactly the move here. The tier stays anyway: the shipped
// dj-site consumer independently gates these screens on
// `requireRole(session, Authorization.MD)`, the two existing `catalog: ['write']`
// reads set the precedent, and of the two alternatives one widens access the
// legacy system withheld while the other mints a four-role statement key to name
// a tier that already exists. If a third admin-gated read arrives, that is the
// signal to mint the key rather than to borrow again.
//
// Two literal segments, so neither collides with the templated
// `/:id/compilation-tracks` GET further down (different second segment) — but
// they are registered here, ahead of every templated route on this router,
// rather than relying on that.
library_route.get(
  '/crossreferences/artists',
  requirePermissions({ catalog: ['write'] }),
  libraryController.listArtistCrossReferences
);

library_route.get(
  '/crossreferences/releases',
  requirePermissions({ catalog: ['write'] }),
  libraryController.listReleaseCrossReferences
);

library_route.post('/', requirePermissions({ catalog: ['write'] }), libraryController.addAlbum);

// BS#2474: the transactional artist+release+rotation composite. A literal
// segment, so it carries none of the `/:id` ordering hazards documented
// throughout this file — `/:id` only ever registers PATCH/DELETE handlers,
// never POST, so this route can't be shadowed regardless of placement.
library_route.post('/filings', requirePermissions({ catalog: ['write'] }), libraryController.createLibraryFiling);

// Discogs autopopulate: resolve a pasted Discogs release URL (or bare id) to
// the add-to-rotation bench's prefill fields via LML. `catalog: ['read']`
// matches the sibling catalog reads on this router. Two literal segments, so
// it carries none of the `/:id` ordering hazards documented throughout this
// file — no templated route on this router shares both segments.
library_route.get(
  '/releases/discogs-prefill',
  requirePermissions({ catalog: ['read'] }),
  libraryController.getDiscogsReleasePrefill
);

library_route.get('/rotation', requirePermissions({ catalog: ['read'] }), libraryController.getRotation);

// BS#2109: the cataloging-backlog queue. REGISTRATION ORDER IS LOAD-BEARING —
// keep this literal ahead of the templated `/rotation/:id` routes below (the
// same '/catalog' vs '/:id/compilation-tracks' trap documented above).
//
// Both of those templated routes now exist: WXYC/Backend-Service#2113's
// `PATCH /rotation/:id` and WXYC/Backend-Service#2410's `GET /rotation/:id`.
// The GET is the one that can actually shadow this line. Express falls
// through a Layer whose Route does not handle the request method, so the
// PATCH never could — but the #2410 GET matches this path's method AND its
// segment count, which makes it a genuine same-method hazard rather than a
// hypothetical one. It is the SECOND such family on this router, not the
// first: `GET /artists/:id` has shared method and segment count with the
// literals `GET /artists/search`, `GET /artists/peek-code` and
// `GET /artists/by-code` since WXYC/Backend-Service#2156, and the comment
// above that registration says so. Pinned by
// `tests/unit/routes/library-rotation-uncatalogued.route.test.ts` (which now
// fails if the parameterized GET goes missing as well as if it is registered
// ahead of this line) and by
// `tests/unit/routes/library-rotation-route-order.route.test.ts`, whose
// ordering assertions run over both families.
library_route.get(
  '/rotation/uncatalogued',
  requirePermissions({ catalog: ['read'] }),
  libraryController.getUncataloguedRotation
);

library_route.post('/rotation', requirePermissions({ catalog: ['write'] }), libraryController.addRotation);

library_route.patch('/rotation', requirePermissions({ catalog: ['write'] }), libraryController.killRotation);

library_route.get(
  '/rotation/:rotation_id/tracks',
  requirePermissions({ catalog: ['read'] }),
  libraryController.getRotationTracks
);

// BS#2109: links an uncatalogued rotation row to a library release (the
// "Import to Library" step). Two-segment route, so it does not collide with
// `/rotation/uncatalogued` (one segment) or with `/rotation/:id`.
library_route.patch(
  '/rotation/:rotation_id/link',
  requirePermissions({ catalog: ['write'] }),
  libraryController.linkRotationToAlbum
);

// BS#2472 (WXYC/dj-site#1480 Rotation Admin): card lifecycle CRUD. The GET
// and POST literal `/rotation/cards` share the same trap as
// `/rotation/uncatalogued` above — they MUST be registered ahead of the
// templated `GET /rotation/:id` and `PATCH /rotation/:id` below, or Express
// hands "cards" to `:id`. Pinned by `library-rotation-route-order.route.test.ts`.
// `/rotation/cards/:id` (PATCH, DELETE) is a two-segment path, so it carries
// no ordering hazard against `/rotation/:id` (one segment) — registered here
// only to keep the card endpoints together.
library_route.get('/rotation/cards', requirePermissions({ catalog: ['read'] }), libraryController.getRotationCards);

library_route.post('/rotation/cards', requirePermissions({ catalog: ['write'] }), libraryController.addRotationCard);

library_route.patch(
  '/rotation/cards/:id',
  requirePermissions({ catalog: ['write'] }),
  libraryController.renameRotationCard
);

library_route.delete(
  '/rotation/cards/:id',
  requirePermissions({ catalog: ['write'] }),
  libraryController.deleteRotationCard
);

// Station-wide rotation thresholds (one record, not per-user). The literal `/rotation/thresholds` shares method and
// segment count with BOTH templated registrations below, `GET /rotation/:id` and `PATCH /rotation/:id`, so both
// methods MUST be registered ahead of them or Express hands "thresholds" to `:id`. Pinned by
// `library-rotation-route-order.route.test.ts`.
library_route.get(
  '/rotation/thresholds',
  requirePermissions({ catalog: ['read'] }),
  libraryController.getRotationThresholds
);

library_route.patch(
  '/rotation/thresholds',
  requirePermissions({ catalog: ['write'] }),
  libraryController.updateRotationThresholds
);

// BS#2410: the single-row rotation read, for dj-site#1161's Import to Library
// screen and its pre-submit staleness check. `catalog: ['read']`, matching
// `GET /rotation` and `GET /rotation/uncatalogued` rather than the PATCH that
// shares its path.
//
// Registered after every literal `/rotation/*` route above, and for this
// registration that ordering is load-bearing rather than defensive: it shares
// both method and segment count with three literals now (`GET /rotation/uncatalogued`,
// `GET /rotation/cards`, `GET /rotation/thresholds`), so ahead of any of them it
// would capture the literal segment as an id. It is the second such family on this router — `GET
// /artists/:id` below is the first, standing in the same relation to `GET
// /artists/search`, `GET /artists/peek-code` and `GET /artists/by-code`.
library_route.get('/rotation/:id', requirePermissions({ catalog: ['read'] }), libraryController.getRotationRow);

// BS#2113: field-level rotation edit. Registered after every literal
// `/rotation/*` route above so `:id` never shadows a more specific path —
// load-bearing now that the literal `PATCH /rotation/thresholds` above shares
// its method and segment count.
library_route.patch('/rotation/:id', requirePermissions({ catalog: ['write'] }), libraryController.updateRotation);

library_route.post('/artists', requirePermissions({ catalog: ['write'] }), libraryController.addArtist);

// BS#2643: re-file an artist's call number within one genre. Three path segments, so it shares method and segment
// count with no `/artists/:id` route and needs no ordering care (same argument as `/artists/:id/next-release-number`).
library_route.post('/artists/:id/refile', requirePermissions({ catalog: ['write'] }), libraryController.refileArtist);

library_route.get(
  '/artists/search',
  requirePermissions({ catalog: ['write'] }),
  libraryController.searchArtistsInGenre
);

library_route.get('/artists/peek-code', requirePermissions({ catalog: ['write'] }), libraryController.peekArtistNumber);

// BS#2149: resolves a fully-specified code (genre_id + code_letters +
// code_number) to the artists that own it -- the /wxycdb "find" half of the JSP
// code-lookup flow that `peek-code` (a "next free number" create helper)
// cannot answer. Answers a list because the code triple is not unique; see
// `getArtistsByCode`.
//
// `catalog: ['read']`, NOT `catalog: ['write']` like the two create-flow
// helpers above (BS#2149 review finding 3). Shelf-code data is already
// DJ-readable on two live endpoints: `GET /library/query` returns
// `code_letters`/`code_number`/`code_artist_number` at `catalog: ['read']`
// (`library-search.service.ts`), and `GET /djs/bin` returns the same at
// `bin: ['read']` (`djs.service.ts`). A DJ needs the call number to pull a
// record, and this route returns strictly LESS than `/library/query` already
// does, so widening it leaks nothing. (An earlier version of this comment
// argued the opposite -- that widening the tier for one of three siblings
// would be an inconsistency. That's now falsified the other way: sibling PR
// #2162 lands `catalog: ['read']` on `GET /artists/:id` and
// `GET /artists/:id/releases`, so `write` here would be the inconsistency.)
// `search` and `peek-code` stay at `catalog: ['write']` -- they back the
// create-artist flow, not a plain lookup.
//
// Registered in this same `/artists/*` block, ahead of where
// WXYC/Backend-Service#2156 adds a parameterized `/artists/:id` route, so
// Express's path matching can't swallow it -- keep it here if that route is
// ever reordered.
library_route.get('/artists/by-code', requirePermissions({ catalog: ['read'] }), libraryController.resolveArtistByCode);

// BS#2156 artist-card routes. REGISTRATION ORDER IS LOAD-BEARING: these are
// the first parameterized `/artists/:id`-style routes on this router, and
// must be registered AFTER every literal `/artists/*` route above (`search`,
// `peek-code`, and WXYC/Backend-Service#2149's future `by-code`) or Express
// hands e.g. `GET /artists/search` to this `:id` handler instead, with
// `Number('search')` becoming NaN -- the same `/catalog` vs
// `/:id/compilation-tracks` trap documented above. `/artists/search` and
// `/artists/peek-code` staying on their own handlers is pinned by the
// integration spec.
//
// BS#2597 widened this response (both the GET and the PATCH 200) to include
// the five artist-delete-refusal dependent counts, and left the tier at
// `catalog: ['read']` -- member and dj -- deliberately, even though three of
// the five counts (`cross_reference_source_count`,
// `cross_reference_target_count`, `library_cross_reference_count`) aggregate
// the same two collections `/crossreferences/artists` and
// `/crossreferences/releases` gate at `catalog: ['write']` above. The two
// tiers are not describing the same thing: those two endpoints hand back
// collection CONTENTS (which artist cross-references to which, under what
// comment), while these three fields hand back CARDINALITY alone -- a member
// learning an artist has two source cross-references learns catalog
// structure, not the rows themselves. The `catalog: ['write']` gate on the
// collections exists to protect their contents, not their counts, and the
// delete control this cardinality feeds (WXYC/Backend-Service#2562) is
// itself `catalog: ['write']`-gated at the DELETE verb -- reading "how many"
// here cannot let a lower-tier caller act on it. If a future field on this
// response ever carries collection contents rather than a count, it needs
// its own tier decision; this one does not generalize to that case.
library_route.get('/artists/:id', requirePermissions({ catalog: ['read'] }), libraryController.getArtistCard);

library_route.patch('/artists/:id', requirePermissions({ catalog: ['write'] }), libraryController.updateArtistCard);

// BS#2562: hard delete, mirroring DELETE /library/:id's gate and taxonomy
// (204 / 409 refused-on-the-merits / 503 retryable / 404). No ordering
// hazard against the GET/PATCH above -- Express matches method as well as
// path, so a DELETE can't be shadowed by either -- registered here only to
// keep every verb on this path together.
library_route.delete('/artists/:id', requirePermissions({ catalog: ['write'] }), libraryController.deleteArtist);

library_route.get(
  '/artists/:id/releases',
  requirePermissions({ catalog: ['read'] }),
  libraryController.getArtistReleases
);

// BS#2502: previews the next release call number `generateAlbumCodeNumber`
// would assign this artist within a given genre (MAX(code_number)+1 for that
// (artist_id, genre_id) shelf, 1 when none), so the classic add-release form
// can prepopulate an editable field. BS#2587 made `genre_id` a REQUIRED query
// parameter -- call numbers are genre-scoped shelves, so a preview that didn't
// ask which shelf could only ever be a guess; there is no genre-blind fallback.
// `catalog: ['write']` matches the `/artists/peek-code` sibling — both back the
// create flow, not a plain lookup. Three literal-plus-templated segments, so it
// carries none of the `/artists/:id` ordering hazards documented above the
// `search`/`peek-code` block: a three-segment request can never be captured by
// the two-segment `/artists/:id` handler or by any one-segment
// `/artists/<literal>` route.
library_route.get(
  '/artists/:id/next-release-number',
  requirePermissions({ catalog: ['write'] }),
  libraryController.peekArtistReleaseNumber
);

library_route.get('/formats', requirePermissions({ catalog: ['read'] }), libraryController.getFormats);

library_route.post('/formats', requirePermissions({ catalog: ['write'] }), libraryController.addFormat);

// BS#1682: genre names are non-sensitive station-wide reference data (same
// tier as /playlists and /concerts), and dj-site#1004's argument-pure SSR
// seed cannot attach a JWT. Public GET; POST stays catalog:write-gated below.
library_route.get('/genres', libraryController.getGenres);

library_route.post('/genres', requirePermissions({ catalog: ['write'] }), libraryController.addGenre);

library_route.get('/info', requirePermissions({ catalog: ['read'] }), libraryController.getAlbum);

library_route.patch('/:id', requirePermissions({ catalog: ['write'] }), libraryController.updateAlbum);

// BS#2592: pre-delete read for the DELETE below — the three disjoint
// flowsheet-play arms a delete would damage, reported separately. Gated
// catalog:read, NOT catalog:write: the DELETE is write-gated because it ACTS,
// while this only counts, and a caller who learns a number still has to clear
// the DELETE's own bar to use it. Same rule as `GET /artists/:id`'s dependent
// counts (BS#2597) — cardinality is read, contents are write. Read is held by
// `member` as well as `dj`, which is acceptable HERE only because these are
// flowsheet plays and `/playlists/recentEntries` already serves those with no
// auth at all; see `getFlowsheetPlayCounts`'s docstring before reusing this
// tier for a pre-delete read over a non-public relation. Two-segment path, so
// it carries none of the bare `/:id` ordering hazards documented throughout
// this file.
library_route.get(
  '/:id/flowsheet-play-counts',
  requirePermissions({ catalog: ['read'] }),
  libraryController.getFlowsheetPlayCounts
);

// BS#2112: hard delete, gated to catalog:write (same bar as updateAlbum/
// addAlbum) — irreversible, so it does not get the lighter catalog:read bar
// missing/found use below.
library_route.delete('/:id', requirePermissions({ catalog: ['write'] }), libraryController.deleteAlbum);

// BS#2491 (definitive-release-links epic): set a release's definitive
// streaming/reference links, replace-wholesale, and reconcile them to LML.
// `catalog: ['write']` — the MD/SM librarian bar, same as updateAlbum and the
// rotation-add urls arm. A two-segment `/:id/urls` path and the only PUT on
// this router, so it carries none of the `/:id` ordering hazards documented
// throughout this file.
library_route.put('/:id/urls', requirePermissions({ catalog: ['write'] }), libraryController.setAlbumUrls);

// Missing/found stack-marking (BS#393): gated to catalog:read rather than
// catalog:write so DJs (who only hold catalog:read per shared/authentication/
// src/auth.roles.ts) can flag a stack missing/found while pulling records.
// This is a status toggle on an existing row, not a catalog write (add/edit/
// delete), so it doesn't need the musicDirector-and-above bar the other PATCH
// /:id (updateAlbum) and POST routes on this router keep.
library_route.patch('/:id/missing', requirePermissions({ catalog: ['read'] }), libraryController.markMissing);

library_route.patch('/:id/found', requirePermissions({ catalog: ['read'] }), libraryController.markFound);

// BS#2865: print a typed review of a release, with no intake item. `reviews: ['manage']` alone (nothing in the
// catalog changes). Two segments with a literal tail: no literal route here shares the shape.
library_route.post('/:id/print', requirePermissions({ reviews: ['manage'] }), libraryController.printReleaseSlip);

// BS#1283 (epic #1280 sub-issue 3): manual counterpart to the daily
// library-discogs-unavailable-recheck cron. Gated to catalog:write (same bar
// as updateAlbum/addAlbum) since it can rewrite rotation.discogs_release_id.
library_route.post(
  '/:id/discogs-recheck',
  requirePermissions({ catalog: ['write'] }),
  libraryController.manualDiscogsRecheck
);

// Compilation-track (CTA) write path — BS#1964 / Phase 3.5 `/wxycdb` cutover
// (contract: wxyc-shared api.yaml v1.28.0, WXYC/wxyc-shared#291). Makes V/A
// per-track artists writable so compilation track search survives the
// tubafrenzy turndown. `{id}` is the serial `library.id` (like the sibling
// `/:id` PATCH/missing/found routes). GET list is `catalog:read` (any DJ);
// the additive POST and the Discogs-suggestions read are `catalog:write` (the
// MD/SM librarian bar, matching addAlbum/updateAlbum). The two-segment
// suggestions GET is registered before the one-segment list GET so it can't be
// shadowed.
library_route.get(
  '/:id/compilation-tracks/discogs-suggestions',
  requirePermissions({ catalog: ['write'] }),
  libraryController.getCompilationTrackDiscogsSuggestions
);

library_route.get(
  '/:id/compilation-tracks',
  requirePermissions({ catalog: ['read'] }),
  libraryController.getCompilationTracks
);

library_route.post(
  '/:id/compilation-tracks',
  requirePermissions({ catalog: ['write'] }),
  libraryController.writeCompilationTracks
);
