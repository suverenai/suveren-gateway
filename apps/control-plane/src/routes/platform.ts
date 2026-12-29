/**
 * Unlock by Touch ID and this computer's check key (device-keys plan 5a; DEC-38, DEC-47). API only,
 * no screens. Mounted at /auth, behind SUVEREN_DEVICE_KEYS=on, and only where the control plane
 * was given the native helper (lib/platform-helper.ts):
 *
 *   GET  /auth/platform/status         is unlock by Touch ID / Windows Hello enabled, and on which OS (`platform`: macos | windows
 *                                      | null, from the gateway's own OS, so the page can name the right one; no page session, starts nothing)
 *   POST /auth/unlock/platform         unlock the vault with a touch and open a page session (PLATFORM_UNLOCK_OPENS_PAGE_SESSION, DEC-92);
 *                                      only for a browser that signed in here with the password before (lib/touch-browsers.ts)
 *   GET  /auth/platform/capabilities   what this computer can do (page session; starts the helper, no touch), incl. how its check
 *                                      is given (`checkWith`: touch | password | null) and what a new one would be (`newCheckWith`), and
 *                                      whether Windows Hello may stand in for the typed password at a check (`presenceForPassword`)
 *   POST /auth/platform/enable         { password } turn unlock by Touch ID on (page session; the password, a fresh check where there is
 *                                      a check key, and one touch for the test unwrap)
 *   POST /auth/platform/disable        { password } turn it off AND re-key the vault key (page session; the password, a fresh check)
 *   POST /auth/platform/check-key/reset  { password, recoveryCode } clear a check key the helper reported invalid (page session)
 *   POST /auth/confirm/check           confirm ONE change request with the check key (page session; one touch); on Windows with the
 *                                      password check key, `{ withPlatform: true }` confirms it with Windows Hello instead of the password
 *
 * Every code is neutral; the messages are placeholders. The words the person reads are the maintainer's (O19).
 * No response and no log line carries a key, a wrap, a key blob or the helper's own message.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import type { Vault } from '../lib/vault';
import { PlatformUnlockError, PreCheckRefusal } from '../lib/vault';
import { sessionCookieHeader, checkOriginAndHost, parseCookie, SESSION_COOKIE } from '../lib/page-session';
import type { UnlockLimiter } from '../lib/unlock-limiter';
import { type ChangeConfirmations, canonicalJson } from '../lib/change-confirmation';
import type { McpRekeyClient } from '../lib/vault';
import type { DeviceChainStore } from '../lib/device-chain-store';
import { deviceKeys } from '../lib/device-keys-lazy';
import { pageSessionVerdict, type PageSessionDeps } from '../middleware/auth';
import { appendSetCookie, presentedBy } from '../lib/touch-browsers';
import type { PlatformHelper } from '../lib/platform-helper';
import { CheckError, checkAuthFrom, isPasswordCheckKey, type CheckKeyStore, type PlatformChecks } from '../lib/platform-checks';

/**
 * Does a Touch ID unlock also open a PAGE SESSION (the browser's way into the gateway's own routes)? YES.
 *
 * Decided by the maintainer on 2026-11-20 (DEC-92, after testing on the dev lane): Touch ID opens the gateway page
 * too, not only the vault. Risk accepted: the page session is what an AI that drives the page would use, and a Touch
 * ID prompt can be confirmed out of habit by a person while an AI-driven page asks for it. Until then (S1 to S3,
 * O29) the password was the only way to a session. A session opened by a touch has exactly the limits of a password
 * session (DEC-47: one hour without use, 12 hours after the last check, restart, lock, sleep, user switch). On an
 * already unlocked vault a touch verifies the key and opens a session, the way the password does.
 * Since 0.59 (security review 2026-12, finding 1b) only for a BROWSER that signed in here with the password before
 * (lib/touch-browsers.ts): any other caller is refused before a prompt appears.
 * With `false` (tests only, through `opensPageSession`) a touch opens the vault and the page needs the password.
 */
export const PLATFORM_UNLOCK_OPENS_PAGE_SESSION = true;

