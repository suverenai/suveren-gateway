import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runVerifyInstallCli } from '../../../bin/verify-install-cli';
import type { Answer, ReadOnlyDeps } from '../verify-install/readonly';
import { clean, exitCodeFor, item, signedPlaceholders } from '../verify-install/items';
import { buildResult, plainUrl, resultFileName } from '../verify-install/result-file';
import * as words from '../verify-install/words';

const KEY = 'ab'.repeat(32);
const AS = 'https://as.example.test';
const ok = (json: unknown, status = 200): Answer => ({ ok: true, status, json });

function healthy(over: Partial<ReadOnlyDeps> = {}): Partial<ReadOnlyDeps> {
  return {
    getGateway: async (url) => (url.includes(':3400')
      ? ok({ status: 'ok', version: '0.57.0', installMethod: 'npm', spUrl: AS, simulation: false, vaultUnlocked: true, asSession: true, session: { state: 'active' }, policyLocked: [] })
      : ok({ status: 'ok' })),
    getAs: async (url) => (url.endsWith('/api/health') ? ok({ status: 'ok', version: '1', checks: { store: true, signingKey: true, config: true } })
      : url.endsWith('/compat') ? ok({ supportedVersions: ['0.8', '0.7'], minGatewayVersion: null })
      : ok({ publicKey: KEY })),
    readPolicy: () => ({ policy: {}, locked: new Set() }),
    policySource: () => '/etc/x',
    readPairing: () => ({ asUrl: AS, publicKeyHex: KEY, pairedAt: 'x' }),
    resolveAsUrl: () => undefined,
    resolveCaFile: () => undefined,
    resolvePinTls: () => false,
    probeMcp: async () => ({ kind: 'ok' }),
    ...over,
  };
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'verify-install-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

async function cli(args: string[], over: Partial<ReadOnlyDeps> = {}, extra: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const code = await runVerifyInstallCli(args, { dataDir: dir, cpPort: 3400, mcpPort: 3430, installPath: '/opt/gw', version: '0.57.0', out: (l) => lines.push(l), isPrivileged: () => false, deps: healthy(over), ...extra });
  return { code, lines, text: lines.join('\n') };
}

describe('exit codes', () => {
  const p = item('X', 'passed', 'a'); const f = item('X', 'failed', 'a'); const n = item('X', 'not-checked', 'a'); const note = item('X', 'note', 'a');
  it('0 only when everything passed (notes do not count)', () => { expect(exitCodeFor([p, note])).toBe(0); expect(exitCodeFor([])).toBe(0); });
  it('1 when something failed, even with not-checked items', () => { expect(exitCodeFor([p, f, n])).toBe(1); });
  it('3 when nothing failed but something was not checked', () => { expect(exitCodeFor([p, n])).toBe(3); });
});

describe('the command', () => {
  it('a plain run exits 3: the signed items are not checked, and a healthy setup shows no failure', async () => {
    const r = await cli([]);
    expect(r.code).toBe(3);
    expect(r.text).not.toMatch(/FAILED/);
    for (const id of words.SIGNED_IDS) expect(r.text).toContain(words.SIGNED_LABELS[id]);
    expect(r.lines[0]).toBe(words.HEADER_LINES[0]);
    expect(r.lines.at(-1)).toBe(words.LAST_LINE);
  });
  it('--read-only says why the signed items are not run, and exits 3', async () => {
    const r = await cli(['--read-only']);
    expect(r.code).toBe(3);
    expect(r.text).toContain('--read-only was given');
  });
  it('a failure exits 1', async () => {
    const r = await cli([], { probeMcp: async () => ({ kind: 'down', message: 'ECONNREFUSED' }) });
    expect(r.code).toBe(1);
    expect(r.text).toContain('FAILED');
  });
  it('help exits 0, an unknown option exits 2', async () => {
    const h = await cli(['--help']);
    expect(h.code).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
    const r = await cli(['--approve-everything']);
    expect(r.code).toBe(2);
  });
  it('refuses to run as root or administrator, before anything is read or written', async () => {
    let touched = false;
    const r = await cli([], { getGateway: async () => { touched = true; return ok({}); } }, { isPrivileged: () => true });
    expect(r.code).toBe(2);
    expect(r.text).toBe(words.REFUSE_ADMIN);
    expect(touched).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('the hosted server is refused without --hosted: exit 3 and nothing sent to it', async () => {
    const sent: string[] = [];
    const base = healthy();
    const r = await cli([], {
      getGateway: async (u) => (u.includes(':3400') ? ok({ status: 'ok', version: '0.57.0', spUrl: 'https://suveren.ai', session: { state: 'active' }, vaultUnlocked: true }) : ok({ status: 'ok' })),
      getAs: async (u, t) => { sent.push(u); return base.getAs!(u, t); },
    });
    expect(r.code).toBe(3);
    expect(sent).toEqual([]);
    expect(r.text).toContain("Suveren's hosted server");
  });

  it('cannot write below a file: exit 2', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'blocker'), 'x');
    const r = await cli([], {}, { dataDir: join(dir, 'blocker') });
    expect(r.code).toBe(2);
    expect(r.text).toContain('could not be saved');
  });
});

