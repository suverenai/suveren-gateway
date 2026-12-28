/**
 * B1 (gateway 1.0, gate G5 "fails closed when unsure"): does the Authority Server speak a protocol version this gateway speaks?
 *
 * Read from `GET /api/as/compat` (protocol.md → Version negotiation, rule 1: the two sides need ONE version in common). Both the
 * MCP server (gated tool calls) and the control plane (changes on the gateway page) run one check each, with this one state machine:
 *
 *   checking ──answer with a common version──► compatible     (final for this run)
 *      │      ──answer without one, or 404────► incompatible   (asked again every 10 minutes, so an update of the server
 *      │                                                         is picked up without a restart; no answer then: stays)
 *      └──────no answer (network, other non-200, not JSON)──► unreachable (retried after 2 s, 4 s … 60 s; it stays
 *                                                       `unreachable` during a retry, then moves on as above)
 *
 * A 404 from /api/as/compat is an answer: a server without the endpoint is older than every version this gateway speaks.
 *
 * Only `compatible` lets anything through. `checking` (before the first answer) refuses exactly as `unreachable` does: "not checked
 * yet" is not "compatible". Nothing is remembered across restarts. After `compatible`, a version change on the server is the server's
 * to refuse per request (it issues no ticket for a version it no longer serves).
 *
 * Pure: no runtime imports. The caller passes the versions it speaks (the shipped bundle maps `@hap/core` to the published package,
 * so this file must not import it by its own name).
 */

export type AsVersionsState = 'checking' | 'compatible' | 'incompatible' | 'unreachable';

export type AsCompatVerdict =
  | { compatible: true; supported: string[]; common: string[] }
  /** `listed: false`: the answer named no `supportedVersions` list at all (a pre-v0.7 server); `answered` is its `protocolVersion`. */
  | { compatible: false; supported: string[]; listed: boolean; answered: unknown };

/** The error a `fetchCompat` throws for a 404: the server does not serve the endpoint at all. */
export function compatNotServed(status: number): Error & { status: number } {
  return Object.assign(new Error(`GET /api/as/compat answered ${status}`), { status });
}
/** The `answered` of the verdict for a server without the endpoint. */
export const COMPAT_NOT_SERVED = 'no /api/as/compat (404)';
const isNotServed = (err: unknown): boolean => typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 404;

/** Judge one `/api/as/compat` answer. A missing or malformed list is as incompatible as a list without a common version. */
export function judgeAsCompat(answer: unknown, ours: readonly string[]): AsCompatVerdict {
  const obj = typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? (answer as Record<string, unknown>) : {};
  const raw = obj.supportedVersions;
  const supported = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
  const common = ours.filter((v) => supported.includes(v));
  if (common.length > 0) return { compatible: true, supported, common };
  return { compatible: false, supported, listed: Array.isArray(raw) && supported.length > 0, answered: obj.protocolVersion ?? 'unknown' };
}

export interface AsVersionsCheckOptions {
  /** Reads `/api/as/compat`; throws on no answer (network error, non-200, a body that is not JSON). For a 404 it throws an error
   *  that carries `status: 404` (see {@link compatNotServed}). */
  fetchCompat: () => Promise<unknown>;
  /** The protocol versions this gateway speaks. */
  ours: readonly string[];
  /** Called after every change of state (and after every answer). */
  onChange?: (state: AsVersionsState, verdict: AsCompatVerdict | null) => void;
  /** First retry delay; doubles up to `maxRetryMs`. */
  firstRetryMs?: number;
  maxRetryMs?: number;
  /** How often an `incompatible` server is asked again. Default 10 minutes. */
  recheckIncompatibleMs?: number;
  /** Tests only. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class AsVersionsCheck {
  private _state: AsVersionsState = 'checking';
  private _verdict: AsCompatVerdict | null = null;
  private running: Promise<void> | null = null;
  private timer: unknown = null;
  private delay: number;
  private stopped = false;
  private lastTry = 0;
  private readonly o: Required<Omit<AsVersionsCheckOptions, 'onChange'>> & Pick<AsVersionsCheckOptions, 'onChange'>;

  constructor(opts: AsVersionsCheckOptions) {
    this.o = {
      firstRetryMs: 2_000,
      maxRetryMs: 60_000,
      recheckIncompatibleMs: 10 * 60_000,
      setTimer: (fn, ms) => { const t = setTimeout(fn, ms); (t as { unref?: () => void }).unref?.(); return t; },
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      ...opts,
    };
    this.delay = this.o.firstRetryMs;
  }

  get state(): AsVersionsState { return this._state; }
  /** The last answer's verdict; null until the server answered once. */
  get verdict(): AsCompatVerdict | null { return this._verdict; }
  get compatible(): boolean { return this._state === 'compatible'; }

