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
  const run = (env: Record<string, string>): number => {
    const t = Date.now();
    spawnSync(exe, [...flags, '-Command', script], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, env });
    return Date.now() - t;
  };
  const withKeys = (keys: string[]) => { const e = { ...base }; for (const k of keys) e[k] = real[k]; return e; };
  const extra = Object.keys(real).filter((k) => !(k in base) && real[k] !== undefined);
  console.error(`[PROBE4] ${extra.length} extra variable names: ${extra.join(',')}`);
  console.error(`[PROBE4] base plus all extras: ${run(withKeys(extra))} ms`);
  // ddmin-style: drop chunks of the extra names while the run stays fast
  let keep = extra.slice();
  for (let size = Math.ceil(keep.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let i = 0; i < keep.length; ) {
      const trial = keep.slice(0, i).concat(keep.slice(i + size));
      const ms = run(withKeys(trial));
      if (ms < 5000) { keep = trial; } else { i += size; }
    }
    if (size === 1) break;
  }
  console.error(`[PROBE4] smallest set that keeps it fast: ${keep.join(',')} => ${run(withKeys(keep))} ms`);
}, 600_000);
