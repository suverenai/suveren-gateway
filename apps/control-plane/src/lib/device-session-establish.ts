/**
 * What a device sign-in does once the Authority Server has opened a session
 * (device-keys step 6): the same hand-over routes/auth.ts makes after an
 * account-key login, minus everything that belongs to the account key.
 *
 * First sign-in of an unlock:
 *   - the bearer token becomes the vault's Authority Server credential
 *     (`vault.setSpCookie`, read through lib/as-credential.ts),
 *   - the person is recorded. The token's end is NOT recorded as the session end: the
 *     expiry scheduler would lock the gateway at it, and a token ending (an outage, a
 *     sleep) must only trigger a new sign-in (lib/device-signin.ts), never a lock,
 *   - a move to a fresh vault key that did not finish is completed first,
 *   - the MCP server gets the token and the vault key it can read its stores with,
 *   - in the background: connector replacements, credentials, pending connectors,
 *     gate re-sync (as after a login).
 * A renewal swaps the token, here and in the MCP server, and hands the MCP server the vault key again (when no move to a
 * fresh key is unfinished): an MCP server that restarted on its own lost the key it held, and without it every store it
 * reads answers "Vault locked" while the page shows the gateway open (row 34). Giving it the same key again changes nothing.
 *
 * A gateway locked to one team by IT policy (`Team`) checks, before anything is stored, that this account's active
 * team is that one: the same strict check as the account-key sign-in (routes/auth.ts). A wrong team locks the gateway
 * (the same lock the periodic check uses); a check that cannot be made refuses the sign-in (fail closed).
 *
 * Not done here, on purpose: registering the reading key through the legacy
 * `/api/users/me/pubkey`. An account on device keys carries its reading key in the
 * chain (`device.read_pub`); an account is either on today's mechanism or on device
 * keys, never both (plan 9.2).
 */

import type { Vault, McpRekeyClient } from './vault';
import type { DeviceSession } from './device-signin';
import { bearerCredential } from './as-credential';
import { handOffToMcp } from './mcp-handoff';

export interface EstablishDeps {
  vault: Vault;
  /** The MCP server's rekey client; undefined where there is none. */
  mcpRekey?: McpRekeyClient;
  /** mcp-bridge `configure`. */
  configure: (credential: string, vaultKeyHex?: string) => Promise<void>;
  /** Re-arm the expiry scheduler against the new session end. */
  onSessionEstablished?: () => void;
  /** The background work after a login. Errors are the sweep's own to log. */
  sweep?: () => Promise<void>;
  log?: (m: string) => void;
  /** Test seam: waits between handoff retries (lib/mcp-handoff.ts). */
  handoffDelaysMs?: number[];
  /** A managed gateway (IT policy `Team`): only this team's account may sign in. Unset: not managed. */
  managedTeam?: {
    teamId: string;
    /** The account's ACTIVE team id (null: Personal) for this credential; throws when it cannot be read (lib/managed-team.ts). */
    activeTeam: (credential: string) => Promise<string | null>;
    /** The wrong-team lock (lib/session-lock.ts). */
    lock: (team: string) => void;
  };
}

export function createEstablish(d: EstablishDeps): (s: DeviceSession, first: boolean) => Promise<void> {
  const log = d.log ?? (m => console.error(m));
  return async (session, first) => {
    const { vault } = d;
    // The vault may have locked while the Authority Server answered: nothing is handed over then.
    if (!vault.isUnlocked()) throw new Error('locked');
    const credential = bearerCredential(session.token);

    // A managed gateway: the first session of an unlock (a Connect, an unlock after a restart) is checked before it is kept.
    // A renewal is the same account; the periodic check (lib/managed-team.ts) watches that one.
    if (first && d.managedTeam) {
      let team: string | null;
      try {
        team = await d.managedTeam.activeTeam(credential);
      } catch (err) {
        log(`[Control Plane] Managed gateway: could not confirm the team, sign-in refused: ${err instanceof Error ? err.message : 'error'}`);
        throw new Error('managed_team_unchecked');
      }
      if (team !== d.managedTeam.teamId) {
        d.managedTeam.lock(d.managedTeam.teamId);
        throw new Error('managed_wrong_team');
      }
      if (!vault.isUnlocked()) throw new Error('locked');
    }

    if (!first) {
      // The MCP server gets the new token first; the vault keeps the one it holds until that worked, so a failed
      // renewal never leaves a token in the vault that the caller then ends. Retried on a closed connection.
      // The key goes along unless a move to a fresh key is unfinished: then which key fits its stores is the move's to decide.
      const keyHex = vault.hasPendingRekey() ? undefined : vault.getVaultKeyHex();
      const handed = await handOffToMcp(d.configure, credential, keyHex, { delaysMs: d.handoffDelaysMs });
      if (!handed.ok) {
        log(`[Control Plane] Could not give the renewed session to the MCP server: ${handed.error instanceof Error ? handed.error.message : 'error'}`);
        throw new Error('mcp_handoff_failed');
      }
      // A move to a fresh key that finished while this was on its way: the MCP server must hold the new key, not the one sent.
      if (keyHex && vault.isUnlocked() && !vault.hasPendingRekey() && vault.getVaultKeyHex() !== keyHex) {
        const again = await handOffToMcp(d.configure, credential, vault.getVaultKeyHex(), { delaysMs: d.handoffDelaysMs });
        if (!again.ok) throw new Error('mcp_handoff_failed');
      }
      vault.setSpCookie(credential);
      // The token's end must never lock the vault: it only means "sign in again" (lib/device-signin.ts).
      vault.setSessionExpiresAt(null);
      d.onSessionEstablished?.();
      return;
    }

    let mcpKeyHex: string | null = vault.getVaultKeyHex();
    if (vault.hasPendingRekey()) {
      // The gateway's own sign-in retries must not count toward the lock (vault.reconcileRekey): only a person's login or unlock does.
      const moved = await vault.reconcileRekey(d.mcpRekey, { countFailure: false });
      if (moved.outcome === 'locked') throw new Error('rekey_incomplete');
      mcpKeyHex = moved.mcpKeyHex;
    }
    if (!vault.isUnlocked()) throw new Error('locked'); // locked while the MCP server was moved
    // No key for the MCP server: the move to a fresh vault key is unfinished and its stores fit neither key. It could
    // not be given a session, so this sign-in does not succeed (nothing is kept; the caller ends the server session
    // and tries again by itself, as "reconnecting", until the move is finished).
    if (!mcpKeyHex) throw new Error('rekey_incomplete');
    vault.setSpCookie(credential);
    vault.setSessionExpiresAt(null);
    vault.setSessionUser({ id: session.user.id, did: session.user.did });
    d.onSessionEstablished?.();
    {
      const handed = await handOffToMcp(d.configure, credential, mcpKeyHex, { delaysMs: d.handoffDelaysMs });
      if (!handed.ok) {
        // The MCP server did not get the session: do not keep a half-open sign-in (the caller ends the AS session).
        log(`[Control Plane] Failed to configure MCP: ${handed.error instanceof Error ? handed.error.message : 'error'}`);
        vault.clearSpCookie();
        vault.setSessionUser(null);
        throw new Error('mcp_handoff_failed');
      }
    }
    if (d.sweep) void d.sweep().catch(() => { /* logged by the sweep */ });
  };
}
