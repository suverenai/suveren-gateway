import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findInstallScripts, unallowedInstallScripts } from '../../../../bundle/lib/install-scripts.mjs';

function pkg(nm: string, path: string[], json: Record<string, unknown>, files: string[] = []) {
  const dir = join(nm, ...path);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(json));
  for (const f of files) writeFileSync(join(dir, f), '');
}

describe('install-time scripts are found in the installed tree', () => {
  const nm = join(mkdtempSync(join(tmpdir(), 'install-scripts-')), 'node_modules');
  pkg(nm, ['plain'], { name: 'plain', version: '1.0.0', scripts: { test: 'vitest' } });
  pkg(nm, ['@scope', 'post'], { name: '@scope/post', version: '2.0.0', scripts: { postinstall: 'node setup.js' } });
  pkg(nm, ['native'], { name: 'native', version: '3.0.0' }, ['binding.gyp']);
  pkg(nm, ['native-prebuilt'], { name: 'native-prebuilt', version: '1.0.0', scripts: { install: 'prebuild-install || node-gyp rebuild' } }, ['binding.gyp']);
  pkg(nm, ['outer', 'node_modules', 'inner'], { name: 'inner', version: '0.1.0', scripts: { preinstall: 'echo hi' } });
  pkg(nm, ['outer'], { name: 'outer', version: '1.0.0' });
  pkg(nm, ['empty-hook'], { name: 'empty-hook', version: '1.0.0', scripts: { postinstall: '' } });

  it('finds postinstall (also in a scope), binding.gyp without an install script, install, and a nested package; not plain or empty hooks', () => {
    const names = findInstallScripts(nm).map((p: { name: string }) => p.name).sort();
    expect(names).toEqual(['@scope/post', 'inner', 'native', 'native-prebuilt']);
  });
  it('lets only an allowlisted name@version through', () => {
    const left = unallowedInstallScripts(nm, ['@scope/post@2.0.0', 'inner@0.1.0']).map((p: { name: string }) => p.name).sort();
    expect(left).toEqual(['native', 'native-prebuilt']);
    expect(unallowedInstallScripts(nm, ['@scope/post@9.9.9']).map((p: { name: string }) => p.name)).toContain('@scope/post');
  });
});
