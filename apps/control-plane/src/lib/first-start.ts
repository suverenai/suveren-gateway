/**
 * One-time start access (DEC-93): a gateway that nobody has used yet starts its set-up at Connect, with no copied
 * account key. Logic only; routes/first-start.ts is the API.
 *
 * Who may use it: only a gateway that is UNCLAIMED — its vault is pristine (locked, no password, no account-key
 * verifier, no credential, no slot, nothing sealed) and no Connect ever bound it to an account (a marker file beside
 * the vault). While it is unclaimed, the page may open a START SESSION: its own cookie and header token (never the
 * page session's), loopback only, Origin and Host checked, and it reaches nothing but the routes in this file.
 *
 * Order (DEC-91): Connect → unlock password → recovery code → done.
 *   connect   makes this computer's device signing key IN MEMORY (there is no vault yet), state and a PKCE verifier,
 *             and the address to open in the system browser. The browser comes back to /connect/callback; the code
 *             is redeemed with the verifier and that signing key for an enrolment code bound to it, and the account
 *             (id, name, email). From that moment the gateway is CLAIMED: the marker is written, and no new start
 *             session can be opened again, also after a restart.
 *   password  creates the vault, bound to the account Connect named (the account the vault belongs to is known now:
 *             the problem that made Connect-first impossible), stores the signing key in it and opens the first page
 *             session. The start sessions end. The enrolment code and the account wait in memory for set-up's finish,
 *             which posts the genesis with them; nothing else is kept.
 *
 * A page closed after Connect and before the password (the start token lived in that page only) RESUMES: while this
 * process still holds the Connect (the signing key, the enrolment code), the same claim code opens ONE new start session,
 * which takes the Connect over and goes on to the password; the earlier start session is ended. The claim code is what
 * proves the person at this computer, exactly as for the first open: whatever can reach the port cannot read it.
 * This lasts while the enrolment code from Connect is valid (its `expires_at` less a margin, at most RESUME_WINDOW_MS),
 * no longer. Then the Connect is dropped, its code stops working and its file is removed, and the gateway is unclaimed
 * again: the start begins anew at Connect, with a new code. Setting the password holds the window open until it is done.
 *
 * The code goes to the terminal only when stderr IS a terminal; a log file (a detached start, the login service) gets
 * the line without it. It is never put in an address handed to another program: `suveren-gateway open`, the shortcuts
 * and the start notification hand the browser `#open=TOKEN`, a single-use opener that lasts minutes
 * (bundle/lib/first-start-opener.mjs), which the page exchanges for a start session as soon as it loads. A new code
 * removes every opener made for the one before.
 *
 * A restart after Connect and before the password loses what is in memory (the signing key, the enrolment code):
 * the gateway is claimed and the start access is gone for good, so the person signs in the ordinary way (account key)
 * and sets up from there. Never a second start access for a gateway that was bound once.
 *
 * After the password, what set-up's finish needs (the enrolment code, the account) is sealed in the vault as well as
 * held in memory, so a page closed at the master code, a lock or a restart does not lose it while the code is valid.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, writeFileSync, renameSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic-write';
import { UnlockLimiter } from './unlock-limiter';
import type { Vault } from './vault';
import { PageSessions } from './page-session';
import { generateDeviceSigningKey, storeDeviceSigningKey, type DeviceSigningKey } from './e2e-key-manager';
import { DeviceAsClient, AsUnreachableError, asErrorCode } from './device-as-client';
import { AsTlsMismatchError } from './as-tls-pin';
import type { AsKeyCheck } from './device-signin';
import { CONNECT_TTL_MS, SetupRefusal, type ConnectAccount } from './device-setup';
import { consumeOpener, removeOpeners } from '../../../../bundle/lib/first-start-opener.mjs';

export const START_COOKIE = 'suveren_start_session';
export const START_HEADER = 'x-suveren-start';
export const CLAIMED_MARKER = 'first-start-claimed.json';
/** Where the code waits for `suveren-gateway open` (and the installers' shortcuts), which put it in the address they open. Owner-only; removed once the gateway is claimed. */
export const CLAIM_FILE = 'first-start-claim';
/** The vault slot that keeps the Connect's result for set-up's finish (sealed; removed once the chain is stored). */
const HANDOVER_SLOT = 'firstStartHandover';
/** An enrolment code this close to its end is treated as gone (the Authority Server's clock may run ahead). */
const HANDOVER_MARGIN_MS = 30_000;
/** How long after Connect a closed page may resume it, at most: the Authority Server's enrolment code life less the margin. */
export const RESUME_WINDOW_MS = 10 * 60_000 - 30_000;
/** An Authority Server that names no end for the enrolment code: treated as this long (its own default is 10 minutes). */
const HANDOVER_DEFAULT_TTL_S = 10 * 60;

