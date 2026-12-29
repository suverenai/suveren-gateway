/**
 * The owner's text round of 29 Dec 2026 (temp/1.0/text-round-2026-12-31.md, every item its recommended wording): the
 * control plane's and the CLI's texts, pinned verbatim so a later edit is deliberate. Real modules; the CLI file is read
 * where a line is printed inline.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AS_VERSIONS_TEXTS } from '../lib/as-versions-gate';
import { durationTooLongText } from '../lib/mandate-ceremony';
import { LoopbackTaken } from '../lib/loopback-listen';
import { dataFileFormatLine } from '../../../../bundle/lib/data-format.mjs';
import { secureDataDir } from '../../../../bundle/lib/data-dir-secure.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// A Windows checkout has CRLF line endings: compare as LF.
const CLI = readFileSync(resolve(HERE, '../../../../bundle/bin/suveren-gateway.js'), 'utf8').replace(/\r\n/g, '\n');
const DIR_SECURE = readFileSync(resolve(HERE, '../../../../bundle/lib/data-dir-secure.mjs'), 'utf8');
const posix = process.platform !== 'win32';
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) { try { chmodSync(r, 0o700); rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ } } });
function root(): string { const r = mkdtempSync(join(tmpdir(), 'text-round-')); roots.push(r); return r; }

describe('item 17: gateway and Authority Server do not fit (page refusal)', () => {
  it('17.1 B and 17.2 A', () => {
    expect(AS_VERSIONS_TEXTS.unconfirmed).toBe('Checking that this gateway and its Authority Server fit together. Until then, nothing can be given, approved or changed. This usually takes a minute.');
    expect(AS_VERSIONS_TEXTS.incompatible).toBe('This gateway and its Authority Server do not fit together: they speak different protocol versions. Nothing can be given, approved or changed until one of them is updated. The gateway checks again every 10 minutes.');
  });
});

describe('item 34: duration too long, to the AI (A)', () => {
  it('verbatim, with the profile id', () => {
    expect(durationTooLongText(365 * 86400, 30 * 86400, 'records@0.6')).toBe('365 days is too long: a mandate under records@0.6 can last at most 30 days (duration_hours 720). Nothing was created. Ask the person for 30 days or less.');
  });
});

describe('item 42: a data file saved by a newer gateway (A, A, and B for the open question)', () => {
  it('42.1 newer format', () => {
    expect(dataFileFormatLine('/d/gate-store.json', 2, 1)).toBe('/d/gate-store.json was saved by a newer version of the Suveren gateway (data format 2; this version reads format 1). This version does not open it, so nothing in it is changed. Update the gateway to the newest version. If you went back on purpose, ask IT: the data stays as it is until a newer gateway opens it.');
  });
  it('42.2 unknown format', () => {
    expect(dataFileFormatLine('/d/gate-store.json', 'beta', 1)).toBe('/d/gate-store.json has a data format this version of the Suveren gateway does not know ("beta"; it reads format 1). This version does not open it, so nothing in it is changed. Update the gateway to the newest version. If you went back on purpose, ask IT: the data stays as it is until a newer gateway opens it.');
  });
});

describe('item 43: port taken on [::1] (B for the terminal, A for the log)', () => {
  it('terminal (B)', () => {
    expect(CLI).toContain("console.error(`Another program already uses port ${SUVEREN_PORT} on this computer (address [::1]). Browsers would send the gateway's page to it, so the gateway does not start.`);\n    console.error(`Stop that program, or use another port: suveren-gateway config set port 3410`);");
  });
  it('log (A)', () => {
    expect(new LoopbackTaken('::1', 3400, 'EADDRINUSE').message).toBe("Port 3400 is already in use on [::1] by another program (EADDRINUSE). Browsers open localhost there too, so that program would get this gateway's page. Not starting. Find and stop it, or choose another port.");
  });
});

describe('item 44: the data folder\'s permissions (B)', () => {
  it.skipIf(!posix)('44.1 every user can write to it', () => {
    const dir = join(root(), 'data');
    mkdirSync(dir); chmodSync(dir, 0o777);
    expect(() => secureDataDir(dir)).toThrow(`Every user of this computer can write to the data folder ${dir} (mode 777), so they could have put files in it. The gateway does not start. Check its contents, then make it yours alone: chmod 700 "`);
  });
  it.skipIf(!posix)('44.2 another user\'s folder', () => {
    const dir = join(root(), 'data');
    mkdirSync(dir, { mode: 0o700 });
    expect(() => secureDataDir(dir, { uid: 12345 })).toThrow(/^The data folder .* belongs to another user of this computer \(user id \d+\), so the gateway does not use it\. Choose a folder of your own: suveren-gateway config set data-dir <folder>\.$/);
  });
  it.skipIf(!posix)('44.3 open to others, now owner-only', () => {
    const dir = join(root(), 'data');
    mkdirSync(dir); chmodSync(dir, 0o755);
    expect(secureDataDir(dir)).toBe(`The data folder ${dir} was open to other users of this computer (mode 755); it is now yours alone (700).`);
  });
  it('44.4 a file system that keeps no modes', () => {
    expect(DIR_SECURE).toContain('return `The data folder ${dataDir} is open to others (mode ${mode.toString(8)}) and its file system keeps no modes. Keep it on a disk only you use.`;');
  });
  it('44.5 the log is a link (B)', () => {
    expect(CLI).toContain("`${LOG_FILE} is a link to another file. The gateway writes its log only to its own file: remove the link, then start again.`");
  });
  it('44.6 reset-data while a gateway runs', () => {
    expect(CLI).toContain("console.error(`A gateway is running on port ${SUVEREN_PORT}${serviceRunning() ? ' (started by the login service)' : ''}. Stop it first, then reset.`);");
  });
});

describe('item 46: stopping a gateway that autostart started (A, B)', () => {
  it('46.1 A', () => {
    expect(CLI).toContain("console.log('suveren-gateway stopped (it was started by autostart, which is already off).');");
  });
  it('46.2 B, in stop and in restart; the old line is gone', () => {
    expect(CLI.split("console.error('suveren-gateway did not stop within 30 seconds. It is still running.');").length - 1).toBe(2);
    expect(CLI).not.toContain('is still running after 30 s.');
  });
});
