/**
 * The format number of every data file the gateway writes (V10), and the check that refuses a file this gateway does not
 * know. One list for the supervisor (server.js), the CLI, the control plane and the MCP server.
 *
 * The rule:
 *   - Every writer stamps its file with the number below (top-level key `version`; `v` for the files listed in V_KEY).
 *   - A reader that finds a JSON object with NO stamp reads it as that number: what 0.58.0 wrote, before the stamp.
 *   - The same number is read. ANY other stamp (higher, lower, 0, a string) is refused: DataFileFormatError. The reader
 *     must not turn it into "empty" or "start fresh", so nothing is overwritten, set aside or deleted.
 *   - A file that is not valid JSON, or is not an object (an array, null, a number), is not judged here: the reader's own
 *     handling of a broken file applies. Two files are arrays or maps on purpose and are NOT stamped (going back to
 *     0.58.0 would misread them): `committed-mandate-tickets.json` (an array: format 1) and `ai-prompts.json` (a map of
 *     prompt texts). A future format of these must be an object with a stamp, which this gateway refuses.
 *   - A file name this list does not have (one a newer gateway added) is not this gateway's data: it is ignored.
 *
 * No migration yet: the first format change adds one (1.1), raises the number and migrates N-1 before the check.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/** File name → format number this gateway reads and writes. */
export const DATA_FILE_FORMATS = Object.freeze({
  // Sealed with the vault key (the stamp is outside the seal).
  'vault.enc.json': 1,
  'services.enc.json': 1,
  'shown-snapshots.enc.json': 1,
  'approved-intents.enc.json': 1,
  'gates.enc.json': 1,
  'denials.enc.json': 1,
  'execution-log.enc.json': 1,
  'execution-results.enc.json': 1,
  'outcome-outbox.enc.json': 1,
  'receipt-archive.enc.json': 1,
  'change-ledger.enc.json': 1,
  'report.enc.json': 1,
  'approved-args.enc.json': 1,
  // The same stores before the vault is unlocked for the first time.
  'gates.json': 1,
  'denials.json': 1,
  'execution-log.json': 1,
  'execution-results.json': 1,
  'outcome-outbox.json': 1,
  'receipt-archive.json': 1,
  'change-ledger.json': 1,
  'report.json': 1,
  // Plain.
  'execution-journal.json': 1,
  'replaced-mandates.json': 1,
  'proposal-submissions.json': 1,
  'preview-log.json': 1,
  'integrations.json': 1,
  'config.json': 1,
  'as-pairing.json': 1,
  'mcp-as-pairing.json': 1,
  'settings.json': 1,
  'tickets-seen.json': 1,
  'blocked-seen.json': 1,
  'report-seen.json': 1,
  'archived-mandates.json': 1,
  'agent-contact.json': 1,
  'executor.lock': 1,
  'reset-pending.json': 1,
  'first-start-claimed.json': 1,
  'committed-mandate-tickets.json': 1,
  'ai-prompts.json': 1,
  // Outside the data folder: the connector folder's pointer and the saved install settings.
  'current-tree.json': 1,
  'gateway.json': 1,
});

/** Files whose stamp is `v`, not `version` (they had it before V10). */
const V_KEY = new Set(['first-start-claimed.json']);

/** The stamp's key for a file name. */
export function formatKey(name) {
  return V_KEY.has(name) ? 'v' : 'version';
}

export class DataFileFormatError extends Error {
  /** @param {string} path @param {unknown} found @param {number} supported */
  constructor(path, found, supported) {
    super(dataFileFormatLine(path, found, supported));
    this.name = 'DataFileFormatError';
    this.path = path;
    this.found = found;
    this.supported = supported;
  }
}

/** For someone who went back on purpose (approved 2026-12-29, text round item 42, open question B). */
const WENT_BACK = ' If you went back on purpose, ask IT: the data stays as it is until a newer gateway opens it.';

/** The line the person reads (approved 2026-12-29, text round items 42.1 A and 42.2 A, plus the open question's B). */
export function dataFileFormatLine(path, found, supported) {
  const newer = typeof found === 'number' && Number.isInteger(found) && found > supported;
  return newer
    ? `${path} was saved by a newer version of the Suveren gateway (data format ${found}; this version reads format ${supported}). `
      + 'This version does not open it, so nothing in it is changed. Update the gateway to the newest version.' + WENT_BACK
    : `${path} has a data format this version of the Suveren gateway does not know (${JSON.stringify(found)}; it reads format ${supported}). `
      + 'This version does not open it, so nothing in it is changed. Update the gateway to the newest version.' + WENT_BACK;
}

/**
 * Refuse `parsed` (the JSON read from `path`) when its stamp is not this gateway's. Returns nothing; throws
 * DataFileFormatError. The file is named by its last path part, or by `name` where its path may differ (the install
 * settings file, which a test or IT may place under another name).
 */
export function checkDataFormat(path, parsed, name = basename(path)) {
  const supported = DATA_FILE_FORMATS[name];
  if (supported === undefined) throw new Error(`${name} is not in the data-format list (bundle/lib/data-format.mjs)`);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const key = formatKey(name);
  if (!Object.prototype.hasOwnProperty.call(parsed, key)) return;
  const found = parsed[key];
  if (found === supported) return;
  throw new DataFileFormatError(path, found, supported);
}



/** True for the refusal (so a reader's "broken file → start fresh" catch can let it through). */
export function isDataFileFormatError(err) {
  return err instanceof DataFileFormatError || (!!err && typeof err === 'object' && err.name === 'DataFileFormatError');
}

/**
 * The start check: every listed file in `dataDir` (and `extraPaths`, e.g. the connector folder's pointer) that this
 * gateway does not know. A file that cannot be read or parsed is left to its reader. Returns the refusals, never throws.
 */
export function checkDataDir(dataDir, extraPaths = []) {
  const refused = [];
  const paths = [
    ...Object.keys(DATA_FILE_FORMATS).filter((n) => n !== 'current-tree.json' && n !== 'gateway.json').map((n) => join(dataDir, n)),
    ...extraPaths,
  ];
  for (const path of paths) {
    let parsed;
    try {
      if (!existsSync(path)) continue;
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch { continue; }
    try { checkDataFormat(path, parsed); } catch (err) {
      if (isDataFileFormatError(err)) refused.push(err);
      else throw err;
    }
  }
  return refused;
}
