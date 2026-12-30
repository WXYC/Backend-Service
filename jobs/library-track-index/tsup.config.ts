import { defineConfig } from 'tsup';

export default defineConfig((options) => ({
  // `job.ts` is the ESM entrypoint the Docker image runs. The others also emit
  // CommonJS so the integration specs can run the real statements.
  entry: ['job.ts', 'query.ts', 'write.ts', 'typo-lists.ts'],
  format: ['esm', 'cjs'],
  outDir: 'dist',
  clean: true,
  onSuccess: options.watch ? 'node ./dist/job.js' : undefined,
  minify: !options.watch,
}));
