/** Windows: a rename over a file a scanner holds open fails for a moment (EPERM/EACCES/EBUSY). */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ failures: 0, code: 'EPERM', calls: 0 }));
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>();
  return {
    ...real,
    renameSync: (a: string, b: string) => {
      state.calls++;
      if (state.failures > 0) { state.failures--; throw Object.assign(new Error(state.code), { code: state.code }); }
      return real.renameSync(a, b);
    },
  };
});
import { writeFileAtomic } from '../lib/atomic-write';

const tmp = () => mkdtempSync(join(tmpdir(), 'aw-retry-'));
beforeEach(() => { state.failures = 0; state.calls = 0; state.code = 'EPERM'; });

describe('writeFileAtomic rename retries', () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    it(`${code} twice, then it works`, () => {
      const dir = tmp(); const f = join(dir, 'a.enc.json');
      state.failures = 2; state.code = code;
      writeFileAtomic(f, '{"ok":true}');
      expect(readFileSync(f, 'utf-8')).toBe('{"ok":true}');
      expect(state.calls).toBe(3);
      expect(readdirSync(dir)).toEqual(['a.enc.json']);
    });
  }

  it('keeps failing: throws after the retries and removes the temp file', () => {
    const dir = tmp();
    state.failures = 99;
    expect(() => writeFileAtomic(join(dir, 'a.enc.json'), '{}')).toThrow();
    expect(state.calls).toBe(6);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('another error code is not retried', () => {
    const dir = tmp();
    state.failures = 99; state.code = 'ENOSPC';
    expect(() => writeFileAtomic(join(dir, 'a.enc.json'), '{}')).toThrow();
    expect(state.calls).toBe(1);
  });
});
