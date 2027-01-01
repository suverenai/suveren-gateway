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
    // 59, corrected 2027-01-01: also the manifest-linked record and the history; kept as what was shown; never on a colleague's card
    'For the approval card, the gateway reads the record the AI links with `_source`, a record an argument named in the manifest links, and the customer\'s history from every connector that declares one, without the mandate\'s read limits (read access, age, scope)',
    'A colleague\'s card does not show them: they are read only on the computer that filed the request',
    // 62
    'so a removed colleague no longer counts once the Authority Server delivers the admin\'s signed removal. A list carries no expiry: an Authority Server that keeps serving the older list keeps a removed colleague counting until a gateway sees the newer one.',
    // 64.1 / 64.2
    'The account whose AI asked never counts. Accounts are counted, not people: a team admin who signs up a second account and adds it to the member list can approve their own AI\'s request.',
    // 69
    'Since Authority Server 0.6.2, cumulative bounds are counted per area across profile versions: two mandates under `records@0.5` and `records@0.6` share one budget.',
    // stated limits
    'A harmful connector is not fully contained. Each connector runs as you,',
    'A shipped connector whose files were changed does not start; on an npm install, a program running as you can also change the list it is checked against.',
    'can sign an approval the Authority Server accepts without a touch. The Authority Server cannot tell.',
    'Whoever controls that address could ship code that approves, gives a mandate or adds a device with one Face ID touch, without showing you what it signs.',
    'On requests from older gateways or under v0.7 mandates, the card has no values the gateway sealed for it. The Gateway page then shows only the values that match this Gateway\'s own reading of the arguments',
    'On Windows, the journal\'s protection against a power cut was not tested with a real power cut.',
  ]) it(s.slice(0, 60), () => expect(doc).toContain(s));

  it('the untrue sentences are gone', () => {
    for (const s of [
      'even if the Authority Server still counts them',
      'The person whose AI asked never counts.',
      'it does not pin the highest grant version it has seen',
      'the compatibility check at start is best-effort',
      'If it cannot check, it says so and refuses changes until it can.',
      // 2027-01-01: untrue at the branch head, or saying that 1.0 is out
      'a colleague\'s card can show a record',
      'the card cannot check its values on this computer',
      'not fully contained in 1.0',
      'Full separation comes in 1.1',
      'the core library emits `BOUND_EXCEEDED` for a scope',
      'The core library\'s display helper still differs',
      'The phone app remembers the newest grant version it has seen and refuses an older one.',
    ]) expect(doc).not.toContain(s);
  });
});

/**
 * Addendum 2 (owner, 2026-12-30): D5 replaces five decided sentences the review found untrue (items 48, 50, 52, 53, 68),
 * and R1b (Rec. A) states how the two halves check each other. Pinned verbatim in every file that carries them.
 */
const read = (...p: string[]) => readFileSync(join(import.meta.dirname, '..', '..', '..', ...p), 'utf8');
const security = read('docs', 'security.md');
const securityTop = read('SECURITY.md');

describe('addendum 2: D5 and R1b sentences', () => {
  const item50 = 'credentials are not in the environment a shipped connector starts with; custom and company connectors still get them there.';
  it('48: the page session reaches only the page\'s routes', () => {
    expect(security).toContain('reaches only the routes the page itself uses; it cannot request a ticket or change a device.');
    expect(security).not.toContain('cannot reach ticket, mandate or device routes');
  });
  it('50: only a shipped connector has no credentials in its environment (security.md, SECURITY.md, CONFORMANCE.md)', () => {
    for (const d of [security, securityTop, doc]) {
      expect(d).toContain(item50);
      expect(d).not.toContain('credentials are not in a connector\'s environment');
    }
  });
  it('52: the debugger claim names its systems and Node version', () => {
    expect(security).toContain('On macOS and Linux with Node 22.14 or newer, its debugger cannot be opened from outside.');
    expect(security).not.toContain('do not show them, and its debugger cannot be opened from outside');
  });
  it('53: only the Docker image is named as without the gap', () => {
    expect(security).toContain('The Docker image does not have that gap.');
    expect(security).not.toContain('The Windows installer and the Docker image do not have that gap.');
  });
  it('68: the restart loop is on macOS and Linux', () => {
    expect(security).toContain('On macOS and Linux, a gateway that refuses to start because of a newer data file is restarted again and again by autostart;');
  });
  it('R1b: the shared secret is never sent (2027-01-01: loopback only, and a secret from the start environment is honoured)', () => {
    expect(security).toContain('- **Shared secret, never sent** — the installed gateway makes a random one at every start and hands it to the control plane and the MCP server over a pipe (file descriptor 3). Every call between the two is signed with it and its content encrypted; every answer is signed; before the session or a vault key is handed over, the other part must answer a fresh challenge. While both halves listen on this computer only, a program that takes either port learns nothing it can use.');
    expect(security).toContain('If `SUVEREN_INTERNAL_SECRET` is set in the environment the installed gateway starts in, the gateway uses that value, and any program that knows it can call `/internal`');
    expect(security).not.toContain('validated via the `X-Internal-Secret` header');
  });
  it('2027-01-01: no sentence says that 1.0 is out, and the corrected untrue sentences are gone', () => {
    for (const d of [security, securityTop]) {
      expect(d).not.toMatch(/\b(in|removes|have|has) 1\.0\b|comes in 1\.1/);
      expect(d).toContain('The gateway still runs exactly the action it prepared; the phone cannot change that action\'s content.');
    }
    expect(security).not.toContain('The API key never reaches the browser');
    expect(security).not.toContain('Tool hidden from agent');
    expect(security).not.toContain('Gated tools disabled in MCP tool list');
  });
});
