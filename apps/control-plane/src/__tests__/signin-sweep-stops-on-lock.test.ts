/**
 * The background work after a sign-in stops when the vault is locked: no credentials pushed to the connectors and no
 * re-sync (which rewrites the encrypted stores) after a sign-out. Found when a sign-out's snapshot of gates.enc.json
 * differed from the file a moment later: the previous sign-in's sweep was still running.
 */
import { describe, it, expect, vi } from 'vitest';
import { createSignInSweep } from '../lib/device-signin-sweep';
import type { Vault } from '../lib/vault';

function world() {
  let key = 1; // the vault's key: 0 = locked; each unlock makes a new one, as the real vault does
  let next = 1;
  const vault = {
    sessionStillOpen: () => { const mine = key; return () => mine !== 0 && key === mine; },
    listCredentials: () => [] as string[],
    getCredential: () => null, setCredential: () => {}, deleteCredential: () => {},
  } as unknown as Vault;
  const calls: string[] = [];
  const bridge = {
    getManifests: vi.fn(async () => { calls.push('manifests'); return { manifests: [] }; }),
    replaceIntegration: vi.fn(async () => undefined),
    pushServiceCredentials: vi.fn(async () => undefined),
    startPendingIntegrations: vi.fn(async () => { calls.push('start'); return { running: [] as string[] }; }),
    resyncGates: vi.fn(async () => { calls.push('resync'); return { synced: 1 }; }),
  };
  return { vault, bridge, calls, lock: () => { key = 0; }, unlock: () => { key = ++next; } };
}

describe('the sign-in sweep', () => {
  it('runs every step while the vault stays open', async () => {
    const w = world();
    await createSignInSweep(w.vault, w.bridge as never, () => {})();
    expect(w.calls).toEqual(['manifests', 'start', 'resync']);
  });

  it('does not re-sync after the vault was locked during the connector start', async () => {
    const w = world();
    w.bridge.startPendingIntegrations.mockImplementationOnce(async () => { w.calls.push('start'); w.lock(); return { running: [] }; });
    const log: string[] = [];
    await createSignInSweep(w.vault, w.bridge as never, (m) => log.push(m))();
    expect(w.calls).toEqual(['manifests', 'start']);
    expect(w.bridge.resyncGates).not.toHaveBeenCalled();
    expect(log.join('\n')).toMatch(/stopped: the vault was locked/);
  });

  it('a sweep of an earlier sign-in does not carry on after a later unlock', async () => {
    const w = world();
    w.bridge.startPendingIntegrations.mockImplementationOnce(async () => { w.lock(); w.unlock(); return { running: [] }; });
    await createSignInSweep(w.vault, w.bridge as never, () => {})();
    expect(w.bridge.resyncGates).not.toHaveBeenCalled();
  });
});
