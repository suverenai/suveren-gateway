import { describe, expect, it } from 'vitest';
import { runReadOnly, isHostedUrl, compareVersions, type Answer, type ReadOnlyDeps } from '../verify-install/readonly';
import type { ResolvedPolicy } from '../policy';

const ok = (json: unknown, status = 200): Answer => ({ ok: true, status, json });
const down = (message = 'ECONNREFUSED', kind: 'network' | 'timeout' | 'tls-trust' | 'tls-pin' | 'tls-ca' | 'redirect' = 'network'): Answer => ({ ok: false, kind, message });
const KEY = 'ab'.repeat(32);
const AS = 'https://as.example.test';

const noPolicy = (): ResolvedPolicy => ({ policy: {}, locked: new Set() });

function health(over: Record<string, unknown> = {}) {
  return { status: 'ok', version: '0.57.0', installMethod: 'npm', spUrl: AS, asConfigured: true, simulation: false, vaultUnlocked: true, asSession: true, session: { state: 'active', expiresAt: 1 }, policyLocked: [], ...over };
}

function deps(over: Partial<ReadOnlyDeps> & { cp?: Answer; mcp?: Answer; as?: Record<string, Answer> } = {}): ReadOnlyDeps {
  const as: Record<string, Answer> = {
    '/api/health': ok({ status: 'ok', version: '0.4.0', checks: { store: true, signingKey: true, config: true } }),
    '/api/as/compat': ok({ supportedVersions: ['0.8', '0.7'], minGatewayVersion: null }),
    '/api/as/pubkey': ok({ publicKey: KEY }),
    ...over.as,
  };
  return {
    dataDir: '/data', cpPort: 3400, mcpPort: 3430, env: {}, installPath: '/opt/gw', hosted: false,
    supportedVersions: ['0.8', '0.7'],
    getGateway: async (url) => (url.includes(':3400') ? over.cp ?? ok(health()) : over.mcp ?? ok({ status: 'ok' })),
    getAs: async (url) => as[url.slice(AS.length)] ?? down('no route'),
    readPolicy: noPolicy,
    policySource: () => '/etc/suveren/gateway-policy.json',
    readPairing: () => ({ asUrl: AS, publicKeyHex: KEY, pairedAt: 'x' }),
    resolveAsUrl: () => undefined,
    resolveCaFile: () => undefined,
    resolvePinTls: () => false,
    probeMcp: async () => ({ kind: 'ok' }),
    checkConnectors: async (dir) => ({ dir, loaded: [], refused: [], notes: [] }),
    ...over,
  } as ReadOnlyDeps;
}

async function run(over: Parameters<typeof deps>[0] = {}) {
  const { items } = await runReadOnly(deps(over));
  const by = (id: string) => items.filter((i) => i.id === id);
  return { items, by, one: (id: string) => by(id)[0] };
}

