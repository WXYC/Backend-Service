/**
 * Configuration for correcting a mistyped song title in the shared catalog matcher's closest-spelling step
 * (`library-song-title-typo.service.ts`), on the four lists `jobs/library-track-index` keeps.
 *
 * It has an effect only with `CATALOG_SHARED_MATCHER_ENABLED` and `CATALOG_TRACK_INDEX_MATCH_ENABLED` on. With it off
 * every statement and result of a search is the same as without the step, and none of the four lists is read, so
 * unsetting it is the revert.
 *
 * Strict-`true` gated and defaults to `false`. The singleton mechanics (lazy cache, `resetConfig` test hook) come from
 * the shared {@link createEnvFlagConfig} factory; tests that mutate `process.env.CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED`
 * between cases must call `resetConfig()` in `beforeEach`.
 */
import { createEnvFlagConfig, type EnvFlagConfig } from './envFlag.js';

export type CatalogSongTitleTypoMatchConfig = EnvFlagConfig;

export const { loadConfig, getConfig, resetConfig } = createEnvFlagConfig('CATALOG_SONG_TITLE_TYPO_MATCH_ENABLED');