  /** Start checking: retried while there is no answer, asked again every 10 minutes while incompatible. Safe to call more than once. */
  start(): void {
    this.stopped = false;
    void this.check();
  }

  /** Stop retrying (tests, shutdown). The state stays as it is. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) { this.o.clearTimer(this.timer); this.timer = null; }
  }

  /**
   * For a request that needs the answer: when the state is not final yet, check now (or join the check that runs) and wait for it,
   * at most `timeoutMs`. A request right after the start then waits for the first answer instead of being refused for a race.
   */
  async ensure(timeoutMs: number): Promise<void> {
    // `incompatible` is asked again on its own timer only (every 10 minutes): a request never adds a check.
    if (this._state === 'compatible' || this._state === 'incompatible') return;
    // While `unreachable`, a request asks again at most once per first-retry delay: requests (from anyone who can reach the port)
    // cannot turn into a stream of checks. The timer's own retries go on either way.
    if (!this.running && this._state === 'unreachable' && this.now() - this.lastTry < this.o.firstRetryMs) return;
    let t: unknown;
    await Promise.race([this.check(true), new Promise<void>((r) => { t = this.o.setTimer(r, timeoutMs); })]);
    if (t !== undefined) this.o.clearTimer(t);
  }

  /** One check now (one at a time: a second call while one runs waits for it). Never throws. */
  check(onDemand = false): Promise<void> {
    if (this.running) return this.running;
    // A check a request asked for leaves the retry timer as it is (and does not stretch its delay).
    if (!onDemand && this.timer !== null) { this.o.clearTimer(this.timer); this.timer = null; }
    this.running = this.once(onDemand).finally(() => { this.running = null; });
    return this.running;
  }

  private now(): number { return Date.now(); }

  private async once(onDemand: boolean): Promise<void> {
    let answer: unknown;
    let verdict: AsCompatVerdict;
    this.lastTry = this.now();
    try {
      answer = await this.o.fetchCompat();
      verdict = judgeAsCompat(answer, this.o.ours);
    } catch (err) {
      if (isNotServed(err)) {
        verdict = { compatible: false, supported: [], listed: false, answered: COMPAT_NOT_SERVED };
      } else if (this._state === 'incompatible') {
        // A re-check of an incompatible server got no answer: it stays incompatible (it refuses either way), asked again later.
        this.schedule(this.o.recheckIncompatibleMs);
        return;
      } else {
        this.set('unreachable', this._verdict);
        if (!onDemand || this.timer === null) {
          const ms = this.delay;
          this.delay = Math.min(this.delay * 2, this.o.maxRetryMs);
          this.schedule(ms);
        }
        return;
      }
    }
    if (this.timer !== null) { this.o.clearTimer(this.timer); this.timer = null; }
    this.delay = this.o.firstRetryMs;
    this.set(verdict.compatible ? 'compatible' : 'incompatible', verdict);
    if (!verdict.compatible) this.schedule(this.o.recheckIncompatibleMs);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer !== null) this.o.clearTimer(this.timer);
    this.timer = this.o.setTimer(() => { this.timer = null; void this.check(); }, ms);
  }

  private set(state: AsVersionsState, verdict: AsCompatVerdict | null): void {
    this._state = state;
    this._verdict = verdict;
    try { this.o.onChange?.(state, verdict); } catch { /* a listener never breaks the check */ }
  }
}
