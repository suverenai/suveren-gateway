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
import { getAllManifests, loadManifests } from '../src/lib/manifest-loader';
import { checkCompanyConnector, loadCompanyConnectorsFrom, type CompanyLoadResult } from '../src/lib/company-connectors';
import { readPolicy } from '../src/lib/policy';

export interface CheckManifestOptions {
  /** The gateway's own profiles and manifests, so the checks have what the running gateway has. */
  profilesDir?: string;
  manifestsDir?: string;
  out?: (line: string) => void;
}

const HELP = `Usage: suveren-gateway check-manifest [<file|folder>]

Runs the checks the gateway runs at start on a company connector, and says what it would refuse.

  <folder>   a connector folder (has manifest.json), or a folder of connector folders (your ConnectorsDir)
  <file>     a manifest.json
  (nothing)  the folder your IT policy names as ConnectorsDir

Exit code: 0 everything would load, 1 something would be refused, 2 it could not run.
The check that nobody but IT can change the folder is made as the user running this command; the gateway
makes it as its own user. A difference is printed as a note.`;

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
  const positional = args.filter((a) => !a.startsWith('-'));
  if (positional.length > 1 || args.length !== positional.length) { out(HELP); return 2; }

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
    result = await oneConnector(dirname(path), bundledIds);
  } else if (existsSync(join(path, 'manifest.json'))) {
    result = await oneConnector(path, bundledIds);
  } else {
    result = await silentlyAsync(() => loadCompanyConnectorsFrom(path, { register: false, enforceTrust: false, bundledIds }));
  }

  if (result.folderReason) out(`REFUSED  ${result.dir}\n         ${result.folderReason}`);
  for (const id of result.loaded) out(`ok       ${id}`);
  for (const r of result.refused) out(`REFUSED  ${r.id} (${r.folder})\n         ${r.reason}`);
  for (const n of new Set(result.notes)) out(`note     ${n}`);
  const refused = result.refused.length + (result.folderReason ? 1 : 0);
  if (result.loaded.length + refused === 0) out('Nothing to check: no connector folders were found.');
  out(refused === 0 ? `${result.loaded.length} connector(s) would load.` : `${refused} refused, ${result.loaded.length} would load.`);
  return refused === 0 && result.loaded.length > 0 ? 0 : 1;
}

async function oneConnector(folder: string, bundledIds: ReadonlySet<string>): Promise<CompanyLoadResult> {
  const result: CompanyLoadResult = { dir: folder, loaded: [], refused: [], notes: [] };
  const r = await silentlyAsync(() => checkCompanyConnector(folder, bundledIds, [...getAllManifests()], { enforceTrust: false }));
  if (r.ok) { result.loaded.push(r.manifest.id); result.notes.push(...r.notes); } else result.refused.push(r.refusal);
  return result;
}
