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
  const variants: Array<[string, string, string[], boolean]> = [
    ['baseline exit (scrubbed env)', 'exit 0', ['-NoLogo', '-NoProfile', '-NonInteractive'], true],
    ['current script (scrubbed env)', `$ErrorActionPreference='Stop'; ${imp}${loop}`, ['-NoLogo', '-NoProfile', '-NonInteractive'], true],
    ['current script (normal env)', `$ErrorActionPreference='Stop'; ${imp}${loop}`, ['-NoLogo', '-NoProfile', '-NonInteractive'], false],
    ['no Import-Module (scrubbed env)', `$ErrorActionPreference='Stop'; ${loopPlain}`, ['-NoLogo', '-NoProfile', '-NonInteractive'], true],
    ['no Import-Module (normal env)', `$ErrorActionPreference='Stop'; ${loopPlain}`, ['-NoLogo', '-NoProfile', '-NonInteractive'], false],
    ['.NET GetAccessControl owner only (scrubbed env)', `$ErrorActionPreference='Stop'; ${net}`, ['-NoLogo', '-NoProfile', '-NonInteractive'], true],
    ['.NET GetAccessControl owner only (normal env)', `$ErrorActionPreference='Stop'; ${net}`, ['-NoLogo', '-NoProfile', '-NonInteractive'], false],
    ['current script + ExecutionPolicy Bypass (scrubbed env)', `$ErrorActionPreference='Stop'; ${imp}${loop}`, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'], true],
  ];
  for (const [name, script, flags, scrub] of variants) {
    const times: number[] = [];
    let out = '';
    for (let i = 0; i < 2; i++) {
      const t = Date.now();
      const r = spawnSync(exe, [...flags, '-Command', script], {
        encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000,
        env: scrub ? { ...powerShellEnv(root, ''), SUVEREN_POLICY_PATHS: paths } : { ...process.env, SUVEREN_POLICY_PATHS: paths },
      });
      times.push(Date.now() - t);
      out = `status ${r.status} ${String(r.stdout).trim().replace(/\s+/g, ' ').slice(0, 60)} ${String(r.stderr).trim().slice(0, 80)}`;
    }
    console.error(`[PROBE] ${name}: ${times.join(' ms, ')} ms; ${out}`);
  }
}, 600_000);
