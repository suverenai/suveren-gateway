/** npm, the Windows installer and the Docker image ship one and the same profile catalog: an exact commit, never a branch. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(fileURLToPath(new URL(`../../../../${path}`, import.meta.url)), 'utf8');
const workflowPin = (path: string): string | undefined =>
  /repository: humanagencyprotocol\/hap-profiles\n(?: +#.*\n)* +ref: (\S+)\n/.exec(read(path))?.[1];

describe('the profile catalog a release ships', () => {
  it('is the same full commit in every release build', () => {
    const npm = workflowPin('.github/workflows/publish-npm.yml');
    expect(npm).toMatch(/^[0-9a-f]{40}$/);
    expect(workflowPin('.github/workflows/publish-windows.yml')).toBe(npm);
    expect(/^ARG HAP_PROFILES_REF=(\S+)$/m.exec(read('Dockerfile'))?.[1]).toBe(npm);
  });
});
