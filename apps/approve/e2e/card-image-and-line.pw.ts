/**
 * Security plan A4 and A5, in a real browser, on the real card components and CSS:
 *  - A4: an argument that names a picture on the web is never drawn as an image; no request leaves for it, on the gateway page's card, the
 *    phone's card and the ticket view. An inline (`data:`) picture is still drawn (nothing leaves for it).
 *  - A5: the line the gateway adds at the end of a message reads the same on both hosts: the label "Added at the end by Suveren:" and the exact
 *    line, built by the gateway's own function (receipt-footer.ts), with "(number after approval)" where the ticket number goes.
 * Run like card-parity.pw.ts. SHOTS_DIR=<dir> also writes screenshots.
 */
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { addedLinePreview, setAsBaseUrl } from '../../mcp-server/src/lib/receipt-footer';

const SHOTS = process.env.SHOTS_DIR;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

// The line names the gateway's Authority Server, and the gateway has no default one. The test names a test address, as the fixture does
// (fixture/vite.config.ts); nothing is ever sent to it.
setAsBaseUrl('https://as.test');

/** The line exactly as the gateway builds it for the card (a made-up tool whose manifest declares `gating.message`). */
const LINE = addedLinePreview(
  { gating: { message: { text: 'body', verb: 'Sent' } } } as never,
  { body: 'Hello' },
  { name: 'Anna Muster', ownerName: 'Anna Muster' } as never,
)!;

/** Everything that tries to leave: any request to a host that is not the page's own. */
function watchLeaving(page: Page): string[] {
  const left: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.protocol === 'http:' || u.protocol === 'https:') { if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') left.push(r.url()); }
  });
  // Nothing may really reach the network from a test: an unknown host is answered locally with a picture, so a leak shows up as a request.
  void page.route((u) => u.hostname !== 'localhost' && u.hostname !== '127.0.0.1', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgo=', 'base64') }));
  return left;
}

const hosts = [
  { name: 'gateway page', url: '/fixture/index.html?case=crm&card=action-gateway' },
  { name: 'phone', url: '/fixture/index.html?case=crm&card=action-phone' },
] as const;

for (const h of hosts) {
  test(`A4 ${h.name}: no request leaves for an image address, and the address is shown as text`, async ({ page }) => {
    const left = watchLeaving(page);
    await page.setViewportSize({ width: 390, height: 1600 });
    await page.goto(`${h.url}&evil=1`);
    await page.getByText('Hello Maria').first().waitFor();
    await page.waitForLoadState('networkidle');
    expect(left, 'a request left for an address the AI named').toEqual([]);
    // No <img> points at the web, and the address itself is readable.
    const srcs = await page.locator('img').evaluateAll((els) => els.map((e) => e.getAttribute('src') ?? ''));
    for (const s of srcs) expect(s).not.toMatch(/^(https?:)?\/\//i);
    await expect(page.getByText('https://tracker.example/pixel.png?who=approver').first()).toBeVisible();
    // An inline picture in an argument is no picture either (a fake banner): no <img> carries it, and its bytes read as text.
    expect(srcs.some((s) => s.startsWith('data:image/gif'))).toBe(false);
    await expect(page.getByText('data:image/gif;base64,').first()).toBeVisible();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `a4-${h.name.replace(' ', '-')}.png`), fullPage: true });
  });
}

test('A4 ticket view: no request leaves for an image address', async ({ page }) => {
  const left = watchLeaving(page);
  await page.setViewportSize({ width: 1100, height: 1600 });
  await page.goto('/fixture/index.html?page=tickets&surface=gateway&evil=1');
  await page.getByTestId('ticket-day').first().waitFor();
  await page.getByTestId('ticket-card').first().click().catch(() => undefined);
  await page.getByTestId('ticket-what-was-done').first().waitFor({ timeout: 10_000 });
  await page.waitForLoadState('networkidle');
  expect(left, 'a request left for an address the AI named').toEqual([]);
  const srcs = await page.locator('img').evaluateAll((els) => els.map((e) => e.getAttribute('src') ?? ''));
  for (const s of srcs) expect(s).not.toMatch(/^(https?:)?\/\//i);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'a4-ticket.png'), fullPage: true });
});

async function seenLine(page: Page, url: string, width: number) {
  await page.setViewportSize({ width, height: 1600 });
  await page.goto(`${url}&line=${encodeURIComponent(LINE.text)}`);
  const box = page.getByTestId('added-line');
  await box.waitFor();
  return { label: (await box.locator('h4').textContent())?.trim(), text: (await page.getByTestId('added-line-text').textContent())?.trim(), box };
}

for (const width of [390, 1100]) {
  test(`A5 at ${width}px: the phone shows the added line exactly as the gateway page does`, async ({ page }) => {
    const gateway = await seenLine(page, hosts[0].url, width);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `a5-gateway-${width}.png`), fullPage: true });
    const phone = await seenLine(page, hosts[1].url, width);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `a5-phone-${width}.png`), fullPage: true });
    expect(gateway.label).toBe('Added at the end by Suveren:');
    expect(phone).toMatchObject({ label: gateway.label, text: gateway.text });
    expect(gateway.text).toBe(LINE.text);
    expect(gateway.text).toContain('Ticket: ');
    expect(gateway.text).toContain('/t/(number after approval)');
    // The line is never wider than the screen.
    const over = await page.evaluate(() => document.scrollingElement!.scrollWidth - window.innerWidth);
    expect(over).toBeLessThanOrEqual(0);
  });
}

test('A5: without a line in the card context, no box is drawn (an older gateway)', async ({ page }) => {
  for (const h of hosts) {
    await page.goto(h.url);
    await page.getByText('Hello Maria').first().waitFor();
    await expect(page.getByTestId('added-line')).toHaveCount(0);
  }
});
