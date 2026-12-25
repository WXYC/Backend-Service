import { defineConfig } from 'tsup';

export default defineConfig((options) => ({
  // `job.ts` is the ESM entrypoint the Docker image runs. `query.ts` and `write.ts`
  // also emit CommonJS so the integration spec can run the real statements.
  entry: ['job.ts', 'query.ts', 'write.ts'],
  format: ['esm', 'cjs'],
  outDir: 'dist',
  clean: true,
  onSuccess: options.watch ? 'node ./dist/job.js' : undefined,
  minify: !options.watch,
}));
