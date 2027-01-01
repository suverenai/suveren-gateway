/**
 * Text round addendum 2 (owner, 2026-12-30: "all recommended"). Items A1–A4: a colleague's card, the records are on the computer
 * of the person who asked. D3: a colleague's approval with no outcome after the wait. Rendered, not read from source.
 */
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PreviewBoxBody } from './PreviewBox';
import { AttachmentBox } from './AttachmentsSealedBox';
import { UnknownTop } from './ApprovalResult';
import { requestBlockView, historyBlockView } from '../lib/request-context-view';
import { colleagueApprovedResult, ownerWaitLine } from '../lib/approval-flow';
import { OUTCOME_UNKNOWN_LINE, outcomeUnknownLine } from '../lib/approval-outcome';

const text = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

describe('A1: the preview box on a colleague\'s request', () => {
  it('heading and line, verbatim', () => {
    const t = text(renderToStaticMarkup(
      <PreviewBoxBody resp={{ status: 'unavailable', reason: 'not_this_computer' }} systemName="ERP" toolArgs={{ quote_id: 'A-2026-002' }} />,
    ));
    expect(t).toContain('Not available on this computer');
    expect(t).toContain('The records this request uses are on the computer of the person who asked. Showing exactly what will be sent.');
  });
});

describe('A2 and A3: the Request and History rows', () => {
  it('A2, verbatim', () => {
    expect(requestBlockView({ status: 'not_this_computer' }).note).toBe('Request: not available on this computer.');
  });
  it('A3, verbatim', () => {
    expect(historyBlockView({ status: 'not_this_computer' }).note).toBe('Not available on this computer.');
  });
});

describe('A4: an attachment\'s preview', () => {
  it('verbatim, under the sealed name', () => {
    const h = renderToStaticMarkup(
      <AttachmentBox
        a={{ connector: 'records', kind: 'file', id: 'f1', filename: 'offer.pdf', contentType: 'application/pdf', sha256: 'a'.repeat(64), bytes: 1200 }}
        preview={{ status: 'unavailable', reason: 'not_this_computer', message: 'Not available on this computer.' }}
      />,
    );
    expect(text(h)).toContain('offer.pdf');
    expect(/data-testid="attachment-not-this-computer">([^<]*)</.exec(h)?.[1]).toBe('Not available on this computer.');
  });
});

describe('D3: a colleague\'s approval, no outcome after the wait', () => {
  it('names the owner, verbatim', () => {
    expect(ownerWaitLine('Anna')).toBe("No answer yet. Anna's gateway will run it once it gets the ticket; nothing more is needed from you.");
  });
  it('without a name: the fallback by D1\'s pattern', () => {
    for (const n of [null, undefined, '  ']) {
      expect(ownerWaitLine(n)).toBe("No answer yet. The owner's gateway will run it once it gets the ticket; nothing more is needed from you.");
    }
  });
  it('the card\'s "not known" result shows it for a colleague\'s approval, and the owner\'s own text otherwise', () => {
    const colleague = text(renderToStaticMarkup(<UnknownTop word="Approved" line={outcomeUnknownLine(colleagueApprovedResult('Anna'))} />));
    expect(colleague).toBe("Approved No answer yet. Anna's gateway will run it once it gets the ticket; nothing more is needed from you.");
    expect(outcomeUnknownLine({})).toBe(OUTCOME_UNKNOWN_LINE);
    expect(outcomeUnknownLine(undefined)).toBe('The Authority Server has not answered yet, so it is not known whether this ran. Open Tickets to see the result.');
  });
  it('the stamp before the outcome stays D1', () => {
    expect(colleagueApprovedResult('Anna').line).toBe("Anna's gateway runs it now");
  });
});

describe('D2: the colleague\'s stamp once the Authority Server issued the ticket (owner, 2026-12-30: "as you recommend")', () => {
  it('"<Owner>\'s gateway got the ticket.", and "The owner\'s gateway got the ticket." without a name; never "ran"', async () => {
    const { ownerGotTicketLine, resultAfterTicket, stampLine } = await import('../lib/approval-flow');
    expect(ownerGotTicketLine('Anna')).toBe("Anna's gateway got the ticket.");
    expect(ownerGotTicketLine(null)).toBe("The owner's gateway got the ticket.");
    expect(ownerGotTicketLine('  ')).toBe("The owner's gateway got the ticket.");
    // Only after the server reads `executed` does the stamp say it; before, D1 stands.
    expect(stampLine('approve', colleagueApprovedResult('Anna'))).toBe("Anna's gateway runs it now");
    expect(stampLine('approve', resultAfterTicket(colleagueApprovedResult('Anna')))).toBe("Anna's gateway got the ticket.");
    // The owner's own approval has no such line: "Recorded" stays.
    expect(stampLine('approve', resultAfterTicket({}))).toBe('Recorded');
  });
});
