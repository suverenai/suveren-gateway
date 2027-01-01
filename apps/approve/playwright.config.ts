import { defineConfig } from '@playwright/test';

// The card-parity test: the same mandate proposal on the gateway's card and in the phone app, real components and CSS, in Chromium.
//   npx playwright test -c apps/approve/playwright.config.ts          (from the repository root)
// Profiles: $SUVEREN_PROFILES_DIR or the hap-profiles checkout next to this repository. SHOTS_DIR=<dir> also writes screenshots.
// Another run on this machine may hold the port: FIXTURE_PORT picks another.
const PORT = process.env.FIXTURE_PORT ?? '5198';

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.pw.ts',
  timeout: 60_000,
  retries: 0,
  // On CI a stray test.only fails the run instead of going green on a subset.
  forbidOnly: !!process.env.CI,
  use: { baseURL: `http://localhost:${PORT}`, trace: 'retain-on-failure' },
  webServer: {
    command: `npx vite build --config fixture/vite.config.ts && npx vite preview --config fixture/vite.config.ts --port ${PORT} --strictPort`,
    cwd: import.meta.dirname,
    url: `http://localhost:${PORT}/fixture/index.html`,
    // On CI always this build, never a server left on the port.
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
