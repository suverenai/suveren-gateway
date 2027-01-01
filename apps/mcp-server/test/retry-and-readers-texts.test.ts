/**
 * The independent review of the text round (2027-01-01): what the AI is told about readers who cannot open a proposal, and
 * about a ticket that was issued (and counted) when the action did not run. The Authority Server counts usage when it issues
 * a ticket and never gives it back (protocol 0.8, Execution Context Schema rule 6): a new attempt is a new ticket and counts again.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unreadableReadersNote, TICKET_COUNTED_NOT_RUN } from '../src/lib/tool-proxy.js';
import { mappingRefusalText } from '../src/lib/time-mapping.js';
import { stoppedBeforeRunningText } from '../src/tools/commitments.js';

describe('readers who cannot open a proposal', () => {
  it('the page names who, not why: the AI is not told it says why', () => {
    const t = unreadableReadersNote([{ did: 'did:key:a', code: 'chain_invalid' }, { did: 'did:key:b', code: 'as_unreachable' }]);
    expect(t).toBe('\nNote: 2 people who should see this proposal cannot read its content (codes: chain_invalid, as_unreachable). Tell the person. The approval page names who cannot read it. Do not explain the codes yourself.');
    expect(t).not.toMatch(/says why/);
    expect(unreadableReadersNote([])).toBe('');
    expect(unreadableReadersNote(undefined)).toBe('');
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
  it('the path after the ticket uses the after-ticket words (the fill-in runs after the ticket, just before the connector call)', () => {
    const proxy = readFileSync(join(__dirname, '../src/lib/tool-proxy.ts'), 'utf8');
    const after = proxy.indexOf('outgoingArgs = injectComputedArgs(tool, outgoingArgs)');
    expect(after).toBeGreaterThan(0);
    expect(proxy.slice(after, after + 400)).toContain('mappingRefusalText(tool.namespacedName, err.message, { afterTicket: true })');
  });
});