/** What the vault of a computer that is added or recovered is bound to: no account's id (those are UUIDs). */
export const NO_ACCOUNT_YET = 'no-account-yet';

interface Handover { enrolmentCode: string; account: ConnectAccount; /** Epoch seconds, from the Authority Server; absent when it named none. */ expiresAt?: number }

/** The account Connect named: its id binds the vault (DEC-93). */
export interface ConnectedAccount extends ConnectAccount { id: string }

interface StartConnect {
  state: Buffer;
  verifier: string;
  port: number;
  sessionId: string;
  expiresAt: number;
  used: boolean;
  status: 'waiting' | 'ready' | 'failed';
  /** Epoch ms when Connect bound the gateway: the resume window starts here. */
  readyAt?: number;
  failure?: { code: string; asCode?: string };
  result?: { enrolmentCode: string; account: ConnectedAccount; expiresAt?: number };
}

export interface FirstStartDeps {
  vault: Vault;
  client: DeviceAsClient;
  checkAs: () => Promise<AsKeyCheck>;
  /** Epoch ms. */
  now?: () => number;
  /** Tests: a session store with a controlled clock. */
  sessions?: PageSessions;
  /** Does this computer have its chain (set up by any way: set-up, pairing, recovery)? Then a kept Connect is cleared. */
  chainExists?: () => boolean;
  /** Is the code shown on a terminal (stderr is a TTY)? Default: `process.stderr.isTTY`. */
  terminal?: () => boolean;
}

const sha256Ascii = (s: string): Buffer => createHash('sha256').update(s, 'ascii').digest();
const SAFE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

export class FirstStart {
  readonly sessions: PageSessions;
  private readonly now: () => number;
  /** The start sessions that may carry on after the gateway is claimed: the one that started Connect. */
  private readonly flow = new Set<string>();
  private connect: StartConnect | null = null;
  private signing: DeviceSigningKey | null = null;
  /** After the password: what set-up's finish posts. Also sealed in the vault (HANDOVER_SLOT). */
  private handover: Handover | null = null;

  /** The one-time claim code: printed to the terminal where the gateway runs, asked by the page before a start session opens. */
  private claim: string | null = null;
  private claimLimiter = new UnlockLimiter();
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  /** setPassword is between its checks and its end: the resume window does not end under it. */
  private settingPassword = false;

  constructor(private readonly d: FirstStartDeps) {
    this.sessions = d.sessions ?? new PageSessions();
    this.now = d.now ?? Date.now;
  }

  /**
   * Make the claim code (once per start) and say it on the terminal. Whatever can reach
   * this port (another page, a script, an AI on this computer) cannot read a terminal it does not own, so it cannot become
   * the one who connects this gateway to an account first.
   */
  announceClaim(say: (line: string) => void = (l) => console.error(l)): void {
    if (!this.openable()) { this.claim = null; this.removeClaimFile(); return; }
    // An operator driving a gateway with no person at the terminal (a test stack, a rehearsal copy) names the code.
    const named = process.env.SUVEREN_FIRST_START_CLAIM?.trim();
    this.claim = named ? named.toUpperCase() : randomBytes(5).toString('hex').toUpperCase().replace(/(.{5})(.{5})/, '$1-$2');
    this.claimLimiter = new UnlockLimiter();
    // Openers stand for the code they were made for: a new code never inherits them (a restart, an ended resume).
    removeOpeners(this.d.vault.directory());
    this.writeClaimFile();
    if (named) return;
    // The code only on a terminal: stderr that is a file (a detached start, the login service) is a log, and the code is never logged.
    const terminal = this.d.terminal ? this.d.terminal() : process.stderr.isTTY === true;
    say(terminal
      ? `Your gateway is ready to be set up. Run \`suveren-gateway open\`, or type this code on the page: ${this.claim}`
      : 'Your gateway is ready to be set up. Run `suveren-gateway open`.');
  }

