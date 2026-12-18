/** An entry named `__MACOSX` (folder, file or link, at any depth) refuses the folder with a reason that says to remove it. */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerprintFolder, fingerprintFromEntries } from '../src/lib/program-fingerprint';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function folder(): string {
  const d = mkdtempSync(join(tmpdir(), 'fp-macosx-'));
  dirs.push(d);
  writeFileSync(join(d, 'manifest.json'), '{}\n');
  return d;
}
const HASH = 'a'.repeat(64);

describe('__MACOSX refuses the folder', () => {
  it('a folder at the top, a nested folder, a file and a link, from a real folder', async () => {
    const cases: Array<[string, (d: string) => void]> = [
      ['top folder', (d) => { mkdirSync(join(d, '__MACOSX')); writeFileSync(join(d, '__MACOSX', '._manifest.json'), 'x'); }],
      ['empty folder', (d) => mkdirSync(join(d, '__MACOSX'))],
      ['nested folder', (d) => { mkdirSync(join(d, 'a', '__MACOSX'), { recursive: true }); writeFileSync(join(d, 'a', '__MACOSX', 'x.js'), 'x'); }],
      ['file', (d) => { mkdirSync(join(d, 'plugins')); writeFileSync(join(d, 'plugins', '__MACOSX'), 'x'); }],
      ['link', (d) => symlinkSync('manifest.json', join(d, '__MACOSX'))],
    ];
    for (const [name, make] of cases) {
      const d = folder();
      make(d);
      const r = await fingerprintFolder(d);
      expect(r.ok, name).toBe(false);
      if (!r.ok) expect(r.reason, name).toMatch(/__MACOSX.*Remove it/);
    }
  });

  it('from entries: every kind, at any depth', () => {
    for (const kind of ['F', 'L', 'D'] as const) {
      for (const path of ['__MACOSX', '__MACOSX/x', 'a/__MACOSX', 'a/__MACOSX/b']) {
        const r = fingerprintFromEntries([{ kind, hash: kind === 'D' ? '' : HASH, path, target: kind === 'L' ? 'x' : undefined }]);
        expect(r.ok, `${kind} ${path}`).toBe(false);
      }
    }
  });

  it('a similar name is an ordinary name', () => {
    const r = fingerprintFromEntries([{ kind: 'F', hash: HASH, path: '__MACOSX2/x' }, { kind: 'F', hash: HASH, path: 'a__MACOSX' }]);
    expect(r.ok).toBe(true);
  });
});