/** Placeholder messages, by code. Wording is the maintainer's (O19). */
export const PLATFORM_MESSAGES: Record<string, string> = {
  origin_refused: 'Request refused.',
  not_local: 'This needs the gateway to listen on this computer only.',
  unauthorized: 'Unauthorized.',
  no_password: 'No password is set.',
  locked: 'The gateway is locked.',
  already_unlocked: 'The gateway is already unlocked.',
  already_enabled: 'Unlock by Touch ID is already on.',
  not_enabled: 'Unlock by Touch ID is not on.',
  rekey_pending: 'Not finished.',
  busy: 'Another Touch ID step is running.',
  vault_changed: 'The vault changed meanwhile. Try again.',
  wrap_mismatch: 'Touch ID did not open this vault. Use the password.',
  hello_not_deterministic: 'Windows Hello does not work for the gateway on this computer. Nothing changed. Use your unlock password.',
  platform_presence_unavailable: 'Windows Hello is not on for this gateway. Type your unlock password instead.',
  too_many_attempts: 'Too many attempts. Try again later.',
  wrong_password: 'Wrong password.',
  wrong_recovery_code: 'That is not this account\'s master code.',
  key_not_reported_invalid: 'The check key still works, or was not tried. Nothing was cleared.',
  no_check_key: 'This computer has no check key.',
  cancelled: 'Cancelled.',
  not_recognised: 'Not recognised.',
  biometry_locked: 'Touch ID is locked. Use the Mac password or the unlock password.',
  no_biometry: 'This computer has no Touch ID.',
  interaction_required: 'A touch is needed.',
  key_invalid: 'The key does not work here any more. Use the password.',
  touch_not_here: 'Sign in with the password in this browser first.',
  helper_failed: 'The helper did not work. Use the password.',
  helper_unavailable: 'No Touch ID helper is available here.',
  check_invalid: 'The helper answered with something that is not a valid check.',
  request_unknown: 'No such open request.',
  bad_request: 'Bad request.',
};

const HELPER_STATUS: Record<string, number> = {
  user_cancelled: 409, auth_failed: 401, check_invalid: 502, biometry_locked: 409, no_biometry: 409, interaction_required: 409,
  key_invalid: 409, unwrap_failed: 409, no_secure_hardware: 409, hello_not_deterministic: 409,
};
const HELPER_CODE: Record<string, string> = {
  user_cancelled: 'cancelled', check_invalid: 'check_invalid', auth_failed: 'not_recognised', biometry_locked: 'biometry_locked', no_biometry: 'no_biometry',
  interaction_required: 'interaction_required', key_invalid: 'key_invalid', unwrap_failed: 'wrap_mismatch', no_secure_hardware: 'helper_unavailable',
  hello_not_deterministic: 'hello_not_deterministic',
};

/** Why there is no usable helper here (lib/platform-helper.ts HelperUnavailable): the password path is the answer. */
const UNAVAILABLE = new Set(['unsupported_platform', 'unsupported_arch', 'helper_not_installed', 'helper_modified', 'caller_refused']);

function fail(res: Response, status: number, code: string, extra: Record<string, unknown> = {}): void {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json({ error: code, code, message: PLATFORM_MESSAGES[code] ?? code, ...extra });
}

/** The vault's refusal as a response. A helper failure keeps only the helper's CODE. */
function refusal(res: Response, err: unknown): void {
  if (err instanceof PlatformUnlockError || err instanceof CheckError) {
    const code = err.code;
    const h = err.helperCode;
    if (code === 'helper_failed' && h) {
      if (UNAVAILABLE.has(h)) { fail(res, 409, 'helper_unavailable', { reason: h }); return; }
      const mapped = HELPER_CODE[h];
      if (mapped) { fail(res, HELPER_STATUS[h] ?? 409, mapped); return; }
      fail(res, 502, 'helper_failed', { helperCode: h });
      return;
    }
    const status: Record<string, number> = {
      locked: 401, no_password: 409, already_unlocked: 409, already_enabled: 409, not_enabled: 409, rekey_pending: 409,
      busy: 409, vault_changed: 409, wrap_mismatch: 409, no_helper: 409, check_invalid: 502, wrong_password: 401, no_check_key: 409, wrong_recovery_code: 401, key_not_reported_invalid: 409, bad_request: 400,
    };
    fail(res, status[code] ?? 409, code === 'no_helper' ? 'helper_unavailable' : code, err instanceof CheckError && !PLATFORM_MESSAGES[code] ? { reason: code } : {});
    return;
  }
  console.error('[Control Plane] Touch ID step failed:', err instanceof Error ? err.name : 'error');
  fail(res, 500, 'bad_request');
}

