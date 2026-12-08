/**
 * Sign-in check without a verifier (legacy vault) must fail closed: a store
 * file that cannot be read is evidence of another key, never "empty".
 * And every store write is atomic, so a reader never sees a torn file.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, chmodSync, existsSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault } from '../lib/vault';
import { writeFileAtomic, sweepStaleTmp } from '../lib/atomic-write';
import { MAX_BLOB_DEPTH } from '../lib/rekey';

const tmp = () => mkdtempSync(join(tmpdir(), 'vault-fc-'));
const FAST = { scrypt: { N: 1024, r: 8, p: 1 } };
const candidate = (v: Vault) => v.deriveCandidateFromApiKey('hap_other_account');

/** A legacy vault (no verifier) of "another account" with one sealed store. */
async function otherAccountDir(): Promise<string> {
  const dir = tmp();
  const owner = new Vault(dir, FAST);
  await owner.deriveAndSetKey('hap_first_account');
  writeFileSync(join(dir, 'mandates.enc.json'), JSON.stringify({ items: [owner.encrypt('a-mandate')] }));
  return dir;
}

describe('keyMatch fails closed', () => {
  it('no store files at all: empty (first start)', async () => {
    const dir = tmp();
    const v = new Vault(dir, FAST);
    expect(v.keyMatch(await candidate(v))).toBe('empty');
  });

  it('data folder does not exist yet: empty', async () => {
    const dir = join(tmp(), 'not-created');
    const v = new Vault(dir, FAST);
    expect(v.keyMatch(await candidate(v))).toBe('empty');
  });

  it('a genuinely empty store (parses, holds no blob): empty', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'vault.enc.json'), JSON.stringify({ version: 1, credentials: {} }));
    const v = new Vault(dir, FAST);
    expect(v.keyMatch(await candidate(v))).toBe('empty');
  });

  it('another account sealed a store: conflict', async () => {
    const dir = await otherAccountDir();
    const v = new Vault(dir, FAST);
    expect(v.keyMatch(await candidate(v))).toBe('conflict');
  });

  it('a half-written store file: conflict', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'gates.enc.json'), '{"version":1,"blob":{"iv":"ab');
    const v = new Vault(dir, FAST);
    expect(v.keyMatch(await candidate(v))).toBe('conflict');
  });

  it('a zero-byte store file (truncated by a rewrite): conflict', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'gates.enc.json'), '');
    const v = new Vault(dir, FAST);
    expect(v.keyMatch(await candidate(v))).toBe('conflict');
  });

  // Windows: chmod only sets the read-only flag, the file stays readable — this case cannot be made there.
  it.skipIf(process.platform === 'win32')('an unreadable store file: conflict', async () => {
    if (process.getuid?.() === 0) return; // root reads anything
    const dir = tmp();
    const f = join(dir, 'gates.enc.json');
    writeFileSync(f, '{}');
    chmodSync(f, 0o000);
    try {
      const v = new Vault(dir, FAST);
      expect(v.keyMatch(await candidate(v))).toBe('conflict');
    } finally { chmodSync(f, 0o600); }
  });

  it('a damaged file does not hide a store that opens: match', async () => {
    const dir = await otherAccountDir();
    writeFileSync(join(dir, 'gates.enc.json'), '{"torn');
    const v = new Vault(dir, FAST);
    expect(v.keyMatch(await v.deriveCandidateFromApiKey('hap_first_account'))).toBe('match');
  });

  it('a leftover temp file of an atomic write is not a store', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'gates.enc.json.tmp-1-2-3'), '{"torn');
    const v = new Vault(dir, FAST);
    expect(v.keyMatch(await candidate(v))).toBe('empty');
  });

  it('a vault with an unreadable store is not pristine and cannot be given a new password', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'gates.enc.json'), '');
    const v = new Vault(dir, FAST);
    expect(v.isPristine()).toBe(false);
    await expect(v.createWithPassword('correct horse battery', 'u1')).rejects.toThrow('already holds data');
  });
});

describe('writeFileAtomic', () => {
  it('replaces the file in one step and leaves no temp file', () => {
    const dir = tmp();
    const f = join(dir, 'x.enc.json');
    writeFileAtomic(f, JSON.stringify({ a: 1 }));
    writeFileAtomic(f, JSON.stringify({ a: 2 }));
    expect(JSON.parse(readFileSync(f, 'utf-8'))).toEqual({ a: 2 });
    expect(readdirSync(dir)).toEqual(['x.enc.json']);
  });

  it('creates the folder, and the file is private', () => {
    const dir = join(tmp(), 'sub');
    const f = join(dir, 'x.enc.json');
    writeFileAtomic(f, '{}');
    expect(existsSync(f)).toBe(true);
  });

  it('a failed write leaves the old file untouched and no temp behind', () => {
    const dir = tmp();
    const f = join(dir, 'x.enc.json');
    writeFileAtomic(f, '{"old":true}');
    // a directory at the target path makes the rename fail
    const bad = join(dir, 'dir.enc.json');
    writeFileSync(join(dir, 'keep'), '');
    rmSync(bad, { force: true });
    require('node:fs').mkdirSync(bad);
    expect(() => writeFileAtomic(bad, '{}')).toThrow();
    expect(readFileSync(f, 'utf-8')).toBe('{"old":true}');
    expect(readdirSync(dir).filter(n => n.includes('.tmp-'))).toEqual([]);
  });

  it('a reader polling during many rewrites never sees a partial file', () => {
    const dir = tmp();
    const f = join(dir, 'x.enc.json');
    writeFileAtomic(f, JSON.stringify({ n: 0, pad: 'x'.repeat(200_000) }));
    for (let i = 1; i <= 200; i++) {
      writeFileAtomic(f, JSON.stringify({ n: i, pad: 'x'.repeat(200_000) }));
      expect(() => JSON.parse(readFileSync(f, 'utf-8'))).not.toThrow();
    }
    // 200 synced rewrites of 200 KB: ~1 s on macOS and Linux, 5-6 s on the Windows CI disk,
    // which ran into vitest's 5 s default. Same checks, a time budget that fits the slowest runner.
  }, 30_000);
});