  /**
   * Does the page's code match? Wrong answers are slowed down, never answered by a new code (security review A7-7): any
   * local program could send five wrong codes, and replacing the code threw away the person's code and every opener the
   * CLI had made, for as long as it kept doing so. After five wrong tries the next ones are not even compared for a wait
   * that doubles (30 s up to 15 minutes, lib/unlock-limiter.ts; a program that keeps going keeps it locked), answered
   * `too_many_attempts`; a 40-bit code cannot be guessed at that pace. Openers (`suveren-gateway open`) do not go through
   * this and keep working.
   */
  claimMatches(provided: unknown): boolean {
    if (!this.claim) return false;
    const attempt = this.claimLimiter.begin();
    // Not "the code does not match": it was not compared. The page says to try again later (or run `suveren-gateway open`).
    if (!attempt.allowed) throw new SetupRefusal(429, 'too_many_attempts', { retryAfterSeconds: attempt.retryAfterSeconds });
    const a = Buffer.from(typeof provided === 'string' ? provided.trim().toUpperCase() : '');
    const b = Buffer.from(this.claim);
    const ok = a.length === b.length && timingSafeEqual(a, b);
    if (ok) this.claimLimiter.succeed();
    return ok;
  }

  /** The page needs the code only while a start session could still open (a new one, or one that resumes). */
  claimRequired(): boolean {
    const need = this.openable();
    if (!need) this.removeClaimFile();
    return need;
  }

  private claimFilePath(): string { return join(this.d.vault.directory(), CLAIM_FILE); }
  private writeClaimFile(): void {
    // Through the atomic writer: a file or link someone put there before is replaced, never written through, and the new
    // file is owner-only whatever mode the old one had (A7-6).
    try { writeFileAtomic(this.claimFilePath(), this.claim ?? '', 0o600); } catch { /* the typed code still works */ }
  }
  private removeClaimFile(): void {
    try { rmSync(this.claimFilePath(), { force: true }); } catch { /* ignore */ }
    // Openers stand for the code: they go with it.
    removeOpeners(this.d.vault.directory());
  }

  /** A single-use opener from `suveren-gateway open` or the start notification: as good as the code while a code waits. */
  openerMatches(provided: unknown): boolean {
    if (!this.claim || provided === undefined) return false;
    return consumeOpener(this.d.vault.directory(), provided, this.now());
  }

  private markerPath(): string { return join(this.d.vault.directory(), CLAIMED_MARKER); }

  /** Bound to an account once, by a Connect that worked. Kept on disk: a restart never reopens the start access. */
  claimed(): boolean { return existsSync(this.markerPath()); }

  /** May a NEW start session be opened? Only on a gateway nobody has used and nobody has claimed. */
  available(): boolean {
    return !this.claimed() && this.d.vault.isPristine();
  }

  /**
   * Claimed by a Connect of this process whose page went away before the password: the Connect is still here, waiting
   * for a start session to take it over. Never after a restart (the signing key is gone) and never once a password is set.
   */
  resumable(): boolean {
    const c = this.connect;
    if (!(this.claimed() && !!this.signing && c?.status === 'ready' && !!c.result)) return false;
    // Nothing stored yet: no password, no account key, no credential. Otherwise the password step would refuse anyway.
    if (!this.d.vault.isPristine()) return false;
    if (this.resumeEnded()) { this.endResume(); return false; }
    return true;
  }

