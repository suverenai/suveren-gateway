/**
 * How many approval requests the AI may file (security review 2026-12, A4-3).
 *
 * The review flooded the approvals list: 400 parallel setup__set_agent_brief calls were all
 * accepted in about two seconds, and the one real approval was pushed out of reach. Nothing
 * ran without approval, but the person could no longer find what to decide.
 *
 * Each new request is counted before it leaves the gateway, per mandate and for the whole
 * gateway, over a short and a long window. It counts requests FILED, not requests still waiting:
 * a decided request keeps its place in the window. A request the Authority Server answered with
 * a refusal is not counted (release); one whose answer was lost (a timeout) stays counted. Counted in this process only: a gateway restart starts the count again,
 * and the AI cannot restart the gateway.
 *
 * The numbers are the owner's choice (decided 2026-12-29, text round decisions 1 A and 2 A: requests filed are counted).
 */

export interface RateWindow { windowMs: number; max: number }

/** Per mandate: at most 20 requests in 10 minutes, 100 in 24 hours (decided 2026-12-29, text round decision 1 A). */
export const PER_MANDATE: RateWindow[] = [
  { windowMs: 10 * 60_000, max: 20 },
  { windowMs: 24 * 60 * 60_000, max: 100 },
];
/** For the whole gateway: at most 50 requests in 10 minutes, 300 in 24 hours (decided 2026-12-29, text round decision 1 A). */
export const PER_GATEWAY: RateWindow[] = [
  { windowMs: 10 * 60_000, max: 50 },
  { windowMs: 24 * 60 * 60_000, max: 300 },
];

export type Reservation =
  | { ok: true; release: () => void }
  | { ok: false; scope: 'mandate' | 'gateway'; max: number; windowMs: number; retryAfterMs: number };

export class ProposalRate {
  private byMandate = new Map<string, number[]>();
  private all: number[] = [];
  private recorded = new Map<string, number>();

  /** Whether a refusal for `key` ('*' for the gateway) should be recorded now: once per minute per key. */
  shouldRecord(key: string, now = Date.now()): boolean {
    const last = this.recorded.get(key);
    if (last !== undefined && now - last < 60_000) return false;
    this.recorded.set(key, now);
    if (this.recorded.size > 1000) this.recorded.clear();
    return true;
  }

  constructor(
    private readonly perMandate: RateWindow[] = PER_MANDATE,
    private readonly perGateway: RateWindow[] = PER_GATEWAY,
  ) {}

  /**
   * Count one request for `mandateKey` now, or refuse. Synchronous, so parallel calls cannot all
   * pass before the first one is counted.
   */
  reserve(mandateKey: string, now = Date.now()): Reservation {
    const longest = Math.max(...this.perMandate.map(w => w.windowMs), ...this.perGateway.map(w => w.windowMs));
    const keep = (ts: number[]) => ts.filter(t => now - t < longest);
    this.all = keep(this.all);
    const mine = keep(this.byMandate.get(mandateKey) ?? []);
    const over = (ts: number[], windows: RateWindow[]) => {
      for (const w of windows) {
        const inWindow = ts.filter(t => now - t < w.windowMs);
        if (inWindow.length >= w.max) return { w, retryAfterMs: inWindow[inWindow.length - w.max] + w.windowMs - now };
      }
      return null;
    };
    const m = over(mine, this.perMandate);
    if (m) return { ok: false, scope: 'mandate', max: m.w.max, windowMs: m.w.windowMs, retryAfterMs: Math.max(0, m.retryAfterMs) };
    const g = over(this.all, this.perGateway);
    if (g) return { ok: false, scope: 'gateway', max: g.w.max, windowMs: g.w.windowMs, retryAfterMs: Math.max(0, g.retryAfterMs) };
    mine.push(now);
    this.all.push(now);
    this.byMandate.set(mandateKey, mine);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        const drop = (ts: number[]) => { const i = ts.lastIndexOf(now); if (i !== -1) ts.splice(i, 1); };
        drop(this.all);
        drop(this.byMandate.get(mandateKey) ?? []);
      },
    };
  }
}

/** The one counter of this gateway process. */
export const proposalRate = new ProposalRate();

export function rateSpanText(ms: number): string {
  if (ms >= 60 * 60_000) return `${Math.round(ms / (60 * 60_000))} hours`;
  return `${Math.round(ms / 60_000)} minutes`;
}

/** The AI-facing refusal. Approved 2026-12-29 (text round item 35 B); "on this gateway" and "24 hours" in the other variants. */
export function proposalRateRefusalText(r: Extract<Reservation, { ok: false }>): string {
  const where = r.scope === 'mandate' ? 'under this mandate' : 'on this gateway';
  const wait = Math.max(1, Math.ceil(r.retryAfterMs / 60_000));
  return `Refused: ${r.max} approval requests ${where} in ${rateSpanText(r.windowMs)} is the limit. Nothing was asked. ` +
    'Tell the person; the waiting ones are under **Approvals**. ' +
    `You can ask again in ${wait} minute${wait === 1 ? '' : 's'}.`;
}
