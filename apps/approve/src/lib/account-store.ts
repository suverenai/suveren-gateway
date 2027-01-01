/**
 * The public facts of the paired account, kept in IndexedDB (plan 8, "Keys and storage"; DEC-16: the phone pins its own
 * identity). No secret is in here: no private key (key-store.ts keeps those), no master code, no token.
 *
 * The head only moves forward, exactly as on the computer (device-chain-store.ts): a lower head is a rollback, the same
 * number with another hash is a fork. Either is an alarm, never an update.
 */
import type { Kv } from './kv';

const K_ACCOUNT = 'account';
const K_BUILD = 'app.last_build';
const K_GRANT_PINS = 'grant_pins';
const K_CHAIN_PINS = 'chain_pins';
const K_TEAM_PINS = 'team_pins';

export interface HeadRef { seq: number; hash: string }

export interface StoredAccount {
  v: 1;
  /** The Authority Server this account was made on. A chain belongs to one. */
  as_url: string;
  /** Its public key, hex: the pinned `as_key` (plan 4.3 step 2). */
  as_key: string;
  root_did: string;
  /** This phone's key id. */
  key_id: string;
  label: string;
  head: HeadRef;
  /** The phone's own passkey: what `allowCredentials` names when a check is asked. */
  check: { rp_id: string; cred_id: string };
  /** Epoch seconds. */
  paired_at: number;
}

/** The highest verified `(version, hash)` of a team's member list, the admin it was signed by, and this phone's own anchor line. */
/**
 * `member: false`: the last list this phone verified does not name this account (the person left the team). The pin stays, so an
 * older list can still never be taken for a newer one; it only no longer counts for whom this phone reads as (`teamStanding`).
 */
export interface TeamPins { version: number; hash: string; admin_did: string; anchor?: { version: number; hash: string }; member?: boolean }

export class HeadRefusedError extends Error {
  constructor(readonly reason: 'rollback' | 'fork') {
    super(reason);
    this.name = 'HeadRefusedError';
  }
}

const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const isHash = (h: unknown): h is string => typeof h === 'string' && /^sha256:[0-9a-f]{64}$/.test(h);

function valid(v: unknown): v is StoredAccount {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  const h = o.head as Record<string, unknown> | undefined;
  const c = o.check as Record<string, unknown> | undefined;
  return o.v === 1 && typeof o.as_url === 'string' && /^[0-9a-f]{64}$/.test(String(o.as_key)) && typeof o.root_did === 'string'
    && typeof o.key_id === 'string' && typeof o.label === 'string' && !!h && isInt(h.seq) && isHash(h.hash)
    && !!c && typeof c.rp_id === 'string' && typeof c.cred_id === 'string' && isInt(o.paired_at);
}

export class AccountStore {
  constructor(private readonly kv: Kv) {}

  /** The stored account, or null when this phone is not paired. A record that is there but wrong is an error, never "not paired". */
  async read(): Promise<StoredAccount | null> {
    const v = await this.kv.get(K_ACCOUNT);
    if (v === undefined) return null;
    if (!valid(v)) throw new Error('The stored account cannot be read');
    return v;
  }

  async write(a: StoredAccount): Promise<void> {
    if (!valid(a)) throw new Error('not an account');
    if (await this.kv.get(K_ACCOUNT) !== undefined) throw new Error('already paired');
    await this.kv.set(K_ACCOUNT, a);
  }

  /** Move the head forward. Same head: no change. */
  async advance(next: HeadRef): Promise<void> {
    const a = await this.read();
    if (!a) throw new Error('not paired');
    if (next.seq < a.head.seq) throw new HeadRefusedError('rollback');
    if (next.seq === a.head.seq) {
      if (next.hash !== a.head.hash) throw new HeadRefusedError('fork');
      return;
    }
    await this.kv.set(K_ACCOUNT, { ...a, head: { seq: next.seq, hash: next.hash } });
  }

  async clear(): Promise<void> {
    await this.kv.delete(K_ACCOUNT);
    // The pins belong to this pairing: forgetting the account starts them fresh (see grant-check.ts, "Pinned version").
    await this.kv.delete(K_GRANT_PINS);
    await this.kv.delete(K_CHAIN_PINS);
    await this.kv.delete(K_TEAM_PINS);
  }

  // ─── what a colleague's request needs this phone to remember (team approval, slice S3) ─────────────────────────────
  // Same rule as the account's own head: it only moves forward, a lower one is a rollback, the same number with another hash a fork.

  /** The head of ANOTHER person's chain this phone verified last (a colleague's), or null. A read error throws: the check then fails closed. */
  async chainPin(did: string): Promise<HeadRef | null> {
    const v = await this.kv.get<Record<string, unknown>>(K_CHAIN_PINS);
    const h = v && typeof v === 'object' ? (v[did] as Record<string, unknown> | undefined) : undefined;
    return h && isInt(h.seq) && isHash(h.hash) ? { seq: h.seq as number, hash: h.hash as string } : null;
  }

