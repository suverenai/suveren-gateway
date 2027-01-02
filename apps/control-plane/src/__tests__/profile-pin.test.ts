/** Every build and every CI job takes one and the same profile catalog: an exact commit, never a branch. So CI tests what a release ships. */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
// A Windows checkout may have CRLF.
const read = (path: string): string => readFileSync(root + path, 'utf8').replace(/\r\n/g, '\n');
const all = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map(m => m[1]!);

describe('the profile catalog', () => {
  const workflows = readdirSync(`${root}.github/workflows`).filter(f => /\.ya?ml$/.test(f));
  const dockerfile = read('Dockerfile');
  const pins = all(dockerfile, /^ARG HAP_PROFILES_REF=(\S*)$/gm);

  it('is one full commit in the Dockerfile, and the image is built from it', () => {
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatch(/^[0-9a-f]{40}$/);
    expect(all(dockerfile, /(hap-profiles\.git .*)/g)).toEqual(['hap-profiles.git "$HAP_PROFILES_REF" \\']);
  });

  it('is the same commit in every workflow that takes it', () => {
    const taken = workflows.flatMap(f => {
      const text = read(`.github/workflows/${f}`);
      const named = all(text, /(humanagencyprotocol\/hap-profiles)/g).length;
      const refs = all(text, /repository: humanagencyprotocol\/hap-profiles\n(?: +#.*\n)* +ref: (\S+)/g);
      expect(refs, `${f}: every checkout of hap-profiles names the commit`).toHaveLength(named);
      return refs.map(ref => ({ f, ref }));
    });
    expect(taken.map(t => t.f)).toEqual(expect.arrayContaining(['publish-npm.yml', 'publish-windows.yml']));
    expect(taken.filter(t => t.ref !== pins[0])).toEqual([]);
  });
});
