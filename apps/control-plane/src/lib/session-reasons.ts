/**
 * Why the MCP server holds no Authority Server session, as the control plane tells it (`/internal/clear-session`).
 * The MCP server turns the reason into the notice the AI reads (apps/mcp-server locked-notice.ts), so it must be true:
 *
 *  - `locked`: the vault was locked by the person (Logout), not by an ended session or a mismatch.
 *  - `reconnecting`: the vault is open and the gateway signs in again by its device key (after an unlock, after a
 *    dropped token, while the Authority Server cannot be reached).
 *  - `device-refused`: the vault is open, but the Authority Server refused this computer's sign-in for good (or the
 *    sign-in cannot work: the stored key or chain does not fit). Trying again by itself will not help.
 *  - the lock reasons the vault records (key / TLS mismatch, URL change, team), passed through.
 *  - none: the session ended (the MCP server's default, `expired`).
 */
import type { Vault } from './vault';

export type McpSessionReason = 'locked' | 'reconnecting' | 'device-refused' | 'as-key-mismatch' | 'as-tls-mismatch' | 'as-url-changed' | 'managed-wrong-team';

/** Sign-in failures that pass by themselves: the gateway keeps trying, so it is reconnecting. */
const TRANSIENT_SIGNIN = new Set(['as_unreachable', 'as_certificate', 'as_error', 'rate_limited', 'mcp_handoff_failed', 'rekey_incomplete']);

export function signInFailedReason(r: { code: string }): 'reconnecting' | 'device-refused' {
  return TRANSIENT_SIGNIN.has(r.code) ? 'reconnecting' : 'device-refused';
}

/** The reason for a device-session discard: reconnecting while the vault is open, otherwise what locked it. */
export function discardReason(vault: Pick<Vault, 'isUnlocked' | 'getLockedReason'>): McpSessionReason | undefined {
  if (vault.isUnlocked()) return 'reconnecting';
  const r = vault.getLockedReason();
  if (r === null) return 'locked'; // clearKey without a recorded reason: Logout
  if (r === 'as-key-mismatch' || r === 'as-tls-mismatch' || r === 'as-url-changed' || r === 'managed-wrong-team') return r;
  return undefined; // an ended session ('expired'), or a move to a new vault key that did not finish
}
