/**
 * V10: every data file carries a format number; a file this gateway does not know (stamped newer, or with a stamp it never
 * wrote) is refused and left exactly as it is, a 0.58.0 file still loads, and a write keeps the stamp.
 *
 * Real stores on a temp folder; nothing is mocked. The supervisor's start check runs through the real bundle/server.js
 * (it stops before it spawns anything).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCipheriv, randomBytes } from 'node:crypto';
import {
  DATA_FILE_FORMATS, DataFileFormatError, checkDataFormat, checkDataDir, isDataFileFormatError,
} from '../../../bundle/lib/data-format.mjs';
import { GateStore, type GateEntry } from '../src/lib/gate-store';
import { DenialLog } from '../src/lib/denial-log';
import { ReceiptArchive } from '../src/lib/receipt-archive';
import { ExecutionJournal } from '../src/lib/execution-journal';
import { ExecutionLog } from '../src/lib/execution-log';
import { ExecutionResultStore } from '../src/lib/execution-result-store';
import { ApprovedArgsStore } from '../src/lib/approved-args-store';
import { OutcomeOutbox } from '../src/lib/outcome-outbox';
import { ChangeLedger } from '../src/lib/change-notice';
import { ReportStore } from '../src/lib/report/report-store';
import { ReplacedMandates } from '../src/lib/replaced-mandates';
import { ProposalSubmissionStore } from '../src/lib/proposal-submission-store';
import { PreviewLog } from '../src/lib/preview-log';
import { IntegrationRegistry } from '../src/lib/integration-registry';
import { AgentContactStore } from '../src/lib/agent-contact';
import { ExecutorLock } from '../src/lib/committed-executor';
import { readPairing, writePairing } from '../src/lib/as-pairing';
import { readAsConfig, writeAsConfig } from '../src/lib/as-config';
import { readMcpPairedAsUrl, writeMcpPairedAsUrl } from '../src/lib/mcp-as-tracker';
import { activeTreeRoot, switchTo, newTree } from '../src/lib/connector-tree';
import { VaultKeyControl } from '../src/lib/vault-key-control';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(__dirname, '../../../bundle/server.js');
const CLI = resolve(__dirname, '../../../bundle/bin/suveren-gateway.js');

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'v10-mcp-')));
  dirs.push(d);
  return d;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (path: string): any => JSON.parse(readFileSync(path, 'utf8'));
function put(dir: string, name: string, body: unknown): { path: string; bytes: string } {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  const bytes = JSON.stringify(body, null, 2);
  writeFileSync(path, bytes);
  return { path, bytes };
}
const blob = { iv: '00'.repeat(12), ciphertext: '00', tag: '00'.repeat(16) };
const gate = (path: string): GateEntry => ({ authorizationId: 'a1', path, profileId: 'records@0.6', gateContent: { intent: 'x' }, storedAt: '2026-12-01T00:00:00.000Z' });

describe('the rule (bundle/lib/data-format.mjs)', () => {
  it('reads no stamp and its own stamp; refuses a newer, older, zero or text stamp', () => {
    expect(() => checkDataFormat('/x/gates.enc.json', { entries: {} })).not.toThrow();
    expect(() => checkDataFormat('/x/gates.enc.json', { version: 1, entries: {} })).not.toThrow();
    for (const v of [2, 0, -1, '1', null, 1.5]) {
      expect(() => checkDataFormat('/x/gates.enc.json', { version: v })).toThrow(DataFileFormatError);
    }
  });
  it('leaves what is not a JSON object to the reader (an array is format 1)', () => {
    for (const v of [[], ['a'], null, 3, 'x']) expect(() => checkDataFormat('/x/committed-mandate-tickets.json', v)).not.toThrow();
  });
  it('uses `v` where the file had `v` before', () => {
    expect(() => checkDataFormat('/x/first-start-claimed.json', { v: 1, version: 9 })).not.toThrow();
    expect(() => checkDataFormat('/x/first-start-claimed.json', { v: 2 })).toThrow(DataFileFormatError);
  });
  it('names the file, the format, and what to do', () => {
    try { checkDataFormat('/data/vault.enc.json', { version: 2 }); expect.unreachable(); } catch (err) {
      expect(isDataFileFormatError(err)).toBe(true);
      expect((err as Error).message).toContain('/data/vault.enc.json');
      expect((err as Error).message).toContain('newer version of the Suveren gateway (data format 2; this version reads format 1)');
      expect((err as Error).message).toContain('Update the gateway');
    }
    try { checkDataFormat('/data/vault.enc.json', { version: 'beta' }); expect.unreachable(); } catch (err) {
      expect((err as Error).message).toContain('does not know ("beta"');
    }
  });
  it('refuses a name it does not list (every reader must be registered)', () => {
    expect(() => checkDataFormat('/x/unknown.json', {})).toThrow(/not in the data-format list/);
  });
  it('the start check lists every refused file and leaves broken JSON to its reader', () => {
    const d = tmp();
    put(d, 'vault.enc.json', { version: 2 });
    put(d, 'settings.json', { version: 7 });
    put(d, 'gates.enc.json', { version: 1, entries: {} });
    writeFileSync(join(d, 'denials.enc.json'), '{ torn');
    expect(checkDataDir(d).map(e => e.path).sort()).toEqual([join(d, 'settings.json'), join(d, 'vault.enc.json')]);
    expect(checkDataDir(tmp())).toEqual([]);
  });
});

/** Each store's own way of opening its file (at construction, at unlock, or at first read). */
const SEALED: Array<{ name: string; open: (dir: string) => void }> = [
  { name: 'gates.enc.json', open: d => new GateStore(d).setVaultKey(randomBytes(32)) },
  { name: 'denials.enc.json', open: d => new DenialLog(d).setVaultKey(randomBytes(32)) },
  { name: 'receipt-archive.enc.json', open: d => new ReceiptArchive(d).setVaultKey(randomBytes(32)) },
  { name: 'execution-log.enc.json', open: d => new ExecutionLog(d).setVaultKey(randomBytes(32)) },
  { name: 'execution-results.enc.json', open: d => new ExecutionResultStore(d).setVaultKey(randomBytes(32)) },
  { name: 'outcome-outbox.enc.json', open: d => new OutcomeOutbox(d).setVaultKey(randomBytes(32)) },
  { name: 'change-ledger.enc.json', open: d => new ChangeLedger(d).setVaultKey(randomBytes(32)) },
  { name: 'report.enc.json', open: d => new ReportStore(d).setVaultKey(randomBytes(32)) },
  { name: 'approved-args.enc.json', open: d => new ApprovedArgsStore(d).setVaultKey(randomBytes(32)) },
];
const PLAIN: Array<{ name: string; open: (dir: string) => void }> = [
  { name: 'gates.json', open: d => { new GateStore(d); } },
  { name: 'denials.json', open: d => { new DenialLog(d); } },
  { name: 'receipt-archive.json', open: d => { new ReceiptArchive(d); } },
  { name: 'execution-log.json', open: d => { new ExecutionLog(d); } },
  { name: 'execution-results.json', open: d => { new ExecutionResultStore(d); } },
  { name: 'outcome-outbox.json', open: d => { new OutcomeOutbox(d); } },
  { name: 'change-ledger.json', open: d => { new ChangeLedger(d); } },
  { name: 'report.json', open: d => { new ReportStore(d); } },
  { name: 'execution-journal.json', open: d => { new ExecutionJournal(d).getAll(); } },
  { name: 'replaced-mandates.json', open: d => { new ReplacedMandates(d); } },
  { name: 'proposal-submissions.json', open: d => { new ProposalSubmissionStore(d).list(); } },
  { name: 'preview-log.json', open: d => { new PreviewLog(d).getAll(); } },
  { name: 'integrations.json', open: d => { new IntegrationRegistry(d); } },
  { name: 'agent-contact.json', open: d => { new AgentContactStore(d); } },
  { name: 'executor.lock', open: d => { new ExecutorLock(d).acquire(); } },
  { name: 'as-pairing.json', open: d => { readPairing(d); } },
  { name: 'config.json', open: d => { readAsConfig(d); } },
  { name: 'mcp-as-pairing.json', open: d => { readMcpPairedAsUrl(d); } },
];

