import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimFragment, openerFragment } from '../../../../bundle/lib/claim-fragment.mjs';
import { consumeOpener } from '../../../../bundle/lib/first-start-opener.mjs';
import { readFileSync, statSync } from 'node:fs';

describe('`suveren-gateway open` carries the first-start code in the address fragment', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'claim-fragment-'));
  it('builds #claim= from the waiting code', () => {
    const d = dir(); writeFileSync(join(d, 'first-start-claim'), '7C615-02A42\n');
    expect(claimFragment(d)).toBe('#claim=7C615-02A42');
  });
  it('is empty with no code and for anything that is not a plain code', () => {
    expect(claimFragment(dir())).toBe('');
    const odd = dir(); writeFileSync(join(odd, 'first-start-claim'), 'x&y=1 "');
    expect(claimFragment(odd)).toBe('');
  });
  it('carries the code of a claimed gateway while the code still waits: a page closed after Connect resumes with it (the control plane removes the file once nothing can resume)', () => {
    const claimed = dir(); writeFileSync(join(claimed, 'first-start-claim'), 'ABCDE-12345'); writeFileSync(join(claimed, 'first-start-claimed.json'), '{}');
    expect(claimFragment(claimed)).toBe('#claim=ABCDE-12345');
  });
  it('the opener for the browser: #open=TOKEN, never the code; only its hash is kept (owner-only); single use; ends', () => {
    expect(openerFragment(dir())).toBe('');
    const d = dir(); writeFileSync(join(d, 'first-start-claim'), 'ABCDE-12345');
    const f = openerFragment(d);
    expect(f).toMatch(/^#open=[A-Za-z0-9_-]{32}$/);
    expect(f).not.toContain('ABCDE');
    const token = f.slice('#open='.length);
    const stored = readFileSync(join(d, 'first-start-opener.json'), 'utf8');
    expect(stored).not.toContain(token);
    expect(stored).not.toContain('ABCDE-12345');
    if (process.platform !== 'win32') expect(statSync(join(d, 'first-start-opener.json')).mode & 0o777).toBe(0o600);
    expect(consumeOpener(d, token)).toBe(true);
    expect(consumeOpener(d, token)).toBe(false);
    const late = openerFragment(d, 1000).slice('#open='.length);
    expect(consumeOpener(d, late, Date.now() + 2000)).toBe(false);
  });
});
