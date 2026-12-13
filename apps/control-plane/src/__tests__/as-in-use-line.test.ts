/**
 * The line that names the Authority Server on every start (bundle/lib/as-in-use-words.mjs): the CLI's `start`/`restart`
 * and the log's first lines (bundle/server.js). The real CLI and server.js are run in the bundle smoke test and by hand;
 * here the words and where the address came from.
 */
import { describe, it, expect } from 'vitest';
import { asInUseLine } from '../../../../bundle/lib/as-in-use-words.mjs';

describe('asInUseLine', () => {
  it('names the address and where it came from', () => {
    const url = 'https://as.example-company.com';
    expect(asInUseLine(url, 'policy')).toContain(url);
    const lines = (['policy', 'env', 'saved', 'install'] as const).map((s) => asInUseLine(url, s));
    expect(new Set(lines).size).toBe(4);
    for (const l of lines) expect(l).toMatch(/^Authority Server: https:\/\/as\.example-company\.com \(.+\)$/);
  });

  it('has the approved words (2026-12-13)', () => {
    const url = 'https://as.example-company.com';
    expect(asInUseLine(url, 'policy')).toBe(`Authority Server: ${url} (set by IT)`);
    expect(asInUseLine(url, 'env')).toBe(`Authority Server: ${url} (from SUVEREN_AS_URL)`);
    expect(asInUseLine(url, 'saved')).toBe(`Authority Server: ${url} (saved on this computer)`);
    expect(asInUseLine(url, 'install')).toBe(`Authority Server: ${url} (set by the installer)`);
  });

  it('no address: no line (the start prints its own hint)', () => {
    expect(asInUseLine(undefined, 'none')).toBeNull();
    expect(asInUseLine('', 'none')).toBeNull();
  });
});
