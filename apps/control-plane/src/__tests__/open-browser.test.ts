/**
 * The command `suveren-gateway open` launches the browser with, per platform (bundle/lib/open-browser.mjs). The Windows
 * Start-menu shortcut and the installer's "launch after install" run exactly this (launcher.cmd `open-ui` → `open`,
 * windows-open-carries-claim.test.ts), so the page they open carries a single-use opener and shows no setup-code field.
 * The opener never appears on a command line (another OS user could read it there and use it first), except on Linux.
 * What only Windows proves (that `start` opens the hand-off page and the browser follows it): publish-windows.yml.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserLaunch } from '../../../../bundle/lib/open-browser.mjs';
import { handoffUrl } from '../../../../bundle/lib/handoff.mjs';

const TOKEN = 'T0k3n_-' + 'a'.repeat(25);
const BASE = 'http://localhost:3400';
const FRAGMENT = `#open=${TOKEN}`;
const argv = (l: { cmd: string; args: string[] }) => [l.cmd, ...l.args].join(' ');

describe('`suveren-gateway open`: the browser command per platform', () => {
  it('Windows: `start` gets only the hand-off page\'s file:// path; the page in the data folder carries the opener', () => {
    const dir = mkdtempSync(join(tmpdir(), 'open-browser-'));
    const l = browserLaunch({ os: 'win32', base: BASE, fragment: FRAGMENT, handoff: (t: string) => handoffUrl(dir, t, 120_000) });
    expect(l.cmd).toBe('cmd.exe');
    expect(l.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(l.args[3]).toMatch(/^start "" "file:\/\/\/?.+\.html"$/);
    expect(argv(l)).not.toContain(TOKEN);
    expect(argv(l)).not.toContain('#open=');
    expect(l.options).toMatchObject({ windowsHide: true, windowsVerbatimArguments: true });
    const page = fileURLToPath(/"(file:[^"]+)"$/.exec(l.args[3])![1]);
    expect(page.startsWith(dir)).toBe(true);
    expect(readFileSync(page, 'utf8')).toContain(`location.replace(${JSON.stringify(`${BASE}/${FRAGMENT}`)})`);
  });

  it('Windows: no hand-off page can be written → the plain address, never the opener on the command line', () => {
    const l = browserLaunch({ os: 'win32', base: BASE, fragment: FRAGMENT, handoff: () => null });
    expect(l.args[3]).toBe(`start "" "${BASE}"`);
    expect(argv(l)).not.toContain(TOKEN);
  });

  it('macOS: AppleScript reads the address with the opener on stdin; nothing on argv', () => {
    const l = browserLaunch({ os: 'darwin', base: BASE, fragment: FRAGMENT, handoff: () => { throw new Error('not on macOS'); } });
    expect(l.cmd).toBe('osascript');
    expect(l.args).toEqual(['-']);
    expect(l.stdin).toBe(`open location ${JSON.stringify(`${BASE}/${FRAGMENT}`)}\n`);
    expect(l.options.stdio[0]).toBe('pipe');
  });

  it('no opener: the plain address on every platform', () => {
    expect(browserLaunch({ os: 'win32', base: BASE, fragment: '', handoff: () => 'x' }).args[3]).toBe(`start "" "${BASE}"`);
    expect(browserLaunch({ os: 'darwin', base: BASE, fragment: '', handoff: () => 'x' })).toMatchObject({ cmd: 'open', args: [BASE] });
    expect(browserLaunch({ os: 'linux', base: BASE, fragment: '', handoff: () => 'x' })).toMatchObject({ cmd: 'xdg-open', args: [BASE] });
  });

  it('Linux (known, documented exception): the short-lived first-start opener goes on xdg-open\'s argv', () => {
    expect(browserLaunch({ os: 'linux', base: BASE, fragment: FRAGMENT, handoff: () => 'x' })).toMatchObject({ cmd: 'xdg-open', args: [BASE + FRAGMENT] });
  });
});
