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
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadProfiles } from '../src/lib/profile-loader';
import { declaredManifestVersion, getAllManifests, loadManifests } from '../src/lib/manifest-loader';
import { checkCompanyConnector, isWritableReason, loadCompanyConnectorsFrom, rootFolderReason, trustNote, type CompanyLoadResult } from '../src/lib/company-connectors';
import { readPolicy } from '../src/lib/policy';

export interface CheckManifestOptions {
  /** The gateway's own profiles and manifests, so the checks have what the running gateway has. */
  profilesDir?: string;
  manifestsDir?: string;
  out?: (line: string) => void;
}

const HELP = `Usage: suveren-gateway check-manifest [--as-it | --manifest-only] [<file|folder>]

Runs the checks the gateway runs at start on a company connector, and says what it would refuse. A connector that would
load is listed with its manifestVersion.

  <folder>   a connector folder (has manifest.json), or a folder of connector folders (your ConnectorsDir)
  <file>     a manifest.json
  (nothing)  the folder your IT policy names as ConnectorsDir
  --manifest-only   only the manifest and the program are checked, not who owns or can change the folder (while you write it:
             your own folder is never the system's)
  --as-it    you run this as IT, an administrator who may change the folder where the gateway's user may not

The folder checks (the system owns the folder, every folder above it and every file, and the user running this command
cannot change any of it) are made as the user running this command. Run it as the user the gateway runs as: a folder
that user can change is REFUSED, as the gateway would refuse it. Who owns the folder is the same for everyone and is
always checked. With --as-it a folder you can write to but the gateway's user cannot is only printed as a note, so the
result then says nothing about whether the gateway's user can write.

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
  const positional = args.filter((a) => !a.startsWith('-'));
  if (positional.length > 1 || args.length !== positional.length + (asIt ? 1 : 0) + (manifestOnly ? 1 : 0)) { out(HELP); return 2; }

  let target = positional[0];
  if (!target) {
    try { target = readPolicy().policy.connectorsDir ?? ''; } catch (e) { out(`The IT policy cannot be read: ${(e as Error).message}`); return 2; }
    if (!target) { out('No folder given, and no IT policy names a ConnectorsDir.\n'); out(HELP); return 2; }
  }
  const path = resolve(target);
  if (!existsSync(path)) { out(`Not found: ${path}`); return 2; }

  silently(() => {
    loadProfiles(opts.profilesDir);
    loadManifests(opts.manifestsDir);
  });
  const bundledIds = new Set(getAllManifests().map((m) => m.id));

  let result: CompanyLoadResult;
  if (statSync(path).isFile()) {
    if (basename(path) !== 'manifest.json') { out(`A manifest file must be called manifest.json: ${path}`); return 2; }
    result = await oneConnector(dirname(path), bundledIds, asIt, manifestOnly);
  } else if (existsSync(join(path, 'manifest.json'))) {
    result = await oneConnector(path, bundledIds, asIt, manifestOnly);
  } else {
    result = await silentlyAsync(() => loadCompanyConnectorsFrom(path, { register: false, enforceTrust: !manifestOnly, writableIsNote: asIt, noteWhy: manifestOnly ? '--manifest-only' : '--as-it', bundledIds }));
  }

  if (result.folderReason) out(`REFUSED  ${result.dir}\n         ${result.folderReason}`);
  for (const id of result.loaded) out(`ok       ${id} (manifestVersion ${result.versions?.[id]})`);
  for (const r of result.refused) out(`REFUSED  ${r.id} (${r.folder})\n         ${r.reason}`);
  for (const n of new Set(result.notes)) out(`note     ${n}`);
  const refused = result.refused.length + (result.folderReason ? 1 : 0);
  if (result.loaded.length + refused === 0) out('Nothing to check: no connector folders were found.');
  out(refused === 0 ? `${result.loaded.length} connector(s) would load${manifestOnly ? ' (--manifest-only: the folder checks were not applied)' : asIt ? ' (--as-it: whether the gateway\'s user can write to the folder was not applied)' : ''}.` : `${refused} refused, ${result.loaded.length} would load.`);
  return refused === 0 && result.loaded.length > 0 ? 0 : 1;
}

async function oneConnector(folder: string, bundledIds: ReadonlySet<string>, asIt: boolean, manifestOnly: boolean): Promise<CompanyLoadResult> {
  const result: CompanyLoadResult = { dir: folder, loaded: [], refused: [], notes: [] };
  // The gateway also checks the folder this one sits in and everything above it.
  const rootReason = await rootFolderReason(dirname(folder));
  if (rootReason) {
    if (manifestOnly || (asIt && isWritableReason(rootReason))) result.notes.push(trustNote(rootReason, manifestOnly ? '--manifest-only' : '--as-it'));
    else { result.folderReason = rootReason; return result; }
  }
  const r = await silentlyAsync(() => checkCompanyConnector(folder, bundledIds, [...getAllManifests()], { enforceTrust: !manifestOnly, writableIsNote: asIt, noteWhy: manifestOnly ? '--manifest-only' : '--as-it' }));
  if (r.ok) { result.loaded.push(r.manifest.id); result.versions = { [r.manifest.id]: declaredManifestVersion(r.manifest) as string }; result.notes.push(...r.notes); } else result.refused.push(r.refusal);
  return result;
}
