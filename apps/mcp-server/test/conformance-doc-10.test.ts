/**
 * docs/CONFORMANCE.md, the sentences the owner approved in the 1.0 text round (2026-12-29, items 49, 59, 62, 64, 69 and the
 * stated limits), pinned verbatim so a later edit is deliberate.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const doc = readFileSync(join(import.meta.dirname, '..', '..', '..', 'docs', 'CONFORMANCE.md'), 'utf8');

describe('CONFORMANCE.md: the approved 1.0 sentences', () => {
  for (const s of [
    // 49.1
    'At start the Gateway asks the Authority Server which protocol versions it speaks. Until it gets an answer, it refuses every gated action and retries. A server without the compatibility endpoint counts as incompatible, and an incompatible server is checked again every 10 minutes.',
    // 59
    'The record the AI links with `_source` is read by the gateway for the approval card without the mandate\'s read limits (read access, age, scope). It is shown on the card only, marked as linked by the AI, never returned to the AI. In a team, a colleague\'s card can show a record the owner\'s read limits would not let the AI read.',
    // 62
    'so a removed colleague no longer counts once the Authority Server delivers the admin\'s signed removal. A list carries no expiry: an Authority Server that keeps serving the older list keeps a removed colleague counting until a gateway sees the newer one.',
    // 64.1 / 64.2
    'The account whose AI asked never counts. Accounts are counted, not people: a team admin who signs up a second account and adds it to the member list can approve their own AI\'s request.',
    // 69
    'Since Authority Server 0.6.2, cumulative bounds are counted per area across profile versions: two mandates under `records@0.5` and `records@0.6` share one budget.',
    // stated limits
    'A harmful connector is not fully contained in 1.0.',
    'can sign an approval the Authority Server accepts without a touch. The Authority Server cannot tell.',
    'Whoever controls that address could ship code that approves, gives a mandate or adds a device with one Face ID touch, without showing you what it signs.',
    'On requests from older gateways or under v0.7 mandates, the card cannot check its values on this computer: they come from the Authority Server as it sent them.',
    'On Windows, the journal\'s protection against a power cut was not tested with a real power cut.',
  ]) it(s.slice(0, 60), () => expect(doc).toContain(s));

  it('the untrue sentences are gone', () => {
    for (const s of [
      'even if the Authority Server still counts them',
      'The person whose AI asked never counts.',
      'it does not pin the highest grant version it has seen',
      'the compatibility check at start is best-effort',
      'If it cannot check, it says so and refuses changes until it can.',
    ]) expect(doc).not.toContain(s);
  });
});
