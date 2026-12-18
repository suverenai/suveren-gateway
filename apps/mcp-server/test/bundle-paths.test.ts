/**
 * An installed gateway under IT policy still uses its OWN profiles, manifests, connector lock and guides, even when the
 * install folder belongs to the person (a per-user install: the Windows installer, `npm install -g`). Found from where the
 * code runs, never from an environment name; a folder the environment names instead must pass the trust check.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundledPaths } from '../src/lib/bundle-paths';
import { manifestDir } from '../src/lib/manifest-loader';
import { builtinGuidesDir } from '../src/lib/guides';
import { connectorLockDir } from '../src/lib/connector-install';
import { dropUntrustedSourceEnv } from '../src/lib/company-connectors';
import { _resetPolicyCacheForTests, _setPolicyFileTrustForTests, _setSystemPolicyLocationsForTests } from '../src/lib/policy';

const dirs: string[] = [];
const saved = { ...process.env };
afterEach(() => {
  _setSystemPolicyLocationsForTests(null);
  _setPolicyFileTrustForTests(null);
  _resetPolicyCacheForTests();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  for (const k of ['SUVEREN_MANIFESTS_DIR', 'SUVEREN_PROFILES_DIR', 'SUVEREN_BUILTIN_GUIDES_DIR', 'SUVEREN_GUIDES_DIR', 'SUVEREN_CONNECTOR_LOCK_DIR']) delete process.env[k];
});

/** An install as the npm package, the Windows installer and Docker lay it out, owned by the test user. */
function install(): { root: string; here: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-paths-')));
  dirs.push(root);
  for (const d of [join('dist', 'mcp-server'), join('content', 'integrations'), join('content', 'guides'), join('content', 'connector-locks'), 'profiles']) {
    mkdirSync(join(root, d), { recursive: true });
  }
  writeFileSync(join(root, 'content', 'integrations', 'index.json'), '{"integrations":{}}');
  writeFileSync(join(root, 'profiles', 'index.json'), '{"profiles":{}}');
  writeFileSync(join(root, 'content', 'guides', '1-first.md'), '# First\n\nHello.\n');
  return { root, here: join(root, 'dist', 'mcp-server') };
}
function underPolicy(): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-paths-policy-')));
  dirs.push(dir);
  const file = join(dir, 'policy.json');
  writeFileSync(file, JSON.stringify({ AsUrl: 'https://as.example.com' }));
  _setSystemPolicyLocationsForTests({ file });
  _setPolicyFileTrustForTests(() => null); // stands for IT's protected file; the real owner check is tested in policy-file-owner-windows.test.ts
  _resetPolicyCacheForTests();
}

describe('an installed gateway under IT policy', () => {
  it('finds its own folders from where its code runs', () => {
    const { root, here } = install();
    const b = bundledPaths(here)!;
    expect(b.root).toBe(root);
    expect(b.profiles).toBe(join(root, 'profiles'));
    expect(manifestDir(undefined, here)).toBe(join(root, 'content', 'integrations'));
    expect(builtinGuidesDir(here)).toBe(join(root, 'content', 'guides'));
  });

  it('is not an installed layout when run from source or a development build', () => {
    const { root } = install();
    expect(bundledPaths(join(root, 'apps', 'mcp-server', 'dist'))).toBeUndefined();
    expect(bundledPaths(join(root, 'apps', 'mcp-server', 'src', 'lib'))).toBeUndefined();
  });

  it('with the environment names gone, still uses its own manifests and lock (policy set)', () => {
    const { root, here } = install();
    underPolicy();
    process.env.SUVEREN_MANIFESTS_DIR = '/elsewhere';
    expect(manifestDir(undefined, here)).toBe(join(root, 'content', 'integrations'));
    expect(connectorLockDir({})).toContain('connector-locks'); // derived from the manifest folder
  });

  it.skipIf(process.platform === 'win32')('keeps the environment\'s name for a folder that is its own install folder, and checks any other', async () => {
    const { root, here } = install();
    underPolicy();
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'other-profiles-')));
    dirs.push(other);
    const env: NodeJS.ProcessEnv = {
      SUVEREN_PROFILES_DIR: join(root, 'profiles'),
      SUVEREN_BUILTIN_GUIDES_DIR: join(root, 'content', 'guides'),
      SUVEREN_CONNECTOR_LOCK_DIR: join(root, 'content', 'connector-locks'),
      SUVEREN_GUIDES_DIR: other,
    };
    const dropped = await dropUntrustedSourceEnv(env, here);
    // The person-owned folder the environment names instead is checked, and does not pass.
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    expect(dropped).toEqual(['SUVEREN_GUIDES_DIR']);
    expect(env.SUVEREN_PROFILES_DIR).toBe(join(root, 'profiles'));
    expect(env.SUVEREN_BUILTIN_GUIDES_DIR).toBe(join(root, 'content', 'guides'));
    expect(env.SUVEREN_CONNECTOR_LOCK_DIR).toBe(join(root, 'content', 'connector-locks'));
  });
});
