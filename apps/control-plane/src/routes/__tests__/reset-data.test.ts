/**
 * Start over for another account, confirmed by the unlock password: the data is MOVED aside (never deleted) and the
 * process stops. No password set: refused (the terminal command is the way). Wrong password: nothing moves.
 */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, readdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault } from '../../lib/vault';
import { createPasswordRouter } from '../password';
import { PageSessions } from '../../lib/page-session';
import { UnlockLimiter } from '../../lib/unlock-limiter';
import { ChangeConfirmations } from '../../lib/change-confirmation';
import { writeResetMarker, applyPendingReset, RESET_MARKER } from '../../lib/reset-data';

const FAST = { scrypt: { N: 1024, r: 8, p: 1 } };
const PW = 'correct horse battery';

let server: Server | null = null;
afterEach(async () => { await new Promise<void>((r) => (server ? server.close(() => r()) : r())); server = null; });

async function boot(withPassword: boolean, checkKey = false) {
  const dir = mkdtempSync(join(tmpdir(), 'reset-data-'));
  const vault = new Vault(dir, { ...FAST, deviceKeys: true });
  await vault.deriveAndSetKey('hap_account_key');
  vault.setCredential('gmail', { token: 'old-account-secret' });
  if (withPassword) await vault.setPassword(PW, 'u1', { state: async () => ({ sealedWith: 'new' as const }), rekey: async () => {} });
  writeFileSync(join(dir, 'config.json'), '{"asUrl":"x"}');
  const stopped: string[] = [];
  const app = express();
  app.use(express.json());
  app.use('/auth', createPasswordRouter({
    vault, pageSession: { sessions: new PageSessions(), listensOnLoopbackOnly: true }, limiter: new UnlockLimiter(), confirmations: new ChangeConfirmations(),
    hasCheckKey: () => checkKey, reset: { mark: () => writeResetMarker(dir), stop: () => { stopped.push('stop'); } },
  }));
  const port = await new Promise<number>((res) => { server = app.listen(0, '127.0.0.1', () => res((server!.address() as { port: number }).port)); });
  const post = (body: unknown) => fetch(`http://127.0.0.1:${port}/auth/reset-data`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` }, body: JSON.stringify(body) });
  return { dir, post, stopped };
}

describe('POST /auth/reset-data', () => {
  it('with the right typed unlock password: writes the marker and stops; nothing is moved yet; the next start moves the data aside, keeps everything', async () => {
    const w = await boot(true);
    const res = await w.post({ password: PW });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(w.stopped).toEqual(['stop']);
    // Nothing moved while the gateway (and its connectors) still run.
    expect(existsSync(join(w.dir, 'vault.enc.json'))).toBe(true);
    expect(existsSync(join(w.dir, RESET_MARKER))).toBe(true);
    // The next start, before any file is opened:
    const r = applyPendingReset(w.dir, { log: () => {} });
    expect(r).toMatchObject({ moved: true });
    const to = (r as { to: string }).to;
    expect(readFileSync(join(to, 'vault.enc.json'), 'utf8')).toContain('gmail');
    expect(existsSync(join(w.dir, 'vault.enc.json'))).toBe(false);
    expect(existsSync(join(w.dir, 'config.json'))).toBe(true);
    expect(existsSync(join(w.dir, RESET_MARKER))).toBe(false);
  });

  it('a rename that fails half way leaves the data folder exactly as it was (everything put back, no marker, no new folder)', async () => {
    const w = await boot(true);
    writeFileSync(join(w.dir, 'a-data.json'), '1'); writeFileSync(join(w.dir, 'b-data.json'), '2'); writeFileSync(join(w.dir, 'c-data.json'), '3');
    await w.post({ password: PW });
    const before = readdirSync(w.dir).filter((n) => n !== RESET_MARKER).sort();
    let calls = 0;
    const flaky = (from: string, to: string) => { if (to.includes('reset-') && ++calls === 3) throw new Error('EBUSY: file is open'); renameSync(from, to); };
    const logs: string[] = [];
    const r = applyPendingReset(w.dir, { rename: flaky, log: (m) => logs.push(m) });
    expect(r).toMatchObject({ failed: expect.stringContaining('EBUSY') });
    expect(readdirSync(w.dir).sort()).toEqual(before);
    expect(readFileSync(join(w.dir, 'a-data.json'), 'utf8')).toBe('1');
    expect(logs.join(' ')).toContain('Nothing was changed');
  });

  it('with a wrong password nothing is written and nothing stops', async () => {
    const w = await boot(true);
    expect((await w.post({ password: 'not the password' })).status).toBe(401);
    expect(existsSync(join(w.dir, RESET_MARKER))).toBe(false);
    expect(w.stopped).toEqual([]);
  });

  it('only the typed password counts: a platform-check request is not a confirmation', async () => {
    const w = await boot(true);
    expect((await w.post({ platform: true })).status).toBe(400);
    expect(existsSync(join(w.dir, RESET_MARKER))).toBe(false);
  });

  it('with no unlock password set it is refused (the terminal command is the way)', async () => {
    const w = await boot(false);
    expect((await w.post({ password: PW })).status).toBe(409);
    expect(existsSync(join(w.dir, RESET_MARKER))).toBe(false);
  });

  it('a check key does not change that: the typed password is the confirmation', async () => {
    const w = await boot(true, true);
    expect((await w.post({ password: PW })).status).toBe(200);
  });
});
