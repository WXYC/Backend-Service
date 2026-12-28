import { defineConfig } from 'tsup';

export default defineConfig((options) => ({
  // `job.ts` is the ESM CLI entrypoint the Docker image runs (dist/job.js). `run.ts` also emits a CommonJS bundle
  // (dist/run.cjs) so the babel-jest integration spec can `require` the REAL repair and run it against Postgres.
  entry: ['job.ts', 'run.ts'],
  format: ['esm', 'cjs'],
  outDir: 'dist',
  clean: true,
  minify: !options.watch,
}));
