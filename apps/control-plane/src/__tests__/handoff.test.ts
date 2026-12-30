/**
 * The opener never goes on a command line (review of the touch opener, H1): on macOS `ps` shows every user's process
 * arguments, on Linux /proc does. `suveren-gateway open` and the "unlock me" notification pass only the path of a
 * hand-off page in the owner-only data folder; the page carries the opener (bundle/lib/handoff.mjs).
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, statSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handoffUrl, HANDOFF_DIR } from '../../../../bundle/lib/handoff.mjs';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const TARGET = `http://localhost:3400/#open=${'a'.repeat(32)}`;

describe('hand-off page: the opener stays off every command line', () => {
  it('the page is owner-only, in an owner-only folder, and goes on to the address with the opener', () => {
    const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
    const url = handoffUrl(dir, TARGET, 60_000)!;
    expect(url).toMatch(/^file:\/\//);
    expect(url).not.toContain('#open=');
    expect(url).not.toContain('a'.repeat(32));
    const file = fileURLToPath(url);
    expect(readFileSync(file, 'utf8')).toContain(`location.replace(${JSON.stringify(TARGET)})`);
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o077).toBe(0);
      expect(statSync(join(dir, HANDOFF_DIR)).mode & 0o077).toBe(0);
    }
  });

  it('only a gateway address with an opener is written (nothing else can be smuggled into the page)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
    expect(handoffUrl(dir, 'http://localhost:3400/', 60_000)).toBeNull();
    expect(handoffUrl(dir, 'https://example.com/#open=' + 'a'.repeat(32), 60_000)).toBeNull();
    expect(handoffUrl(dir, `http://localhost:3400/#open=${'a'.repeat(32)}"</script>`, 60_000)).toBeNull();
  });

  it('pages go at the next write once older than the longest opener (10 min), never sooner', () => {
    const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
    const kept = fileURLToPath(handoffUrl(dir, TARGET, 600_000)!);
    const nine = new Date(Date.now() - 9 * 60_000);
    utimesSync(kept, nine, nine);
    handoffUrl(dir, TARGET, 120_000);   // `open` (2 min) does not remove the notification's page (10 min)
    expect(readdirSync(join(dir, HANDOFF_DIR))).toHaveLength(2);
    const old = fileURLToPath(handoffUrl(dir, TARGET, 60_000)!);
    const past = new Date(Date.now() - 11 * 60_000);
    utimesSync(kept, past, past);
    utimesSync(old, past, past);
    handoffUrl(dir, TARGET, 60_000);
    expect(readdirSync(join(dir, HANDOFF_DIR))).toHaveLength(2);   // the 2 min page left from above, and the new one
  });

  it('`suveren-gateway open` and the notification hand over the page, never the opener itself', () => {
    const cli = read('bundle/bin/suveren-gateway.js');
    const open = cli.slice(cli.indexOf('async function openUi'), cli.indexOf('function printHelp'));
    // The command itself is built by lib/open-browser.mjs (its behaviour per platform: open-browser.test.ts); `open` wires
    // the real hand-off page into it and feeds AppleScript's stdin.
    expect(open).toContain('browserLaunch({ os, base, fragment, handoff: (target) => handoffUrl(DATA_DIR, target, OPENER_TTL_MS) })');
    expect(open).toContain('const child = spawn(l.cmd, l.args, l.options);');
    expect(open).toContain('child.stdin.end(l.stdin)');
    const cp = read('apps/control-plane/src/index.ts');
    expect(cp).toMatch(/notify\(title, message, process\.platform, \(fragment && handoffUrl\(DATA_DIR, `\$\{url\}\/\$\{fragment\}`, NOTIFY_OPENER_TTL_MS\)\) \|\| url\);/);
  });
});
