import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimFragment } from '../../../../bundle/lib/claim-fragment.mjs';

describe('`suveren-gateway open` carries the first-start code in the address fragment', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'claim-fragment-'));
  it('builds #claim= from the waiting code', () => {
    const d = dir(); writeFileSync(join(d, 'first-start-claim'), '7C615-02A42\n');
    expect(claimFragment(d)).toBe('#claim=7C615-02A42');
  });
  it('is empty with no code, after the gateway was claimed, and for anything that is not a plain code', () => {
    expect(claimFragment(dir())).toBe('');
    const claimed = dir(); writeFileSync(join(claimed, 'first-start-claim'), 'ABCDE-12345'); writeFileSync(join(claimed, 'first-start-claimed.json'), '{}');
    expect(claimFragment(claimed)).toBe('');
    const odd = dir(); writeFileSync(join(odd, 'first-start-claim'), 'x&y=1 "');
    expect(claimFragment(odd)).toBe('');
  });
});
