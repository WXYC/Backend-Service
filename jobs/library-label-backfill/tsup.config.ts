import { defineConfig } from 'tsup';

export default defineConfig((options) => ({
  // `apply.ts` is the ESM command line the Docker image runs (dist/apply.js). `run.ts` also emits a CommonJS bundle
  // (dist/run.cjs) so the babel-jest integration spec can `require` the REAL job and run it against Postgres. The
  // generator `job.ts` and `measure.ts` are run with tsx and stay out of the bundle.
  entry: ['apply.ts', 'run.ts'],
  format: ['esm', 'cjs'],
  // `apply.ts` reads `import.meta.url`, which the CommonJS output needs a shim for.
  shims: true,
  outDir: 'dist',
  clean: true,
  minify: !options.watch,
}));