  /** When the resume ends (epoch ms): the enrolment code's end less the margin, and never later than RESUME_WINDOW_MS. */
  private resumeEndsAt(): number | null {
    const c = this.connect;
    if (c?.readyAt === undefined) return null;
    const byWindow = c.readyAt + RESUME_WINDOW_MS;
    const exp = c.result?.expiresAt;
    return exp === undefined ? byWindow : Math.min(byWindow, exp * 1000 - HANDOVER_MARGIN_MS);
  }

  /** The window also ends with nobody asking: the code file must not outlive it. */
  private armResumeTimer(c: StartConnect): void {
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    const endsAt = this.resumeEndsAt() ?? this.now() + RESUME_WINDOW_MS;
    this.resumeTimer = setTimeout(() => { this.resumeTimer = null; if (this.connect === c) this.endResume(); }, Math.max(0, endsAt - this.now()));
    this.resumeTimer.unref?.();
  }

  private resumeEnded(): boolean {
    const end = this.resumeEndsAt();
    return end !== null && this.now() >= end;
  }

  /**
   * The resume window is over and no password was set: the Connect is dropped (its key wiped), every start session ends,
   * the code stops working and its file goes, and the gateway is unclaimed again (nothing was stored on this computer).
   * A new code is made, as at a first start: the person begins again at Connect.
   */
  private endResume(): void {
    // The password is being set right now: it finishes with this Connect (the window never cuts a password in half).
    if (this.settingPassword) return;
    if (this.resumeTimer) { clearTimeout(this.resumeTimer); this.resumeTimer = null; }
    if (this.d.vault.hasPassword()) return;
    this.connect = null;
    this.signing?.privateSeed.fill(0);
    this.signing = null;
    this.flow.clear();
    this.sessions.endAll();
    this.claim = null;
    this.removeClaimFile();
    try { rmSync(this.markerPath(), { force: true }); } catch { /* claimed() stays true: no start access, as before */ }
    this.announceClaim();
  }

  /** May a start session be opened now: a new one, or one that resumes the Connect? The route still asks for the claim code. */
  openable(): boolean { return this.resumable() || this.available(); } // resumable() first: a window that just ended makes the gateway available again

  /**
   * Open a start session (the route sets its cookie and hands the token to the page, and has checked the claim code).
   * `resumed`: the gateway was claimed by this process's Connect, and this session now holds it; every earlier start
   * session is ended, so exactly one page goes on to the password.
   */
  open(): { cookie: string; token: string; id: string; resumed: boolean } {
    if (this.available()) {
      const s = this.sessions.open();
      const id = this.sessions.idOf(s.cookie)!;
      this.flow.add(id);
      return { ...s, id, resumed: false };
    }
    if (!this.resumable()) throw new SetupRefusal(409, 'start_unavailable');
    this.sessions.endAll();
    this.flow.clear();
    const s = this.sessions.open();
    const id = this.sessions.idOf(s.cookie)!;
    this.flow.add(id);
    this.connect!.sessionId = id;
    return { ...s, id, resumed: true };
  }

  /**
   * Is this request inside a start session that may still act? The session must be valid AND either the gateway is
   * still unclaimed or this is the session whose Connect claimed it (it goes on to the password).
   */
  sessionIdFor(cookie: string | undefined, token: string | undefined): string | null {
    const r = this.sessions.validate(cookie, token, true);
    if (!r.ok) return null;
    const id = this.sessions.idOf(cookie);
    if (!id || !this.flow.has(id)) return null;
    if (this.available()) return id;
    // Claimed: only the session that holds the claiming Connect goes on, only until the password and within the window.
    if (this.resumeEnded()) { this.endResume(); return null; }
    return this.connect?.sessionId === id && !this.d.vault.hasPassword() ? id : null;
  }

