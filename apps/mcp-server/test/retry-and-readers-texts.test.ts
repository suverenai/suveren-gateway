/**
 * The independent review of the text round (2027-01-01): what the AI is told about readers who cannot open a proposal, and
 * about a ticket that was issued (and counted) when the action did not run. The Authority Server counts usage when it issues
 * a ticket and never gives it back (protocol 0.8, Execution Context Schema rule 6): a new attempt is a new ticket and counts again.
 */
import { describe, it, expect } from 'vitest';
import { unreadableReadersNote, TICKET_COUNTED_NOT_RUN, READER_ALARM_CODES } from '../src/lib/tool-proxy.js';
import { ALARM_CODES } from '../../control-plane/src/lib/device-readers';
import { mappingRefusalText } from '../src/lib/time-mapping.js';
import { stoppedBeforeRunningText } from '../src/tools/commitments.js';

describe('readers who cannot open a proposal: the AI is told who has a security warning and who only could not be reached', () => {
  it('each class named, with its codes; names where the gateway knows them, else counted', () => {
    const t = unreadableReadersNote(
      [{ did: 'did:key:ben', code: 'chain_fork' }, { did: 'did:key:carla', code: 'as_unreachable' }, { did: 'did:key:x', code: 'no_active_device' }],
      new Map([['did:key:ben', 'Ben'], ['did:key:carla', 'Carla']]),
    );
    expect(t).toBe('\nNote: 3 people who should see this proposal cannot read its content. Security warning for Ben: this gateway did not accept what the Authority Server sent about their devices, so the proposal was not shared with them (chain_fork). Could not be reached right now, no security problem: Carla (as_unreachable). Has no device yet that can open it: 1 person (no_active_device). Tell the person who is affected and why. The approval page names who cannot read it, not why.');
  });
  it('only outages: no security warning is claimed; an unknown code is an outage, never an alarm', () => {
    const t = unreadableReadersNote([{ did: 'did:key:a', code: 'as_unreachable' }, { did: 'did:key:b', code: 'something_new' }]);
    expect(t).not.toMatch(/Security warning/);
    expect(t).toContain('Could not be reached right now, no security problem: 2 people (as_unreachable, something_new).');
    expect(t).not.toMatch(/did:key/);
  });
  it('a DID is never shown; named and unnamed together', () => {
    const t = unreadableReadersNote([{ did: 'did:key:a', code: 'chain_invalid' }, { did: 'did:key:b', code: 'head_mismatch' }], new Map([['did:key:a', 'Anna']]));
    expect(t).toContain('Security warning for Anna and 1 other person:');
    expect(t).not.toMatch(/did:key/);
    expect(unreadableReadersNote([])).toBe('');
    expect(unreadableReadersNote(undefined)).toBe('');
  });
  it('the alarm codes are the control plane\'s ALARM_CODES', () => {
    expect([...READER_ALARM_CODES].sort()).toEqual([...ALARM_CODES].sort());
  });
});

describe('a ticket issued, the action not run: it stays counted, a new try counts again', () => {
  it('stopped before running', () => {
    expect(stoppedBeforeRunningText('p1')).toBe("Proposal p1 was approved and its ticket was issued, but this gateway stopped before running it — nothing ran. That ticket still counts against the mandate's limits. A new attempt needs a new request and approval, and counts again.");
  });
  it('the local copy could not be saved', () => {
    expect(TICKET_COUNTED_NOT_RUN).toBe("The ticket was issued and stays counted against the mandate's limits. Trying again is a new action and counts again.");
  });
  it('the event times, before the ticket and after it', () => {
    expect(mappingRefusalText('calendar__create_event', 'no end')).toBe('The event times are unclear (no end). Give start and end as full times with a time zone, like 2026-03-01T10:00:00+01:00. Nothing ran and no ticket was requested.');
    const after = mappingRefusalText('calendar__create_event', 'no end', { afterTicket: true });
    expect(after).toBe("The event times are unclear (no end). Give start and end as full times with a time zone, like 2026-03-01T10:00:00+01:00. Nothing ran. The ticket was already issued and stays counted against the mandate's limits. A corrected call is a new action and counts again.");
    expect(after).not.toMatch(/no ticket was requested/);
  });
});
