// TEMPORARY probe (removed in the next commit): what is slow the first time PowerShell runs with our environment
import { it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { powerShellEnv, windowsSystemRoot } from '../src/lib/policy';

function snapshot(dirs: string[]): Map<string, number> {
  const m = new Map<string, number>();
  const walk = (d: string, depth: number) => {
    let names: string[] = [];
    try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      const p = join(d, n);
      try { const st = statSync(p); m.set(p, st.mtimeMs); if (st.isDirectory() && depth < 6) walk(p, depth + 1); } catch { /* skip */ }
    }
  };
  for (const d of dirs) walk(d, 0);
  return m;
}

it.skipIf(process.platform !== 'win32')('probe', () => {
  const root = windowsSystemRoot();
  const exe = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const dir = mkdtempSync(join(tmpdir(), 'probe-'));
  const file = join(dir, 'f.json');
  writeFileSync(file, '{}');
  const env = { ...powerShellEnv(root, ''), SUVEREN_POLICY_PATHS: `${file}|${dir}` } as Record<string, string>;
  const watch = [`${root.slice(0, 2)}\\Users\\Default`, `${root}\\Temp`];
  const script = [
    "$ErrorActionPreference='Stop'",
    "$t0=[DateTime]::UtcNow",
    "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1')",
    "$t1=[DateTime]::UtcNow",
    "foreach ($x in ($env:SUVEREN_POLICY_PATHS -split '\\|')) { $null = (Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $x).Sddl }",
    "$t2=[DateTime]::UtcNow",
    "Write-Output ('STAGES import=' + [int]($t1-$t0).TotalMilliseconds + ' getacl=' + [int]($t2-$t1).TotalMilliseconds)",
  ].join('; ');
  const run = (label: string) => {
    const t = Date.now();
    const r = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, env });
    console.error(`[PROBE6] ${label}: total ${Date.now() - t} ms; ${String(r.stdout).trim()} ${String(r.stderr).trim().slice(0, 100)}`);
  };
  const before = snapshot(watch);
  run('first run');
  const after = snapshot(watch);
  const changed = [...after].filter(([p, m]) => before.get(p) !== m).map(([p]) => p);
  console.error(`[PROBE6] ${changed.length} files or folders created or changed by the first run: ${changed.slice(0, 40).join(' | ')}`);
  run('second run');
  // undo what the first run left behind (only paths that did not exist before) and run again
  for (const p of changed.filter((p) => !before.has(p)).sort((a, b) => b.length - a.length)) { try { rmSync(p, { recursive: true, force: true }); } catch { /* skip */ } }
  run('third run, after removing what the first run created');
  run('fourth run');
}, 600_000);