  /** Begin Connect. `port` is the port THIS server answers on (the Authority Server builds the redirect from it). */
  async connectStart(port: number, sessionId: string, localAddress?: string): Promise<{ authorizeUrl: string; expiresAt: number }> {
    if (this.settingPassword || !this.available()) throw new SetupRefusal(409, 'start_unavailable');
    if (!sessionId) throw new SetupRefusal(401, 'unauthorized');
    if (localAddress !== '127.0.0.1' && localAddress !== '::ffff:127.0.0.1') throw new SetupRefusal(409, 'connect_loopback_unsupported');
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new SetupRefusal(409, 'connect_port_unsupported');
    const signing = this.signing ?? await generateDeviceSigningKey();
    // Asked again after the wait: the password may have been set without a Connect meanwhile.
    if (this.settingPassword || !this.available()) throw new SetupRefusal(409, 'start_unavailable');
    this.signing ??= signing;
    const state = randomBytes(32);
    const verifier = randomBytes(32).toString('base64url');
    const challenge = sha256Ascii(verifier).toString('base64url');
    const expiresAt = this.now() + CONNECT_TTL_MS;
    this.connect = { state, verifier, port, sessionId, expiresAt, used: false, status: 'waiting' };
    const q = new URLSearchParams({ port: String(port), state: state.toString('base64url'), code_challenge: challenge });
    return { authorizeUrl: `${this.d.client.asUrl}/connect?${q.toString()}`, expiresAt };
  }

  /**
   * The system browser came back (no session: a cross-site redirect carries no SameSite=Strict cookie). `state`
   * authorises it: random, kept only here, single use. 'unknown' when it is not ours (set-up's Connect may own it).
   */
  async connectCallback(query: { state?: unknown; code?: unknown; error?: unknown }): Promise<'accepted' | 'unknown'> {
    const c = this.connect;
    if (!c || typeof query.state !== 'string') return 'unknown';
    let given: Buffer;
    try { given = Buffer.from(query.state, 'base64url'); } catch { return 'unknown'; }
    if (given.length !== c.state.length || !timingSafeEqual(given, c.state)) return 'unknown';
    if (c.used || c.expiresAt <= this.now()) return 'unknown';
    c.used = true;
    if (typeof query.error === 'string') {
      c.status = 'failed';
      c.failure = { code: 'connect_refused', ...(SAFE_CODE.test(query.error) ? { asCode: query.error } : {}) };
      return 'accepted';
    }
    if (typeof query.code !== 'string' || !query.code || query.code.length > 128 || !this.signing) {
      c.status = 'failed';
      c.failure = { code: 'connect_refused' };
      return 'accepted';
    }
    // A second gateway may have been claimed in between (another start session's Connect): the first one wins.
    if (this.claimed()) { c.status = 'failed'; c.failure = { code: 'start_unavailable' }; return 'accepted'; }
    try {
      const key = await this.d.checkAs();
      if (!key.ok) { c.status = 'failed'; c.failure = { code: key.certificate ? 'as_certificate' : key.code }; return 'accepted'; }
      const r = await this.d.client.call('POST', '/api/connect/token', {
        body: { code: query.code, code_verifier: c.verifier, gateway_key: Buffer.from(this.signing.publicKey).toString('base64url') },
      });
      // The password was set without this Connect meanwhile (setPasswordWithoutConnect), or is being set: it must not claim the gateway any more.
      if (this.connect !== c || this.settingPassword || !this.d.vault.isPristine()) return 'unknown';
      const body = r.body as { enrolment_code?: unknown; expires_at?: unknown; account?: { id?: unknown; name?: unknown; email?: unknown } } | null;
      const a = body?.account;
      if (r.status === 201 && typeof body?.enrolment_code === 'string' && body.enrolment_code.length > 0 && body.enrolment_code.length <= 128
        && typeof a?.id === 'string' && a.id.length > 0 && typeof a.name === 'string' && typeof a.email === 'string') {
        this.writeMarker(a.id);
        // The result first: the window's end is read from its enrolment code.
        c.result = {
          enrolmentCode: body.enrolment_code, account: { id: a.id, name: a.name, email: a.email },
          // No end named by the Authority Server: a short fixed one, never "forever".
          expiresAt: typeof body.expires_at === 'number' && Number.isFinite(body.expires_at) ? body.expires_at : Math.floor(this.now() / 1000) + HANDOVER_DEFAULT_TTL_S,
        };
        c.status = 'ready';
        c.readyAt = this.now();
        this.armResumeTimer(c);
      } else {
        c.status = 'failed';
        c.failure = r.status === 201
          ? { code: 'as_answer_invalid' }
          : { code: 'connect_refused', ...(asErrorCode(r.body) ? { asCode: asErrorCode(r.body) } : {}) };
      }
    } catch (err) {
      c.status = 'failed';
      c.failure = { code: err instanceof AsTlsMismatchError ? 'as_tls_mismatch' : err instanceof AsUnreachableError ? (err.certificate ? 'as_certificate' : 'as_unreachable') : 'connect_failed' };
    }
    return 'accepted';
  }

