// TEMPORARY probe (removed in the next commit): how long each way of asking PowerShell for the owner takes on a Windows runner.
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
  const loopPlain = "foreach ($x in ($env:SUVEREN_POLICY_PATHS -split '\\|')) { (Get-Acl -LiteralPath $x).Sddl }";
  const net = "foreach ($x in ($env:SUVEREN_POLICY_PATHS -split '\\|')) { if (Test-Path -LiteralPath $x -PathType Container) { (New-Object System.IO.DirectoryInfo $x).GetAccessControl().GetSecurityDescriptorSddlForm('Owner') } else { (New-Object System.IO.FileInfo $x).GetAccessControl().GetSecurityDescriptorSddlForm('Owner') } }";
  const script = `$ErrorActionPreference='Stop'; ${imp}${loop}`;
  const flags = ['-NoLogo', '-NoProfile', '-NonInteractive'];
  const base = { ...powerShellEnv(root, ''), SUVEREN_POLICY_PATHS: paths } as Record<string, string>;
  const without = (...keys: string[]) => { const e = { ...base }; for (const k of keys) delete e[k]; return e; };
  const real = process.env as Record<string, string>;
  const variants: Array<[string, Record<string, string>]> = [
    ['scrubbed (as now)', base],
    ['minus LOGONSERVER', without('LOGONSERVER')],
    ['minus LOGONSERVER USERDOMAIN USERNAME', without('LOGONSERVER', 'USERDOMAIN', 'USERNAME')],
    ['plus real USERPROFILE', { ...base, USERPROFILE: real.USERPROFILE, HOMEDRIVE: real.HOMEDRIVE, HOMEPATH: real.HOMEPATH }],
    ['plus real LOCALAPPDATA and APPDATA', { ...base, LOCALAPPDATA: real.LOCALAPPDATA, APPDATA: real.APPDATA }],
    ['plus real USERPROFILE LOCALAPPDATA APPDATA', { ...base, USERPROFILE: real.USERPROFILE, LOCALAPPDATA: real.LOCALAPPDATA, APPDATA: real.APPDATA }],
    ['plus COMPUTERNAME', { ...base, COMPUTERNAME: real.COMPUTERNAME }],
    ['plus ProgramFiles ProgramData ALLUSERSPROFILE PUBLIC', { ...base, ProgramFiles: real.ProgramFiles, ProgramData: real.ProgramData, ALLUSERSPROFILE: real.ALLUSERSPROFILE, PUBLIC: real.PUBLIC }],
    ['real env without PSModulePath', (() => { const e = { ...real, SUVEREN_POLICY_PATHS: paths }; delete e.PSModulePath; return e; })()],
    ['real env with TEMP TMP USERPROFILE as scrubbed', { ...real, SUVEREN_POLICY_PATHS: paths, TEMP: base.TEMP, TMP: base.TMP, USERPROFILE: base.USERPROFILE }],
  ];
  for (const [name, env] of variants) {
    const t = Date.now();
    const r = spawnSync(exe, [...flags, '-Command', script], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, env });
    console.error(`[PROBE2] ${name}: ${Date.now() - t} ms; status ${r.status} ${String(r.stderr).trim().slice(0, 80)}`);
  }
}, 600_000);
