import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';

// 0.51.3 on the phone page: inputs are at least 16 px (iOS zooms into smaller ones), and a ticket search reads older pages until it finds
// what is there. Run like card-parity.pw.ts. SHOTS_DIR=<dir> also writes screenshots.
const SHOTS = process.env.SHOTS_DIR;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

test('360 px: the search field is 16 px or more, and the search field and the Filters button are fully visible while it is focused', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/fixture/index.html?page=tickets&surface=phone');
  const search = page.getByTestId('tickets-search');
  await search.waitFor();
  await search.focus();
  const size = await search.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeGreaterThanOrEqual(16);
  for (const loc of [search, page.getByRole('button', { name: /filters/i })]) {
    const b = (await loc.boundingBox())!;
    expect(b.x, 'not cut off at the left').toBeGreaterThanOrEqual(0);
    expect(b.x + b.width, 'not cut off at the right').toBeLessThanOrEqual(360);
  }
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/phone-tickets-360-search-focused.png` });
});

test('every input, select and textarea on the phone is at least 16 px', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/fixture/index.html?page=tickets&surface=phone');
  await page.getByTestId('tickets-search').waitFor();
  const sizes = await page.evaluate(() => [...document.querySelectorAll('input, select, textarea')]
    .filter((e) => !['checkbox', 'radio', 'hidden'].includes((e as HTMLInputElement).type))
    .map((e) => parseFloat(getComputedStyle(e).fontSize)));
  expect(sizes.length).toBeGreaterThan(0);
  for (const s of sizes) expect(s).toBeGreaterThanOrEqual(16);
});

test('a search reads older pages, says so while it does, and finds the ticket on the last page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/fixture/index.html?page=tickets&surface=phone&older=3');
  const search = page.getByTestId('tickets-search');
  await search.waitFor();
  await page.getByText('Load older').waitFor();
  await search.fill('quokka');
  await expect(page.getByText('Searching older tickets…').first()).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/phone-tickets-searching.png` });
  await expect(page.getByText('Load older')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByTestId('ticket-day')).toHaveCount(1);
  await expect(page.getByText('Searching older tickets…')).toHaveCount(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/phone-tickets-found.png` });
});