describe('a file stamped newer is refused and left byte for byte', () => {
  for (const s of [...SEALED, ...PLAIN]) {
    it(s.name, () => {
      const d = tmp();
      const { path, bytes } = put(d, s.name, { version: 2, entries: {}, blob, records: [], integrations: [], apps: {} });
      let thrown: unknown;
      try { s.open(d); } catch (err) { thrown = err; }
      expect(isDataFileFormatError(thrown)).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe(bytes);
    });
  }
  it('current-tree.json (the connector folder pointer)', () => {
    const d = tmp();
    const { path, bytes } = put(d, 'current-tree.json', { version: 2, tree: 'next' });
    expect(() => activeTreeRoot(d)).toThrow(DataFileFormatError);
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  });
});

function seal(key: Buffer, plain: unknown): { iv: string; ciphertext: string; tag: string } {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(plain), 'utf8'), c.final()]);
  return { iv: iv.toString('hex'), ciphertext: ct.toString('hex'), tag: c.getAuthTag().toString('hex') };
}

describe('after a refusal at unlock, the store writes nothing (review finding 1)', () => {
  it('a sealed file whose inner stamp is newer: unlock throws, every later write throws, the file stays', () => {
    const d = tmp();
    const key = randomBytes(32);
    const { path, bytes } = put(d, 'denials.enc.json', { version: 1, blob: seal(key, { version: 2, records: [{ at: 1 }] }) });
    const log = new DenialLog(d);
    expect(() => log.setVaultKey(key)).toThrow(DataFileFormatError);
    log.record({ ts: Date.now(), tool: 'get_message', integrationId: 'mail', profile: null, detail: 'x' }); // never throws by contract; must not write
    expect(readFileSync(path, 'utf8')).toBe(bytes);
    const gates = put(d, 'gates.enc.json', { version: 2, entries: {} });
    const store = new GateStore(d);
    expect(() => store.setVaultKey(key)).toThrow(DataFileFormatError);
    expect(() => store.set('/x', gate('/x'))).toThrow(DataFileFormatError);
    expect(readFileSync(gates.path, 'utf8')).toBe(gates.bytes);
    expect(existsSync(join(d, 'gates.json'))).toBe(false);
  });
  it('the unlock keys every store, also those after the refusing one, then passes the refusal on', () => {
    const d = tmp();
    const key = randomBytes(32);
    put(d, 'gates.enc.json', { version: 2, entries: {} });
    const gates = new GateStore(d);
    const later = new ExecutionLog(d);
    const control = new VaultKeyControl(d, [gates, later]);
    expect(() => control.setKey(key)).toThrow(DataFileFormatError);
    // The later store holds the key: it writes its sealed file, never the plaintext one.
    later.record({ profileId: 'records@0.6', path: 'p', execution: {}, timestamp: Math.floor(Date.now() / 1000) } as never);
    expect(existsSync(join(d, 'execution-log.json'))).toBe(false);
    expect(json(join(d, 'execution-log.enc.json')).version).toBe(1);
  });
});

