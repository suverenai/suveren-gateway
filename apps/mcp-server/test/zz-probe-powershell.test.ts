// TEMPORARY probe (removed in the next commit)
import { it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { powerShellEnv, windowsSystemRoot } from '../src/lib/policy';

it.skipIf(process.platform !== 'win32')('probe', () => {
  const root = windowsSystemRoot();
  const exe = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const dir = mkdtempSync(join(tmpdir(), 'probe-'));
  const file = join(dir, 'f.json');
  writeFileSync(file, '{}');
  const paths = `${file}|${dir}`;
  const imp = "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1'); ";
  const loop = "foreach ($x in ($env:SUVEREN_POLICY_PATHS -split '\\|')) { (Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $x).Sddl }";
  const script = `$ErrorActionPreference='Stop'; ${imp}${loop}`;
  const flags = ['-NoLogo', '-NoProfile', '-NonInteractive'];
  const base = { ...powerShellEnv(root, ''), SUVEREN_POLICY_PATHS: paths } as Record<string, string>;
  const real = process.env as Record<string, string>;
  const pieces = String(real.PSModulePath ?? '').split(';').filter(Boolean);
  console.error(`[PROBE5] the real PSModulePath has ${pieces.length} pieces: ${pieces.join(' ; ')}`);
  const withPsm = (v: string, more: Record<string, string> = {}) => ({ ...base, PSModulePath: v, ...more });
  const variants: Array<[string, Record<string, string>]> = [
    ['as now (PowerShell folder only)', base],
    ['real PSModulePath value', withPsm(real.PSModulePath)],
    ...pieces.map((p, i): [string, Record<string, string>] => [`piece ${i}: ${p}`, withPsm(p)]),
    ['as now + PSModuleAnalysisCachePath in temp', withPsm(base.PSModulePath, { PSModuleAnalysisCachePath: join(dir, 'cache') })],
    ['as now + real LOCALAPPDATA', withPsm(base.PSModulePath, { LOCALAPPDATA: real.LOCALAPPDATA })],
    ['as now + real LOCALAPPDATA APPDATA USERPROFILE', withPsm(base.PSModulePath, { LOCALAPPDATA: real.LOCALAPPDATA, APPDATA: real.APPDATA, USERPROFILE: real.USERPROFILE })],
  ];
  for (const [name, env] of variants) {
    const t = Date.now();
    const r = spawnSync(exe, [...flags, '-Command', script], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, env });
    console.error(`[PROBE5] ${name}: ${Date.now() - t} ms; status ${r.status}`);
  }
}, 600_000);
