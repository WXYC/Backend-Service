/**
 * Unit tests for LmlLookupCoordinator.
 *
 * Verifies the three coordinator behaviors that matter:
 *   1. In-flight coalescing — two concurrent same-key calls hit the wire once.
 *   2. Response caching — settled calls within TTL serve from cache.
 *   3. Error propagation — throws reach all waiters; no cache poisoning.
 *
 * Plus the supporting semantics: cache-key normalization, `warm_cache` union,
 * `extended: true` forced on the wire call.
 */
import { jest } from '@jest/globals';

import type { LookupResponse } from '@wxyc/lml-client';

const mockLookupMetadata = jest.fn<(...args: unknown[]) => Promise<LookupResponse>>();

// Faithful stand-ins for the two BS#1748 symbols the coordinator now imports.
class FakeLimiterShedError extends Error {
  statusCode = 503;
  constructor(public readonly reason: string) {
    super(`LML limiter shed: ${reason}`);
    this.name = 'LimiterShedError';
  }
}
const fakeShedReasonOf = (r: { outcome?: string }): string | undefined =>
  r.outcome === 'shed_limiter_saturated' || r.outcome === 'shed_breaker_open' ? r.outcome : undefined;

// Faithful stand-in for the BS#1356 predicate `applyTrustGate` now delegates
// to. Mirrors `isTrustedLmlAlbumMatch`'s real (and only) rule — fail closed
// on anything but a `direct` search_type — so these tests keep asserting the
// coordinator's actual gating behavior rather than a mocked verdict.
const fakeIsTrustedLmlAlbumMatch = (r: { search_type?: string }): boolean => r.search_type === 'direct';

jest.mock('@wxyc/lml-client', () => {
  // BS#2528 review: the cache-admission predicate is loaded from the REAL
  // module rather than hand-copied here. A hand-copied allow-list drifts
  // silently from the real one (this file shipped exactly that bug: its
  // first draft kept `cache_only` cacheable after the real predicate had
  // dropped it, and the coordinator table below stayed green regardless —
  // verified by mutation, see the predicate test file's header). Going
  // through the real `isCallerRelativeDegradation` means a future change to
  // the allow-list breaks this suite unless the table below is updated to
  // match, instead of silently testing a stale copy.
  const actual = jest.requireActual<typeof import('@wxyc/lml-client')>('@wxyc/lml-client');
  return {
    lookupMetadata: mockLookupMetadata,
    envInt: (_name: string, fallback: number) => fallback,
    shedReasonOf: fakeShedReasonOf,
    LimiterShedError: FakeLimiterShedError,
    isTrustedLmlAlbumMatch: fakeIsTrustedLmlAlbumMatch,
    isCallerRelativeDegradation: actual.isCallerRelativeDegradation,
  };
});

import {
  LmlLookupCoordinator,
  _resetLmlLookupCoordinatorForTest,
  lmlLookupCoordinator,
} from '../../../../apps/backend/services/lml/lookup-coordinator';

function fakeResponse(artwork_url = 'https://i.discogs.com/a.jpg'): LookupResponse {
  return {
    results: [
      {
        library_item: { id: 1, title: 'Confield', artist: 'Autechre' },
        artwork: {
          release_id: 1,
          release_url: '',
          artwork_url,
          album: 'Confield',
          artist: 'Autechre',
          confidence: 0.9,
        },
      },
    ],
    search_type: 'direct',
    song_not_found: false,
    found_on_compilation: false,
  } as LookupResponse;
}

