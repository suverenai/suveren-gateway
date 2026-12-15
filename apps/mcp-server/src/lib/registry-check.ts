/**
 * What may start: only a connector this build ships a manifest for (or one the company's IT put in its own folder, see
 * company-connectors.ts: its manifest is then registered like a shipped one), run exactly as the manifest says.
 *
 * `integrations.json` sits in the person's data folder, where anything running as that person can edit it. It
 * names the command and arguments the gateway spawns, so an edited file would be code execution under the
 * gateway's name. At every start the file is therefore checked against the shipped manifests:
 *
 *  - an entry the manifests do not know is NOT started (nothing vouches for what it runs);
 *  - an entry whose command, arguments, environment, package or credential mapping differ from its manifest is
 *    put back to the manifest's values, and the difference is said in the log.
 *
 * What a person chose (enabled, local read window) is kept. A test or development stack that must run its own
 * connector sets SUVEREN_ALLOW_CUSTOM_CONNECTORS=1; the installed gateway never does.
 */
import type { IntegrationConfig } from './integration-registry';
import type { IntegrationManifest } from './manifest-loader';
import { configFromManifest } from './connector-replacement';
import { readPolicy } from './policy';

/** Whether IT has set any policy this reader knows (same rule as bundle/server.js's IT_POLICY_SET). */
export function underItPolicy(): boolean {
  return readPolicy().locked.size > 0;
}

/** The fields of an entry that decide what is spawned and with which secrets. */
const CHECKED_FIELDS = ['command', 'args', 'env', 'envKeys', 'optionalEnvKeys', 'npmPackage', 'profile'] as const;

export function customConnectorsAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  // Where IT has set a policy the environment does not decide this (also when the MCP server is started on its own).
  if (underItPolicy()) return false;
  return env.SUVEREN_ALLOW_CUSTOM_CONNECTORS === '1';
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export interface RegistryCheckResult {
  /** Entries the manifests do not know: not started. */
  unshipped: string[];
  /** Entries put back to their manifest, with the fields that differed. */
  restored: Array<{ id: string; fields: string[] }>;
}

/**
 * Compare every entry with its shipped manifest. `restore` is called with the corrected values for an entry that
 * differed (the caller persists them). Pure: it reads, it does not write.
 */
export function checkRegistryAgainstManifests(
  entries: readonly IntegrationConfig[],
  manifestOf: (id: string) => IntegrationManifest | undefined,
  restore: (id: string, values: Partial<IntegrationConfig>) => void,
  allowCustom: boolean = customConnectorsAllowed(),
): RegistryCheckResult {
  const out: RegistryCheckResult = { unshipped: [], restored: [] };
  for (const entry of entries) {
    const manifest = manifestOf(entry.id);
    if (!manifest) {
      if (!allowCustom) out.unshipped.push(entry.id);
      continue;
    }
    if (allowCustom) continue;
    const shipped = configFromManifest(manifest) as unknown as Record<string, unknown>;
    const have = entry as unknown as Record<string, unknown>;
    const fields = CHECKED_FIELDS.filter((f) => !same(have[f], shipped[f]));
    if (fields.length === 0) continue;
    const values: Record<string, unknown> = {};
    for (const f of fields) values[f] = shipped[f];
    restore(entry.id, values as Partial<IntegrationConfig>);
    out.restored.push({ id: entry.id, fields: [...fields] });
  }
  return out;
}

/** The entry `/internal/add-integration` stores: the manifest's, with only the person's own choices from the request. */
export function entryFromRequest(
  body: Partial<IntegrationConfig> & { id?: unknown },
  manifestOf: (id: string) => IntegrationManifest | undefined,
): { ok: true; config: IntegrationConfig } | { ok: false; error: string } {
  if (typeof body.id !== 'string' || !body.id) return { ok: false, error: 'Missing required field: id' };
  const manifest = manifestOf(body.id);
  if (!manifest) return { ok: false, error: `"${body.id}" is not a connector this gateway ships` };
  const readAgeDays = typeof body.readAgeDays === 'number' && Number.isFinite(body.readAgeDays) && body.readAgeDays >= 0 ? body.readAgeDays : undefined;
  const config = configFromManifest(manifest, { readAgeDays });
  return { ok: true, config: { ...config, enabled: body.enabled !== false } };
}