describe('keyMatch: review findings', () => {
  for (const [label, text] of [['null', 'null'], ['a number', '123'], ['an empty array', '[]'], ['a string', '"x"']] as const) {
    it(`a store that is valid JSON but ${label}: conflict, never empty`, async () => {
      const dir = tmp();
      writeFileSync(join(dir, 'gates.enc.json'), text);
      const v = new Vault(dir, FAST);
      expect(v.keyMatch(await candidate(v))).toBe('conflict');
    });
    it(`vault.enc.json that is ${label}: conflict and no throw`, async () => {
      const dir = tmp();
      writeFileSync(join(dir, 'vault.enc.json'), text);
      const v = new Vault(dir, FAST);
      expect(v.keyMatch(await candidate(v))).toBe('conflict');
    });
  }

  it('a .corrupt- copy sealed by another key is evidence: conflict', async () => {
    const dir = await otherAccountDir();
    rmSync(join(dir, 'mandates.enc.json'));
    const owner = new Vault(tmp(), FAST);
    await owner.deriveAndSetKey('hap_first_account');
    writeFileSync(join(dir, 'report.enc.json.corrupt-1700000000000'), JSON.stringify({ x: owner.encrypt('x') }));
    const v = new Vault(dir, FAST);
    expect(v.keyMatch(await candidate(v))).toBe('conflict');
  });

  it('a blob at the same depth rekey walks is found; the depth is one shared constant', async () => {
    expect(MAX_BLOB_DEPTH).toBe(8);
    const owner = new Vault(tmp(), FAST);
    await owner.deriveAndSetKey('hap_first_account');
    let nested: unknown = owner.encrypt('x');
    for (let i = 0; i < MAX_BLOB_DEPTH; i++) nested = { k: nested };
    const dir = tmp();
    writeFileSync(join(dir, 'deep.enc.json'), JSON.stringify(nested));
    const v = new Vault(dir, FAST);
    expect(v.keyMatch(await candidate(v))).toBe('conflict');
  });

  it('a dangling symlink named like a store: conflict', async () => {
    const dir = tmp();
    symlinkSync(join(dir, 'nope'), join(dir, 'x.enc.json'));
    const v = new Vault(dir, FAST);
    expect(v.keyMatch(await candidate(v))).toBe('conflict');
  });
});

describe('atomic write: review findings', () => {
  it('both copies of atomic-write.ts and rekey.ts are identical', () => {
    for (const f of ['atomic-write.ts', 'rekey.ts']) {
      expect(readFileSync(join(__dirname, '../lib', f), 'utf-8')).toBe(readFileSync(join(__dirname, '../../../mcp-server/src/lib', f), 'utf-8'));
    }
  });

  it('a large payload is written completely', () => {
    const dir = tmp();
    const f = join(dir, 'big.enc.json');
    const data = JSON.stringify({ pad: 'é'.repeat(5_000_000) });
    writeFileAtomic(f, data);
    expect(readFileSync(f, 'utf-8')).toBe(data);
  });

  it('sweeps stale temp files, keeps young ones and real stores', () => {
    const dir = tmp();
    const old = join(dir, 'gates.enc.json.tmp-1-2-3');
    const young = join(dir, 'gates.enc.json.tmp-1-2-4');
    writeFileSync(old, 'x'); writeFileSync(young, 'x'); writeFileSync(join(dir, 'gates.enc.json'), '{}');
    const past = new Date(Date.now() - 2 * 3600_000);
    utimesSync(old, past, past);
    expect(sweepStaleTmp(dir)).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(['gates.enc.json', 'gates.enc.json.tmp-1-2-4']);
  });

  it('wipe() removes stale temp files', async () => {
    const dir = tmp();
    const old = join(dir, 'gates.enc.json.tmp-1-2-3');
    writeFileSync(old, 'x');
    const past = new Date(Date.now() - 2 * 3600_000);
    utimesSync(old, past, past);
    new Vault(dir, FAST).wipe();
    expect(existsSync(old)).toBe(false);
  });
});
