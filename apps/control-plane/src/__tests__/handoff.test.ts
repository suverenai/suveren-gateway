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

  it('pages older than their time go at the next write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
    const old = fileURLToPath(handoffUrl(dir, TARGET, 60_000)!);
    const past = new Date(Date.now() - 120_000);
    utimesSync(old, past, past);
    handoffUrl(dir, TARGET, 60_000);
    expect(readdirSync(join(dir, HANDOFF_DIR))).toHaveLength(1);
  });

  it('`suveren-gateway open` and the notification hand over the page, never the opener itself', () => {
    const cli = read('bundle/bin/suveren-gateway.js');
    const open = cli.slice(cli.indexOf('async function openUi'), cli.indexOf('function printHelp'));
    expect(open).toMatch(/const url = \(fragment && handoffUrl\(DATA_DIR, base \+ '\/' \+ fragment, OPENER_TTL_MS\)\) \|\| base;/);
    const cp = read('apps/control-plane/src/index.ts');
    expect(cp).toMatch(/notify\(title, message, process\.platform, \(fragment && handoffUrl\(DATA_DIR, `\$\{url\}\/\$\{fragment\}`, NOTIFY_OPENER_TTL_MS\)\) \|\| url\);/);
  });
});
