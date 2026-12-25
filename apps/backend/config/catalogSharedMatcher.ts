/**
 * Configuration for the shared catalog matcher's flat-first query path
 * (WXYC/Backend-Service#3741, step 4 of #3738).
 *
 * With the flag on, `searchLibrary` answers a query through
 * `library-shared-matcher.service.ts`: single-table match terms on `library`,
 * a weakest-word level per record, filters and sorts on `library` too, and a
 * `library_artist_view` join for the page only. With it off the SQL is the
 * unchanged pre-#3741 shape, so unsetting the flag is the revert.
 *
 * Strict-`true` gated and defaults to `false`. The singleton mechanics (lazy
 * cache, `resetConfig` test hook) come from the shared {@link createEnvFlagConfig}
 * factory; tests that mutate `process.env.CATALOG_SHARED_MATCHER_ENABLED`
 * between cases must call `resetConfig()` in `beforeEach`.
 */
import { createEnvFlagConfig, type EnvFlagConfig } from './envFlag.js';

export type CatalogSharedMatcherConfig = EnvFlagConfig;

export const { loadConfig, getConfig, resetConfig } = createEnvFlagConfig('CATALOG_SHARED_MATCHER_ENABLED');