  /** The start session that began Connect asks how it went. The enrolment code never leaves this process. */
  connectStatus(sessionId: string): { state: 'waiting' | 'ready' | 'failed' | 'expired'; code?: string; asCode?: string; account?: ConnectAccount } {
    const c = this.connect;
    if (!c) throw new SetupRefusal(404, 'connect_not_started');
    if (c.sessionId !== sessionId) throw new SetupRefusal(403, 'connect_other_session');
    if (c.status === 'waiting' && c.expiresAt <= this.now()) return { state: 'expired', code: 'connect_timeout' };
    if (c.status === 'ready') return { state: 'ready', account: { name: c.result!.account.name, email: c.result!.account.email } };
    if (c.status === 'failed') return { state: 'failed', code: c.failure!.code, ...(c.failure!.asCode ? { asCode: c.failure!.asCode } : {}) };
    return { state: 'waiting' };
  }

  /**
   * The unlock password WITHOUT a Connect: for a person whose account already has a device. Connect refuses them (CHAIN_EXISTS) and names the
   * two other ways, adding this computer from a device they have or the master code; both need an unlocked vault, so without this step a new
   * computer could reach neither. Same start session (the setup code), only on a gateway nobody has used or claimed. Nothing is bound: which
   * account it is comes from the chain the person joins or recovers, verified there. The vault names no account, so an account-key sign-in
   * is refused on it, as for a vault of another account.
   */
  async setPasswordWithoutConnect(password: string, sessionId: string): Promise<void> {
    if (!this.available() || !this.flow.has(sessionId)) throw new SetupRefusal(409, 'start_unavailable');
    if (this.settingPassword) throw new SetupRefusal(409, 'setup_busy');
    this.settingPassword = true;
    try {
      await this.d.vault.createWithPassword(password, NO_ACCOUNT_YET);
    } catch {
      throw new SetupRefusal(409, 'start_unavailable');
    } finally {
      this.settingPassword = false;
    }
    // A Connect still open in another tab ends here: it must not claim a gateway that went another way.
    this.connect = null;
    this.signing?.privateSeed.fill(0);
    this.signing = null;
    this.flow.clear();
    this.sessions.endAll();
    this.claim = null;
    this.removeClaimFile();
  }

