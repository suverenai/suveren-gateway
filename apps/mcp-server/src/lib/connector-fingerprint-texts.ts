/**
 * Every line a person (IT, or the owner reading the connectors page) can read about program fingerprints and the
 * shipped-file check; nothing else in the code builds these sentences. The owner's decided wording (text round 0.57,
 * 2026-12-18), except the lines marked DRAFT, which the owner still decides.
 * (One more DRAFT line sits in policy.ts and its mirrors, which cannot import from here: the "is ignored. Only
 * machine-wide policy ..." line. The parse errors of parseConnectorFingerprints there are decided.)
 */

/** The limit. Used in the module header of company-connectors.ts and the IT guide. */
export const LIMIT_TEXT =
  'The fingerprint changes when a file or link in the connector\'s folder is edited, added, removed or renamed. ' +
  'It leaves out three system files (.DS_Store, Thumbs.db, desktop.ini), file modes and empty folders. ' +
  'It does not stop someone who can also change IT\'s recorded value. ' +
  'It does not cover the program that runs the script, the gateway itself, or libraries loaded from outside the folder.';

export const HOME_FOLDER_RULE =
  'A company connector must not write to the home folder; use HAP_DATA_DIR for what it keeps.';

export const NO_FINGERPRINT_RECORDED = (id: string): string =>
  `IT's policy records no fingerprint for ${id}. Run check-manifest and record it.`;

export const FINGERPRINT_DIFFERS = (): string =>
  'its files are not the ones IT recorded. Run check-manifest; if the change is intended, record the new value.';

export const FINGERPRINT_POLICY_UNUSABLE = (why: string): string =>
  `IT's ConnectorFingerprints setting cannot be used (${why}). Every company connector stays refused until it is corrected.`;

export const FINGERPRINT_NAME_NOT_AN_ID =
  'the folder name is not a connector id (2 to 40 lowercase letters, digits or dashes, starting with a letter), so it is left out of the value. Rename the folder';

export const FINGERPRINT_CANNOT_BE_MADE = (why: string): string =>
  `the program's fingerprint cannot be made: ${why}`;

export const PROGRAM_CHANGED_SINCE_START = (id: string): string =>
  `${id} was not started: its program changed since the gateway started. Restart the gateway after IT has checked it`;

export const NODE_MODULES_ON_PATH = (dir: string): string =>
  `there is a "node_modules" folder at "${dir}". Node would load code from it for a connector, and the fingerprint does not cover it. Remove it, or move the connectors folder to a path that has none above it (C:\\Program Files\\Suveren\\connectors and /opt/suveren/connectors have none)`;

/** check-manifest, after an ok line. */
export const STATUS_MATCHES = "matches IT's policy";
export const STATUS_DIFFERS = "differs from IT's policy";
export const STATUS_NOT_RECORDED = "not recorded in IT's policy";
export const STATUS_NO_POLICY = "no ConnectorFingerprints in IT's policy to compare with";

/** The shipped connectors' own files (shipped-files.ts). DRAFT. */
export const SHIPPED_LIST_MISSING = (why: string): string =>
  `this gateway cannot check the connector's files (${why})`;
export const SHIPPED_FILE_DIFFERS = (pkg: string, file: string): string =>
  `${pkg} has a file that is not the one shipped with this gateway (${file}). Ask IT to check the connector files (reinstalling the gateway does not necessarily replace them)`;
export const SHIPPED_FILE_EXTRA = (pkg: string, file: string): string =>
  `${pkg} has a file the shipped list does not name (${file}). Ask IT to check the connector files (reinstalling the gateway does not necessarily replace them)`;
export const SHIPPED_FILE_MISSING = (pkg: string, file: string): string =>
  `${pkg} is missing a file the shipped list names (${file}). Ask IT to check the connector files (reinstalling the gateway does not necessarily replace them)`;
export const SHIPPED_VERSION = (pkg: string, installed: string, shipped: string): string =>
  `${pkg} is version ${installed}, and this gateway ships ${shipped}. Ask IT to check the connector files (reinstalling the gateway does not necessarily replace them)`;
export const SHIPPED_LINK = (path: string): string =>
  `"${path}" is a link. Node would load the connector's libraries from beside the link's target. Ask IT to check the connector files (reinstalling the gateway does not necessarily replace them)`;
export const SHIPPED_ABOVE = (path: string): string =>
  `"${path}" exists, and Node looks in it for libraries a connector does not bring. Remove it, or ask IT`;
