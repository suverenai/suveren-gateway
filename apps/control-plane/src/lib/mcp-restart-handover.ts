/**
 * Row 34: the MCP server restarted on its own while the control plane stayed open. It starts with no session and no
 * vault key, so every gated call is refused and every store it reads answers "Vault locked", while the page shows the
 * gateway open. It says so on start (`mcp-started`, routes/internal-events.ts); this hands it what a sign-in hands it:
 * the session, the vault key, and the background work after a sign-in (credentials, connectors, gate re-sync).
 *
 * Nothing is handed over while the vault is locked, while no session is held (the sign-in that follows hands it over
 * itself), or while a move to a fresh vault key is unfinished (lib/rekey-retry.ts gives the session once it is done).
 * In the shipped bundle both processes usually stop and start together (bundle/server.js), so the vault is locked when
 * the MCP server starts; not so when the two halves are started apart, or after the supervisor died alone.
 *
 * The notice proves nothing by itself: `configure` first sends a fresh challenge and gives the session and the key only
 * when the program on the MCP port answers it under the shared secret (lib/internal-auth.ts provePeer). A program that
 * took the port meanwhile gets nothing.
 */
import type { Vault } from './vault';
import { handOffToMcp } from './mcp-handoff';

export type McpRestartOutcome = 'handed' | 'locked' | 'no_session' | 'rekey_pending' | 'failed';

export interface McpRestartDeps {
  vault: Pick<Vault, 'isUnlocked' | 'getSpCookie' | 'hasPendingRekey' | 'getVaultKeyHex'>;
  /** mcp-bridge `configure`. */
  configure: (credential: string, vaultKeyHex?: string) => Promise<void>;
  /** The background work after a sign-in (lib/device-signin-sweep.ts). Errors are its own to log. */
  sweep?: () => Promise<void>;
  log?: (m: string) => void;
  /** Take back what was handed over (mcp-bridge `unconfigureSession` with the lock's reason): the vault locked meanwhile. */
  undo?: () => Promise<void>;
  /** Test seam: waits between handoff retries (lib/mcp-handoff.ts). */
  handoffDelaysMs?: number[];
}

export function createMcpRestartHandover(d: McpRestartDeps): () => Promise<McpRestartOutcome> {
  const log = d.log ?? (m => console.error(m));
  return async () => {
    const { vault } = d;
    if (!vault.isUnlocked()) return 'locked';
    const credential = vault.getSpCookie();
    if (!credential) return 'no_session';
    if (vault.hasPendingRekey()) return 'rekey_pending';
    const keyHex = vault.getVaultKeyHex();
    const handed = await handOffToMcp(d.configure, credential, keyHex, { delaysMs: d.handoffDelaysMs });
    if (!handed.ok) {
      log(`[Control Plane] Could not give the session to the restarted MCP server: ${handed.error instanceof Error ? handed.error.message : 'error'}`);
      return 'failed';
    }
    // The hand-over can take seconds (retries). What it gave may be out of date when it arrives:
    // locked meanwhile → take it back; a new session or a new vault key meanwhile → give the current one.
    if (!vault.isUnlocked()) {
      await d.undo?.().catch(err => log(`[Control Plane] Could not take the session back from the MCP server after a lock: ${err instanceof Error ? err.message : 'error'}`));
      return 'locked';
    }
    if (vault.hasPendingRekey()) return 'rekey_pending'; // the move gives the session once it is done (lib/rekey-retry.ts)
    const nowCredential = vault.getSpCookie();
    if (!nowCredential) return 'no_session';
    if (nowCredential !== credential || vault.getVaultKeyHex() !== keyHex) {
      const again = await handOffToMcp(d.configure, nowCredential, vault.getVaultKeyHex(), { delaysMs: d.handoffDelaysMs });
      if (!again.ok) return 'failed';
    }
    log('[Control Plane] The MCP server restarted on its own: session and vault key given again.');
    if (d.sweep) void d.sweep().catch(() => { /* logged by the sweep */ });
    return 'handed';
  };
}
