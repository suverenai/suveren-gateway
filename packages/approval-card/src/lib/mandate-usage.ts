/**
 * "Covered by" on the approval card (UI spec §17.3): the mandate's usage so
 * far today, read from the newest ticket the mandate issued today — the
 * Authority Server's own running count (the same read the dashboard's
 * "mandates at work" uses). Nothing is estimated: no ticket today → "none yet today".
 */
import { useEffect, useRef, useState } from 'react';
import { useVisiblePolling } from '../hooks/useVisiblePolling';
import type { AgentProfile } from '@hap/core';
import type { ExecutionReceipt } from '../types';
import { hostData, approvalHost } from '../host';
import { isToday } from './core-objects';
import { windowUsage } from './receipt-summary';

/** How often a card that stays on screen reads the count again (visible tab only; also when the tab comes back into view). */
export const USAGE_REFRESH_MS = 20_000;

/**
 * One read at a time is shared by the cards asking while it is in flight; nothing is kept after it ends, so a later approval
 * (here, on the phone, by another approver) is always in the next read. A failed read is an error, never "none yet today".
 */
let inFlight: Promise<ExecutionReceipt[]> | null = null;

export function recentTickets(): Promise<ExecutionReceipt[]> {
  if (!inFlight) {
    const p = hostData().getMyReceiptsPage({ limit: 200 }).then((page) => page.receipts);
    const done = () => { if (inFlight === p) inFlight = null; };
    p.then(done, done);
    inFlight = p;
  }
  return inFlight;
}

/**
 * An event (an approval, a recorded ticket) makes every open card read again. The FIRST card to hear it drops the read that may have begun
 * before the event and starts a new one; the others, in the same turn of the event loop, share that one: one read per event, however many
 * cards are open.
 */
let freshThisTurn = false;
export function startFreshRead(): void {
  if (freshThisTurn) return;
  freshThisTurn = true;
  inFlight = null;
  setTimeout(() => { freshThisTurn = false; }, 0);
}

/** DRAFT: the card's line when today's count could not be read. */
export const COVERED_UNAVAILABLE = "Today's count could not be read right now.";

export interface UsageLine { label: string; text: string }

/** The newest ticket today for one mandate, or null. */
export function newestToday(receipts: ExecutionReceipt[], authorizationId: string, nowMs: number): ExecutionReceipt | null {
  let best: ExecutionReceipt | null = null;
  for (const r of receipts) {
    if (r.authorizationId !== authorizationId || !isToday(r.timestamp, nowMs)) continue;
    if (!best || r.timestamp > best.timestamp
      || (r.timestamp === best.timestamp && (r.cumulativeState?.daily?.count ?? 0) > (best.cumulativeState?.daily?.count ?? 0))) best = r;
  }
  return best;
}

/** Today, this week (only with a weekly bound) and this month, as short figures: "1 of 10", or "3 calls" without a declared limit. */
export function usageLines(
  receipt: ExecutionReceipt,
  bounds: Record<string, string | number> | undefined,
  profile: AgentProfile | null | undefined,
): UsageLine[] {
  const out: UsageLine[] = [];
  for (const [window, label] of [['daily', 'today'], ['weekly', 'this week'], ['monthly', 'this month']] as const) {
    const u = windowUsage(receipt, bounds, profile, window);
    if (!u) continue;
    out.push({ label, text: 'limit' in u ? `${u.used} of ${u.limit}` : `${u.count} ${u.count === 1 ? 'call' : 'calls'}` });
  }
  return out;
}

export type MandateUsage = { state: 'loading' } | { state: 'unavailable' } | { state: 'none' } | { state: 'ok'; lines: UsageLine[] };

/**
 * Today's usage of one mandate. `loading` until the tickets are first read; read again every {@link USAGE_REFRESH_MS} while the card is
 * shown and when the tab comes back, so a count never stays at what it was when the card opened. A failed read says `unavailable`
 * (the card shows no count), never an old or an empty one.
 */
export function useMandateUsage(
  authorizationId: string,
  bounds: Record<string, string | number> | undefined,
  profile: AgentProfile | null | undefined,
): MandateUsage {
  const [receipt, setReceipt] = useState<ExecutionReceipt | null | undefined | 'failed'>(undefined);
  const live = useRef(true);
  const current = useRef(authorizationId);
  current.current = authorizationId;
  useEffect(() => { live.current = true; setReceipt(undefined); return () => { live.current = false; }; }, [authorizationId]);
  const read = () => {
    const id = authorizationId;
    recentTickets().then(
      (rs) => { if (live.current && current.current === id) setReceipt(newestToday(rs, id, Date.now())); },
      () => { if (live.current && current.current === id) setReceipt('failed'); },
    );
  };
  useVisiblePolling(read, USAGE_REFRESH_MS, authorizationId);
  // An approval or a recorded ticket changes the count: read again at once, never from a read that began before it.
  const refresh = () => { startFreshRead(); read(); };
  approvalHost().useServerEvent('proposal-approved', refresh);
  approvalHost().useServerEvent('ticket-recorded', refresh);
  if (receipt === undefined) return { state: 'loading' };
  if (receipt === 'failed') return { state: 'unavailable' };
  if (receipt === null) return { state: 'none' };
  const lines = usageLines(receipt, bounds, profile);
  return lines.length ? { state: 'ok', lines } : { state: 'none' };
}