describe('the result file', () => {
  it('is saved in the data folder with the agreed shape, owner only', async () => {
    const r = await cli([], {}, { now: () => new Date('2026-12-17T10:20:30.123Z') });
    const folder = join(dir, 'verify-install');
    const files = readdirSync(folder);
    expect(files).toEqual(['verify-2026-12-17T10-20-30Z.json']);
    const content = JSON.parse(readFileSync(join(folder, files[0]), 'utf8'));
    expect(content).toMatchObject({ format: 'suveren-verify-install', formatVersion: 1, gatewayVersion: '0.57.0', asUrl: AS, exitCode: r.code });
    expect(Object.keys(content).sort()).toEqual(['asUrl', 'exitCode', 'finishedAt', 'format', 'formatVersion', 'gatewayVersion', 'items', 'startedAt']);
    expect(content.items.length).toBe(26);
    for (const i of content.items) { expect(Object.keys(i).sort()).toEqual(['id', 'status', 'text']); expect(['passed', 'failed', 'not-checked', 'note']).toContain(i.status); }
    if (process.platform !== 'win32') expect(statSync(join(folder, files[0])).mode & 0o077).toBe(0);
    expect(r.text).toContain(files[0]);
  });

  it('holds no token, key, password or query', async () => {
    const r = await cli([], healthy({
      getGateway: async (u) => (u.includes(':3400') ? ok({ status: 'ok', version: '0.57.0', spUrl: 'https://user:pw@as.example.test/?apiKey=SECRETKEY#frag', session: { state: 'active' }, vaultUnlocked: true }) : ok({ status: 'ok' })),
    }), { env: { SUVEREN_MCP_TOKEN: 'tok-SECRET-123', SUVEREN_AS_API_KEY: 'api-SECRET-456' } });
    const folder = join(dir, 'verify-install');
    const raw = readFileSync(join(folder, readdirSync(folder)[0]), 'utf8');
    for (const secret of ['tok-SECRET-123', 'api-SECRET-456', 'SECRETKEY', 'user:pw', 'pw@']) expect(raw).not.toContain(secret);
    expect(r.text).not.toContain('tok-SECRET-123');
  });

  it('two runs in the same second both keep their file', async () => {
    const now = () => new Date('2026-12-17T10:20:30.000Z');
    await cli([], {}, { now });
    await cli([], {}, { now });
    expect(readdirSync(join(dir, 'verify-install')).sort()).toEqual(['verify-2026-12-17T10-20-30Z-2.json', 'verify-2026-12-17T10-20-30Z.json']);
  });
  it('plainUrl strips user, password, query and fragment', () => {
    expect(plainUrl('https://u:p@x.test:8443/a?k=v#f')).toBe('https://x.test:8443/a');
    expect(plainUrl('nonsense')).toBe('');
  });
  it('file names are UTC with no colon', () => { expect(resultFileName(new Date('2026-01-02T03:04:05.678Z'))).toBe('verify-2026-01-02T03-04-05Z.json'); });
  it('buildResult keeps only the agreed fields', () => {
    const c = buildResult({ gatewayVersion: '1', asUrl: AS, startedAt: new Date(0), finishedAt: new Date(1000), items: [item('R1', 'passed', 'x')], exitCode: 0 });
    expect(c.items[0]).toEqual({ id: 'R1', status: 'passed', text: 'x' });
  });
});

describe('output cleaning', () => {
  it('removes escape codes, bell, line breaks and bidi overrides', () => {
    const dirty = 'a\u001b[31mb\u001b]0;title\u0007c\r\nd\u202ee\u2028f\u0085g\u007fh';
    const c = clean(dirty);
    expect(c).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e]/);
    expect(c.startsWith('a')).toBe(true);
  });
  it('removes zero-width, tag and arabic-letter marks, and drops a user and password from an address', () => {
    const c = clean('a\u200bb\u061cc\u{e0041}d\u2060e see https://user:hunter2@host.test/x');
    expect(c).not.toMatch(/[\u200b\u061c\u2060]|\u{e0041}/u);
    expect(c).not.toContain('hunter2');
    expect(c).toContain('https://host.test/x');
  });
  it('the length cut never splits a character', () => { const c = clean('\u{1F600}'.repeat(700)); expect(c.endsWith('...')).toBe(true); expect(c).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/); });
  it('cuts very long text', () => { expect(clean('x'.repeat(5000)).length).toBeLessThan(700); });
  it('item() cleans', () => { expect(item('R1', 'passed', 'ok\u001b[2J').text).not.toContain('\u001b'); });
  it('a server text with escape codes never reaches the printed output or the file', async () => {
    const evil = 'x\u001b[2J\u001b]0;pwned\u0007\r\npassed  fake line';
    const r = await cli([], {
      getAs: async (u) => (u.endsWith('/api/health') ? ({ ok: false, kind: 'network', message: evil } as Answer) : ok({})),
      readPolicy: () => { throw new Error(evil); },
    });
    expect(r.text).not.toMatch(/\u001b|\u0007|\r/);
    for (const l of r.lines) expect(l).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
    const folder = join(dir, 'verify-install');
    const raw = readFileSync(join(folder, readdirSync(folder)[0]), 'utf8');
    expect(raw).not.toMatch(/\\u001b|\\u0007|\\r/);
    // the injected "fake line" stays inside the one item it came from
    expect(r.lines.filter((l) => l.startsWith('passed  fake'))).toEqual([]);
  });
});

describe('signed placeholders', () => {
  it('lists S1 to S9 as not checked, whatever the flag', () => {
    for (const ro of [true, false]) {
      const s = signedPlaceholders(ro);
      expect(s.map((i) => i.id)).toEqual(['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9']);
      expect(s.every((i) => i.status === 'not-checked')).toBe(true);
    }
  });
});