  /** Remember a verified head of another person's chain; refuses a rollback or a fork (`HeadRefusedError`). */
  noteChainPin(did: string, next: HeadRef): Promise<void> {
    const run = async (): Promise<void> => {
      const cur = await this.chainPin(did);
      if (cur) {
        if (next.seq < cur.seq) throw new HeadRefusedError('rollback');
        if (next.seq === cur.seq) { if (next.hash !== cur.hash) throw new HeadRefusedError('fork'); return; }
      }
      const v = await this.kv.get<Record<string, unknown>>(K_CHAIN_PINS);
      await this.kv.set(K_CHAIN_PINS, { ...(v && typeof v === 'object' ? v : {}), [did]: { seq: next.seq, hash: next.hash } });
    };
    const next2 = this.pinQueue.then(run, run);
    this.pinQueue = next2.catch(() => undefined);
    return next2;
  }

  /** What this phone accepted of a team's signed list and of its own anchor line (null: none yet). A read error throws. */
  async teamPin(teamId: string): Promise<TeamPins | null> {
    const v = await this.kv.get<Record<string, unknown>>(K_TEAM_PINS);
    const t = v && typeof v === 'object' ? (v[teamId] as Record<string, unknown> | undefined) : undefined;
    if (!t || !isInt(t.version) || !isHash(t.hash) || typeof t.admin_did !== 'string') return null;
    const a = t.anchor as Record<string, unknown> | undefined;
    return { version: t.version as number, hash: t.hash as string, admin_did: t.admin_did, ...(a && isInt(a.version) && isHash(a.hash) ? { anchor: { version: a.version as number, hash: a.hash as string } } : {}), ...(t.member === false ? { member: false } : {}) };
  }

  /**
   * Whether this phone has verified a team's list that names this account, and on whose side: 'admin' (a list its own account signed),
   * 'member' (another's), null (no such team: never checked one, or left every team it checked). Only the pins count, which this phone
   * wrote after its own verification. A read error is null.
   */
  async teamStanding(ownDid: string): Promise<'admin' | 'member' | null> {
    try {
      const v = await this.kv.get<Record<string, unknown>>(K_TEAM_PINS);
      if (!v || typeof v !== 'object') return null;
      const pins = Object.keys(v).map((id) => this.teamPinOf(v[id])).filter((p): p is TeamPins => p !== null && p.member !== false);
      if (pins.length === 0) return null;
      return pins.some((p) => p.admin_did === ownDid) ? 'admin' : 'member';
    } catch { return null; }
  }

  private teamPinOf(raw: unknown): TeamPins | null {
    const t = raw as Record<string, unknown> | undefined;
    if (!t || !isInt(t.version) || !isHash(t.hash) || typeof t.admin_did !== 'string') return null;
    return { version: t.version as number, hash: t.hash as string, admin_did: t.admin_did, ...(t.member === false ? { member: false } : {}) };
  }

  /** Remember a verified list version (and the anchor line's head when this phone is a member); only forward. The caller has already refused a rollback or a fork. */
  noteTeamPin(teamId: string, next: TeamPins): Promise<void> {
    const run = async (): Promise<void> => {
      const cur = await this.teamPin(teamId);
      if (cur && (next.version < cur.version || (next.version === cur.version && next.hash !== cur.hash))) throw new HeadRefusedError(next.version < cur.version ? 'rollback' : 'fork');
      const v = await this.kv.get<Record<string, unknown>>(K_TEAM_PINS);
      await this.kv.set(K_TEAM_PINS, { ...(v && typeof v === 'object' ? v : {}), [teamId]: next });
    };
    const n = this.pinQueue.then(run, run);
    this.pinQueue = n.catch(() => undefined);
    return n;
  }

  /** Serialises the read-modify-write of the pins, so two concurrent checks of one mandate can never lower a pin. */
  private pinQueue: Promise<unknown> = Promise.resolve();

  /**
   * The highest grant version of this mandate this phone has verified (0 = none yet).
   * A storage READ ERROR throws: the check then fails closed (checkGrantPinned answers "not verified"), because "no pin" would let an
   * older grant through exactly when the phone cannot tell. This cannot lock a person out for good that the app does not already break
   * on: the account itself lives in the same store, so a store that cannot be read cannot open the app anyway. A record that reads but is
   * malformed counts as no pin for that mandate (and the next verified grant overwrites it), because failing closed there would be permanent.
   */
  async grantPin(mandateId: string): Promise<number> {
    const v = await this.kv.get<Record<string, unknown>>(K_GRANT_PINS);
    const n = v && typeof v === 'object' ? v[mandateId] : undefined;
    return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0;
  }

  /** Remember a verified grant version; the pin only moves up. */
  notePin(mandateId: string, version: number): Promise<void> {
    const run = async (): Promise<void> => {
      const v = await this.kv.get<Record<string, unknown>>(K_GRANT_PINS);
      const pins: Record<string, number> = {};
      if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (typeof x === 'number' && Number.isSafeInteger(x) && x > 0) pins[k] = x;
      if ((pins[mandateId] ?? 0) >= version) return;
      pins[mandateId] = version;
      await this.kv.set(K_GRANT_PINS, pins);
    };
    const next = this.pinQueue.then(run, run);
    this.pinQueue = next.catch(() => undefined);
    return next;
  }

  /** "The app was updated" (plan 8): true once, the first time a new build starts after an older one ran. */
  async buildChanged(build: string): Promise<boolean> {
    const last = await this.kv.get<string>(K_BUILD);
    await this.kv.set(K_BUILD, build);
    return last !== undefined && last !== build;
  }
}
