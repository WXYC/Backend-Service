import { jest } from '@jest/globals';
import type { Request, Response, NextFunction } from 'express';
import { db } from '@wxyc/database';
import { ReviewRequiredError, RotationNotEligibleError } from '../../../apps/backend/utils/review-gate-basis';

const mockGetAlbumFromDB = jest.fn<() => Promise<Record<string, unknown> | undefined>>();
const mockGetAlbumByLegacyId = jest.fn<() => Promise<Record<string, unknown> | undefined>>();
const mockMarkAlbumMissing = jest.fn<() => Promise<{ id: number } | undefined>>();
const mockMarkAlbumFound = jest.fn<() => Promise<{ id: number } | undefined>>();
const mockFuzzySearchLibrary = jest.fn<() => Promise<unknown[]>>();
const mockEnrichWithArtwork = jest.fn<(results: unknown[]) => Promise<unknown[]>>();
const mockArtistIdFromName = jest.fn<(name: string, genreId: number) => Promise<number>>();
// BS#2563 rename probe: spans every genre the artist is filed in, so it takes
// the artist id instead of a genre id -- see `conflictingArtistIdForRename`.
const mockConflictingArtistIdForRename = jest.fn<(name: string, artistId: number) => Promise<number>>();
const mockGetArtistNameById = jest.fn<(id: number) => Promise<string | null>>();
type ArtistConflictRow = { artist_id: number; artist_name: string; code_letters: string };
const mockGetArtistByCode =
  jest.fn<(codeLetters: string, genreId: number, codeNumber: number) => Promise<ArtistConflictRow | null>>();
const mockGetArtistById = jest.fn<(artistId: number) => Promise<ArtistConflictRow | null>>();
// GET /library/artists/by-code (BS#2149).
const mockGetArtistsByCode =
  jest.fn<(codeLetters: string, genreId: number, codeNumber: number) => Promise<ArtistConflictRow[]>>();
// The same route's number-less browse branch (BS#2489). Its rows carry the
// number each artist holds, which `ArtistConflictRow` does not.
type ArtistBucketRow = ArtistConflictRow & { code_number: number };
const mockBrowseArtistsInCodeBucket =
  jest.fn<
    (codeLetters: string, genreId: number, page: { limit?: number; offset?: number }) => Promise<ArtistBucketRow[]>
  >();
const mockGenreExists = jest.fn<(genreId: number) => Promise<boolean>>();
const mockGenerateArtistNumber = jest.fn<(codeLetters: string, genreId: number) => Promise<number>>();
const mockInsertArtistWithGenreCrossreference =
  jest.fn<(artist: Record<string, unknown>, genreId: number, codeNumber: number) => Promise<Record<string, unknown>>>();
const mockInsertAlbum =
  jest.fn<(album: Record<string, unknown>, basis: unknown, tx?: unknown) => Promise<Record<string, unknown>>>();
const mockGenerateAlbumCodeNumber = jest.fn<(artistId: number, genreId: number) => Promise<number>>();
const mockPeekArtistShelf =
  jest.fn<
    (artistId: number, genreId: number) => Promise<{ next_code_number: number; slots_in_use: Record<string, string[]> }>
  >();
const mockCreateLabel = jest.fn<(label: string) => Promise<{ id: number }>>();
const mockUpdateCanonicalEntity = jest.fn<(id: number, entityId: string, confidence: number) => Promise<unknown>>();
const mockMapLookupToCanonicalEntity = jest.fn<(response: unknown) => { id: string; confidence: number } | null>();
type PickerSourceMock = {
  releaseId: number | null;
  inlineTracklist: Array<{ position: string; title: string; duration: string | null; artists: string[] }> | null;
};
const mockResolveRotationPickerSource = jest.fn<(rotationId: number) => Promise<PickerSourceMock | null>>();
type RotationTrackMock = { position: string; title: string; duration: string | null; artists: string[] };
const mockGetRotationTracksFromRelease = jest.fn<(releaseId: number) => Promise<RotationTrackMock[] | null>>();

// GET /library/rotation, POST /library/rotation, PATCH /library/rotation,
// GET /library/rotation/uncatalogued, PATCH /library/rotation/:id/link (BS#2109).
const mockGetRotationFromDB = jest.fn<() => Promise<unknown[]>>();
const mockAddToRotation =
  jest.fn<(fields: Record<string, unknown>, basis: unknown, urls?: string[]) => Promise<Record<string, unknown>>>();
// BS#2491 release-scoped definitive links.
const mockReconcileLibraryUrlsToLml = jest.fn<(urls: string[]) => Promise<void>>();
const mockSetLibraryUrls = jest.fn<(id: number, urls: string[]) => Promise<Record<string, unknown> | undefined>>();
const mockLibraryRowExists = jest.fn<(id: number) => Promise<boolean>>();
const mockKillRotationInDB = jest.fn<() => Promise<Record<string, unknown> | undefined>>();
const mockGetUncataloguedRotationFromDB = jest.fn<(page?: { limit?: number; offset?: number }) => Promise<unknown[]>>();
// GET /library/rotation/:id (BS#2410).
const mockGetRotationRowFromDB = jest.fn<(id: number) => Promise<Record<string, unknown> | undefined>>();
// `flowsheetRowsLinked` (BS#2410) rides the `linked` variant for logging only;
// the controller projects it onto the active span and keeps it off the wire,
// which the 200 test below pins.
type LinkRotationOutcomeMock =
  | { outcome: 'linked'; rotation: Record<string, unknown>; flowsheetRowsLinked: number }
  | { outcome: 'rotation_not_found' }
  | { outcome: 'already_linked' }
  | { outcome: 'moved' }
  | { outcome: 'album_not_found' };
const mockLinkRotationToAlbum =
  jest.fn<(rotationId: number, albumId: number, tx?: unknown) => Promise<LinkRotationOutcomeMock>>();

// GET/POST/PATCH/DELETE /library/rotation/cards (BS#2472).
type RotationCardMock = { id: number; bin: string; number: number; name: string | null };
const mockListRotationCardsFromDB = jest.fn<() => Promise<Array<RotationCardMock & { active_count: number }>>>();
const mockAddRotationCard = jest.fn<(bin: string, name: string | null | undefined) => Promise<RotationCardMock>>();
const mockRenameRotationCard = jest.fn<(id: number, name: string | null) => Promise<RotationCardMock | undefined>>();
type DeleteRotationCardOutcomeMock =
  | { outcome: 'deleted' }
  | { outcome: 'not_found' }
  | { outcome: 'not_last_in_bin' }
  | { outcome: 'has_active_rows'; activeCount: number };
const mockDeleteRotationCardFromDB = jest.fn<(id: number) => Promise<DeleteRotationCardOutcomeMock>>();

// PATCH /library/:id (updateAlbum) surface.
const mockGetLibraryRowById = jest.fn<(id: number) => Promise<Record<string, unknown> | undefined>>();
const mockUpdateAlbumInDB =
  jest.fn<(id: number, updates: Record<string, unknown>, opts?: unknown) => Promise<{ id: number } | undefined>>();
const mockGetFormatById = jest.fn<(id: number) => Promise<{ id: number; format_name: string } | undefined>>();
const mockArtistExistsInGenre = jest.fn<(artistId: number, genreId: number) => Promise<boolean>>();
const mockAlbumCodeNumberTaken = jest.fn<(artistId: number, code: number, exclude: number) => Promise<boolean>>();
// BS#2587 review finding 1: the genre-move real-slot occupancy guard.
const mockFindLibrarySlotOccupant =
  jest.fn<
    (
      artistId: number,
      genreId: number,
      codeNumber: number,
      codeVolumeLetters: string | null,
      excludeId: number
    ) => Promise<{ id: number } | undefined>
  >();
const mockUpdateOnStreaming = jest.fn<() => Promise<unknown>>();
const mockUpdateArtworkUrl = jest.fn<() => Promise<unknown>>();
const mockGetLabelById = jest.fn<(id: number) => Promise<{ id: number; label_name: string } | undefined>>();
const mockSearchLibrary = jest.fn<() => Promise<{ results: unknown[]; total: number }>>();
const mockSearchLibraryViewRows = jest.fn<() => Promise<unknown[]>>();

// GET/PATCH /library/artists/:id + GET /library/artists/:id/releases (BS#2156).
type ArtistCardMock = {
  artist_id: number;
  artist_name: string;
  alphabetical_name: string;
  genre_id: number;
  code_letters: string;
  code_artist_number: number;
};
const mockGetArtistCardById = jest.fn<(artistId: number) => Promise<ArtistCardMock | null>>();
// POST /library/filings (BS#2474): genre-scoped artist-card resolution.
const mockGetArtistCardByIdInGenre = jest.fn<(artistId: number, genreId: number) => Promise<ArtistCardMock | null>>();
// BS#2597: the delete-refusal + informational counts merged onto the card response.
type ArtistDependentCountsMock = {
  release_count: number;
  cross_reference_source_count: number;
  cross_reference_target_count: number;
  library_cross_reference_count: number;
  compilation_credit_count: number;
};
const mockGetArtistDependentCounts = jest.fn<(artistId: number) => Promise<ArtistDependentCountsMock>>();
const mockUpdateArtistInDB =
  jest.fn<
    (
      artistId: number,
      updates: Record<string, unknown>
    ) => Promise<{ id: number; artist_name: string; alphabetical_name: string } | undefined>
  >();
type ArtistReleaseRowMock = {
  id: number;
  last_modified: Date;
  format_name: string;
  genre_id: number;
  code_letters: string;
  code_artist_number: number;
  code_number: number;
  code_volume_letters: string | null;
  album_title: string;
  alternate_artist_name: string | null;
};
const mockGetReleasesForArtist =
  jest.fn<(artistId: number, page: number, limit: number) => Promise<ArtistReleaseRowMock[]>>();
const mockCountReleasesForArtist = jest.fn<(artistId: number) => Promise<number>>();
// PATCH /library/rotation/:id (updateRotation, BS#2113). The service now
// resolves a compare-and-set outcome (review finding 4) rather than a bare
// row, so the controller can't tell "not found" apart from "linked
// concurrently" by re-reading the row itself.
type UpdateRotationOutcome =
  | { outcome: 'updated'; rotation: Record<string, unknown> }
  | { outcome: 'not_found' }
  | { outcome: 'linked_conflict'; albumId: number };
const mockUpdateRotation = jest.fn<(id: number, updates: Record<string, unknown>) => Promise<UpdateRotationOutcome>>();
const mockIsISODate = jest.fn<(date: string) => boolean>();

// POST /library/:id/discogs-recheck (BS#1283).
const mockRecheckDiscogsAvailability =
  jest.fn<
    (
      id: number,
      artistName: string,
      albumTitle: string
    ) => Promise<
      | { outcome: 'matched'; discogsReleaseId: number; confidence: number }
      | { outcome: 'low_confidence_match'; confidence: number }
      | { outcome: 'no_match' }
    >
  >();

// DELETE /library/:id (BS#2112).
const mockDeleteAlbumFromDB =
  jest.fn<
    (
      id: number,
      actor?: { userId?: string | null; email?: string | null; role?: string | null }
    ) => Promise<{ outcome: 'deleted' } | { outcome: 'not_found' } | { outcome: 'lock_unavailable' }>
  >();

// DELETE /library/artists/:id (BS#2562).
type DeleteArtistOutcomeMock =
  | { outcome: 'deleted' }
  | { outcome: 'not_found' }
  | { outcome: 'lock_unavailable' }
  | { outcome: 'has_releases'; count: number }
  | { outcome: 'has_crossreference_as_source'; count: number }
  | { outcome: 'has_crossreference_as_target'; count: number }
  | { outcome: 'has_library_crossreference'; count: number };
const mockDeleteArtistFromDB =
  jest.fn<
    (
      artistId: number,
      actor?: { userId?: string | null; email?: string | null; role?: string | null }
    ) => Promise<DeleteArtistOutcomeMock>
  >();

jest.mock('../../../apps/backend/services/library.service', () =>
  jest
    .requireActual<typeof import('../../mocks/library-service.mock')>('../../mocks/library-service.mock')
    .createLibraryServiceMock({
      getAlbumFromDB: mockGetAlbumFromDB,
      getAlbumByLegacyId: mockGetAlbumByLegacyId,
      markAlbumMissing: mockMarkAlbumMissing,
      markAlbumFound: mockMarkAlbumFound,
      fuzzySearchLibrary: mockFuzzySearchLibrary,
      enrichWithArtwork: mockEnrichWithArtwork,
      getRotationFromDB: mockGetRotationFromDB,
      addToRotation: mockAddToRotation,
      reconcileLibraryUrlsToLml: mockReconcileLibraryUrlsToLml,
      setLibraryUrls: mockSetLibraryUrls,
      libraryRowExists: mockLibraryRowExists,
      killRotationInDB: mockKillRotationInDB,
      getUncataloguedRotationFromDB: mockGetUncataloguedRotationFromDB,
      getRotationRowFromDB: mockGetRotationRowFromDB,
      linkRotationToAlbum: mockLinkRotationToAlbum,
      insertAlbum: mockInsertAlbum,
      updateArtworkUrl: mockUpdateArtworkUrl,
      updateOnStreaming: mockUpdateOnStreaming,
      updateCanonicalEntity: mockUpdateCanonicalEntity,
      mapLookupToCanonicalEntity: mockMapLookupToCanonicalEntity,
      artistIdFromName: mockArtistIdFromName,
      conflictingArtistIdForRename: mockConflictingArtistIdForRename,
      getArtistNameById: mockGetArtistNameById,
      insertArtistWithGenreCrossreference: mockInsertArtistWithGenreCrossreference,
      getArtistByCode: mockGetArtistByCode,
      getArtistsByCode: mockGetArtistsByCode,
      browseArtistsInCodeBucket: mockBrowseArtistsInCodeBucket,
      genreExists: mockGenreExists,
      getArtistById: mockGetArtistById,
      generateAlbumCodeNumber: mockGenerateAlbumCodeNumber,
      peekArtistShelf: mockPeekArtistShelf,
      generateArtistNumber: mockGenerateArtistNumber,
      getFormatById: mockGetFormatById,
      isISODate: mockIsISODate,
      resolveRotationPickerSource: mockResolveRotationPickerSource,
      getRotationTracksFromRelease: mockGetRotationTracksFromRelease,
      getLibraryRowById: mockGetLibraryRowById,
      updateAlbumInDB: mockUpdateAlbumInDB,
      artistExistsInGenre: mockArtistExistsInGenre,
      albumCodeNumberTaken: mockAlbumCodeNumberTaken,
      findLibrarySlotOccupant: mockFindLibrarySlotOccupant,
      // The controller decides "did the slot change" by comparing keys, so the
      // double has to fold like the real one (`upper(coalesce(letters, ''))`);
      // the bare `jest.fn()` would return undefined for every row and read
      // every edit as unchanged.
      librarySlotKey: (row: {
        artist_id: number;
        genre_id: number;
        code_number: number;
        code_volume_letters: string | null;
      }) => `${row.artist_id}/${row.genre_id}/${row.code_number}/${(row.code_volume_letters ?? '').toUpperCase()}`,
      recheckDiscogsAvailability: mockRecheckDiscogsAvailability,
      deleteAlbumFromDB: mockDeleteAlbumFromDB,
      deleteArtistFromDB: mockDeleteArtistFromDB,
      getArtistCardById: mockGetArtistCardById,
      getArtistCardByIdInGenre: mockGetArtistCardByIdInGenre,
      getArtistDependentCounts: mockGetArtistDependentCounts,
      updateArtistInDB: mockUpdateArtistInDB,
      getReleasesForArtist: mockGetReleasesForArtist,
      countReleasesForArtist: mockCountReleasesForArtist,
      updateRotation: mockUpdateRotation,
      listRotationCardsFromDB: mockListRotationCardsFromDB,
      addRotationCard: mockAddRotationCard,
      renameRotationCard: mockRenameRotationCard,
      deleteRotationCardFromDB: mockDeleteRotationCardFromDB,
    })
);

jest.mock('../../../apps/backend/services/labels.service', () => ({
  createLabel: mockCreateLabel,
  getLabelById: mockGetLabelById,
}));

jest.mock('../../../apps/backend/services/library-search.service', () => ({
  parseEnumQueryList: () => undefined,
  parseRotationBinsQueryList: () => undefined,
  searchLibrary: mockSearchLibrary,
  searchLibraryViewRows: mockSearchLibraryViewRows,
}));

const mockLookupMetadata = jest.fn<() => Promise<unknown>>();
const mockCheckStreamingAvailability = jest.fn<() => Promise<unknown>>();
const mockIsLmlConfigured = jest.fn<() => boolean>().mockReturnValue(false);

jest.mock('@wxyc/lml-client', () => ({
  checkStreamingAvailability: mockCheckStreamingAvailability,
  lookupMetadata: mockLookupMetadata,
  isLmlConfigured: mockIsLmlConfigured,
  envInt: (_name: string, fallback: number) => fallback,
}));

// Backend code paths now route through the LmlLookupCoordinator (BS#885).
// The mock stub mirrors the real coordinator's `requireSearchType` gate
// (BS#1355) so the addAlbum + fireAndForgetCanonicalEntity migrations are
// validated end-to-end.
jest.mock('../../../apps/backend/services/lml/lookup-coordinator', () => ({
  lmlLookupCoordinator: {
    lookup: async (artist: unknown, album: unknown, song: unknown, opts: Record<string, unknown> | undefined) => {
      const response = (await mockLookupMetadata(artist as never, album as never, song as never, opts as never)) as {
        search_type?: string;
      } | null;
      if (response && opts?.requireSearchType && response.search_type !== opts.requireSearchType) {
        return null;
      }
      return response;
    },
  },
}));

// BS#1228: streaming-check partial-error telemetry (PostHog capture). Mirrors the
// `getPostHogClient` mock shape once pinned by
// tests/unit/middleware/legacy/mirror.posthog.test.ts (removed in BS#2403).
const mockPostHogCapture = jest.fn();
const mockGetPostHogClient = jest.fn(() => ({ capture: mockPostHogCapture }));
jest.mock('../../../apps/backend/utils/posthog', () => ({
  getPostHogClient: mockGetPostHogClient,
}));

import {
  markMissing,
  markFound,
  searchForAlbum,
  addAlbum,
  addArtist,
  createLibraryFiling,
  resolveArtistByCode,
  peekArtistNumber,
  getAlbum,
  getRotationTracks,
  updateAlbum,
  setAlbumUrls,
  searchLibraryQueryEndpoint,
  ARTWORK_WARM_MAX_ROWS,
  manualDiscogsRecheck,
  deleteAlbum,
  addRotation,
  getRotation,
  getUncataloguedRotation,
  getRotationRow,
  linkRotationToAlbum,
  pickAddRotationFields,
  getArtistCard,
  updateArtistCard,
  getArtistReleases,
  deleteArtist,
  peekArtistReleaseNumber,
  updateRotation,
  getRotationCards,
  addRotationCard,
  renameRotationCard,
  deleteRotationCard,
} from '../../../apps/backend/controllers/library.controller';
// The service module is mocked above, so this resolves to the factory's
// stand-in class — the same object the controller's instanceof arm sees.
import { RotationCardBinMismatchError } from '../../../apps/backend/services/library.service';
import WxycError from '../../../apps/backend/utils/error';
import { resetConfig as resetSharedMatcherConfig } from '../../../apps/backend/config/catalogSharedMatcher';

function mockResponse(): Response {
  const res = {} as Response;
  res.status = jest.fn().mockReturnValue(res) as unknown as Response['status'];
  res.json = jest.fn().mockReturnValue(res) as unknown as Response['json'];
  res.send = jest.fn().mockReturnValue(res) as unknown as Response['send'];
  // Bodiless 204s in this controller are `res.status(204).end()`, so every
  // handler reaching one needs `end` present on the double — same shape as
  // `flowsheet.controller.test.ts`'s response double.
  res.end = jest.fn().mockReturnValue(res) as unknown as Response['end'];
  return res;
}

const fullAlbum = {
  id: 42,
  code_letters: 'AU',
  code_artist_number: 1,
  code_number: 3,
  artist_name: 'Autechre',
  alphabetical_name: 'Autechre',
  album_title: 'Confield',
  record_label: 'Warp',
  label_id: 10,
  plays: 5,
  add_date: new Date('2024-01-15'),
  last_modified: new Date('2024-03-01'),
  format_name: 'CD',
  genre_name: 'Electronic',
  date_lost: new Date('2026-04-22'),
  date_found: null,
  on_streaming: true,
};

