/**
 * docs/CONFORMANCE.md, four sentences the owner approved on 2026-12-28 (release 0.58.0), pinned verbatim so a later edit is deliberate.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const doc = readFileSync(join(import.meta.dirname, '..', '..', '..', 'docs', 'CONFORMANCE.md'), 'utf8');

describe('CONFORMANCE.md: the approved 0.58.0 sentences', () => {
  for (const s of [
    'runs a committed proposal only on device decisions it verified itself, before the ticket request. One refusal waits until after the ticket: if a decider is no longer on the verified member list, the Authority Server decides first; if it issues the ticket anyway, the action does not run and the proposal is closed as `not_run` (',
    'In Authority Server v0.5.0 and later.',
    'on the Gateway page, with device keys, approving needs a check bound to that proposal: Touch ID or Windows Hello, or the unlock password where neither is set up (since 0.57.0, `apps/control-plane/src/lib/approve-check.ts`)',
    'With a v0.8 mandate, the ticket and the approval answer count against the number of approvers the mandate signed, not against the team\'s current setting.',
  ]) it(s.slice(0, 60), () => expect(doc).toContain(s));

  it('the old sentences are gone', () => {
    for (const s of ['after the Authority Server issued the ticket and before the action runs', 'before the ticket request (`apps/mcp-server/src/tools/commitments.ts:307`', 'not yet in a release.', 'approving is a click inside the page session']) expect(doc).not.toContain(s);
  });
});