export interface PlatformRouterDeps {
  vault: Vault;
  pageSession: PageSessionDeps;
  /** Its own limiter: a program that spams the prompt must not lock the password out. */
  limiter: UnlockLimiter;
  confirmations: ChangeConfirmations;
  host: PlatformHelper;
  checks: PlatformChecks;
  checkStore: CheckKeyStore;
  /** After a successful unlock, once the answer is sent (the sign-in by device key). */
  afterUnlock?: () => void;
  /** The password's limiter (turning Touch ID unlock on or off, clearing a check key, all take the password). */
  passwordLimiter: UnlockLimiter;
  chain: DeviceChainStore;
  mcp?: McpRekeyClient;
  /** Default PLATFORM_UNLOCK_OPENS_PAGE_SESSION. Tests set it to see the other branch. */
  opensPageSession?: boolean;
  /**
   * Uses up a single-use touch opener (bundle/lib/first-start-opener.mjs, TOUCH_OPENER_DIR): true if it was valid. It lets
   * a browser this gateway does not know ask for ONE touch. Only this OS user can make one (a file in the owner-only data
   * folder: `suveren-gateway open`, the "unlock me" notification), so another OS user still gets no prompt. Unset: none.
   */
  consumeTouchOpener?: (token: unknown) => boolean;
  /** Is it a valid touch opener now? Changes nothing: a stranger's made-up opener is refused before the limiter counts. */
  touchOpenerValid?: (token: unknown) => boolean;
}

