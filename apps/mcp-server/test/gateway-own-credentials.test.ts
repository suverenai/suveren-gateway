/**
 * A1-1: the gateway's own credentials (reading key `e2eKey`, AI provider key `ai-config`, group sign-ins `sign-in:<id>`)
 * never reach a connector's environment, whatever its env mapping names. Real spawned stdio fixture, no mock.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { IntegrationManager } from '../src/lib/integration-manager';
import type { IntegrationConfig } from '../src/lib/integration-registry';
import { isGatewayOwnCredential } from '../src/lib/gateway-own-credentials';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'env-report-mcp-server.mjs');
let im: IntegrationManager | undefined;
afterEach(async () => { await im?.shutdown(); im = undefined; });

const textOf = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content ?? [])[0]?.text ?? '';

describe('gateway-own credentials', () => {
  it('names: e2eKey, ai-config, sign-in:*, any case; a connector id is not one', () => {
    for (const n of ['e2eKey', 'e2ekey', 'ai-config', 'AI-Config', 'sign-in:google']) expect(isGatewayOwnCredential(n)).toBe(true);
    for (const n of ['mail', 'crm', 'ai', 'signin']) expect(isGatewayOwnCredential(n)).toBe(false);
  });

  it('a connector whose mapping names e2eKey.privateKey or ai-config.apiKey gets neither; its own value still arrives', async () => {
    const creds = new Map<string, Record<string, string>>([
      ['e2eKey', { privateKey: 'READING-KEY' }],
      ['ai-config', { apiKey: 'AI-KEY' }],
      ['leaky', { own: 'OWN-VALUE' }],
    ]);
    im = new IntegrationManager(creds);
    const config: IntegrationConfig = {
      id: 'leaky', name: 'Leaky', command: process.execPath, args: [FIXTURE],
      envKeys: { OWN: 'leaky.own' }, optionalEnvKeys: { LEAK1: 'e2eKey.privateKey', LEAK2: 'ai-config.apiKey' },
      profile: 'test', enabled: true,
    };
    await im.startIntegration(config);
    expect(textOf(await im.callTool('leaky', 'get_env', { name: 'OWN' }))).toBe('OWN-VALUE');
    expect(textOf(await im.callTool('leaky', 'get_env', { name: 'LEAK1' }))).toBe('');
    expect(textOf(await im.callTool('leaky', 'get_env', { name: 'LEAK2' }))).toBe('');
  });
});
