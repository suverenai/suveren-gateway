/**
 * The headline holds only the action; what the AI wrote stands below it, labelled "Written by the AI" (owner's decision 2027-01-01).
 * Real components, manifests and CSS in Chromium, at 375 px and 1100 px, light and dark: the words, the reading order (headline, label,
 * text), the contrast, no overflow, and the same told apart in words in the one-line places. SHOTS_DIR=<dir> also writes screenshots.
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HEADLINE_CASES, HOSTILE } from '../fixture/headline-cases';

const SHOTS = process.env.SHOTS_DIR;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };

async function open(page: Page, query: string, width: number, theme: 'light' | 'dark') {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/fixture/index.html?page=headline&${query}`);
  await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
}

/** WCAG contrast of the element's text on the first opaque background behind it. */
const contrast = (l: Locator) => l.evaluate((el) => {
  const rgb = (c: string) => { const n = (c.replace('srgb', '').match(/[\d.]+/g) ?? []).map(Number); return c.startsWith('color(') ? n.map((v, i) => (i < 3 ? v * 255 : v)) : n; };
  const lum = ([r, g, b]: number[]) => { const f = [r, g, b].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
  let bg: number[] | undefined;
  for (let n: Element | null = el; n && !bg; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c.length === 3 || c[3] === 1) bg = c; }
  const [a, b] = [lum(rgb(getComputedStyle(el).color)), lum(bg ?? [255, 255, 255])].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
});
const noOverflow = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

for (const width of [375, 1100]) for (const theme of ['light', 'dark'] as const) {
  for (const c of HEADLINE_CASES) {
    test(`${c.id}, ${width}px ${theme}: the action in the headline, the AI's words below it`, async ({ page }) => {
      await open(page, `case=${c.id}`, width, theme);
      const title = page.getByTestId('approval-summary');
      await expect(title).toBeVisible(); // drawn at once, shown when the card's reads have answered
      await expect(title).toHaveText(c.headline);
      const ai = page.getByTestId('approval-ai-text');
      if (!c.aiText) await expect(ai).toHaveCount(0);
      else {
        await expect(ai).toHaveText(`Written by the AI: ${c.aiText}`);
        // Read and seen in the same order: headline, label, text.
        const [t, l, x] = [title, ai.locator('.av3-ai-l'), ai.locator('bdi')];
        expect(await ai.evaluate((e) => e.previousElementSibling?.getAttribute('data-testid'))).toBe('approval-summary');
        const box = async (q: Locator) => (await q.boundingBox())!;
        expect((await box(l)).y).toBeGreaterThanOrEqual((await box(t)).y + (await box(t)).height);
        expect((await box(x)).y).toBeGreaterThanOrEqual((await box(l)).y + (await box(l)).height - 1);
        for (const q of [l, x]) expect(await contrast(q)).toBeGreaterThanOrEqual(4.5);
      }
      await noOverflow(page);
      await shot(page, `gateway-${c.id}-${width}-${theme}`);
    });
  }

  test(`the one-line places, ${width}px ${theme}`, async ({ page }) => {
    await open(page, 'view=list', width, theme);
    const rows = page.locator('.av3-rows').getByTestId('approval-row-summary');
    await expect(rows).toHaveCount(HEADLINE_CASES.length);
    for (const [i, c] of HEADLINE_CASES.entries()) {
      // The list has read no record: a customer is its id there until the card names it.
      const headline = c.headline.replace('Steiner Landtechnik GmbH', 'cust-1');
      for (const place of [rows.nth(i), page.getByTestId('ticket-headline').nth(i)]) {
        await expect(place).toHaveText(c.aiText ? `${headline} Written by the AI: ${c.aiText}` : headline);
        if (c.aiText) expect(await contrast(place.locator('.sum-ai'))).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(await contrast(page.getByTestId('dash-rows').locator('.sum-ai')), 'on the sunken surface').toBeGreaterThanOrEqual(4.5);
    await expect(page.getByTestId('stamp-next')).toContainText('Payment of 5,000.00 EUR Written by the AI: agreed with the CFO');
    await noOverflow(page);
    await shot(page, `lists-${width}-${theme}`);
  });
}

for (const c of HEADLINE_CASES) {
  test(`phone app, ${c.id}: no AI word in the headline`, async ({ page }) => {
    await open(page, `case=${c.id}&surface=phone`, 375, 'light');
    // The phone holds no manifest, so its headline is the action's name; the values are in the sealed box.
    const title = page.getByTestId('approval-summary');
    await expect(title).toBeVisible();
    await expect(page.getByTestId('sealed-values')).toContainText(String(Object.values(c.args).find((x) => typeof x === 'string')));
    for (const v of [...Object.values(c.args).filter((x): x is string => typeof x === 'string'), HOSTILE]) expect(await title.innerText()).not.toContain(v);
    await noOverflow(page);
    await shot(page, `phone-${c.id}-375-light`);
  });
}
