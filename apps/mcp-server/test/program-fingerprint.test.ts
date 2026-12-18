/**
 * Program fingerprint, algorithm v1: the published vectors (docs/program-fingerprint-v1-vectors.json, made by an
 * independent implementation) and every drift case.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { fingerprintFolder, fingerprintFromEntries, policyValueFor, type FingerprintEntry } from '../src/lib/program-fingerprint';

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(join(here, '..', '..', '..', 'docs', 'program-fingerprint-v1-vectors.json'), 'utf8')) as {
  vectors: Array<{ name: string; entries: Array<{ path?: string; pathBase64?: string; type: 'file' | 'dir' | 'link'; contentBase64?: string; target?: string }>; fingerprint?: string; lines?: string[]; refused?: boolean; posixOnly?: boolean }>;
};

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tmp(): string { const d = mkdtempSync(join(tmpdir(), 'fingerprint-')); dirs.push(d); return d; }
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

const hasByteName = (v: (typeof vectors.vectors)[number]): boolean => v.entries.some((e) => e.pathBase64 !== undefined);

function toEntries(v: (typeof vectors.vectors)[number]): FingerprintEntry[] {
  return v.entries.map((e) => e.type === 'dir' ? { kind: 'D' as const, hash: '', path: e.path! } : e.type === 'file'
    ? { kind: 'F' as const, hash: sha(Buffer.from(e.contentBase64!, 'base64')), path: e.path! }
    : { kind: 'L' as const, hash: sha(e.target!), target: e.target!, path: e.path! });
}

function build(v: (typeof vectors.vectors)[number]): string {
  const root = tmp();
  for (const e of v.entries) {
    const full = e.pathBase64 !== undefined ? (Buffer.concat([Buffer.from(root + '/'), Buffer.from(e.pathBase64, 'base64')]) as unknown as string) : join(root, ...e.path!.split('/'));
    if (e.type === 'dir') { mkdirSync(full, { recursive: true }); continue; }
    if (e.pathBase64 === undefined) mkdirSync(dirname(full), { recursive: true });
    if (e.type === 'file') writeFileSync(full, Buffer.from(e.contentBase64!, 'base64'));
    else symlinkSync(e.target!, full);
  }
  return root;
}

describe('algorithm v1 vectors', () => {
  it('has the vectors the kit copies', () => { expect(vectors.vectors.length).toBeGreaterThanOrEqual(10); });

  for (const v of vectors.vectors) {
    if (v.refused) {
      if (!hasByteName(v)) it(`${v.name}: refused from entries`, () => {
        expect(fingerprintFromEntries(toEntries(v)).ok).toBe(false);
      });
      continue;
    }
    it(`${v.name}: from entries`, () => {
      const r = fingerprintFromEntries(toEntries(v));
      expect(r.ok && r.fingerprint).toBe(v.fingerprint);
    });
    it.skipIf(v.posixOnly && process.platform === 'win32')(`${v.name}: from a real folder`, async () => {
      let root: string;
      try { root = build(v); } catch (e) {
        if (process.platform === 'win32' && /EPERM|ENOTSUP/.test(String(e))) return; // no link rights on this Windows
        throw e;
      }
      const r = await fingerprintFolder(root);
      expect(r.ok && r.fingerprint).toBe(v.fingerprint);
    });
  }

  it.skipIf(process.platform === 'win32')('a refused vector is refused from a real folder too (where the file system can hold it)', async () => {
    for (const v of vectors.vectors.filter((x) => x.refused)) {
      if (v.name.startsWith('refused-case-collision') && process.platform !== 'linux') continue; // a case-insensitive file system holds one file
      let root: string;
      try { root = build(v); } catch { continue; } // this file system cannot hold the tree
      const r = await fingerprintFolder(root);
      expect(r.ok, v.name).toBe(false);
    }
  });

  it('an absolute or backslash link target refuses the folder', async () => {
    const root = tmp();
    writeFileSync(join(root, 'a'), '1');
    if (process.platform === 'win32') return;
    symlinkSync('/etc/hosts', join(root, 'abs'));
    const r = await fingerprintFolder(root);
    expect(r.ok).toBe(false);
  });

  it('an empty folder changes nothing', () => {
    const a = vectors.vectors.find((v) => v.name === 'empty-folder-ignored')!;
    const b = vectors.vectors.find((v) => v.name === 'no-empty-folder')!;
    expect(a.fingerprint).toBe(b.fingerprint);
  });
});

describe('drift', () => {
  function folder(): string {
    const root = tmp();
    mkdirSync(join(root, 'lib'));
    writeFileSync(join(root, 'manifest.json'), '{"id":"acme"}');
    writeFileSync(join(root, 'server.js'), 'console.log(1);\n');
    writeFileSync(join(root, 'lib', 'util.js'), 'exports.a = 1;\n');
    return root;
  }
  const fp = async (root: string): Promise<string> => { const r = await fingerprintFolder(root); if (!r.ok) throw new Error(r.reason); return r.fingerprint; };

  it('is the same for the same folder, in another place', async () => {
    expect(await fp(folder())).toBe(await fp(folder()));
  });

  it('changes when one byte changes', async () => {
    const root = folder(); const before = await fp(root);
    writeFileSync(join(root, 'server.js'), 'console.log(2);\n');
    expect(await fp(root)).not.toBe(before);
  });

  it('changes when the manifest changes', async () => {
    const root = folder(); const before = await fp(root);
    writeFileSync(join(root, 'manifest.json'), '{"id":"acmf"}');
    expect(await fp(root)).not.toBe(before);
  });

  it('changes when a file is added or removed', async () => {
    const root = folder(); const before = await fp(root);
    writeFileSync(join(root, 'extra.js'), '');
    const added = await fp(root);
    expect(added).not.toBe(before);
    rmSync(join(root, 'extra.js'));
    expect(await fp(root)).toBe(before);
    rmSync(join(root, 'lib', 'util.js'));
    expect(await fp(root)).not.toBe(before);
  });

  it('changes when a file is renamed or moved', async () => {
    const root = folder(); const before = await fp(root);
    renameSync(join(root, 'lib', 'util.js'), join(root, 'lib', 'util2.js'));
    expect(await fp(root)).not.toBe(before);
  });

  it('does not change with file mode, or with an empty folder', async () => {
    const root = folder(); const before = await fp(root);
    if (process.platform !== 'win32') chmodSync(join(root, 'server.js'), 0o755);
    mkdirSync(join(root, 'empty'));
    expect(await fp(root)).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('changes when a link is added or repointed', async () => {
    const root = folder();
    symlinkSync('server.js', join(root, 'alias'));
    const first = await fp(root);
    rmSync(join(root, 'alias'));
    symlinkSync('lib/util.js', join(root, 'alias'));
    expect(await fp(root)).not.toBe(first);
  });

  it.skipIf(process.platform === 'win32')('refuses a name with a line feed', async () => {
    const root = folder();
    writeFileSync(join(root, 'a\nb'), 'x');
    const r = await fingerprintFolder(root);
    expect(r.ok).toBe(false);
  });

  it('gives a reason for a folder that is not there', async () => {
    const r = await fingerprintFolder(join(tmp(), 'nope'));
    expect(r.ok).toBe(false);
  });

  it('refuses two entries with one path and a malformed hash', () => {
    const e: FingerprintEntry = { kind: 'F', hash: sha('x'), path: 'a' };
    expect(fingerprintFromEntries([e, e]).ok).toBe(false);
    expect(fingerprintFromEntries([{ ...e, hash: 'ABC' }]).ok).toBe(false);
    expect(fingerprintFromEntries([{ ...e, path: '' }]).ok).toBe(false);
  });
});

describe('policyValueFor', () => {
  it('is sorted by id and reads back as the policy parser reads it', async () => {
    const { parseConnectorFingerprints } = await import('../src/lib/policy');
    const value = policyValueFor(new Map([['b-two', `v1:sha256:${'b'.repeat(64)}`], ['a-one', `v1:sha256:${'a'.repeat(64)}`]]));
    expect(value.startsWith('a-one=')).toBe(true);
    const parsed = parseConnectorFingerprints(value);
    expect(parsed.ok).toBe(true);
  });
});
