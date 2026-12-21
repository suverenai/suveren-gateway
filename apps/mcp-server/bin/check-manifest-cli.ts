/**
 * `suveren-gateway check-manifest <file|folder>` — the start-up check for a company connector, run by hand.
 *
 * The same code as the gateway's start-up load (src/lib/company-connectors.ts): the same refusals, the same words.
 * IT runs it before a rollout and before a gateway update; the person who writes a manifest runs it to be told what to fix.
 *
 *   check-manifest <folder with manifest.json>     one connector
 *   check-manifest <file named manifest.json>      the same
 *   check-manifest <folder of connector folders>   a whole ConnectorsDir
 *   check-manifest                                 the folder the IT policy names
 *
 * Exit code 0: everything checked would load. 1: something would be refused. 2: it could not run.
 * Built as its own tsup entry (package.json `build`), like report-verify-cli.ts.
 */
import { existsSync, readdirSync, statSync, lstatSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadProfiles } from '../src/lib/profile-loader';
import { declaredManifestVersion, getAllManifests, loadManifests } from '../src/lib/manifest-loader';
import { checkCompanyConnector, isWritableReason, loadCompanyConnectorsFrom, rootFolderReason, trustNote, type CompanyLoadResult } from '../src/lib/company-connectors';
import { judgePolicyFileByAccessList, readPolicy, type ConnectorFingerprintsPolicy } from '../src/lib/policy';
import { fingerprintFolder, policyValueFor } from '../src/lib/program-fingerprint';
import * as T from '../src/lib/connector-fingerprint-texts';

export interface CheckManifestOptions {
  /** The gateway's own profiles and manifests, so the checks have what the running gateway has. */
  profilesDir?: string;
  manifestsDir?: string;
  out?: (line: string) => void;
}

/** The last line IT reads when --as-it / --fingerprints stop on IT's policy file (exit 2). Owner-approved wording. */
export const STOPPED_UNSAFE_POLICY = "Stopped: IT's policy file is not safe. Fix it, then run this command again.";

const HELP = `Usage: suveren-gateway check-manifest [--as-it | --manifest-only | --fingerprints] [<file|folder>]

Runs the checks the gateway runs at start on a company connector, and says what it would refuse. A connector that would
load is listed with its manifestVersion.

  <folder>   a connector folder (has manifest.json), or a folder of connector folders (your ConnectorsDir)
  <file>     a manifest.json
  (nothing)  the folder your IT policy names as ConnectorsDir
  --manifest-only   only the manifest and the program are checked, not who owns or can change the folder (while you write it:
             your own folder is never the system's)
  --fingerprints   print only the ready-made ConnectorFingerprints policy value for the folder (one program fingerprint per
             connector folder), to put into IT's policy. Every connector listed is covered; none is checked
  --as-it    you run this as IT, an administrator who may change the folder where the gateway's user may not

The folder checks (the system owns the folder, every folder above it and every file, and the user running this command
cannot change any of it) are made as the user running this command. Run it as the user the gateway runs as: a folder
that user can change is REFUSED, as the gateway would refuse it. Who owns the folder is the same for everyone and is
always checked. With --as-it a folder you can write to but the gateway's user cannot is only printed as a note, so the
result then says nothing about whether the gateway's user can write. --as-it also checks that only administrators can change
IT's policy file. If anyone else can, it says so and stops.

Where this computer's IT policy names a ConnectorsDir or ConnectorFingerprints, the program fingerprint of each connector is
compared with IT's recorded value, and a connector with no value or a different one is REFUSED, as the gateway would refuse it.
Without that policy (or with --manifest-only) the fingerprint is only printed.

Exit code: 0 everything would load, 1 something would be refused, 2 it could not run.`;

function silently<T>(fn: () => T): T {
  const original = console.error;
  console.error = () => {};
  try { return fn(); } finally { console.error = original; }
}

async function silentlyAsync<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = original; }
}

