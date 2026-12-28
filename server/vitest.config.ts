import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Separate processes keep per-file environment and storage changes local.
    pool: 'forks',
    isolate: true,
    setupFiles: ['./test/setup.ts'],
  },
});