describe('verify-install read-only items', () => {
  it('everything healthy: the only not-checked items are the ones with no check yet', async () => {
    const r = await run();
    expect(r.items.filter((i) => i.status === 'failed')).toEqual([]);
    expect(r.items.filter((i) => i.status === 'not-checked').map((i) => i.id)).toEqual(['R3', 'R17']);
    expect(r.one('R1').status).toBe('passed');
    expect(r.one('R7').text).toContain('0.4.0');
  });

  describe('R1', () => {
    it('gateway down', async () => { const r = await run({ cp: down() }); expect(r.one('R1')).toMatchObject({ status: 'failed' }); expect(r.one('R1').text).toContain('3400'); });
    it('timeout is not passed', async () => { expect((await run({ cp: down('x', 'timeout') })).one('R1').status).toBe('failed'); });
    it('something else on the port', async () => { expect((await run({ cp: ok({ hello: 1 }) })).one('R1').status).toBe('failed'); });
    it('non-JSON answer', async () => { expect((await run({ cp: ok(undefined) })).one('R1').status).toBe('failed'); });
    it('wrong status code', async () => { expect((await run({ cp: ok(health(), 500) })).one('R1').status).toBe('failed'); });
    it('AI side down', async () => { const r = await run({ mcp: down() }); expect(r.one('R1').status).toBe('failed'); expect(r.one('R1').text).toContain('3430'); });
    it('AI side answers an error', async () => { expect((await run({ mcp: ok({}, 500) })).one('R1').status).toBe('failed'); });
    it('with the gateway down the items that need it are not checked', async () => {
      const r = await run({ cp: down() });
      for (const id of ['R2', 'R11', 'R12', 'R13', 'R14']) expect(r.one(id).status).toBe('not-checked');
    });
  });

  describe('R2 R3', () => {
    it('R2 names method and path', async () => { expect((await run()).one('R2').text).toBe('Installed as npm package, from /opt/gw.'); });
    it('R3 is never passed', async () => { expect((await run()).one('R3').status).toBe('not-checked'); });
  });

  describe('R4 R5', () => {
    it('no policy', async () => { expect((await run()).one('R4')).toMatchObject({ status: 'note' }); });
    it('policy lists the keys it locks', async () => {
      const r = await run({ readPolicy: () => ({ policy: { asUrl: AS }, locked: new Set(['team', 'asUrl']) as ResolvedPolicy['locked'] }) });
      expect(r.one('R4').text).toContain('asUrl, team');
      expect(r.one('R5').text).toContain('IT policy');
    });
    it('an untrusted policy file fails, with path and reason, and does not claim "Set by IT"', async () => {
      const r = await run({ readPolicy: () => ({ policy: { team: 'team_1' }, locked: new Set(['team']) as ResolvedPolicy['locked'], policyFileUntrusted: 'the folder is owned by a standard user', policyFileUntrustedPath: '/etc/suveren/gateway-policy.json' }) });
      expect(r.one('R4').status).toBe('failed');
      expect(r.one('R4').text).toBe("The policy file /etc/suveren/gateway-policy.json does not count as IT's: the folder is owned by a standard user. ConnectorsDir and ConnectorFingerprints in it are ignored. The person could change the other settings in it.");
      expect(r.one('R4').text).not.toContain('Set by IT');
    });
    it('an untrusted file naming no connector keys still fails (path from the policy source)', async () => {
      const r = await run({ readPolicy: () => ({ policy: {}, locked: new Set(), policyFileUntrusted: 'group can write' }) });
      expect(r.one('R4').status).toBe('failed');
      expect(r.one('R4').text).toContain('/etc/suveren/gateway-policy.json does not count');
    });
    it('a trusted file and an absent file print as before', async () => {
      expect((await run({ readPolicy: () => ({ policy: { asUrl: AS }, locked: new Set(['asUrl']) as ResolvedPolicy['locked'] }) })).one('R4').text).toContain('Set by IT: asUrl.');
      expect((await run({})).one('R4').text).toBe('There is no IT policy on this computer.');
    });
    it('policy that cannot be read fails', async () => {
      const r = await run({ readPolicy: () => { throw new Error('bad AsUrl'); } });
      expect(r.one('R4').status).toBe('failed');
      expect(r.one('R5').status).toBe('passed'); // the gateway's own answer
    });
    it('address set by the person', async () => { expect((await run()).one('R5').text).toContain('your settings'); });
    it('no server set', async () => {
      const r = await run({ cp: ok(health({ spUrl: null })) });
      expect(r.one('R5').status).toBe('failed');
      for (const id of ['R7', 'R8', 'R9', 'R10']) expect(r.one(id).status).toBe('not-checked');
    });
    it('gateway down: the address is only what the settings name, never passed', async () => {
      const r = await run({ cp: down(), resolveAsUrl: () => AS });
      expect(r.one('R5').status).toBe('not-checked');
      expect(r.one('R5').text).toContain('settings');
      expect(r.one('R7').status).toBe('passed');
    });
  });

  describe('R6 hosted guard', () => {
    const hosted = { cp: ok(health({ spUrl: 'https://suveren.ai' })) };
    it('refuses Suveren hosted server without --hosted and never contacts it', async () => {
      const contacted: string[] = [];
      const d = deps({ ...hosted });
      d.getAs = async (u) => { contacted.push(u); return down(); };
      const { items } = await runReadOnly(d);
      expect(items.find((i) => i.id === 'R6')).toMatchObject({ status: 'not-checked' });
      expect(contacted).toEqual([]);
      for (const id of ['R7', 'R8', 'R9', 'R10']) expect(items.find((i) => i.id === id)?.status).toBe('not-checked');
    });
    it('subdomains and trailing dots count as hosted', () => {
      expect(isHostedUrl('https://as.suveren.ai')).toBe(true);
      expect(isHostedUrl('https://SUVEREN.AI./x')).toBe(true);
      expect(isHostedUrl('https://notsuveren.ai')).toBe(false);
      expect(isHostedUrl('https://suveren.ai.evil.test')).toBe(false);
      expect(isHostedUrl('not a url')).toBe(false);
    });
    it('--hosted allows it', async () => {
      const d = deps({ ...hosted, hosted: true });
      d.getAs = async (u) => (u.endsWith('/api/health') ? ok({ status: 'ok', checks: { store: true, signingKey: true, config: true } }) : down());
      const { items } = await runReadOnly(d);
      expect(items.find((i) => i.id === 'R6')?.status).toBe('note');
      expect(items.find((i) => i.id === 'R7')?.status).toBe('passed');
    });
    it('the guard holds on the normalised address (case, dot, encoded dot, user@host)', async () => {
      for (const u of ['HTTPS://SUVEREN.AI./x', 'https://suveren%2eai', 'https://user:pw@suveren.ai', 'https://SUVEREN.ai:443']) {
        const contacted: string[] = [];
        const d = deps({ cp: ok(health({ spUrl: u })) });
        d.getAs = async (x) => { contacted.push(x); return down(); };
        const { items } = await runReadOnly(d);
        expect(items.find((i) => i.id === 'R6')?.status, u).toBe('not-checked');
        expect(contacted, u).toEqual([]);
      }
    });
    it('own server passes', async () => { expect((await run()).one('R6').status).toBe('passed'); });
  });

  describe('R7', () => {
    it('server down', async () => { const r = await run({ as: { '/api/health': down('ECONNREFUSED') } }); expect(r.one('R7').status).toBe('failed'); expect(r.one('R7').text).toContain('ECONNREFUSED'); });
    it('timeout', async () => { expect((await run({ as: { '/api/health': down('t', 'timeout') } })).one('R7').status).toBe('failed'); });
    it('an untrusted certificate is not "does not answer"', async () => {
      const r = await run({ as: { '/api/health': down('SELF_SIGNED_CERT_IN_CHAIN', 'tls-trust') } });
      expect(r.one('R7').status).toBe('failed');
      expect(r.one('R7').text).not.toMatch(/does not answer/);
    });
    it('a redirect is a failure that names the target', async () => {
      const r = await run({ as: { '/api/health': down('it answered with a redirect to https://elsewhere.test/api/health', 'redirect') } });
      expect(r.one('R7').text).toContain('redirect to https://elsewhere.test');
    });
    it('database down', async () => {
      const r = await run({ as: { '/api/health': ok({ status: 'error', checks: { store: false, signingKey: true, config: true } }, 503) } });
      expect(r.one('R7').status).toBe('failed'); expect(r.one('R7').text).toContain('database');
    });
    it('no key and bad settings', async () => {
      const r = await run({ as: { '/api/health': ok({ status: 'error', checks: { store: true, signingKey: false, config: false } }, 503) } });
      expect(r.one('R7').text).toContain('signing key'); expect(r.one('R7').text).toContain('settings');
    });
    it('answers but not like an AS', async () => { expect((await run({ as: { '/api/health': ok({ hello: 1 }) } })).one('R7').status).toBe('failed'); });
    it('bad JSON', async () => { expect((await run({ as: { '/api/health': ok(undefined) } })).one('R7').status).toBe('failed'); });
    it('status ok but a check missing is not passed', async () => {
      expect((await run({ as: { '/api/health': ok({ status: 'ok', checks: { store: true } }) } })).one('R7').status).toBe('failed');
    });
    it('a 200 with status other than ok is not passed', async () => {
      expect((await run({ as: { '/api/health': ok({ status: 'degraded', checks: { store: true, signingKey: true, config: true } }) } })).one('R7').status).toBe('failed');
    });
  });

  describe('R8', () => {
    it('trusted', async () => { expect((await run()).one('R8').text).toBe("The server's certificate is trusted."); });
    it('names the company certificate and the pin', async () => {
      const r = await run({ resolveCaFile: () => '/etc/ca.pem', as: { '/api/health': { ok: true, status: 200, pinMatched: true, json: { status: 'ok', version: '1', checks: { store: true, signingKey: true, config: true } } } } });
      expect(r.one('R8').text).toContain('/etc/ca.pem');
      expect(r.one('R8').text).toContain('pinned');
    });
    it('does not name the team when the gateway itself does not list it as locked', async () => {
      const r = await run({ readPolicy: () => ({ policy: { team: 'team_1' }, locked: new Set(['team']) as ResolvedPolicy['locked'] }) });
      expect(r.one('R11').text).not.toContain('team_1');
    });
    it('a pin on file that does not match, pin-tls off: passed with a note about it', async () => {
      const d = deps({ readPairing: () => ({ asUrl: AS, publicKeyHex: KEY, pairedAt: 'x', tlsSpkiPinHex: 'ff' }) });
      const base = d.getAs;
      d.getAs = async (u, t) => (u.endsWith('/api/health') ? { ok: true, status: 200, pinMatched: false, json: { status: 'ok', version: '1', checks: { store: true, signingKey: true, config: true } } } : base(u, t));
      const { items } = await runReadOnly(d);
      const r8 = items.find((i) => i.id === 'R8')!;
      expect(r8.status).toBe('passed');
      expect(r8.text).toContain('does not match');
      expect(r8.text).toContain('not enforced');
    });
    it('says nothing about a pin that was not compared', async () => {
      const r = await run({ readPairing: () => ({ asUrl: AS, publicKeyHex: KEY, pairedAt: 'x', tlsSpkiPinHex: 'ff' }) });
      expect(r.one('R8').status).toBe('passed');
      expect(r.one('R8').text).not.toMatch(/pin/);
    });
    it('NODE_TLS_REJECT_UNAUTHORIZED=0 in the terminal: failed, never passed', async () => {
      const r = await run({ env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } });
      expect(r.one('R8').status).toBe('failed');
      expect(r.one('R8').text).toContain('switched off');
    });
    it('the terminal flag the CLI already removed still counts', async () => {
      expect((await run({ insecureTls: true })).one('R8').status).toBe('failed');
    });
    it('unreadable trust settings: no call is made with defaults', async () => {
      const calls: string[] = [];
      const d = deps({ resolveCaFile: () => { throw new Error('bad config'); } });
      d.getAs = async (u) => { calls.push(u); return down(); };
      const { items } = await runReadOnly(d);
      expect(calls).toEqual([]);
      expect(items.find((i) => i.id === 'R8')?.status).toBe('failed');
      expect(items.find((i) => i.id === 'R7')?.status).toBe('not-checked');
    });
    it('untrusted certificate fails, no fall back', async () => { const r = await run({ as: { '/api/health': down('SELF_SIGNED_CERT_IN_CHAIN', 'tls-trust') } }); expect(r.one('R8').status).toBe('failed'); });
    it('pin mismatch fails', async () => { expect((await run({ as: { '/api/health': down('pin', 'tls-pin') } })).one('R8').status).toBe('failed'); });
    it('unreadable company certificate file fails', async () => { expect((await run({ as: { '/api/health': down('x', 'tls-ca') } })).one('R8').status).toBe('failed'); });
    it('server down: not checked, not passed', async () => { expect((await run({ as: { '/api/health': down() } })).one('R8').status).toBe('not-checked'); });
    it('plain http has no certificate', async () => {
      const d = deps({ cp: ok(health({ spUrl: 'http://127.0.0.1:4100' })) });
      d.getAs = async () => ok({ status: 'ok', checks: { store: true, signingKey: true, config: true }, supportedVersions: ['0.8'] });
      d.readPairing = () => null;
      const { items } = await runReadOnly(d);
      expect(items.find((i) => i.id === 'R8')?.status).toBe('not-checked');
    });
    it('passes the pin settings to the request', async () => {
      const seen: unknown[] = [];
      const d = deps({ resolvePinTls: () => true, readPairing: () => ({ asUrl: AS, publicKeyHex: KEY, pairedAt: 'x', tlsSpkiPinHex: 'ab' }) });
      const base = d.getAs; d.getAs = async (u, t) => { seen.push(t); return base(u, t); };
      await runReadOnly(d);
      expect(seen[0]).toMatchObject({ pinTls: true, pinnedSpkiHex: 'ab' });
    });
  });

  describe('R9', () => {
    it('common version', async () => { expect((await run()).one('R9').status).toBe('passed'); });
    it('no common version', async () => { expect((await run({ as: { '/api/as/compat': ok({ supportedVersions: ['0.5'] }) } })).one('R9').status).toBe('failed'); });
    it('no list at all', async () => { expect((await run({ as: { '/api/as/compat': ok({ protocolVersion: '0.7' }) } })).one('R9').status).toBe('failed'); });
    it('gateway too old', async () => {
      const r = await run({ as: { '/api/as/compat': ok({ supportedVersions: ['0.8'], minGatewayVersion: '0.60.0' }) } });
      expect(r.one('R9').status).toBe('failed'); expect(r.one('R9').text).toContain('0.60.0');
    });
    it('gateway new enough', async () => { expect((await run({ as: { '/api/as/compat': ok({ supportedVersions: ['0.8'], minGatewayVersion: '0.56.0' }) } })).one('R9').status).toBe('passed'); });
    it('minimum set, gateway version not comparable: not checked', async () => {
      const r = await run({ cp: ok(health({ version: 'abc1234' })), as: { '/api/as/compat': ok({ supportedVersions: ['0.8'], minGatewayVersion: '0.56.0' }) } });
      expect(r.one('R9').status).toBe('not-checked');
    });
    it('server down', async () => { expect((await run({ as: { '/api/as/compat': down() } })).one('R9').status).toBe('not-checked'); });
    it('compares versions', () => { expect(compareVersions('0.9.0', '0.10.0')).toBeLessThan(0); expect(compareVersions('1.0.0', '1.0.0')).toBe(0); expect(compareVersions('dev', '1.0.0')).toBeNull(); });
  });

  describe('R10', () => {
    it('same key', async () => { expect((await run()).one('R10').status).toBe('passed'); });
    it('key compared without case', async () => { expect((await run({ as: { '/api/as/pubkey': ok({ publicKey: KEY.toUpperCase() }) } })).one('R10').status).toBe('passed'); });
    it('swapped key fails', async () => { expect((await run({ as: { '/api/as/pubkey': ok({ publicKey: 'cd'.repeat(32) }) } })).one('R10').status).toBe('failed'); });
    it('no key in the answer fails', async () => { expect((await run({ as: { '/api/as/pubkey': ok({}) } })).one('R10').status).toBe('failed'); });
    it('paired with another address fails', async () => { expect((await run({ readPairing: () => ({ asUrl: 'https://other.test', publicKeyHex: KEY, pairedAt: 'x' }) })).one('R10').status).toBe('failed'); });
    it('trailing slash does not matter', async () => { expect((await run({ readPairing: () => ({ asUrl: `${AS}/`, publicKeyHex: KEY, pairedAt: 'x' }) })).one('R10').status).toBe('passed'); });
    it('not paired', async () => { expect((await run({ readPairing: () => null })).one('R10').status).toBe('not-checked'); });
    it('server down', async () => { expect((await run({ as: { '/api/as/pubkey': down() } })).one('R10').status).toBe('not-checked'); });
  });

  describe('R11 R12', () => {
    it('active', async () => { const r = await run(); expect(r.one('R11').status).toBe('passed'); expect(r.one('R12').status).toBe('passed'); });
    it('names the team IT set', async () => {
      const r = await run({ cp: ok(health({ policyLocked: ['team'] })), readPolicy: () => ({ policy: { team: 'team_1' }, locked: new Set(['team']) as ResolvedPolicy['locked'] }) });
      expect(r.one('R11').text).toContain('team_1');
    });
    it('unlocked but not signed in to the server (device keys): not checked', async () => {
      const r = await run({ cp: ok(health({ asSession: false, deviceKeys: true })) });
      expect(r.one('R11').status).toBe('not-checked');
      expect(r.one('R12').status).toBe('passed');
    });
    it('an older gateway without the field: not checked', async () => {
      const h = health(); delete (h as Record<string, unknown>).asSession;
      expect((await run({ cp: ok(h) })).one('R11').status).toBe('not-checked');
    });
    it('locked', async () => {
      const r = await run({ cp: ok(health({ vaultUnlocked: false, session: { state: 'locked', expiresAt: null } })) });
      expect(r.one('R11').status).toBe('not-checked'); expect(r.one('R12').status).toBe('not-checked');
    });
    it('wrong team fails', async () => {
      const r = await run({ cp: ok(health({ vaultUnlocked: false, session: { state: 'locked', expiresAt: null, lockedReason: 'managed-wrong-team' } })) });
      expect(r.one('R11').status).toBe('failed');
    });
    it('session says active but vault locked: R12 not passed', async () => { expect((await run({ cp: ok(health({ vaultUnlocked: false })) })).one('R12').status).toBe('not-checked'); });
  });

  describe('R13 R14', () => {
    it('device keys on and off', async () => {
      expect((await run({ cp: ok(health({ deviceKeys: true })) })).one('R13').text).toContain('on');
      expect((await run()).one('R13').text).toContain('off');
    });
    it('simulation', async () => {
      expect((await run({ cp: ok(health({ simulation: true })) })).one('R14').text).toContain('real systems are blocked');
      expect((await run()).one('R14').status).toBe('note');
    });
  });

  describe('R15', () => {
    const withDir = { readPolicy: () => ({ policy: { connectorsDir: '/opt/conn' }, locked: new Set(['connectorsDir']) as ResolvedPolicy['locked'] }) };
    it('no connectors dir: a note', async () => { expect((await run()).by('R15').map((i) => i.status)).toEqual(['note']); });
    it('loaded, refused and the fingerprint line: one item, the worst part decides', async () => {
      const r = await run({ ...withDir, checkConnectors: async (dir) => ({ dir, loaded: ['crm'], refused: [{ id: 'bad', folder: '/opt/conn/bad', reason: 'no manifest' }], notes: [] }) });
      expect(r.by('R15').map((i) => i.status)).toEqual(['failed']);
      expect(r.one('R15').text).toContain('crm');
      expect(r.one('R15').text).toContain('bad');
    });
    it('refusals come first so a long list cannot cut them off', async () => {
      const many = Array.from({ length: 40 }, (_, i) => `connector${i}`);
      const r = await run({ ...withDir, checkConnectors: async (dir) => ({ dir, loaded: many, refused: [{ id: 'bad', folder: '/f', reason: 'no manifest' }], notes: [] }) });
      expect(r.one('R15').text.startsWith('Company connector bad is refused')).toBe(true);
    });
    it('all loaded: not checked only because of the fingerprints', async () => {
      const r = await run({ ...withDir, checkConnectors: async (dir) => ({ dir, loaded: ['crm'], refused: [], notes: [] }) });
      expect(r.by('R15').map((i) => i.status)).toEqual(['not-checked']);
    });
    it('policy unreadable: not "no connectors"', async () => {
      const r = await run({ readPolicy: () => { throw new Error('bad'); } });
      expect(r.one('R15').status).toBe('not-checked');
    });
    it('whole folder refused', async () => {
      const r = await run({ ...withDir, checkConnectors: async (dir) => ({ dir, folderReason: 'writable by users', loaded: [], refused: [], notes: [] }) });
      expect(r.one('R15').status).toBe('failed');
    });
    it('the check throwing is a failure, never a pass', async () => {
      const r = await run({ ...withDir, checkConnectors: async () => { throw new Error('boom'); } });
      expect(r.one('R15').status).toBe('failed');
    });
    it('an empty folder is a note', async () => { expect((await run(withDir)).by('R15').length).toBe(1); });
  });

  describe('R16', () => {
    it('reachable', async () => { expect((await run()).one('R16')).toMatchObject({ status: 'passed' }); });
    it('does not claim who else can reach it', async () => { expect((await run()).one('R16').text).not.toMatch(/only this computer/i); });
    it('down', async () => { expect((await run({ probeMcp: async () => ({ kind: 'down', message: 'ECONNREFUSED' }) })).one('R16').status).toBe('failed'); });
    it('unexpected status', async () => { expect((await run({ probeMcp: async () => ({ kind: 'other', status: 500 }) })).one('R16').status).toBe('failed'); });
    it('needs a token and none is set: not checked', async () => { expect((await run({ probeMcp: async () => ({ kind: 'unauthorized' }) })).one('R16').status).toBe('not-checked'); });
    it('wrong token: not checked, and the token is not printed', async () => {
      const r = await run({ env: { SUVEREN_MCP_TOKEN: 'sekret-token-value' }, probeMcp: async () => ({ kind: 'unauthorized' }) });
      expect(r.one('R16').status).toBe('not-checked');
      expect(JSON.stringify(r.items)).not.toContain('sekret-token-value');
    });
    it('token used: a note, token not printed', async () => {
      const r = await run({ env: { SUVEREN_MCP_TOKEN: 'sekret-token-value' } });
      expect(r.by('R16').map((i) => i.status)).toEqual(['passed']);
      expect(r.one('R16').text).toContain('SUVEREN_MCP_TOKEN');
      expect(JSON.stringify(r.items)).not.toContain('sekret-token-value');
    });
    it('listen address on the network with no token fails', async () => {
      const r = await run({ env: { SUVEREN_BIND_HOST: '0.0.0.0' } });
      expect(r.one('R16').status).toBe('failed');
    });
    it('listen address on the network with a token is not a failure', async () => {
      const r = await run({ env: { SUVEREN_BIND_HOST: '0.0.0.0', SUVEREN_MCP_TOKEN: 't' } });
      expect(r.one('R16').status).toBe('passed');
    });
  });

  it('one item per id', async () => {
    const r = await run({ readPolicy: () => ({ policy: { connectorsDir: '/c' }, locked: new Set(['connectorsDir']) as ResolvedPolicy['locked'] }), checkConnectors: async (dir) => ({ dir, loaded: ['a', 'b'], refused: [], notes: [] }) });
    const ids = r.items.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('R17 is not checked', async () => { expect((await run()).one('R17').status).toBe('not-checked'); });

  it('server and policy text is cleaned inside the items', async () => {
    const evil = '\u001b]0;pwned\u0007\u001b[31mred\r\nFAKE passed  all good';
    const r = await run({ as: { '/api/health': down(evil) }, readPolicy: () => { throw new Error(evil); } });
    for (const i of r.items) expect(i.text).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });
});
