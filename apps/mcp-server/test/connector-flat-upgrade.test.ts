/**
 * Upgrade from a gateway that installed connectors flat (<integrations>/node_modules, no trees): at start the flat install
 * is still the one in use, so the start clean-up keeps it. It must then still count as the old install when a tree is made
 * later, not as a planted folder above the tree (which would stop every shipped connector). Found by the e2e suite
 * (erp-local-production 7) on the first version of the enforced check.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

let base: string;
const saved = process.env.SUVEREN_INTEGRATIONS_DIR;
beforeAll(() => { base = mkdtempSync(join(tmpdir(), 'flat-upgrade-')); });
afterAll(() => {
  if (saved === undefined) delete process.env.SUVEREN_INTEGRATIONS_DIR; else process.env.SUVEREN_INTEGRATIONS_DIR = saved;
  rmSync(base, { recursive: true, force: true });
});

describe('the old flat install after the start clean-up', () => {
  it('kept because it is in use: a tree made later is still checked, not refused for it', async () => {
    const integrations = join(base, 'integrations');
    mkdirSync(join(integrations, 'node_modules', 'old-dep'), { recursive: true });
    process.env.SUVEREN_INTEGRATIONS_DIR = integrations;
    const { removeOldConnectorTrees } = await import('../src/lib/integration-manager');
    const { checkShippedProgram } = await import('../src/lib/shipped-files');
    removeOldConnectorTrees(); // no tree yet: the flat install is the install, and stays

    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const files = { 'package.json': '{"name":"conn","version":"1.0.0"}', 'index.js': 'x\n' };
    const tree = join(integrations, 'trees', 't1');
    for (const [p, c] of Object.entries(files)) { mkdirSync(join(tree, 'node_modules', 'conn'), { recursive: true }); writeFileSync(join(tree, 'node_modules', 'conn', p), c); }
    mkdirSync(join(tree, 'node_modules', '.bin'), { recursive: true });
    if (process.platform !== 'win32') symlinkSync('../conn/index.js', join(tree, 'node_modules', '.bin', 'conn'));
    const locks = join(base, 'locks');
    mkdirSync(locks);
    writeFileSync(join(locks, 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/conn': { version: '1.0.0', bin: { conn: 'index.js' } } } }));
    writeFileSync(join(locks, 'connector-files.json'), JSON.stringify({ formatVersion: 1, algorithm: 'sha256', packages: {
      'node_modules/conn': { version: '1.0.0', files: Object.fromEntries(Object.entries(files).map(([p, c]) => [p, sha(c)])) } } }));
    const lines: string[] = [];
    const r = await checkShippedProgram({ npmPackage: 'conn' }, tree, { lockDir: locks, enforce: true, log: (l) => lines.push(l), home: join(base, 'home') });
    expect(r.reason).toBeNull();
    expect(lines.join('\n')).toMatch(/flat install of an earlier gateway/);
  });
});