export async function runCheckManifestCli(args: string[], opts: CheckManifestOptions = {}): Promise<number> {
  const out = opts.out ?? ((l: string) => console.log(l));
  if (args.includes('--help') || args.includes('-h')) { out(HELP); return 0; }
  const asIt = args.includes('--as-it');
  const manifestOnly = args.includes('--manifest-only');
  const printFingerprints = args.includes('--fingerprints');
  const positional = args.filter((a) => !a.startsWith('-'));
  if (positional.length > 1 || args.length !== positional.length + (asIt ? 1 : 0) + (manifestOnly ? 1 : 0) + (printFingerprints ? 1 : 0) || (printFingerprints && (asIt || manifestOnly))) { out(HELP); return 2; }
  // IT runs --as-it and --fingerprints as an administrator, who can write IT's policy file: on Windows the file is then judged by
  // its access list, not by write attempts (see judgePolicyFileByAccessList). Only for this run: the policy is read again afterwards.
  judgePolicyFileByAccessList(asIt || printFingerprints);
  try {
    // IT's two commands stop (exit 2) when IT's policy file does not count as IT's, also with a folder given: the policy reader has
    // said why on stderr (the WARNING). Never "ok" against a policy whose ConnectorsDir and ConnectorFingerprints were dropped.
    // A policy that cannot be read at all stops them too (a person who can change the file can also make it unreadable).
    if (asIt || printFingerprints) {
      let untrusted: boolean;
      try { untrusted = readPolicy().policyFileUntrusted !== undefined; } catch (e) { out(`The IT policy cannot be read: ${(e as Error).message}`); out(STOPPED_UNSAFE_POLICY); return 2; }
      if (untrusted) { out(STOPPED_UNSAFE_POLICY); return 2; }
    }
    return await checkManifest(positional, asIt, manifestOnly, printFingerprints, opts, out);
  }
  finally { judgePolicyFileByAccessList(false); }
}

async function checkManifest(positional: string[], asIt: boolean, manifestOnly: boolean, printFingerprints: boolean, opts: CheckManifestOptions, out: (l: string) => void): Promise<number> {
  let target = positional[0];
  if (!target) {
    try { target = readPolicy().policy.connectorsDir ?? ''; } catch (e) { out(`The IT policy cannot be read: ${(e as Error).message}`); return 2; }
    if (!target) { out('No folder given, and no IT policy names a ConnectorsDir.\n'); out(HELP); return 2; }
  }
  const path = resolve(target);
  if (!existsSync(path)) { out(`Not found: ${path}`); return 2; }

  if (printFingerprints) return printFingerprintValue(path, out);

  silently(() => {
    loadProfiles(opts.profilesDir);
    loadManifests(opts.manifestsDir);
  });
  const bundledIds = new Set(getAllManifests().map((m) => m.id));

  // Where this computer has IT's policy for company connectors, the fingerprint is checked the way the gateway checks it.
  let fingerprintPolicy: ConnectorFingerprintsPolicy | undefined;
  let managed = false;
  try {
    const it = readPolicy();
    managed = it.locked.has('connectorsDir') || it.locked.has('connectorFingerprints');
    fingerprintPolicy = it.policy.connectorFingerprints ?? (managed ? { ok: true, byId: new Map() } : undefined);
  } catch { /* the policy cannot be read: the fingerprint is only printed */ }
  const enforceFingerprint = managed && !manifestOnly;
  const fp = { fingerprintPolicy, enforceFingerprint };

  let result: CompanyLoadResult;
  if (statSync(path).isFile()) {
    if (basename(path) !== 'manifest.json') { out(`A manifest file must be called manifest.json: ${path}`); return 2; }
    result = await oneConnector(dirname(path), bundledIds, asIt, manifestOnly, fp);
  } else if (existsSync(join(path, 'manifest.json'))) {
    result = await oneConnector(path, bundledIds, asIt, manifestOnly, fp);
  } else {
    result = await silentlyAsync(() => loadCompanyConnectorsFrom(path, { register: false, enforceTrust: !manifestOnly, writableIsNote: asIt, noteWhy: manifestOnly ? '--manifest-only' : '--as-it', bundledIds, ...fp }));
  }

  if (result.folderReason) out(`REFUSED  ${result.dir}\n         ${result.folderReason}`);
  for (const id of result.loaded) {
    const f = result.fingerprints?.[id];
    const status = result.fingerprintStatus?.[id];
    const text = status === 'matches' ? T.STATUS_MATCHES : status === 'differs' ? T.STATUS_DIFFERS : status === 'not recorded' ? T.STATUS_NOT_RECORDED : T.STATUS_NO_POLICY;
    out(`ok       ${id} (manifestVersion ${result.versions?.[id]})${f ? `\n         program fingerprint ${f} (${text})` : ''}`);
  }
  for (const r of result.refused) {
    const f = result.fingerprints?.[r.id];
    if (f && result.fingerprintStatus?.[r.id] !== 'matches') out(`         program fingerprint of ${r.id}: ${f}`);
  }
  for (const r of result.refused) out(`REFUSED  ${r.id} (${r.folder})\n         ${r.reason}`);
  for (const n of new Set(result.notes)) out(`note     ${n}`);
  const refused = result.refused.length + (result.folderReason ? 1 : 0);
  if (result.loaded.length + refused === 0) out('Nothing to check: no connector folders were found.');
  out(refused === 0 ? `${result.loaded.length} connector(s) would load${manifestOnly ? ' (--manifest-only: the folder checks were not applied)' : asIt ? ' (--as-it: whether the gateway\'s user can write to the folder was not applied)' : ''}.` : `${refused} refused, ${result.loaded.length} would load.`);
  return refused === 0 && result.loaded.length > 0 ? 0 : 1;
}

