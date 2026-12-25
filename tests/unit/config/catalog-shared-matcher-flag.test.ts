/**
 * Unit tests for the CATALOG_SHARED_MATCHER_ENABLED flag (WXYC/Backend-Service#3741). The load-bearing property is
 * strict `=== 'true'` gating: an accidental `CATALOG_SHARED_MATCHER_ENABLED=1` must not move the catalog query onto
 * the new matcher. Mirrors critic-reviews-flag.test.ts.
 */
import { getConfig, loadConfig, resetConfig } from '../../../apps/backend/config/catalogSharedMatcher';

describe('catalogSharedMatcher flag config', () => {
  const original = process.env.CATALOG_SHARED_MATCHER_ENABLED;

  beforeEach(() => {
    delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
    resetConfig();
  });

  afterAll(() => {
    if (original === undefined) delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
    else process.env.CATALOG_SHARED_MATCHER_ENABLED = original;
    resetConfig();
  });

  it('defaults to disabled when the env var is unset', () => {
    expect(loadConfig().enabled).toBe(false);
  });

  it('enables only on the exact string "true"', () => {
    process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
    expect(loadConfig().enabled).toBe(true);
  });

  it.each(['1', 'TRUE', 'yes', 'on', ''])('does not enable on non-canonical value %p', (value) => {
    process.env.CATALOG_SHARED_MATCHER_ENABLED = value;
    expect(loadConfig().enabled).toBe(false);
  });

  it('caches the singleton until resetConfig() is called', () => {
    process.env.CATALOG_SHARED_MATCHER_ENABLED = 'true';
    expect(getConfig().enabled).toBe(true);
    delete process.env.CATALOG_SHARED_MATCHER_ENABLED;
    expect(getConfig().enabled).toBe(true);
    resetConfig();
    expect(getConfig().enabled).toBe(false);
  });
});
