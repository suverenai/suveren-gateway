/**
 * One-time step for gateways set up before there was no default Authority Server (decided 2026-12-11).
 *
 * Until then a gateway that was told no address used https://www.suveren.ai without saving it anywhere. Now an
 * unset address means "unconfigured", so such a gateway would lose its server on the update: the control plane
 * would see its pairing's address differ from "none" and the person would have to sign in again. This step saves
 * the address the gateway already used into config.json, ONCE, before the control plane and the MCP server start:
 *
 *   - only when nothing else names a server: no IT policy AsUrl, no SUVEREN_AS_URL, no installer setting, and
 *     config.json has no asUrl;
 *   - never when config.json exists but cannot be read as a JSON object (it is left exactly as it is, and the
 *     gateway refuses it with its own message, as before);
 *   - the address is the pairing's EXACT stored string (as-pairing.json, else mcp-as-pairing.json), so the
 *     control plane's and the MCP server's "Authority Server changed" checks never fire and nothing is cleared;
 *   - only a vault file and no pairing: the gateway was set up against the old default, so that is the one case
 *     that writes it (PREVIOUS_DEFAULT_AS_URL; the only place the address is written in runtime code);
 *   - a fresh install (none of these files) stays unconfigured.
 *
 * Pure file work: no network, nothing logged here (the caller logs the one line).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateAsUrl, writeConfig } from './config.mjs';
import { readPolicy } from './policy.mjs';
import { checkDataFormat, isDataFileFormatError } from './data-format.mjs';

/** The address an unconfigured gateway used before 2026-12-11. Used ONLY to keep an existing install working. */
export const PREVIOUS_DEFAULT_AS_URL = 'https://www.suveren.ai';

/** The `asUrl` string stored in a JSON file, when it is a usable address; otherwise undefined. */
function storedAsUrl(path) {
  if (!existsSync(path)) return undefined;
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    checkDataFormat(path, data);
    const url = data && typeof data === 'object' ? data.asUrl : undefined;
    if (typeof url !== 'string' || url === '') return undefined;
    return validateAsUrl(url).ok ? url : undefined;
  } catch (err) {
    if (isDataFileFormatError(err)) throw err;
    return undefined;
  }
}

/**
 * Save the Authority Server this gateway already used, when that is needed (see the module comment).
 *
 * Returns `{ kept: url, from }` when it wrote config.json (`from`: 'as-pairing' | 'mcp-as-pairing' | 'vault'),
 * otherwise `{ skipped }` saying why nothing was written: 'policy' | 'env' | 'install' | 'saved' |
 * 'config-unreadable' | 'fresh'.
 */
export function keepUsedAuthorityServer(dataDir, { env = process.env, installAsUrl } = {}) {
  try {
    if (readPolicy().policy.asUrl) return { skipped: 'policy' };
  } catch {
    // A broken policy stops the gateway elsewhere, loudly. Never write a server next to it.
    return { skipped: 'policy' };
  }
  if (env.SUVEREN_AS_URL) return { skipped: 'env' };
  if (installAsUrl) return { skipped: 'install' };

  const configPath = join(dataDir, 'config.json');
  if (existsSync(configPath)) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(configPath, 'utf8'));
    } catch {
      return { skipped: 'config-unreadable' };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { skipped: 'config-unreadable' };
    checkDataFormat(configPath, raw);
    if (typeof raw.asUrl === 'string' && raw.asUrl !== '') return { skipped: 'saved' };
  }

  const fromPairing = storedAsUrl(join(dataDir, 'as-pairing.json'));
  if (fromPairing) {
    writeConfig(dataDir, { asUrl: fromPairing });
    return { kept: fromPairing, from: 'as-pairing' };
  }
  const fromMcp = storedAsUrl(join(dataDir, 'mcp-as-pairing.json'));
  if (fromMcp) {
    writeConfig(dataDir, { asUrl: fromMcp });
    return { kept: fromMcp, from: 'mcp-as-pairing' };
  }
  if (existsSync(join(dataDir, 'vault.enc.json'))) {
    writeConfig(dataDir, { asUrl: PREVIOUS_DEFAULT_AS_URL });
    return { kept: PREVIOUS_DEFAULT_AS_URL, from: 'vault' };
  }
  return { skipped: 'fresh' };
}

/** The one log line (approved wording, 2026-12-11). */
export function keptAuthorityServerLine(url) {
  return `Kept Authority Server ${url}, which this gateway already used.`;
}
