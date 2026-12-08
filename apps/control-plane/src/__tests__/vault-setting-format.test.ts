/**
 * A connector setting whose manifest field declares a `format` (e.g. an https
 * address the gateway puts into a payment call) is checked when it is saved,
 * over real HTTP with a real Vault. Only the MCP bridge is replaced.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { settingFormatProblem, settingFormatRefusal } from '../lib/setting-format';

const pushed: Array<[string, Record<string, string>]> = [];
const MANIFESTS = [
  { id: 'shop', credentials: { fields: [
    { key: 'token', type: 'password', label: 'Token' },
    { key: 'returnPage', type: 'text', label: 'Page after payment', format: 'https-url' },
  ] } },
];
vi.mock('../lib/mcp-bridge', () => ({
  getManifests: async () => ({ manifests: MANIFESTS }),
  pushServiceCredentials: async (id: string, c: Record<string, string>) => { pushed.push([id, c]); },
}));

import { Vault } from '../lib/vault';
import { createVaultRouter } from '../routes/vault';

let dir: string; let vault: Vault; let srv: Server; let base: string;

beforeEach(async () => {
  pushed.length = 0;
  dir = mkdtempSync(join(tmpdir(), 'vault-format-'));
  vault = new Vault(dir);
  await vault.deriveAndSetKey('test-key-not-a-secret');
  const app = express();
  app.use('/vault', express.json(), createVaultRouter(vault));
  srv = app.listen(0);
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}/vault/credentials`;
});
afterEach(() => { srv.close(); rmSync(dir, { recursive: true, force: true }); });

const put = (name: string, body: object) =>
  fetch(`${base}/${encodeURIComponent(name)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('a setting with a declared format', () => {
  it('an https address is stored and pushed', async () => {
    expect((await put('shop', { token: 't', returnPage: 'https://shop.example/thanks' })).status).toBe(200);
    expect(vault.getCredential('shop')?.returnPage).toBe('https://shop.example/thanks');
    expect(pushed.at(-1)?.[1].returnPage).toBe('https://shop.example/thanks');
  });

  it.each([
    ['http://shop.example/thanks', 'Page after payment is not an https:// address.'],
    ['shop.example', 'Page after payment is not a web address.'],
    ['https://u:p@shop.example/', 'Page after payment contains a user name or password.'],
  ])('%s is refused with the field\'s label, nothing stored, nothing pushed', async (value, error) => {
    vault.setCredential('shop', { token: 't', returnPage: 'https://shop.example/old' });
    const res = await put('shop', { returnPage: value });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expect(vault.getCredential('shop')?.returnPage).toBe('https://shop.example/old');
    expect(pushed).toEqual([]);
  });

  it('an empty value clears the setting (a call that needs it is then refused by the gateway)', async () => {
    vault.setCredential('shop', { token: 't', returnPage: 'https://shop.example/old' });
    expect((await put('shop', { returnPage: '' })).status).toBe(200);
    expect(vault.getCredential('shop')?.returnPage).toBe('');
  });

  it('fields without a format and other connectors are not checked', () => {
    expect(settingFormatRefusal('shop', { token: 'not a url' }, MANIFESTS)).toBeNull();
    expect(settingFormatRefusal('other', { returnPage: 'http://x' }, MANIFESTS)).toBeNull();
    expect(settingFormatProblem(undefined, 'anything')).toBeNull();
  });
});
