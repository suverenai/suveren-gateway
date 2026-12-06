import { defineConfig } from 'vitest/config';

// Only the tests that run a real npm install, alone and one file at a time (see vitest.config.ts).
// A run that finds none fails (vitest's default), so this step cannot pass by running nothing.
export default defineConfig({
  test: {
    setupFiles: ['./vitest.setup.ts'],
    include: ['test/**/*.install.test.ts'],
    fileParallelism: false,
  },
});
