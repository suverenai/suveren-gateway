import { defineConfig, configDefaults } from 'vitest/config';

// Everything else stays at vitest's defaults (test file globs, environment,
// …) — this config exists to load vitest.setup.ts before every test file, and to keep the
// tests that run a REAL npm install (`*.install.test.ts`) out of this shared parallel pool:
// an `npm ci` writes tens of thousands of files, and on a Windows runner (virus scanner)
// it slowed every disk test running beside it by 5-60x (denial-log: 102 ms on main,
// 2-6 s with them). They run on their own, one file at a time, in `pnpm test:install`
// (vitest.install.config.ts), as a separate step after this one.
export default defineConfig({
  test: {
    setupFiles: ['./vitest.setup.ts'],
    exclude: [...configDefaults.exclude, '**/*.install.test.ts'],
  },
});
