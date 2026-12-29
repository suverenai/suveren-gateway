/**
 * Row 34: what the hand-over to a restarted MCP server gives when the vault changes while it is on its way
 * (lib/mcp-restart-handover.ts), over a real vault.
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault } from '../lib/vault';
import { createMcpRestartHandover } from '../lib/mcp-restart-handover';

async function openVault() {
  const v = new Vault(mkdtempSync(join(tmpdir(), 'row34-units-')), { scrypt: { N: 1024, r: 8, p: 1 }, deviceKeys: true });
  await v.createWithPassword('correct horse battery', 'u1');
  v.setSpCookie('Bearer 11111111-2222-3333-4444-555555555555');
  return v;
}

describe('the hand-over to a restarted MCP server', () => {
  it('gives the session, the vault key and runs the sweep', async () => {
    const v = await openVault();
    const configured: Array<[string, string | undefined]> = [];
    const sweep = vi.fn(async () => {});
    const r = await createMcpRestartHandover({ vault: v, configure: async (c, k) => { configured.push([c, k]); }, sweep, log: () => {} })();
    expect(r).toBe('handed');
    expect(configured).toEqual([[v.getSpCookie(), v.getVaultKeyHex()]]);
    expect(sweep).toHaveBeenCalledOnce();
  });

  it('locked, no session, or a move to a fresh key unfinished: gives nothing', async () => {
    const configure = vi.fn(async () => {});
    const a = await openVault(); a.clearKey();
    expect(await createMcpRestartHandover({ vault: a, configure, log: () => {} })()).toBe('locked');
    const b = await openVault(); b.clearSpCookie();
    expect(await createMcpRestartHandover({ vault: b, configure, log: () => {} })()).toBe('no_session');
    const c = await openVault(); vi.spyOn(c, 'hasPendingRekey').mockReturnValue(true);
    expect(await createMcpRestartHandover({ vault: c, configure, log: () => {} })()).toBe('rekey_pending');
    expect(configure).not.toHaveBeenCalled();
  });

  it('the vault locks while the hand-over is on its way: it is taken back, and no sweep runs', async () => {
    const v = await openVault();
    const undo = vi.fn(async () => {});
    const sweep = vi.fn(async () => {});
    const r = await createMcpRestartHandover({ vault: v, configure: async () => { v.clearKey(); }, undo, sweep, log: () => {} })();
    expect(r).toBe('locked');
    expect(undo).toHaveBeenCalledOnce();
    expect(sweep).not.toHaveBeenCalled();
  });

  it('a new session arrives while the hand-over is on its way: the current one is given after it', async () => {
    const v = await openVault();
    const configured: string[] = [];
    let first = true;
    const r = await createMcpRestartHandover({
      vault: v, log: () => {},
      configure: async (c) => { configured.push(c); if (first) { first = false; v.setSpCookie('Bearer 99999999-2222-3333-4444-555555555555'); } },
    })();
    expect(r).toBe('handed');
    expect(configured).toEqual(['Bearer 11111111-2222-3333-4444-555555555555', 'Bearer 99999999-2222-3333-4444-555555555555']);
  });
});
