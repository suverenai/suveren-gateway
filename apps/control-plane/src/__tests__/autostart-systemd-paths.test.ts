/**
 * The Linux autostart unit (bundle/lib/autostart-templates.mjs buildSystemdUnit) with paths that contain a space, `%`,
 * `$`, `"` or `\`. Before, ExecStart= and StandardOutput= carried the paths bare: systemd split ExecStart= at the
 * space and read `%x` as a specifier, so the unit did not start (ci-gates-v15, latent).
 *
 * Two layers:
 *  - everywhere: the unit says each path the way systemd reads it back;
 *  - on Linux with systemd (the ubuntu unit job in bundle-smoke.yml): `systemd-analyze verify` reads the unit with the
 *    real paths in place, and must find the executable and no bad specifier. Skipped where systemd-analyze is missing.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSystemdUnit, declaredDataDir, systemdQuote, systemdPathValue, systemdUnquote } from '../../../../bundle/lib/autostart-templates.mjs';

const ODD = '/home/a b/50% off/$HOME "q" \\x';
/** A Node path systemd can start: space, %, $ (systemd 252, run for real: quote, apostrophe and backslash are refused). */
const NODE_DIR = '/home/a b/50% off/$HOME';

describe('systemd unit: paths are quoted and escaped for systemd', () => {
  const u = buildSystemdUnit({
    nodePath: `${NODE_DIR}/bin/node`, serverEntry: `${ODD}/lib/server.js`, logFile: `${ODD}/gateway.log`,
    dataDir: `${ODD}/data`, path: `/usr/bin:${ODD}/bin`,
  });
  const line = (key: string) => u.split('\n').find((l) => l.startsWith(`${key}=`)) ?? '';

  it('ExecStart: each path one quoted word, % doubled, quote and backslash escaped; $ doubled in the argument only', () => {
    // systemd expands $VAR in arguments, never in the executable path (where $$ would stay $$).
    expect(line('ExecStart')).toBe(
      'ExecStart="/home/a b/50%% off/$HOME/bin/node" "/home/a b/50%% off/$$HOME \\"q\\" \\\\x/lib/server.js" --autostart',
    );
  });

  it('StandardOutput/StandardError: the rest of the line is the path, so only % is doubled', () => {
    expect(line('StandardOutput')).toBe('StandardOutput=append:/home/a b/50%% off/$HOME "q" \\x/gateway.log');
    expect(line('StandardError')).toBe('StandardError=append:/home/a b/50%% off/$HOME "q" \\x/gateway.log');
  });

  it('Environment: quoted, % doubled, $ kept (systemd does not expand it there)', () => {
    expect(u).toContain('Environment="SUVEREN_DATA_DIR=/home/a b/50%% off/$HOME \\"q\\" \\\\x/data"');
  });

  it('the data folder reads back exactly (the login service is recognised as this install)', () => {
    expect(declaredDataDir(u)).toBe(`${ODD}/data`);
    expect(systemdUnquote(systemdQuote(ODD).slice(1, -1))).toBe(ODD);
  });

  it('a plain path is unchanged apart from the quotes', () => {
    expect(systemdQuote('/usr/bin/node', { exec: true })).toBe('"/usr/bin/node"');
    expect(systemdPathValue('/home/a/.suveren/gateway.log')).toBe('/home/a/.suveren/gateway.log');
  });

  it('a Node path with a quote, an apostrophe or a backslash is refused with the reason (systemd will not start it)', () => {
    for (const bad of ['/opt/q"q/node', "/opt/it's/node", '/opt/b\\b/node', '/opt/t\tb/node', '/opt/d\x7fl/node']) {
      expect(() => buildSystemdUnit({ nodePath: bad, serverEntry: '/s', logFile: '/l', dataDir: '', path: '' })).toThrow(/cannot start a program whose path contains/);
    }
  });

  it('a log path ending in a space or a backslash is refused (systemd strips the one and continues the line on the other)', () => {
    expect(() => systemdPathValue('/home/a/log ')).toThrow(/cannot end/);
    expect(() => systemdPathValue('/home/a/log\\')).toThrow(/cannot end/);
  });

  it('a path with a line break is refused, never written into the unit', () => {
    expect(() => buildSystemdUnit({ nodePath: '/n', serverEntry: '/s', logFile: '/l\nExecStartPre=/bin/evil', dataDir: '', path: '' })).toThrow(/line break/);
    expect(() => buildSystemdUnit({ nodePath: '/n', serverEntry: '/s', logFile: '/l', dataDir: '/d\n[Service]', path: '' })).toThrow(/line break/);
    // D6 (text round addendum 2, approved 2026-12-30): the line `service install` prints, verbatim
    expect(() => buildSystemdUnit({ nodePath: '/n', serverEntry: '/s', logFile: '/l\nx', dataDir: '', path: '' }))
      .toThrow(new Error('Autostart was not set up. A path for the login service cannot contain a line break: "/l\\nx"'));
  });
});

const analyze = process.platform === 'linux' ? spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' }) : null;
const haveAnalyze = !!analyze && analyze.status === 0;
// On a Linux CI runner the real-systemd check must run: a runner image without systemd-analyze is a red, not a skip.
if (process.platform === 'linux' && process.env.CI && !haveAnalyze) {
  describe('systemd unit: systemd-analyze verify', () => { it('systemd-analyze exists on the Linux CI runner', () => { expect(haveAnalyze).toBe(true); }); });
}

/** Errors in units the runner image pulls in (default.target …) are not this unit's: --recursive-errors=no (systemd ≥ 250). */
function recursiveErrorsNo(): string[] {
  const v = Number(/systemd (\d+)/.exec(analyze?.stdout ?? '')?.[1] ?? 0);
  return v >= 250 ? ['--recursive-errors=no'] : [];
}

describe.skipIf(!haveAnalyze)('systemd unit: systemd-analyze verify reads it with the real paths', () => {
  const roots: string[] = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

  it('a Node and home path with a space, % and $: the executable is found, no bad specifier', () => {
    const root = mkdtempSync(join(tmpdir(), 'unit-'));
    roots.push(root);
    const odd = join(root, 'a b', '50% off', '$HOME');
    mkdirSync(join(odd, 'bin'), { recursive: true });
    symlinkSync(process.execPath, join(odd, 'bin', 'node'));
    writeFileSync(join(odd, 'server.js'), '');
    const unitFile = join(root, 'suveren-gateway.service');
    writeFileSync(unitFile, buildSystemdUnit({
      nodePath: join(odd, 'bin', 'node'), serverEntry: join(odd, 'server.js'), logFile: join(odd, 'gateway.log'),
      dataDir: join(odd, 'data'), path: '/usr/bin:/bin',
    }));
    chmodSync(unitFile, 0o644);
    const res = spawnSync('systemd-analyze', ['verify', ...recursiveErrorsNo(), unitFile], { encoding: 'utf8', timeout: 60_000 });
    const out = `${res.stdout}${res.stderr}`;
    // Lines about this unit only: verify also reports on units it pulls in (default.target on a runner).
    const ours = out.split('\n').filter((l) => l.includes('suveren-gateway.service'));
    expect(ours.join('\n')).not.toMatch(/not executable|No such file|specifier|Failed to|bad unit file setting|Invalid/i);
    expect(res.status, out).toBe(0);
  }, 90_000);
});
