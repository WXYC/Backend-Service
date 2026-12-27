/**
 * Configuration for track titles in the shared catalog matcher: levels 4 and 5 of
 * `library-shared-matcher.service.ts`, on `library_track_index`, its `track:` field and quoted song phrases, the
 * one-song and other song matches they make, and the `matched_via` hints of the records on those levels.
 *
 * It has an effect only with `CATALOG_SHARED_MATCHER_ENABLED` on. With it off the
 * matcher's results and SQL are those of the names and aliases alone, so unsetting
 * it is the revert.
 *
 * Strict-`true` gated and defaults to `false`. The singleton mechanics (lazy
 * cache, `resetConfig` test hook) come from the shared {@link createEnvFlagConfig}
 * factory; tests that mutate `process.env.CATALOG_TRACK_INDEX_MATCH_ENABLED`
 * between cases must call `resetConfig()` in `beforeEach`.
 */
import { createEnvFlagConfig, type EnvFlagConfig } from './envFlag.js';

export type CatalogTrackIndexMatchConfig = EnvFlagConfig;

export const { loadConfig, getConfig, resetConfig } = createEnvFlagConfig('CATALOG_TRACK_INDEX_MATCH_ENABLED');
