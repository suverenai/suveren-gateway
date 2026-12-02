import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const src = readFileSync(resolve(__dirname, 'ApprovalQueueContext.tsx'), 'utf8');
const host = readFileSync(resolve(__dirname, '../components/ApprovalPanelHost.tsx'), 'utf8');
const card = readFileSync(resolve(__dirname, '../../../../packages/approval-card/src/components/ApprovalCard.tsx'), 'utf8');

describe('a decision made on another device clears the waiting card (0.51.3)', () => {
  it('the queue re-reads on ticket-recorded and execution-failed, each with its own subscription (hook count stays literal)', () => {
    const list = /const REFRESH_EVENTS = \[([^\]]*)\]/.exec(src)![1];
    const events = [...list.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
    expect(events).toContain('ticket-recorded');
    expect(events).toContain('execution-failed');
    const calls = [...src.matchAll(/useSSEEvent\(REFRESH_EVENTS\[(\d+)\], refresh\)/g)].map((m) => Number(m[1]));
    expect(calls.sort((a, b) => a - b)).toEqual(events.map((_, i) => i));
  });
  it('the open card asks every 5 s whether its proposal is still waiting and announces it gone when not', () => {
    expect(card).toMatch(/GONE_CHECK_MS = 5_000/);
    expect(card).toMatch(/useVisiblePolling\(checkMandate, GONE_CHECK_MS/);
    expect(card).toMatch(/if \(!isNoLongerWaiting\(p\) \|\| goneHere\) return;/);
    expect(card).toMatch(/markGone\(\); \/\/ decided somewhere else/);
    // review F2: an answer that arrives after a decision started on this card does nothing
  });
  it('a refused second decision re-reads the proposal and shows the approved text; the refusal itself is untouched', () => {
    expect(card).toMatch(/const fresh = await hostData\(\)\.getProposal\(proposal\.id\)/);
    expect(card).toMatch(/setError\(DECIDED_ELSEWHERE\)/);
    // review F1: only an explicit "already decided" refusal says nothing changed; a lost answer showing this decision is its result
    expect(card).toMatch(/if \(refusedAsDecided && fresh && isNoLongerWaiting\(fresh\)\) \{\s*markGone\(\);/);
    expect(card).toMatch(/const unclear = !refusedAsDecided && isUnclearFailure\(err\);\s*if \(unclear && fresh && isNoLongerWaiting\(fresh\) && serverHoldsKind\(kind, fresh\)\)/);
    // a dead-mandate refusal is shown before any lost-answer stamp
    expect(card.indexOf("outcomeOfProposal(fresh) === 'refused') {")).toBeLessThan(card.indexOf('const unclear = !refusedAsDecided'));
    // the gone card says why outside the button dock (the phone has no page notice)
    expect(card).toMatch(/\{goneHere && <p className="av3-gone"/);
    // review round 3: a give on this card closes the proposal itself — the check is off while it runs and after it
    expect(card).toMatch(/const watchMandate = !goneHere && !given && !hostGive\?\.active &&/);
    expect(card).toMatch(/if \(!watchRef\.current \|\| \(t !== 'idle' && t !== 'change'\)\) return;/);
    expect(card).toMatch(/const onGiven = useCallback\(\(\) => \{ setGiven\(true\);/);
    // review F3/F4: the card itself keeps no buttons once gone, on every host (page, panel, phone)
    expect(card).toMatch(/const showButtons = !alreadyDecided && !goneHere/);
    expect(card).not.toMatch(/proposal_not_pending.*(approve|committed)/);
  });
  it('the host drops the card, re-reads the queue and keeps a notice on the page', () => {
    expect(host).toMatch(/APPROVAL_GONE_EVENT/);
    expect(host).toMatch(/q\.markDecided\(id\);\s*void q\.refresh\(\);\s*setGoneCount\(\(n\) => n \+ 1\)/);
    expect(host).toMatch(/data-testid="approval-gone-notice"/);
  });
});
