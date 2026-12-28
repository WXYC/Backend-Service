import type { Config } from 'jest';

const config: Config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/unit/**/*.test.ts'],
  setupFilesAfterEnv: ['<rootDir>/tests/setup/unit.setup.ts'],
  transform: {
    '^.+\\.[jt]sx?$': [
      'ts-jest',
      {
        tsconfig: '<rootDir>/tests/tsconfig.json',
      },
    ],
  },
  transformIgnorePatterns: ['node_modules/(?!(jose|drizzle-orm|@wxyc/shared)/)'],
  moduleNameMapper: {
    // Mock workspace packages
    '^@wxyc/database$': '<rootDir>/tests/mocks/database.mock.ts',
    // @wxyc/database/streaming-merge-sql: separate entry for the same reason
    // as @wxyc/observability/metrics below — moduleNameMapper patterns are
    // anchored/exact, so the bare-specifier mapping above does NOT also match
    // this subpath. It must NOT resolve to the database mock either: the
    // subpath holds pure `sql` fragment builders with no `db` singleton, and
    // tests (plus `apps/enrichment-worker`'s re-export shim) want the real
    // implementation, not a double. Without this it falls through to node
    // resolution against shared/database/dist, which CI's unit-tests job never
    // builds (BS#2693).
    '^@wxyc/database/streaming-merge-sql$': '<rootDir>/shared/database/src/streaming-merge-sql.ts',
    '^@wxyc/database/support-list$': '<rootDir>/shared/database/src/support-list.ts',
    '^@wxyc/authentication$': '<rootDir>/tests/mocks/authentication.mock.ts',
    // @wxyc/lml-client: resolve to source so unit tests don't need a pre-built
    // dist (CI's unit-tests job doesn't run lint:prebuild before tests). Real
    // tests against the implementation use this; jest.mock(...) usages in
    // consumer-controller tests still take precedence.
    '^@wxyc/lml-client$': '<rootDir>/shared/lml-client/src/index.ts',
    // @wxyc/metadata: resolve to source for the same reason as @wxyc/lml-client.
    '^@wxyc/metadata$': '<rootDir>/shared/metadata/src/index.ts',
    // @wxyc/observability: resolve to source for the same reason as @wxyc/lml-client.
    '^@wxyc/observability$': '<rootDir>/shared/observability/src/index.ts',
    // @wxyc/observability/metrics: separate entry because moduleNameMapper
    // patterns are anchored/exact — the bare-specifier mapping above does
    // NOT also match this subpath. Without it, both the new tests and any
    // apps/auth module importing the subpath fall through to node
    // resolution against shared/observability/dist, which CI's unit-tests
    // job never builds (BS#2169).
    '^@wxyc/observability/metrics$': '<rootDir>/shared/observability/src/metrics.ts',
    '^@wxyc/observability/sentry$': '<rootDir>/shared/observability/src/sentry-reporter.ts',
    '^@wxyc/observability/job-logger$': '<rootDir>/shared/observability/src/job-logger.ts',
    '^@wxyc/observability/posthog$': '<rootDir>/shared/observability/src/posthog-reporter.ts',
    // Mock database client for any path resolving to shared/database/src/client
    '^.*/shared/database/src/client(\\.js)?$': '<rootDir>/tests/mocks/database.mock.ts',
    // Mock better-auth modules (ESM-only, can't be transformed by ts-jest)
    '^better-auth/plugins/access$': '<rootDir>/tests/mocks/better-auth-access.mock.ts',
    '^better-auth/plugins/organization/access$': '<rootDir>/tests/mocks/better-auth-org-access.mock.ts',
    '^better-auth/node$': '<rootDir>/tests/mocks/better-auth-node.mock.ts',
    '^better-auth/api$': '<rootDir>/tests/mocks/better-auth-api.mock.ts',
    '^better-auth/cookies$': '<rootDir>/tests/mocks/better-auth-cookies.mock.ts',
    // Remove .js extensions from relative imports (ESM compatibility)
    '^(\\.{1,2}/.*)\\.(js)$': '$1',
  },
  // @wxyc/shared is a workspace dep installed under each workspace's node_modules
  // rather than hoisted to the root, so root-level tests (tests/**) can't resolve it
  // via standard node module resolution. List the workspace node_modules paths so jest's
  // resolver finds it.
  moduleDirectories: ['node_modules', 'apps/backend/node_modules', 'shared/authentication/node_modules'],
  collectCoverageFrom: ['apps/backend/**/*.ts', 'jobs/**/*.ts', '!**/*.d.ts', '!**/dist/**'],
  // Ignore worktree paths so Jest's haste map doesn't collide on duplicate
  // workspace `package.json` files (e.g. `@wxyc/database`, `@wxyc/lml-client`)
  // when multiple worktrees are active. Patterns are `<rootDir>`-anchored so a
  // jest run from inside a worktree (where rootDir resolves to the worktree
  // itself) doesn't accidentally exclude its own files. From the parent repo
  // these patterns match both worktree conventions; from inside a worktree,
  // siblings aren't under rootDir and therefore aren't haste-mapped anyway.
  modulePathIgnorePatterns: ['<rootDir>/.claude/worktrees/', '<rootDir>/.worktrees/'],
  clearMocks: true,
  // Memory cap (BS#3668). Uncapped, the suite runs one worker per core minus one and peaks
  // near 4.5 GB summed RSS; 3 workers recycled once idle above 512 MB peak near 2.2 GB at
  // about the same wall time. Applies to every caller; a command-line --maxWorkers still
  // overrides it, and --runInBand still forces in-band runs (with workerIdleMemoryLimit set,
  // Jest otherwise always uses workers, even for a single file).
  maxWorkers: 3,
  workerIdleMemoryLimit: '512MB',
};

export default config;
