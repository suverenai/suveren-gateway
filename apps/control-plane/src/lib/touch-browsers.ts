/**
 * Which browsers may ask for a touch (security review 2026-12, finding 1b; design temp/1.0/sec-059-design.md).
 *
 * A touch on Touch ID / Windows Hello opens a page session (DEC-92). Who ASKED for the touch was never checked: any
 * program that reached 127.0.0.1 on the page's port (also one of another OS user, loopback is shared) could make the
 * prompt appear, and the person's habitual touch handed THAT program a 12-hour page session.
 *
 * At the HTTP level a fresh browser and such a program look the same. What tells the person's browser apart is a
 * secret it was given EARLIER, when the person proved themselves with the unlock password. So a password sign-in
 * (and the first password, and the password at turning Touch ID on) gives this browser two secrets, both required,
 * the way the page session has two:
 *  - a cookie, HttpOnly (script cannot read it), with this gateway's port in its name (two gateways on one computer
 *    do not overwrite each other's), Path=/auth, 30 days;
 *  - a key the page keeps in this origin's local storage and sends as a header. Local storage is per port; cookies
 *    are not (a server another user runs on another port of localhost receives our cookie, never the key).
 * The touch route asks for a touch only when both match. Only their hashes are on disk (outside the vault: the check
 * runs while the vault is still locked).
 *
 * Not covered: a program of the SAME OS user that reads the browser's own cookie and storage files. That program can
 * do much else as the person already (the class platform.ts accepts).
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic-write';
import { parseCookie } from './page-session';
import { removeOpeners, TOUCH_OPENER_DIR } from '../../../../bundle/lib/first-start-opener.mjs';
import { removeHandoffs } from '../../../../bundle/lib/handoff.mjs';

/** The header that carries the page's key. */
export const TOUCH_BROWSER_HEADER = 'x-suveren-touch-browser';
/** A browser that has not signed in for this long must type the password once again before a touch works there. */
export const TOUCH_BROWSER_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
/** At most this many browsers; the one used longest ago goes first. */
export const TOUCH_BROWSER_MAX = 10;
const FILE = 'touch-browsers.json';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

/** The cookie's name for the gateway on this port. */
export const touchCookieName = (port: number): string => `suveren_touch_${port}`;

interface Entry { c: string; k: string; at: number }

export interface IssuedBrowser {
  /** The `Set-Cookie` value. */
  setCookie: string;
  /** Goes to the page (JSON field `touchBrowserKey`), which keeps it in local storage. */
  key: string;
}

export interface Presented { cookie?: string; key?: string }

/** What a request presents: the cookie for its port and the header. */
export function presentedBy(headers: { cookie?: string; [h: string]: unknown }, port: number): Presented {
  const key = headers[TOUCH_BROWSER_HEADER];
  return { cookie: parseCookie(headers.cookie, touchCookieName(port)), key: typeof key === 'string' ? key : undefined };
}

export class TouchBrowsers {
  /** Set by {@link clear}: entries from before it never count again in this process, even if the file could not be written. */
  private clearedAt = -Infinity;

  constructor(private readonly dir: string, private readonly now: () => number = () => Date.now()) {}

  private path(): string { return join(this.dir, FILE); }

  private read(): Entry[] {
    try {
      const raw = JSON.parse(readFileSync(this.path(), 'utf-8')) as { v?: unknown; entries?: unknown };
      if (raw.v !== 1 || !Array.isArray(raw.entries)) return [];
      const t = this.now();
      return raw.entries.filter((e): e is Entry => !!e && typeof e.c === 'string' && typeof e.k === 'string' && typeof e.at === 'number' && t - e.at < TOUCH_BROWSER_IDLE_MS && e.at > this.clearedAt);
    } catch {
      // Missing or unreadable: no browser is known, and a touch is not asked for (fails closed; the password still works).
      return [];
    }
  }

  private write(entries: Entry[]): void {
    writeFileAtomic(this.path(), JSON.stringify({ v: 1, entries }), 0o600);
  }

  /**
   * After the person proved themselves with the password in this browser. A browser that already holds a valid pair
   * keeps it (its 30 days restart); otherwise it gets a new pair.
   */
  issue(port: number, presented: Presented = {}): IssuedBrowser {
    if (this.renew(presented)) return { setCookie: this.cookieHeader(port, presented.cookie!), key: presented.key! };
    const cookie = randomBytes(32).toString('base64url');
    const key = randomBytes(32).toString('base64url');
    // This browser's earlier entry (its cookie, with a key it lost) goes, so re-typing the password does not fill the list.
    const own = presented.cookie && presented.cookie.length <= 128 ? sha(presented.cookie) : null;
    const entries = this.read().filter(e => !own || !same(e.c, own)).sort((a, b) => b.at - a.at).slice(0, TOUCH_BROWSER_MAX - 1);
    entries.unshift({ c: sha(cookie), k: sha(key), at: Math.max(this.now(), this.clearedAt + 1) });
    this.write(entries);
    return { setCookie: this.cookieHeader(port, cookie), key };
  }

  private find(entries: Entry[], p: Presented): Entry | undefined {
    if (!p.cookie || !p.key || p.cookie.length > 128 || p.key.length > 128) return undefined;
    const c = sha(p.cookie);
    const k = sha(p.key);
    // Both halves of ONE entry: a cookie of one browser and the key of another do not add up.
    return entries.find(e => same(e.c, c) && same(e.k, k));
  }

  /** Does the caller present a known browser's two secrets? Changes nothing. */
  knows(p: Presented): boolean {
    return !!this.find(this.read(), p);
  }

  /** Like {@link knows}, and the browser's 30 days restart (a sign-in by touch or password there). */
  renew(p: Presented): boolean {
    const entries = this.read();
    const e = this.find(entries, p);
    if (!e) return false;
    e.at = this.now();
    try { this.write(entries); } catch { /* a failed renewal must not refuse the sign-in that proved the browser */ }
    return true;
  }

  /** Forget every browser (Touch ID unlock turned off, the password changed): the password is needed once again in each. */
  clear(): void {
    // In memory first: even if the file cannot be written, no browser known so far counts again until a restart.
    // The `at` of a later entry is strictly greater.
    this.clearedAt = this.now();
    // Openers for one touch and their hand-off pages made before this stand for the old state: they go too.
    removeOpeners(this.dir, TOUCH_OPENER_DIR);
    removeHandoffs(this.dir);
    try {
      this.write([]);
    } catch (err) {
      console.error('[Control Plane] Forgetting the Touch ID browsers on disk failed (forgotten until a restart):', err instanceof Error ? err.name : 'error');
      throw err;
    }
  }

  count(): number { return this.read().length; }

  cookieHeader(port: number, cookie: string): string {
    return `${touchCookieName(port)}=${cookie}; Path=/auth; Max-Age=${Math.floor(TOUCH_BROWSER_IDLE_MS / 1000)}; HttpOnly; SameSite=Strict`;
  }
}

/** Add one `Set-Cookie` to a response without dropping one set before. */
export function appendSetCookie(res: { getHeader(n: string): unknown; setHeader(n: string, v: string | string[]): unknown }, value: string): void {
  const prev = res.getHeader('Set-Cookie');
  const list = prev === undefined ? [] : Array.isArray(prev) ? prev.map(String) : [String(prev)];
  res.setHeader('Set-Cookie', [...list, value]);
}