export function createPlatformRouter(deps: PlatformRouterDeps): Router {
  const { vault, pageSession, limiter, confirmations, host, checks, checkStore, afterUnlock, passwordLimiter, chain, mcp } = deps;
  const opensSession = deps.opensPageSession ?? PLATFORM_UNLOCK_OPENS_PAGE_SESSION;
  const router = Router();

  const sameOrigin = (req: Request, res: Response, next: NextFunction): void => {
    if (!checkOriginAndHost(req.method, req.headers.host, req.headers.origin)) { fail(res, 403, 'origin_refused'); return; }
    if (!pageSession.listensOnLoopbackOnly) { fail(res, 403, 'not_local'); return; }
    next();
  };
  const withSession = (req: Request, res: Response, next: NextFunction): void => {
    const v = pageSessionVerdict(vault, pageSession, req);
    if (!v.ok) { fail(res, v.status, v.code === 'origin_refused' || v.code === 'not_local' ? v.code : 'unauthorized', { reason: v.code }); return; }
    if (!vault.hasPassword()) { fail(res, 409, 'no_password'); return; }
    next();
  };
  const sessionIdOf = (req: Request): string => pageSession.sessions.idOf(parseCookie(req.headers.cookie, SESSION_COOKIE)) ?? '';
  const portOf = (req: Request): number => req.socket.localPort ?? 0;
  /** Did this browser sign in here with the password before (both of its secrets)? A missing store: no. */
  const knownBrowser = (req: Request): boolean => {
    try { return !!pageSession.touchBrowsers?.knows(presentedBy(req.headers, portOf(req))); } catch { return false; }
  };

  router.get('/platform/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // `platform`: the OS this gateway runs on (never the browser's user agent), so the page says "Touch ID" or "Windows Hello".
    const os = host.osPlatform;
    // `touchHere`: does this caller present the secrets of a browser that signed in here with the password? Only then
    // does a touch open the page (lib/touch-browsers.ts); the page offers the Touch ID button only then.
    res.json({ ok: true, unlockEnabled: vault.hasPlatformUnlock(), touchHere: knownBrowser(req), platform: os === 'darwin' ? 'macos' : os === 'win32' ? 'windows' : null });
  });

  router.post('/unlock/platform', sameOrigin, async (req, res) => {
    if (!vault.hasPassword()) { fail(res, 409, 'no_password'); return; }
    const already = vault.isUnlocked();
    // Unlocked already: a touch can only be asked for to open a page session, which it does not (see the constant).
    if (already && !opensSession) { fail(res, 409, 'already_unlocked'); return; }
    // Who asks for the touch (security review 2026-12, finding 1b): only a browser that signed in here with the password
    // before. Anyone else (any program on this computer, also another OS user's) is refused BEFORE a prompt appears, so
    // a habitual touch can never hand them a page session. Locked or open vault alike. The password still works.
    // (Touch ID unlock off: the vault answers `not_enabled` below, without a prompt, as before.)
    // Also with the constant off (the vault alone): a stranger may not even make the prompt appear.
    // A browser not known here (after the update every browser, or after 30 days away) may ask once with a touch opener
    // that only this OS user can make: someone who only ever used Touch ID is never locked out of their own page. It is
    // used up here, before the prompt, whether or not the touch happens.
    const opener = (req.body as { opener?: unknown } | undefined)?.opener;
    const needsOpener = vault.hasPlatformUnlock() && !knownBrowser(req);
    // Refused before the limiter counts (another user's made-up openers must not use up the person's attempts) and
    // before any prompt.
    if (needsOpener && !(deps.consumeTouchOpener && deps.touchOpenerValid?.(opener))) { fail(res, 403, 'touch_not_here'); return; }
    const attempt = limiter.begin();
    if (!attempt.allowed) {
      // A refused attempt does not use the opener up (it is taken only right before the prompt).
      res.setHeader('Retry-After', String(attempt.retryAfterSeconds));
      fail(res, 429, 'too_many_attempts', { retryAfterSeconds: attempt.retryAfterSeconds });
      return;
    }
    const viaOpener = needsOpener && deps.consumeTouchOpener!(opener);
    if (needsOpener && !viaOpener) { fail(res, 403, 'touch_not_here'); return; }
    try {
      if (already) await vault.verifyWithPlatform();
      else await vault.unlockWithPlatform();
    } catch (err) {
      refusal(res, err);
      return;
    }
    limiter.succeed();
    res.setHeader('Cache-Control', 'no-store');
    if (opensSession) {
      // Checked again after the touch (a password change elsewhere may have forgotten this browser meanwhile), and its
      // 30 days restart: on disk and in the browser (the cookie is sent again with a fresh Max-Age).
      const presented = presentedBy(req.headers, portOf(req));
      if (viaOpener) {
        // The opener stood for this browser: the person touched, so it is known from now on (the same two secrets a
        // password sign-in gives); the next touch here needs no opener.
        const s = pageSession.sessions.open();
        res.setHeader('Set-Cookie', sessionCookieHeader(s.cookie));
        let touchBrowserKey: string | undefined;
        try {
          const b = pageSession.touchBrowsers?.issue(portOf(req), presented);
          if (b) { appendSetCookie(res, b.setCookie); touchBrowserKey = b.key; }
        } catch { /* the session stands; the next touch in this browser needs an opener or the password again */ }
        res.json({ ok: true, unlocked: true, sessionOpened: true, sessionToken: s.token, ...(touchBrowserKey ? { touchBrowserKey } : {}) });
        if (!already) afterUnlock?.();
        return;
      }
      let still = false;
      try { still = !!pageSession.touchBrowsers?.renew(presented); } catch { still = false; }
      if (!still) { fail(res, 403, 'touch_not_here'); return; }
      const s = pageSession.sessions.open();
      res.setHeader('Set-Cookie', sessionCookieHeader(s.cookie));
      appendSetCookie(res, pageSession.touchBrowsers!.cookieHeader(portOf(req), presented.cookie!));
      res.json({ ok: true, unlocked: true, sessionOpened: true, sessionToken: s.token });
    } else {
      // The vault is open (the agents continue); the page needs the unlock password for a session.
      res.json({ ok: true, unlocked: true, sessionOpened: false });
    }
    if (!already) afterUnlock?.();
  });

  router.get('/platform/capabilities', sameOrigin, withSession, async (_req, res) => {
    const s = await host.status();
    res.setHeader('Cache-Control', 'no-store');
    // `checkKey`: a TOUCH ID check key (unchanged meaning). `checkWith`: how this computer's check is given now (null: none).
    // `newCheckWith`: what a check key made here now would be (null: none can be made now). `passwordChoice`: an Apple silicon Mac
    // whose helper says it has no Touch ID now: the page may OFFER the password check key; it is made only when the person picks it.
    res.json({ ok: true, ...s, unlockEnabled: vault.hasPlatformUnlock(), checkKey: checkStore.hasTouch(), checkWith: checkStore.kind(), newCheckWith: await checks.kindForNew(), passwordChoice: await checks.passwordChoice(), presenceForPassword: checks.presenceForPassword() });
  });

  const withPassword = async (req: Request, res: Response, go: (password: string, forgive: () => void) => Promise<void>): Promise<void> => {
    const password = (req.body as { password?: unknown } | undefined)?.password;
    if (typeof password !== 'string' || !password || password.length > 256) { fail(res, 400, 'bad_request'); return; }
    const attempt = passwordLimiter.begin();
    if (!attempt.allowed) {
      res.setHeader('Retry-After', String(attempt.retryAfterSeconds));
      fail(res, 429, 'too_many_attempts', { retryAfterSeconds: attempt.retryAfterSeconds });
      return;
    }
    try {
      await go(password, attempt.forgive);
      passwordLimiter.succeed();
    } catch (err) {
      refusal(res, err);
    }
  };

  router.post('/platform/enable', sameOrigin, withSession, (req, res) => withPassword(req, res, async (password, forgive) => {
    // Only a WRONG password counts on the shared limiter: once it is verified, a touch that does not happen (cancelled, timed out) is forgiven.
    let r;
    try {
      r = await vault.enablePlatformUnlock(password, () => passwordLimiter.succeed());
    } catch (err) {
      // Refused before the password was looked at (nothing to guess from these answers): not an attempt.
      if (err instanceof PreCheckRefusal) forgive();
      throw err;
    }
    res.setHeader('Cache-Control', 'no-store');
    // The password was typed in this browser just now: a touch may open the page here (lib/touch-browsers.ts).
    let touchBrowserKey: string | undefined;
    try {
      const b = pageSession.touchBrowsers?.issue(portOf(req), presentedBy(req.headers, portOf(req)));
      if (b) { appendSetCookie(res, b.setCookie); touchBrowserKey = b.key; }
    } catch { /* Touch ID is on; this browser needs one password sign-in before a touch works here */ }
    res.json({ ok: true, backend: r.backend, policy: r.policy, ...(touchBrowserKey ? { touchBrowserKey } : {}) });
  }));

  router.post('/platform/disable', sameOrigin, withSession, (req, res) => withPassword(req, res, async (password) => {
    const moved = await vault.disablePlatformUnlock(password, mcp);
    // Touch ID unlock is off: no browser may ask for a touch any more; turning it on again starts from the password.
    try { pageSession.touchBrowsers?.clear(); } catch { /* forgotten in memory until a restart; logged */ }
    res.setHeader('Cache-Control', 'no-store');
    // Like the move to a password: if the MCP server has not confirmed the new key, the marker stays and the retry finishes it.
    if (moved.outcome === 'locked') { fail(res, 503, 'rekey_pending'); return; }
    res.status(moved.outcome === 'done' ? 200 : 202).json({ ok: true, ...(moved.outcome === 'done' ? {} : { rekeyPending: true }) });
  }));

  /**
   * The way out of a fingerprint change (the helper said `key_invalid`): on THIS computer, with the unlock password
   * and the recovery code, the stale check key is cleared, so connector-login changes take the password again
   * (plan section 7: the password stands in only where the computer has no check key). Logged, with no secret.
   * Only after the helper really reported the key invalid (a working key is never dropped this way).
   * The device chain still names the old check key. A root-signed `set` that replaces it needs an email-link session
   * at the Authority Server (plan 3.2, DEC-15), which a program on 127.0.0.1 cannot present: NOT built here.
   */
  router.post('/platform/check-key/reset', sameOrigin, withSession, (req, res) => withPassword(req, res, async (password) => {
    const code = (req.body as { recoveryCode?: unknown } | undefined)?.recoveryCode;
    if (typeof code !== 'string' || !code || code.length > 128) throw new PlatformUnlockError('bad_request');
    if (!checkStore.has()) throw new PlatformUnlockError('no_check_key');
    if (!checks.invalidSeen) throw new PlatformUnlockError('key_not_reported_invalid');
    if (!(await vault.verifyPassword(password))) throw new PlatformUnlockError('wrong_password');
    const dk = await deviceKeys();
    let stored;
    try { stored = chain.read(); } catch { throw new PlatformUnlockError('bad_request'); }
    let did: string | null = null;
    try {
      if (await dk.isValidRecoveryCode(code)) {
        const root = await dk.rootKeyFromRecoveryCode(code);
        did = root.did;
        root.privateSeed.fill(0);
      }
    } catch { did = null; }
    if (!stored || did !== stored.rootDid) throw new PlatformUnlockError('wrong_recovery_code');
    checkStore.write(null);
    checks.invalidSeen = false;
    console.warn('[Control Plane] The check key of this computer was cleared at the person\'s request (the helper reported it invalid). Connector-login changes take the unlock password again; the device chain still names the old check key.');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, cleared: true, chainStillNamesCheckKey: true, replacement: 'needs_email_link' });
  }));

  /**
   * The computer's check over ONE change request: the check key signs the SHA-256 of the canonical JSON of the
   * request the gateway built (plan section 7, "Computer path"). One touch; the prompt says what kind of change
   * it is, from the object. The request is spent by the change itself (`ChangeConfirmations.consume`).
   * One prompt at a time: a second request while one is on screen is refused, not queued.
   */
  let prompting = false;
  router.post('/confirm/check', sameOrigin, withSession, async (req, res) => {
    const requestId = (req.body as { request_id?: unknown } | undefined)?.request_id;
    if (typeof requestId !== 'string' || !requestId || requestId.length > 64) { fail(res, 400, 'bad_request'); return; }
    if (prompting) { fail(res, 409, 'busy'); return; }
    prompting = true;
    try {
      let key;
      try { key = checkStore.read(); } catch { fail(res, 500, 'bad_request'); return; }
      if (!key) { fail(res, 409, 'no_check_key'); return; }
      const sessionId = sessionIdOf(req);
      if (isPasswordCheckKey(key)) {
        // The password check key confirms through the password route (/auth/confirm). On Windows, where unlock by Windows Hello is
        // on, `withPlatform: true` confirms here with Windows Hello instead of the typed password (owner decision 2026-11-30): the
        // same confirmation the password gives, after a fresh Hello unwrap of the vault key (lib/platform-checks.ts platformPresence).
        if (checkAuthFrom(req.body)?.withPlatform !== true) { fail(res, 409, 'no_check_key'); return; }
        if (!confirmations.openRequest(sessionId, requestId)) { fail(res, 404, 'request_unknown'); return; }
        try { await checks.confirmPresence(); } catch (err) {
          if (err instanceof CheckError && err.code === 'too_many_attempts') { fail(res, 429, 'too_many_attempts', { retryAfterSeconds: err.retryAfterSeconds }); return; }
          if (err instanceof CheckError && err.code === 'platform_presence_unavailable') { fail(res, 409, 'platform_presence_unavailable'); return; }
          refusal(res, err);
          return;
        }
        if (!confirmations.confirm(sessionId, requestId, 'password')) { fail(res, 404, 'request_unknown'); return; }
        res.setHeader('Cache-Control', 'no-store');
        res.json({ ok: true, confirmation: requestId });
        return;
      }
      const request = confirmations.openRequest(sessionId, requestId);
      if (!request) { fail(res, 404, 'request_unknown'); return; }
      try {
        await checks.sign(key, new TextEncoder().encode(canonicalJson(request)));
      } catch (err) {
        refusal(res, err);
        return;
      }
      if (!confirmations.confirm(sessionId, requestId, 'check')) { fail(res, 404, 'request_unknown'); return; }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, confirmation: requestId });
    } finally {
      prompting = false;
    }
  });

  return router;
}
