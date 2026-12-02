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
    expect(card).toMatch(/isNoLongerWaiting\(p\)\) announceApprovalGone/);
  });
  it('a refused second decision re-reads the proposal and shows the approved text; the refusal itself is untouched', () => {
    expect(card).toMatch(/const fresh = await hostData\(\)\.getProposal\(proposal\.id\)/);
    expect(card).toMatch(/setError\(DECIDED_ELSEWHERE\)/);
    expect(card).not.toMatch(/proposal_not_pending.*(approve|committed)/);
  });
  it('the host drops the card, re-reads the queue and keeps a notice on the page', () => {
    expect(host).toMatch(/APPROVAL_GONE_EVENT/);
    expect(host).toMatch(/q\.markDecided\(id\);\s*void q\.refresh\(\);\s*setGone\(true\)/);
    expect(host).toMatch(/data-testid="approval-gone-notice"/);
  });
});
