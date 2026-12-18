/**
 * The flat connector install an older gateway made is removed once a tree is active; without a tree it is the install.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newTree, removeOldTrees, switchTo } from '../src/lib/connector-tree';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function integrations(): string {
  const d = mkdtempSync(join(tmpdir(), 'tree-flat-'));
  dirs.push(d);
  mkdirSync(join(d, 'node_modules', 'old-dep'), { recursive: true });
  writeFileSync(join(d, 'node_modules', 'old-dep', 'index.js'), '');
  writeFileSync(join(d, 'package.json'), '{}');
  return d;
}

describe('removeOldTrees and the old flat install', () => {
  it('removes node_modules beside the trees once a tree is active, and keeps the install files', () => {
    const d = integrations();
    const t = newTree(d);
    mkdirSync(join(t.root, 'node_modules'));
    switchTo(d, t.name);
    const lines: string[] = [];
    removeOldTrees(d, (l) => lines.push(l));
    expect(existsSync(join(d, 'node_modules'))).toBe(false);
    expect(existsSync(join(t.root, 'node_modules'))).toBe(true);
    expect(existsSync(join(d, 'package.json'))).toBe(true);
    expect(lines.join('\n')).toMatch(/removed the old flat connector install/);
  });

  it('leaves it alone when there is no tree: then it is the install itself (Docker, Windows installer)', () => {
    const d = integrations();
    removeOldTrees(d);
    expect(existsSync(join(d, 'node_modules', 'old-dep', 'index.js'))).toBe(true);
  });
});
