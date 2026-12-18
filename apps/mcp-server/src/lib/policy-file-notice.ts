/**
 * What the MCP server tells the control plane (in its /internal/manifests answer) about IT's policy file when the file did not
 * count as IT's AND held ConnectorsDir or ConnectorFingerprints, which this gateway therefore did not use. The connectors page
 * shows exactly this and reads nothing itself: the page says what the MCP server, which loads the connectors, actually did.
 * `reason` is the reader's own text, shown to IT.
 */
import { readPolicy } from './policy';

export interface PolicyFileNotice { reason: string; ignoredKeys: string[]; path: string }

/** The notice, or undefined when there is nothing to say (trusted file, no connector keys in it, no policy file, or the policy cannot be read). */
export function policyFileNotice(read: () => ReturnType<typeof readPolicy> = readPolicy): PolicyFileNotice | undefined {
  let resolved: ReturnType<typeof readPolicy>;
  try { resolved = read(); } catch { return undefined; }
  if (!resolved.policyFileUntrusted || !resolved.policyFileIgnoredKeys?.length || !resolved.policyFileUntrustedPath) return undefined;
  return { reason: resolved.policyFileUntrusted, ignoredKeys: [...resolved.policyFileIgnoredKeys], path: resolved.policyFileUntrustedPath };
}
