import { defineConfig } from '@playwright/test';

// The card-parity test: the same mandate proposal on the gateway's card and in the phone app, real components and CSS, in Chromium.
//   npx playwright test -c apps/approve/playwright.config.ts          (from the repository root)
// Profiles: $SUVEREN_PROFILES_DIR or the hap-profiles checkout next to this repository. SHOTS_DIR=<dir> also writes screenshots.
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.pw.ts',
  timeout: 60_000,
  retries: 0,
  // On CI a stray test.only fails the run instead of going green on a subset.
  forbidOnly: !!process.env.CI,
  use: { baseURL: 'http://localhost:5198', trace: 'retain-on-failure' },
  webServer: {
    command: 'npx vite build --config fixture/vite.config.ts && npx vite preview --config fixture/vite.config.ts --port 5198 --strictPort',
    cwd: import.meta.dirname,
    url: 'http://localhost:5198/fixture/index.html',
    // On CI always this build, never a server left on the port.
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
