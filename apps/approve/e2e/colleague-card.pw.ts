import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';

// Team approval, slice S3: the REAL phone app (real checks, real hap-core signatures) in Chromium at a phone viewport, deciding a COLLEAGUE's
// request. The server is in memory (fixture/colleague.tsx); the member list in it is a test fixture. Run like card-parity.pw.ts.
// SHOTS_DIR=<dir> also writes screenshots.
const SHOTS = process.env.SHOTS_DIR;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
// The card refuses to approve in a browser that says it is automated (the same seam the real-stack phone specs use); a person's browser does not say so.
test.use({ viewport: { width: 390, height: 844 }, launchOptions: { args: ['--disable-blink-features=AutomationControlled'] } });

async function open(page: import('@playwright/test').Page, c: string) {
  await page.goto(`/fixture/index.html?page=colleague&case=${c}`);
}

test('approve a colleague\'s request: the checks pass, the card says whose it is, a decision is signed and counted', async ({ page }) => {
  await open(page, 'ok');
  const from = page.getByTestId('card-colleague');
  await expect(from).toBeVisible({ timeout: 20_000 });
  await expect(from).toContainText('Ben Owner');
  await expect(page.getByTestId('card-blocked')).toHaveCount(0);
  await expect(page.getByTestId('card-first-check')).toBeVisible();
  await expect(page.getByText('anna@example.com').first()).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/colleague-1-card.png` });
  await page.getByRole('button', { name: /^approve/i }).first().click();
  await expect.poll(() => page.evaluate(() => (window as never as { __colleague: { decisions(): unknown[] } }).__colleague.decisions().length), { timeout: 15_000 }).toBe(1);
  expect(await page.evaluate(() => (window as never as { __colleague: { decisions(): unknown[] } }).__colleague.decisions())).toEqual([{ route: 'approve', kind: 'commit' }]);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/colleague-2-approved.png` });
});

test('the admin\'s own phone approves a member\'s request too (the admin has no anchor, their own chain is the root)', async ({ page }) => {
  await open(page, 'admin_me');
  await expect(page.getByTestId('card-colleague')).toBeVisible({ timeout: 20_000 });
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/colleague-3-admin.png` });
});

for (const [c, text] of [
  ['not_an_approver', /not one of the people who may approve/],
  ['you_not_in_team', /list does not include you/],
  ['owner_not_in_team', /who made this request is not on your team's list/],
  ['team_unavailable', /list of members is not available/],
  ['team_anchor_missing', /not yet confirmed who runs your team/],
] as const) {
  test(`refused, no buttons, and the reason in words: ${c}`, async ({ page }) => {
    await open(page, c);
    const blocked = page.getByTestId('card-blocked');
    await expect(blocked).toBeVisible({ timeout: 20_000 });
    await expect(blocked).toContainText(text);
    await expect(page.getByRole('button', { name: /^approve/i })).toHaveCount(0);
    // the refused request shows no arguments at all
    await expect(page.getByText('anna@example.com')).toHaveCount(0);
    await expect(page.getByText('Hello Anna')).toHaveCount(0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/colleague-refused-${c}.png` });
  });
}

// Ask for changes on a colleague's request: this phone seals the note only for the person's own computers, so the colleague cannot read it.
// The card says so, with the name the team's signed list gives the colleague, and never guesses a pronoun.
test('ask for changes on a colleague\'s request: the stamp says the colleague cannot read the note yet', async ({ page }) => {
  await open(page, 'with_computer');
  await expect(page.getByTestId('card-colleague')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('btn-change-needed').click();
  await page.getByTestId('change-note').fill('Please use the reply address instead.');
  await page.getByTestId('btn-send-back').click();
  const stamp = page.getByTestId('decision-stamp');
  await expect(stamp).toBeVisible({ timeout: 15_000 });
  await expect(stamp).toContainText('Sent back to Ben Owner. Ben Owner cannot read your note yet, so tell them yourself what to change.');
  await expect(stamp).not.toContainText(/\b(she|he|her|his|hers)\b/i);
  if (SHOTS) await page.waitForTimeout(900); // the stamp fades in
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/note-unreadable-phone.png` });
});
