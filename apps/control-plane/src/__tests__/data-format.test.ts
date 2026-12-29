/**
 * V10, the control plane's files and the supervisor/CLI files (bundle/lib): a file stamped with a format this gateway does
 * not know is refused and left byte for byte (before V10 several of these read it as empty and the next write replaced it),
 * a 0.58.0 file still loads, and a write keeps the stamp. Real modules on a temp folder; nothing is mocked.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDataFileFormatError, checkDataDir } from '../../../../bundle/lib/data-format.mjs';
import { Vault, ApiKeyUnsealProvider } from '../lib/vault';
import { ShownSnapshotStore } from '../lib/shown-snapshot';
import { readSettings, writeSettings } from '../lib/gateway-settings';
import { readLastSeenTicketsAt, markTicketsSeen } from '../lib/tickets-seen-store';
import { readLastSeenBlockedAt, markBlockedSeen } from '../lib/blocked-seen-store';
import { readLastSeenReportAt, markReportSeen } from '../lib/report-seen-store';
import { readArchived, archiveMandate } from '../lib/archived-mandates-store';
import { loadDenials } from '../lib/denials-reader';
import { loadJournalEntries } from '../lib/execution-journal-reader';
import { readPairing, writePairing, recordTlsPin } from '../lib/as-pairing';
import { readAsConfig, writeAsConfig } from '../lib/as-config';
import * as bundleConfig from '../../../../bundle/lib/config.mjs';

import { readInstallSettings, writeInstallSettings } from '../../../../bundle/lib/install-settings.mjs';
import { writeResetMarker } from '../lib/reset-data';

// as-pairing.mjs ships no declarations (the CLI's own module); loaded untyped.
const BUNDLE_PAIRING = new URL('../../../../bundle/lib/as-pairing.mjs', import.meta.url).href;
const bundlePairing = (await import(BUNDLE_PAIRING)) as {
  readPairing(dataDir: string): { asUrl: string } | null;
  recordTlsPin(dataDir: string, asUrl: string, pin: string): boolean;
};

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'v10-cp-')));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.SUVEREN_INSTALL_SETTINGS_FILE;
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (path: string): any => JSON.parse(readFileSync(path, 'utf8'));
function put(dir: string, name: string, body: unknown): { path: string; bytes: string } {
  const path = join(dir, name);
  const bytes = JSON.stringify(body, null, 2);
  writeFileSync(path, bytes);
  return { path, bytes };
}
function refused(fn: () => unknown): boolean {
  try { fn(); } catch (err) { return isDataFileFormatError(err); }
  return false;
}
async function refusedAsync(fn: () => Promise<unknown>): Promise<boolean> {
  try { await fn(); } catch (err) { return isDataFileFormatError(err); }
  return false;
}
const blob = { iv: '00'.repeat(12), ciphertext: '00', tag: '00'.repeat(16) };

describe('a file stamped newer is refused, never read as empty, and left byte for byte', () => {
  it('vault.enc.json: no empty vault, no overwrite on the next write', async () => {
    const d = tmp();
    const { path, bytes } = put(d, 'vault.enc.json', { version: 2, credentials: { gmail: blob }, salt: 'ab'.repeat(16) });
    const vault = new Vault(d);
    expect(refused(() => vault.listCredentials())).toBe(true);
    expect(refused(() => vault.hasPassword())).toBe(true);
    expect(await refusedAsync(() => vault.unseal(new ApiKeyUnsealProvider('k')))).toBe(true);
    expect(refused(() => vault.setCredential('x', { a: 'b' }))).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  });
  it('services.enc.json', async () => {
    const d = tmp();
    const vault = new Vault(d);
    await vault.unseal(new ApiKeyUnsealProvider('k'));
    const { path, bytes } = put(d, 'services.enc.json', { version: 2, services: {} });
    expect(refused(() => vault.setService('s', { id: 's' } as never))).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  });
  it('shown-snapshots.enc.json (was: any version other than 1 read as empty, then overwritten)', async () => {
    const d = tmp();
    const vault = new Vault(d);
    await vault.unseal(new ApiKeyUnsealProvider('k'));
    const { path, bytes } = put(d, 'shown-snapshots.enc.json', { version: 2, entries: { p1: blob } });
    const store = new ShownSnapshotStore(d);
    expect(refused(() => store.get('p1', vault))).toBe(true);
    expect(refused(() => store.save('p2', { a: 1 }, vault))).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  });
  it('the plain control-plane files', () => {
    const cases: Array<[string, (d: string) => unknown]> = [
      ['settings.json', d => writeSettings({ desktopNotifications: false }, d)],
      ['tickets-seen.json', d => markTicketsSeen(1, d) && readLastSeenTicketsAt(d)],
      ['blocked-seen.json', d => readLastSeenBlockedAt(d)],
      ['report-seen.json', d => readLastSeenReportAt(d)],
      ['archived-mandates.json', d => archiveMandate('m1', d)],
      ['execution-journal.json', d => loadJournalEntries(d)],
      ['denials.json', d => loadDenials(d, () => '{}')],
      ['denials.enc.json', d => loadDenials(d, () => '{}')],
      ['as-pairing.json', d => readPairing(d)],
      ['config.json', d => writeAsConfig(d, { asUrl: 'https://as.example' })],
    ];
    for (const [name, open] of cases) {
      const d = tmp();
      const { path, bytes } = put(d, name, { version: 2, archived: ['m0'], entries: [], records: [], blob });
      expect(refused(() => open(d)), name).toBe(true);
      expect(readFileSync(path, 'utf8'), name).toBe(bytes);
    }
  });
  it('a used-ticket list in a newer format (an object with a stamp) stops the start', () => {
    const d = tmp();
    put(d, 'committed-mandate-tickets.json', { version: 2, ids: ['t1'] });
    expect(checkDataDir(d).map(e => e.path)).toEqual([join(d, 'committed-mandate-tickets.json')]);
    writeFileSync(join(d, 'committed-mandate-tickets.json'), JSON.stringify(['t1'])); // format 1: an array
    expect(checkDataDir(d)).toEqual([]);
  });
  it('the supervisor and CLI files (bundle/lib)', () => {
    const d = tmp();
    let f = put(d, 'config.json', { version: 2, asUrl: 'https://as.example' });
    expect(refused(() => bundleConfig.readConfig(d))).toBe(true);
    expect(refused(() => bundleConfig.writeConfig(d, { simulation: true }))).toBe(true);
    expect(refused(() => bundleConfig.resolveAsUrlWithSource(d))).toBe(true);
    expect(readFileSync(f.path, 'utf8')).toBe(f.bytes);
    f = put(d, 'as-pairing.json', { version: 2, asUrl: 'https://as.example', publicKeyHex: 'ab'.repeat(32) });
    expect(refused(() => bundlePairing.readPairing(d))).toBe(true);
    expect(readFileSync(f.path, 'utf8')).toBe(f.bytes);
    const settings = join(tmp(), 'gateway.json');
    process.env.SUVEREN_INSTALL_SETTINGS_FILE = settings;
    writeFileSync(settings, JSON.stringify({ version: 2, cpPort: 4201 }));
    expect(refused(() => readInstallSettings())).toBe(true);
    expect(refused(() => writeInstallSettings({ cpPort: 4202 }))).toBe(true);
    expect(json(settings)).toEqual({ version: 2, cpPort: 4201 });
  });
});

describe('a 0.58.0 file (no stamp where 0.58.0 wrote none) still loads', () => {
  it('reads every one', async () => {
    const d = tmp();
    put(d, 'settings.json', { desktopNotifications: false, openApprovalsAutomatically: true });
    expect(readSettings(d)).toEqual({ desktopNotifications: false, openApprovalsAutomatically: true });
    put(d, 'tickets-seen.json', { lastSeenTicketsAt: 5 });
    expect(readLastSeenTicketsAt(d)).toBe(5);
    put(d, 'archived-mandates.json', { archived: ['m1'] });
    expect(readArchived(d)).toEqual(['m1']);
    put(d, 'as-pairing.json', { asUrl: 'https://as.example', publicKeyHex: 'ab'.repeat(32), pairedAt: 'x' });
    expect(readPairing(d)?.asUrl).toBe('https://as.example');
    expect(bundlePairing.readPairing(d)?.asUrl).toBe('https://as.example');
    put(d, 'config.json', { asUrl: 'https://as.example', deviceKeys: 'on' });
    expect(readAsConfig(d).asUrl).toBe('https://as.example');
    expect(bundleConfig.readConfig(d)).toEqual({ asUrl: 'https://as.example', deviceKeys: 'on' });
    put(d, 'execution-journal.json', { version: 1, entries: [] });
    expect(loadJournalEntries(d)).toEqual([]);
    // A vault 0.58.0 made, opened with its key.
    const v1 = new Vault(d);
    await v1.unseal(new ApiKeyUnsealProvider('k'));
    v1.setCredential('gmail', { token: 't' });
    const v2 = new Vault(d);
    await v2.unseal(new ApiKeyUnsealProvider('k'));
    expect(v2.getCredential('gmail')).toEqual({ token: 't' });
    expect(checkDataDir(d)).toEqual([]);
  });
});

describe('a write stamps the file; the stamp survives the round trip', () => {
  it('the files that had no stamp before V10', () => {
    const d = tmp();
    writeSettings({ desktopNotifications: false }, d);
    expect(json(join(d, 'settings.json'))).toMatchObject({ version: 1, desktopNotifications: false });
    expect(readSettings(d).desktopNotifications).toBe(false);
    markTicketsSeen(7, d); expect(json(join(d, 'tickets-seen.json'))).toEqual({ version: 1, lastSeenTicketsAt: 7 }); expect(readLastSeenTicketsAt(d)).toBe(7);
    markBlockedSeen(8, d); expect(json(join(d, 'blocked-seen.json'))).toEqual({ version: 1, lastSeenBlockedAt: 8 }); expect(readLastSeenBlockedAt(d)).toBe(8);
    markReportSeen(9, d); expect(json(join(d, 'report-seen.json'))).toEqual({ version: 1, lastSeenReportAt: 9 }); expect(readLastSeenReportAt(d)).toBe(9);
    archiveMandate('m1', d); expect(json(join(d, 'archived-mandates.json'))).toEqual({ version: 1, archived: ['m1'] }); expect(readArchived(d)).toEqual(['m1']);
    writePairing(d, 'https://as.example', 'ab'.repeat(32));
    recordTlsPin(d, 'https://as.example', 'cd'.repeat(32));
    expect(json(join(d, 'as-pairing.json'))).toMatchObject({ version: 1, tlsSpkiPinHex: 'cd'.repeat(32) });
    bundlePairing.recordTlsPin(d, 'https://as.example', 'ef'.repeat(32));
    expect(json(join(d, 'as-pairing.json'))).toMatchObject({ version: 1, tlsSpkiPinHex: 'ef'.repeat(32) });
    writeAsConfig(d, { asUrl: 'https://as.example' });
    bundleConfig.writeConfig(d, { simulation: true });
    expect(json(join(d, 'config.json'))).toEqual({ version: 1, asUrl: 'https://as.example', simulation: true });
    expect(bundleConfig.readConfig(d)).toEqual({ asUrl: 'https://as.example', simulation: true });
    writeResetMarker(d);
    expect(json(join(d, 'reset-pending.json')).version).toBe(1);
    const settings = join(tmp(), 'gateway.json');
    process.env.SUVEREN_INSTALL_SETTINGS_FILE = settings;
    writeInstallSettings({ cpPort: 4201 });
    expect(json(settings)).toEqual({ version: 1, cpPort: 4201 });
    expect(readInstallSettings()).toEqual({ cpPort: '4201' });
    expect(checkDataDir(d)).toEqual([]);
  });
});
