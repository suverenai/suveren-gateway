/**
 * IT's settings cannot be read (or holds an invalid value): the shipped CLI (`bundle/bin/suveren-gateway.js`, spawned as a
 * child process, not re-implemented) says so in IT's words and does not send the person to `config set`, which cannot change
 * IT's file. The person's own saved settings keep the old message. `check-manifest --as-it` / `--fingerprints` are not stopped
 * by the wrapper: the command runs and ends with its own stop line (exit 2).
 *
 * The policy file is the test switch SUVEREN_POLICY_FILE (honoured only where IT has no policy: a real IT policy on the machine
 * running the suite would be read instead, as for every policy test here). Nothing touches the real policy or the live data.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BUNDLE = resolve(__dirname, '../../../../bundle');
const CLI = join(BUNDLE, 'bin', 'suveren-gateway.js');
const CHECK_MANIFEST_BUILT = resolve(__dirname, '../../../mcp-server/dist/check-manifest-cli.mjs');

// A bad value read from the Windows registry names its key; no registry on this machine, so the words are checked on the text.
describe('policyLocationOf: the registry key or file the error is about', async () => {
  const { policyLocationOf, policyUnreadableLine, PolicyUnreadableError } = await import('../../../../bundle/lib/policy.mjs');
  it('names the registry key of a bad value', () => {
    const err = new Error('Invalid policy Port ("x") from the registry policy (HKLM\\SOFTWARE\\Policies\\Suveren\\Gateway): not a port.');
    expect(policyLocationOf(err)).toBe('HKLM\\SOFTWARE\\Policies\\Suveren\\Gateway');
    const line = policyUnreadableLine(new PolicyUnreadableError(err));
    expect(line).toBe("Your IT's settings cannot be read: Invalid policy Port (\"x\"): not a port. Only IT can fix them: HKLM\\SOFTWARE\\Policies\\Suveren\\Gateway. Until then the gateway does not start.");
  });
});

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'cli-it-policy-')));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function policyFile(text: string): string {
  const path = join(tmp(), 'gateway-policy.json');
  writeFileSync(path, text, 'utf8');
  return path;
}

function run(cli: string, args: string[], env: Record<string, string>): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, SUVEREN_DATA_DIR: tmp(), SUVEREN_CP_PORT: '19761', SUVEREN_MCP_PORT: '19762', ...env },
    encoding: 'utf-8',
    timeout: 30_000,
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

const CONFIG_ADVICE = 'Fix it with `suveren-gateway config set';
const IT_LINE = /^Your IT's settings cannot be read: (.+)\. Only IT can fix them: (.+)\. Until then the gateway does not start\.$/m;

describe('IT policy file unreadable: every normal command', () => {
  for (const command of ['status', 'start', 'stop', 'logs']) {
    it(`${command}: IT's words, the file, no config-set advice, exit 1`, () => {
      const file = policyFile('{ this is not json');
      const r = run(CLI, [command], { SUVEREN_POLICY_FILE: file });
      expect(r.status).toBe(1);
      const m = IT_LINE.exec(r.stderr);
      expect(m, r.stderr).not.toBeNull();
      expect(m![1]).toContain('in JSON');
      expect(m![1]).not.toContain(file);
      expect(m![1]).not.toContain('Could not parse');
      expect(m![1]).not.toContain('stops here');
      expect(m![2]).toBe(file);
      expect(r.stderr).not.toContain(CONFIG_ADVICE);
      expect(r.stderr).not.toContain('config help');
      expect(r.stdout).toBe('');
    });
  }

  it('an invalid value in the file is IT\'s too, and names the file', () => {
    const file = policyFile(JSON.stringify({ AsUrl: 'not a url' }));
    const r = run(CLI, ['status'], { SUVEREN_POLICY_FILE: file });
    expect(r.status).toBe(1);
    const m = IT_LINE.exec(r.stderr);
    expect(m, r.stderr).not.toBeNull();
    expect(m![1]).toContain('Invalid policy AsUrl');
    expect(m![2]).toBe(file);
    expect(r.stderr).not.toContain(CONFIG_ADVICE);
  });

  it('a file that says only null: IT\'s words, the place, exit 1', () => {
    const file = policyFile('null');
    const r = run(CLI, ['status'], { SUVEREN_POLICY_FILE: file });
    expect(r.status).toBe(1);
    expect(IT_LINE.exec(r.stderr)?.[2], r.stderr).toBe(file);
    expect(r.stderr).not.toContain(CONFIG_ADVICE);
  });

  it.skipIf(process.platform === 'win32' || (process.getuid?.() ?? 1) === 0)('a file this user may not read (EACCES): the cause without the path, the place named', () => {
    const file = policyFile('{}');
    chmodSync(file, 0o000);
    const r = run(CLI, ['status'], { SUVEREN_POLICY_FILE: file });
    expect(r.status).toBe(1);
    const m = IT_LINE.exec(r.stderr);
    expect(m, r.stderr).not.toBeNull();
    expect(m![1]).toContain('EACCES');
    expect(m![1]).not.toContain(file);
    expect(m![2]).toBe(file);
  });

  it('the file as the policy switch names it, also when it is a folder (cannot be read)', () => {
    const dir = tmp();
    const r = run(CLI, ['status'], { SUVEREN_POLICY_FILE: dir });
    expect(r.status).toBe(1);
    const m = IT_LINE.exec(r.stderr);
    expect(m, r.stderr).not.toBeNull();
    expect(m![2]).toBe(dir);
  });

  it('server.js (what the login service starts) says the same, with its own prefix', () => {
    const file = policyFile('{ this is not json');
    const r = run(join(BUNDLE, 'server.js'), [], { SUVEREN_POLICY_FILE: file });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("[suveren-gateway] Your IT's settings cannot be read: ");
    expect(r.stderr).toContain(`Only IT can fix them: ${file}. Until then the gateway does not start.`);
    expect(r.stderr).not.toContain(CONFIG_ADVICE);
  });

  it('config and help stay usable', () => {
    const file = policyFile('{ this is not json');
    expect(run(CLI, ['help'], { SUVEREN_POLICY_FILE: file }).status).toBe(0);
    const c = run(CLI, ['config', 'help'], { SUVEREN_POLICY_FILE: file });
    expect(c.status).toBe(0);
    expect(c.stderr).not.toMatch(IT_LINE);
  });

  for (const args of [['config', 'get'], ['config', 'get', 'port'], ['config', 'get', 'proxy']]) {
    it(`${args.join(' ')}: IT's words and exit 1, no stack trace`, () => {
      const file = policyFile('{ this is not json');
      const r = run(CLI, args, { SUVEREN_POLICY_FILE: file });
      expect(r.status).toBe(1);
      expect(IT_LINE.exec(r.stderr)?.[2], r.stderr).toBe(file);
      expect(r.stderr).not.toMatch(/\n\s+at .*\(|node:internal|file:\/\/\/.*:\d+:\d+\n/);
      expect(r.stderr).not.toContain(CONFIG_ADVICE);
    });
  }
});

describe('a password in an echoed policy value is not shown', () => {
  const secretPolicy = () => policyFile(JSON.stringify({ Proxy: 'http://user:S3CRET@pro xy' }));
  for (const [what, cli, args] of [['status', CLI, ['status']], ['config get', CLI, ['config', 'get']], ['server.js (the line also goes to gateway.log)', join(BUNDLE, 'server.js'), []]] as const) {
    it(`${what}: the user and password become ***`, () => {
      const r = run(cli, [...args], { SUVEREN_POLICY_FILE: secretPolicy() });
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).not.toContain('S3CRET');
      expect(r.stdout + r.stderr).not.toContain('user:');
      expect(r.stderr).toContain('Invalid policy Proxy ("http://***@pro xy")');
      expect(/Your IT's settings cannot be read: ([^\n]+?)\. Only IT/.exec(r.stderr)?.[1]).not.toContain('from the policy file');
    });
  }
});

describe("the person's own saved settings: the old message is unchanged", () => {
  it('a saved settings file that cannot be read still says Fix it with config set, never IT\'s words', () => {
    const own = join(tmp(), 'gateway.json');
    writeFileSync(own, '{ nope', 'utf8');
    const r = run(CLI, ['status'], { SUVEREN_INSTALL_SETTINGS_FILE: own, SUVEREN_POLICY_FILE: join(tmp(), 'absent.json') });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`Could not parse ${own}`);
    expect(r.stderr).toContain(CONFIG_ADVICE);
    expect(r.stderr).not.toContain("Your IT's settings cannot be read");
  });

  it('an invalid port in the environment still says Fix it with config set', () => {
    const r = run(CLI, ['status'], { SUVEREN_CP_PORT: 'abc', SUVEREN_POLICY_FILE: join(tmp(), 'absent.json') });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Invalid SUVEREN_CP_PORT');
    expect(r.stderr).toContain(CONFIG_ADVICE);
    expect(r.stderr).not.toContain("Your IT's settings cannot be read");
  });
});

describe('check-manifest --as-it / --fingerprints reach the command when IT\'s policy is unreadable', () => {
  // The wrapper needs dist/mcp-server/check-manifest-cli.mjs next to it, which the release bundle build puts there. Here the
  // wrapper and its lib are copied to a temp folder, and that file re-exports the REAL command built from apps/mcp-server.
  function copiedWrapper(): string {
    const root = tmp();
    mkdirSync(join(root, 'bin'));
    cpSync(CLI, join(root, 'bin', 'suveren-gateway.js'));
    cpSync(join(BUNDLE, 'lib'), join(root, 'lib'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0', type: 'module' }));
    mkdirSync(join(root, 'dist', 'mcp-server'), { recursive: true });
    writeFileSync(join(root, 'dist', 'mcp-server', 'check-manifest-cli.mjs'), `export * from ${JSON.stringify(pathToFileURL(CHECK_MANIFEST_BUILT).href)};\n`);
    return join(root, 'bin', 'suveren-gateway.js');
  }

  it('the built command exists (pnpm build ran)', () => {
    expect(existsSync(CHECK_MANIFEST_BUILT)).toBe(true);
  });

  for (const flag of ['--as-it', '--fingerprints']) {
    for (const [what, text] of [['unparseable', '{ nope'], ['an invalid value', JSON.stringify({ AsUrl: 'not a url' })]] as const) {
      it(`${flag}, ${what}: the command says why and stops, exit 2 (not the wrapper's exit 1)`, () => {
        const file = policyFile(text);
        const r = run(copiedWrapper(), ['check-manifest', flag, tmp()], { SUVEREN_POLICY_FILE: file });
        expect(r.status, r.stdout + r.stderr).toBe(2);
        expect(r.stdout).toContain('The IT policy cannot be read:');
        expect(r.stdout.trimEnd().split('\n').pop()).toBe("Stopped: IT's policy file is not safe. Fix it, then run this command again.");
        expect(r.stderr).not.toContain(CONFIG_ADVICE);
        expect(r.stderr).not.toContain("Your IT's settings cannot be read");
      });
    }
  }

  it('without --as-it the same broken policy stops the command in IT\'s words (exit 1)', () => {
    const file = policyFile('{ nope');
    const r = run(copiedWrapper(), ['check-manifest', tmp()], { SUVEREN_POLICY_FILE: file });
    expect(r.status).toBe(1);
    expect(IT_LINE.exec(r.stderr)![2]).toBe(file);
  });
});
