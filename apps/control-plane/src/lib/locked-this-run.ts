/**
 * Was the vault locked while this process ran (a Logout, an ended session, a mismatch)? The unlock page then says "the
 * gateway is locked", not "the computer restarted" (approved copy B3). A gateway that just started was locked by nobody.
 * Returns what /health adds: `{ lockedThisRun: true }` only while locked after such a lock, nothing otherwise, so an older
 * page reads the answer as before.
 */
import type { Vault } from './vault';

export function trackLockedThisRun(vault: Pick<Vault, 'onLocked' | 'isUnlocked'>): () => { lockedThisRun?: true } {
  let locked = false;
  vault.onLocked(() => { locked = true; });
  return () => (!vault.isUnlocked() && locked ? { lockedThisRun: true } : {});
}
