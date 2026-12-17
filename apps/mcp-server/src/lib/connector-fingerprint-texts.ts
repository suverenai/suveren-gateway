/**
 * DRAFT: every line a person (IT, or the owner reading the connectors page) can read about program fingerprints and
 * the shipped-file check. The owner decides the wording in one round; nothing else in the code builds these sentences.
 * (Two more DRAFT lines sit in policy.ts and its mirrors, which cannot import from here: the "is ignored. Only
 * machine-wide policy ..." line and the parse errors of parseConnectorFingerprints.)
 */

/** The limit, in one sentence. Used in the module header of company-connectors.ts and the IT guide. */
export const LIMIT_TEXT =
  'The fingerprint detects drift, not an attacker: it shows that the files in the connector\'s folder are the ones IT recorded. ' +
  'It does not cover the program that runs the script, the gateway itself, or libraries a program loads from outside its folder.';

/** The home-folder rule for company connectors (also in docs/connector-fingerprints.md). */
export const HOME_FOLDER_RULE =
  'A company connector must not write to the home folder; use HAP_DATA_DIR for what it keeps.';

export const NO_FINGERPRINT_RECORDED = (id: string): string =>
  `IT's policy records no fingerprint for ${id}. Run check-manifest and record it.`;

export const FINGERPRINT_DIFFERS = (): string =>
  'the program in this folder is not the one IT recorded: its fingerprint differs from the one in IT\'s policy. Run check-manifest, and record the new value if the change is intended.';

export const FINGERPRINT_POLICY_UNUSABLE = (why: string): string =>
  `IT's ConnectorFingerprints setting cannot be used (${why}). Every company connector stays refused until it is corrected.`;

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
