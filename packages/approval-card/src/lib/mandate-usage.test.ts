import { describe, it, expect } from 'vitest';
import { newestToday, usageLines, recentTickets, startFreshRead } from './mandate-usage';
import { configureApprovalHost } from '../host';
import type { ExecutionReceipt } from '../types';

const NOW = new Date('2026-10-22T12:00:00').getTime();
const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
const ticket = (o: Partial<ExecutionReceipt> & { at: string; count: number; amount?: number }) => ({
  id: 't', authorizationId: 'auth-1', profileId: 'x@1', action: 'erp__create_invoice', executionContext: {},
  cumulativeState: { daily: { count: o.count, amount: o.amount ?? 0 }, monthly: { count: o.count + 3, amount: 0 } },
  timestamp: sec(o.at), ...o,
}) as unknown as ExecutionReceipt;

describe('Covered by — usage from the newest ticket today', () => {
  it('picks the newest ticket of this mandate from today, ties broken by the running count', () => {
    const rs = [
      ticket({ at: '2026-10-22T09:00:00', count: 1 }),
      ticket({ at: '2026-10-22T10:00:00', count: 2 }),
      ticket({ at: '2026-10-22T10:00:00', count: 3 }),
      ticket({ at: '2026-10-21T23:00:00', count: 9 }),
      ticket({ at: '2026-10-22T11:00:00', count: 7, authorizationId: 'auth-2' }),
    ];
    expect(newestToday(rs, 'auth-1', NOW)?.cumulativeState.daily.count).toBe(3);
    expect(newestToday(rs, 'auth-3', NOW)).toBeNull();
  });
  it('says "none yet today" by returning null when the only tickets are old', () => {
    expect(newestToday([ticket({ at: '2026-10-20T10:00:00', count: 4 })], 'auth-1', NOW)).toBeNull();
  });
  it('reads figures as counts when no declared limit governs them', () => {
    const lines = usageLines(ticket({ at: '2026-10-22T10:00:00', count: 2 }), undefined, null);
    expect(lines).toEqual([{ label: 'today', text: '2 calls' }, { label: 'this month', text: '5 calls' }]);
  });
  it('shows this week only when the ticket carries a weekly state, against the weekly bound', () => {
    const profile = { boundsSchema: { fields: {
      post_daily_max: { type: 'number', boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['post'] },
      post_weekly_max: { type: 'number', boundType: { kind: 'cumulative_count', window: 'weekly' }, appliesTo: ['post'] },
    } } } as never;
    const r = {
      ...ticket({ at: '2026-10-22T10:00:00', count: 1 }), actionType: 'post',
      cumulativeState: { daily: { count: 1, amount: 0 }, weekly: { count: 3, amount: 0 }, monthly: { count: 4, amount: 0 } },
    } as unknown as ExecutionReceipt;
    expect(usageLines(r, { post_daily_max: 2, post_weekly_max: 3 }, profile)).toEqual([
      { label: 'today', text: '1 of 2' }, { label: 'this week', text: '3 of 3' }, { label: 'this month', text: '4 calls' },
    ]);
  });
});

describe('Covered by — the count is read afresh, never kept', () => {
  const host = (read: () => Promise<{ receipts: ExecutionReceipt[] }>) =>
    configureApprovalHost({ data: { getMyReceiptsPage: read } } as never);
  it('reads again for every later card (an approval in between shows up), and shares only a read still in flight', async () => {
    let calls = 0;
    host(async () => ({ receipts: [ticket({ at: '2026-10-22T10:00:00', count: ++calls })] }));
    const [a, b] = await Promise.all([recentTickets(), recentTickets()]);
    expect(calls).toBe(1);                         // two cards at once: one read
    expect(a).toBe(b);
    const later = await recentTickets();           // a card shown after an approval: a new read
    expect(calls).toBe(2);
    expect(later[0].cumulativeState.daily.count).toBe(2);
  });
  it('an event makes every open card read again, but ONE read serves them all', async () => {
    let calls = 0;
    host(async () => ({ receipts: [ticket({ at: '2026-10-22T10:00:00', count: ++calls })] }));
    const early = recentTickets();                 // a poll that began before the event
    for (let i = 0; i < 5; i++) { startFreshRead(); void recentTickets(); }   // five cards hear the same event
    await early;
    expect(calls).toBe(2);                         // the early read and ONE read for the event
    await new Promise(r => setTimeout(r, 5));      // the next event is a new turn: a new read
    startFreshRead(); await recentTickets();
    expect(calls).toBe(3);
  });
  it('a failed read fails visibly and is not remembered', async () => {
    let fail = true;
    host(async () => { if (fail) throw new Error('down'); return { receipts: [] }; });
    await expect(recentTickets()).rejects.toThrow('down');
    fail = false;
    await expect(recentTickets()).resolves.toEqual([]);
  });
});
