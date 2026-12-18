/**
 * The sign-in handoff: the control plane gives the new AS session to its MCP server
 * (POST /internal/configure). If that does not arrive, every later gated call fails
 * (401, then 500) while the page says "signed in" — so the sign-in must not report
 * success. A reset or closed connection (an idle keep-alive socket reused) is retried a
 * few times (the call is safe to repeat: it sets the same session again); an answer
 * from the MCP server is never retried.
 */
import { withTransientRetry } from './transient-retry';

/** Shown on the sign-in page when the handoff failed (the device sign-in shows the same words: apps/ui device-texts.ts `signinUnfinished`). */
export const MCP_HANDOFF_FAILED_MESSAGE = 'Signing in did not finish. Try again in a moment.';

/** Delays before retry 1..3: 3 s of waiting; with the 5 s timeout of each try the worst case is about 23 s. */
export const MCP_HANDOFF_DELAYS_MS = [250, 750, 2_000];

export type McpHandoffResult = { ok: true } | { ok: false; error: unknown };

export async function handOffToMcp(
  configure: (sessionCookie: string, vaultKeyHex?: string) => Promise<void>,
  sessionCookie: string,
  vaultKeyHex: string | undefined,
  o: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<McpHandoffResult> {
  try {
    await withTransientRetry(() => configure(sessionCookie, vaultKeyHex), {
      delaysMs: o.delaysMs ?? MCP_HANDOFF_DELAYS_MS,
      sleep: o.sleep,
      onRetry: (attempt, err) => console.error(`[Control Plane] MCP handoff retry ${attempt}:`, err instanceof Error ? err.message : err),
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}