/** `--fingerprints`: the policy value for a folder of connector folders, or for one connector folder. Exit 0, or 1 when one cannot be made. */
async function printFingerprintValue(path: string, out: (line: string) => void): Promise<number> {
  const folders: string[] = [];
  if (statSync(path).isFile()) folders.push(dirname(path));
  else if (existsSync(join(path, 'manifest.json'))) folders.push(path);
  else {
    for (const n of readdirSync(path).filter((x) => !x.startsWith('.')).sort()) {
      const sub = join(path, n);
      if (lstatSync(sub).isDirectory() && existsSync(join(sub, 'manifest.json'))) folders.push(sub);
    }
  }
  if (folders.length === 0) { out('Nothing to fingerprint: no connector folders were found.'); return 1; }
  const byId = new Map<string, string>();
  let failed = false;
  for (const folder of folders) {
    // The gateway reads this value as one id per entry: a folder whose name is not a valid id would make it refuse every company connector.
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(basename(folder))) { out(`${basename(folder)}: ${T.FINGERPRINT_NAME_NOT_AN_ID}`); failed = true; continue; }
    const r = await fingerprintFolder(folder);
    if (!r.ok) { out(`${basename(folder)}: ${T.FINGERPRINT_CANNOT_BE_MADE(r.reason)}`); failed = true; continue; }
    byId.set(basename(folder), r.fingerprint);
  }
  // Only entries for valid ids are printed; a folder that is left out is named above and the exit code says so.
  if (byId.size > 0) out(policyValueFor(byId));
  return failed ? 1 : 0;
}

async function oneConnector(folder: string, bundledIds: ReadonlySet<string>, asIt: boolean, manifestOnly: boolean, fp: { fingerprintPolicy?: ConnectorFingerprintsPolicy; enforceFingerprint: boolean }): Promise<CompanyLoadResult> {
  const result: CompanyLoadResult = { dir: folder, loaded: [], refused: [], notes: [] };
  // The gateway also checks the folder this one sits in and everything above it.
  const rootReason = await rootFolderReason(dirname(folder));
  if (rootReason) {
    if (manifestOnly || (asIt && isWritableReason(rootReason))) result.notes.push(trustNote(rootReason, manifestOnly ? '--manifest-only' : '--as-it'));
    else { result.folderReason = rootReason; return result; }
  }
  const r = await silentlyAsync(() => checkCompanyConnector(folder, bundledIds, [...getAllManifests()], { enforceTrust: !manifestOnly, writableIsNote: asIt, noteWhy: manifestOnly ? '--manifest-only' : '--as-it' }));
  if (!r.ok) { result.refused.push(r.refusal); return result; }
  const id = r.manifest.id;
  const made = await fingerprintFolder(folder);
  if (!made.ok) {
    if (fp.enforceFingerprint) { result.refused.push({ id, name: r.manifest.name, folder, reason: T.FINGERPRINT_CANNOT_BE_MADE(made.reason) }); return result; }
    result.notes.push(`${id}: ${T.FINGERPRINT_CANNOT_BE_MADE(made.reason)}`);
  } else {
    result.fingerprints = { [id]: made.fingerprint };
    const recorded = fp.fingerprintPolicy && fp.fingerprintPolicy.ok ? fp.fingerprintPolicy.byId.get(id) : undefined;
    const status = !fp.fingerprintPolicy ? 'no policy' : recorded === undefined ? 'not recorded' : recorded === made.fingerprint ? 'matches' : 'differs';
    result.fingerprintStatus = { [id]: status };
    if (fp.enforceFingerprint && status !== 'matches') {
      result.refused.push({ id, name: r.manifest.name, folder, reason: status === 'differs' ? T.FINGERPRINT_DIFFERS() : T.NO_FINGERPRINT_RECORDED(id) });
      return result;
    }
  }
  result.loaded.push(id);
  result.versions = { [id]: declaredManifestVersion(r.manifest) as string };
  result.notes.push(...r.notes);
  return result;
}