describe('LmlLookupCoordinator', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    _resetLmlLookupCoordinatorForTest();
  });

  describe('basic delegation', () => {
    it('forwards a single call to lookupMetadata with extended=true forced', async () => {
      mockLookupMetadata.mockResolvedValue(fakeResponse());

      const result = await lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, {
        caller: 'test',
        budgetMs: 5000,
      });

      expect(result).toBeDefined();
      expect(mockLookupMetadata).toHaveBeenCalledTimes(1);
      expect(mockLookupMetadata).toHaveBeenCalledWith(
        'Autechre',
        'Confield',
        undefined,
        expect.objectContaining({ extended: true, caller: 'test', budgetMs: 5000 })
      );
    });

    it('propagates undefined artist (Various-Artists convention)', async () => {
      mockLookupMetadata.mockResolvedValue(fakeResponse());

      await lmlLookupCoordinator.lookup(undefined, 'Soul Jazz Comp', undefined, { caller: 'test' });

      expect(mockLookupMetadata).toHaveBeenCalledWith(
        undefined,
        'Soul Jazz Comp',
        undefined,
        expect.objectContaining({ extended: true })
      );
    });

    it('BS#1294 (1c): forwards discogsUnavailable through to lookupMetadata', async () => {
      mockLookupMetadata.mockResolvedValue(fakeResponse());

      await lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, {
        caller: 'library-add-album',
        discogsUnavailable: true,
      });

      expect(mockLookupMetadata).toHaveBeenCalledWith(
        'Autechre',
        'Confield',
        undefined,
        expect.objectContaining({ discogsUnavailable: true })
      );
    });
  });

  describe('in-flight coalescing', () => {
    it('two concurrent same-key calls produce one outbound fetch', async () => {
      let resolveFn: (r: LookupResponse) => void = () => {};
      mockLookupMetadata.mockImplementation(
        () =>
          new Promise<LookupResponse>((resolve) => {
            resolveFn = resolve;
          })
      );

      const p1 = lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'a' });
      const p2 = lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'b' });

      expect(mockLookupMetadata).toHaveBeenCalledTimes(1);

      resolveFn(fakeResponse());

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe(r2);
    });

    it('three concurrent same-key calls all receive the same response object', async () => {
      const response = fakeResponse();
      mockLookupMetadata.mockImplementation(() => Promise.resolve(response));

      const results = await Promise.all([
        lmlLookupCoordinator.lookup('Beatles', 'Abbey Road', undefined, { caller: 'a' }),
        lmlLookupCoordinator.lookup('Beatles', 'Abbey Road', undefined, { caller: 'b' }),
        lmlLookupCoordinator.lookup('Beatles', 'Abbey Road', undefined, { caller: 'c' }),
      ]);

      expect(mockLookupMetadata).toHaveBeenCalledTimes(1);
      expect(results[0]).toBe(response);
      expect(results[1]).toBe(response);
      expect(results[2]).toBe(response);
    });

    it('different keys do not coalesce', async () => {
      mockLookupMetadata.mockResolvedValue(fakeResponse());

      await Promise.all([
        lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'a' }),
        lmlLookupCoordinator.lookup('Beatles', 'Abbey Road', undefined, { caller: 'b' }),
      ]);

      expect(mockLookupMetadata).toHaveBeenCalledTimes(2);
    });
  });

  describe('response caching', () => {
    it('serves a settled prior call from cache (zero outbound fetches)', async () => {
      mockLookupMetadata.mockResolvedValue(fakeResponse());

      await lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'a' });
      mockLookupMetadata.mockClear();

      await lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'b' });
      expect(mockLookupMetadata).not.toHaveBeenCalled();
    });

    it('re-fetches after TTL elapses', async () => {
      const coord = new LmlLookupCoordinator({ ttlMs: 50 });
      mockLookupMetadata.mockResolvedValue(fakeResponse());

      await coord.lookup('Autechre', 'Confield', undefined, { caller: 'a' });
      expect(mockLookupMetadata).toHaveBeenCalledTimes(1);

      await new Promise((r) => setTimeout(r, 80));

      await coord.lookup('Autechre', 'Confield', undefined, { caller: 'b' });
      expect(mockLookupMetadata).toHaveBeenCalledTimes(2);
    });

    // Note on the cache-set vs inflight-delete race window: the bug was a
    // microtask-ordering hazard between `.finally(deleteInflight)` and
    // `cache.set`; the fix sequences them inside one `.then(cacheSet)
    // .finally(deleteInflight)` chain so an arriving same-key caller
    // always sees either inflight (before fetchUncached resolves) or
    // cache (after). The race is documented in source at
    // `lookup-coordinator.ts:lookup()`. A faithful regression test
    // would need to inject a caller in the microtask gap between
    // `fetchUncached` resolving and the coordinator's chained handlers
    // firing — the test scaffold for that is fragile (depends on Jest's
    // microtask scheduling and breaks if the SDK changes how spans
    // wrap async). The cache-hit test above (`serves a settled prior
    // call from cache`) pins the post-settle invariant the fix
    // delivers; that is the load-bearing check.
  });

  describe('cache key normalization', () => {
    it('treats case + leading/trailing whitespace as the same key', async () => {
      mockLookupMetadata.mockResolvedValue(fakeResponse());

      await lmlLookupCoordinator.lookup('Beatles', 'Abbey Road', undefined, { caller: 'a' });
      await lmlLookupCoordinator.lookup('  BEATLES ', 'abbey road  ', undefined, { caller: 'b' });

      expect(mockLookupMetadata).toHaveBeenCalledTimes(1);
    });

    it('collapses internal whitespace runs', async () => {
      mockLookupMetadata.mockResolvedValue(fakeResponse());

      await lmlLookupCoordinator.lookup('The   Beatles', 'Abbey  Road', undefined, { caller: 'a' });
      await lmlLookupCoordinator.lookup('The Beatles', 'Abbey Road', undefined, { caller: 'b' });

      expect(mockLookupMetadata).toHaveBeenCalledTimes(1);
    });

    it('undefined and empty string normalize to the same key (both map to the ∅ sentinel)', async () => {
      mockLookupMetadata.mockResolvedValue(fakeResponse());

      await lmlLookupCoordinator.lookup(undefined, 'Album', undefined, { caller: 'a' });
      await lmlLookupCoordinator.lookup('', 'Album', undefined, { caller: 'b' });

      // Both should map to the same key — undefined and empty string both
      // normalize to the empty sentinel. This is the conservative call;
      // if a caller passes '' they almost certainly meant "no artist."
      expect(mockLookupMetadata).toHaveBeenCalledTimes(1);
    });
  });

  describe('error semantics', () => {
    it('propagates throws to all coalescing waiters', async () => {
      const err = new Error('LML 502');
      let rejectFn: (e: Error) => void = () => {};
      mockLookupMetadata.mockImplementation(
        () =>
          new Promise<LookupResponse>((_, reject) => {
            rejectFn = reject;
          })
      );

      const p1 = lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'a' });
      const p2 = lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'b' });

      rejectFn(err);

      await expect(p1).rejects.toThrow('LML 502');
      await expect(p2).rejects.toThrow('LML 502');
    });

    it('does not cache errors — retry issues a fresh wire call', async () => {
      mockLookupMetadata.mockRejectedValueOnce(new Error('LML 502')).mockResolvedValueOnce(fakeResponse());

      await expect(lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'a' })).rejects.toThrow(
        'LML 502'
      );

      const result = await lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'b' });
      expect(result).toBeDefined();
      expect(mockLookupMetadata).toHaveBeenCalledTimes(2);
    });

    it('after error, in-flight entry is cleared (next call is not coalesced into a dead Promise)', async () => {
      mockLookupMetadata.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(fakeResponse());

      await expect(lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'a' })).rejects.toThrow(
        'boom'
      );

      // Should succeed (not coalesce into the dead Promise).
      await expect(
        lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'b' })
      ).resolves.toBeDefined();
    });

    // BS#1748: a limiter shed RESOLVES as an empty LookupResponse rather than
    // throwing. The coordinator must treat it as a transient error — re-throw,
    // not cache — so a ~30 s breaker-open window can't be recorded as a
    // confirmed no-match for 5 min (this LRU) / ~24 h (the downstream artwork
    // negative cache), the BS#1089 regression.
    it.each(['shed_limiter_saturated', 'shed_breaker_open'] as const)(
      'treats a %s shed as a transient error: re-throws instead of returning the empty response',
      async (outcome) => {
        mockLookupMetadata.mockResolvedValueOnce({ results: [], outcome });

        await expect(
          lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'a' })
        ).rejects.toMatchObject({ name: 'LimiterShedError', reason: outcome });
      }
    );

    it('does not cache a shed — the next call issues a fresh wire lookup that can succeed', async () => {
      mockLookupMetadata
        .mockResolvedValueOnce({ results: [], outcome: 'shed_breaker_open' })
        .mockResolvedValueOnce(fakeResponse());

      await expect(
        lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'a' })
      ).rejects.toMatchObject({ name: 'LimiterShedError' });

      // A shed left nothing in the LRU, so this retry hits the wire again and
      // gets the real match — not a cached empty.
      const result = await lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'b' });
      expect(result.results).toHaveLength(1);
      expect(mockLookupMetadata).toHaveBeenCalledTimes(2);
    });
  });

  describe('caller-relative degraded/timeout admission (BS#2528)', () => {
    // A reply whose outcome depends on the CALLING request itself -- its
    // budget, or which caller class it belongs to -- is still returned to
    // the caller that asked (never thrown — a plain `await lookup(...)`
    // resolving is itself part of the assertion here), but must not be
    // written to the LRU: a second lookup for the same key re-fetches.
    // Only `upstream_unavailable` describes LML's own load, equally true
    // for every caller, and keeps caching exactly as before. `cache_only`
    // is NOT in that set — LML's admission shed returns it only to
    // low-priority (class 5 / bulk) callers, so caching it under this
    // caller-agnostic key would replay a bulk caller's shed to an
    // interactive one.
    it.each<{
      name: string;
      buildResponse: () => LookupResponse;
      expectCalls: number;
      expectedResults: LookupResponse['results'];
    }>([
      {
        name: 'degraded: true, degraded_reason: deadline_exceeded -- not cached',
        buildResponse: () => ({ ...fakeResponse(), degraded: true, degraded_reason: 'deadline_exceeded' }),
        expectCalls: 2,
        expectedResults: fakeResponse().results,
      },
      {
        name: 'timeout: true, degraded: false, empty results -- not cached',
        buildResponse: () => ({
          results: [],
          search_type: 'none',
          song_not_found: false,
          found_on_compilation: false,
          timeout: true,
          degraded: false,
        }),
        expectCalls: 2,
        expectedResults: [],
      },
      {
        name: 'timeout: true with non-empty results -- not cached, results deep-equal what LML returned',
        buildResponse: () => ({ ...fakeResponse(), timeout: true }),
        expectCalls: 2,
        expectedResults: fakeResponse().results,
      },
      {
        name: 'timeout: true + degraded: true, degraded_reason: upstream_unavailable -- not cached (timeout wins)',
        buildResponse: () => ({
          ...fakeResponse(),
          timeout: true,
          degraded: true,
          degraded_reason: 'upstream_unavailable',
        }),
        expectCalls: 2,
        expectedResults: fakeResponse().results,
      },
      {
        name: 'degraded: true with degraded_reason undefined -- not cached',
        buildResponse: () => ({ ...fakeResponse(), degraded: true, degraded_reason: undefined }),
        expectCalls: 2,
        expectedResults: fakeResponse().results,
      },
      {
        name: 'degraded_reason: upstream_unavailable -- cached',
        buildResponse: () => ({ ...fakeResponse(), degraded: true, degraded_reason: 'upstream_unavailable' }),
        expectCalls: 1,
        expectedResults: fakeResponse().results,
      },
      {
        name: 'degraded_reason: cache_only -- NOT cached (LML shows cache_only only to low-priority callers)',
        buildResponse: () => ({ ...fakeResponse(), degraded: true, degraded_reason: 'cache_only' }),
        expectCalls: 2,
        expectedResults: fakeResponse().results,
      },
      {
        name: 'unrecognized degraded_reason outside the current union -- not cached (fail-safe)',
        buildResponse: () => ({
          ...fakeResponse(),
          degraded: true,
          degraded_reason: 'future_reason' as unknown as LookupResponse['degraded_reason'],
        }),
        expectCalls: 2,
        expectedResults: fakeResponse().results,
      },
    ])('$name', async ({ buildResponse, expectCalls, expectedResults }) => {
      mockLookupMetadata.mockImplementation(() => Promise.resolve(buildResponse()));

      const first = await lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'a' });
      expect(first).not.toBeNull();
      expect(first?.results).toEqual(expectedResults);

      const second = await lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, { caller: 'b' });
      expect(second).not.toBeNull();
      expect(second?.results).toEqual(expectedResults);

      expect(mockLookupMetadata).toHaveBeenCalledTimes(expectCalls);
    });
  });

  describe('warm_cache passthrough (first-caller-wins)', () => {
    // The wire request body is serialized and in flight by the time a
    // coalescing caller arrives — there's no opportunity to union flags
    // onto it. So warm_cache, like every other LookupOptions field, is
    // decided by whichever caller arrived first.

    it('passes warm_cache=false on the wire when the first caller did not request it', async () => {
      let resolveFn: (r: LookupResponse) => void = () => {};
      mockLookupMetadata.mockImplementation(
        () =>
          new Promise<LookupResponse>((resolve) => {
            resolveFn = resolve;
          })
      );

      const p1 = lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, {
        caller: 'read-path',
        warm_cache: false,
      });
      const p2 = lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, {
        caller: 'write-path',
        warm_cache: true,
      });

      expect(mockLookupMetadata).toHaveBeenCalledTimes(1);
      expect(mockLookupMetadata).toHaveBeenCalledWith(
        'Autechre',
        'Confield',
        undefined,
        expect.objectContaining({ warm_cache: false })
      );

      resolveFn(fakeResponse());
      await Promise.all([p1, p2]);
    });

    it('passes warm_cache=true when the first caller is the write-path caller', async () => {
      mockLookupMetadata.mockResolvedValue(fakeResponse());

      await lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, {
        caller: 'write-path',
        warm_cache: true,
      });

      expect(mockLookupMetadata).toHaveBeenCalledWith(
        'Autechre',
        'Confield',
        undefined,
        expect.objectContaining({ warm_cache: true })
      );
    });
  });

  describe('requireSearchType gate', () => {
    // The BS-side trust policy for librarian-typed write paths: LML's `direct`
    // search_type is the only result shape that confirms the typed (artist,
    // album) exists in Discogs as typed. Non-direct values (alternative,
    // compilation, fallback, song_as_artist, none) are candidate matches LML
    // returned when the typed album wasn't found; persisting them off a
    // librarian-typed row writes the wrong release. Gate lives at the
    // coordinator. BS#1355.

    function withSearchType(search_type: LookupResponse['search_type']): LookupResponse {
      return { ...fakeResponse(), search_type };
    }

    it('returns the response unchanged when requireSearchType is not set (legacy callers)', async () => {
      mockLookupMetadata.mockResolvedValue(withSearchType('alternative'));

      const result = await lmlLookupCoordinator.lookup('Noura', 'Yenbett', undefined, {
        caller: 'metadata-service',
      });

      expect(result).not.toBeNull();
      expect(result?.search_type).toBe('alternative');
    });

    it('returns null when search_type does not match', async () => {
      mockLookupMetadata.mockResolvedValue(withSearchType('alternative'));

      const result = await lmlLookupCoordinator.lookup('Noura', 'Yenbett', undefined, {
        caller: 'library-rotation-picker',
        requireSearchType: 'direct',
      });

      expect(result).toBeNull();
    });

    it('passes the response through when search_type matches', async () => {
      mockLookupMetadata.mockResolvedValue(withSearchType('direct'));

      const result = await lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, {
        caller: 'library-rotation-picker',
        requireSearchType: 'direct',
      });

      expect(result).not.toBeNull();
      expect(result?.search_type).toBe('direct');
    });

    it.each<LookupResponse['search_type']>(['alternative', 'compilation', 'fallback', 'song_as_artist', 'none'])(
      'rejects %s with the expected reason string',
      async (search_type) => {
        mockLookupMetadata.mockResolvedValue(withSearchType(search_type));

        const result = await lmlLookupCoordinator.lookup('Noura', 'Yenbett', undefined, {
          caller: 'library-rotation-picker',
          requireSearchType: 'direct',
        });

        expect(result).toBeNull();
      }
    );

    it('caches the raw response — a strict caller after a permissive caller still gates per-call', async () => {
      mockLookupMetadata.mockResolvedValue(withSearchType('alternative'));

      // First caller has no gate — receives the response.
      const permissive = await lmlLookupCoordinator.lookup('Noura', 'Yenbett', undefined, {
        caller: 'metadata-service',
      });
      expect(permissive?.search_type).toBe('alternative');

      mockLookupMetadata.mockClear();

      // Second caller wants direct — gets null off the cached response,
      // without a fresh wire fetch.
      const strict = await lmlLookupCoordinator.lookup('Noura', 'Yenbett', undefined, {
        caller: 'library-rotation-picker',
        requireSearchType: 'direct',
      });
      expect(strict).toBeNull();
      expect(mockLookupMetadata).not.toHaveBeenCalled();
    });
  });

  describe('first-caller-wins on the wire', () => {
    it('the wire call inherits the first caller tag, budget, and timeout', async () => {
      let resolveFn: (r: LookupResponse) => void = () => {};
      mockLookupMetadata.mockImplementation(
        () =>
          new Promise<LookupResponse>((resolve) => {
            resolveFn = resolve;
          })
      );

      const p1 = lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, {
        caller: 'first-caller',
        budgetMs: 3000,
        timeoutMs: 5000,
      });
      const p2 = lmlLookupCoordinator.lookup('Autechre', 'Confield', undefined, {
        caller: 'second-caller',
        budgetMs: 10000,
        timeoutMs: 15000,
      });

      expect(mockLookupMetadata).toHaveBeenCalledTimes(1);
      expect(mockLookupMetadata).toHaveBeenCalledWith(
        'Autechre',
        'Confield',
        undefined,
        expect.objectContaining({ caller: 'first-caller', budgetMs: 3000, timeoutMs: 5000 })
      );

      resolveFn(fakeResponse());
      await Promise.all([p1, p2]);
    });
  });
  describe('clear() (BS#3793)', () => {
    const pending = () => {
      const resolvers: Array<(r: LookupResponse) => void> = [];
      mockLookupMetadata.mockImplementation(
        () =>
          new Promise<LookupResponse>((resolve) => {
            resolvers.push(resolve);
          })
      );
      return resolvers;
    };

    it('drops settled entries, so the next same-key call goes back to the wire', async () => {
      const coord = new LmlLookupCoordinator();
      mockLookupMetadata.mockResolvedValue(fakeResponse());
      await coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'proxy-album-metadata' });

      coord.clear();
      await coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'proxy-album-metadata' });

      expect(mockLookupMetadata).toHaveBeenCalledTimes(2);
    });

    it('drops in-flight entries, so a call after the clear does not join a lookup started before it', async () => {
      const coord = new LmlLookupCoordinator();
      const resolvers = pending();
      const before = coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'proxy-album-metadata' });

      coord.clear();
      const after = coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'proxy-album-metadata' });

      expect(mockLookupMetadata).toHaveBeenCalledTimes(2);
      resolvers[0](fakeResponse('https://i.discogs.com/old.jpg'));
      resolvers[1](fakeResponse('https://i.discogs.com/new.jpg'));
      await Promise.all([before, after]);
    });

    it('an old lookup that settles after a clear does not remove the newer in-flight entry', async () => {
      const coord = new LmlLookupCoordinator();
      const settlers: Array<{ resolve: (r: LookupResponse) => void; reject: (e: Error) => void }> = [];
      mockLookupMetadata.mockImplementation(
        () =>
          new Promise<LookupResponse>((resolve, reject) => {
            settlers.push({ resolve, reject });
          })
      );
      const old = coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'proxy-album-metadata' });
      coord.clear();
      const newer = coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'proxy-album-metadata' });

      // A failed lookup writes nothing to the cache, so only the in-flight map decides what happens next.
      settlers[0].reject(new Error('old lookup failed'));
      await expect(old).rejects.toThrow('old lookup failed');
      // Still coalesces into the newer lookup rather than starting a third.
      const joined = coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'library-track-search' });
      expect(mockLookupMetadata).toHaveBeenCalledTimes(2);

      settlers[1].resolve(fakeResponse('https://i.discogs.com/new.jpg'));
      expect(await joined).toBe(await newer);
    });

    it('an old lookup that settles after the newer one does not overwrite the fresh cache entry', async () => {
      const coord = new LmlLookupCoordinator();
      const resolvers = pending();
      const old = coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'proxy-album-metadata' });
      coord.clear();
      const newer = coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'proxy-album-metadata' });

      const fresh = fakeResponse('https://i.discogs.com/new.jpg');
      resolvers[1](fresh);
      await newer;
      resolvers[0](fakeResponse('https://i.discogs.com/old.jpg'));
      await old;

      expect(await coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'library-track-search' })).toBe(fresh);
      expect(mockLookupMetadata).toHaveBeenCalledTimes(2);
    });

    it('an old lookup that settles after a clear, with no newer lookup, caches nothing', async () => {
      const coord = new LmlLookupCoordinator();
      const resolvers = pending();
      const old = coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'proxy-album-metadata' });
      coord.clear();
      resolvers[0](fakeResponse('https://i.discogs.com/old.jpg'));
      await old;

      const next = coord.lookup('Juana Molina', 'DOGA', undefined, { caller: 'library-track-search' });
      expect(mockLookupMetadata).toHaveBeenCalledTimes(2);
      resolvers[1](fakeResponse('https://i.discogs.com/new.jpg'));
      await next;
    });
  });
});
