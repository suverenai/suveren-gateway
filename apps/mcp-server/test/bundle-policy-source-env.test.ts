/**
 * Under IT policy the environment does not decide where connectors, profiles and guides come from.
 *
 * This runs the real `bundle/server.js` (copied next to its `lib/`, with two stand-in children that write the
 * environment they received into a file) and reads what the children got and what the gateway said. The policy
 * is a policy file (the test switch SUVEREN_POLICY_FILE counts on a machine without a system policy). Without
 * policy the same switches still reach the children: development, tests and Docker rely on that.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const BUNDLE = resolve(__dirname, '..', '..', '..', 'bundle');
const SWITCHES = {
  SUVEREN_MANIFESTS_DIR: '/elsewhere/manifests',
  SUVEREN_PROFILES_DIR: '/elsewhere/profiles',
  SUVEREN_BUILTIN_GUIDES_DIR: '/elsewhere/builtin-guides',
  SUVEREN_GUIDES_DIR: '/elsewhere/guides',
  SUVEREN_CONNECTOR_LOCK_DIR: '/elsewhere/locks',
  SUVEREN_ALLOW_CUSTOM_CONNECTORS: '1',
  HAP_UI_DIST: '/elsewhere/ui',
  SUVEREN_MCP_INTERNAL_URL: 'http://127.0.0.1:1',
  SUVEREN_CP_INTERNAL_URL: 'http://127.0.0.1:2',
};
const STAND_IN = `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.STAND_IN_OUT + '.' + process.argv[1].split(/[\\\\/]/).slice(-2, -1)[0], JSON.stringify(process.env));
setTimeout(() => {}, 60000);
`;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function run(policy: Record<string, unknown>): Promise<{ stderr: string; mcpEnv: Record<string, string>; cpEnv: Record<string, string>; root: string }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-policy-env-')));
  dirs.push(root);
  mkdirSync(join(root, 'bundle'), { recursive: true });
  cpSync(join(BUNDLE, 'server.js'), join(root, 'bundle', 'server.js'));
  cpSync(join(BUNDLE, 'lib'), join(root, 'bundle', 'lib'), { recursive: true });
  writeFileSync(join(root, 'bundle', 'package.json'), '{"type":"module"}');
  for (const [d, f] of [['control-plane', 'index.mjs'], ['mcp-server', 'http.mjs']]) {
    mkdirSync(join(root, 'bundle', 'dist', d), { recursive: true });
    writeFileSync(join(root, 'bundle', 'dist', d, f), STAND_IN);
  }
  const policyFile = join(root, 'policy.json');
  writeFileSync(policyFile, JSON.stringify(policy));
  const out = join(root, 'env');
  const env: NodeJS.ProcessEnv = {
    // The system names Node and Windows PowerShell (which reads the policy registry key) need to start at all.
    ...Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'ProgramData', 'ProgramFiles', 'ComSpec', 'PATHEXT']
      .filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
    SUVEREN_DATA_DIR: join(root, 'data'),
    SUVEREN_CP_PORT: '38402',
    SUVEREN_MCP_PORT: '38431',
    SUVEREN_INSTALL_SETTINGS_FILE: join(root, 'install-settings.json'),
    SUVEREN_POLICY_FILE: policyFile,
    STAND_IN_OUT: out,
    ...SWITCHES,
  };
  const child = spawn(process.execPath, [join(root, 'bundle', 'server.js')], { env, stdio: ['ignore', 'ignore', 'pipe', 'ignore'] });
  let stderr = '';
  child.stderr!.on('data', (b) => { stderr += String(b); });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !(existsSync(`${out}.control-plane`) && existsSync(`${out}.mcp-server`))) {
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGKILL');
  expect(existsSync(`${out}.mcp-server`), stderr).toBe(true);
  return {
    stderr,
    mcpEnv: JSON.parse(readFileSync(`${out}.mcp-server`, 'utf8')),
    cpEnv: JSON.parse(readFileSync(`${out}.control-plane`, 'utf8')),
    root,
  };
}

describe('bundle/server.js and the folder and connector switches', () => {
  it('under IT policy: children get this install\'s own folders, no override, no custom connectors; said once', async () => {
    const r = await run({ Simulation: false });
    for (const env of [r.mcpEnv, r.cpEnv]) {
      expect(env.SUVEREN_MANIFESTS_DIR).toBe(join(r.root, 'bundle', 'content', 'integrations'));
      expect(env.SUVEREN_PROFILES_DIR).toBe(join(r.root, 'bundle', 'profiles'));
      expect(env.SUVEREN_BUILTIN_GUIDES_DIR).toBe(join(r.root, 'bundle', 'content', 'guides'));
      expect(env.SUVEREN_GUIDES_DIR).toBeUndefined();
      expect(env.SUVEREN_CONNECTOR_LOCK_DIR).toBeUndefined();
      expect(env.SUVEREN_ALLOW_CUSTOM_CONNECTORS).toBeUndefined();
      expect(env.HAP_UI_DIST).toBe(join(r.root, 'bundle', 'dist', 'ui'));
      expect(env.SUVEREN_MCP_INTERNAL_URL).toBe('http://127.0.0.1:38431');
      expect(env.SUVEREN_CP_INTERNAL_URL).toBeUndefined();
    }
    const lines = r.stderr.split('\n').filter((l) => l.includes('IT has set a policy') && l.includes('SUVEREN_MANIFESTS_DIR'));
    expect(lines).toHaveLength(1);
    for (const name of Object.keys(SWITCHES)) expect(lines[0]).toContain(name);
  }, 30_000);

  it('without IT policy: the switches still reach the children, nothing is said', async () => {
    const r = await run({});
    expect(r.mcpEnv.SUVEREN_MANIFESTS_DIR).toBe(SWITCHES.SUVEREN_MANIFESTS_DIR);
    expect(r.mcpEnv.SUVEREN_PROFILES_DIR).toBe(SWITCHES.SUVEREN_PROFILES_DIR);
    expect(r.mcpEnv.SUVEREN_BUILTIN_GUIDES_DIR).toBe(SWITCHES.SUVEREN_BUILTIN_GUIDES_DIR);
    expect(r.mcpEnv.SUVEREN_GUIDES_DIR).toBe(SWITCHES.SUVEREN_GUIDES_DIR);
    expect(r.mcpEnv.SUVEREN_CONNECTOR_LOCK_DIR).toBe(SWITCHES.SUVEREN_CONNECTOR_LOCK_DIR);
    expect(r.mcpEnv.SUVEREN_ALLOW_CUSTOM_CONNECTORS).toBe('1');
    expect(r.mcpEnv.HAP_UI_DIST).toBe(SWITCHES.HAP_UI_DIST);
    expect(r.mcpEnv.SUVEREN_MCP_INTERNAL_URL).toBe(SWITCHES.SUVEREN_MCP_INTERNAL_URL);
    expect(r.stderr).not.toContain('are ignored');
  }, 30_000);
});