  /**
   * The unlock password, after Connect: the vault is created bound to the connected account, the signing key the
   * enrolment code is bound to goes into it, and the start access ends. The caller opens the first page session.
   */
  async setPassword(password: string, sessionId: string): Promise<{ account: ConnectAccount }> {
    const c = this.connect;
    if (!c || c.sessionId !== sessionId || c.status !== 'ready' || !c.result) throw new SetupRefusal(409, 'connect_not_ready');
    if (this.d.vault.hasPassword()) throw new SetupRefusal(409, 'password_exists');
    if (!this.signing) throw new SetupRefusal(409, 'connect_not_ready');
    if (this.settingPassword) throw new SetupRefusal(409, 'setup_busy');
    // Before the first await: neither the timer nor a status call may end the window while the vault is made.
    this.settingPassword = true;
    if (this.resumeTimer) { clearTimeout(this.resumeTimer); this.resumeTimer = null; }
    try {
      try {
        await this.d.vault.createWithPassword(password, c.result.account.id);
      } catch {
        // No password: the window goes on (and ends) as before.
        this.settingPassword = false;
        if (this.connect === c) this.armResumeTimer(c);
        throw new SetupRefusal(409, 'start_unavailable');
      }
    } finally {
      this.settingPassword = false;
    }
    storeDeviceSigningKey(this.d.vault, this.signing);
    const { enrolmentCode, account, expiresAt } = c.result;
    this.handover = { enrolmentCode, account: { name: account.name, email: account.email }, ...(expiresAt !== undefined ? { expiresAt } : {}) };
    // Sealed beside the signing key it is bound to: a page closed at the master code, a lock or a restart keeps it.
    try { this.d.vault.setSecretSlot(HANDOVER_SLOT, { v: 1, ...this.handover }); } catch { /* memory still holds it */ }
    this.connect = null;
    this.signing.privateSeed.fill(0);
    this.signing = null;
    this.flow.clear();
    this.sessions.endAll();
    // No start session can open any more: the code is not needed.
    this.claim = null;
    this.removeClaimFile();
    return { account: { name: account.name, email: account.email } };
  }

  /**
   * For set-up (lib/device-setup.ts): the Connect done before the vault existed, if there is one and its enrolment code
   * is still valid. Read from memory, else from the vault (after a restart; only while it is unlocked).
   */
  pending(): { enrolmentCode: string; account: ConnectAccount } | null {
    // Set up another way meanwhile (pairing, recovery): what Connect left is not needed any more.
    if (this.d.chainExists?.()) { if (this.handover || this.hasHandoverSlot()) this.clear(); return null; }
    const h = this.handover ?? this.readHandover();
    if (!h) return null;
    if (h.expiresAt !== undefined && h.expiresAt * 1000 - HANDOVER_MARGIN_MS <= this.now()) { this.clear(); return null; }
    this.handover = h;
    return { enrolmentCode: h.enrolmentCode, account: h.account };
  }

  /** Set-up's finish stored the chain (or the code ran out): what Connect left is no longer needed. */
  clear(): void {
    this.handover = null;
    try { if (this.d.vault.isUnlocked() && this.d.vault.hasSecretSlot(HANDOVER_SLOT)) this.d.vault.setSecretSlot(HANDOVER_SLOT, null); } catch { /* locked: cleared on the next read */ }
  }

  private hasHandoverSlot(): boolean {
    try { return this.d.vault.isUnlocked() && this.d.vault.hasSecretSlot(HANDOVER_SLOT) && this.d.vault.getSecretSlot(HANDOVER_SLOT) !== null; } catch { return false; }
  }

  private readHandover(): Handover | null {
    if (!this.d.vault.isUnlocked()) return null;
    let raw: Record<string, unknown> | null = null;
    try { raw = this.d.vault.getSecretSlot<Record<string, unknown>>(HANDOVER_SLOT); } catch { return null; }
    if (!raw || raw.v !== 1) return null;
    const { enrolmentCode, account, expiresAt } = raw as { enrolmentCode?: unknown; account?: { name?: unknown; email?: unknown }; expiresAt?: unknown };
    if (typeof enrolmentCode !== 'string' || !enrolmentCode || typeof account?.name !== 'string' || typeof account.email !== 'string') return null;
    if (expiresAt !== undefined && typeof expiresAt !== 'number') return null;
    return { enrolmentCode, account: { name: account.name, email: account.email }, ...(typeof expiresAt === 'number' ? { expiresAt } : {}) };
  }

  private writeMarker(accountId: string): void {
    const dir = this.d.vault.directory();
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `${CLAIMED_MARKER}.tmp`);
    writeFileSync(tmp, JSON.stringify({ v: 1, accountId, claimedAt: Math.floor(this.now() / 1000) }), { mode: 0o600 });
    renameSync(tmp, this.markerPath());
  }
}
