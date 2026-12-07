import { defineConfig } from 'tsup';

export default defineConfig((options) => ({
  entry: ['job.ts'],
  format: ['esm'],
  outDir: 'dist',
  clean: true,
  // No watch-mode `onSuccess`: this job needs an email argument and resets a password.
  minify: !options.watch,
}));
