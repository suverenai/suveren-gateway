/** approved-args-store.ts: the sealed copy of approved arguments kept for the crash window (re-check R2 F1). */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ApprovedArgsStore, APPROVED_ARGS_FILE } from '../src/lib/approved-args-store';
import { hashToolArgs } from '../src/lib/execution-journal';

const tmp = () => mkdtempSync(join(tmpdir(), 'hap-approved-args-'));
const ARGS = { to: 'kunde@example.com', body: 'secret text' };

describe('ApprovedArgsStore', () => {
  it('keeps nothing without the vault key, and never writes plaintext', () => {
    const d = tmp();
    const s = new ApprovedArgsStore(d);
    expect(s.put({ proposalId: 'p1', tool: 'mail__send', toolArgs: ARGS })).toBe(false);
    expect(existsSync(join(d, APPROVED_ARGS_FILE))).toBe(false);
    rmSync(d, { recursive: true, force: true });
  });

  it('seals the copy; another process with the same key reads it back only under the matching hash', () => {
    const d = tmp();
    const key = randomBytes(32);
    const a = new ApprovedArgsStore(d); a.setVaultKey(key);
    expect(a.put({ proposalId: 'p1', tool: 'mail__send', toolArgs: ARGS })).toBe(true);
    expect(readFileSync(join(d, APPROVED_ARGS_FILE), 'utf8')).not.toContain('secret text');
    const b = new ApprovedArgsStore(d); b.setVaultKey(key);
    expect(b.get('p1', hashToolArgs(ARGS))).toEqual(ARGS);
    expect(b.get('p1', hashToolArgs({ ...ARGS, to: 'other@example.com' }))).toBeUndefined();
    const wrong = new ApprovedArgsStore(d); wrong.setVaultKey(randomBytes(32));
    expect(wrong.get('p1', hashToolArgs(ARGS))).toBeUndefined();
    rmSync(d, { recursive: true, force: true });
  });

  it('delete removes the copy, and the file once it is empty', () => {
    const d = tmp();
    const s = new ApprovedArgsStore(d); s.setVaultKey(randomBytes(32));
    s.put({ proposalId: 'p1', tool: 't', toolArgs: ARGS });
    s.delete('p1');
    expect(s.get('p1', hashToolArgs(ARGS))).toBeUndefined();
    expect(existsSync(join(d, APPROVED_ARGS_FILE))).toBe(false);
    rmSync(d, { recursive: true, force: true });
  });

  it('a copy older than the keep window is dropped at the next write', () => {
    const d = tmp();
    const s = new ApprovedArgsStore(d); s.setVaultKey(randomBytes(32));
    const now = Math.floor(Date.now() / 1000);
    s.put({ proposalId: 'old', tool: 't', toolArgs: ARGS }, now - 26 * 3600);
    s.put({ proposalId: 'new', tool: 't', toolArgs: ARGS }, now);
    expect(s.get('old', hashToolArgs(ARGS))).toBeUndefined();
    expect(s.get('new', hashToolArgs(ARGS))).toEqual(ARGS);
    rmSync(d, { recursive: true, force: true });
  });

  it('an unreadable file gives no copy (a resume then says nothing ran), never a guess', () => {
    const d = tmp();
    writeFileSync(join(d, APPROVED_ARGS_FILE), '{ torn');
    const s = new ApprovedArgsStore(d); s.setVaultKey(randomBytes(32));
    expect(s.get('p1', hashToolArgs(ARGS))).toBeUndefined();
    rmSync(d, { recursive: true, force: true });
  });
  it('a copy older than the resume limit is never used, also when an old file is put back (review F1)', () => {
    const d = tmp();
    const key = randomBytes(32);
    const s = new ApprovedArgsStore(d); s.setVaultKey(key);
    const now = Math.floor(Date.now() / 1000);
    s.put({ proposalId: 'p1', tool: 't', toolArgs: ARGS }, now - 24 * 60 * 60 - 60);
    expect(s.get('p1', hashToolArgs(ARGS), now)).toBeUndefined();
    s.put({ proposalId: 'p2', tool: 't', toolArgs: ARGS }, now);
    expect(s.get('p2', hashToolArgs(ARGS), now)).toEqual(ARGS);
    expect(s.get('p2', hashToolArgs(ARGS), now + 24 * 60 * 60 + 60)).toBeUndefined();
    rmSync(d, { recursive: true, force: true });
  });

  it('says it is not ready without the key or with a file it cannot open, so a resume waits (review F2)', () => {
    const d = tmp();
    const s = new ApprovedArgsStore(d);
    expect(s.ready()).toBe(false);
    s.setVaultKey(randomBytes(32));
    expect(s.ready()).toBe(true);
    s.put({ proposalId: 'p1', tool: 't', toolArgs: ARGS });
    const other = new ApprovedArgsStore(d); other.setVaultKey(randomBytes(32));
    expect(other.ready()).toBe(false);
    rmSync(d, { recursive: true, force: true });
  });
});
