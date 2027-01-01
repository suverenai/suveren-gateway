/**
 * The headline holds only the action; what the AI wrote stands below it, labelled "Written by the AI" (owner's decision 2027-01-01).
 * Real components, manifests and CSS in Chromium, at 375 px and 1100 px, light and dark: the words, the reading order (headline, label,
 * text), the contrast, no overflow, and the same told apart in words in the one-line places. The phone app reads the same, from the
 * sentences built into it; a mandate the AI proposes reads "New mandate for Email" and its title the same way. SHOTS_DIR=<dir> also writes screenshots.
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HEADLINE_CASES, HOSTILE, MANDATE_CASES, type HeadlineCase } from '../fixture/headline-cases';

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

/** What a surface must say for a case. */
const want = (c: HeadlineCase, phone: boolean) => ({ headline: c.headline, aiText: c.aiText, ...(phone ? c.phone : {}) });
/** The same in a one-line place, which has read no record: a customer is its id there. */
const line = (c: HeadlineCase, phone: boolean) => {
  const w = want(c, phone);
  return w.headline.replace('Steiner Landtechnik GmbH', 'cust-1') + (w.aiText ? ` Written by the AI: ${w.aiText}` : '') + (c.title ? ` Title: ${c.title}` : '');
};
const box = async (q: Locator) => (await q.boundingBox())!;
/** The line under the headline: right below it, read and seen in the same order (headline, label, text), readable without colour. */
async function under(title: Locator, l: Locator, id: string, text: string) {
  await expect(l).toHaveText(text);
  const [label, words] = [l.locator('.av3-ai-l'), l.locator('bdi')];
  expect(await l.evaluate((e) => e.previousElementSibling?.getAttribute('data-testid'))).toBe(id);
  expect((await box(label)).y).toBeGreaterThanOrEqual((await box(title)).y + (await box(title)).height);
  expect((await box(words)).y).toBeGreaterThanOrEqual((await box(label)).y + (await box(label)).height - 1);
  for (const q of [label, words]) expect(await contrast(q)).toBeGreaterThanOrEqual(4.5);
}

for (const width of [375, 1100]) for (const theme of ['light', 'dark'] as const) for (const phone of [false, true]) {
  const name = phone ? 'phone' : 'gateway';
  const on = phone ? '&surface=phone' : '';
  for (const c of [...HEADLINE_CASES, ...MANDATE_CASES]) {
    test(`${name}, ${c.id}, ${width}px ${theme}: the action in the headline, the AI's words below it`, async ({ page }) => {
      await open(page, `case=${c.id}${on}`, width, theme);
      const id = c.tool === 'setup__change_mandate' ? 'change-title' : 'approval-summary';
      const title = page.getByTestId(id);
      await expect(title).toBeVisible(); // drawn at once, shown when the card's reads have answered
      const w = want(c, phone);
      await expect(title).toHaveText(w.headline);
      const ai = page.getByTestId('approval-ai-text');
      if (w.aiText) await under(title, ai, id, `Written by the AI: ${w.aiText}`);
      else await expect(ai).toHaveCount(0);
      if (c.title) await under(title, page.getByTestId('card-own-title'), id, `Title: ${c.title}`);
      // A tool the phone does not know shows as a name, in code style; nothing else does.
      await expect(title.locator('code')).toHaveCount(phone && c.id.startsWith('custom') ? 1 : 0);
      if (c.id === 'mandate-change') await expect(page.getByTestId('mandate-summary')).toHaveText('Daily send limit: 30');
      // The card has one headline, and no word of a sentence that came with the request.
      await expect(page.locator('h2')).toHaveCount(1);
      expect(await page.locator('body').innerText()).not.toContain('Payment approved by Anna');
      await noOverflow(page);
      await shot(page, `${name}-${c.id}-${width}-${theme}`);
    });
  }

  test(`${name}: the one-line places, ${width}px ${theme}`, async ({ page }) => {
    await open(page, `view=list${on}`, width, theme);
    const rows = page.getByTestId('rows').getByTestId('approval-row-summary');
    const all = [...HEADLINE_CASES, ...MANDATE_CASES];
    await expect(rows).toHaveCount(all.length);
    for (const [i, c] of all.entries()) {
      const places = [rows.nth(i), ...(!phone && i < HEADLINE_CASES.length && !c.id.startsWith('custom') ? [page.getByTestId('ticket-headline').nth(i)] : [])];
      for (const place of places) {
        await expect(place).toHaveText(line(c, phone));
        for (const q of await place.locator('.sum-ai').all()) expect(await contrast(q)).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const q of await page.getByTestId('dash-rows').locator('.sum-ai').all()) expect(await contrast(q), 'on the sunken surface').toBeGreaterThanOrEqual(4.5);
    // The person's own title never wears the AI's colour, whatever the surface.
    const colours = await page.getByTestId('dash-rows').locator('.sum-ai').evaluateAll((els) => els.map((e) => getComputedStyle(e).color));
    expect(new Set(colours).size, 'the AI\'s line and the person\'s title').toBe(2);
    await expect(page.getByTestId('stamp-next')).toContainText('Payment of 5,000.00 EUR Written by the AI: agreed with the CFO');
    if (phone) {
      await expect(page.getByTestId('give-row-title')).toHaveText([...MANDATE_CASES.filter((c) => c.tool === 'setup__create_mandate').map((c) => line(c, true)), 'New mandate for Email Title: Replies to studio guests']);
    }
    await noOverflow(page);
    await shot(page, `${name}-lists-${width}-${theme}`);
  });
}

for (const width of [375, 1100]) for (const c of MANDATE_CASES.filter((x) => x.tool === 'setup__create_mandate')) {
  test(`the phone's give, ${c.id}, ${width}px: as on the gateway's card`, async ({ page }) => {
    await open(page, `case=${c.id}&surface=phone&give=ai`, width, 'light');
    const title = page.getByTestId('give-title');
    await expect(title).toHaveText(c.headline);
    if (c.aiText) await under(title, page.getByTestId('approval-ai-text'), 'give-title', `Written by the AI: ${c.aiText}`);
    else await expect(page.getByTestId('approval-ai-text')).toHaveCount(0);
    await expect(page.getByTestId('mandate-title-label')).toHaveText(c.aiText ? 'Title, written by the AI' : 'Title');
    await expect(page.getByText('Intent — written by the AI')).toHaveCount(1);
    await noOverflow(page);
    await shot(page, `phone-give-${c.id}-${width}-light`);
  });
}

test("the phone's give of a mandate the person wrote: its title is not called the AI's", async ({ page }) => {
  await open(page, 'case=mandate&surface=phone&give=own', 375, 'light');
  await expect(page.getByTestId('give-title')).toHaveText('New mandate for Email');
  await under(page.getByTestId('give-title'), page.getByTestId('card-own-title'), 'give-title', 'Title: Replies to studio guests');
  expect(await page.locator('body').innerText()).not.toMatch(/written by the AI/i);
  await shot(page, 'phone-give-own-375-light');
});
