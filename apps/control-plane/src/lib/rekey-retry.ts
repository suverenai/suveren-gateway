/**
 * Retries an unfinished move to a fresh vault key in the background, with
 * backoff, so it does not wait for the next login: while it is unfinished the
 * account key still derives a key that opens the MCP server's stores.
 *
 * It never locks the vault (only a login or an unlock counts as an attempt). A
 * successful move switches the MCP server's stores itself (/internal/rekey); the
 * sign-in that ran while the move was unfinished gave the MCP server no session
 * (it had no key to give), so once the move is done `onMoved` hands the session
 * over (retried every tick until it works).
 */

import type { Vault, McpRekeyClient } from './vault';

export const RETRY_FIRST_MS = 30_000;
export const RETRY_MAX_MS = 10 * 60_000;

export class RekeyRetrier {
  private failures = 0;
  private nextAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly vault: Vault,
    private readonly mcp: McpRekeyClient,
    private readonly now: () => number = Date.now,
    /** Called when a move has finished: give the MCP server the vault's session and key (read from the vault at that moment). */
    private readonly onMoved?: () => Promise<void>,
    /** Called when the vault was locked while that hand-over ran: the MCP server must not keep what it just got. */
    private readonly onLockedDuringHandOver?: () => Promise<void>,
  ) {}

  /** Only a flag: the key itself is never kept here, it is read from the vault when the hand-over runs. */
  private handOverPending = false;

  private async handOver(): Promise<void> {
    await this.onMoved?.();
    if (!this.vault.isUnlocked()) await this.onLockedDuringHandOver?.();
  }

  /** One look: if a move is pending and its time has come, try it. Returns true if it tried. */
  async tick(): Promise<boolean> {
    if (this.handOverPending && this.vault.isUnlocked()) {
      try { await this.handOver(); this.handOverPending = false; } catch { /* tried again on the next tick */ }
      return true;
    }
    if (!this.vault.isUnlocked()) this.handOverPending = false;
    if (!this.vault.isUnlocked() || !this.vault.hasPendingRekey()) { this.failures = 0; this.nextAt = 0; return false; }
    const t = this.now();
    if (t < this.nextAt) return false;
    const r = await this.vault.reconcileRekey(this.mcp, { countFailure: false });
    if (r.outcome === 'done') {
      this.failures = 0; this.nextAt = 0;
      if (this.onMoved) {
        try { await this.handOver(); } catch { this.handOverPending = true; }
      }
      return true;
    }
    this.failures++;
    this.nextAt = t + Math.min(RETRY_FIRST_MS * 2 ** (this.failures - 1), RETRY_MAX_MS);
    return true;
  }

  start(everyMs = 10_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch(() => {}); }, everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
