/**
 * A connector gets only the credentials its own entry maps, never another connector's, and none of the gateway's own secrets.
 * Real child process (the env-dump fixture writes the environment it received). Made-up connector ids and variable names.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { IntegrationManager } from '../src/lib/integration-manager';

const FIXTURE = resolve(__dirname, 'fixtures/env-dump-mcp-server.ts');
let work: string;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'suveren-own-creds-'));
  for (const k of ['SUVEREN_ALLOW_CUSTOM_CONNECTORS', 'SUVEREN_AS_API_KEY', 'GITHUB_TOKEN']) saved[k] = process.env[k];
  process.env.SUVEREN_ALLOW_CUSTOM_CONNECTORS = '1';
  process.env.SUVEREN_AS_API_KEY = 'gateway-own-key';
  process.env.GITHUB_TOKEN = 'a-token-from-the-shell';
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(work, { recursive: true, force: true });
});

describe('each connector gets only its own declared credentials', () => {
  it('maps the connector\'s own vault entries and nothing of another service or of the gateway', async () => {
    const creds = new Map<string, Record<string, string>>([
      ['zorblax', { token: 'ZORBLAX-TOKEN' }],
      ['quux', { token: 'QUUX-TOKEN' }],
    ]);
    const im = new IntegrationManager(creds);
    const dump = join(work, 'env.json');
    await im.startIntegration({
      id: 'zorblax', name: 'Zorblax', command: 'npx', args: ['tsx', FIXTURE, dump], envKeys: { ZORBLAX_TOKEN: 'zorblax.token' }, profile: null, enabled: true,
    });
    await im.shutdown();
    const env = JSON.parse(readFileSync(dump, 'utf8')) as Record<string, string>;
    expect(env.ZORBLAX_TOKEN).toBe('ZORBLAX-TOKEN');
    expect(Object.values(env)).not.toContain('QUUX-TOKEN');
    expect(Object.keys(env)).not.toContain('QUUX_TOKEN');
    expect(Object.values(env)).not.toContain('gateway-own-key');
    expect(Object.values(env)).not.toContain('a-token-from-the-shell');
  }, 30_000);
});
