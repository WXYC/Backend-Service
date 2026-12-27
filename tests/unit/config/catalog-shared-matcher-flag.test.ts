/**
 * Unit tests for the shared catalog matcher's two flags, CATALOG_SHARED_MATCHER_ENABLED and
 * CATALOG_TRACK_INDEX_MATCH_ENABLED. The load-bearing property is strict `=== 'true'` gating: an accidental `=1` must
 * not move the catalog query onto the new matcher or start matching track titles. Mirrors critic-reviews-flag.test.ts.
 */
import * as sharedMatcher from '../../../apps/backend/config/catalogSharedMatcher';
import * as trackIndexMatch from '../../../apps/backend/config/catalogTrackIndexMatch';

describe.each([
  ['CATALOG_SHARED_MATCHER_ENABLED', sharedMatcher],
  ['CATALOG_TRACK_INDEX_MATCH_ENABLED', trackIndexMatch],
])('%s flag config', (variable, { getConfig, loadConfig, resetConfig }) => {
  const original = process.env[variable];

  beforeEach(() => {
    delete process.env[variable];
    resetConfig();
  });

  afterAll(() => {
    if (original === undefined) delete process.env[variable];
    else process.env[variable] = original;
    resetConfig();
  });

  it('defaults to disabled when the env var is unset', () => {
    expect(loadConfig().enabled).toBe(false);
  });

  it('enables only on the exact string "true"', () => {
    process.env[variable] = 'true';
    expect(loadConfig().enabled).toBe(true);
  });

  it.each(['1', 'TRUE', 'yes', 'on', ''])('does not enable on non-canonical value %p', (value) => {
    process.env[variable] = value;
    expect(loadConfig().enabled).toBe(false);
  });

  it('caches the singleton until resetConfig() is called', () => {
    process.env[variable] = 'true';
    expect(getConfig().enabled).toBe(true);
    delete process.env[variable];
    expect(getConfig().enabled).toBe(true);
    resetConfig();
    expect(getConfig().enabled).toBe(false);
  });
});