describe('a 0.58.0 file still loads (shapes as 0.58.0 wrote them)', () => {
  it('files 0.58.0 already stamped with version 1', () => {
    const d = tmp();
    put(d, 'gates.json', { version: 1, entries: { '/x': gate('/x') } });
    expect(new GateStore(d).getAll()).toHaveLength(1);
    put(d, 'execution-journal.json', { version: 1, entries: [] });
    expect(new ExecutionJournal(d).getAll()).toEqual([]);
    put(d, 'integrations.json', { version: 1, integrations: [{ id: 'crm', name: 'CRM', command: 'x', args: [], envKeys: {}, profile: null, enabled: true }] });
    expect(new IntegrationRegistry(d).getAll().map(i => i.id)).toEqual(['crm']);
  });
  it('files 0.58.0 wrote without a stamp', () => {
    const d = tmp();
    put(d, 'as-pairing.json', { asUrl: 'https://as.example', publicKeyHex: 'ab'.repeat(32), pairedAt: '2026-12-01T00:00:00.000Z' });
    expect(readPairing(d)?.asUrl).toBe('https://as.example');
    put(d, 'config.json', { asUrl: 'https://as.example', deviceKeys: 'on' });
    expect(readAsConfig(d).asUrl).toBe('https://as.example');
    put(d, 'mcp-as-pairing.json', { asUrl: 'https://as.example' });
    expect(readMcpPairedAsUrl(d)).toBe('https://as.example');
    put(d, 'agent-contact.json', { clientName: 'Claude', firstSeenAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-01T00:00:00.000Z' });
    expect(new AgentContactStore(d).read()?.clientName).toBe('Claude');
    put(d, 'executor.lock', { pid: 999999999, startedAt: 1 });
    expect(new ExecutorLock(d).acquire()).toEqual({ held: true });
    const tree = newTree(d); mkdirSync(join(tree.root, 'node_modules'));
    put(d, 'current-tree.json', { name: tree.name });
    expect(activeTreeRoot(d)).toBe(tree.root);
  });
});

describe('a write stamps the file and the stamp survives the round trip', () => {
  it('files that had no stamp before V10', () => {
    const d = tmp();
    writePairing(d, 'https://as.example', 'ab'.repeat(32));
    expect(json(join(d, 'as-pairing.json')).version).toBe(1);
    expect(readPairing(d)?.publicKeyHex).toBe('ab'.repeat(32));
    put(d, 'config.json', { asUrl: 'https://old.example', simulation: true });
    writeAsConfig(d, { asUrl: 'https://as.example' });
    expect(json(join(d, 'config.json'))).toMatchObject({ version: 1, asUrl: 'https://as.example', simulation: true });
    writeAsConfig(d, { caFile: '/ca.pem' });
    expect(json(join(d, 'config.json'))).toMatchObject({ version: 1, asUrl: 'https://as.example', caFile: '/ca.pem' });
    writeMcpPairedAsUrl(d, 'https://as.example');
    expect(json(join(d, 'mcp-as-pairing.json'))).toEqual({ version: 1, asUrl: 'https://as.example' });
    new AgentContactStore(d).record({ name: 'Claude' });
    expect(json(join(d, 'agent-contact.json'))).toMatchObject({ version: 1, clientName: 'Claude' });
    expect(new AgentContactStore(d).read()?.clientName).toBe('Claude');
    new ExecutorLock(d).acquire();
    expect(json(join(d, 'executor.lock'))).toMatchObject({ version: 1, pid: process.pid });
    const tree = newTree(d); mkdirSync(join(tree.root, 'node_modules'));
    switchTo(d, tree.name);
    expect(json(join(d, 'current-tree.json'))).toEqual({ version: 1, name: tree.name });
    expect(activeTreeRoot(d)).toBe(tree.root);
  });
  it('a sealed store keeps version 1 on the file', () => {
    const d = tmp();
    const key = randomBytes(32);
    const gates = new GateStore(d); gates.setVaultKey(key);
    gates.set('/x', gate('/x'));
    expect(json(join(d, 'gates.enc.json')).version).toBe(1);
    const again = new GateStore(d); again.setVaultKey(key);
    expect(again.get('/x')?.authorizationId).toBe('a1');
  });
  it('every listed name is format 1 today', () => {
    expect(new Set(Object.values(DATA_FILE_FORMATS))).toEqual(new Set([1]));
  });
});

describe('the supervisor (bundle/server.js) refuses to start before it touches the data folder', () => {
  it('exits 1 with the line, and leaves the file and the pending reset alone', () => {
    const d = tmp();
    const { path, bytes } = put(d, 'vault.enc.json', { version: 2, credentials: {} });
    put(d, 'reset-pending.json', { version: 1, at: '2026-12-29T00:00:00.000Z' });
    const res = spawnSync(process.execPath, [SERVER], {
      env: {
        ...process.env, SUVEREN_DATA_DIR: d, SUVEREN_CP_PORT: '4201', SUVEREN_MCP_PORT: '4231',
        SUVEREN_INSTALL_SETTINGS_FILE: join(tmp(), 'gateway.json'), SUVEREN_POLICY_FILE: join(tmp(), 'none.json'),
      },
      encoding: 'utf-8',
      timeout: 30_000,
    });
    expect(res.stderr).toContain(`[suveren-gateway] ${path} was saved by a newer version of the Suveren gateway`);
    expect(res.status).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe(bytes);
    expect(existsSync(join(d, 'reset-pending.json'))).toBe(true); // the reset did not run
  });

  function runNode(script: string, args: string[], env: Record<string, string>) {
    const res = spawnSync(process.execPath, [script, ...args], {
      env: { ...process.env, SUVEREN_CP_PORT: '4202', SUVEREN_MCP_PORT: '4232', SUVEREN_POLICY_FILE: join(tmp(), 'none.json'), ...env },
      encoding: 'utf-8',
      timeout: 30_000,
    });
    return { status: res.status, stderr: res.stderr ?? '' };
  }

  it('a newer install settings file: the supervisor and the CLI say so, without `config set` advice (review finding 3)', () => {
    const settings = join(tmp(), 'gateway.json');
    writeFileSync(settings, JSON.stringify({ version: 2, cpPort: 4203 }));
    for (const [script, args] of [[SERVER, []], [CLI, ['status']]] as const) {
      const r = runNode(script, [...args], { SUVEREN_DATA_DIR: tmp(), SUVEREN_INSTALL_SETTINGS_FILE: settings });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`${settings} was saved by a newer version of the Suveren gateway`);
      expect(r.stderr).not.toContain('config set');
    }
  });

  it('`config set` with a newer install settings file is refused, never run on the default data folder (review finding 2)', () => {
    const settings = join(tmp(), 'gateway.json');
    const home = tmp();
    writeFileSync(settings, JSON.stringify({ version: 2, dataDir: join(home, 'elsewhere') }));
    const r = runNode(CLI, ['config', 'set', 'as-url', 'https://as.example'], { HOME: home, SUVEREN_INSTALL_SETTINGS_FILE: settings, SUVEREN_DATA_DIR: '' });
    expect(r.status).toBe(1);
    expect(existsSync(join(home, '.suveren', 'config.json'))).toBe(false);
    expect(json(settings)).toEqual({ version: 2, dataDir: join(home, 'elsewhere') });
  });

  it('`suveren-gateway start` refuses before it writes into the folder (review finding 5)', () => {
    const d = tmp();
    const { path, bytes } = put(d, 'vault.enc.json', { version: 2, credentials: {} });
    const r = runNode(CLI, ['start', '--as-url', 'https://as.example'], { SUVEREN_DATA_DIR: d, SUVEREN_INSTALL_SETTINGS_FILE: join(tmp(), 'gateway.json') });
    expect(r.stderr).toContain(`${path} was saved by a newer version of the Suveren gateway`);
    expect(r.status).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe(bytes);
    expect(existsSync(join(d, 'config.json'))).toBe(false);
    expect(existsSync(join(d, 'gateway.pid'))).toBe(false);
  });

  it('the supervisor also checks the connector folder pointer', () => {
    const d = tmp();
    put(d, join('integrations', 'current-tree.json'), { version: 2, name: 'next' });
    const r = runNode(SERVER, [], { SUVEREN_DATA_DIR: d, SUVEREN_INSTALL_SETTINGS_FILE: join(tmp(), 'gateway.json') });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('current-tree.json was saved by a newer version');
  });
});
