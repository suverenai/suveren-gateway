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
  const pick = (...keys: string[]) => { const e: Record<string, string> = {}; for (const k of keys) if (real[k] !== undefined) e[k] = real[k]; return e; };
  const variants: Array<[string, Record<string, string>]> = [
    ['plus PROCESSOR_* and NUMBER_OF_PROCESSORS', { ...base, ...pick('PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'NUMBER_OF_PROCESSORS') }],
    ['plus PATHEXT ComSpec OS', { ...base, ...pick('PATHEXT', 'ComSpec', 'OS') }],
    ['plus real PATH', { ...base, PATH: real.PATH }],
    ['real env with scrubbed PATH', { ...real, SUVEREN_POLICY_PATHS: paths, PATH: base.PATH }],
    ['real env with scrubbed SystemRoot windir SystemDrive', { ...real, SUVEREN_POLICY_PATHS: paths, SystemRoot: base.SystemRoot, windir: base.windir, SystemDrive: base.SystemDrive }],
    ['real env with scrubbed USERNAME USERDOMAIN LOGONSERVER HOMEDRIVE HOMEPATH', { ...real, SUVEREN_POLICY_PATHS: paths, USERNAME: base.USERNAME, USERDOMAIN: base.USERDOMAIN, LOGONSERVER: base.LOGONSERVER, HOMEDRIVE: base.HOMEDRIVE, HOMEPATH: base.HOMEPATH }],
    ['plus real PATH and PROCESSOR_* and PATHEXT ComSpec OS COMPUTERNAME', { ...base, PATH: real.PATH, ...pick('PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'NUMBER_OF_PROCESSORS', 'PATHEXT', 'ComSpec', 'OS', 'COMPUTERNAME') }],
    ['scrubbed again (control)', base],
  ];
  for (const [name, env] of variants) {
    const t = Date.now();
    const r = spawnSync(exe, [...flags, '-Command', script], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, env });
    console.error(`[PROBE3] ${name}: ${Date.now() - t} ms; status ${r.status} ${String(r.stderr).trim().slice(0, 80)}`);
  }
}, 600_000);