describe('library.controller', () => {
  let next: NextFunction;

  beforeEach(() => {
    next = jest.fn();
  });

  describe('markMissing', () => {
    it('returns 400 for non-numeric id parameter', async () => {
      const req = { params: { id: 'abc' } } as unknown as Request;
      const res = mockResponse();

      await expect(markMissing(req, res, next)).rejects.toThrow('Invalid album ID');
    });

    it('returns 400 for non-positive id parameter', async () => {
      const req = { params: { id: '0' } } as unknown as Request;
      const res = mockResponse();

      await expect(markMissing(req, res, next)).rejects.toThrow('Invalid album ID');
    });

    it('returns 400 for negative id parameter', async () => {
      const req = { params: { id: '-5' } } as unknown as Request;
      const res = mockResponse();

      await expect(markMissing(req, res, next)).rejects.toThrow('Invalid album ID');
    });

    it('returns 404 when album not found', async () => {
      mockMarkAlbumMissing.mockResolvedValue(undefined);
      const req = { params: { id: '999' } } as unknown as Request;
      const res = mockResponse();

      await expect(markMissing(req, res, next)).rejects.toThrow('Album not found');
    });

    it('returns 200 with full album on success', async () => {
      mockMarkAlbumMissing.mockResolvedValue({ id: 42 });
      mockGetAlbumFromDB.mockResolvedValue(fullAlbum);
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await markMissing(req, res, next);

      expect(mockMarkAlbumMissing).toHaveBeenCalledWith(42);
      expect(mockGetAlbumFromDB).toHaveBeenCalledWith(42);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(fullAlbum);
    });
  });

  describe('markFound', () => {
    it('returns 400 for non-numeric id parameter', async () => {
      const req = { params: { id: 'abc' } } as unknown as Request;
      const res = mockResponse();

      await expect(markFound(req, res, next)).rejects.toThrow('Invalid album ID');
    });

    it('returns 400 for non-positive id parameter', async () => {
      const req = { params: { id: '0' } } as unknown as Request;
      const res = mockResponse();

      await expect(markFound(req, res, next)).rejects.toThrow('Invalid album ID');
    });

    it('returns 404 when album not found', async () => {
      mockMarkAlbumFound.mockResolvedValue(undefined);
      const req = { params: { id: '999' } } as unknown as Request;
      const res = mockResponse();

      await expect(markFound(req, res, next)).rejects.toThrow('Album not found');
    });

    it('returns 200 with full album on success', async () => {
      mockMarkAlbumFound.mockResolvedValue({ id: 42 });
      mockGetAlbumFromDB.mockResolvedValue({ ...fullAlbum, date_lost: null, date_found: new Date('2026-04-22') });
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await markFound(req, res, next);

      expect(mockMarkAlbumFound).toHaveBeenCalledWith(42);
      expect(mockGetAlbumFromDB).toHaveBeenCalledWith(42);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: 42, date_found: expect.any(Date) }));
    });
  });

  describe('searchForAlbum', () => {
    describe('which matcher answers', () => {
      const original = process.env.CATALOG_SHARED_MATCHER_ENABLED;
      const setFlag = (value: string | undefined) => {
        if (value === undefined) {
          delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
        } else {
          process.env.CATALOG_SHARED_MATCHER_ENABLED = value;
        }
        resetSharedMatcherConfig();
      };
      const rows = [{ id: 1, artist_name: 'Juana Molina', album_title: 'DOGA', artwork_url: null }];
      const search = async (query: object) => {
        const res = mockResponse();
        await searchForAlbum({ query } as unknown as Request, res, next);
        return res;
      };
      const both = (text: string) => ({ artist_name: text, album_title: text });

      beforeEach(() => {
        jest.clearAllMocks();
        mockFuzzySearchLibrary.mockResolvedValue(rows);
        mockSearchLibraryViewRows.mockResolvedValue(rows);
        mockEnrichWithArtwork.mockResolvedValue([]);
        setFlag('true');
      });
      afterAll(() => setFlag(original));

      it.each([
        ['text alone', both('stereolab'), ['stereolab', undefined, undefined]],
        ['text as typed, with `n`', { ...both(' artist:Cat '), n: '50' }, [' artist:Cat ', 50, undefined]],
        ['punctuation only', both('&'), ['&', undefined, undefined]],
        ['text with on_streaming', { ...both('stereolab'), on_streaming: 'false' }, ['stereolab', undefined, false]],
      ])('sends identical %s to the shared matcher', async (_label, query, args) => {
        const res = await search(query);

        expect(mockSearchLibraryViewRows).toHaveBeenCalledWith(...args);
        expect(mockFuzzySearchLibrary).not.toHaveBeenCalled();
        expect(mockEnrichWithArtwork).toHaveBeenCalledWith(rows);
        expect(res.json).toHaveBeenCalledWith(rows);
      });

      it.each([
        ['differing text', { artist_name: 'Stereolab', album_title: 'Dots and Loops' }],
        ['text differing only in case', { artist_name: 'Stereolab', album_title: 'stereolab' }],
        ['artist_name alone', { artist_name: 'Stereolab' }],
        ['album_title alone', { album_title: 'DOGA' }],
        ['blank text', both('   ')],
        ['empty text', both('')],
        ['on_streaming alone', { on_streaming: 'false' }],
      ])('keeps %s on the old path', async (_label, query) => {
        await search(query);

        expect(mockFuzzySearchLibrary).toHaveBeenCalled();
        expect(mockSearchLibraryViewRows).not.toHaveBeenCalled();
      });

      it.each([undefined, 'false', '1'])('keeps identical text on the old path with the flag %j', async (flag) => {
        setFlag(flag);
        await search(both('stereolab'));

        expect(mockFuzzySearchLibrary).toHaveBeenCalledWith('stereolab', 'stereolab', undefined, undefined);
        expect(mockSearchLibraryViewRows).not.toHaveBeenCalled();
      });
    });

    it('returns local search results without waiting for enrichment to resolve', async () => {
      const searchResults = [{ id: 1, artist_name: 'Autechre', album_title: 'Confield', artwork_url: null }];
      mockFuzzySearchLibrary.mockResolvedValue(searchResults);
      // Enrichment that never resolves — proves the response can't be waiting on it.
      mockEnrichWithArtwork.mockReturnValue(new Promise<unknown[]>(() => undefined));

      const req = { query: { artist_name: 'Autechre' } } as unknown as Request;
      const res = mockResponse();

      const start = Date.now();
      await searchForAlbum(req, res, next);
      const elapsed = Date.now() - start;

      expect(elapsed).toBeLessThan(50);
      expect(mockFuzzySearchLibrary).toHaveBeenCalledWith('Autechre', undefined, undefined, undefined);
      expect(mockEnrichWithArtwork).toHaveBeenCalledWith(searchResults);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(searchResults);
    });

    it('excludes enrichment output from the response even when enrichment resolves immediately', async () => {
      const searchResults = [{ id: 1, artist_name: 'Autechre', album_title: 'Confield', artwork_url: null }];
      const enrichedResults = [
        { id: 1, artist_name: 'Autechre', album_title: 'Confield', artwork_url: 'https://i.discogs.com/confield.jpg' },
      ];
      mockFuzzySearchLibrary.mockResolvedValue(searchResults);
      mockEnrichWithArtwork.mockResolvedValue(enrichedResults);

      const req = { query: { artist_name: 'Autechre' } } as unknown as Request;
      const res = mockResponse();

      await searchForAlbum(req, res, next);

      // Fire-and-forget: enrichment is still triggered (and still writes
      // artwork_url back to the DB for future searches to benefit from), but
      // the response is built synchronously from the raw search rows before
      // the detached promise can settle, so it never reflects enrichedResults.
      expect(mockEnrichWithArtwork).toHaveBeenCalledWith(searchResults);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(searchResults);
    });

    it('returns 400 when no query parameters are supplied', async () => {
      const req = { query: {} } as unknown as Request;
      const res = mockResponse();

      await expect(searchForAlbum(req, res, next)).rejects.toThrow('Missing query parameter');
      expect(mockFuzzySearchLibrary).not.toHaveBeenCalled();
    });

    // BS#3587: `n` arrives as a query-string value. The service must get a
    // real number (or `undefined`, so its own default applies), never "50".
    test.each([
      [undefined, undefined],
      ['', undefined],
      ['50', 50],
      ['1', 1],
      ['100', 100],
    ])('passes n=%j to the service as %j', async (n, expected) => {
      mockFuzzySearchLibrary.mockResolvedValue([]);
      mockEnrichWithArtwork.mockResolvedValue([]);
      const req = { query: { artist_name: 'Autechre', album_title: 'Autechre', n } } as unknown as Request;
      const res = mockResponse();

      await searchForAlbum(req, res, next);

      expect(mockFuzzySearchLibrary).toHaveBeenCalledWith('Autechre', 'Autechre', expected, undefined);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test.each([['abc'], ['0'], ['-3'], ['2.5'], ['7abc'], ['101'], [['1', '2']]])(
      'rejects n=%j with a 400',
      async (n) => {
        const req = { query: { artist_name: 'Autechre', n } } as unknown as Request;
        const res = mockResponse();

        await expect(searchForAlbum(req, res, next)).rejects.toMatchObject({
          message: 'n must be an integer from 1 to 100',
          statusCode: 400,
        });
        expect(mockFuzzySearchLibrary).not.toHaveBeenCalled();
      }
    );

    it('accepts on_streaming=false as a sufficient filter and returns 200', async () => {
      const searchResults = [{ id: 1, artist_name: 'Juana Molina', album_title: 'DOGA', on_streaming: false }];
      mockFuzzySearchLibrary.mockResolvedValue(searchResults);
      mockEnrichWithArtwork.mockResolvedValue(searchResults);

      const req = { query: { on_streaming: 'false' } } as unknown as Request;
      const res = mockResponse();

      await searchForAlbum(req, res, next);

      expect(mockFuzzySearchLibrary).toHaveBeenCalledWith(undefined, undefined, undefined, false);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(searchResults);
    });

    it('accepts on_streaming=true as a sufficient filter and returns 200', async () => {
      const searchResults = [{ id: 2, artist_name: 'Stereolab', album_title: 'Aluminum Tunes', on_streaming: true }];
      mockFuzzySearchLibrary.mockResolvedValue(searchResults);
      mockEnrichWithArtwork.mockResolvedValue(searchResults);

      const req = { query: { on_streaming: 'true' } } as unknown as Request;
      const res = mockResponse();

      await searchForAlbum(req, res, next);

      expect(mockFuzzySearchLibrary).toHaveBeenCalledWith(undefined, undefined, undefined, true);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(searchResults);
    });

    it('does not propagate enrichment errors as request failures', async () => {
      const searchResults = [{ id: 1, artist_name: 'Autechre', album_title: 'Confield', artwork_url: null }];
      mockFuzzySearchLibrary.mockResolvedValue(searchResults);
      const enrichError = new Error('enrichment failed');
      // Rejects on the next microtask — well after the handler has already
      // sent the response, since enrichment is detached and never awaited.
      mockEnrichWithArtwork.mockReturnValue(Promise.reject(enrichError));

      const req = { query: { artist_name: 'Autechre' } } as unknown as Request;
      const res = mockResponse();

      await expect(searchForAlbum(req, res, next)).resolves.toBeUndefined();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(searchResults);
      // Give the detached rejection time to settle into the controller's
      // `.catch` so the assertion above isn't subject to a process-level
      // unhandledRejection surfacing after this test completes.
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  });

  describe('addAlbum', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      mockGenerateAlbumCodeNumber.mockResolvedValue(1);
      mockCreateLabel.mockResolvedValue({ id: 99 });
      mockInsertAlbum.mockImplementation((album) => Promise.resolve({ id: 1, ...album }));
    });

    describe('album_artist (BS#2004)', () => {
      const bodyWith = (album_artist: unknown) =>
        ({
          body: { album_title: 'DJ-Kicks', artist_id: 42, label: 'Sonamos', genre_id: 11, format_id: 1, album_artist },
        }) as unknown as Request;

      it.each([
        ['passes a credited album artist through to the insert', 'Kruder & Dorfmeister', 'Kruder & Dorfmeister'],
        ['trims surrounding whitespace', '  Kruder & Dorfmeister  ', 'Kruder & Dorfmeister'],
        ['stores an explicit null as null', null, null],
        ['stores an empty string as null', '', null],
      ])('%s', async (_label, album_artist, expected) => {
        mockGetArtistNameById.mockResolvedValue('Juana Molina');
        const res = mockResponse();

        await addAlbum(bodyWith(album_artist), res, next);

        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ album_artist: expected }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
        expect(res.status).toHaveBeenCalledWith(201);
      });

      it('leaves album_artist undefined when omitted, so the column default applies', async () => {
        mockGetArtistNameById.mockResolvedValue('Juana Molina');
        const req = {
          body: { album_title: 'DOGA', artist_id: 42, label: 'Sonamos', genre_id: 11, format_id: 1 },
        } as unknown as Request;
        const res = mockResponse();

        await addAlbum(req, res, next);

        expect(mockInsertAlbum.mock.calls[0][0].album_artist).toBeUndefined();
      });

      it.each([
        [
          'rejects an over-length album_artist (>128 chars)',
          'a'.repeat(129),
          'album_artist must be 128 characters or fewer',
        ],
        ['rejects a non-string album_artist', 42, 'album_artist must be a string or null'],
      ])('%s', async (_label, album_artist, message) => {
        mockGetArtistNameById.mockResolvedValue('Juana Molina');
        const res = mockResponse();

        await expect(addAlbum(bodyWith(album_artist), res, next)).rejects.toThrow(message);
        expect(mockInsertAlbum).not.toHaveBeenCalled();
      });
    });

    // BS#2844: the create text is bounded at 128 code points, like PATCH.
    describe('album_title, label and alternate_artist_name bounds (BS#2844)', () => {
      const astral = (n: number) => '\u{1F600}'.repeat(n);
      const req = (fields: Record<string, unknown>) =>
        ({
          body: { album_title: 'DOGA', artist_id: 42, label: 'Sonamos', genre_id: 11, format_id: 1, ...fields },
        }) as unknown as Request;

      beforeEach(() => {
        mockGetArtistNameById.mockResolvedValue('Juana Molina');
      });

      it.each(['album_title', 'label', 'alternate_artist_name'])('%s: accepts 128 code points', async (field) => {
        const res = mockResponse();

        await addAlbum(req({ [field]: astral(128) }), res, next);

        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ [field]: astral(128) }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
        expect(res.status).toHaveBeenCalledWith(201);
      });

      it.each(['album_title', 'label', 'alternate_artist_name'])(
        '%s: refuses 129 code points with a 400 and writes nothing',
        async (field) => {
          await expect(addAlbum(req({ [field]: astral(129) }), mockResponse(), next)).rejects.toMatchObject({
            statusCode: 400,
            message: `${field} must be 128 characters or fewer`,
          });

          expect(mockCreateLabel).not.toHaveBeenCalled();
          expect(mockInsertAlbum).not.toHaveBeenCalled();
        }
      );

      it.each(['album_title', 'label'])('%s: trims a value padded past 128 that fits once trimmed', async (field) => {
        await addAlbum(req({ [field]: `  ${astral(128)}  ` }), mockResponse(), next);

        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ [field]: astral(128) }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
      });

      it('stores a blank alternate_artist_name as null', async () => {
        await addAlbum(req({ alternate_artist_name: '   ' }), mockResponse(), next);

        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ alternate_artist_name: null }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
      });
    });

    it('writes the canonical artist_name from the artists table when artist_id is supplied', async () => {
      mockGetArtistNameById.mockResolvedValue('Juana Molina');

      const req = {
        body: {
          album_title: 'DOGA',
          artist_id: 42,
          label: 'Sonamos',
          genre_id: 11,
          format_id: 1,
        },
      } as unknown as Request;
      const res = mockResponse();

      await addAlbum(req, res, next);

      expect(mockGetArtistNameById).toHaveBeenCalledWith(42);
      expect(mockInsertAlbum).toHaveBeenCalledWith(
        expect.objectContaining({ artist_id: 42, artist_name: 'Juana Molina' }),
        { kind: 'pre_cutover' },
        expect.anything()
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('resolves the canonical artist_name even when the request body provides one', async () => {
      mockArtistIdFromName.mockResolvedValue(7);
      mockGetArtistNameById.mockResolvedValue('Jessica Pratt');

      const req = {
        body: {
          album_title: 'On Your Own Love Again',
          artist_name: 'jessica pratt',
          label: 'Drag City',
          genre_id: 11,
          format_id: 1,
        },
      } as unknown as Request;
      const res = mockResponse();

      await addAlbum(req, res, next);

      expect(mockGetArtistNameById).toHaveBeenCalledWith(7);
      expect(mockInsertAlbum).toHaveBeenCalledWith(
        expect.objectContaining({ artist_id: 7, artist_name: 'Jessica Pratt' }),
        { kind: 'pre_cutover' },
        expect.anything()
      );
    });

    // BS#2410 item 3 / rotation-import plan D2. Before this, `addAlbum` had no
    // `code_number` member on its request type and overwrote the column with
    // `generateAlbumCodeNumber(artist_id)` unconditionally, so a client-sent
    // value was discarded silently and the request still succeeded with a
    // server-assigned number — the trap wxyc-shared 1.51.0's `AddAlbumRequest`
    // documented as "not yet served". The bound is the reason the passthrough
    // is safe: `library.code_number` is a Postgres smallint, so an unbounded
    // 40000 reaches PG as SQLSTATE 22003 → 500 where this codebase's
    // convention for an out-of-range scalar is a boundary 400.
    //
    // BS#2579: the supplied call code is now checked against the real shelf
    // slot (`findLibrarySlotOccupant`) and a collision refuses with
    // `409 library_slot_conflict`. Originally unchecked on the single-librarian
    // argument (plan D2); BS#2564 then made PATCH writable, which left the
    // stricter path as the edit and the looser one as the create.
    describe('operator-supplied call code (BS#2410)', () => {
      const req = (overrides: Record<string, unknown>) =>
        ({
          body: {
            album_title: 'DOGA',
            artist_id: 42,
            label: 'Sonamos',
            genre_id: 11,
            format_id: 1,
            ...overrides,
          },
        }) as unknown as Request;

      beforeEach(() => {
        mockGetArtistNameById.mockResolvedValue('Juana Molina');
      });

      afterEach(() => {
        mockFindLibrarySlotOccupant.mockReset();
      });

      it('persists a client-supplied code_number instead of generating one', async () => {
        await addAlbum(req({ code_number: 12345 }), mockResponse(), next);

        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ code_number: 12345 }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
        expect(mockGenerateAlbumCodeNumber).not.toHaveBeenCalled();
      });

      it('looks the supplied slot up against the real shelf, with no row to exclude', async () => {
        await addAlbum(req({ code_number: 12345, code_volume_letters: 'a' }), mockResponse(), next);

        expect(mockFindLibrarySlotOccupant).toHaveBeenCalledWith(42, 11, 12345, 'a', undefined);
        expect(mockAlbumCodeNumberTaken).not.toHaveBeenCalled();
      });

      it('refuses a supplied call code whose slot is occupied (409) before anything is written', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue({ id: 99 });
        const res = mockResponse();

        await addAlbum(req({ code_number: 12 }), res, next);

        // The full body: `LibraryAddConflictError` clients switch on `reason`,
        // and `code`/`details` match the PATCH 409.
        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith({
          message: expect.any(String),
          reason: 'library_slot_conflict',
          code: 'library_slot_conflict',
          details: { conflicting_album_id: 99 },
        });
        expect(mockInsertAlbum).not.toHaveBeenCalled();
      });

      it('does not look anything up when code_number is omitted (server-assigned)', async () => {
        mockGenerateAlbumCodeNumber.mockResolvedValue(7);

        await addAlbum(req({}), mockResponse(), next);

        expect(mockFindLibrarySlotOccupant).not.toHaveBeenCalled();
      });

      it('falls back to generateAlbumCodeNumber, scoped to the release genre, when code_number is omitted', async () => {
        mockGenerateAlbumCodeNumber.mockResolvedValue(7);

        await addAlbum(req({}), mockResponse(), next);

        expect(mockGenerateAlbumCodeNumber).toHaveBeenCalledWith(42, 11, expect.anything());
        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ code_number: 7 }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
      });

      it.each([[0], [-1], [32768], [40000], [1.5]])('rejects code_number %p before the insert', async (code_number) => {
        await expect(addAlbum(req({ code_number }), mockResponse(), next)).rejects.toThrow('code_number');
        expect(mockInsertAlbum).not.toHaveBeenCalled();
      });

      it('rejects a code_number sent as a string', async () => {
        await expect(addAlbum(req({ code_number: '12345' }), mockResponse(), next)).rejects.toThrow('code_number');
        expect(mockInsertAlbum).not.toHaveBeenCalled();
      });

      it.each([[1], [32767]])('accepts the boundary code_number %p', async (code_number) => {
        await addAlbum(req({ code_number }), mockResponse(), next);

        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ code_number }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
      });

      it('passes code_volume_letters through to the insert', async () => {
        await addAlbum(req({ code_volume_letters: 'B' }), mockResponse(), next);

        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ code_volume_letters: 'B' }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
      });

      it('leaves code_volume_letters unset when omitted', async () => {
        await addAlbum(req({}), mockResponse(), next);

        const [inserted] = mockInsertAlbum.mock.calls[0];
        expect(inserted.code_volume_letters).toBeUndefined();
      });

      it('rejects code_volume_letters longer than the varchar(4) column', async () => {
        await expect(addAlbum(req({ code_volume_letters: 'ABCDE' }), mockResponse(), next)).rejects.toThrow(
          'code_volume_letters'
        );
        expect(mockInsertAlbum).not.toHaveBeenCalled();
      });

      // `varchar(4)` is a CHARACTER limit, so the bound counts code points,
      // not UTF-16 units. These four astral letters are eight UTF-16 units: a
      // bare `.length` rejects a value Postgres stores happily, the same
      // over-rejection `validateTextField` and `addRotation` were corrected
      // for on their `varchar(128)` columns.
      it('measures code_volume_letters in code points, not UTF-16 units', async () => {
        await addAlbum(req({ code_volume_letters: '𝐀𝐁𝐂𝐃' }), mockResponse(), next);

        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ code_volume_letters: '𝐀𝐁𝐂𝐃' }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
      });

      it('rejects a non-string code_volume_letters', async () => {
        await expect(addAlbum(req({ code_volume_letters: 4 }), mockResponse(), next)).rejects.toThrow(
          'code_volume_letters'
        );
        expect(mockInsertAlbum).not.toHaveBeenCalled();
      });
    });

    // BS#2410 item 3 / rotation-import plan D5. The import screen carries a
    // `label_id` from the rotation row and no label text, so `label_id` alone
    // now satisfies the label requirement: Backend resolves `labels.label_name`
    // for the denormalized `library.label` column instead of upserting a
    // second labels row. The pre-2410 required-set check rejected a
    // label-less body outright, before any label resolution ran, so it becomes
    // an either-or rather than gaining a branch further down.
    describe('label_id satisfies the label requirement (BS#2410)', () => {
      const req = (overrides: Record<string, unknown>) =>
        ({
          body: {
            album_title: 'DOGA',
            artist_id: 42,
            genre_id: 11,
            format_id: 1,
            ...overrides,
          },
        }) as unknown as Request;

      beforeEach(() => {
        mockGetArtistNameById.mockResolvedValue('Juana Molina');
      });

      it('resolves the denormalized label name from label_id and skips createLabel', async () => {
        mockGetLabelById.mockResolvedValue({ id: 55, label_name: 'Sonamos' });

        await addAlbum(req({ label_id: 55 }), mockResponse(), next);

        // Trailing transaction (BS#2807): the standalone add resolves the label
        // and inserts the release in one, as `POST /library/filings` does.
        expect(mockGetLabelById).toHaveBeenCalledWith(55, expect.anything());
        expect(mockCreateLabel).not.toHaveBeenCalled();
        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ label_id: 55, label: 'Sonamos' }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
      });

      it('rejects a dangling label_id with the wording updateAlbum already uses', async () => {
        mockGetLabelById.mockResolvedValue(undefined);

        await expect(addAlbum(req({ label_id: 999 }), mockResponse(), next)).rejects.toThrow(
          'label_id does not reference an existing label'
        );
        expect(mockInsertAlbum).not.toHaveBeenCalled();
      });

      it('rejects a label_id that is not a positive integer before touching the labels table', async () => {
        await expect(addAlbum(req({ label_id: 0 }), mockResponse(), next)).rejects.toThrow('label_id');

        expect(mockGetLabelById).not.toHaveBeenCalled();
        expect(mockInsertAlbum).not.toHaveBeenCalled();
      });

      it('keeps an explicitly sent label over the resolved name when both are present', async () => {
        mockGetLabelById.mockResolvedValue({ id: 55, label_name: 'Sonamos' });

        await addAlbum(req({ label_id: 55, label: 'Sonamos US' }), mockResponse(), next);

        expect(mockCreateLabel).not.toHaveBeenCalled();
        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ label_id: 55, label: 'Sonamos US' }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
      });

      it('still creates or reuses the labels row when only label text is sent', async () => {
        await addAlbum(req({ label: 'Drag City' }), mockResponse(), next);

        // Trailing undefined: no parent label; then the add's transaction
        // (BS#2807), shared with the insert so a refused create strands no label.
        expect(mockCreateLabel).toHaveBeenCalledWith('Drag City', undefined, expect.anything());
        expect(mockGetLabelById).not.toHaveBeenCalled();
        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ label_id: 99, label: 'Drag City' }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
      });

      it('rejects a body carrying neither label nor label_id', async () => {
        await expect(addAlbum(req({}), mockResponse(), next)).rejects.toThrow('Missing Parameters');
        expect(mockInsertAlbum).not.toHaveBeenCalled();
      });

      // `label_id: selected?.id ?? null` is what dj-site#1161's Import-to-
      // Library label combo-box emits when the operator types a new name
      // instead of picking an existing row, so an explicit `null` is the
      // common shape, not an edge case. `null` is not `undefined`, so an
      // `!== undefined` gate took the has-a-label_id branch and 400'd on
      // `Number.isInteger(null)` — the same defect `1cebb1da` fixed on
      // `addRotation`. On a create there is nothing to clear (PATCH's
      // dedicated `label_id: null` meaning), so `null` can only mean "not
      // supplied": the two cases below are interchangeable everywhere.
      const LABEL_ID_ABSENT: Array<[string, Record<string, unknown>]> = [
        ['omitted', {}],
        ['explicitly null', { label_id: null }],
      ];

      it.each(LABEL_ID_ABSENT)(
        'upserts the labels row from label text when label_id is %s',
        async (_case, labelIdField) => {
          const res = mockResponse();

          await addAlbum(req({ label: 'Drag City', ...labelIdField }), res, next);

          expect(mockCreateLabel).toHaveBeenCalledWith('Drag City', undefined, expect.anything());
          expect(mockGetLabelById).not.toHaveBeenCalled();
          expect(mockInsertAlbum).toHaveBeenCalledWith(
            expect.objectContaining({ label_id: 99, label: 'Drag City' }),
            { kind: 'pre_cutover' },
            expect.anything()
          );
          expect(res.status).toHaveBeenCalledWith(201);
        }
      );

      // The required-set 400 is the right refusal for a label-less body: the
      // caller has to be told to send a label at all, not that a `null` it
      // meant as "nothing selected" is a malformed integer. Asserting the
      // absent message too, because `toThrow('Missing Parameters')` alone
      // would pass on a handler that reached `resolveNewAlbumLabel` first and
      // happened to word its rejection the same way.
      it.each(LABEL_ID_ABSENT)(
        'answers the required-set 400, not the malformed-label_id 400, for a label-less body with label_id %s',
        async (_case, labelIdField) => {
          const thrown = await addAlbum(req(labelIdField), mockResponse(), next).then(
            () => null,
            (err: unknown) => err
          );

          expect(thrown).toBeInstanceOf(WxycError);
          expect((thrown as WxycError).statusCode).toBe(400);
          expect((thrown as WxycError).message).toContain('Missing Parameters');
          expect((thrown as WxycError).message).not.toContain('must be a positive integer');
          expect(mockGetLabelById).not.toHaveBeenCalled();
          expect(mockInsertAlbum).not.toHaveBeenCalled();
        }
      );

      // Parity pin, not an endorsement: `''` satisfied the pre-2410
      // required-set guard and skipped the upsert (`label_id === undefined &&
      // body.label` is falsy), landing an empty denormalized column with no
      // FK. Refactoring the label branch must not start minting empty `labels`
      // rows instead. Tightening this is PATCH's "clear the label by sending
      // label_id: null" rule, not BS#2410's.
      it("keeps the pre-2410 treatment of an empty label: '' mints no labels row", async () => {
        await addAlbum(req({ label: '' }), mockResponse(), next);

        expect(mockCreateLabel).not.toHaveBeenCalled();
        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.objectContaining({ label: '', label_id: undefined }),
          { kind: 'pre_cutover' },
          expect.anything()
        );
      });
    });

    describe('canonical entity (B-1.3)', () => {
      beforeEach(() => {
        mockGetArtistNameById.mockResolvedValue('Juana Molina');
        mockInsertAlbum.mockImplementation((album) => Promise.resolve({ id: 501, ...album }));
        mockIsLmlConfigured.mockReturnValue(true);
        mockCheckStreamingAvailability.mockResolvedValue({ on_streaming: null });
      });

      const req = () =>
        ({
          body: {
            album_title: 'DOGA',
            artist_id: 42,
            label: 'Sonamos',
            genre_id: 11,
            format_id: 1,
          },
        }) as unknown as Request;

      it('kicks off an LML lookup for canonical entity resolution after insert', async () => {
        const lookupResponse = { results: [], search_type: 'none' };
        mockLookupMetadata.mockResolvedValue(lookupResponse);
        mockMapLookupToCanonicalEntity.mockReturnValue(null);

        const res = mockResponse();
        await addAlbum(req(), res, next);

        // Controller returns 201 immediately, before fire-and-forget completes.
        expect(res.status).toHaveBeenCalledWith(201);
        // BS#1826 PR 2: `library-canonical-entity` is class 3 (no budget
        // header) — the per-caller policy layer supplies `timeoutMs`
        // (8000ms), not this call site.
        expect(mockLookupMetadata).toHaveBeenCalledWith('Juana Molina', 'DOGA', undefined, {
          caller: 'library-canonical-entity',
          warm_cache: true,
          requireSearchType: 'direct',
        });
      });

      it('writes canonical_entity_id back to the inserted row when the lookup yields a match', async () => {
        const lookupResponse = {
          results: [{ artwork: { release_id: 999 } }],
          search_type: 'direct',
        };
        mockLookupMetadata.mockResolvedValue(lookupResponse);
        mockMapLookupToCanonicalEntity.mockReturnValue({ id: 'discogs:release:999', confidence: 0.9 });
        mockUpdateCanonicalEntity.mockResolvedValue({ id: 501 });

        const res = mockResponse();
        await addAlbum(req(), res, next);

        // Fire-and-forget — let the microtask queue drain before asserting.
        await new Promise((r) => setImmediate(r));

        expect(mockMapLookupToCanonicalEntity).toHaveBeenCalledWith(lookupResponse);
        expect(mockUpdateCanonicalEntity).toHaveBeenCalledWith(501, 'discogs:release:999', 0.9);
      });

      it('does not write canonical entity when the mapper returns null (no linkable result)', async () => {
        mockLookupMetadata.mockResolvedValue({ results: [], search_type: 'none' });
        mockMapLookupToCanonicalEntity.mockReturnValue(null);

        const res = mockResponse();
        await addAlbum(req(), res, next);
        await new Promise((r) => setImmediate(r));

        expect(mockUpdateCanonicalEntity).not.toHaveBeenCalled();
      });

      it('skips the lookup entirely when LML is not configured', async () => {
        mockIsLmlConfigured.mockReturnValue(false);

        const res = mockResponse();
        await addAlbum(req(), res, next);
        await new Promise((r) => setImmediate(r));

        expect(mockLookupMetadata).not.toHaveBeenCalled();
        expect(mockUpdateCanonicalEntity).not.toHaveBeenCalled();
      });
    });

    describe('discogs_unavailable gate (BS#1294 1c)', () => {
      beforeEach(() => {
        mockGetArtistNameById.mockResolvedValue('Juana Molina');
        mockIsLmlConfigured.mockReturnValue(true);
        mockCheckStreamingAvailability.mockResolvedValue({ on_streaming: null });
        mockLookupMetadata.mockResolvedValue({ results: [], search_type: 'none' });
        mockMapLookupToCanonicalEntity.mockReturnValue(null);
      });

      const req = () =>
        ({
          body: {
            album_title: 'DOGA',
            artist_id: 42,
            // The artwork-lookup call reads `body.artist_name` directly (not
            // the canonical name resolved via getArtistNameById), so it must
            // be present here to assert the exact call args below.
            artist_name: 'Juana Molina',
            label: 'Sonamos',
            genre_id: 11,
            format_id: 1,
          },
        }) as unknown as Request;

      it('pre-reads the freshly inserted row and forwards discogsUnavailable: false to the artwork lookup (fresh-insert no-op)', async () => {
        mockInsertAlbum.mockImplementation((album) =>
          Promise.resolve({ id: 501, ...album, discogs_unavailable: false })
        );

        const res = mockResponse();
        await addAlbum(req(), res, next);

        expect(mockLookupMetadata).toHaveBeenCalledWith(
          'Juana Molina',
          'DOGA',
          undefined,
          expect.objectContaining({ caller: 'library-add-album', discogsUnavailable: false })
        );
      });

      it('forwards discogsUnavailable: true when the inserted row is already flagged (constructed case — never happens on fresh-insert)', async () => {
        mockInsertAlbum.mockImplementation((album) =>
          Promise.resolve({ id: 501, ...album, discogs_unavailable: true })
        );

        const res = mockResponse();
        await addAlbum(req(), res, next);

        expect(mockLookupMetadata).toHaveBeenCalledWith(
          'Juana Molina',
          'DOGA',
          undefined,
          expect.objectContaining({ caller: 'library-add-album', discogsUnavailable: true })
        );
      });
    });

    // BS#1228 (LML#376 follow-up): `errored_sources` is thrown on the floor
    // today — capture it to PostHog + a Sentry span attribute so a future
    // retry-policy decision can be made from real production patterns.
    describe('streaming-check partial-error telemetry (BS#1228)', () => {
      const req = () =>
        ({
          body: {
            album_title: 'DOGA',
            artist_id: 42,
            artist_name: 'Juana Molina',
            label: 'Sonamos',
            genre_id: 11,
            format_id: 1,
          },
        }) as unknown as Request;

      beforeEach(() => {
        mockGetArtistNameById.mockResolvedValue('Juana Molina');
        mockInsertAlbum.mockImplementation((album) => Promise.resolve({ id: 501, ...album }));
        // Some cases below exercise a non-null on_streaming verdict, which
        // re-persists via updateOnStreaming and reassigns `inserted_album` in
        // the controller — give it a resolved value so that reassignment
        // doesn't collapse to undefined (this mock has no default elsewhere).
        mockUpdateOnStreaming.mockResolvedValue({ id: 501 });
        mockIsLmlConfigured.mockReturnValue(true);
        mockLookupMetadata.mockResolvedValue({ results: [], search_type: 'none' });
        mockMapLookupToCanonicalEntity.mockReturnValue(null);
      });

      it('emits a streaming_check_partial_error PostHog event when LML reports errored_sources', async () => {
        mockCheckStreamingAvailability.mockResolvedValue({
          on_streaming: null,
          errored_sources: ['spotify', 'apple_music'],
        });

        const res = mockResponse();
        await addAlbum(req(), res, next);

        expect(mockPostHogCapture).toHaveBeenCalledTimes(1);
        expect(mockPostHogCapture).toHaveBeenCalledWith({
          distinctId: '501',
          event: 'streaming_check_partial_error',
          properties: {
            album_id: 501,
            artist: 'Juana Molina',
            title: 'DOGA',
            on_streaming_verdict: null,
            errored_sources: ['spotify', 'apple_music'],
          },
        });
      });

      it('does not emit telemetry when errored_sources is an empty array', async () => {
        mockCheckStreamingAvailability.mockResolvedValue({ on_streaming: true, errored_sources: [] });

        const res = mockResponse();
        await addAlbum(req(), res, next);

        expect(mockPostHogCapture).not.toHaveBeenCalled();
      });

      it('does not emit telemetry when errored_sources is absent (pre-1.8.0 shape / defensive optional chaining)', async () => {
        mockCheckStreamingAvailability.mockResolvedValue({ on_streaming: true });

        const res = mockResponse();
        await addAlbum(req(), res, next);

        expect(mockPostHogCapture).not.toHaveBeenCalled();
      });

      it('swallows a PostHog capture failure and degrades to console.warn instead of bubbling up', async () => {
        mockCheckStreamingAvailability.mockResolvedValue({
          on_streaming: null,
          errored_sources: ['spotify'],
        });
        mockPostHogCapture.mockImplementationOnce(() => {
          throw new Error('posthog unreachable');
        });
        const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

        const res = mockResponse();
        await addAlbum(req(), res, next);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(consoleWarnSpy).toHaveBeenCalledWith('Failed to emit streaming-check telemetry:', 'posthog unreachable');

        consoleWarnSpy.mockRestore();
      });
    });
  });

  describe('addArtist', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      mockGetArtistByCode.mockResolvedValue(null);
      mockArtistIdFromName.mockResolvedValue(0);
    });

    const req = (overrides: Record<string, unknown> = {}) =>
      ({
        body: {
          artist_name: 'Chuquimamani-Condori',
          code_letters: 'CH',
          genre_id: 15,
          code_number: 12,
          ...overrides,
        },
      }) as unknown as Request;

    it('creates a new artist when neither the code triple nor the name conflicts in that genre', async () => {
      mockInsertArtistWithGenreCrossreference.mockResolvedValue({
        id: 55,
        artist_name: 'Chuquimamani-Condori',
        alphabetical_name: 'Chuquimamani-Condori',
        code_letters: 'CH',
      });

      const res = mockResponse();
      await addArtist(req(), res, next);

      expect(mockGetArtistByCode).toHaveBeenCalledWith('CH', 15, 12);
      expect(mockArtistIdFromName).toHaveBeenCalledWith('Chuquimamani-Condori', 15);
      expect(mockInsertArtistWithGenreCrossreference).toHaveBeenCalledWith(
        expect.objectContaining({ artist_name: 'Chuquimamani-Condori', code_letters: 'CH' }),
        15,
        12
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('returns 409 with the existing artist and an explicit code-conflict discriminant when the code triple already exists', async () => {
      mockGetArtistByCode.mockResolvedValue({ artist_id: 3, artist_name: 'Jockstrap', code_letters: 'CH' });

      const res = mockResponse();
      await addArtist(req(), res, next);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Artist code already exists for that genre and code letters.',
        reason: 'artist_code_conflict',
        artist: { artist_id: 3, artist_name: 'Jockstrap', code_letters: 'CH' },
      });
      expect(mockInsertArtistWithGenreCrossreference).not.toHaveBeenCalled();
    });

    it('returns a distinguishable 409 when only the artist name conflicts in that genre', async () => {
      mockArtistIdFromName.mockResolvedValue(7);
      mockGetArtistById.mockResolvedValue({ artist_id: 7, artist_name: 'Nilüfer Yanya', code_letters: 'NI' });

      const res = mockResponse();
      await addArtist(req({ artist_name: 'Nilüfer Yanya', code_letters: 'ZZ' }), res, next);

      expect(mockGetArtistById).toHaveBeenCalledWith(7);
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: 'artist_name_conflict',
          artist: { artist_id: 7, artist_name: 'Nilüfer Yanya', code_letters: 'NI' },
        })
      );
      // Distinguishable from the code-triple 409: different reason and message text.
      const [payload] = (res.json as jest.Mock).mock.calls[0] as [{ message: string }];
      expect(payload.message).not.toBe('Artist code already exists for that genre and code letters.');
      expect(mockInsertArtistWithGenreCrossreference).not.toHaveBeenCalled();
    });

    it('creates the artist when the name match disappears between the two lookups', async () => {
      mockArtistIdFromName.mockResolvedValue(7);
      mockGetArtistById.mockResolvedValue(null);
      mockInsertArtistWithGenreCrossreference.mockResolvedValue({
        id: 55,
        artist_name: 'Chuquimamani-Condori',
        alphabetical_name: 'Chuquimamani-Condori',
        code_letters: 'CH',
      });

      const res = mockResponse();
      await addArtist(req(), res, next);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(mockInsertArtistWithGenreCrossreference).toHaveBeenCalled();
      // Never a 409 that asserts a conflicting artist it cannot name.
      expect(res.json).not.toHaveBeenCalledWith(expect.objectContaining({ artist: null }));
    });

    it('prefers the code-triple conflict over a simultaneous name conflict, deterministically', async () => {
      mockGetArtistByCode.mockResolvedValue({ artist_id: 3, artist_name: 'Jockstrap', code_letters: 'CH' });
      mockArtistIdFromName.mockResolvedValue(7);

      const res = mockResponse();
      await addArtist(req(), res, next);

      expect(res.json).toHaveBeenCalledWith({
        message: 'Artist code already exists for that genre and code letters.',
        reason: 'artist_code_conflict',
        artist: { artist_id: 3, artist_name: 'Jockstrap', code_letters: 'CH' },
      });
      // Short-circuits before the name pre-check even runs.
      expect(mockArtistIdFromName).not.toHaveBeenCalled();
      expect(mockInsertArtistWithGenreCrossreference).not.toHaveBeenCalled();
    });

    // Server-assigned code_number, omitted-arm (BS#2475).
    describe('omitted code_number', () => {
      it('assigns the next number in the (genre_id, code_letters) bucket via generateArtistNumber', async () => {
        mockGenerateArtistNumber.mockResolvedValue(13);
        mockInsertArtistWithGenreCrossreference.mockResolvedValue({
          id: 55,
          artist_name: 'Chuquimamani-Condori',
          alphabetical_name: 'Chuquimamani-Condori',
          code_letters: 'CH',
        });

        const res = mockResponse();
        await addArtist(req({ code_number: undefined }), res, next);

        expect(mockGenerateArtistNumber).toHaveBeenCalledWith('CH', 15);
        expect(mockInsertArtistWithGenreCrossreference).toHaveBeenCalledWith(
          expect.objectContaining({ code_letters: 'CH' }),
          15,
          13
        );
        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code_number: 13 }));
      });

      it('recomputes once and succeeds when a concurrent writer took the first generated number', async () => {
        mockGenerateArtistNumber.mockResolvedValueOnce(13).mockResolvedValueOnce(14);
        mockGetArtistByCode
          .mockResolvedValueOnce({ artist_id: 9, artist_name: 'Someone Else', code_letters: 'CH' })
          .mockResolvedValueOnce(null);
        mockInsertArtistWithGenreCrossreference.mockResolvedValue({
          id: 55,
          artist_name: 'Chuquimamani-Condori',
          alphabetical_name: 'Chuquimamani-Condori',
          code_letters: 'CH',
        });

        const res = mockResponse();
        await addArtist(req({ code_number: undefined }), res, next);

        expect(mockGenerateArtistNumber).toHaveBeenCalledTimes(2);
        expect(mockInsertArtistWithGenreCrossreference).toHaveBeenCalledWith(
          expect.objectContaining({ code_letters: 'CH' }),
          15,
          14
        );
        expect(res.status).toHaveBeenCalledWith(201);
      });

      it('409s with the winner when the recomputed number is also taken', async () => {
        mockGenerateArtistNumber.mockResolvedValueOnce(13).mockResolvedValueOnce(14);
        mockGetArtistByCode
          .mockResolvedValueOnce({ artist_id: 9, artist_name: 'Someone Else', code_letters: 'CH' })
          .mockResolvedValueOnce({ artist_id: 10, artist_name: 'Another Winner', code_letters: 'CH' });

        const res = mockResponse();
        await addArtist(req({ code_number: undefined }), res, next);

        expect(mockGenerateArtistNumber).toHaveBeenCalledTimes(2);
        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            reason: 'artist_code_conflict',
            artist: { artist_id: 10, artist_name: 'Another Winner', code_letters: 'CH' },
          })
        );
        expect(mockInsertArtistWithGenreCrossreference).not.toHaveBeenCalled();
      });

      it('treats JSON null the same as omitted and assigns', async () => {
        mockGenerateArtistNumber.mockResolvedValue(13);
        mockInsertArtistWithGenreCrossreference.mockResolvedValue({
          id: 55,
          artist_name: 'Chuquimamani-Condori',
          alphabetical_name: 'Chuquimamani-Condori',
          code_letters: 'CH',
        });

        const res = mockResponse();
        await addArtist(req({ code_number: null }), res, next);

        expect(mockGenerateArtistNumber).toHaveBeenCalledWith('CH', 15);
        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code_number: 13 }));
      });

      it('refuses with a discriminated 409 and writes nothing when the bucket is exhausted at INT4_MAX', async () => {
        // generateArtistNumber returns bucket-MAX + 1, so a bucket topping out
        // at exactly INT4_MAX (a value the supplied arm accepts) yields an
        // unstorable INT4_MAX + 1.
        mockGenerateArtistNumber.mockResolvedValue(2147483648);

        const res = mockResponse();
        await expect(addArtist(req({ code_number: undefined }), res, next)).rejects.toMatchObject({
          statusCode: 409,
          code: 'artist_code_number_exhausted',
        });

        expect(mockGetArtistByCode).not.toHaveBeenCalled();
        expect(mockInsertArtistWithGenreCrossreference).not.toHaveBeenCalled();
      });

      it.each([
        ['lowercase', 'ch', 'CH'],
        ['padded', '  ch ', 'CH'],
        ['mixed-case V/A', 'v/A', 'V/A'],
      ])(
        'stores and keys every code read on the canonical form of %s code_letters (BS#2199)',
        async (_label, raw, canonical) => {
          mockGenerateArtistNumber.mockResolvedValue(41);
          mockInsertArtistWithGenreCrossreference.mockResolvedValue({
            id: 56,
            artist_name: 'Nilüfer Yanya',
            alphabetical_name: 'Nilüfer Yanya',
            code_letters: canonical,
          });

          const res = mockResponse();
          await addArtist(req({ artist_name: 'Nilüfer Yanya', code_letters: raw, code_number: undefined }), res, next);

          expect(mockGenerateArtistNumber).toHaveBeenCalledWith(canonical, 15);
          expect(mockGetArtistByCode).toHaveBeenCalledWith(canonical, 15, 41);
          expect(mockInsertArtistWithGenreCrossreference).toHaveBeenCalledWith(
            expect.objectContaining({ code_letters: canonical }),
            15,
            41
          );
          expect(res.status).toHaveBeenCalledWith(201);
        }
      );

      it('refuses a duplicate in any case with a 409, because the pre-check keys on the canonical form (BS#2199)', async () => {
        mockGetArtistByCode.mockImplementation((letters: string) =>
          Promise.resolve(letters === 'KZ' ? { artist_id: 3, artist_name: 'Jockstrap', code_letters: 'KZ' } : null)
        );

        const res = mockResponse();
        await addArtist(req({ code_letters: ' kz', code_number: 7 }), res, next);

        expect(mockGetArtistByCode).toHaveBeenCalledWith('KZ', 15, 7);
        expect(res.status).toHaveBeenCalledWith(409);
        expect(mockInsertArtistWithGenreCrossreference).not.toHaveBeenCalled();
      });

      it.each(['N\u00DC', 'ABCDE', '  ', 'A-B'])('rejects out-of-domain code_letters %j with a 400', async (bad) => {
        await expect(addArtist(req({ code_letters: bad }), mockResponse(), next)).rejects.toMatchObject({
          statusCode: 400,
        });
        expect(mockInsertArtistWithGenreCrossreference).not.toHaveBeenCalled();
      });
    });

    // Supplied-arm bounds + never-rewritten conflict (BS#2475).
    describe('supplied code_number', () => {
      it('rejects a non-integer or out-of-int4-bounds code_number with a 400', async () => {
        for (const bad of [1.5, -1, 2147483648, 'twelve']) {
          const res = mockResponse();
          await expect(addArtist(req({ code_number: bad }), res, next)).rejects.toMatchObject({ statusCode: 400 });
        }
        expect(mockInsertArtistWithGenreCrossreference).not.toHaveBeenCalled();
      });

      it('honors an explicit code_number of 0 -- the V/A shelf filing -- as supplied, not omitted', async () => {
        mockInsertArtistWithGenreCrossreference.mockResolvedValue({
          id: 57,
          artist_name: 'Various Artists - Soundtracks - Q',
          alphabetical_name: 'Various Artists - Soundtracks - Q',
          code_letters: 'V/A',
        });

        const res = mockResponse();
        await addArtist(req({ code_letters: 'V/A', code_number: 0 }), res, next);

        expect(mockGenerateArtistNumber).not.toHaveBeenCalled();
        expect(mockGetArtistByCode).toHaveBeenCalledWith('V/A', 15, 0);
        expect(mockInsertArtistWithGenreCrossreference).toHaveBeenCalledWith(
          expect.objectContaining({ code_letters: 'V/A' }),
          15,
          0
        );
        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code_number: 0 }));
      });

      it('never recomputes a caller-supplied number on conflict -- straight 409', async () => {
        mockGetArtistByCode.mockResolvedValue({ artist_id: 3, artist_name: 'Jockstrap', code_letters: 'CH' });

        const res = mockResponse();
        await addArtist(req({ code_number: 12 }), res, next);

        expect(mockGenerateArtistNumber).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ reason: 'artist_code_conflict' }));
      });
    });
  });

  // GET /library/artists/by-code (BS#2149).
  describe('resolveArtistByCode', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      mockGetArtistsByCode.mockResolvedValue([]);
      mockGenreExists.mockResolvedValue(true);
    });

    const req = (query: Record<string, unknown> = {}) =>
      ({
        query: {
          genre_id: '11',
          code_letters: 'BU',
          code_number: '60',
          ...query,
        },
      }) as unknown as Request;

    const owner = (id: number, artist_name: string, code_letters = 'BU') => ({
      artist_id: id,
      artist_name,
      code_letters,
    });

    it('returns the sole owner of an uncontested code as a one-element list', async () => {
      mockGetArtistsByCode.mockResolvedValue([owner(9, 'Built to Spill')]);

      const res = mockResponse();
      await resolveArtistByCode(req(), res, next);

      expect(mockGetArtistsByCode).toHaveBeenCalledWith('BU', 11, 60);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        artists: [{ id: 9, artist_name: 'Built to Spill', code_letters: 'BU', code_number: 60, genre_id: 11 }],
      });
    });

    // BS#2835: the controller copies each owner onto the wire field by field, so the lettered section of a
    // compilation bucket (`V/A`/12/0 holds 27 owners, one per letter) has to be carried by hand.
    it.each([
      ['a lettered compilation owner', 'M'],
      ['a named-artist owner', null],
    ])('carries code_comp_letter for %s', async (_label, letter) => {
      mockGetArtistsByCode.mockResolvedValue([{ ...owner(9, 'Soundtracks - M', 'V/A'), code_comp_letter: letter }]);

      const res = mockResponse();
      await resolveArtistByCode(req({ genre_id: '12', code_letters: 'V/A', code_number: '0' }), res, next);

      const [payload] = (res.json as jest.Mock).mock.calls[0] as [{ artists: Array<Record<string, unknown>> }];
      expect(payload.artists[0]).toHaveProperty('code_comp_letter', letter);
    });

    // Contested codes are NOT a V/A-only phenomenon: 11 of the 13 collisions in
    // the production clone are ordinary artist codes (`KU`/11/7 has 3 owners).
    // A V/A-gated special case would answer one arbitrary row for those, so the
    // list treatment has to be unconditional.
    it('returns every owner of a contested ORDINARY code, not only V/A codes', async () => {
      mockGetArtistsByCode.mockResolvedValue([
        owner(301, 'Kudzu', 'KU'),
        owner(302, 'Kudzu Ranch', 'KU'),
        owner(303, 'Kukuruza', 'KU'),
      ]);

      const res = mockResponse();
      await resolveArtistByCode(req({ genre_id: '11', code_letters: 'KU', code_number: '7' }), res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      const [payload] = (res.json as jest.Mock).mock.calls[0] as [{ artists: Array<{ id: number }> }];
      expect(payload.artists.map((a) => a.id)).toEqual([301, 302, 303]);
    });

    // The V/A invariant: `V/A`/12/0 has 27 owners in the production clone and
    // each is a distinct shelf bucket. Collapsing or arbitrarily picking one
    // would be stably wrong for the other 26.
    it('returns EVERY owner of a contested code, not just the first', async () => {
      const buckets = [
        owner(101, 'Soundtracks - A', 'V/A'),
        owner(102, 'Soundtracks - B', 'V/A'),
        owner(103, 'Soundtracks - C', 'V/A'),
      ];
      mockGetArtistsByCode.mockResolvedValue(buckets);

      const res = mockResponse();
      await resolveArtistByCode(req({ genre_id: '12', code_letters: 'V/A', code_number: '0' }), res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      const [payload] = (res.json as jest.Mock).mock.calls[0] as [{ artists: Array<{ id: number }> }];
      expect(payload.artists).toHaveLength(3);
      expect(payload.artists.map((a) => a.id)).toEqual([101, 102, 103]);
      expect(payload.artists.map((a) => a.artist_name)).toEqual([
        'Soundtracks - A',
        'Soundtracks - B',
        'Soundtracks - C',
      ]);
    });

    // The entire Various-Artists surface is filed at artist_genre_code 0 (68
    // rows in the production clone). A `< 1` floor made the one filing class
    // that most needs code-first resolution unanswerable.
    it('accepts code_number 0 (the Various-Artists filing) and passes it through unchanged', async () => {
      mockGetArtistsByCode.mockResolvedValue([owner(200, 'Various Artists', 'V/A')]);

      const res = mockResponse();
      await resolveArtistByCode(req({ genre_id: '11', code_letters: 'V/A', code_number: '0' }), res, next);

      expect(mockGetArtistsByCode).toHaveBeenCalledWith('V/A', 11, 0);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        artists: [{ id: 200, artist_name: 'Various Artists', code_letters: 'V/A', code_number: 0, genre_id: 11 }],
      });
    });

    it('rejects a negative code_number', async () => {
      const res = mockResponse();

      await expect(resolveArtistByCode(req({ code_number: '-1' }), res, next)).rejects.toThrow('code_number');
      expect(mockGetArtistsByCode).not.toHaveBeenCalled();
    });

    it('rejects a non-integer code_number', async () => {
      const res = mockResponse();

      await expect(resolveArtistByCode(req({ code_number: '3.5' }), res, next)).rejects.toThrow('code_number');
      expect(mockGetArtistsByCode).not.toHaveBeenCalled();
    });

    // `Number('')` is 0, which now passes Number.isInteger and the >= 0 floor,
    // so a present-but-blank parameter would silently resolve as a V/A lookup.
    it('rejects a present-but-blank code_number rather than reading it as 0', async () => {
      const res = mockResponse();

      await expect(resolveArtistByCode(req({ code_number: '' }), res, next)).rejects.toThrow('code_number');
      expect(mockGetArtistsByCode).not.toHaveBeenCalled();
    });

    it('rejects genre_id 0 (genre ids start at 1)', async () => {
      const res = mockResponse();

      await expect(resolveArtistByCode(req({ genre_id: '0' }), res, next)).rejects.toThrow('genre_id');
      expect(mockGetArtistsByCode).not.toHaveBeenCalled();
    });

    // BS#1800 class: parses as a JS integer, overflows the int4 column, and
    // used to reach Postgres as SQLSTATE 22003 -> unhandled 500 + Sentry noise.
    describe('int4-bounds validation (BS#1800 class)', () => {
      it('rejects a genre_id above INT4_MAX with a 400 naming genre_id', async () => {
        const res = mockResponse();

        await expect(resolveArtistByCode(req({ genre_id: '2147483648' }), res, next)).rejects.toThrow('genre_id');
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
      });

      it('rejects a code_number above INT4_MAX with a 400 naming code_number', async () => {
        const res = mockResponse();

        await expect(resolveArtistByCode(req({ code_number: '2147483648' }), res, next)).rejects.toThrow('code_number');
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
      });

      it('rejects an overflowing parameter with a WxycError (400), never an unhandled error', async () => {
        const res = mockResponse();

        // The status code is the whole point of the test's name: a
        // `WxycError` carrying 500 would satisfy a bare `toBeInstanceOf` while
        // being exactly the outcome this guard exists to prevent.
        const thrown = await resolveArtistByCode(req({ code_number: '9999999999' }), res, next).then(
          () => null,
          (error: unknown) => error
        );
        expect(thrown).toBeInstanceOf(WxycError);
        expect((thrown as WxycError).statusCode).toBe(400);
      });

      it('still accepts values exactly at the INT4_MAX boundary', async () => {
        mockGetArtistsByCode.mockResolvedValue([owner(1, 'Edge Case')]);
        const res = mockResponse();

        await resolveArtistByCode(req({ genre_id: '2147483647', code_number: '2147483647' }), res, next);

        expect(mockGetArtistsByCode).toHaveBeenCalledWith('BU', 2147483647, 2147483647);
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    describe('404 discrimination', () => {
      it('answers reason: genre_not_found when the genre does not exist', async () => {
        mockGetArtistsByCode.mockResolvedValue([]);
        mockGenreExists.mockResolvedValue(false);

        const res = mockResponse();
        await resolveArtistByCode(req({ genre_id: '999999' }), res, next);

        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({ message: 'Genre not found', reason: 'genre_not_found' });
      });

      it('answers reason: code_not_assigned when the genre exists but the code is free', async () => {
        mockGetArtistsByCode.mockResolvedValue([]);
        mockGenreExists.mockResolvedValue(true);

        const res = mockResponse();
        await resolveArtistByCode(req({ code_number: '999999' }), res, next);

        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({
          message: 'Artist code not assigned in that genre',
          reason: 'code_not_assigned',
        });
      });

      it('gives the two 404s different reasons, so a client never has to parse the message', async () => {
        const missReasons: string[] = [];
        for (const genreKnown of [false, true]) {
          jest.clearAllMocks();
          mockGetArtistsByCode.mockResolvedValue([]);
          mockGenreExists.mockResolvedValue(genreKnown);
          const res = mockResponse();
          await resolveArtistByCode(req(), res, next);
          const [payload] = (res.json as jest.Mock).mock.calls[0] as [{ reason: string }];
          missReasons.push(payload.reason);
        }

        expect(new Set(missReasons).size).toBe(2);
      });
    });

    describe('code_letters normalization', () => {
      it.each([
        ['lower-cased', 'bu'],
        ['whitespace-padded', ' BU '],
        ['both', ' bu '],
      ])('trims and upper-cases a %s code_letters before matching', async (_label, raw) => {
        mockGetArtistsByCode.mockResolvedValue([owner(9, 'Built to Spill')]);

        const res = mockResponse();
        await resolveArtistByCode(req({ code_letters: raw }), res, next);

        expect(mockGetArtistsByCode).toHaveBeenCalledWith('BU', 11, 60);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('rejects code_letters that is empty once trimmed', async () => {
        const res = mockResponse();

        await expect(resolveArtistByCode(req({ code_letters: '   ' }), res, next)).rejects.toThrow('code_letters');
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
      });
    });

    // BS#2149 review findings 1 + 2: `artists.code_letters` is a Postgres
    // varchar(4) column and neither writer (insertArtistWithGenreCrossreference, the tubafrenzy
    // library-etl job) guarantees a trimmed/upper-case/ASCII-only value, so a
    // bare `.trim().toUpperCase()` isn't a safe read-side repair -- it can
    // fold a non-canonical input onto a DIFFERENT real artist's code (`ß` ->
    // `SS`, `ı` -> `I`) with no precondition that the input was canonical.
    // These pin the domain check that replaced the naive normalization.
    describe('code_letters domain validation (BS#2149 review findings 1 + 2)', () => {
      it('rejects a code_letters longer than 4 characters (varchar(4) domain)', async () => {
        const res = mockResponse();

        await expect(resolveArtistByCode(req({ code_letters: 'ABCDE' }), res, next)).rejects.toThrow('code_letters');
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
      });

      it('rejects a code_letters that is exactly 5 characters after trimming', async () => {
        const res = mockResponse();

        await expect(resolveArtistByCode(req({ code_letters: ' ABCDE ' }), res, next)).rejects.toThrow('code_letters');
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
      });

      it('accepts a code_letters at the 4-character boundary', async () => {
        mockGetArtistsByCode.mockResolvedValue([owner(9, 'Built to Spill', 'ABCD')]);
        const res = mockResponse();

        await resolveArtistByCode(req({ code_letters: 'ABCD' }), res, next);

        expect(mockGetArtistsByCode).toHaveBeenCalledWith('ABCD', 11, 60);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      // `'ß'.toUpperCase() === 'SS'` -- not length-preserving. Left
      // unvalidated, this would silently query for 'SS' instead of rejecting
      // an input the column's real (ASCII) domain never contains.
      it('rejects a code_letters containing ß rather than silently folding it to SS', async () => {
        const res = mockResponse();

        await expect(resolveArtistByCode(req({ code_letters: 'ß' }), res, next)).rejects.toThrow('code_letters');
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
      });

      // `'ı'.toUpperCase() === 'I'` (the Turkish dotless i) -- length-preserving
      // but charset-changing, so a length check alone would miss this case.
      it('rejects a code_letters containing the dotless-i (ı) rather than folding it to I', async () => {
        const res = mockResponse();

        await expect(resolveArtistByCode(req({ code_letters: 'ı' }), res, next)).rejects.toThrow('code_letters');
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
      });

      it('accepts the V/A code, whose "/" is the one non-alphanumeric character in production use', async () => {
        mockGetArtistsByCode.mockResolvedValue([owner(200, 'Various Artists', 'V/A')]);
        const res = mockResponse();

        await resolveArtistByCode(req({ code_letters: 'V/A' }), res, next);

        expect(mockGetArtistsByCode).toHaveBeenCalledWith('V/A', 11, 60);
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('rejects a code_letters containing a character outside A-Z, 0-9, and /', async () => {
        const res = mockResponse();

        await expect(resolveArtistByCode(req({ code_letters: 'B-U' }), res, next)).rejects.toThrow('code_letters');
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
      });
    });

    describe('repeated-key (Express string[]) parsing', () => {
      it('rejects a repeated code_letters before it can bind a text[] against a text column', async () => {
        const res = mockResponse();

        await expect(resolveArtistByCode(req({ code_letters: ['B', 'U'] }), res, next)).rejects.toThrow('code_letters');
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
      });

      it.each([['genre_id'], ['code_number']])('rejects a repeated %s by name', async (param) => {
        const res = mockResponse();

        await expect(resolveArtistByCode(req({ [param]: ['1', '2'] }), res, next)).rejects.toThrow(param);
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
      });
    });

    describe('missing parameters', () => {
      // `code_number` left this list in BS#2489: omitting it is the browse, not
      // a refusal. The two that remain are the bucket's coordinates, and
      // neither has a defensible default.
      const REQUIRED_PARAMS = ['genre_id', 'code_letters'] as const;

      // Each case omits exactly one parameter and asserts the message names THAT
      // one and none of the others. A message listing both would satisfy a
      // `toContain('code_letters')` assertion no matter which parameter the
      // handler actually refused on -- the blind spot this suite had before.
      it.each(REQUIRED_PARAMS.map((p) => [p]))('names %s, and only %s, when it is the missing one', async (param) => {
        const full: Array<[string, string]> = [
          ['genre_id', '11'],
          ['code_letters', 'BU'],
          ['code_number', '60'],
        ];
        const query = Object.fromEntries(full.filter(([name]) => name !== param));
        const res = mockResponse();

        const thrown = await resolveArtistByCode({ query } as unknown as Request, res, next).then(
          () => null,
          (err: unknown) => err
        );

        expect(thrown).toBeInstanceOf(WxycError);
        expect((thrown as WxycError).statusCode).toBe(400);
        expect((thrown as WxycError).message).toContain(param);
        for (const other of REQUIRED_PARAMS.filter((p) => p !== param)) {
          expect((thrown as WxycError).message).not.toContain(other);
        }
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
        expect(mockBrowseArtistsInCodeBucket).not.toHaveBeenCalled();
      });
    });

    // Finding 6: genreExists is only needed to explain a miss. A hit proves the
    // genre exists, because the lookup inner-joins on genre_artist_crossreference
    // .genre_id -- so probing it up front doubles the round-trips on the path
    // that is taken every time a librarian types a real code.
    describe('round-trip discipline', () => {
      it('does not probe genreExists on a hit', async () => {
        mockGetArtistsByCode.mockResolvedValue([owner(9, 'Built to Spill')]);

        const res = mockResponse();
        await resolveArtistByCode(req(), res, next);

        expect(mockGenreExists).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('probes genreExists exactly once on a miss', async () => {
        mockGetArtistsByCode.mockResolvedValue([]);

        const res = mockResponse();
        await resolveArtistByCode(req(), res, next);

        expect(mockGenreExists).toHaveBeenCalledTimes(1);
        expect(mockGenreExists).toHaveBeenCalledWith(11);
      });
    });

    // BS#2489: the same route with `code_number` omitted browses the whole
    // (genre_id, code_letters) bucket -- `chooseLibraryCodeOrArtist.jsp`'s
    // blank-call-number path, which the librarian uses to check an assigned
    // number against the shelf.
    describe('genre + call-letters browse (BS#2489)', () => {
      const browseReq = (query: Record<string, unknown> = {}) =>
        ({ query: { genre_id: '11', code_letters: 'BU', ...query } }) as unknown as Request;

      const member = (id: number, artist_name: string, code_number: number, code_letters = 'BU') => ({
        artist_id: id,
        artist_name,
        code_letters,
        code_number,
      });

      beforeEach(() => {
        mockBrowseArtistsInCodeBucket.mockReset();
        mockBrowseArtistsInCodeBucket.mockResolvedValue([]);
      });

      it('routes to the bucket browse rather than the fully-specified lookup', async () => {
        mockBrowseArtistsInCodeBucket.mockResolvedValue([member(9, 'Built to Spill', 60)]);

        const res = mockResponse();
        await resolveArtistByCode(browseReq(), res, next);

        expect(mockBrowseArtistsInCodeBucket).toHaveBeenCalledWith('BU', 11, { limit: undefined, offset: undefined });
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });

      // The projection trap: the fully-specified branch echoes the parsed query
      // parameter onto every row, and copying that `.map()` here would emit the
      // same number on every row (or `undefined`) while still typechecking. The
      // fixture carries distinct numbers so only a row-sourced field passes.
      it("sources each row's code_number from the row, not from the request", async () => {
        mockBrowseArtistsInCodeBucket.mockResolvedValue([
          member(101, 'Bunny', 2),
          member(102, 'Burial', 7),
          member(103, 'Buzzcocks', 31),
        ]);

        const res = mockResponse();
        await resolveArtistByCode(browseReq(), res, next);

        expect(res.json).toHaveBeenCalledWith({
          artists: [
            { id: 101, artist_name: 'Bunny', code_letters: 'BU', code_number: 2, genre_id: 11 },
            { id: 102, artist_name: 'Burial', code_letters: 'BU', code_number: 7, genre_id: 11 },
            { id: 103, artist_name: 'Buzzcocks', code_letters: 'BU', code_number: 31, genre_id: 11 },
          ],
        });
      });

      it.each([
        ['a lettered compilation member', 'M'],
        ['a named-artist member', null],
      ])('carries code_comp_letter for %s (BS#2835)', async (_label, letter) => {
        mockBrowseArtistsInCodeBucket.mockResolvedValue([
          { ...member(9, 'Soundtracks - M', 0, 'V/A'), code_comp_letter: letter },
        ]);

        const res = mockResponse();
        await resolveArtistByCode(browseReq({ code_letters: 'V/A' }), res, next);

        const [payload] = (res.json as jest.Mock).mock.calls[0] as [{ artists: Array<Record<string, unknown>> }];
        expect(payload.artists[0]).toHaveProperty('code_comp_letter', letter);
      });

      it('normalizes code_letters before browsing, same as the fully-specified branch', async () => {
        const res = mockResponse();
        await resolveArtistByCode(browseReq({ code_letters: ' bu ' }), res, next);

        expect(mockBrowseArtistsInCodeBucket).toHaveBeenCalledWith('BU', 11, expect.anything());
      });

      // An empty bucket under a valid genre is the librarian checking unused
      // letters -- a normal outcome, not an exceptional one. It gets a 200 with
      // an empty list, NOT the fully-specified branch's `code_not_assigned`
      // 404, which asserts something about a code this request never named.
      it('answers 200 with an empty list for an empty bucket in a known genre', async () => {
        mockBrowseArtistsInCodeBucket.mockResolvedValue([]);
        mockGenreExists.mockResolvedValue(true);

        const res = mockResponse();
        await resolveArtistByCode(browseReq({ code_letters: 'ZZ' }), res, next);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({ artists: [] });
      });

      it('keeps the genre_not_found 404 distinguishable from an empty bucket', async () => {
        mockBrowseArtistsInCodeBucket.mockResolvedValue([]);
        mockGenreExists.mockResolvedValue(false);

        const res = mockResponse();
        await resolveArtistByCode(browseReq({ genre_id: '999999' }), res, next);

        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({ message: 'Genre not found', reason: 'genre_not_found' });
      });

      it('does not probe genreExists when the bucket has members', async () => {
        mockBrowseArtistsInCodeBucket.mockResolvedValue([member(9, 'Built to Spill', 60)]);

        const res = mockResponse();
        await resolveArtistByCode(browseReq(), res, next);

        expect(mockGenreExists).not.toHaveBeenCalled();
      });

      // A present-but-empty `?code_number=` is a client bug, not an omission --
      // the same reading `searchArtistsInGenre` applies to `?genre_id=`. Only an
      // absent parameter browses.
      it.each([
        ['present but empty', ''],
        ['whitespace', ' '],
        ['malformed', 'not-a-number'],
        ['negative', '-1'],
      ])('still refuses a %s code_number rather than browsing', async (_label, raw) => {
        const res = mockResponse();

        await expect(resolveArtistByCode(browseReq({ code_number: raw }), res, next)).rejects.toThrow('code_number');
        expect(mockBrowseArtistsInCodeBucket).not.toHaveBeenCalled();
      });

      it('passes limit and offset through to the service', async () => {
        const res = mockResponse();
        await resolveArtistByCode(browseReq({ limit: '50', offset: '100' }), res, next);

        expect(mockBrowseArtistsInCodeBucket).toHaveBeenCalledWith('BU', 11, { limit: 50, offset: 100 });
      });

      it.each([
        ['zero', '0'],
        ['above the cap', '501'],
        ['malformed', 'ten'],
        ['negative', '-5'],
      ])('rejects a %s limit with a 400', async (_label, raw) => {
        const res = mockResponse();

        await expect(resolveArtistByCode(browseReq({ limit: raw }), res, next)).rejects.toThrow('limit');
        expect(mockBrowseArtistsInCodeBucket).not.toHaveBeenCalled();
      });

      it('rejects a malformed offset with a 400', async () => {
        const res = mockResponse();

        await expect(resolveArtistByCode(browseReq({ offset: '-1' }), res, next)).rejects.toThrow('offset');
        expect(mockBrowseArtistsInCodeBucket).not.toHaveBeenCalled();
      });

      // The page window is parsed BEFORE the dispatch on `code_number`, so
      // whether a malformed one is refused does not depend on an unrelated
      // parameter. Left in the browse arm only, `?limit=abc` was a 400 without
      // `code_number` and a silent 200 with it — the same input, two answers.
      // Neither service read may run: the refusal precedes both.
      it.each([
        ['limit', { limit: 'ten' }],
        ['offset', { offset: '-1' }],
      ])('rejects a malformed %s on the fully-specified lookup too', async (param, query) => {
        const res = mockResponse();

        await expect(resolveArtistByCode(browseReq({ code_number: '12', ...query }), res, next)).rejects.toThrow(param);
        expect(mockGetArtistsByCode).not.toHaveBeenCalled();
        expect(mockBrowseArtistsInCodeBucket).not.toHaveBeenCalled();
      });

      it('still requires genre_id and code_letters', async () => {
        const res = mockResponse();

        await expect(
          resolveArtistByCode({ query: { code_letters: 'BU' } } as unknown as Request, res, next)
        ).rejects.toThrow('genre_id');
        await expect(
          resolveArtistByCode({ query: { genre_id: '11' } } as unknown as Request, res, next)
        ).rejects.toThrow('code_letters');
      });
    });
  });

  // The sibling this endpoint was NOT folded into. `peekArtistNumber` reads
  // exactly two query parameters, and these pin that: it must call the service
  // with (code_letters, genre_id) and nothing else, for every call shape
  // dj-site sends -- including one carrying a stray `code_number`.
  describe('peekArtistNumber two-parameter contract (BS#2149 regression)', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      mockGenerateArtistNumber.mockResolvedValue(61);
    });

    it('calls generateArtistNumber with exactly (code_letters, genre_id)', async () => {
      const res = mockResponse();
      await peekArtistNumber({ query: { code_letters: 'BU', genre_id: '11' } } as unknown as Request, res, next);

      expect(mockGenerateArtistNumber).toHaveBeenCalledTimes(1);
      expect(mockGenerateArtistNumber.mock.calls[0]).toEqual(['BU', 11]);
      expect(res.json).toHaveBeenCalledWith({ next_code_number: 61 });
    });

    it.each([
      ['lowercase', 'ch', 'CH'],
      ['padded', ' ch ', 'CH'],
    ])(
      'previews the canonical bucket for %s code_letters, the one addArtist assigns in (BS#2199)',
      async (_label, raw, canonical) => {
        const res = mockResponse();
        await peekArtistNumber({ query: { code_letters: raw, genre_id: '15' } } as unknown as Request, res, next);

        expect(mockGenerateArtistNumber.mock.calls[0]).toEqual([canonical, 15]);
      }
    );

    it('ignores a code_number the by-code sibling would consume — same service call, same response', async () => {
      const res = mockResponse();
      await peekArtistNumber(
        { query: { code_letters: 'BU', genre_id: '11', code_number: '60' } } as unknown as Request,
        res,
        next
      );

      // Byte-identical to the two-parameter call above: the third parameter
      // reaches neither the service nor the response.
      expect(mockGenerateArtistNumber.mock.calls[0]).toEqual(['BU', 11]);
      expect(res.json).toHaveBeenCalledWith({ next_code_number: 61 });
      expect(mockGetArtistsByCode).not.toHaveBeenCalled();
    });

    it('does not route to the by-code resolver even when all three parameters are present', async () => {
      const res = mockResponse();
      await peekArtistNumber(
        { query: { code_letters: 'V/A', genre_id: '12', code_number: '0' } } as unknown as Request,
        res,
        next
      );

      expect(mockGenerateArtistNumber).toHaveBeenCalledTimes(1);
      expect(mockGetArtistsByCode).not.toHaveBeenCalled();
      expect(mockGenreExists).not.toHaveBeenCalled();
    });
  });

  describe('getRotationTracks', () => {
    const sampleProjection: RotationTrackMock[] = [
      { position: 'A1', title: 'VI Scose Poise', duration: '5:30', artists: ['Autechre'] },
      { position: 'A2', title: 'Cfern', duration: '5:11', artists: ['Autechre'] },
    ];

    beforeEach(() => {
      mockResolveRotationPickerSource.mockReset();
      mockGetRotationTracksFromRelease.mockReset();
    });

    it('returns 400 for non-numeric rotation_id', async () => {
      const req = { params: { rotation_id: 'abc' } } as unknown as Request;
      const res = mockResponse();

      await expect(getRotationTracks(req, res, next)).rejects.toThrow('positive integer');
      expect(mockResolveRotationPickerSource).not.toHaveBeenCalled();
    });

    it('returns 400 for non-positive rotation_id', async () => {
      const req = { params: { rotation_id: '0' } } as unknown as Request;
      const res = mockResponse();

      await expect(getRotationTracks(req, res, next)).rejects.toThrow('positive integer');
    });

    it.each(['42abc', '4.5', '2147483648'])(
      'returns 400 for the malformed or out-of-int4 rotation_id %s',
      async (rotation_id) => {
        const req = { params: { rotation_id } } as unknown as Request;

        await expect(getRotationTracks(req, mockResponse(), next)).rejects.toThrow('positive integer');
        expect(mockResolveRotationPickerSource).not.toHaveBeenCalled();
      }
    );

    it('returns 200 + empty array when no identity resolves (rotation missing, no album_id, or no library_identity row)', async () => {
      mockResolveRotationPickerSource.mockResolvedValue(null);
      const req = { params: { rotation_id: '42' } } as unknown as Request;
      const res = mockResponse();

      await getRotationTracks(req, res, next);

      expect(mockResolveRotationPickerSource).toHaveBeenCalledWith(42);
      expect(mockGetRotationTracksFromRelease).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
    });

    it('delegates to getRotationTracksFromRelease when identity resolves and inline tracklist is absent', async () => {
      mockResolveRotationPickerSource.mockResolvedValue({ releaseId: 4080, inlineTracklist: null });
      mockGetRotationTracksFromRelease.mockResolvedValue(sampleProjection);
      const req = { params: { rotation_id: '42' } } as unknown as Request;
      const res = mockResponse();

      await getRotationTracks(req, res, next);

      expect(mockGetRotationTracksFromRelease).toHaveBeenCalledWith(4080);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(sampleProjection);
    });

    it('short-circuits to the inline tracklist when the resolver carries one (no release fetch)', async () => {
      // BS#1185 + LML#427: when the tier-3 LML lookup returns an extended
      // result with a tracklist (Discogs hit OR MusicBrainz rescue), the
      // service projects it inline and the controller returns it directly.
      // No second LML round-trip.
      const inlineTracklist = [
        { position: '1', title: 'Tragic Magic', duration: '6:01', artists: ['Julianna Barwick & Mary Lattimore'] },
        { position: '2', title: 'For Mariko', duration: '4:18', artists: ['Julianna Barwick & Mary Lattimore'] },
      ];
      mockResolveRotationPickerSource.mockResolvedValue({ releaseId: null, inlineTracklist });
      const req = { params: { rotation_id: '42' } } as unknown as Request;
      const res = mockResponse();

      await getRotationTracks(req, res, next);

      expect(mockGetRotationTracksFromRelease).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(inlineTracklist);
    });

    it('returns 200 + empty array when the service returns null (LML 404 negative-cached)', async () => {
      mockResolveRotationPickerSource.mockResolvedValue({ releaseId: 9999999, inlineTracklist: null });
      mockGetRotationTracksFromRelease.mockResolvedValue(null);
      const req = { params: { rotation_id: '42' } } as unknown as Request;
      const res = mockResponse();

      await getRotationTracks(req, res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
    });

    it('bubbles service errors (LML 5xx, network) so transient failures surface rather than silently degrading', async () => {
      mockResolveRotationPickerSource.mockResolvedValue({ releaseId: 4080, inlineTracklist: null });
      mockGetRotationTracksFromRelease.mockRejectedValue(new Error('upstream timeout'));
      const req = { params: { rotation_id: '42' } } as unknown as Request;
      const res = mockResponse();

      await expect(getRotationTracks(req, res, next)).rejects.toThrow('upstream timeout');
    });
  });

  describe('pickAddRotationFields (BS#2109)', () => {
    // The controller's gate hands the picker the bin it already parsed.
    const pick = (body: Parameters<typeof pickAddRotationFields>[0]) => pickAddRotationFields(body, body.rotation_bin);

    it('picks album_id and rotation_bin, dropping the snapshot trio, when album_id is present', () => {
      const picked = pick({
        album_id: 5,
        rotation_bin: 'M',
        artist_name: 'Forged Artist',
        album_title: 'Forged Album',
        record_label: 'Forged Label',
      });

      expect(picked).toEqual({ album_id: 5, rotation_bin: 'M' });
    });

    it('picks the snapshot trio when album_id is absent', () => {
      const picked = pick({
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
        record_label: 'Rough Trade',
      });

      expect(picked).toEqual({
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
        record_label: 'Rough Trade',
      });
    });

    it('omits record_label from the picked fields when not supplied (album_id absent)', () => {
      const picked = pick({
        rotation_bin: 'S',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
      });

      expect(picked).toEqual({ rotation_bin: 'S', artist_name: 'Jockstrap', album_title: 'I Love You Jennifer B' });
    });

    // `album_id: null` is what `selected?.id ?? null` produces, and it must
    // behave identically to omitting the key. An `=== undefined` test took
    // the has-an-album_id branch and dropped the free text on the floor.
    it('treats an explicit album_id: null exactly as absent and still picks the snapshot trio', () => {
      const picked = pick({
        album_id: null,
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
        record_label: 'Rough Trade',
      });

      expect(picked).toEqual({
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
        record_label: 'Rough Trade',
      });
      expect(picked).not.toHaveProperty('album_id');
    });

    it('drops explicitly-null snapshot fields rather than writing NULL over them', () => {
      const picked = pick({
        album_id: null,
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
        record_label: null,
      });

      expect(picked).toEqual({ rotation_bin: 'L', artist_name: 'Jockstrap', album_title: 'I Love You Jennifer B' });
    });

    // BS#2410: the two pre-catalog FKs ride the SAME `album_id == null`
    // branch as the text trio, not both branches. On a linked add the format
    // and label come from the library row, and a rotation-side copy invites
    // the drift `record_label` would.
    it('picks format_id and label_id when album_id is absent', () => {
      const picked = pick({
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
        format_id: 3,
        label_id: 91,
      });

      expect(picked).toEqual({
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
        format_id: 3,
        label_id: 91,
      });
    });

    it('drops format_id and label_id when album_id is present, exactly like the trio', () => {
      const picked = pick({
        album_id: 5,
        rotation_bin: 'M',
        artist_name: 'Forged Artist',
        format_id: 3,
        label_id: 91,
      });

      expect(picked).toEqual({ album_id: 5, rotation_bin: 'M' });
    });

    it('drops explicitly-null FKs rather than writing NULL over them', () => {
      const picked = pick({
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
        format_id: null,
        label_id: null,
      });

      expect(picked).toEqual({ rotation_bin: 'L', artist_name: 'Jockstrap', album_title: 'I Love You Jennifer B' });
    });

    // BS#2472: `card_id` is UNCONDITIONAL — a card assignment is the
    // rotation row's own state on linked and unlinked rows alike, so
    // `album_id` does not gate it the way it gates the trio and the FKs.
    it('picks card_id on a linked add (album_id present)', () => {
      const picked = pick({ album_id: 5, rotation_bin: 'M', card_id: 7 });

      expect(picked).toEqual({ album_id: 5, rotation_bin: 'M', card_id: 7 });
    });

    it('picks card_id on an uncatalogued add (album_id absent)', () => {
      const picked = pick({
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
        card_id: 7,
      });

      expect(picked).toEqual({
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
        card_id: 7,
      });
    });

    it('drops an explicitly-null card_id exactly as absent (the selected?.id ?? null shape)', () => {
      const picked = pick({ album_id: 5, rotation_bin: 'M', card_id: null });

      expect(picked).toEqual({ album_id: 5, rotation_bin: 'M' });
    });

    // BS#2203: the picker emits the parsed bin, never the raw client value, so
    // a non-canonical spelling cannot reach the `freq` enum column.
    it.each([
      ['lowercase', 'h', 'H'],
      ['padded', ' H ', 'H'],
    ])('emits the canonical bin for a %s rotation_bin', (_label, raw, canonical) => {
      const picked = pickAddRotationFields({ album_id: 5, rotation_bin: raw as 'H' }, canonical as 'H');

      expect(picked).toEqual({ album_id: 5, rotation_bin: canonical });
    });
  });

  describe('getRotation (BS#2473 status param)', () => {
    beforeEach(() => {
      mockGetRotationFromDB.mockReset().mockResolvedValue([]);
    });

    it('omitting status calls the service with undefined (its own default is active)', async () => {
      const req = { query: {} } as unknown as Request;
      const res = mockResponse();

      await getRotation(req, res, next);

      expect(mockGetRotationFromDB).toHaveBeenCalledWith(undefined);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it.each(['active', 'killed', 'all'])('forwards a valid status=%s to the service', async (status) => {
      const req = { query: { status } } as unknown as Request;
      const res = mockResponse();

      await getRotation(req, res, next);

      expect(mockGetRotationFromDB).toHaveBeenCalledWith(status);
    });

    it('rejects an unrecognized status value', async () => {
      const req = { query: { status: 'retired' } } as unknown as Request;
      const res = mockResponse();

      await expect(getRotation(req, res, next)).rejects.toThrow('status must be one of');
      expect(mockGetRotationFromDB).not.toHaveBeenCalled();
    });
  });

  describe('addRotation (BS#2109)', () => {
    beforeEach(() => {
      mockAddToRotation.mockReset();
    });

    it('returns 400 when rotation_bin is missing', async () => {
      const req = { body: { album_id: 5 } } as unknown as Request;
      const res = mockResponse();

      await expect(addRotation(req, res, next)).rejects.toThrow('Missing Parameters');
      expect(mockAddToRotation).not.toHaveBeenCalled();
    });

    it('returns 400 when neither album_id nor the artist_name/album_title pair is given', async () => {
      const req = { body: { rotation_bin: 'M' } } as unknown as Request;
      const res = mockResponse();

      await expect(addRotation(req, res, next)).rejects.toThrow('Missing Parameters');
      expect(mockAddToRotation).not.toHaveBeenCalled();
    });

    it('returns 400 when only artist_name is given (album_title also required)', async () => {
      const req = { body: { rotation_bin: 'M', artist_name: 'Jockstrap' } } as unknown as Request;
      const res = mockResponse();

      await expect(addRotation(req, res, next)).rejects.toThrow('Missing Parameters');
      expect(mockAddToRotation).not.toHaveBeenCalled();
    });

    it('accepts a catalogued rotation add (album_id present, no free text needed)', async () => {
      mockAddToRotation.mockResolvedValue({ id: 1, album_id: 5, rotation_bin: 'M' });
      const req = { body: { album_id: 5, rotation_bin: 'M' } } as unknown as Request;
      const res = mockResponse();

      await addRotation(req, res, next);

      expect(mockAddToRotation).toHaveBeenCalledWith(
        { album_id: 5, rotation_bin: 'M' },
        { kind: 'existing_release', albumId: 5 },
        undefined
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    // BS#2203: the gate accepts these spellings, so the persisted value must be
    // the canonical bin, and the request must succeed rather than 500 on 22P02.
    it.each([
      ['lowercase', 'h'],
      ['padded', ' H '],
    ])('persists the canonical bin for a %s rotation_bin rather than 500ing', async (_label, raw) => {
      mockAddToRotation.mockResolvedValue({ id: 1, album_id: 5, rotation_bin: 'H' });
      const req = { body: { album_id: 5, rotation_bin: raw } } as unknown as Request;
      const res = mockResponse();

      await addRotation(req, res, next);

      expect(mockAddToRotation).toHaveBeenCalledWith(
        { album_id: 5, rotation_bin: 'H' },
        { kind: 'existing_release', albumId: 5 },
        undefined
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('accepts an uncatalogued rotation add (no album_id, artist_name + album_title supplied)', async () => {
      mockAddToRotation.mockResolvedValue({
        id: 2,
        album_id: null,
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
      });
      const req = {
        body: { rotation_bin: 'L', artist_name: 'Jockstrap', album_title: 'I Love You Jennifer B' },
      } as unknown as Request;
      const res = mockResponse();

      await addRotation(req, res, next);

      expect(mockAddToRotation).toHaveBeenCalledWith(
        {
          rotation_bin: 'L',
          artist_name: 'Jockstrap',
          album_title: 'I Love You Jennifer B',
        },
        { kind: 'pre_cutover' },
        undefined
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    // The `selected?.id ?? null` client shape. Before the fix this returned
    // 201 having silently discarded artist_name/album_title, leaving a row
    // that no longer identifies anything and that `PATCH .../link` cannot
    // usefully repair.
    it('accepts an uncatalogued add sent as album_id: null, keeping the free text', async () => {
      mockAddToRotation.mockResolvedValue({ id: 3, album_id: null, rotation_bin: 'L' });
      const req = {
        body: { album_id: null, rotation_bin: 'L', artist_name: 'Jockstrap', album_title: 'I Love You Jennifer B' },
      } as unknown as Request;
      const res = mockResponse();

      await addRotation(req, res, next);

      expect(mockAddToRotation).toHaveBeenCalledWith(
        {
          rotation_bin: 'L',
          artist_name: 'Jockstrap',
          album_title: 'I Love You Jennifer B',
        },
        { kind: 'pre_cutover' },
        undefined
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('returns 400 for album_id: null with no artist_name/album_title pair (does not slip past the guard)', async () => {
      const req = { body: { album_id: null, rotation_bin: 'L' } } as unknown as Request;
      const res = mockResponse();

      await expect(addRotation(req, res, next)).rejects.toThrow('Missing Parameters');
      expect(mockAddToRotation).not.toHaveBeenCalled();
    });

    it('returns 400 when rotation_bin is explicitly null', async () => {
      const req = { body: { rotation_bin: null, album_id: 5 } } as unknown as Request;
      const res = mockResponse();

      await expect(addRotation(req, res, next)).rejects.toThrow('Missing Parameters: rotation_bin');
      expect(mockAddToRotation).not.toHaveBeenCalled();
    });

    // There is no `0` sentinel on rotation.album_id — it FKs library.id,
    // a serial starting at 1. `0` is the literal payload the classic
    // /wxycdb rotation form posts; unguarded it dropped the free text and
    // then 23503'd into an opaque 500.
    it('returns 400 for album_id: 0 rather than dropping the free text into an FK violation', async () => {
      const req = {
        body: { album_id: 0, rotation_bin: 'L', artist_name: 'Jockstrap', album_title: 'I Love You Jennifer B' },
      } as unknown as Request;
      const res = mockResponse();

      await expect(addRotation(req, res, next)).rejects.toThrow('album_id must be a positive integer');
      expect(mockAddToRotation).not.toHaveBeenCalled();
    });

    it('returns 400 for a negative or non-integer album_id', async () => {
      const res = mockResponse();

      await expect(
        addRotation({ body: { album_id: -1, rotation_bin: 'L' } } as unknown as Request, res, next)
      ).rejects.toThrow('album_id must be a positive integer');
      await expect(
        addRotation({ body: { album_id: 1.5, rotation_bin: 'L' } } as unknown as Request, res, next)
      ).rejects.toThrow('album_id must be a positive integer');
      expect(mockAddToRotation).not.toHaveBeenCalled();
    });

    // Review round 3 finding 7: `Number.isInteger` tightens the pre-existing
    // catalogued path too, not just the new uncatalogued one — a numeric
    // *string* `album_id` previously inserted fine (PostgreSQL coerces on
    // the way into an `integer` column) and now 400s. Deliberately kept:
    // dj-site's `addRotationEntry` call site is typed `number` end to end
    // (`AddRotationRequest` from the shared OpenAPI contract, sourced from
    // `AlbumEntry.id: number`), so the only known caller never sends this
    // shape — see `addRotation`'s docblock.
    it('returns 400 for a numeric-string album_id rather than relying on PostgreSQL coercion', async () => {
      const res = mockResponse();

      await expect(
        addRotation({ body: { album_id: '2', rotation_bin: 'M' } } as unknown as Request, res, next)
      ).rejects.toThrow('album_id must be a positive integer');
      expect(mockAddToRotation).not.toHaveBeenCalled();
    });

    // BS#2472: an explicit card assignment rides the add, shape-guarded like
    // album_id; existence and bin agreement live in the service.
    it.each([0, -1, 1.5, '3'])('returns 400 for a non-positive-integer card_id (%p)', async (cardId) => {
      const req = { body: { album_id: 5, rotation_bin: 'M', card_id: cardId } } as unknown as Request;
      const res = mockResponse();

      await expect(addRotation(req, res, next)).rejects.toThrow('card_id must be a positive integer');
      expect(mockAddToRotation).not.toHaveBeenCalled();
    });

    it('passes card_id through to the service on a catalogued add', async () => {
      mockAddToRotation.mockResolvedValue({ id: 1, album_id: 5, rotation_bin: 'M', card_id: 7 });
      const req = { body: { album_id: 5, rotation_bin: 'M', card_id: 7 } } as unknown as Request;
      const res = mockResponse();

      await addRotation(req, res, next);

      expect(mockAddToRotation).toHaveBeenCalledWith(
        { album_id: 5, rotation_bin: 'M', card_id: 7 },
        { kind: 'existing_release', albumId: 5 },
        undefined
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('treats card_id: null exactly as absent (the selected?.id ?? null shape)', async () => {
      mockAddToRotation.mockResolvedValue({ id: 1, album_id: 5, rotation_bin: 'M', card_id: null });
      const req = { body: { album_id: 5, rotation_bin: 'M', card_id: null } } as unknown as Request;
      const res = mockResponse();

      await addRotation(req, res, next);

      expect(mockAddToRotation).toHaveBeenCalledWith(
        { album_id: 5, rotation_bin: 'M' },
        { kind: 'existing_release', albumId: 5 },
        undefined
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('maps RotationCardBinMismatchError onto the named 409 (rotation_card_bin_mismatch)', async () => {
      mockAddToRotation.mockRejectedValue(new RotationCardBinMismatchError(7, 'S', 'M'));
      const req = { body: { album_id: 5, rotation_bin: 'M', card_id: 7 } } as unknown as Request;
      const res = mockResponse();

      await addRotation(req, res, next);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ reason: 'rotation_card_bin_mismatch' }));
    });

    it('rethrows a non-card service failure untouched', async () => {
      mockAddToRotation.mockRejectedValue(new WxycError('Rotation card not found', 404));
      const req = { body: { album_id: 5, rotation_bin: 'M', card_id: 999 } } as unknown as Request;
      const res = mockResponse();

      await expect(addRotation(req, res, next)).rejects.toMatchObject({ statusCode: 404 });
    });

    describe('urls (BS#2473)', () => {
      it('parses and forwards a valid urls array on the catalogued arm', async () => {
        mockAddToRotation.mockResolvedValue({ id: 1, album_id: 5, rotation_bin: 'M' });
        const req = {
          body: { album_id: 5, rotation_bin: 'M', urls: ['https://example.com/a', 'https://example.com/b'] },
        } as unknown as Request;
        const res = mockResponse();

        await addRotation(req, res, next);

        expect(mockAddToRotation).toHaveBeenCalledWith(
          { album_id: 5, rotation_bin: 'M' },
          { kind: 'existing_release', albumId: 5 },
          ['https://example.com/a', 'https://example.com/b']
        );
        expect(res.status).toHaveBeenCalledWith(201);
      });

      it('accepts a scheme-less entry verbatim — MDs paste bare domains, the contract makes no scheme guarantee', async () => {
        mockAddToRotation.mockResolvedValue({ id: 1, album_id: 5, rotation_bin: 'M' });
        const req = {
          body: { album_id: 5, rotation_bin: 'M', urls: ['bandcamp.com/album/x', '  www.dragcity.com  '] },
        } as unknown as Request;
        const res = mockResponse();

        await addRotation(req, res, next);

        // Stored trimmed and otherwise as-is: no scheme is bound on, no
        // parse is attempted.
        expect(mockAddToRotation).toHaveBeenCalledWith(
          { album_id: 5, rotation_bin: 'M' },
          { kind: 'existing_release', albumId: 5 },
          ['bandcamp.com/album/x', 'www.dragcity.com']
        );
        expect(res.status).toHaveBeenCalledWith(201);
      });

      it.each([[42], [null], ['   ']])('rejects a non-string or blank urls entry (%p)', async (entry) => {
        const req = {
          body: { album_id: 5, rotation_bin: 'M', urls: [entry] },
        } as unknown as Request;
        const res = mockResponse();

        await expect(addRotation(req, res, next)).rejects.toThrow('non-blank strings');
        expect(mockAddToRotation).not.toHaveBeenCalled();
      });

      it('rejects more than 20 entries — the contract maxItems bound, enforced server-side', async () => {
        const req = {
          body: { album_id: 5, rotation_bin: 'M', urls: Array.from({ length: 21 }, (_, i) => `example.com/${i}`) },
        } as unknown as Request;
        const res = mockResponse();

        await expect(addRotation(req, res, next)).rejects.toThrow('at most 20 entries');
        expect(mockAddToRotation).not.toHaveBeenCalled();
      });

      it('rejects an entry longer than 2048 characters — the contract maxLength bound, enforced server-side', async () => {
        const req = {
          body: { album_id: 5, rotation_bin: 'M', urls: ['https://example.com/' + 'a'.repeat(2048)] },
        } as unknown as Request;
        const res = mockResponse();

        await expect(addRotation(req, res, next)).rejects.toThrow('at most 2048 characters');
        expect(mockAddToRotation).not.toHaveBeenCalled();
      });

      it('rejects a non-array urls value', async () => {
        const req = { body: { album_id: 5, rotation_bin: 'M', urls: 'https://example.com' } } as unknown as Request;
        const res = mockResponse();

        await expect(addRotation(req, res, next)).rejects.toThrow('urls must be an array');
        expect(mockAddToRotation).not.toHaveBeenCalled();
      });
    });

    it('returns 400 when a blank/whitespace-only artist_name or album_title is supplied', async () => {
      const res = mockResponse();

      await expect(
        addRotation(
          { body: { rotation_bin: 'L', artist_name: '   ', album_title: 'Real Title' } } as unknown as Request,
          res,
          next
        )
      ).rejects.toThrow('Missing Parameters');
      await expect(
        addRotation(
          { body: { rotation_bin: 'L', artist_name: 'Real Artist', album_title: '' } } as unknown as Request,
          res,
          next
        )
      ).rejects.toThrow('Missing Parameters');
      expect(mockAddToRotation).not.toHaveBeenCalled();
    });

    // The three snapshot columns are varchar(128). Without a guard, PG
    // raises 22001 and the librarian gets a 500 naming no field.
    it.each(['artist_name', 'album_title', 'record_label'])(
      'returns a field-naming 400 when %s exceeds 128 characters',
      async (field) => {
        const body: Record<string, unknown> = {
          rotation_bin: 'L',
          artist_name: 'Jockstrap',
          album_title: 'I Love You Jennifer B',
        };
        body[field] = 'x'.repeat(129);
        const res = mockResponse();

        await expect(addRotation({ body } as unknown as Request, res, next)).rejects.toThrow(
          `${field} exceeds the 128-character limit`
        );
        expect(mockAddToRotation).not.toHaveBeenCalled();
      }
    );

    it('accepts a snapshot field at exactly 128 characters', async () => {
      mockAddToRotation.mockResolvedValue({ id: 4, album_id: null, rotation_bin: 'L' });
      const title = 'y'.repeat(128);
      const res = mockResponse();

      await addRotation(
        { body: { rotation_bin: 'L', artist_name: 'Jockstrap', album_title: title } } as unknown as Request,
        res,
        next
      );

      expect(mockAddToRotation).toHaveBeenCalledWith(
        {
          rotation_bin: 'L',
          artist_name: 'Jockstrap',
          album_title: title,
        },
        { kind: 'pre_cutover' },
        undefined
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    // Review round 3 finding 6: `varchar(128)` is a PostgreSQL *character*
    // (code point) limit, but `String.prototype.length` counts UTF-16 code
    // units — every astral character (emoji, CJK Extension B, …) counts as
    // 2. 70 astral code points is a value PostgreSQL accepts outright, but
    // `.length` reads it as 140 and would 400 it — undercutting this
    // endpoint's own reject-over-truncate rationale (a guard that rejects
    // something PG would have stored is not the guard the docblock argues
    // for). Never the reverse: a bare `.length` only ever over-counts, so
    // there was no 22001 escape either way.
    it('accepts a 70-character astral-plane (emoji) artist_name even though .length reads it as 140', async () => {
      mockAddToRotation.mockResolvedValue({ id: 6, album_id: null, rotation_bin: 'L' });
      const astralName = '🎸'.repeat(70);
      expect(astralName.length).toBe(140);
      expect([...astralName].length).toBe(70);
      const res = mockResponse();

      await addRotation(
        {
          body: { rotation_bin: 'L', artist_name: astralName, album_title: 'I Love You Jennifer B' },
        } as unknown as Request,
        res,
        next
      );

      expect(mockAddToRotation).toHaveBeenCalledWith(
        {
          rotation_bin: 'L',
          artist_name: astralName,
          album_title: 'I Love You Jennifer B',
        },
        { kind: 'pre_cutover' },
        undefined
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('rejects a 129-code-point astral-plane artist_name', async () => {
      const astralName = '🎸'.repeat(129);
      const res = mockResponse();

      await expect(
        addRotation(
          {
            body: { rotation_bin: 'L', artist_name: astralName, album_title: 'I Love You Jennifer B' },
          } as unknown as Request,
          res,
          next
        )
      ).rejects.toThrow('artist_name exceeds the 128-character limit');
      expect(mockAddToRotation).not.toHaveBeenCalled();
    });

    it('does not length-guard the snapshot trio when album_id is present (the trio is dropped anyway)', async () => {
      mockAddToRotation.mockResolvedValue({ id: 5, album_id: 7, rotation_bin: 'M' });
      const res = mockResponse();

      await addRotation(
        { body: { album_id: 7, rotation_bin: 'M', artist_name: 'z'.repeat(500) } } as unknown as Request,
        res,
        next
      );

      expect(mockAddToRotation).toHaveBeenCalledWith(
        { album_id: 7, rotation_bin: 'M' },
        { kind: 'existing_release', albumId: 7 },
        undefined
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    // BS#2410: the pre-catalog FKs, accepted on the uncatalogued branch and
    // validated against their tables so a stale id is a named 400 rather
    // than a PG 23503 → 500.
    describe('pre-catalog FKs on the uncatalogued branch (BS#2410)', () => {
      const uncataloguedBody = (extra: Record<string, unknown>) => ({
        rotation_bin: 'L',
        artist_name: 'Jockstrap',
        album_title: 'I Love You Jennifer B',
        ...extra,
      });

      beforeEach(() => {
        mockGetFormatById.mockReset().mockResolvedValue({ id: 3, format_name: 'CD' });
        mockGetLabelById.mockReset().mockResolvedValue({ id: 91, label_name: 'Rough Trade' });
        mockAddToRotation.mockResolvedValue({ id: 9, album_id: null, rotation_bin: 'L' });
      });

      it('writes both FKs through to the insert', async () => {
        const res = mockResponse();

        await addRotation({ body: uncataloguedBody({ format_id: 3, label_id: 91 }) } as unknown as Request, res, next);

        expect(mockAddToRotation).toHaveBeenCalledWith(
          expect.objectContaining({ format_id: 3, label_id: 91 }),
          { kind: 'pre_cutover' },
          undefined
        );
        expect(res.status).toHaveBeenCalledWith(201);
      });

      it.each([
        ['format_id', 0],
        ['format_id', -1],
        ['format_id', 1.5],
        ['format_id', '3'],
        ['label_id', 0],
        ['label_id', 'ninety-one'],
      ])('returns 400 for %s: %p', async (field, value) => {
        const res = mockResponse();

        await expect(
          addRotation({ body: uncataloguedBody({ [field]: value }) } as unknown as Request, res, next)
        ).rejects.toThrow(`${field} must be a positive integer`);
        expect(mockAddToRotation).not.toHaveBeenCalled();
      });

      it('returns 400 with the established wording for a dangling format_id', async () => {
        mockGetFormatById.mockResolvedValue(undefined);
        const res = mockResponse();

        await expect(
          addRotation({ body: uncataloguedBody({ format_id: 4242 }) } as unknown as Request, res, next)
        ).rejects.toThrow('format_id does not reference an existing format');
        expect(mockAddToRotation).not.toHaveBeenCalled();
      });

      it('returns 400 with the established wording for a dangling label_id', async () => {
        mockGetLabelById.mockResolvedValue(undefined);
        const res = mockResponse();

        await expect(
          addRotation({ body: uncataloguedBody({ label_id: 4242 }) } as unknown as Request, res, next)
        ).rejects.toThrow('label_id does not reference an existing label');
        expect(mockAddToRotation).not.toHaveBeenCalled();
      });

      // Mirrors the trio's rule exactly: on a linked add the FKs are dropped
      // by `pickAddRotationFields`, so validating them would fail a request
      // over a value that is never written.
      it('does not validate the FKs when album_id is present — they are dropped anyway', async () => {
        mockAddToRotation.mockResolvedValue({ id: 10, album_id: 7, rotation_bin: 'M' });
        const res = mockResponse();

        await addRotation(
          { body: { album_id: 7, rotation_bin: 'M', format_id: 999999, label_id: 999999 } } as unknown as Request,
          res,
          next
        );

        expect(mockAddToRotation).toHaveBeenCalledWith(
          { album_id: 7, rotation_bin: 'M' },
          { kind: 'existing_release', albumId: 7 },
          undefined
        );
        expect(mockGetFormatById).not.toHaveBeenCalled();
        expect(mockGetLabelById).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(201);
      });
    });
  });

  describe('rotation cards CRUD (BS#2472)', () => {
    beforeEach(() => {
      mockListRotationCardsFromDB.mockReset();
      mockAddRotationCard.mockReset();
      mockRenameRotationCard.mockReset();
      mockDeleteRotationCardFromDB.mockReset();
    });

    describe('getRotationCards', () => {
      it('returns 200 with the service result', async () => {
        const cards = [{ id: 1, bin: 'M', number: 1, name: null, active_count: 2 }];
        mockListRotationCardsFromDB.mockResolvedValue(cards);
        const req = {} as unknown as Request;
        const res = mockResponse();

        await getRotationCards(req, res, next);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(cards);
      });
    });

    describe('addRotationCard', () => {
      it('returns 400 (not a TypeError 500) for a body-less POST', async () => {
        // Express 5 + body-parser 2.x leave `req.body` UNDEFINED for a
        // body-less or non-JSON-typed request.
        const req = {} as unknown as Request;
        const res = mockResponse();

        await expect(addRotationCard(req, res, next)).rejects.toThrow('Invalid bin');
        expect(mockAddRotationCard).not.toHaveBeenCalled();
      });

      it('returns 400 for an invalid bin', async () => {
        const req = { body: { bin: 'X' } } as unknown as Request;
        const res = mockResponse();

        await expect(addRotationCard(req, res, next)).rejects.toThrow('Invalid bin');
        expect(mockAddRotationCard).not.toHaveBeenCalled();
      });

      it('returns 400 when name is not a string', async () => {
        const req = { body: { bin: 'M', name: 42 } } as unknown as Request;
        const res = mockResponse();

        await expect(addRotationCard(req, res, next)).rejects.toThrow('name must be a string');
        expect(mockAddRotationCard).not.toHaveBeenCalled();
      });

      it('returns 200 with the created card', async () => {
        mockAddRotationCard.mockResolvedValue({ id: 5, bin: 'M', number: 3, name: 'Front row' });
        const req = { body: { bin: 'm', name: 'Front row' } } as unknown as Request;
        const res = mockResponse();

        await addRotationCard(req, res, next);

        expect(mockAddRotationCard).toHaveBeenCalledWith('M', 'Front row');
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({ id: 5, bin: 'M', number: 3, name: 'Front row' });
      });
    });

    describe('renameRotationCard', () => {
      it('returns 400 for non-numeric id parameter', async () => {
        const req = { params: { id: 'abc' }, body: { name: 'x' } } as unknown as Request;
        const res = mockResponse();

        await expect(renameRotationCard(req, res, next)).rejects.toThrow('Invalid rotation card ID');
      });

      it('returns 400 (not a destructure TypeError 500) for a body-less PATCH', async () => {
        const req = { params: { id: '5' } } as unknown as Request;
        const res = mockResponse();

        await expect(renameRotationCard(req, res, next)).rejects.toThrow('Missing Parameters: name');
        expect(mockRenameRotationCard).not.toHaveBeenCalled();
      });

      it('returns 404 when the card does not exist', async () => {
        mockRenameRotationCard.mockResolvedValue(undefined);
        const req = { params: { id: '5' }, body: { name: 'x' } } as unknown as Request;
        const res = mockResponse();

        await expect(renameRotationCard(req, res, next)).rejects.toThrow('Rotation card not found');
      });

      it('returns 200 with the renamed card', async () => {
        mockRenameRotationCard.mockResolvedValue({ id: 5, bin: 'M', number: 1, name: 'New name' });
        const req = { params: { id: '5' }, body: { name: 'New name' } } as unknown as Request;
        const res = mockResponse();

        await renameRotationCard(req, res, next);

        expect(mockRenameRotationCard).toHaveBeenCalledWith(5, 'New name');
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    describe('deleteRotationCard', () => {
      it('returns 404 when the card does not exist', async () => {
        mockDeleteRotationCardFromDB.mockResolvedValue({ outcome: 'not_found' });
        const req = { params: { id: '5' } } as unknown as Request;
        const res = mockResponse();

        await expect(deleteRotationCard(req, res, next)).rejects.toThrow('Rotation card not found');
      });

      it('returns 409 with the contract reason card_not_highest_in_bin when a higher-numbered card exists', async () => {
        mockDeleteRotationCardFromDB.mockResolvedValue({ outcome: 'not_last_in_bin' });
        const req = { params: { id: '5' } } as unknown as Request;
        const res = mockResponse();

        await deleteRotationCard(req, res, next);

        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ reason: 'card_not_highest_in_bin' }));
      });

      it('returns 409 with the contract reason card_has_active_rotations and exactly {message, reason}', async () => {
        mockDeleteRotationCardFromDB.mockResolvedValue({ outcome: 'has_active_rows', activeCount: 2 });
        const req = { params: { id: '5' } } as unknown as Request;
        const res = mockResponse();

        await deleteRotationCard(req, res, next);

        expect(res.status).toHaveBeenCalledWith(409);
        // The contract error shape carries no per-card count field — the
        // count belongs to the cards LIST response; here it rides in prose.
        const body = (res.json as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
        expect(body.reason).toBe('card_has_active_rotations');
        expect(Object.keys(body).sort()).toEqual(['message', 'reason']);
        expect(body.message).toContain('2 active rotation rows');
      });

      it('returns 204 when the card is deleted', async () => {
        mockDeleteRotationCardFromDB.mockResolvedValue({ outcome: 'deleted' });
        const req = { params: { id: '5' } } as unknown as Request;
        const res = mockResponse();
        res.end = jest.fn().mockReturnValue(res) as unknown as Response['end'];

        await deleteRotationCard(req, res, next);

        expect(res.status).toHaveBeenCalledWith(204);
        expect(res.end).toHaveBeenCalled();
      });
    });
  });

  describe('getUncataloguedRotation (BS#2109)', () => {
    beforeEach(() => {
      mockGetUncataloguedRotationFromDB.mockReset();
    });

    it('delegates to getUncataloguedRotationFromDB and returns 200', async () => {
      const rows = [{ id: 10, album_id: null, artist_name: 'Jockstrap', album_title: 'I Love You Jennifer B' }];
      mockGetUncataloguedRotationFromDB.mockResolvedValue(rows);
      const req = { query: {} } as unknown as Request;
      const res = mockResponse();

      await getUncataloguedRotation(req, res, next);

      expect(mockGetUncataloguedRotationFromDB).toHaveBeenCalledWith({
        limit: undefined,
        offset: undefined,
        status: undefined,
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(rows);
    });

    it('passes through a valid limit/offset window', async () => {
      mockGetUncataloguedRotationFromDB.mockResolvedValue([]);
      const req = { query: { limit: '50', offset: '100' } } as unknown as Request;
      const res = mockResponse();

      await getUncataloguedRotation(req, res, next);

      expect(mockGetUncataloguedRotationFromDB).toHaveBeenCalledWith({ limit: 50, offset: 100, status: undefined });
    });

    // BS#2504: `?status=` mirrors `GET /library/rotation`'s vocabulary so the
    // killed backlog — the librarian's weekly worklist — is servable
    // most-recently-killed first instead of scattered through a ~3.8k-row
    // add-date-ordered cohort the 500-row cap then truncates.
    describe('status (BS#2504)', () => {
      it.each([['active'], ['killed'], ['all']])('passes %s through to the query', async (status) => {
        mockGetUncataloguedRotationFromDB.mockResolvedValue([]);
        const req = { query: { status } } as unknown as Request;
        const res = mockResponse();

        await getUncataloguedRotation(req, res, next);

        expect(mockGetUncataloguedRotationFromDB).toHaveBeenCalledWith({
          limit: undefined,
          offset: undefined,
          status,
        });
      });

      // The parameter is optional and stays so: an omitted `status` reaches the
      // query as `undefined`, never as a controller-chosen default. The default
      // belongs to the read (see `getUncataloguedRotationFromDB`), and it is
      // `all` rather than the sibling endpoint's `active` — this endpoint's
      // back-compatible baseline is unfiltered.
      it('does not substitute a default for an omitted status', async () => {
        mockGetUncataloguedRotationFromDB.mockResolvedValue([]);
        const req = { query: { limit: '10' } } as unknown as Request;
        const res = mockResponse();

        await getUncataloguedRotation(req, res, next);

        const [args] = mockGetUncataloguedRotationFromDB.mock.calls[0] as [Record<string, unknown>];
        expect(args.status).toBeUndefined();
      });

      it.each([['inactive'], ['KILLED'], [''], ['dead']])('returns 400 for status=%s', async (status) => {
        const req = { query: { status } } as unknown as Request;
        const res = mockResponse();

        await expect(getUncataloguedRotation(req, res, next)).rejects.toThrow('status must be one of');
        expect(mockGetUncataloguedRotationFromDB).not.toHaveBeenCalled();
      });

      // Express's `simple` query parser yields string[] for a repeated key,
      // which `.includes` rejects — a 400 rather than a driver-level 500.
      it('returns 400 for a repeated status', async () => {
        const req = { query: { status: ['active', 'killed'] } } as unknown as Request;
        const res = mockResponse();

        await expect(getUncataloguedRotation(req, res, next)).rejects.toThrow('status must be one of');
        expect(mockGetUncataloguedRotationFromDB).not.toHaveBeenCalled();
      });
    });

    it.each(['0', '501', 'abc', '10abc', '1.5', '-1'])('returns 400 for limit=%s', async (limit) => {
      const req = { query: { limit } } as unknown as Request;
      const res = mockResponse();

      await expect(getUncataloguedRotation(req, res, next)).rejects.toThrow('limit must be an integer');
      expect(mockGetUncataloguedRotationFromDB).not.toHaveBeenCalled();
    });

    it('returns 400 for a malformed offset', async () => {
      const req = { query: { offset: '10abc' } } as unknown as Request;
      const res = mockResponse();

      await expect(getUncataloguedRotation(req, res, next)).rejects.toThrow('offset must be a non-negative integer');
      expect(mockGetUncataloguedRotationFromDB).not.toHaveBeenCalled();
    });
  });

  describe('getRotationRow (BS#2410)', () => {
    // Ten keys, not eight: the BS#2409 pre-catalog FKs joined the published
    // projection in BS#2410. Spelled out rather than derived so this suite
    // fails if the shared service double and the real projection ever part.
    const uncataloguedRow = {
      id: 7007,
      album_id: null,
      rotation_bin: 'L',
      add_date: '2026-09-01',
      kill_date: null,
      artist_name: 'Jockstrap',
      album_title: 'I Love You Jennifer B',
      record_label: 'Rough Trade',
      format_id: 2,
      label_id: 91,
    };

    beforeEach(() => {
      mockGetRotationRowFromDB.mockReset();
    });

    it('returns the row for an unlinked rotation id', async () => {
      mockGetRotationRowFromDB.mockResolvedValue(uncataloguedRow);
      const req = { params: { id: '7007' } } as unknown as Request;
      const res = mockResponse();

      await getRotationRow(req, res, next);

      expect(mockGetRotationRowFromDB).toHaveBeenCalledWith(7007);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(uncataloguedRow);
    });

    // The referent rule at the controller boundary: a LINKED row still
    // publishes its own pre-catalog `format_id`/`label_id` — typically NULL —
    // not the linked release's. The sibling `GET /library/rotation` means the
    // opposite by the same key name, so this is pinned rather than assumed.
    it('returns a linked row, publishing its own pre-catalog fields and not those of the library release', async () => {
      const linkedRow = { ...uncataloguedRow, album_id: 5, format_id: null, label_id: null };
      mockGetRotationRowFromDB.mockResolvedValue(linkedRow);
      const req = { params: { id: '7007' } } as unknown as Request;
      const res = mockResponse();

      await getRotationRow(req, res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(linkedRow);
      const body = (res.json as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
      expect(body.album_id).toBe(5);
      expect(body.format_id).toBeNull();
      expect(body.label_id).toBeNull();
    });

    it('returns 404 when no rotation row carries that id', async () => {
      mockGetRotationRowFromDB.mockResolvedValue(undefined);
      const req = { params: { id: '999999' } } as unknown as Request;
      const res = mockResponse();

      await expect(getRotationRow(req, res, next)).rejects.toThrow('Rotation entry not found');
      expect(res.json).not.toHaveBeenCalled();
    });

    // Same strict spelling every other `/library/:id` read uses — `Number()`
    // would alias '1e21', '0x2a', ' 42 ' and '007' onto one resource.
    it.each(['abc', '42abc', '0', '-1', '1.5', '007', ' 42 ', '0x2a'])(
      'returns 400 for the malformed id %p without reaching the service',
      async (id) => {
        const req = { params: { id } } as unknown as Request;
        const res = mockResponse();

        await expect(getRotationRow(req, res, next)).rejects.toThrow('Invalid rotation ID');
        expect(mockGetRotationRowFromDB).not.toHaveBeenCalled();
      }
    );
  });

  describe('linkRotationToAlbum (BS#2109)', () => {
    beforeEach(() => {
      mockLinkRotationToAlbum.mockReset();
    });

    it('returns 400 for a non-numeric rotation_id', async () => {
      const req = { params: { rotation_id: 'abc' }, body: { album_id: 5 } } as unknown as Request;
      const res = mockResponse();

      await expect(linkRotationToAlbum(req, res, next)).rejects.toThrow('positive integer');
      expect(mockLinkRotationToAlbum).not.toHaveBeenCalled();
    });

    it('returns 400 for a non-positive rotation_id', async () => {
      const req = { params: { rotation_id: '0' }, body: { album_id: 5 } } as unknown as Request;
      const res = mockResponse();

      await expect(linkRotationToAlbum(req, res, next)).rejects.toThrow('positive integer');
    });

    it('returns 400 for a rotation_id past int4 rather than reaching Postgres', async () => {
      const req = { params: { rotation_id: '2147483648' }, body: { album_id: 5 } } as unknown as Request;

      await expect(linkRotationToAlbum(req, mockResponse(), next)).rejects.toThrow('positive integer');
      expect(mockLinkRotationToAlbum).not.toHaveBeenCalled();
    });

    // `parseInt('42abc', 10)` is 42, so the pre-fix parse let
    // `/library/rotation/42abc/link` mutate rotation 42.
    it.each(['42abc', ' 42', '4.5', '+42', '0x2a', '1e3'])(
      'returns 400 for the malformed rotation_id %s rather than coercing it',
      async (rotation_id) => {
        const req = { params: { rotation_id }, body: { album_id: 5 } } as unknown as Request;
        const res = mockResponse();

        await expect(linkRotationToAlbum(req, res, next)).rejects.toThrow('positive integer');
        expect(mockLinkRotationToAlbum).not.toHaveBeenCalled();
      }
    );

    it('returns 400 when album_id is missing', async () => {
      const req = { params: { rotation_id: '42' }, body: {} } as unknown as Request;
      const res = mockResponse();

      await expect(linkRotationToAlbum(req, res, next)).rejects.toThrow('Missing Parameters');
      expect(mockLinkRotationToAlbum).not.toHaveBeenCalled();
    });

    it('returns 400 for an album_id past int4 rather than reaching Postgres', async () => {
      const req = { params: { rotation_id: '42' }, body: { album_id: 2147483648 } } as unknown as Request;

      await expect(linkRotationToAlbum(req, mockResponse(), next)).rejects.toThrow(
        expect.objectContaining({ message: 'album_id must be a positive integer', statusCode: 400 })
      );
      expect(mockLinkRotationToAlbum).not.toHaveBeenCalled();
    });

    // BS#2410: the flowsheet-resolution count reaches the controller on the
    // `linked` outcome and must NOT reach the client — `res.json` is asserted
    // whole rather than with `objectContaining`, so a stray key fails here.
    it('returns 200 with the updated row on success, without the flowsheet-resolution count', async () => {
      mockLinkRotationToAlbum.mockResolvedValue({
        outcome: 'linked',
        rotation: { id: 42, album_id: 5, artist_name: null, album_title: null, record_label: null },
        flowsheetRowsLinked: 3,
      });
      const req = { params: { rotation_id: '42' }, body: { album_id: 5 } } as unknown as Request;
      const res = mockResponse();

      await linkRotationToAlbum(req, res, next);

      expect(mockLinkRotationToAlbum).toHaveBeenCalledWith(42, 5);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        id: 42,
        album_id: 5,
        artist_name: null,
        album_title: null,
        record_label: null,
      });
    });

    it('returns 404 when the rotation row does not exist', async () => {
      mockLinkRotationToAlbum.mockResolvedValue({ outcome: 'rotation_not_found' });
      const req = { params: { rotation_id: '42' }, body: { album_id: 5 } } as unknown as Request;
      const res = mockResponse();

      await expect(linkRotationToAlbum(req, res, next)).rejects.toThrow('Rotation entry not found');
    });

    it('returns 404 when the album does not exist', async () => {
      mockLinkRotationToAlbum.mockResolvedValue({ outcome: 'album_not_found' });
      const req = { params: { rotation_id: '42' }, body: { album_id: 999999 } } as unknown as Request;
      const res = mockResponse();

      await expect(linkRotationToAlbum(req, res, next)).rejects.toThrow('Album not found');
    });

    it('returns 409 when the rotation row is already linked (rejects double-linking)', async () => {
      mockLinkRotationToAlbum.mockResolvedValue({ outcome: 'already_linked' });
      const req = { params: { rotation_id: '42' }, body: { album_id: 5 } } as unknown as Request;
      const res = mockResponse();

      await expect(linkRotationToAlbum(req, res, next)).rejects.toMatchObject({
        message: 'Rotation entry is already linked to a library release',
        statusCode: 409,
        code: undefined,
      });
    });

    it('returns 409 with its own message, and no reason code, for a moved-away row', async () => {
      mockLinkRotationToAlbum.mockResolvedValue({ outcome: 'moved' });
      const req = { params: { rotation_id: '42' }, body: { album_id: 5 } } as unknown as Request;
      const res = mockResponse();

      const err = await linkRotationToAlbum(req, res, next).catch((e) => e);

      expect(err.message).toBe(
        'This rotation entry was moved to another bin. Link the entry in its current bin instead.'
      );
      expect(err.statusCode).toBe(409);
      expect(err.code).toBeUndefined();
    });
  });

  describe('setAlbumUrls (PUT /library/:id/urls, BS#2491)', () => {
    beforeEach(() => {
      mockLibraryRowExists.mockReset();
      mockSetLibraryUrls.mockReset();
    });

    it('returns 400 for a non-numeric id parameter', async () => {
      const req = { params: { id: 'abc' }, body: { urls: [] } } as unknown as Request;
      const res = mockResponse();
      await expect(setAlbumUrls(req, res, next)).rejects.toThrow('Invalid album ID');
    });

    it('returns 400 when urls is not an array', async () => {
      const req = { params: { id: '42' }, body: {} } as unknown as Request;
      const res = mockResponse();
      await expect(setAlbumUrls(req, res, next)).rejects.toThrow('urls must be an array');
      expect(mockSetLibraryUrls).not.toHaveBeenCalled();
    });

    it('returns 404 when the release does not exist', async () => {
      mockLibraryRowExists.mockResolvedValue(false);
      const req = { params: { id: '999' }, body: { urls: ['https://a.example'] } } as unknown as Request;
      const res = mockResponse();
      await expect(setAlbumUrls(req, res, next)).rejects.toThrow('No catalog album for that id');
      expect(mockSetLibraryUrls).not.toHaveBeenCalled();
    });

    it('writes the links and returns 200 with the re-read album', async () => {
      mockLibraryRowExists.mockResolvedValue(true);
      mockSetLibraryUrls.mockResolvedValue(fullAlbum);
      const req = {
        params: { id: '42' },
        body: { urls: ['https://www.discogs.com/release/3', '  https://a.example  '] },
      } as unknown as Request;
      const res = mockResponse();

      await setAlbumUrls(req, res, next);

      // urls are trimmed and passed through to the service, replace-wholesale.
      expect(mockSetLibraryUrls).toHaveBeenCalledWith(42, ['https://www.discogs.com/release/3', 'https://a.example']);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(fullAlbum);
    });
  });

  describe('updateAlbum', () => {
    const existingRow = {
      id: 42,
      artist_id: 7,
      genre_id: 11,
      format_id: 1,
      album_title: 'DOGA',
      label: 'Sonamos',
      label_id: 10,
      alternate_artist_name: null,
      album_artist: null,
      disc_quantity: 1,
      code_number: 3,
      code_volume_letters: null,
      artist_name: 'Juana Molina',
      discogs_unavailable: false,
      discogs_unavailable_note: null,
    };

    // `never`: the request is deliberately partial, and `updateAlbum`'s typed body would reject it.
    const reqFor = (body: Record<string, unknown>) => ({ params: { id: '42' }, body }) as never;

    beforeEach(() => {
      jest.clearAllMocks();
      mockIsLmlConfigured.mockReturnValue(false);
      mockGetLibraryRowById.mockResolvedValue(existingRow);
      mockUpdateAlbumInDB.mockResolvedValue({ id: 42 });
      mockGetFormatById.mockResolvedValue({ id: 1, format_name: 'CD' });
      mockGetAlbumFromDB.mockResolvedValue(fullAlbum);
      mockGetArtistNameById.mockResolvedValue('Juana Molina');
      mockArtistExistsInGenre.mockResolvedValue(true);
      // Default: the destination slot is free, so tests that touch genre_id
      // only incidentally don't have to mock this themselves.
      mockFindLibrarySlotOccupant.mockResolvedValue(undefined);
    });

    describe('album_artist (BS#2004)', () => {
      it.each([
        ['writes a credited album artist', 'Kruder & Dorfmeister', 'Kruder & Dorfmeister'],
        ['trims surrounding whitespace', '  Kruder & Dorfmeister  ', 'Kruder & Dorfmeister'],
        ['clears the field with an explicit null', null, null],
        ['clears the field with an empty string', '', null],
      ])('%s', async (_label, album_artist, expected) => {
        // The fixture stores null, and clearing null is a no-op (#1555), so
        // seed a stale value for the clearing rows to have something to clear.
        mockGetLibraryRowById.mockResolvedValue({ ...existingRow, album_artist: 'Stale Credit' });
        const res = mockResponse();

        await updateAlbum(reqFor({ album_artist }), res, next);

        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(42, expect.objectContaining({ album_artist: expected }));
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('is a no-op when the submitted value already matches the stored one (#1555)', async () => {
        const res = mockResponse();

        await updateAlbum(reqFor({ album_artist: null }), res, next);

        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it.each([
        [
          'returns 400 for an over-length album_artist (>128 chars)',
          'a'.repeat(129),
          'album_artist must be 128 characters or fewer',
        ],
        ['returns 400 for a non-string album_artist', 42, 'album_artist must be a string or null'],
      ])('%s', async (_label, album_artist, message) => {
        const res = mockResponse();

        await expect(updateAlbum(reqFor({ album_artist }), res, next)).rejects.toThrow(message);
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });
    });

    // Clients branch on the code, not the English message: the classic release
    // editor shows its own plain-language refusal for this case.
    describe('artist-not-in-genre refusal code', () => {
      it.each([
        ['a genre-only move', { genre_id: 15 }],
        ['an artist move', { artist_id: 55 }],
      ])('refuses %s with 400 artist_not_in_genre and the unchanged message', async (_label, body) => {
        mockArtistExistsInGenre.mockResolvedValue(false);
        const res = mockResponse();

        await expect(updateAlbum(reqFor(body), res, next)).rejects.toMatchObject({
          statusCode: 400,
          code: 'artist_not_in_genre',
          message: 'Artist is not catalogued in the selected genre',
        });
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });
    });

    describe('format_id existence guard (#1550)', () => {
      it('returns 400 when format_id does not reference an existing format', async () => {
        mockGetFormatById.mockResolvedValue(undefined);
        const res = mockResponse();

        await expect(updateAlbum(reqFor({ format_id: 99999999 }), res, next)).rejects.toThrow(
          'format_id does not reference an existing format'
        );
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it('does not create an orphan label when an invalid format_id is combined with a new label', async () => {
        mockGetFormatById.mockResolvedValue(undefined);
        const res = mockResponse();

        await expect(updateAlbum(reqFor({ format_id: 99999999, label: 'Brand New Label' }), res, next)).rejects.toThrow(
          'format_id does not reference an existing format'
        );
        // format_id is validated before the label upsert, so no labels row is stranded.
        expect(mockCreateLabel).not.toHaveBeenCalled();
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it('accepts a format_id that references an existing format', async () => {
        mockGetFormatById.mockResolvedValue({ id: 2, format_name: 'Vinyl' });
        const res = mockResponse();

        await updateAlbum(reqFor({ format_id: 2 }), res, next);

        expect(mockGetFormatById).toHaveBeenCalledWith(2);
        expect(mockUpdateAlbumInDB).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    describe('over-length string guards (#1551)', () => {
      it('returns 400 for an over-length album_title (>128 chars)', async () => {
        const res = mockResponse();

        await expect(updateAlbum(reqFor({ album_title: 'a'.repeat(129) }), res, next)).rejects.toThrow(
          'album_title must be 128 characters or fewer'
        );
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it('returns 400 for an over-length alternate_artist_name (>128 chars)', async () => {
        const res = mockResponse();

        await expect(updateAlbum(reqFor({ alternate_artist_name: 'a'.repeat(129) }), res, next)).rejects.toThrow(
          'alternate_artist_name must be 128 characters or fewer'
        );
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      // BS#2004 review (finding 3): PATCH alternate_artist_name now measures in
      // code points, matching Postgres varchar(128) and the rest of this file --
      // not UTF-16 `.length`. An astral-heavy value over 128 UTF-16 units but
      // within 128 code points is stored, not rejected.
      it('accepts an alternate_artist_name of 128 code points even when it exceeds 128 UTF-16 units', async () => {
        const value = '\u{1D400}'.repeat(128); // 128 code points, 256 UTF-16 units
        expect(value.length).toBe(256);
        const res = mockResponse();

        await updateAlbum(reqFor({ alternate_artist_name: value }), res, next);

        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(42, expect.objectContaining({ alternate_artist_name: value }));
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('returns 400 for an over-length label (>128 chars) without upserting it', async () => {
        const res = mockResponse();

        await expect(updateAlbum(reqFor({ label: 'a'.repeat(129) }), res, next)).rejects.toThrow(
          'label must be 128 characters or fewer'
        );
        expect(mockCreateLabel).not.toHaveBeenCalled();
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it.each([
        ['label', 128, 'label must be 128 characters or fewer'],
        ['discogsUnavailableNote', 500, 'discogsUnavailableNote must be at most 500 characters'],
      ])('%s bound counts code points: accepts %i astral, rejects one more', async (field, max, message) => {
        // An accepted label is upserted and its id read back, so this row needs
        // its own createLabel result rather than one left over from another describe.
        mockCreateLabel.mockResolvedValue({ id: 99 });
        const extra = field === 'discogsUnavailableNote' ? { discogsUnavailable: true } : {};
        await updateAlbum(reqFor({ ...extra, [field]: '😀'.repeat(max) }), mockResponse(), next);
        expect(mockUpdateAlbumInDB).toHaveBeenCalled();

        mockUpdateAlbumInDB.mockClear();
        await expect(
          updateAlbum(reqFor({ ...extra, [field]: '😀'.repeat(max + 1) }), mockResponse(), next)
        ).rejects.toThrow(message);
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it('accepts an exactly-128-char album_title', async () => {
        const res = mockResponse();

        await updateAlbum(reqFor({ album_title: 'a'.repeat(128) }), res, next);

        expect(mockUpdateAlbumInDB).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    describe('no-op short-circuit (#1555)', () => {
      it('returns 200 without running the UPDATE when artist_id is unchanged', async () => {
        const res = mockResponse();

        await updateAlbum(reqFor({ artist_id: 7 }), res, next);

        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(fullAlbum);
      });

      it('returns 200 without running the UPDATE when the submitted album_title equals the stored value', async () => {
        const res = mockResponse();

        await updateAlbum(reqFor({ album_title: 'DOGA' }), res, next);

        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('runs the UPDATE when a field actually changes', async () => {
        const res = mockResponse();

        await updateAlbum(reqFor({ album_title: 'A Different Title' }), res, next);

        expect(mockUpdateAlbumInDB).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });

      // BS#2564: the field this comparison needs is only in the pre-edit row
      // because `getLibraryRowById` selects it. Without that column
      // `existing.code_volume_letters` is `undefined`, a resubmitted 'A'
      // compares unequal, and a full-record Save runs an UPDATE whose SET list
      // includes album_title — advancing the catalog watermark and forcing
      // every iOS / dj-site poller into a full re-download for a write that
      // changed nothing. (The service-side select is pinned end-to-end in
      // tests/integration/library-update.spec.js; this case pins the
      // controller's half.)
      it('returns 200 without running the UPDATE when the submitted code_volume_letters equals the stored value', async () => {
        mockGetLibraryRowById.mockResolvedValue({ ...existingRow, code_volume_letters: 'A' });
        const res = mockResponse();

        await updateAlbum(reqFor({ album_title: existingRow.album_title, code_volume_letters: 'A' }), res, next);

        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    describe('enrichment repair on identity change (#1549)', () => {
      it('does not null enrichment columns when LML is unconfigured', async () => {
        mockIsLmlConfigured.mockReturnValue(false);
        const res = mockResponse();

        await updateAlbum(reqFor({ album_title: 'A New Title' }), res, next);

        // Two-arg call, no resetEnrichment flag: updateAlbumInDB never NULLs
        // on_streaming / artwork_url / canonical_entity_*.
        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(42, expect.objectContaining({ album_title: 'A New Title' }));
        expect(mockUpdateAlbumInDB.mock.calls[0]).toHaveLength(2);
        // LML unconfigured -> no re-enrichment fired, so nothing is wiped or rewritten.
        expect(mockUpdateOnStreaming).not.toHaveBeenCalled();
        expect(mockUpdateArtworkUrl).not.toHaveBeenCalled();
        expect(mockUpdateCanonicalEntity).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('preserves prior enrichment when the identity re-lookup finds no match', async () => {
        mockIsLmlConfigured.mockReturnValue(true);
        mockCheckStreamingAvailability.mockResolvedValue({ on_streaming: null });
        mockLookupMetadata.mockResolvedValue(null); // no match: coordinator returns null
        const res = mockResponse();

        await updateAlbum(reqFor({ album_title: 'A New Title' }), res, next);
        // Drain the fire-and-forget canonical-entity lookup before asserting.
        await new Promise((r) => setImmediate(r));

        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(42, expect.objectContaining({ album_title: 'A New Title' }));
        expect(mockUpdateAlbumInDB.mock.calls[0]).toHaveLength(2);
        // A no-match re-lookup writes nothing, so the prior artwork / streaming /
        // canonical values survive the edit instead of being NULLed-and-abandoned.
        expect(mockUpdateOnStreaming).not.toHaveBeenCalled();
        expect(mockUpdateArtworkUrl).not.toHaveBeenCalled();
        expect(mockUpdateCanonicalEntity).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('swaps in the newly looked-up artwork/streaming when the re-lookup matches', async () => {
        mockIsLmlConfigured.mockReturnValue(true);
        mockCheckStreamingAvailability.mockResolvedValue({ on_streaming: true });
        mockLookupMetadata.mockResolvedValue({
          search_type: 'direct',
          results: [{ artwork: { artwork_url: 'https://i.discogs.com/new.jpg' } }],
        });
        const res = mockResponse();

        await updateAlbum(reqFor({ album_title: 'A New Title' }), res, next);
        await new Promise((r) => setImmediate(r));

        expect(mockUpdateOnStreaming).toHaveBeenCalledWith(42, true);
        expect(mockUpdateArtworkUrl).toHaveBeenCalledWith(42, 'https://i.discogs.com/new.jpg');
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    // BS#1281 (Not-on-Discogs 1a): PATCH /library/:id accepts the MD's
    // discogs_unavailable write surface. The DB-tier behaviors (column
    // defaults, CHECK constraint, migration idempotency — issue tests 1–3)
    // are covered by the migrate-dryrun + integration CI tiers; these unit
    // tests cover the handler contract (issue tests 4–6 plus input validation).
    describe('discogs_unavailable', () => {
      it('persists a discogsUnavailable + note round-trip (issue test 4)', async () => {
        const res = mockResponse();
        await updateAlbum(reqFor({ discogsUnavailable: true, discogsUnavailableNote: 'embargoed promo' }), res, next);

        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(
          42,
          expect.objectContaining({ discogs_unavailable: true, discogs_unavailable_note: 'embargoed promo' })
        );
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('clears any note when discogsUnavailable is set false with the note omitted (issue test 5)', async () => {
        // Start from a flagged row that HAS a note, so clearing it is an
        // observable UPDATE rather than a no-op the #1555 short-circuit skips.
        mockGetLibraryRowById.mockResolvedValue({
          ...existingRow,
          discogs_unavailable: true,
          discogs_unavailable_note: 'was embargoed',
        });
        const res = mockResponse();
        await updateAlbum(reqFor({ discogsUnavailable: false }), res, next);

        const updates = mockUpdateAlbumInDB.mock.calls[0][1];
        expect(updates).toMatchObject({ discogs_unavailable: false, discogs_unavailable_note: null });
      });

      it('drops a client-supplied lastDiscogsRecheckAt — server-write-only (issue test 6)', async () => {
        const res = mockResponse();
        await updateAlbum(
          reqFor({ discogsUnavailable: true, lastDiscogsRecheckAt: '2020-01-01T00:00:00Z' }),
          res,
          next
        );

        const updates = mockUpdateAlbumInDB.mock.calls[0][1];
        expect(updates).not.toHaveProperty('last_discogs_recheck_at');
        expect(updates).toMatchObject({ discogs_unavailable: true });
      });

      it('rejects a non-null note contradicting discogsUnavailable: false (flag⟺note invariant)', async () => {
        const res = mockResponse();
        await expect(
          updateAlbum(reqFor({ discogsUnavailable: false, discogsUnavailableNote: 'still embargoed' }), res, next)
        ).rejects.toThrow(/discogsUnavailable/);
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it('rejects a non-boolean discogsUnavailable', async () => {
        const res = mockResponse();
        await expect(updateAlbum(reqFor({ discogsUnavailable: 'yes' }), res, next)).rejects.toThrow(
          /discogsUnavailable must be a boolean/
        );
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it('rejects a note longer than 500 characters', async () => {
        const res = mockResponse();
        await expect(
          updateAlbum(reqFor({ discogsUnavailable: true, discogsUnavailableNote: 'x'.repeat(501) }), res, next)
        ).rejects.toThrow(/500/);
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it('adds a note to an already-flagged row when only the note is supplied', async () => {
        mockGetLibraryRowById.mockResolvedValue({ ...existingRow, discogs_unavailable: true });
        const res = mockResponse();
        await updateAlbum(reqFor({ discogsUnavailableNote: 'audience-segment only' }), res, next);

        const updates = mockUpdateAlbumInDB.mock.calls[0][1];
        expect(updates).toMatchObject({ discogs_unavailable_note: 'audience-segment only' });
        expect(updates).not.toHaveProperty('discogs_unavailable');
      });

      it('rejects a note on a not-yet-flagged row when the flag is omitted', async () => {
        // existingRow.discogs_unavailable === false and the body does not flip it.
        const res = mockResponse();
        await expect(updateAlbum(reqFor({ discogsUnavailableNote: 'orphan note' }), res, next)).rejects.toThrow(
          /discogsUnavailable/
        );
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it('accepts a discogs-unavailable-only PATCH (satisfies the at-least-one-field guard)', async () => {
        const res = mockResponse();
        await updateAlbum(reqFor({ discogsUnavailable: true }), res, next);

        expect(res.status).toHaveBeenCalledWith(200);
        const updates = mockUpdateAlbumInDB.mock.calls[0][1];
        expect(updates).toMatchObject({ discogs_unavailable: true });
        // Flag-only (note untouched) leaves the existing note intact.
        expect(updates).not.toHaveProperty('discogs_unavailable_note');
      });
    });

    // BS#2564 finding 2: a code_number riding alongside an artist_id move
    // wins over the pre-existing auto-regenerate (issue 7) only when it
    // DIFFERS from the stored value. A differing value is the operator naming
    // the destination shelf; an echo of the stored value is what a
    // full-record resubmit sends whether or not the operator touched the
    // field, so it must still fall through to the collision regenerate.
    describe('artist move with an explicit code_number (BS#2564 finding 2)', () => {
      // `clearMocks: true` (jest.unit.config.ts) is mockClear semantics: it
      // drops recorded calls but leaves implementations installed, so the
      // values these tests set would otherwise leak into every later test in
      // the file — including a future artist-move test, which would inherit a
      // phantom collision. Reset them at the block boundary.
      afterEach(() => {
        mockAlbumCodeNumberTaken.mockReset();
        mockGenerateAlbumCodeNumber.mockReset();
      });

      it('a code_number differing from the stored value is written verbatim, never consulting the auto-regenerate', async () => {
        // Rigged to prove the auto-regenerate path is never reached: if it
        // fired, albumCodeNumberTaken would report a collision and
        // generateAlbumCodeNumber would overwrite the explicit 5 with 999.
        mockAlbumCodeNumberTaken.mockResolvedValue(true);
        mockGenerateAlbumCodeNumber.mockResolvedValue(999);
        const res = mockResponse();

        await updateAlbum(reqFor({ artist_id: 55, code_number: 5 }), res, next);

        expect(mockAlbumCodeNumberTaken).not.toHaveBeenCalled();
        expect(mockGenerateAlbumCodeNumber).not.toHaveBeenCalled();
        // BS#2579: written verbatim, but no longer unchecked -- the final slot is looked up.
        expect(mockFindLibrarySlotOccupant).toHaveBeenCalledWith(55, 11, 5, null, 42);
        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(
          42,
          expect.objectContaining({ artist_id: 55, code_number: 5 })
        );
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('refuses a differing code_number whose destination slot is occupied (409)', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue({ id: 99 });

        await expect(
          updateAlbum(reqFor({ artist_id: 55, code_number: 5 }), mockResponse(), next)
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'library_slot_conflict',
        });
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it('a code_number that merely echoes the stored value still regenerates on a collision', async () => {
        // The dj-site full-record-Save shape: the operator moved only the
        // artist, but the body carries the row's own code_number because every
        // read response emits it. The destination artist already owns that
        // number, so the move must still burn the next one in its sequence
        // instead of 409ing on the final-slot check (BS#2579).
        mockAlbumCodeNumberTaken.mockResolvedValue(true);
        mockGenerateAlbumCodeNumber.mockResolvedValue(9);
        const res = mockResponse();

        await updateAlbum(reqFor({ artist_id: 55, code_number: existingRow.code_number }), res, next);

        expect(mockAlbumCodeNumberTaken).toHaveBeenCalledWith(55, 11, existingRow.code_number, null, 42);
        // BS#2587: the regenerate is scoped to the effective genre -- here the
        // request carries no genre_id, so it falls back to the existing row's
        // genre (11), not a genre-blind MAX across every genre the artist owns.
        expect(mockGenerateAlbumCodeNumber).toHaveBeenCalledWith(55, 11);
        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(
          42,
          expect.objectContaining({ artist_id: 55, code_number: 9 })
        );
        expect(res.status).toHaveBeenCalledWith(200);
      });

      // BS#2587: `genre_id` is itself in `UPDATABLE_ALBUM_FIELDS`, so a single
      // PATCH can move both the artist and the genre at once. The regenerate
      // must scope to the DESTINATION genre the request names, not the row's
      // stored genre -- reading `existing.genre_id` here would re-file the
      // release onto the shelf it is leaving.
      // Finding 7: this is also the "does not 409" case for the genre-move
      // occupancy guard below -- the guard runs (genre_id 15 differs from
      // the stored 11) AFTER the regenerate, so it must see the REGENERATED
      // 9, not the stale existingRow.code_number 3, and (per the default
      // `mockFindLibrarySlotOccupant` free-slot stub in `beforeEach`) find no
      // occupant there and let the write through rather than 409ing on a
      // slot the release isn't even landing on.
      it('an artist move that also changes genre regenerates against the destination genre, not the stored one', async () => {
        mockAlbumCodeNumberTaken.mockResolvedValue(true);
        mockGenerateAlbumCodeNumber.mockResolvedValue(9);
        const res = mockResponse();

        await updateAlbum(reqFor({ artist_id: 55, genre_id: 15, code_number: existingRow.code_number }), res, next);

        expect(mockGenerateAlbumCodeNumber).toHaveBeenCalledWith(55, 15);
        expect(mockFindLibrarySlotOccupant).toHaveBeenCalledWith(55, 15, 9, existingRow.code_volume_letters, 42);
        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(
          42,
          expect.objectContaining({ artist_id: 55, genre_id: 15, code_number: 9 })
        );
        expect(res.status).toHaveBeenCalledWith(200);
      });

      // BS#2579: the collision lookup is keyed on the DESTINATION slot, so it
      // takes the effective genre and the effective volume letters, not the
      // stored ones. A regression to `existing.genre_id` or
      // `existing.code_volume_letters` gives the same regenerate on an empty
      // shelf, so only these argument assertions catch it.
      it.each([
        { name: 'genre_id only', body: { genre_id: 15 }, genreId: 15, letters: null },
        { name: 'code_volume_letters only', body: { code_volume_letters: 'A' }, genreId: 11, letters: 'A' },
        { name: 'both', body: { genre_id: 15, code_volume_letters: 'A' }, genreId: 15, letters: 'A' },
      ])(
        'an artist move changing $name looks up the effective destination slot',
        async ({ body, genreId, letters }) => {
          mockAlbumCodeNumberTaken.mockResolvedValue(false);

          await updateAlbum(
            reqFor({ artist_id: 55, code_number: existingRow.code_number, ...body }),
            mockResponse(),
            next
          );

          expect(mockAlbumCodeNumberTaken).toHaveBeenCalledWith(55, genreId, existingRow.code_number, letters, 42);
        }
      );

      it('an echoed code_number is kept when the destination artist has no collision', async () => {
        mockAlbumCodeNumberTaken.mockResolvedValue(false);
        mockGenerateAlbumCodeNumber.mockResolvedValue(999);
        const res = mockResponse();

        await updateAlbum(reqFor({ artist_id: 55, code_number: existingRow.code_number }), res, next);

        expect(mockGenerateAlbumCodeNumber).not.toHaveBeenCalled();
        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(
          42,
          expect.objectContaining({ artist_id: 55, code_number: existingRow.code_number })
        );
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    // BS#2587 review finding 1: a genre-touching move (genre-only, or riding
    // alongside an artist move) now refuses when the destination shelf slot
    // -- the REAL tuple `(artist_id, genre_id, code_number,
    // code_volume_letters)` -- is already occupied, instead of silently
    // filing a second release into the same physical slot. An earlier
    // revision of this fix left genre-only moves unchecked entirely, on the
    // (correct, but not the whole story) observation that
    // `albumCodeNumberTaken` is genre-blind; the fix is a real-slot check via
    // `findLibrarySlotOccupant`, not skipping the check.
    describe('genre-move real-slot occupancy guard (BS#2587 review finding 1)', () => {
      afterEach(() => {
        mockAlbumCodeNumberTaken.mockReset();
        mockGenerateAlbumCodeNumber.mockReset();
        mockFindLibrarySlotOccupant.mockReset();
      });

      it('refuses a genre-only move onto an already-occupied destination slot (409)', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue({ id: 99 });
        const res = mockResponse();

        await expect(updateAlbum(reqFor({ genre_id: 15 }), res, next)).rejects.toMatchObject({
          statusCode: 409,
          code: 'library_slot_conflict',
        });

        expect(mockFindLibrarySlotOccupant).toHaveBeenCalledWith(
          existingRow.artist_id,
          15,
          existingRow.code_number,
          existingRow.code_volume_letters,
          42
        );
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      // The hole finding 1 closes: an explicit code_number in the body must
      // be checked too, not special-cased through because it was "chosen".
      it('refuses an explicit colliding code_number on a genre-only move', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue({ id: 99 });
        const res = mockResponse();

        await expect(updateAlbum(reqFor({ genre_id: 15, code_number: 20 }), res, next)).rejects.toMatchObject({
          statusCode: 409,
        });

        expect(mockFindLibrarySlotOccupant).toHaveBeenCalledWith(
          existingRow.artist_id,
          15,
          20,
          existingRow.code_volume_letters,
          42
        );
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it('passes a genre-only move through unchanged when the destination slot is free', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue(undefined);
        const res = mockResponse();

        await updateAlbum(reqFor({ genre_id: 15 }), res, next);

        expect(mockAlbumCodeNumberTaken).not.toHaveBeenCalled();
        expect(mockGenerateAlbumCodeNumber).not.toHaveBeenCalled();
        const updates = mockUpdateAlbumInDB.mock.calls[0][1];
        expect(updates).toMatchObject({ genre_id: 15 });
        expect(updates).not.toHaveProperty('code_number');
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('writes an explicit destination code_number verbatim on a free genre-only move', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue(undefined);
        const res = mockResponse();

        await updateAlbum(reqFor({ genre_id: 15, code_number: 20 }), res, next);

        expect(mockAlbumCodeNumberTaken).not.toHaveBeenCalled();
        expect(mockGenerateAlbumCodeNumber).not.toHaveBeenCalled();
        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(
          42,
          expect.objectContaining({ genre_id: 15, code_number: 20 })
        );
      });

      // Finding 7: the genre-move guard gates on the genre actually CHANGING,
      // not on `genre_id` merely being present -- dj-site's full-record Save
      // echoes every field back. BS#2579 widened the check to any change of
      // the final slot, so a genre echo alone must still be a non-event: the
      // slot is the stored one, nothing is looked up, and a row sitting in
      // one of the 270 duplicate slots stays editable.
      it('does not run the occupancy check when genre_id and the call number echo the stored values', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue({ id: 99 });
        const res = mockResponse();

        await updateAlbum(
          reqFor({
            genre_id: existingRow.genre_id,
            code_number: existingRow.code_number,
            album_title: 'DOGA (reissue)',
          }),
          res,
          next
        );

        expect(mockFindLibrarySlotOccupant).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });

      // `exclude_library_id` is what lets a no-op re-save pass when the
      // genre IS actually changing -- pin the argument so a regression that
      // drops it (and starts colliding a row against its own stored slot)
      // goes red rather than merely un-covered.
      it('excludes the row being edited from the occupancy check on a real genre change', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue(undefined);
        const res = mockResponse();

        await updateAlbum(reqFor({ genre_id: 15 }), res, next);

        expect(mockFindLibrarySlotOccupant).toHaveBeenCalledWith(
          existingRow.artist_id,
          15,
          existingRow.code_number,
          existingRow.code_volume_letters,
          42
        );
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    // BS#2579: a PATCH that changes the call code on its own -- no artist or
    // genre move -- is refused when the resulting slot is occupied, and an
    // unchanged slot (including a case-only difference in the volume letter,
    // which is the same slot) is never looked up at all.
    describe('call-code edits are keyed on the real shelf slot (BS#2579)', () => {
      afterEach(() => {
        mockFindLibrarySlotOccupant.mockReset();
      });

      it('refuses a code_number-only edit onto an occupied slot (409), excluding the row being edited', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue({ id: 99 });

        await expect(updateAlbum(reqFor({ code_number: 4 }), mockResponse(), next)).rejects.toMatchObject({
          statusCode: 409,
          code: 'library_slot_conflict',
        });
        expect(mockFindLibrarySlotOccupant).toHaveBeenCalledWith(7, 11, 4, null, 42);
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });

      it('refuses a code_volume_letters-only edit onto an occupied slot (409)', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue({ id: 99 });

        await expect(updateAlbum(reqFor({ code_volume_letters: 'b' }), mockResponse(), next)).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(mockFindLibrarySlotOccupant).toHaveBeenCalledWith(7, 11, 3, 'b', 42);
      });

      it('carries the conflicting row under details, not as a sibling key', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue({ id: 99 });

        await expect(updateAlbum(reqFor({ code_number: 4 }), mockResponse(), next)).rejects.toMatchObject({
          details: { conflicting_album_id: 99 },
        });
      });

      it('writes a code_number edit whose destination slot is free', async () => {
        mockFindLibrarySlotOccupant.mockResolvedValue(undefined);
        const res = mockResponse();

        await updateAlbum(reqFor({ code_number: 4 }), res, next);

        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(42, expect.objectContaining({ code_number: 4 }));
        expect(res.status).toHaveBeenCalledWith(200);
      });

      // The 270 production slots that already hold more than one release:
      // the occupant lookup would find the neighbour, so an unchanged call
      // number must not reach it.
      it.each([
        ['resubmitting the stored call number', { code_number: 3 }, null],
        ['a volume letter that differs only by case', { code_volume_letters: 'a' }, 'A'],
      ])('never looks up the slot when %s', async (_label, body, storedLetters) => {
        mockGetLibraryRowById.mockResolvedValue({ ...existingRow, code_volume_letters: storedLetters });
        mockFindLibrarySlotOccupant.mockResolvedValue({ id: 99 });
        const res = mockResponse();

        await updateAlbum(reqFor({ ...body, album_title: 'DOGA (reissue)' }), res, next);

        expect(mockFindLibrarySlotOccupant).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    // A PATCH omitting `code_volume_letters` leaves the stored value alone
    // (`updateAlbumInDB` only SETs keys `!== undefined`), so clearing it
    // requires a distinct spelling. `Album.code_volume_letters` is
    // `nullable: true` in app.yaml, so a client that round-trips a GET body
    // straight into a PATCH must be able to send back the `null` it just
    // received rather than 400ing on it.
    describe('code_volume_letters: null clears explicitly', () => {
      it('writes null when code_volume_letters is explicitly null on a lettered row', async () => {
        mockGetLibraryRowById.mockResolvedValue({ ...existingRow, code_volume_letters: 'A' });
        const res = mockResponse();

        await updateAlbum(reqFor({ code_volume_letters: null }), res, next);

        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(42, expect.objectContaining({ code_volume_letters: null }));
        expect(res.status).toHaveBeenCalledWith(200);
      });

      // The documented sibling spelling (app.yaml: "an empty string or an
      // explicit null clears it to NULL"), and the only path through the
      // `?? null` coalesce — an explicit null takes the other ternary branch,
      // so without this case the coalesce could be deleted with the whole
      // suite still green, leaving a librarian who clears the box with a 200
      // and the old letters still stored.
      it('writes null when code_volume_letters is an empty string on a lettered row', async () => {
        mockGetLibraryRowById.mockResolvedValue({ ...existingRow, code_volume_letters: 'A' });
        const res = mockResponse();

        await updateAlbum(reqFor({ code_volume_letters: '' }), res, next);

        expect(mockUpdateAlbumInDB).toHaveBeenCalledWith(42, expect.objectContaining({ code_volume_letters: null }));
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('still rejects a non-string, non-null code_volume_letters', async () => {
        const res = mockResponse();

        await expect(updateAlbum(reqFor({ code_volume_letters: 4 }), res, next)).rejects.toThrow(
          'code_volume_letters must be a string'
        );
        expect(mockUpdateAlbumInDB).not.toHaveBeenCalled();
      });
    });
  });

  describe('searchLibraryQueryEndpoint', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      mockSearchLibrary.mockResolvedValue({ results: [], total: 0 });
      mockEnrichWithArtwork.mockResolvedValue([]);
    });

    describe('sort', () => {
      const original = process.env.CATALOG_SHARED_MATCHER_ENABLED;
      const setFlag = (value: string | undefined) => {
        if (value === undefined) {
          delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
        } else {
          process.env.CATALOG_SHARED_MATCHER_ENABLED = value;
        }
        resetSharedMatcherConfig();
      };
      afterAll(() => setFlag(original));

      it.each([
        [undefined, 'album'],
        ['false', 'album'],
        ['true', 'relevance'],
      ])('with the flag %s defaults to %s', async (flag, sort) => {
        setFlag(flag);
        await searchLibraryQueryEndpoint({ query: {} } as unknown as Request, mockResponse(), next);

        expect(mockSearchLibrary).toHaveBeenCalledWith(expect.objectContaining({ sort }));
      });

      it.each(['false', 'true'])('with the flag %s accepts relevance', async (flag) => {
        setFlag(flag);
        const req = { query: { sort: 'relevance' } } as unknown as Request;
        await searchLibraryQueryEndpoint(req, mockResponse(), next);

        expect(mockSearchLibrary).toHaveBeenCalledWith(expect.objectContaining({ sort: 'relevance' }));
      });

      it('names every sort in the 400', async () => {
        const req = { query: { sort: 'rank' } } as unknown as Request;

        await expect(searchLibraryQueryEndpoint(req, mockResponse(), next)).rejects.toThrow(
          'sort must be one of: artist, album, plays, date, relevance'
        );
      });
    });

    it('returns 400 when the page key is repeated (Express yields string[]) (#1553)', async () => {
      const req = { query: { page: ['1', '2'] } } as unknown as Request;
      const res = mockResponse();

      await expect(searchLibraryQueryEndpoint(req, res, next)).rejects.toThrow('page must be a single string value');
      expect(mockSearchLibrary).not.toHaveBeenCalled();
    });

    it('returns 400 when the limit key is repeated (Express yields string[]) (#1553)', async () => {
      const req = { query: { limit: ['1', '2'] } } as unknown as Request;
      const res = mockResponse();

      await expect(searchLibraryQueryEndpoint(req, res, next)).rejects.toThrow('limit must be a single string value');
      expect(mockSearchLibrary).not.toHaveBeenCalled();
    });

    it('accepts single-valued page/limit and returns 200', async () => {
      const req = { query: { page: '1', limit: '10' } } as unknown as Request;
      const res = mockResponse();

      await searchLibraryQueryEndpoint(req, res, next);

      expect(mockSearchLibrary).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it("warms the page's artwork without waiting for enrichment to resolve", async () => {
      const results = [{ id: 1, artist_name: 'Juana Molina', album_title: 'DOGA', artwork_url: null }];
      mockSearchLibrary.mockResolvedValue({ results, total: 1 });
      // Enrichment that never resolves. Awaiting it would hang this test to the
      // suite timeout, so the handler resolving at all IS the assertion — a
      // wall-clock threshold would add only a flake mode under load.
      mockEnrichWithArtwork.mockReturnValue(new Promise<unknown[]>(() => undefined));

      const req = { query: { q: 'juana' } } as unknown as Request;
      const res = mockResponse();

      await searchLibraryQueryEndpoint(req, res, next);

      expect(mockEnrichWithArtwork).toHaveBeenCalledWith(results, { maxLookups: ARTWORK_WARM_MAX_ROWS });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ results, total: 1 }));
    });

    it.each([
      ['passes on', { closest_spelling: true as const }],
      ['adds no', {}],
    ])('%s closest_spelling as the search reports it', async (_label, reported) => {
      mockSearchLibrary.mockResolvedValue({ results: [], total: 0, ...reported });
      const res = {} as Response;
      res.status = jest.fn().mockReturnValue(res) as unknown as Response['status'];
      let body = '';
      res.json = jest.fn((sent: unknown) => {
        body = JSON.stringify(sent);
        return res;
      });

      await searchLibraryQueryEndpoint({ query: { q: 'sterolab' } } as unknown as Request, res, next);

      expect(JSON.parse(body)).toEqual({ results: [], total: 0, page: 0, totalPages: 0, ...reported });
    });

    it('responds before enrichment can mutate the rows it hands over', async () => {
      const results = [{ id: 1, artist_name: 'Juana Molina', album_title: 'DOGA', artwork_url: null }];
      mockSearchLibrary.mockResolvedValue({ results, total: 1 });
      // `enrichWithArtwork` mutates `row.artwork_url` IN PLACE. Reproducing that
      // is the whole point of this test: a mock that resolves a fresh array
      // leaves it green wherever the call sits, because `toHaveBeenCalledWith`
      // would compare the captured argument against the very object the
      // controller passed in and find them trivially equal.
      mockEnrichWithArtwork.mockImplementation((rows: unknown[]) => {
        (rows as { artwork_url: string | null }[]).forEach((row) => {
          row.artwork_url = 'https://i.discogs.com/doga.jpg';
        });
        return Promise.resolve(rows);
      });

      // Serialize at the moment of the call: `results` is mutated by the time
      // the assertions below run, so a retained reference would prove nothing.
      const serialized: string[] = [];
      const res = {} as Response;
      res.status = jest.fn().mockReturnValue(res) as unknown as Response['status'];
      res.json = jest.fn((body: unknown) => {
        serialized.push(JSON.stringify(body));
        return res;
      });

      const req = { query: { q: 'juana' } } as unknown as Request;
      await searchLibraryQueryEndpoint(req, res, next);

      expect(mockEnrichWithArtwork).toHaveBeenCalled();
      expect(JSON.parse(serialized[0]).results[0].artwork_url).toBeNull();
      // The mutation did land — on the rows, after the response went out.
      expect(results[0].artwork_url).toBe('https://i.discogs.com/doga.jpg');
    });

    it('bounds the warm with a lookup budget rather than a pre-sliced page', async () => {
      const results = Array.from({ length: 50 }, (_, i) => ({
        id: i + 1,
        artist_name: 'Stereolab',
        album_title: `Album ${i}`,
        artwork_url: null,
      }));
      mockSearchLibrary.mockResolvedValue({ results, total: 50 });

      const req = { query: { q: 'stereolab' } } as unknown as Request;
      const res = mockResponse();

      await searchLibraryQueryEndpoint(req, res, next);

      // The bound is `maxLookups`, applied inside the service AFTER it drops
      // rows carrying a fresh negative marker. Slicing here instead would spend
      // the whole budget on the same unresolvable head rows on every search and
      // never reach the ones behind them, so handing over the full un-warmed
      // page is load-bearing, not laziness.
      expect(mockEnrichWithArtwork.mock.calls[0][0]).toHaveLength(50);
      expect(mockEnrichWithArtwork.mock.calls[0][1]).toEqual({ maxLookups: ARTWORK_WARM_MAX_ROWS });
      // The full page still reaches the client; only the warm is bounded.
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ total: 50 }));
    });

    it('spends the warm budget only on rows that have no artwork yet', async () => {
      const cached = {
        id: 1,
        artist_name: 'Stereolab',
        album_title: 'Dots and Loops',
        artwork_url: 'https://i.discogs.com/dots.jpg',
      };
      const uncached = { id: 2, artist_name: 'Cat Power', album_title: 'Moon Pix', artwork_url: null };
      mockSearchLibrary.mockResolvedValue({ results: [cached, uncached], total: 2 });

      const req = { query: { q: 'moon' } } as unknown as Request;
      const res = mockResponse();

      await searchLibraryQueryEndpoint(req, res, next);

      expect(mockEnrichWithArtwork).toHaveBeenCalledWith([uncached], { maxLookups: ARTWORK_WARM_MAX_ROWS });
    });

    it('does not warm when every row already carries artwork', async () => {
      const results = [
        {
          id: 1,
          artist_name: 'Stereolab',
          album_title: 'Dots and Loops',
          artwork_url: 'https://i.discogs.com/dots.jpg',
        },
      ];
      mockSearchLibrary.mockResolvedValue({ results, total: 1 });

      const req = { query: { q: 'dots' } } as unknown as Request;
      const res = mockResponse();

      await searchLibraryQueryEndpoint(req, res, next);

      expect(mockEnrichWithArtwork).not.toHaveBeenCalled();
    });

    it('does not warm a browse page (no text query)', async () => {
      const results = [{ id: 1, artist_name: 'Juana Molina', album_title: 'DOGA', artwork_url: null }];
      mockSearchLibrary.mockResolvedValue({ results, total: 1 });

      // `missing: true` with no `q` — the Missing Releases screen, which pulls
      // up to 100 rows and is a browse, not a search.
      const req = { query: { missing: 'true', limit: '100' } } as unknown as Request;
      const res = mockResponse();

      await searchLibraryQueryEndpoint(req, res, next);

      expect(mockEnrichWithArtwork).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('does not propagate enrichment errors as request failures', async () => {
      const results = [{ id: 1, artist_name: 'Juana Molina', album_title: 'DOGA', artwork_url: null }];
      mockSearchLibrary.mockResolvedValue({ results, total: 1 });
      mockEnrichWithArtwork.mockReturnValue(Promise.reject(new Error('enrichment failed')));

      const req = { query: { q: 'juana' } } as unknown as Request;
      const res = mockResponse();

      await expect(searchLibraryQueryEndpoint(req, res, next)).resolves.toBeUndefined();
      expect(res.status).toHaveBeenCalledWith(200);
      // Let the detached rejection settle into the controller's `.catch` so it
      // can't surface as an unhandledRejection after this test completes.
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  });

  describe('getAlbum', () => {
    it('returns 200 with the album when album_id is provided (serial path)', async () => {
      mockGetAlbumFromDB.mockResolvedValue(fullAlbum);
      const req = { query: { album_id: '42' } } as unknown as Request;
      const res = mockResponse();

      await getAlbum(req, res, next);

      expect(mockGetAlbumFromDB).toHaveBeenCalledWith(42);
      expect(mockGetAlbumByLegacyId).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(fullAlbum);
    });

    it('returns 400 when neither album_id nor legacy_release_id is provided', async () => {
      const req = { query: {} } as unknown as Request;
      const res = mockResponse();

      await expect(getAlbum(req, res, next)).rejects.toThrow('missing album identifier');
      expect(mockGetAlbumFromDB).not.toHaveBeenCalled();
    });

    it('resolves legacy_release_id and returns 200 with the album (serial in id)', async () => {
      mockGetAlbumByLegacyId.mockResolvedValue(fullAlbum);
      const req = { query: { legacy_release_id: '65880' } } as unknown as Request;
      const res = mockResponse();

      await getAlbum(req, res, next);

      expect(mockGetAlbumByLegacyId).toHaveBeenCalledWith(65880);
      expect(mockGetAlbumFromDB).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(fullAlbum);
    });

    it('prefers legacy_release_id over album_id when both are present', async () => {
      mockGetAlbumByLegacyId.mockResolvedValue(fullAlbum);
      const req = { query: { legacy_release_id: '65880', album_id: '42' } } as unknown as Request;
      const res = mockResponse();

      await getAlbum(req, res, next);

      expect(mockGetAlbumByLegacyId).toHaveBeenCalledWith(65880);
      expect(mockGetAlbumFromDB).not.toHaveBeenCalled();
    });

    it('returns 404 when legacy_release_id resolves to no catalog row', async () => {
      mockGetAlbumByLegacyId.mockResolvedValue(undefined);
      const req = { query: { legacy_release_id: '999999999' } } as unknown as Request;
      const res = mockResponse();

      await expect(getAlbum(req, res, next)).rejects.toThrow('No catalog album for that legacy_release_id');
    });

    // '65880xyz' locks in strict Number() parsing (parseInt would have accepted
    // the leading digits); '0'/'-5' are non-positive; 'not-a-number' is NaN.
    it.each([['not-a-number'], ['0'], ['-5'], ['65880xyz']])(
      'returns 400 for an invalid legacy_release_id (%s)',
      async (bad) => {
        const req = { query: { legacy_release_id: bad } } as unknown as Request;
        const res = mockResponse();

        await expect(getAlbum(req, res, next)).rejects.toThrow('Invalid legacy_release_id');
        expect(mockGetAlbumByLegacyId).not.toHaveBeenCalled();
      }
    );

    it('returns 400 for a repeated legacy_release_id (Express yields string[]) (#1553-style guard)', async () => {
      // Number(['1','2']) → Number("1,2") → NaN, so a fabricated partial id is
      // rejected rather than silently used.
      const req = { query: { legacy_release_id: ['1', '2'] } } as unknown as Request;
      const res = mockResponse();

      await expect(getAlbum(req, res, next)).rejects.toThrow('Invalid legacy_release_id');
      expect(mockGetAlbumByLegacyId).not.toHaveBeenCalled();
    });

    // BS#2212: the album_id branch parsed with a bare `parseInt`, so it had
    // none of the discipline the legacy branch above documents. The same
    // `parseResourceId` every other `/library/:id` route uses now guards it.
    const rejectedAlbumIds: Array<[string, string]> = [
      ['non-numeric', 'abc'],
      ['trailing garbage', '65880xyz'],
      ['empty', ''],
      ['zero', '0'],
      ['negative', '-5'],
      ['leading-zero padded', '007'],
      ['explicitly signed', '+42'],
      ['above INT4_MAX', '2147483648'],
      ['exponent notation', '1e21'],
      ['surrounded by whitespace', ' 42 '],
    ];

    it.each(rejectedAlbumIds)('returns 400 for an album_id that is %s', async (_label, rawId) => {
      const req = { query: { album_id: rawId } } as unknown as Request;

      await expect(getAlbum(req, mockResponse(), next)).rejects.toThrow('Invalid album ID');
      expect(mockGetAlbumFromDB).not.toHaveBeenCalled();
    });

    // Pinned by value, not just by status. `parseInt('65880xyz')` is 65880, so
    // the failure this replaces did not error -- it fetched release 65880, a
    // real and different album, and served it with a 200. Asserting the status
    // alone would still pass if a future parse silently truncated again.
    it('never fetches the truncated id when album_id carries trailing garbage', async () => {
      const req = { query: { album_id: '65880xyz' } } as unknown as Request;

      await expect(getAlbum(req, mockResponse(), next)).rejects.toThrow('Invalid album ID');
      expect(mockGetAlbumFromDB).not.toHaveBeenCalledWith(65880);
    });

    it('returns 400 for a repeated album_id (Express yields string[])', async () => {
      // parseInt(['1','2']) is parseInt("1,2") = 1, so a request naming two
      // releases used to be served the first one.
      const req = { query: { album_id: ['1', '2'] } } as unknown as Request;

      await expect(getAlbum(req, mockResponse(), next)).rejects.toThrow('Invalid album ID');
      expect(mockGetAlbumFromDB).not.toHaveBeenCalled();
    });

    // Matches the legacy branch's miss contract. Previously a 200 whose body
    // was `undefined` -- which satisfied no declared response schema, and
    // which all three consumers already routed to their error path anyway.
    it('returns 404 when album_id resolves to no catalog row', async () => {
      mockGetAlbumFromDB.mockResolvedValue(undefined);
      const req = { query: { album_id: '999999' } } as unknown as Request;

      await expect(getAlbum(req, mockResponse(), next)).rejects.toThrow('No catalog album for that album_id');
      expect(mockGetAlbumFromDB).toHaveBeenCalledWith(999999);
    });
  });

  describe('manualDiscogsRecheck (BS#1283)', () => {
    const flaggedRow = {
      id: 42,
      artist_name: 'Chuquimamani-Condori',
      album_title: 'Edits',
      discogs_unavailable: true,
      discogs_unavailable_note: 'embargoed promo',
    };

    beforeEach(() => {
      mockIsLmlConfigured.mockReturnValue(true);
    });

    it('returns 400 for a non-numeric id', async () => {
      const req = { params: { id: 'abc' } } as unknown as Request;
      const res = mockResponse();

      await expect(manualDiscogsRecheck(req, res, next)).rejects.toThrow('Invalid album ID');
      expect(mockGetLibraryRowById).not.toHaveBeenCalled();
    });

    it('returns 404 when the album does not exist', async () => {
      mockGetLibraryRowById.mockResolvedValue(undefined);
      const req = { params: { id: '999' } } as unknown as Request;
      const res = mockResponse();

      await expect(manualDiscogsRecheck(req, res, next)).rejects.toThrow('Album not found');
      expect(mockRecheckDiscogsAvailability).not.toHaveBeenCalled();
    });

    it('returns 400 when the row has no artist_name/album_title to look up', async () => {
      mockGetLibraryRowById.mockResolvedValue({ ...flaggedRow, artist_name: null, album_title: null });
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await expect(manualDiscogsRecheck(req, res, next)).rejects.toThrow(
        'Cannot recheck a release without artist_name and album_title'
      );
      expect(mockRecheckDiscogsAvailability).not.toHaveBeenCalled();
    });

    it('returns 503 when LML is not configured', async () => {
      mockGetLibraryRowById.mockResolvedValue(flaggedRow);
      mockIsLmlConfigured.mockReturnValue(false);
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await expect(manualDiscogsRecheck(req, res, next)).rejects.toThrow('LML is not configured');
      expect(mockRecheckDiscogsAvailability).not.toHaveBeenCalled();
    });

    it('returns the matched outcome shape', async () => {
      mockGetLibraryRowById.mockResolvedValue(flaggedRow);
      mockRecheckDiscogsAvailability.mockResolvedValue({
        outcome: 'matched',
        discogsReleaseId: 99999,
        confidence: 0.98,
      });
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await manualDiscogsRecheck(req, res, next);

      expect(mockRecheckDiscogsAvailability).toHaveBeenCalledWith(42, 'Chuquimamani-Condori', 'Edits');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ outcome: 'matched', discogsReleaseId: 99999, confidence: 0.98 });
    });

    it('returns the low_confidence_match outcome shape', async () => {
      mockGetLibraryRowById.mockResolvedValue(flaggedRow);
      mockRecheckDiscogsAvailability.mockResolvedValue({ outcome: 'low_confidence_match', confidence: 0.85 });
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await manualDiscogsRecheck(req, res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ outcome: 'low_confidence_match', confidence: 0.85 });
    });

    it('returns the no_match outcome shape', async () => {
      mockGetLibraryRowById.mockResolvedValue(flaggedRow);
      mockRecheckDiscogsAvailability.mockResolvedValue({ outcome: 'no_match' });
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await manualDiscogsRecheck(req, res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ outcome: 'no_match' });
    });
  });

  describe('deleteAlbum (BS#2112)', () => {
    it('returns 400 for a non-numeric id', async () => {
      const req = { params: { id: 'abc' } } as unknown as Request;
      const res = mockResponse();

      await expect(deleteAlbum(req, res, next)).rejects.toThrow('Invalid album ID');
      expect(mockDeleteAlbumFromDB).not.toHaveBeenCalled();
    });

    it('returns 400 for a non-positive id', async () => {
      const req = { params: { id: '0' } } as unknown as Request;
      const res = mockResponse();

      await expect(deleteAlbum(req, res, next)).rejects.toThrow('Invalid album ID');
      expect(mockDeleteAlbumFromDB).not.toHaveBeenCalled();
    });

    it('returns 404 when the album does not exist', async () => {
      mockDeleteAlbumFromDB.mockResolvedValue({ outcome: 'not_found' });
      const req = { params: { id: '999' } } as unknown as Request;
      const res = mockResponse();

      await expect(deleteAlbum(req, res, next)).rejects.toThrow('Album not found');
      expect(mockDeleteAlbumFromDB).toHaveBeenCalledWith(999, expect.any(Object));
    });

    // BS#2565 (D1): the flowsheet-play refusal is gone, so a release deletes
    // regardless of how many plays it carries and the response says nothing
    // about them — no count, no per-path breakdown, nothing. This endpoint's
    // success arm is a bodiless 204; pinned here so a future change can't
    // quietly give it a body. Why the response stays silent about what the
    // delete unlinked or stranded is on
    // `libraryService.deleteAlbumFromDB`'s docstring.
    //
    // `.end()`, not `.send()` — the repo's spelling for a bodiless 204
    // (`deleteRotationCard` above, `flowsheet.controller.ts`,
    // `internal-bans.route.ts`), and the one that makes the no-body property
    // a consequence of the call rather than of Express's 204 special case.
    it('deletes a release regardless of flowsheet plays and returns a bodiless 204', async () => {
      mockDeleteAlbumFromDB.mockResolvedValue({ outcome: 'deleted' });
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await deleteAlbum(req, res, next);

      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.end).toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
      expect(res.send).not.toHaveBeenCalled();
    });

    // BS#2112 review finding 7: the delete stands down rather than block a
    // live writer. 503, not 409 — 409 on this endpoint means "refused on the
    // merits", and this refusal says nothing about the release.
    it('returns a retryable 503 when the delete stood down on lock contention', async () => {
      mockDeleteAlbumFromDB.mockResolvedValue({ outcome: 'lock_unavailable' });
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await deleteAlbum(req, res, next);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        message: expect.stringContaining('Try again'),
        reason: 'lock_unavailable',
      });
    });

    // BS#2112 review finding 5: `catalog:write` is held by two roles, so
    // without an actor incident response cannot tell a legitimate deletion
    // from an abusive one.
    it('threads the authenticated subject through to the service', async () => {
      mockDeleteAlbumFromDB.mockResolvedValue({ outcome: 'deleted' });
      const req = {
        params: { id: '42' },
        auth: { id: 'user-abc', email: 'md@wxyc.org', role: 'musicDirector' },
      } as unknown as Request;
      const res = mockResponse();

      await deleteAlbum(req, res, next);

      expect(mockDeleteAlbumFromDB).toHaveBeenCalledWith(42, {
        userId: 'user-abc',
        email: 'md@wxyc.org',
        role: 'musicDirector',
      });
    });

    it('falls back to the JWT `sub` claim when `id` is absent', async () => {
      mockDeleteAlbumFromDB.mockResolvedValue({ outcome: 'deleted' });
      const req = {
        params: { id: '42' },
        auth: { sub: 'subject-xyz', email: 'sm@wxyc.org', role: 'stationManager' },
      } as unknown as Request;
      const res = mockResponse();

      await deleteAlbum(req, res, next);

      expect(mockDeleteAlbumFromDB).toHaveBeenCalledWith(42, expect.objectContaining({ userId: 'subject-xyz' }));
    });

    // A thin token (AUTH_BYPASS, or a payload with no claims) must cost the
    // audit trail, never the delete.
    it('still deletes when no auth payload is present, recording nulls', async () => {
      mockDeleteAlbumFromDB.mockResolvedValue({ outcome: 'deleted' });
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await deleteAlbum(req, res, next);

      expect(mockDeleteAlbumFromDB).toHaveBeenCalledWith(42, { userId: null, email: null, role: null });
      expect(res.status).toHaveBeenCalledWith(204);
    });
  });

  describe('deleteArtist (BS#2562)', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('returns 400 for a non-numeric id', async () => {
      const req = { params: { id: 'abc' } } as unknown as Request;
      const res = mockResponse();

      await expect(deleteArtist(req, res, next)).rejects.toThrow('Invalid artist ID');
      expect(mockDeleteArtistFromDB).not.toHaveBeenCalled();
    });

    it('returns 404 when the artist does not exist', async () => {
      mockDeleteArtistFromDB.mockResolvedValue({ outcome: 'not_found' });
      const req = { params: { id: '999' } } as unknown as Request;
      const res = mockResponse();

      await expect(deleteArtist(req, res, next)).rejects.toThrow('Artist not found');
      expect(mockDeleteArtistFromDB).toHaveBeenCalledWith(999, expect.any(Object));
    });

    // `.end()`, not `.send()` -- matching `deleteAlbum`'s spelling for a
    // bodiless 204.
    it('deletes a clean artist and returns a bodiless 204', async () => {
      mockDeleteArtistFromDB.mockResolvedValue({ outcome: 'deleted' });
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await deleteArtist(req, res, next);

      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.end).toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
      expect(res.send).not.toHaveBeenCalled();
    });

    it('returns a retryable 503 when the delete stood down on lock contention', async () => {
      mockDeleteArtistFromDB.mockResolvedValue({ outcome: 'lock_unavailable' });
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await deleteArtist(req, res, next);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        message: expect.stringContaining('Try again'),
        reason: 'lock_unavailable',
      });
    });

    // The four refusals, each with its own reason and message -- BS#2562's
    // whole point. `count` rides on every one so the client can render the
    // same number `GET`/`PATCH /library/artists/:id` already exposed.
    describe('the four dependent-count refusals', () => {
      it.each([
        [
          'has_releases' as const,
          'artist_has_releases',
          'Cannot delete: artist has 3 releases on file. Delete or move those releases first.',
        ],
        [
          'has_crossreference_as_source' as const,
          'artist_crossreference_source',
          'Cannot delete: artist is the source of 3 cross-references to other artists.',
        ],
        [
          'has_crossreference_as_target' as const,
          'artist_crossreference_target',
          'Cannot delete: artist is the target of 3 cross-references from other artists.',
        ],
        [
          'has_library_crossreference' as const,
          'artist_library_crossreference',
          'Cannot delete: artist has 3 release cross-references on file.',
        ],
      ])('maps %s to a 409 with reason %s', async (outcome, reason, message) => {
        mockDeleteArtistFromDB.mockResolvedValue({ outcome, count: 3 });
        const req = { params: { id: '42' } } as unknown as Request;
        const res = mockResponse();

        await deleteArtist(req, res, next);

        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith({ message, reason, count: 3 });
      });

      it('singularizes the message body at a count of exactly one', async () => {
        mockDeleteArtistFromDB.mockResolvedValue({ outcome: 'has_releases', count: 1 });
        const req = { params: { id: '42' } } as unknown as Request;
        const res = mockResponse();

        await deleteArtist(req, res, next);

        expect(res.json).toHaveBeenCalledWith({
          message: 'Cannot delete: artist has 1 release on file. Delete or move those releases first.',
          reason: 'artist_has_releases',
          count: 1,
        });
      });
    });

    // Same audit-trail rationale as deleteAlbum's finding 5/6: `catalog:write`
    // is held by two roles, so incident response needs the actor.
    it('threads the authenticated subject through to the service', async () => {
      mockDeleteArtistFromDB.mockResolvedValue({ outcome: 'deleted' });
      const req = {
        params: { id: '42' },
        auth: { id: 'user-abc', email: 'md@wxyc.org', role: 'musicDirector' },
      } as unknown as Request;
      const res = mockResponse();

      await deleteArtist(req, res, next);

      expect(mockDeleteArtistFromDB).toHaveBeenCalledWith(42, {
        userId: 'user-abc',
        email: 'md@wxyc.org',
        role: 'musicDirector',
      });
    });

    it('falls back to the JWT `sub` claim when `id` is absent', async () => {
      mockDeleteArtistFromDB.mockResolvedValue({ outcome: 'deleted' });
      const req = {
        params: { id: '42' },
        auth: { sub: 'subject-xyz', email: 'sm@wxyc.org', role: 'stationManager' },
      } as unknown as Request;
      const res = mockResponse();

      await deleteArtist(req, res, next);

      expect(mockDeleteArtistFromDB).toHaveBeenCalledWith(42, expect.objectContaining({ userId: 'subject-xyz' }));
    });

    it('still deletes when no auth payload is present, recording nulls', async () => {
      mockDeleteArtistFromDB.mockResolvedValue({ outcome: 'deleted' });
      const req = { params: { id: '42' } } as unknown as Request;
      const res = mockResponse();

      await deleteArtist(req, res, next);

      expect(mockDeleteArtistFromDB).toHaveBeenCalledWith(42, { userId: null, email: null, role: null });
      expect(res.status).toHaveBeenCalledWith(204);
    });
  });

  // The three BS#2156 routes share one path-id parser with PATCH /library/:id
  // and friends (`parseResourceId`). `artists.id` is a `serial` (int4), so an
  // id above INT4_MAX parses as a JS integer, reaches Postgres, and answers
  // 500 + a Sentry event where 404 is the honest answer (BS#1800); the
  // non-canonical spellings below each alias a distinct URL onto one resource
  // because `Number()` accepts them.
  describe('artist path-id parsing (BS#2156)', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    const rejected: Array<[string, string]> = [
      ['non-numeric', 'abc'],
      ['above INT4_MAX', '2147483648'],
      ['exponent notation', '1e21'],
      ['hex notation', '0x2a'],
      ['surrounded by whitespace', ' 42 '],
      ['a trailing fraction', '42.0'],
      ['explicitly signed', '+42'],
      ['negative', '-42'],
      ['zero', '0'],
      ['leading-zero padded', '007'],
      ['empty', ''],
    ];

    it.each(rejected)('rejects an id that is %s with 400 on getArtistCard', async (_label, rawId) => {
      const req = { params: { id: rawId } } as unknown as Request;
      await expect(getArtistCard(req, mockResponse(), next)).rejects.toThrow('Invalid artist ID');
      expect(mockGetArtistCardById).not.toHaveBeenCalled();
    });

    it.each(rejected)('rejects an id that is %s with 400 on updateArtistCard', async (_label, rawId) => {
      const req = { params: { id: rawId }, body: { alphabetical_name: 'Anohni' } } as unknown as Request;
      await expect(updateArtistCard(req, mockResponse(), next)).rejects.toThrow('Invalid artist ID');
      expect(mockGetArtistCardById).not.toHaveBeenCalled();
    });

    it.each(rejected)('rejects an id that is %s with 400 on getArtistReleases', async (_label, rawId) => {
      const req = { params: { id: rawId }, query: {} } as unknown as Request;
      await expect(getArtistReleases(req, mockResponse(), next)).rejects.toThrow('Invalid artist ID');
      expect(mockGetArtistCardById).not.toHaveBeenCalled();
    });

    it('accepts an id exactly at INT4_MAX', async () => {
      mockGetArtistCardById.mockReset().mockResolvedValue(null);
      const req = { params: { id: '2147483647' }, query: {} } as unknown as Request;

      await expect(getArtistCard(req, mockResponse(), next)).rejects.toThrow('Artist not found');
      expect(mockGetArtistCardById).toHaveBeenCalledWith(2147483647);
    });
  });

  // Review finding N3: `deleteAlbum`/`updateAlbum` share the same tightened
  // `parseResourceId` (`^[1-9][0-9]*$` + INT4_MAX, replacing a bare
  // `Number.isInteger` check) the artist routes above pin, but no test
  // exercised the tightened regex for them specifically -- the pre-existing
  // album-side tests only used 'abc', '0', '-5', all of which the OLD
  // implementation also rejected, so reverting `parseAlbumId` to
  // `Number.isInteger` would leave this suite green.
  describe('album path-id parsing (BS#2156 review N3)', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    const rejectedAlbumIds: Array<[string, string]> = [
      ['non-numeric', 'abc'],
      ['above INT4_MAX', '2147483648'],
      ['exponent notation', '1e21'],
      ['hex notation', '0x10'],
      ['surrounded by whitespace', ' 16 '],
      ['a trailing fraction', '42.0'],
      ['explicitly signed', '+16'],
      ['negative', '-16'],
      ['zero', '0'],
      ['leading-zero padded', '016'],
      ['empty', ''],
    ];

    it.each(rejectedAlbumIds)('rejects an id that is %s with 400 on deleteAlbum', async (_label, rawId) => {
      const req = { params: { id: rawId } } as unknown as Request;
      await expect(deleteAlbum(req, mockResponse(), next)).rejects.toThrow('Invalid album ID');
      expect(mockDeleteAlbumFromDB).not.toHaveBeenCalled();
    });

    it.each(rejectedAlbumIds)('rejects an id that is %s with 400 on updateAlbum', async (_label, rawId) => {
      const req = { params: { id: rawId }, body: { album_title: 'Some Title' } } as unknown as Request;
      await expect(updateAlbum(req, mockResponse(), next)).rejects.toThrow('Invalid album ID');
      expect(mockGetLibraryRowById).not.toHaveBeenCalled();
    });

    it('accepts an id exactly at INT4_MAX on deleteAlbum', async () => {
      mockDeleteAlbumFromDB.mockResolvedValue({ outcome: 'not_found' });
      const req = { params: { id: '2147483647' } } as unknown as Request;

      await expect(deleteAlbum(req, mockResponse(), next)).rejects.toThrow('Album not found');
      expect(mockDeleteAlbumFromDB).toHaveBeenCalledWith(2147483647, expect.any(Object));
    });

    it('rejects an id one past INT4_MAX on deleteAlbum', async () => {
      const req = { params: { id: '2147483648' } } as unknown as Request;

      await expect(deleteAlbum(req, mockResponse(), next)).rejects.toThrow('Invalid album ID');
      expect(mockDeleteAlbumFromDB).not.toHaveBeenCalled();
    });

    it('accepts an id exactly at INT4_MAX on updateAlbum', async () => {
      mockGetLibraryRowById.mockResolvedValue(undefined);
      const req = {
        params: { id: '2147483647' },
        body: { album_title: 'Some Title' },
      } as unknown as Request;

      // Reaching the existence check (and its 'Album not found', not
      // 'Invalid album ID') proves the id parsed rather than being rejected.
      await expect(updateAlbum(req, mockResponse(), next)).rejects.toThrow('Album not found');
      expect(mockGetLibraryRowById).toHaveBeenCalledWith(2147483647);
    });

    it('rejects an id one past INT4_MAX on updateAlbum', async () => {
      const req = {
        params: { id: '2147483648' },
        body: { album_title: 'Some Title' },
      } as unknown as Request;

      await expect(updateAlbum(req, mockResponse(), next)).rejects.toThrow('Invalid album ID');
      expect(mockGetLibraryRowById).not.toHaveBeenCalled();
    });
  });

  describe('getArtistCard (BS#2156)', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('returns 404 when the artist does not exist', async () => {
      mockGetArtistCardById.mockResolvedValue(null);
      const req = { params: { id: '999' }, query: {} } as unknown as Request;
      const res = mockResponse();

      await expect(getArtistCard(req, res, next)).rejects.toThrow('Artist not found');
    });

    it('returns 200 with the card field set and the dependent counts on success', async () => {
      const card = {
        artist_id: 42,
        artist_name: 'Chuquimamani-Condori',
        alphabetical_name: 'Chuquimamani-Condori',
        genre_id: 11,
        code_letters: 'CH',
        code_artist_number: 3,
      };
      const counts = {
        release_count: 2,
        cross_reference_source_count: 0,
        cross_reference_target_count: 1,
        library_cross_reference_count: 0,
        compilation_credit_count: 3,
      };
      mockGetArtistCardById.mockResolvedValue(card);
      mockGetArtistDependentCounts.mockResolvedValue(counts);
      const req = { params: { id: '42' }, query: {} } as unknown as Request;
      const res = mockResponse();

      await getArtistCard(req, res, next);

      expect(mockGetArtistCardById).toHaveBeenCalledWith(42);
      expect(mockGetArtistDependentCounts).toHaveBeenCalledWith(42);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ ...card, ...counts });
    });

    // The zero case: a fully deletable artist reports zeroes on every count
    // rather than omitting the fields (issue acceptance criterion).
    it('reports zero counts rather than omitting the fields for a deletable artist', async () => {
      const card = {
        artist_id: 43,
        artist_name: 'Nilüfer Yanya',
        alphabetical_name: 'Yanya, Nilüfer',
        genre_id: 6,
        code_letters: 'NY',
        code_artist_number: 1,
      };
      const zeroCounts = {
        release_count: 0,
        cross_reference_source_count: 0,
        cross_reference_target_count: 0,
        library_cross_reference_count: 0,
        compilation_credit_count: 0,
      };
      mockGetArtistCardById.mockResolvedValue(card);
      mockGetArtistDependentCounts.mockResolvedValue(zeroCounts);
      const req = { params: { id: '43' }, query: {} } as unknown as Request;
      const res = mockResponse();

      await getArtistCard(req, res, next);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          release_count: 0,
          cross_reference_source_count: 0,
          cross_reference_target_count: 0,
          library_cross_reference_count: 0,
          compilation_credit_count: 0,
        })
      );
    });

    it('does not fetch the dependent counts when the artist does not exist', async () => {
      mockGetArtistCardById.mockResolvedValue(null);
      const req = { params: { id: '999' }, query: {} } as unknown as Request;
      const res = mockResponse();

      await expect(getArtistCard(req, res, next)).rejects.toThrow('Artist not found');
      expect(mockGetArtistDependentCounts).not.toHaveBeenCalled();
    });
  });

  describe('updateArtistCard (BS#2156)', () => {
    const existingCard: ArtistCardMock = {
      artist_id: 42,
      artist_name: 'Anohni',
      alphabetical_name: 'Anohni',
      genre_id: 11,
      code_letters: 'AN',
      code_artist_number: 3,
    };

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('returns 404 when the artist does not exist', async () => {
      mockGetArtistCardById.mockResolvedValue(null);
      const req = { params: { id: '999' }, body: { alphabetical_name: 'Anohni' } } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow('Artist not found');
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    it('returns 400 when the body has no updatable fields', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      const req = { params: { id: '42' }, body: {} } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow(
        'Bad Request: provide at least one of alphabetical_name'
      );
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    // `app.ts` mounts a bare `express.json()`; body-parser 2.x leaves
    // `req.body` undefined for a body-less or non-JSON request and Express 5
    // no longer defaults it to `{}`. Dereferencing it was a TypeError -> 500,
    // and because it happened AFTER the existence lookup, a nonexistent
    // artist 404'd (hiding the bug from exactly the smoke test that would
    // find it) while a real one 500'd.
    // Two groups, because the two failures are genuinely different and the
    // messages now say so. An absent or null body normalizes to `{}` — which
    // IS a JSON object, just an empty one — so the honest complaint is that it
    // carries no writable field. A string/array/number body never gets that
    // far: it is not an object at all, and telling that caller to "provide at
    // least one of alphabetical_name" sends them to inspect their fields when
    // the problem is their Content-Type.
    it.each([
      ['undefined (no body sent at all)', undefined],
      ['null', null],
    ])('returns 400 naming the missing field when the body is %s', async (_label, body) => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      const req = { params: { id: '42' }, body } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow(
        'Bad Request: provide at least one of alphabetical_name'
      );
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    it.each([
      ['a bare JSON string', 'alphabetical_name'],
      ['a JSON array', ['alphabetical_name']],
      ['a JSON number', 3],
    ])('returns 400 naming the body shape when the body is %s', async (_label, body) => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      const req = { params: { id: '42' }, body } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow('Bad Request: body must be a JSON object');
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    it('rejects a malformed body before the existence lookup, so an unknown artist still 400s', async () => {
      mockGetArtistCardById.mockResolvedValue(null);
      const req = { params: { id: '999' }, body: undefined } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow(
        'Bad Request: provide at least one of alphabetical_name'
      );
      expect(mockGetArtistCardById).not.toHaveBeenCalled();
    });

    // BS#2563: `library-etl` closed the gate that BS#2156's third-round
    // review pulled `artist_name` for (see the doc comment on
    // `updateArtistCard`), so a plausible rename now writes rather than
    // 400ing, while a non-string value still 400s -- the entire runtime
    // defense behind `UpdateArtistRequest.artist_name?: string` being erased
    // at runtime, same as the `alphabetical_name` guard below.
    it('writes a plausible rename, collision-probing every genre, and returns the refreshed card', async () => {
      mockGetArtistCardById
        .mockResolvedValueOnce(existingCard)
        .mockResolvedValueOnce({ ...existingCard, artist_name: 'Anohni Hegarty' });
      mockConflictingArtistIdForRename.mockResolvedValue(0);
      mockUpdateArtistInDB.mockResolvedValue({
        id: 42,
        artist_name: 'Anohni Hegarty',
        alphabetical_name: 'Anohni',
      });
      const req = { params: { id: '42' }, body: { artist_name: 'Anohni Hegarty' } } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      // The ARTIST id, never `existingCard.genre_id`: that field is the lowest
      // of a multi-genre artist's memberships, and probing it alone is the
      // BS#2563-review bug this argument shape forecloses. `artistIdFromName`
      // -- the single-genre probe -- must not be reached from the rename path
      // at all.
      expect(mockConflictingArtistIdForRename).toHaveBeenCalledWith('Anohni Hegarty', existingCard.artist_id);
      expect(mockArtistIdFromName).not.toHaveBeenCalled();
      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, { artist_name: 'Anohni Hegarty' });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('writes both artist_name and alphabetical_name from the same body', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockConflictingArtistIdForRename.mockResolvedValue(0);
      mockUpdateArtistInDB.mockResolvedValue({
        id: 42,
        artist_name: 'Anohni Hegarty',
        alphabetical_name: 'Hegarty, Anohni',
      });
      const req = {
        params: { id: '42' },
        body: { artist_name: 'Anohni Hegarty', alphabetical_name: 'Hegarty, Anohni' },
      } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, {
        artist_name: 'Anohni Hegarty',
        alphabetical_name: 'Hegarty, Anohni',
      });
    });

    // Advisory-only pre-check (BS#2106, no constraint backs it) -- matching
    // `addArtist`'s `artist_name_conflict` precedent rather than a bare 400.
    // The message deliberately does NOT say "in that genre" the way the two
    // create paths do: the client sent no genre and the probe spans all of
    // them, so naming one would be a guess.
    it('returns 409 with the conflicting artist when the new name collides in any of its genres', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockConflictingArtistIdForRename.mockResolvedValue(7);
      mockGetArtistById.mockResolvedValue({ artist_id: 7, artist_name: 'Antony', code_letters: 'AN' });
      const req = { params: { id: '42' }, body: { artist_name: 'Antony' } } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockConflictingArtistIdForRename).toHaveBeenCalledWith('Antony', existingCard.artist_id);
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        message: "Artist name already exists in one of this artist's genres.",
        reason: 'artist_name_conflict',
        artist: { artist_id: 7, artist_name: 'Antony', code_letters: 'AN' },
      });
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    // Self-exclusion lives in `conflictingArtistIdForRename` itself (BS#2563),
    // not a post-hoc `!== artistId` check here -- a probe that can still
    // return self would mask a genuine duplicate on a genre that already holds
    // a pre-existing fold-equal pair. The controller's job is just to pass its
    // own id through so the query can exclude it; the exclusion itself is
    // pinned end-to-end in `tests/integration/library.spec.js`.
    it('hands its own artist id to the probe so the query can exclude it', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockConflictingArtistIdForRename.mockResolvedValue(0);
      mockUpdateArtistInDB.mockResolvedValue({
        id: 42,
        artist_name: 'ANOHNI',
        alphabetical_name: 'Anohni',
      });
      const req = { params: { id: '42' }, body: { artist_name: 'ANOHNI' } } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockConflictingArtistIdForRename).toHaveBeenCalledWith('ANOHNI', existingCard.artist_id);
      expect(mockGetArtistById).not.toHaveBeenCalled();
      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, { artist_name: 'ANOHNI' });
    });

    // A miss on the second lookup means the row was deleted between the two
    // queries -- the name is free again, so the write proceeds rather than
    // 409ing with an `artist` the client can't act on. Same race tolerance
    // `addArtist` documents for its own pre-check.
    it('proceeds when the conflicting id from the pre-check no longer resolves to a row', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockConflictingArtistIdForRename.mockResolvedValue(7);
      mockGetArtistById.mockResolvedValue(null);
      mockUpdateArtistInDB.mockResolvedValue({
        id: 42,
        artist_name: 'Antony',
        alphabetical_name: 'Anohni',
      });
      const req = { params: { id: '42' }, body: { artist_name: 'Antony' } } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, { artist_name: 'Antony' });
    });

    it('skips the collision pre-check entirely when artist_name is unchanged', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockUpdateArtistInDB.mockResolvedValue({
        id: 42,
        artist_name: 'Anohni',
        alphabetical_name: 'Anohni Hegarty',
      });
      const req = {
        params: { id: '42' },
        body: { artist_name: existingCard.artist_name, alphabetical_name: 'Anohni Hegarty' },
      } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockConflictingArtistIdForRename).not.toHaveBeenCalled();
      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, {
        artist_name: existingCard.artist_name,
        alphabetical_name: 'Anohni Hegarty',
      });
    });

    it.each([
      ['a number', 123],
      ['an array', ['a']],
      ['an object', { toString: 'nope' }],
      ['a boolean', true],
    ])('returns 400 when artist_name is %s (non-string)', async (_label, value) => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      const req = { params: { id: '42' }, body: { artist_name: value } } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow('artist_name must be a non-empty string');
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    it('returns 400 when artist_name is whitespace-only', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      const req = { params: { id: '42' }, body: { artist_name: '   ' } } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow('artist_name must be a non-empty string');
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    it('returns 400 when artist_name exceeds 128 characters', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      const req = { params: { id: '42' }, body: { artist_name: 'x'.repeat(129) } } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow('artist_name must be 128 characters or fewer');
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    it('stores the NFC-normalized, trimmed artist_name', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockConflictingArtistIdForRename.mockResolvedValue(0);
      mockUpdateArtistInDB.mockResolvedValue({
        id: 42,
        artist_name: 'Anohni Hegarty',
        alphabetical_name: 'Anohni',
      });
      const req = { params: { id: '42' }, body: { artist_name: '  Anohni Hegarty  ' } } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, { artist_name: 'Anohni Hegarty' });
    });

    // TypeScript's `UpdateArtistRequest` is erased at runtime, so this
    // `typeof !== 'string'` guard is the ENTIRE runtime defense behind the
    // allowlist against a non-string reaching `.trim()` (TypeError -> 500) or
    // the UPDATE.
    it.each([
      ['a number', 123],
      ['an array', ['a']],
      ['an object', { toString: 'nope' }],
      ['a boolean', true],
    ])('returns 400 when alphabetical_name is %s', async (_label, value) => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      const req = { params: { id: '42' }, body: { alphabetical_name: value } } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow('alphabetical_name must be a non-empty string');
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    // `varchar(128)`; over-length input must 400 rather than reach the
    // UPDATE and trip PG 22001 ("value too long") -> 500 (#1551).
    it('returns 400 when alphabetical_name exceeds 128 characters', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      const req = { params: { id: '42' }, body: { alphabetical_name: 'x'.repeat(129) } } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow(
        'alphabetical_name must be 128 characters or fewer'
      );
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    it('accepts alphabetical_name at exactly 128 characters', async () => {
      const atLimit = 'x'.repeat(128);
      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockUpdateArtistInDB.mockResolvedValue({ id: 42, artist_name: 'Anohni', alphabetical_name: atLimit });
      const req = { params: { id: '42' }, body: { alphabetical_name: atLimit } } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, { alphabetical_name: atLimit });
    });

    it('returns 400 when alphabetical_name is whitespace-only', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      const req = { params: { id: '42' }, body: { alphabetical_name: '   ' } } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow('alphabetical_name must be a non-empty string');
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    it('trims surrounding whitespace before validating and storing', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockUpdateArtistInDB.mockResolvedValue({ id: 42, artist_name: 'Anohni', alphabetical_name: 'Anohni Hegarty' });
      const req = { params: { id: '42' }, body: { alphabetical_name: '  Anohni Hegarty  ' } } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, { alphabetical_name: 'Anohni Hegarty' });
    });

    // Review finding N2: the controller used to measure `trimmed.length` on
    // the RAW input while `updateArtistInDB` writes `.normalize('NFC')`, and
    // NFC is NOT length-non-increasing -- a full composition-exclusion
    // codepoint like U+0958 ('क़') is 1 UTF-16 unit raw but 2 after NFC (it
    // canonically decomposes to U+0915 + U+093C and, being excluded from
    // recomposition, stays decomposed). A 128-repeat of it passed the old
    // raw-length 400 and would have reached Postgres at NFC length 256,
    // tripping SQLSTATE 22001 ("value too long") -> 500 where the documented
    // answer is 400.
    // The fixtures below MUST use `'\u0958'` escape notation, never a literal
    // pasted into the source. An editor, a formatter, or a git filter that
    // normalizes the file silently rewrites that literal to its decomposed
    // form U+0915 U+093C -- which is what happened to an earlier revision of
    // these two tests. Once decomposed, the input is already NFC, so both
    // tests passed identically with and without the normalize-before-measure
    // fix they exist to pin: reverting the controller to measure the raw
    // `trim()`ed value left them green. Asserting the code points up front
    // makes that silent rewrite a test failure instead of a silent hole.
    it('returns 400 when alphabetical_name is within the raw-length limit but exceeds it after NFC normalization', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      const precomposed = '\u0958'; // 'क़' as a single composition-exclusion code point
      expect(precomposed.length).toBe(1);
      expect(precomposed.normalize('NFC')).toBe('\u0915\u093C');

      const compositionExclusion = precomposed.repeat(128); // raw length 128, NFC length 256
      expect(compositionExclusion.length).toBe(128);
      expect(compositionExclusion.normalize('NFC').length).toBe(256);

      const req = { params: { id: '42' }, body: { alphabetical_name: compositionExclusion } } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow(
        'alphabetical_name must be 128 characters or fewer'
      );
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    // `updateArtistInDB` always SETs `last_modified = NOW()`, which fires
    // `touch_library_watermark_from_artists` (migration 0105, FOR EACH
    // STATEMENT on `artists`) and advances the catalog conditional-GET
    // watermark — so a librarian hitting Save on an unchanged card makes every
    // iOS and dj-site poller re-download the full catalog for a write that
    // changed nothing. `updateAlbum` guards exactly this (#1555); this path
    // reaches it through a coarser statement-level trigger on the parent table.
    // BS#2597: the no-op short-circuit is one of the two PATCH 200 sites
    // that must answer in the same `ArtistCardWithDependentCounts` shape
    // `getArtistCard` serves -- a resubmit of the current value still writes
    // nothing, but it does not get to skip the counts.
    it('short-circuits a no-op edit without writing, so the catalog watermark does not advance', async () => {
      const noOpCounts = {
        release_count: 4,
        cross_reference_source_count: 1,
        cross_reference_target_count: 2,
        library_cross_reference_count: 3,
        compilation_credit_count: 5,
      };
      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockGetArtistDependentCounts.mockResolvedValue(noOpCounts);
      const req = {
        params: { id: '42' },
        body: { alphabetical_name: existingCard.alphabetical_name },
      } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
      expect(mockGetArtistDependentCounts).toHaveBeenCalledWith(42);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ ...existingCard, ...noOpCounts });
    });

    it('still writes when the value actually changes', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockUpdateArtistInDB.mockResolvedValue({ id: 42, artist_name: 'Anohni', alphabetical_name: 'Hegarty, Antony' });
      const req = { params: { id: '42' }, body: { alphabetical_name: 'Hegarty, Antony' } } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, { alphabetical_name: 'Hegarty, Antony' });
    });

    // Postgres measures `varchar(128)` in characters; a bare `.length` measures
    // UTF-16 units and counts every astral character twice, rejecting values PG
    // would store happily — undercutting the reject-over-truncate choice
    // `codePointLength` was written to protect.
    it('accepts a 128-code-point alphabetical_name containing astral characters', async () => {
      const astral = 'a'.repeat(127) + '\u{1F600}';
      expect([...astral].length).toBe(128);
      expect(astral.length).toBe(129);

      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockUpdateArtistInDB.mockResolvedValue({ id: 42, artist_name: 'Anohni', alphabetical_name: astral });
      const req = { params: { id: '42' }, body: { alphabetical_name: astral } } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, { alphabetical_name: astral });
    });

    it('stores the NFC-normalized value, not the raw composed form', async () => {
      mockGetArtistCardById.mockResolvedValue(existingCard);
      mockUpdateArtistInDB.mockResolvedValue({ id: 42, artist_name: 'Anohni', alphabetical_name: '\u0915\u093C' });
      // U+0958, 1 raw UTF-16 unit, normalizes to U+0915 U+093C (2 units).
      const req = { params: { id: '42' }, body: { alphabetical_name: '\u0958' } } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      // The DECOMPOSED form must reach the service. Asserting 'क़' here
      // would pass whether or not the controller normalizes.
      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, { alphabetical_name: '\u0915\u093C' });
    });

    // BS#2156 review: the AC says the endpoint allowlists exactly
    // `alphabetical_name` and rejects anything else -- these fields must 400
    // with a precise reason, not be accepted-and-silently-dropped as if the
    // edit had taken effect.
    it.each(['code_letters', 'genre_id', 'code_artist_number'])(
      'returns 400 rather than silently dropping %s, before the existence lookup',
      async (field) => {
        const req = {
          params: { id: '42' },
          body: { alphabetical_name: 'Anohni Renamed', [field]: field === 'code_letters' ? 'ZZ' : 999 },
        } as unknown as Request;
        const res = mockResponse();

        await expect(updateArtistCard(req, res, next)).rejects.toThrow(`not writable on this endpoint: ${field}`);
        expect(mockGetArtistCardById).not.toHaveBeenCalled();
        expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
      }
    );

    it('names every rejected field when several no-write-path fields are sent together', async () => {
      const req = {
        params: { id: '42' },
        body: {
          alphabetical_name: 'Anohni Renamed',
          code_letters: 'ZZ',
          genre_id: 999,
          code_artist_number: 7,
        },
      } as unknown as Request;
      const res = mockResponse();

      let caught: unknown;
      try {
        await updateArtistCard(req, res, next);
      } catch (err) {
        caught = err;
      }
      const message = (caught as Error).message;
      expect(message).toContain('genre_id (move genres with POST /library/artists/{id}/refile (to_genre_id))');
      expect(message).toContain('code_letters (re-letter with POST /library/artists/{id}/refile (code_letters))');
      expect(message).toContain('code_artist_number (re-file with POST /library/artists/{id}/refile)');
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    it('rejects a no-write-path field even when it is the only field on the body', async () => {
      const req = { params: { id: '42' }, body: { genre_id: 999 } } as unknown as Request;
      const res = mockResponse();

      await expect(updateArtistCard(req, res, next)).rejects.toThrow('not writable on this endpoint: genre_id');
      expect(mockUpdateArtistInDB).not.toHaveBeenCalled();
    });

    // BS#2597: the post-write 200 -- the other of the two PATCH sites that
    // must answer in the `ArtistCardWithDependentCounts` shape.
    it('returns 200 with the refreshed card shape (not the bare artists row) on success', async () => {
      const refreshed: ArtistCardMock = {
        artist_id: 42,
        artist_name: 'Anohni',
        alphabetical_name: 'Anohni Renamed',
        genre_id: 11,
        code_letters: 'AN',
        code_artist_number: 3,
      };
      const refreshedCounts = {
        release_count: 2,
        cross_reference_source_count: 0,
        cross_reference_target_count: 1,
        library_cross_reference_count: 4,
        compilation_credit_count: 3,
      };
      mockGetArtistCardById.mockResolvedValueOnce(existingCard).mockResolvedValueOnce(refreshed);
      mockUpdateArtistInDB.mockResolvedValue({
        id: 42,
        artist_name: 'Anohni',
        alphabetical_name: 'Anohni Renamed',
      });
      mockGetArtistDependentCounts.mockResolvedValue(refreshedCounts);
      const req = {
        params: { id: '42' },
        body: { alphabetical_name: 'Anohni Renamed' },
      } as unknown as Request;
      const res = mockResponse();

      await updateArtistCard(req, res, next);

      expect(mockUpdateArtistInDB).toHaveBeenCalledWith(42, {
        alphabetical_name: 'Anohni Renamed',
      });
      expect(mockGetArtistDependentCounts).toHaveBeenCalledWith(42);
      expect(res.status).toHaveBeenCalledWith(200);
      // Same field set GET /library/artists/:id serves — `artist_id`, not
      // `id`, PLUS the dependent counts (BS#2597 parity).
      expect(res.json).toHaveBeenCalledWith({ ...refreshed, ...refreshedCounts });
    });
  });

  describe('getArtistReleases (BS#2156)', () => {
    const releases = [
      {
        id: 7000,
        last_modified: new Date('2026-06-01'),
        format_name: 'vinyl - LP',
        genre_id: 11,
        code_letters: 'CH',
        code_artist_number: 4,
        code_number: 3,
        code_volume_letters: null,
        album_title: 'Edits',
        alternate_artist_name: null,
      },
    ];

    // Only used to prove existence -- the response never echoes the card
    // fields, so the exact content is irrelevant, only that it's non-null.
    const anyCard: ArtistCardMock = {
      artist_id: 42,
      artist_name: 'Chuquimamani-Condori',
      alphabetical_name: 'Chuquimamani-Condori',
      genre_id: 11,
      code_letters: 'CH',
      code_artist_number: 4,
    };

    beforeEach(() => {
      jest.clearAllMocks();
      mockCountReleasesForArtist.mockResolvedValue(1);
    });

    it('returns 404 when the artist does not exist', async () => {
      mockGetArtistCardById.mockResolvedValue(null);
      const req = { params: { id: '999' }, query: {} } as unknown as Request;
      const res = mockResponse();

      await expect(getArtistReleases(req, res, next)).rejects.toThrow('Artist not found');
      expect(mockGetReleasesForArtist).not.toHaveBeenCalled();
    });

    // BS#2156 review: an artist row with no genre_artist_crossreference must
    // 404 here the same way it already does on GET/PATCH
    // /library/artists/:id (both resolve existence through
    // `getArtistCardById`'s INNER JOIN) -- a plain `artists` lookup like
    // `getArtistNameById` would 200 with an empty release page instead.
    it('returns 404 when the artist has no genre crossreference, matching GET/PATCH', async () => {
      mockGetArtistCardById.mockResolvedValue(null);
      const req = { params: { id: '42' }, query: {} } as unknown as Request;
      const res = mockResponse();

      await expect(getArtistReleases(req, res, next)).rejects.toThrow('Artist not found');
      expect(mockGetArtistCardById).toHaveBeenCalledWith(42);
      expect(mockGetReleasesForArtist).not.toHaveBeenCalled();
    });

    it('returns 200 with a default-paginated release page on success', async () => {
      mockGetArtistCardById.mockResolvedValue(anyCard);
      mockGetReleasesForArtist.mockResolvedValue(releases);
      mockCountReleasesForArtist.mockResolvedValue(1);
      const req = { params: { id: '42' }, query: {} } as unknown as Request;
      const res = mockResponse();

      await getArtistReleases(req, res, next);

      expect(mockGetReleasesForArtist).toHaveBeenCalledWith(42, 0, 50, undefined);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ artist_id: 42, releases, total: 1, page: 0, totalPages: 1 });
    });

    it('passes an explicit page/limit through and reports totalPages', async () => {
      mockGetArtistCardById.mockResolvedValue(anyCard);
      mockGetReleasesForArtist.mockResolvedValue(releases);
      mockCountReleasesForArtist.mockResolvedValue(3107);
      const req = { params: { id: '1087' }, query: { page: '2', limit: '100' } } as unknown as Request;
      const res = mockResponse();

      await getArtistReleases(req, res, next);

      expect(mockGetReleasesForArtist).toHaveBeenCalledWith(1087, 2, 100, undefined);
      expect(res.json).toHaveBeenCalledWith({
        artist_id: 1087,
        releases,
        total: 3107,
        page: 2,
        totalPages: 32,
      });
    });

    // Unbounded, this endpoint hands any catalog:read DJ every row an artist
    // has — 3,107 of them for artist 1087, freely repeatable.
    //
    // The last four came in with the shared `parsePageParams` extraction: this
    // handler's inline parser truncated rather than rejected (`'2.9'` → 2,
    // `'7abc'` → 7) and put no ceiling on `page`, so an over-large `page`
    // produced an `OFFSET` the driver stringified as `"5e+21"` and Postgres
    // answered `bigint out of range` — a 500 where `app.yaml` documents a 400.
    it.each([
      ['limit above the maximum', { limit: '101' }, 'limit must not exceed 100'],
      ['a zero limit', { limit: '0' }, 'limit must be a positive integer'],
      ['a negative page', { page: '-1' }, 'page must be a non-negative integer'],
      ['a non-numeric limit', { limit: 'all' }, 'limit must be a positive integer'],
      ['a non-numeric page', { page: 'first' }, 'page must be a non-negative integer'],
      ['a fractional page', { page: '2.9' }, 'page must be a non-negative integer'],
      ['a fractional limit', { limit: '4.5' }, 'limit must be a positive integer'],
      ['a limit with trailing garbage', { limit: '7abc' }, 'limit must be a positive integer'],
      [
        'a page far past the safe-integer range',
        { page: '99999999999999999999' },
        'page must be a non-negative integer',
      ],
    ])('rejects %s with 400', async (_label, query, message) => {
      mockGetArtistCardById.mockResolvedValue(anyCard);
      const req = { params: { id: '1087' }, query } as unknown as Request;
      const res = mockResponse();

      await expect(getArtistReleases(req, res, next)).rejects.toThrow(message);
      expect(mockGetReleasesForArtist).not.toHaveBeenCalled();
    });

    it.each([
      ['page', { page: ['1', '2'] }, 'page must be a single string value'],
      ['limit', { limit: ['1', '2'] }, 'limit must be a single string value'],
    ])('rejects a repeated %s query key with 400', async (_label, query, message) => {
      const req = { params: { id: '1087' }, query } as unknown as Request;
      const res = mockResponse();

      await expect(getArtistReleases(req, res, next)).rejects.toThrow(message);
      expect(mockGetReleasesForArtist).not.toHaveBeenCalled();
    });

    // The band a per-parameter check cannot see: both factors are individually
    // safe integers, their PRODUCT is not, and the product is the OFFSET.
    it('rejects a page whose offset would leave the safe-integer range, naming the ceiling', async () => {
      mockGetArtistCardById.mockResolvedValue(anyCard);
      const req = { params: { id: '1087' }, query: { page: '1000000000000000' } } as unknown as Request;
      const res = mockResponse();

      // 1e15 is a safe integer; 1e15 * 50 (the default limit) is not.
      expect(Number.isSafeInteger(1_000_000_000_000_000)).toBe(true);
      await expect(getArtistReleases(req, res, next)).rejects.toThrow('page must not exceed');
      expect(mockGetReleasesForArtist).not.toHaveBeenCalled();
    });

    // The boundary in the other direction: the largest page that still keeps
    // the offset inside the safe range must be served, not rejected.
    it('serves the largest page whose offset is still a safe integer', async () => {
      mockGetArtistCardById.mockResolvedValue(anyCard);
      mockGetReleasesForArtist.mockResolvedValue([]);
      mockCountReleasesForArtist.mockResolvedValue(0);
      const maxPage = Math.floor(Number.MAX_SAFE_INTEGER / 50);
      const req = { params: { id: '1087' }, query: { page: String(maxPage) } } as unknown as Request;
      const res = mockResponse();

      await getArtistReleases(req, res, next);

      expect(mockGetReleasesForArtist).toHaveBeenCalledWith(1087, maxPage, 50, undefined);
    });
  });

  // BS#2637. Artist 431 ('Isis') is two unrelated bands sharing one artist
  // row: a hip-hop act filed `IS 1` under Hiphop (6) and a metal band filed
  // `IS 13` under Rock (11). Genre-blind, the card collapses onto the lowest
  // `genre_id` and the release table lists both bands' records, so a
  // librarian who asked for `Rock IS 13` gets a page headed `Hiphop IS 1`.
  describe('artist card and releases genre scope (BS#2637)', () => {
    const hiphopIsis: ArtistCardMock = {
      artist_id: 431,
      artist_name: 'Isis',
      alphabetical_name: 'Isis',
      genre_id: 6,
      code_letters: 'IS',
      code_artist_number: 1,
    };
    const rockIsis: ArtistCardMock = { ...hiphopIsis, genre_id: 11, code_artist_number: 13 };

    const counts = {
      release_count: 1,
      cross_reference_source_count: 0,
      cross_reference_target_count: 0,
      library_cross_reference_count: 0,
      compilation_credit_count: 0,
    };

    beforeEach(() => {
      jest.clearAllMocks();
      mockGetArtistDependentCounts.mockResolvedValue(counts);
      mockGetReleasesForArtist.mockResolvedValue([]);
      mockCountReleasesForArtist.mockResolvedValue(0);
    });

    it.each([
      ['Rock', '11', 11, rockIsis],
      ['Hiphop', '6', 6, hiphopIsis],
    ])('answers the card for the %s membership rather than the lowest', async (_label, raw, genreId, card) => {
      mockGetArtistCardByIdInGenre.mockResolvedValue(card);
      const req = { params: { id: '431' }, query: { genre_id: raw } } as unknown as Request;
      const res = mockResponse();

      await getArtistCard(req, res, next);

      expect(mockGetArtistCardByIdInGenre).toHaveBeenCalledWith(431, genreId);
      expect(mockGetArtistCardById).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({ ...card, ...counts });
    });

    // Every deployed client omits `genre_id`, so the unscoped path must keep
    // resolving exactly the collapse it resolved before the parameter existed.
    it('keeps collapsing to the lowest membership when no genre is named', async () => {
      mockGetArtistCardById.mockResolvedValue(hiphopIsis);
      const req = { params: { id: '431' }, query: {} } as unknown as Request;
      const res = mockResponse();

      await getArtistCard(req, res, next);

      expect(mockGetArtistCardById).toHaveBeenCalledWith(431);
      expect(mockGetArtistCardByIdInGenre).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({ ...hiphopIsis, ...counts });
    });

    // The page and its `total` must be scoped together: a filtered page under
    // an unfiltered count overstates `totalPages` and pages into nothing.
    it('scopes the release page AND its count to the named genre', async () => {
      mockGetArtistCardByIdInGenre.mockResolvedValue(rockIsis);
      const req = { params: { id: '431' }, query: { genre_id: '11' } } as unknown as Request;
      const res = mockResponse();

      await getArtistReleases(req, res, next);

      expect(mockGetReleasesForArtist).toHaveBeenCalledWith(431, 0, 50, 11);
      expect(mockCountReleasesForArtist).toHaveBeenCalledWith(431, 11);
    });

    it('leaves the release page artist-wide when no genre is named', async () => {
      mockGetArtistCardById.mockResolvedValue(hiphopIsis);
      const req = { params: { id: '431' }, query: {} } as unknown as Request;
      const res = mockResponse();

      await getArtistReleases(req, res, next);

      expect(mockGetReleasesForArtist).toHaveBeenCalledWith(431, 0, 50, undefined);
      expect(mockCountReleasesForArtist).toHaveBeenCalledWith(431, undefined);
    });

    it('resolves the release-page existence check in the named genre', async () => {
      mockGetArtistCardByIdInGenre.mockResolvedValue(rockIsis);
      const req = { params: { id: '431' }, query: { genre_id: '11' } } as unknown as Request;
      const res = mockResponse();

      await getArtistReleases(req, res, next);

      expect(mockGetArtistCardByIdInGenre).toHaveBeenCalledWith(431, 11);
      expect(mockGetArtistCardById).not.toHaveBeenCalled();
    });

    // A real id plus a genre it is not filed under is one query parameter away
    // from a 200, so it must not read as 'Artist not found' -- the librarian is
    // looking at the record that answer denies exists.
    it.each([
      ['the card', (req: Request, res: Response) => getArtistCard(req, res, next)],
      ['the release page', (req: Request, res: Response) => getArtistReleases(req, res, next)],
    ])('404s %s distinguishably when the artist has no membership in the named genre', async (_label, call) => {
      mockGetArtistCardByIdInGenre.mockResolvedValue(null);
      mockGetArtistById.mockResolvedValue({ artist_id: 431, artist_name: 'Isis', code_letters: 'IS' });
      const req = { params: { id: '431' }, query: { genre_id: '4' } } as unknown as Request;

      await expect(call(req, mockResponse())).rejects.toThrow('Artist not filed under genre 4');
      expect(mockGetArtistDependentCounts).not.toHaveBeenCalled();
      expect(mockGetReleasesForArtist).not.toHaveBeenCalled();
    });

    it.each([
      ['the card', (req: Request, res: Response) => getArtistCard(req, res, next)],
      ['the release page', (req: Request, res: Response) => getArtistReleases(req, res, next)],
    ])('404s %s as not-found for an unknown id even when a genre is named', async (_label, call) => {
      mockGetArtistCardByIdInGenre.mockResolvedValue(null);
      mockGetArtistById.mockResolvedValue(null);
      const req = { params: { id: '999' }, query: { genre_id: '11' } } as unknown as Request;

      await expect(call(req, mockResponse())).rejects.toThrow('Artist not found');
    });

    // The int4 guard the other genre parameters carry: out of range parses as
    // a fine JS integer and blows up in Postgres as SQLSTATE 22003, a 500.
    it.each([
      ['non-numeric', { genre_id: 'rock' }],
      ['blank', { genre_id: '' }],
      ['zero', { genre_id: '0' }],
      ['negative', { genre_id: '-11' }],
      ['fractional', { genre_id: '11.5' }],
      ['above INT4_MAX', { genre_id: '2147483648' }],
      ['repeated', { genre_id: ['6', '11'] }],
    ])('rejects a genre_id that is %s with 400, reading nothing', async (_label, query) => {
      const req = { params: { id: '431' }, query } as unknown as Request;

      await expect(getArtistCard(req, mockResponse(), next)).rejects.toThrow(/genre_id/);
      await expect(getArtistReleases(req, mockResponse(), next)).rejects.toThrow(/genre_id/);
      expect(mockGetArtistCardById).not.toHaveBeenCalled();
      expect(mockGetArtistCardByIdInGenre).not.toHaveBeenCalled();
      expect(mockGetReleasesForArtist).not.toHaveBeenCalled();
    });
  });

  describe('peekArtistReleaseNumber (BS#2502)', () => {
    // Only proves existence — the response never echoes card fields, so the
    // exact content is irrelevant, only that it is non-null.
    const anyCard: ArtistCardMock = {
      artist_id: 42,
      artist_name: 'Chuquimamani-Condori',
      alphabetical_name: 'Chuquimamani-Condori',
      genre_id: 11,
      code_letters: 'CH',
      code_artist_number: 4,
    };

    beforeEach(() => {
      jest.clearAllMocks();
    });

    // Both fields come out of ONE service call -- `peekArtistShelf`'s single
    // genre-scoped shelf read (BS#2588 review, finding 2) -- and the handler
    // must NOT also invoke `generateAlbumCodeNumber`, whose separate
    // `MAX(code_number)` query runs the identical predicate over the same
    // rows. Pinning the negative here is what keeps the second read from
    // drifting back in.
    it('returns next_code_number plus slots_in_use from one shelf read, scoped to genre_id', async () => {
      mockGetArtistCardById.mockResolvedValue(anyCard);
      mockPeekArtistShelf.mockResolvedValue({ next_code_number: 4, slots_in_use: { '3': ['', 'A'] } });
      const req = { params: { id: '42' }, query: { genre_id: '11' } } as unknown as Request;
      const res = mockResponse();

      await peekArtistReleaseNumber(req, res, next);

      expect(mockGetArtistCardById).toHaveBeenCalledWith(42);
      expect(mockPeekArtistShelf).toHaveBeenCalledWith(42, 11);
      expect(mockPeekArtistShelf).toHaveBeenCalledTimes(1);
      expect(mockGenerateAlbumCodeNumber).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ next_code_number: 4, slots_in_use: { '3': ['', 'A'] } });
    });

    // An empty shelf previews 1 and answers `slots_in_use` with an empty
    // object, not an omitted field.
    it('returns 1 and an empty slots_in_use for an artist with no releases in the queried genre', async () => {
      mockGetArtistCardById.mockResolvedValue(anyCard);
      mockPeekArtistShelf.mockResolvedValue({ next_code_number: 1, slots_in_use: {} });
      const req = { params: { id: '42' }, query: { genre_id: '15' } } as unknown as Request;
      const res = mockResponse();

      await peekArtistReleaseNumber(req, res, next);

      expect(mockPeekArtistShelf).toHaveBeenCalledWith(42, 15);
      expect(res.json).toHaveBeenCalledWith({ next_code_number: 1, slots_in_use: {} });
    });

    // Existence is resolved through `getArtistCardById` — the artist-wide 404
    // predicate GET/PATCH /artists/:id and /artists/:id/releases resolve when
    // no genre is named — so an unknown id (or an artist row with no genre
    // crossreference) 404s rather than previewing 1 as if the artist existed
    // with no releases. This endpoint takes no genre scope of its own; see
    // `peekArtistReleaseNumber`'s docblock.
    it('returns 404 for an unknown artist id, without reading the shelf', async () => {
      mockGetArtistCardById.mockResolvedValue(null);
      const req = { params: { id: '999' }, query: { genre_id: '11' } } as unknown as Request;
      const res = mockResponse();

      await expect(peekArtistReleaseNumber(req, res, next)).rejects.toThrow('Artist not found');
      expect(mockPeekArtistShelf).not.toHaveBeenCalled();
    });

    // A malformed id is the named 400 from `parseArtistId`, never a 500, and it
    // reaches neither the existence read nor the shelf read.
    it.each([
      ['non-numeric', 'abc'],
      ['above INT4_MAX', '2147483648'],
      ['exponent notation', '1e21'],
      ['zero', '0'],
      ['negative', '-42'],
      ['leading-zero padded', '007'],
      ['empty', ''],
    ])('rejects an id that is %s with 400', async (_label, rawId) => {
      const req = { params: { id: rawId }, query: { genre_id: '11' } } as unknown as Request;
      const res = mockResponse();

      await expect(peekArtistReleaseNumber(req, res, next)).rejects.toThrow('Invalid artist ID');
      expect(mockGetArtistCardById).not.toHaveBeenCalled();
      expect(mockPeekArtistShelf).not.toHaveBeenCalled();
    });

    // BS#2587: genre_id is a required query parameter, not an optional one
    // that falls back to genre-blind behaviour -- an omitted or malformed
    // value is the same named 400 shape `resolveArtistByCode` uses for its
    // own required `genre_id`, and it must reach neither the existence read
    // nor the shelf read.
    it.each([
      ['non-numeric', 'abc'],
      ['zero', '0'],
      ['negative', '-11'],
      ['repeated', ['11', '15']],
    ])('rejects a genre_id that is %s with 400', async (_label, rawGenreId) => {
      const req = { params: { id: '42' }, query: { genre_id: rawGenreId } } as unknown as Request;
      const res = mockResponse();

      await expect(peekArtistReleaseNumber(req, res, next)).rejects.toThrow('genre_id');
      expect(mockGetArtistCardById).not.toHaveBeenCalled();
      expect(mockPeekArtistShelf).not.toHaveBeenCalled();
    });

    // Finding 12: the generic 'genre_id' substring above is satisfied by
    // EITHER `parseCodeQueryInt` branch, so it cannot tell "the parameter was
    // never sent" from "a value was sent and failed the range check" --
    // pinning the distinguishable "Missing query parameter" message is what
    // makes deleting the `raw === undefined` branch go red.
    it('rejects a missing genre_id with the distinct "missing" message, not the range message', async () => {
      const req = { params: { id: '42' }, query: {} } as unknown as Request;
      const res = mockResponse();

      await expect(peekArtistReleaseNumber(req, res, next)).rejects.toThrow('Missing query parameter: genre_id');
      expect(mockGetArtistCardById).not.toHaveBeenCalled();
      expect(mockPeekArtistShelf).not.toHaveBeenCalled();
    });
  });

  describe('updateRotation (BS#2113)', () => {
    const reqFor = (body: Record<string, unknown>, id = '42') => ({ params: { id }, body }) as unknown as Request;

    beforeEach(() => {
      mockIsISODate.mockImplementation((date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date));
      // Default: the service reports a successful write. The linked/unlinked
      // precondition on the snapshot trio (review finding 4) now lives
      // entirely inside `libraryService.updateRotation`'s compare-and-set —
      // this controller never reads the row itself, so there is no "target an
      // uncatalogued row" fixture to arrange here the way there used to be.
      mockUpdateRotation.mockResolvedValue({ outcome: 'updated', rotation: { id: 42, artist_name: 'Juana Molina' } });
    });

    // The message is `Invalid rotation ID` (capital ID) because this handler
    // shares `parseResourceId` with the artist and album routes rather than
    // carrying its own parser. That one is stricter than the parser this
    // endpoint originally shipped -- it also rejects '42.0', '1e3', '+42' and
    // '007' -- and one implementation per router is the point. Safe to change
    // the wording: the endpoint is new and has no clients.
    it.each(['42.0', '1e3', '+42', '007', ' 42 ', '0x2a'])(
      'returns 400 for the non-canonical id spelling %s',
      async (rawId) => {
        const res = mockResponse();

        await expect(updateRotation(reqFor({ artist_name: 'x' }, rawId), res, next)).rejects.toThrow(
          'Invalid rotation ID'
        );
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      }
    );

    it('returns 400 for a non-numeric id', async () => {
      const res = mockResponse();

      await expect(updateRotation(reqFor({ artist_name: 'x' }, 'abc'), res, next)).rejects.toThrow(
        'Invalid rotation ID'
      );
      expect(mockUpdateRotation).not.toHaveBeenCalled();
    });

    it('returns 400 for a non-positive id', async () => {
      const res = mockResponse();

      await expect(updateRotation(reqFor({ artist_name: 'x' }, '0'), res, next)).rejects.toThrow('Invalid rotation ID');
      expect(mockUpdateRotation).not.toHaveBeenCalled();
    });

    it('returns 400 when no updatable field is provided', async () => {
      const res = mockResponse();

      await expect(updateRotation(reqFor({}), res, next)).rejects.toThrow('provide at least one of');
      expect(mockUpdateRotation).not.toHaveBeenCalled();
    });

    // The issue's explicit scope correction: alphabetical_name, format, and
    // format_size have no column on `rotation` and must be rejected outright,
    // not silently dropped like an unrecognized field would be.
    describe('no-column fields are rejected, not silently dropped (BS#2156 / dj-site#1169)', () => {
      it.each([['alphabetical_name'], ['format'], ['format_size']])('rejects %s', async (field) => {
        const res = mockResponse();

        await expect(updateRotation(reqFor({ artist_name: 'ok', [field]: 'nope' }), res, next)).rejects.toThrow(
          'no rotation column exists'
        );
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      });

      it('reports every rejected field at once', async () => {
        const res = mockResponse();

        await expect(
          updateRotation(reqFor({ alphabetical_name: 'a', format: 'LP', format_size: '12"' }), res, next)
        ).rejects.toThrow(/alphabetical_name.*format.*format_size/s);
      });
    });

    describe('per-field validation', () => {
      it('rejects an empty artist_name', async () => {
        const res = mockResponse();
        await expect(updateRotation(reqFor({ artist_name: '   ' }), res, next)).rejects.toThrow(
          'artist_name must be a non-empty string'
        );
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      });

      it('rejects an over-length album_title (>128 chars)', async () => {
        const res = mockResponse();
        await expect(updateRotation(reqFor({ album_title: 'a'.repeat(129) }), res, next)).rejects.toThrow(
          'album_title must be 128 characters or fewer'
        );
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      });

      // Postgres measures `varchar(128)` in characters; a bare `.length`
      // measures UTF-16 units and counts every astral character twice. This
      // string is 128 code points (PG stores it) but `.length === 129`, so
      // measuring the wrong unit made it creatable via `POST /library/rotation`
      // — which uses `codePointLength` — and un-editable here. A librarian
      // could not fix a typo elsewhere in the row without first shortening a
      // title the system had already accepted.
      it('accepts a 128-code-point album_title containing astral characters', async () => {
        const astral = 'a'.repeat(127) + '\u{1F600}';
        expect([...astral].length).toBe(128);
        expect(astral.length).toBe(129);

        const res = mockResponse();
        mockUpdateRotation.mockResolvedValueOnce({
          outcome: 'updated',
          rotation: { id: 42, album_title: astral },
        });

        await updateRotation(reqFor({ album_title: astral }), res, next);

        expect(mockUpdateRotation).toHaveBeenCalledWith(42, { album_title: astral });
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('rejects a malformed add_date', async () => {
        const res = mockResponse();
        await expect(updateRotation(reqFor({ add_date: '01/15/2024' }), res, next)).rejects.toThrow(
          'Incorrect Date Format: add_date'
        );
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      });

      it('rejects a malformed kill_date', async () => {
        const res = mockResponse();
        await expect(updateRotation(reqFor({ kill_date: '12/31/2025' }), res, next)).rejects.toThrow(
          'Incorrect Date Format: kill_date'
        );
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      });

      it('accepts an explicit null kill_date (clears the column)', async () => {
        const res = mockResponse();

        await updateRotation(reqFor({ kill_date: null }), res, next);

        expect(mockUpdateRotation).toHaveBeenCalledWith(42, { kill_date: null });
      });
    });

    // The snapshot trio is only meaningful on a rotation row with no library
    // link. `getRotationFromDB` projects COALESCE(artists.artist_name,
    // rotation.artist_name) and friends, so on a linked row the library join
    // wins and the write would be invisible on the only rotation read path —
    // while still breaking the "a library-LINKED rotation row carries NULL
    // denormalized names" invariant the flowsheet rotation-badge arms rest on.
    //
    // Review finding 4 moved the linked/unlinked decision into the service's
    // own compare-and-set, so from here the "row is linked" case is just
    // another shape the mocked service resolves to (`linked_conflict`) — the
    // controller no longer reads the row to decide this itself.
    describe('the denormalized snapshot trio is rejected on a catalogued row (BS#2080 invariant)', () => {
      beforeEach(() => {
        mockUpdateRotation.mockResolvedValue({ outcome: 'linked_conflict', albumId: 3 });
      });

      it.each([['artist_name'], ['album_title'], ['record_label']])(
        'rejects %s with a 409 naming the reason',
        async (field) => {
          const res = mockResponse();

          await expect(updateRotation(reqFor({ [field]: 'Stereolab' }), res, next)).rejects.toMatchObject({
            statusCode: 409,
            message: expect.stringContaining(field),
          });
          // Unlike the old read-then-write shape, the service IS called here —
          // it is the one deciding the row is linked, from inside its own
          // UPDATE, not from a controller-side pre-check.
          expect(mockUpdateRotation).toHaveBeenCalledWith(42, { [field]: 'Stereolab' });
        }
      );

      it('names every rejected snapshot field at once', async () => {
        const res = mockResponse();

        await expect(
          updateRotation(
            reqFor({ artist_name: 'Stereolab', album_title: 'Dots and Loops', record_label: 'Duophonic' }),
            res,
            next
          )
        ).rejects.toThrow(/artist_name.*album_title.*record_label/s);
      });

      // BS#2113 review finding 2: the remedy is field-specific, not a blanket
      // "edit the library release" — album_title/record_label really are
      // editable there, artist_name is not.
      it('honestly refuses to offer PATCH /library/:id as a remedy for artist_name', async () => {
        const res = mockResponse();

        await expect(updateRotation(reqFor({ artist_name: 'Stereolab' }), res, next)).rejects.toMatchObject({
          statusCode: 409,
          message: expect.stringContaining(
            'artist_name has no remedy here: library.artist_name is derived from the linked artists row via ' +
              'artist_id, and no endpoint currently supports renaming an artist'
          ),
        });
      });

      it('names the real remedy for album_title and record_label', async () => {
        const res = mockResponse();

        await expect(
          updateRotation(reqFor({ album_title: 'Dots and Loops', record_label: 'Duophonic' }), res, next)
        ).rejects.toMatchObject({
          statusCode: 409,
          message: expect.stringContaining('edit album_title, label via PATCH /library/3 instead'),
        });
      });

      it('still accepts add_date and kill_date — those have no library-join shadow', async () => {
        mockUpdateRotation.mockResolvedValue({
          outcome: 'updated',
          rotation: { id: 42, add_date: '2024-01-15', kill_date: null },
        });
        const res = mockResponse();

        await updateRotation(reqFor({ add_date: '2024-01-15', kill_date: null }), res, next);

        expect(mockUpdateRotation).toHaveBeenCalledWith(42, { add_date: '2024-01-15', kill_date: null });
        expect(res.status).toHaveBeenCalledWith(200);
      });

      // BS#2410: the FKs are pre-catalog fields too, so they take the same
      // 409 rather than the asymmetry where `record_label: 'X'` conflicts
      // while `label_id: 7` quietly succeeds on the very same linked row.
      it.each([
        ['format_id', 3],
        ['label_id', 91],
      ])('rejects %s with the same 409 the trio gets', async (field, value) => {
        const res = mockResponse();

        await expect(updateRotation(reqFor({ [field]: value }), res, next)).rejects.toMatchObject({
          statusCode: 409,
          message: expect.stringContaining(field),
        });
      });

      it('names a real remedy for both FKs — PATCH /library/:id accepts each by name', async () => {
        const res = mockResponse();

        await expect(updateRotation(reqFor({ format_id: 3, label_id: 91 }), res, next)).rejects.toMatchObject({
          statusCode: 409,
          message: expect.stringContaining('edit format_id, label_id via PATCH /library/3 instead'),
        });
      });
    });

    // BS#2410 item 4/5: the two FKs join the updatable set on the PATCH
    // surface, validated as integers here and against their tables before the
    // write, so a stale id is a named 400 rather than a PG 23503 → 500.
    describe('pre-catalog FKs (format_id / label_id) — BS#2410', () => {
      beforeEach(() => {
        mockGetFormatById.mockReset().mockResolvedValue({ id: 3, format_name: 'CD' });
        mockGetLabelById.mockReset().mockResolvedValue({ id: 91, label_name: 'Drag City' });
      });

      it('forwards both FKs to the service', async () => {
        mockUpdateRotation.mockResolvedValue({ outcome: 'updated', rotation: { id: 42, format_id: 3, label_id: 91 } });
        const res = mockResponse();

        await updateRotation(reqFor({ format_id: 3, label_id: 91 }), res, next);

        expect(mockUpdateRotation).toHaveBeenCalledWith(42, { format_id: 3, label_id: 91 });
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('accepts either FK as the ONLY field in the body', async () => {
        mockUpdateRotation.mockResolvedValue({ outcome: 'updated', rotation: { id: 42, format_id: 3 } });
        const res = mockResponse();

        await updateRotation(reqFor({ format_id: 3 }), res, next);

        expect(mockUpdateRotation).toHaveBeenCalledWith(42, { format_id: 3 });
      });

      it('accepts an explicit null to clear either FK', async () => {
        mockUpdateRotation.mockResolvedValue({ outcome: 'updated', rotation: { id: 42 } });
        const res = mockResponse();

        await updateRotation(reqFor({ format_id: null, label_id: null }), res, next);

        expect(mockUpdateRotation).toHaveBeenCalledWith(42, { format_id: null, label_id: null });
        // Nothing to look up when the caller is clearing the reference.
        expect(mockGetFormatById).not.toHaveBeenCalled();
        expect(mockGetLabelById).not.toHaveBeenCalled();
      });

      it.each([
        ['format_id', 0],
        ['format_id', -1],
        ['format_id', 1.5],
        ['format_id', '3'],
        ['label_id', 0],
        ['label_id', 'ninety-one'],
      ])('returns 400 for %s: %p', async (field, value) => {
        const res = mockResponse();

        await expect(updateRotation(reqFor({ [field]: value }), res, next)).rejects.toThrow(
          `${field} must be a positive integer or null`
        );
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      });

      // The established wording, verbatim — `updateAlbum` already 400s with
      // these exact strings for the same two dangling references.
      it('returns 400 with the established wording for a dangling format_id', async () => {
        mockGetFormatById.mockResolvedValue(undefined);
        const res = mockResponse();

        await expect(updateRotation(reqFor({ format_id: 4242 }), res, next)).rejects.toThrow(
          'format_id does not reference an existing format'
        );
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      });

      it('returns 400 with the established wording for a dangling label_id', async () => {
        mockGetLabelById.mockResolvedValue(undefined);
        const res = mockResponse();

        await expect(updateRotation(reqFor({ label_id: 4242 }), res, next)).rejects.toThrow(
          'label_id does not reference an existing label'
        );
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      });

      // `format` (the JSP's free-text field) stays rejected. Removing the
      // rejection would not enable anything — the wire field is `format_id` —
      // it would only turn a precise 400 into a silent 200-no-write.
      it('still rejects the no-column `format` field, now pointing at format_id', async () => {
        const res = mockResponse();

        await expect(updateRotation(reqFor({ format: 'CD' }), res, next)).rejects.toThrow(
          /no rotation column exists for format — .*format_id/
        );
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      });

      it('names both FKs in the empty-body 400, so the message lists what is writable', async () => {
        const res = mockResponse();

        await expect(updateRotation(reqFor({}), res, next)).rejects.toThrow(/format_id.*label_id/s);
      });
    });

    // Not writable today — the handler builds `updates` field-by-field and the
    // service loops a hardcoded five-key array — but nothing pinned it, so a
    // refactor to `Object.assign(set, updates)` would pass the whole suite
    // while opening BS#1029's trust-gated provenance columns to client writes.
    it('drops every server-derived and non-in-scope column the client sends', async () => {
      const res = mockResponse();

      await updateRotation(
        reqFor({
          add_date: '2024-01-15',
          legacy_rotation_id: 555_000_001,
          legacy_library_release_id: 555_000_002,
          discogs_release_id: 999777,
          discogs_release_id_source: 'discogs_direct_backfill',
          lml_identity_id: 8_888_888,
          tracklist_lookup_attempted_at: '2024-01-15T00:00:00.000Z',
          album_id: 7,
          rotation_bin: 'H',
        }),
        res,
        next
      );

      expect(mockUpdateRotation).toHaveBeenCalledWith(42, { add_date: '2024-01-15' });
    });

    it('trims and forwards only the fields present in the body (true partial semantics)', async () => {
      const res = mockResponse();

      await updateRotation(
        reqFor({
          artist_name: '  Juana Molina  ',
          album_title: 'DOGA',
        }),
        res,
        next
      );

      expect(mockUpdateRotation).toHaveBeenCalledWith(42, {
        artist_name: 'Juana Molina',
        album_title: 'DOGA',
      });
    });

    it('forwards all five in-scope fields, including kill_date, in one call', async () => {
      const res = mockResponse();

      await updateRotation(
        reqFor({
          artist_name: 'Jessica Pratt',
          album_title: 'On Your Own Love Again',
          record_label: 'Drag City',
          add_date: '2024-01-15',
          kill_date: '2024-06-01',
        }),
        res,
        next
      );

      expect(mockUpdateRotation).toHaveBeenCalledWith(42, {
        artist_name: 'Jessica Pratt',
        album_title: 'On Your Own Love Again',
        record_label: 'Drag City',
        add_date: '2024-01-15',
        kill_date: '2024-06-01',
      });
    });

    it('returns 200 with the updated row on success', async () => {
      const res = mockResponse();
      mockUpdateRotation.mockResolvedValue({
        outcome: 'updated',
        rotation: { id: 42, artist_name: 'Juana Molina', kill_date: null },
      });

      await updateRotation(reqFor({ artist_name: 'Juana Molina' }), res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ id: 42, artist_name: 'Juana Molina', kill_date: null });
    });

    // Covers both "never existed" and "deleted between validation and the
    // write" — the compare-and-set service can't (and doesn't try to) tell
    // those apart from a zero-row UPDATE, so both resolve to the same
    // `not_found` outcome the controller maps to 404.
    it('returns 404 when the service reports the row not found', async () => {
      const res = mockResponse();
      mockUpdateRotation.mockResolvedValue({ outcome: 'not_found' });

      await expect(updateRotation(reqFor({ artist_name: 'Juana Molina' }, '999'), res, next)).rejects.toThrow(
        'Rotation entry not found'
      );
    });

    describe('card_id + urls (BS#2473)', () => {
      it('rejects a non-positive card_id', async () => {
        const res = mockResponse();

        await expect(updateRotation(reqFor({ card_id: 0 }), res, next)).rejects.toThrow('card_id must be');
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      });

      it('passes an explicit null card_id through to the service (uncard the row)', async () => {
        const res = mockResponse();

        await updateRotation(reqFor({ card_id: null }), res, next);

        expect(mockUpdateRotation).toHaveBeenCalledWith(42, { card_id: null });
      });

      it('passes a valid positive card_id through to the service', async () => {
        const res = mockResponse();

        await updateRotation(reqFor({ card_id: 5 }), res, next);

        expect(mockUpdateRotation).toHaveBeenCalledWith(42, { card_id: 5 });
      });

      it('maps RotationCardBinMismatchError onto the named 409 (rotation_card_bin_mismatch)', async () => {
        mockUpdateRotation.mockRejectedValueOnce(new RotationCardBinMismatchError(5, 'S', 'M'));
        const res = mockResponse();

        await updateRotation(reqFor({ card_id: 5 }), res, next);

        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ reason: 'rotation_card_bin_mismatch' }));
      });

      it('rejects a non-string or blank urls entry, but never a scheme-less one', async () => {
        const res = mockResponse();

        await expect(updateRotation(reqFor({ urls: ['   '] }), res, next)).rejects.toThrow('non-blank strings');
        expect(mockUpdateRotation).not.toHaveBeenCalled();
      });

      it('accepts a bare-domain entry verbatim — same no-scheme-guarantee contract as the POST arm', async () => {
        const res = mockResponse();

        await updateRotation(reqFor({ urls: ['bandcamp.com/album/x'] }), res, next);

        expect(mockUpdateRotation).toHaveBeenCalledWith(42, { urls: ['bandcamp.com/album/x'] });
      });

      it('accepts a urls-only PATCH and passes the parsed array through', async () => {
        const res = mockResponse();

        await updateRotation(reqFor({ urls: ['https://example.com/a', 'https://example.com/b'] }), res, next);

        expect(mockUpdateRotation).toHaveBeenCalledWith(42, {
          urls: ['https://example.com/a', 'https://example.com/b'],
        });
      });

      it('accepts urls: [] to clear the set', async () => {
        const res = mockResponse();

        await updateRotation(reqFor({ urls: [] }), res, next);

        expect(mockUpdateRotation).toHaveBeenCalledWith(42, { urls: [] });
      });
    });
  });

  // BS#2807: after the cutover date a refused basis is the contract's 409 `review_required`.
  describe('the review gate (BS#2807)', () => {
    const refusal = new ReviewRequiredError('Every new release needs a review: put it on the review shelf first.');
    const body409 = { message: refusal.message, reason: 'review_required' };

    beforeEach(() => {
      jest.clearAllMocks();
      mockIsLmlConfigured.mockReturnValue(false);
      mockGetArtistNameById.mockResolvedValue('Juana Molina');
      mockGenerateAlbumCodeNumber.mockResolvedValue(1);
      mockCreateLabel.mockResolvedValue({ id: 99 });
    });

    it('POST /library answers 409 review_required, and the new label text was minted in the insert transaction', async () => {
      mockInsertAlbum.mockRejectedValue(refusal);
      const req = {
        body: { album_title: 'DOGA', artist_id: 42, label: 'Sonamos', genre_id: 11, format_id: 1 },
      } as unknown as Request;
      const res = mockResponse();

      await addAlbum(req, res, next);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(body409);
      // One transaction handle for the label upsert and the refused insert: the rollback takes the label back.
      const [, , labelTx] = mockCreateLabel.mock.calls[0] as unknown[];
      expect(labelTx).toBeDefined();
      expect(mockInsertAlbum.mock.calls[0][2]).toBe(labelTx);
    });

    it('POST /library/rotation answers 409 review_required for a typed-text add', async () => {
      mockAddToRotation.mockRejectedValue(refusal);
      const req = {
        body: { rotation_bin: 'L', artist_name: 'Jockstrap', album_title: 'I Love You Jennifer B' },
      } as unknown as Request;
      const res = mockResponse();

      await addRotation(req, res, next);

      expect(mockAddToRotation).toHaveBeenCalledWith(expect.anything(), { kind: 'pre_cutover' }, undefined);
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(body409);
    });

    describe('the legacy bases (BS#2810)', () => {
      const notEligible = new RotationNotEligibleError(
        'This rotation entry is already linked to a release, or was added after reviews moved into the DJ site, so it needs a review before it can be catalogued.'
      );
      const importReq = (from_rotation_id: unknown) =>
        ({
          body: { album_title: 'DOGA', artist_id: 42, label: 'Sonamos', genre_id: 11, format_id: 1, from_rotation_id },
        }) as unknown as Request;

      it('POST /library with from_rotation_id imports on the legacy_import basis and links on the same transaction', async () => {
        mockInsertAlbum.mockImplementation((album) => Promise.resolve({ id: 8, ...album }));
        mockLinkRotationToAlbum.mockResolvedValue({ outcome: 'linked', rotation: {}, flowsheetRowsLinked: 3 });
        const res = mockResponse();

        await addAlbum(importReq(12), res, next);

        expect(mockInsertAlbum).toHaveBeenCalledWith(
          expect.anything(),
          { kind: 'legacy_import', rotationId: 12 },
          expect.anything()
        );
        expect(mockLinkRotationToAlbum).toHaveBeenCalledWith(12, 8, mockInsertAlbum.mock.calls[0][2]);
        expect(res.status).toHaveBeenCalledWith(201);
      });

      it('POST /library without it still takes the pre_cutover basis and links nothing', async () => {
        mockInsertAlbum.mockImplementation((album) => Promise.resolve({ id: 8, ...album }));
        await addAlbum(importReq(undefined), mockResponse(), next);
        expect(mockInsertAlbum).toHaveBeenCalledWith(expect.anything(), { kind: 'pre_cutover' }, expect.anything());
        expect(mockLinkRotationToAlbum).not.toHaveBeenCalled();
      });

      it.each([
        [
          'an insert refused as not eligible',
          () => mockInsertAlbum.mockRejectedValue(notEligible),
          'This rotation entry is already linked to a release, or was added after reviews moved into the DJ site, so it needs a review before it can be catalogued.',
        ],
        [
          'a row linked between the check and the link',
          () => {
            mockInsertAlbum.mockImplementation((album) => Promise.resolve({ id: 8, ...album }));
            mockLinkRotationToAlbum.mockResolvedValue({ outcome: 'already_linked' });
          },
          'This rotation entry was linked or moved to another bin while the import was saving. Nothing was created; reload to see where it stands.',
        ],
        [
          'a row moved between the check and the link',
          () => {
            mockInsertAlbum.mockImplementation((album) => Promise.resolve({ id: 8, ...album }));
            mockLinkRotationToAlbum.mockResolvedValue({ outcome: 'moved' });
          },
          'This rotation entry was linked or moved to another bin while the import was saving. Nothing was created; reload to see where it stands.',
        ],
      ])('POST /library answers 409 rotation_not_eligible for %s', async (_label, arrange, message) => {
        arrange();
        const res = mockResponse();
        await addAlbum(importReq(12), res, next);
        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith({ message, reason: 'rotation_not_eligible' });
      });

      it.each([[0], [-1], [1.5], ['4'], [2147483648]])(
        'POST /library rejects from_rotation_id %p with a 400',
        async (value) => {
          await expect(addAlbum(importReq(value), mockResponse(), next)).rejects.toMatchObject({ statusCode: 400 });
          expect(mockInsertAlbum).not.toHaveBeenCalled();
        }
      );

      it('POST /library treats a null from_rotation_id as omitted and accepts INT4_MAX', async () => {
        mockInsertAlbum.mockImplementation((album) => Promise.resolve({ id: 8, ...album }));
        mockLinkRotationToAlbum.mockResolvedValue({ outcome: 'linked', rotation: {}, flowsheetRowsLinked: 0 });
        await addAlbum(importReq(null), mockResponse(), next);
        expect(mockInsertAlbum).toHaveBeenCalledWith(expect.anything(), { kind: 'pre_cutover' }, expect.anything());
        await addAlbum(importReq(2147483647), mockResponse(), next);
        expect(mockInsertAlbum).toHaveBeenLastCalledWith(
          expect.anything(),
          { kind: 'legacy_import', rotationId: 2147483647 },
          expect.anything()
        );
      });

      const moveReq = (extra: object = {}) =>
        ({
          body: {
            rotation_bin: 'L',
            artist_name: 'Jockstrap',
            album_title: 'I Love You Jennifer B',
            moved_from_rotation_id: 12,
            ...extra,
          },
        }) as unknown as Request;

      it('POST /library/rotation with moved_from_rotation_id takes the legacy_move basis', async () => {
        mockAddToRotation.mockResolvedValue({ id: 20, album_id: null, rotation_bin: 'L' });
        const res = mockResponse();
        await addRotation(moveReq(), res, next);
        expect(mockAddToRotation).toHaveBeenCalledWith(
          expect.anything(),
          { kind: 'legacy_move', fromRotationId: 12 },
          undefined
        );
        expect(res.status).toHaveBeenCalledWith(201);
      });

      it('POST /library/rotation answers 409 rotation_not_eligible when the move is refused', async () => {
        const moveSentence =
          "This rotation entry can't be moved to another bin this way. It is already linked to a release, or it was added after reviews moved into the DJ site.";
        mockAddToRotation.mockRejectedValue(new RotationNotEligibleError(moveSentence));
        const res = mockResponse();
        await addRotation(moveReq(), res, next);
        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith({ message: moveSentence, reason: 'rotation_not_eligible' });
      });

      it.each([
        ['a non-integer id', { moved_from_rotation_id: 'x' }],
        ['a non-positive id', { moved_from_rotation_id: 0 }],
        ['a negative id', { moved_from_rotation_id: -1 }],
        ['a fractional id', { moved_from_rotation_id: 1.5 }],
        ['a string id', { moved_from_rotation_id: '4' }],
        ['an id past int4', { moved_from_rotation_id: 2147483648 }],
        ['an album_id beside it', { album_id: 5 }],
      ])('POST /library/rotation rejects %s with a 400', async (_label, extra) => {
        await expect(addRotation(moveReq(extra), mockResponse(), next)).rejects.toMatchObject({ statusCode: 400 });
        expect(mockAddToRotation).not.toHaveBeenCalled();
      });

      it.each([
        [
          'album_id',
          { moved_from_rotation_id: undefined, album_id: 2147483648 },
          'Invalid Parameter: album_id must be a positive integer, or omitted for an uncatalogued release',
        ],
        [
          'card_id',
          { card_id: 2147483648 },
          "Invalid Parameter: card_id must be a positive integer, or omitted to file on the bin's newest card",
        ],
      ])(
        'POST /library/rotation rejects a %s past int4 with its existing 400 message',
        async (_field, extra, message) => {
          await expect(addRotation(moveReq(extra), mockResponse(), next)).rejects.toMatchObject({
            statusCode: 400,
            message,
          });
          expect(mockAddToRotation).not.toHaveBeenCalled();
        }
      );

      it('POST /library/rotation treats a null moved_from_rotation_id as omitted and accepts INT4_MAX', async () => {
        mockAddToRotation.mockResolvedValue({ id: 20, album_id: null, rotation_bin: 'L' });
        await addRotation(moveReq({ moved_from_rotation_id: null }), mockResponse(), next);
        expect(mockAddToRotation).toHaveBeenLastCalledWith(expect.anything(), { kind: 'pre_cutover' }, undefined);
        await addRotation(moveReq({ moved_from_rotation_id: 2147483647 }), mockResponse(), next);
        expect(mockAddToRotation).toHaveBeenLastCalledWith(
          expect.anything(),
          { kind: 'legacy_move', fromRotationId: 2147483647 },
          undefined
        );
      });
    });

    it('POST /library/filings answers 409 with reason review_required in the body, not just the status', async () => {
      mockGetArtistByCode.mockResolvedValue(null);
      mockArtistIdFromName.mockResolvedValue(0);
      mockInsertArtistWithGenreCrossreference.mockResolvedValue({
        id: 55,
        artist_name: 'Juana Molina',
        alphabetical_name: 'Juana Molina',
        code_letters: 'MO',
      });
      mockInsertAlbum.mockRejectedValue(refusal);
      const req = {
        body: {
          artist: { kind: 'create', artist_name: 'Juana Molina', code_letters: 'MO', genre_id: 11, code_number: 3 },
          release: { album_title: 'DOGA', label: 'Sonamos', genre_id: 11, format_id: 1 },
        },
      } as unknown as Request;
      const res = mockResponse();

      await createLibraryFiling(req, res, next);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(body409);
    });
  });

  describe('createLibraryFiling (POST /library/filings, BS#2474)', () => {
    const filingArtist = {
      kind: 'create',
      artist_name: 'Juana Molina',
      code_letters: 'MO',
      genre_id: 11,
      code_number: 3,
    };
    const filingRelease = { album_title: 'DOGA', label: 'Sonamos', genre_id: 11, format_id: 1 };
    const req = (overrides: Record<string, unknown> = {}) =>
      ({ body: { artist: { ...filingArtist }, release: { ...filingRelease }, ...overrides } }) as unknown as Request;

    beforeEach(() => {
      jest.clearAllMocks();
      mockIsLmlConfigured.mockReturnValue(false);
      mockGetArtistByCode.mockResolvedValue(null);
      mockArtistIdFromName.mockResolvedValue(0);
      mockCreateLabel.mockResolvedValue({ id: 77 });
      mockInsertArtistWithGenreCrossreference.mockResolvedValue({
        id: 55,
        artist_name: 'Juana Molina',
        alphabetical_name: 'Juana Molina',
        code_letters: 'MO',
      });
      mockGenerateAlbumCodeNumber.mockResolvedValue(1);
      mockInsertAlbum.mockResolvedValue({ id: 42, artist_id: 55, album_title: 'DOGA' });
    });

    it('files artist, release, and rotation through one transaction handle and answers the contract shapes', async () => {
      mockAddToRotation.mockResolvedValue({ id: 9, album_id: 42, rotation_bin: 'S' });
      const res = mockResponse();

      await createLibraryFiling(req({ rotation: { rotation_bin: 'S' } }), res, next);

      expect(mockInsertArtistWithGenreCrossreference).toHaveBeenCalledWith(
        { artist_name: 'Juana Molina', alphabetical_name: 'Juana Molina', code_letters: 'MO' },
        11,
        3,
        expect.anything()
      );
      // The label upsert is a write, so it must ride the SAME transaction —
      // `expect.anything()` rejects undefined, pinning that a handle was
      // actually passed (a bare-pool `createLabel` survives the rollback the
      // all-or-nothing contract promises to take back).
      expect(mockCreateLabel).toHaveBeenCalledWith('Sonamos', undefined, expect.anything());
      expect(mockInsertAlbum).toHaveBeenCalledWith(
        expect.objectContaining({ artist_id: 55, album_title: 'DOGA', label: 'Sonamos', label_id: 77 }),
        { kind: 'pre_cutover' },
        expect.anything()
      );
      expect(mockGenerateAlbumCodeNumber).toHaveBeenCalledWith(55, 11, expect.anything());
      expect(mockAddToRotation).toHaveBeenCalledWith(
        { rotation_bin: 'S', album_id: 42, card_id: undefined },
        { kind: 'pre_cutover' },
        undefined,
        expect.anything()
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        artist: {
          id: 55,
          artist_name: 'Juana Molina',
          code_letters: 'MO',
          code_artist_number: 3,
          code_comp_letter: null,
          genre_id: 11,
        },
        release: { id: 42, artist_id: 55, album_title: 'DOGA' },
        rotation: { id: 9, album_id: 42, rotation_bin: 'S' },
      });
    });

    // BS#2203: `fileLibraryRelease` receives the parsed bin, so the persisted
    // rotation row carries the canonical spelling.
    it.each([
      ['lowercase', 'h'],
      ['padded', ' H '],
    ])('persists the canonical bin for a %s rotation.rotation_bin', async (_label, raw) => {
      mockAddToRotation.mockResolvedValue({ id: 9, album_id: 42, rotation_bin: 'H' });
      const res = mockResponse();

      await createLibraryFiling(req({ rotation: { rotation_bin: raw } }), res, next);

      expect(mockAddToRotation).toHaveBeenCalledWith(
        { rotation_bin: 'H', album_id: 42, card_id: undefined },
        { kind: 'pre_cutover' },
        undefined,
        expect.anything()
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('answers artist_code_conflict with the full contract Artist and writes nothing', async () => {
      mockGetArtistByCode.mockResolvedValue({ artist_id: 8, artist_name: 'Stereolab', code_letters: 'MO' });
      const res = mockResponse();

      await createLibraryFiling(req(), res, next);

      expect(res.status).toHaveBeenCalledWith(409);
      // Not `ArtistCodeOwner` ({artist_id, artist_name, code_letters}): the
      // contract requires id/code_artist_number/genre_id too, or the typed
      // generated clients cannot decode the 409.
      expect(res.json).toHaveBeenCalledWith({
        message: 'Artist code already exists for that genre and code letters.',
        reason: 'artist_code_conflict',
        artist: { id: 8, artist_name: 'Stereolab', code_letters: 'MO', code_artist_number: 3, genre_id: 11 },
      });
      expect(mockInsertArtistWithGenreCrossreference).not.toHaveBeenCalled();
      expect(mockInsertAlbum).not.toHaveBeenCalled();
    });

    it('answers artist_name_conflict with the conflicting membership resolved in the filing genre', async () => {
      mockArtistIdFromName.mockResolvedValue(8);
      mockGetArtistCardByIdInGenre.mockResolvedValue({
        artist_id: 8,
        artist_name: 'Juana Molina',
        alphabetical_name: 'Molina, Juana',
        genre_id: 11,
        code_letters: 'JM',
        code_artist_number: 4,
      });
      const res = mockResponse();

      await createLibraryFiling(req(), res, next);

      expect(mockGetArtistCardByIdInGenre).toHaveBeenCalledWith(8, 11);
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Artist name already exists in that genre.',
        reason: 'artist_name_conflict',
        artist: { id: 8, artist_name: 'Juana Molina', code_letters: 'JM', code_artist_number: 4, genre_id: 11 },
      });
    });

    it('answers code-number exhaustion as a decodable 409: contract reason plus the standalone code discriminant', async () => {
      // Bucket MAX already at INT4_MAX, so the assigned number would overflow
      // the crossreference column.
      mockGenerateArtistNumber.mockResolvedValue(2147483648);
      const res = mockResponse();

      await createLibraryFiling(
        req({ artist: { kind: 'create', artist_name: 'Juana Molina', code_letters: 'MO', genre_id: 11 } }),
        res,
        next
      );

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'artist_code_conflict', code: 'artist_code_number_exhausted' })
      );
    });

    it('400s an over-length code_letters instead of letting the varchar(4) column 500', async () => {
      const res = mockResponse();

      await expect(
        createLibraryFiling(req({ artist: { ...filingArtist, code_letters: 'ABCDE' } }), res, next)
      ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('code_letters') });
    });

    it('400s a create arm whose artist.genre_id diverges from release.genre_id', async () => {
      const res = mockResponse();

      await expect(
        createLibraryFiling(req({ artist: { ...filingArtist, genre_id: 6 } }), res, next)
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('artist.genre_id must equal release.genre_id'),
      });
    });

    it('existing arm resolves the referenced artist in the RELEASE genre and skips creation', async () => {
      mockGetArtistCardByIdInGenre.mockResolvedValue({
        artist_id: 21,
        artist_name: 'Cat Power',
        alphabetical_name: 'Cat Power',
        genre_id: 11,
        code_letters: 'CA',
        code_artist_number: 9,
      });
      mockInsertAlbum.mockResolvedValue({ id: 43, artist_id: 21, album_title: 'DOGA' });
      const res = mockResponse();

      await createLibraryFiling(req({ artist: { kind: 'existing', artist_id: 21 } }), res, next);

      expect(mockGetArtistCardByIdInGenre).toHaveBeenCalledWith(21, 11);
      expect(mockInsertArtistWithGenreCrossreference).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          artist: { id: 21, artist_name: 'Cat Power', code_letters: 'CA', code_artist_number: 9, genre_id: 11 },
        })
      );
    });

    it('400s a dangling artist.artist_id (the contract declares no 404 on this route)', async () => {
      mockGetArtistCardByIdInGenre.mockResolvedValue(null);
      mockGetArtistById.mockResolvedValue(null);
      const res = mockResponse();

      await expect(
        createLibraryFiling(req({ artist: { kind: 'existing', artist_id: 999 } }), res, next)
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('does not reference an existing artist'),
      });
    });

    it('400s an existing artist with no code in the release genre, distinctly from the dangling-id case', async () => {
      mockGetArtistCardByIdInGenre.mockResolvedValue(null);
      mockGetArtistById.mockResolvedValue({ artist_id: 21, artist_name: 'Cat Power', code_letters: 'CA' });
      const res = mockResponse();

      await expect(
        createLibraryFiling(req({ artist: { kind: 'existing', artist_id: 21 } }), res, next)
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('no artist code in release.genre_id'),
      });
    });

    it('maps RotationCardBinMismatchError onto the named 409', async () => {
      mockAddToRotation.mockRejectedValue(new RotationCardBinMismatchError(7, 'H', 'S'));
      const res = mockResponse();

      await createLibraryFiling(req({ rotation: { rotation_bin: 'S', card_id: 7 } }), res, next);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ reason: 'rotation_card_bin_mismatch' }));
    });

    it('remaps the dangling-card 404 onto the declared 400, code intact', async () => {
      mockAddToRotation.mockRejectedValue(
        new WxycError('Rotation card not found', 404, { code: 'rotation_card_not_found' })
      );
      const res = mockResponse();

      await expect(
        createLibraryFiling(req({ rotation: { rotation_bin: 'S', card_id: 999 } }), res, next)
      ).rejects.toMatchObject({ statusCode: 400, code: 'rotation_card_not_found' });
    });

    it('runs the same post-insert enrichment the standalone add runs, and responds with the enriched release', async () => {
      mockIsLmlConfigured.mockReturnValue(true);
      mockCheckStreamingAvailability.mockResolvedValue({ on_streaming: true });
      mockLookupMetadata.mockResolvedValue(null);
      mockUpdateOnStreaming.mockResolvedValue({ id: 42, artist_id: 55, album_title: 'DOGA', on_streaming: true });
      const res = mockResponse();

      await createLibraryFiling(req(), res, next);

      expect(mockCheckStreamingAvailability).toHaveBeenCalledWith('Juana Molina', 'DOGA', {
        caller: 'library-add-album-streaming',
      });
      expect(mockUpdateOnStreaming).toHaveBeenCalledWith(42, true);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ release: expect.objectContaining({ on_streaming: true }) })
      );
    });
  });
});
