/**
 * Auth routes — cookie-less API key authentication.
 *
 * Login: rate-limited, validates API key against SP, captures SP session cookie
 * server-side, derives vault key, pushes both to MCP. No cookies sent to browser.
 *
 * Logout: requires auth (prevents anonymous DoS).
 */

import { ACCOUNT_MISMATCH, PASSWORD_CHANGED } from '../lib/signin-texts';
import { withTransientRetry } from '../lib/transient-retry';
import { handOffToMcp, MCP_HANDOFF_FAILED_MESSAGE } from '../lib/mcp-handoff';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { credentialsToPush } from '../lib/sign-in-group';
import { runReplacements } from '../lib/connector-replacement';
import { configure, mcpRekeyClient, unconfigureSession, getManifests, replaceIntegration, pushServiceCredentials, resyncGates, startPendingIntegrations, stopAndRemoveAllIntegrations } from '../lib/mcp-bridge';
import type { Vault } from '../lib/vault';
import { loadOrGenerateKeyPair, getPublicKey } from '../lib/e2e-key-manager';
import { clientVersionHeaders } from '../lib/client-version';
import { readPairing, writePairing, recordTlsPin, fingerprintOf } from '../lib/as-pairing';
import { verifyAsHoldsKey, AsChallengeUnreachableError, AsChallengeInvalidError, AsTlsMismatchError } from '../lib/as-challenge';
import { resolvePinTls, resolvePinTlsExpectedFingerprint, clearPinTlsExpectedFingerprint } from '../lib/as-config';
import { fetchAs, AsUntrustedCertificateError, type AsFetchPinning } from '../lib/as-tls-pin';
import { activeTeamId } from '../lib/managed-team';
import { managedWrongTeamMessage } from '../lib/session-lock';
import { pageSessionVerdict, type PageSessionDeps } from '../middleware/auth';
import { isBearerCredential } from '../lib/as-credential';

import { AS_NOT_CONFIGURED, AS_NOT_CONFIGURED_MESSAGE } from '../middleware/as-not-configured';

type Middleware = (req: Request, res: Response, next: NextFunction) => void;

export interface AuthRouterPairingOptions {
  /** The resolved Authority Server URL this process is using (as-config.ts). */
  asUrl: string;
  /** Where as-pairing.json lives. */
  dataDir: string;
}

export interface AsKeyCheckResult {
  ok: boolean;
  publicKeyHex?: string;
  /**
   * The TLS SPKI pin captured/refreshed by THIS verified challenge, or the
   * one already on file — captured at EVERY sign-in regardless of whether
   * pin-tls is on (see as-tls-pin.ts's module doc comment), so Settings
   * always has a fingerprint to show and turning pin-tls on later never
   * needs a fresh trust-on-first-use moment. The caller persists it
   * (writePairing / recordTlsPin) and reuses it to enforce pinning (only
   * when pin-tls is actually on) on every subsequent AS call this request
   * makes (the session POST, then onward). Undefined only for a plain
   * http:// Authority Server, which has no certificate to capture.
   */
  tlsSpkiPinHex?: string;
  /** Machine-readable reason, present iff !ok. */
  error?: 'as_unreachable' | 'as_unverified' | 'as_key_mismatch' | 'as_tls_mismatch';
  /** With `as_unreachable`: the certificate's issuer is not trusted here (the message names the fix). */
  certificate?: boolean;
  message?: string;
}

/**
 * Fetch the AS's reported public key — used ONLY as the trust-on-first-use
 * candidate for a URL that has no pin yet. Reporting a key proves nothing by
 * itself (see as-challenge.ts); {@link checkAsKeyBeforeLogin} only trusts
 * whatever this returns once the challenge below proves the AS actually
 * holds it.
 *
 * Goes through `fetchAs` (not a bare `fetch`) so this, the FIRST Authority
 * Server call a sign-in makes, is proxy-aware (HTTP_PROXY/HTTPS_PROXY, see
 * proxy-env.ts) exactly like `verifyAsHoldsKey`'s challenge call right after
 * it — a corporate proxy with no NO_PROXY for the AS host must not make this
 * call fail while the challenge call right after it succeeds. Always
 * `enforce: false, capture: false`: there is no pin to enforce yet (that's
 * the challenge's job, below), and this call must never itself capture one.
 */
async function fetchAsPublicKey(
  asUrl: string,
): Promise<{ ok: true; publicKeyHex: string } | { ok: false; message: string; certificate?: boolean }> {
  try {
    const { res } = await fetchAs(`${asUrl}/api/as/pubkey`, { signal: AbortSignal.timeout(5000) }, { enforce: false });
    if (!res.ok) {
      return {
        ok: false,
        message: `Could not reach the Authority Server at ${asUrl} to read its signing key (HTTP ${res.status}). Refusing to sign in.`,
      };
    }
    const body = (await res.json().catch(() => null)) as { publicKey?: unknown } | null;
    if (!body || typeof body.publicKey !== 'string' || !body.publicKey) {
      return {
        ok: false,
        message: `The Authority Server at ${asUrl} returned a malformed signing key. Refusing to sign in.`,
      };
    }
    return { ok: true, publicKeyHex: body.publicKey };
  } catch (err) {
    return {
      ok: false,
      ...(err instanceof AsUntrustedCertificateError ? { certificate: true } : {}),
      message: `Could not reach the Authority Server at ${asUrl} to read its signing key — ` +
        `${err instanceof Error ? err.message : String(err)}. Refusing to sign in.`,
    };
  }
}

/**
 * Verify the Authority Server at `asUrl` actually HOLDS its signing key —
 * BEFORE the API key is sent anywhere. Fail-closed rules:
 *
 *  1. When a pin already exists for this exact URL, the challenge
 *     (as-challenge.ts) is checked against the PINNED key, never against a
 *     freshly-fetched `/api/as/pubkey` value — a live answer that merely
 *     matches the pin string proves nothing (see as-challenge.ts); only a
 *     valid signature under the pin does. A pin that fails the challenge
 *     refuses sign-in outright (409 `as_key_mismatch`) — see
 *     doc/self-hosted-as.md §10, "Replacement only by re-pairing" (rotation
 *     via a signature from the old key is future work; there is no
 *     re-pairing UX yet beyond clearing the pairing record by hand).
 *  2. First pairing (no pin yet): the live `/api/as/pubkey` value is only a
 *     CANDIDATE — trust-on-first-use is conditioned on it passing the same
 *     challenge. The fingerprint shown in Settings (AuthorityServerCard.tsx)
 *     is the out-of-band check for this first pairing: compare it against
 *     the Authority Server operator's published fingerprint before trusting
 *     it. Any failure here (unreachable, malformed, or an invalid challenge)
 *     refuses sign-in (502 `as_unreachable` / `as_unverified`) rather than
 *     proceeding unpinned.
 *
 * Scope: this refuses a server that cannot produce a valid signature under
 * the key being checked (the pin, or the first-pairing candidate) — see
 * as-challenge.ts for exactly what that does and does not cover (in
 * particular: it is not a substitute for TLS against an on-path relay that
 * forwards every request, including the challenge, to the genuine Authority
 * Server). Closing THAT gap is opt-in TLS pinning (`config set pin-tls on`,
 * default off) — see as-tls-pin.ts: the challenge call below captures (or
 * refreshes) a pin on the AS TLS certificate's public key at EVERY sign-in,
 * independently of the Ed25519 check and of whether pin-tls is currently
 * on; only `enforce` (pin-tls on) ever turns a mismatch into a refusal.
 *
 * Deliberately does NOT touch the API key: this runs before the caller sends
 * it to `/api/auth/session`, so a server that fails this check never
 * receives credentials.
 */
export async function checkAsKeyBeforeLogin(asUrl: string, dataDir: string): Promise<AsKeyCheckResult> {
  const existing = readPairing(dataDir);
  const pinnedKey = existing && existing.asUrl === asUrl ? existing.publicKeyHex : undefined;
  // A real, already-captured pin wins; otherwise fall back to a fingerprint
  // CONFIRMED via `--expect-fingerprint` before any pairing existed (see
  // as-config.ts's `pinTlsExpectedFingerprint` doc comment) — staged
  // specifically so THIS challenge enforces it rather than trusting
  // whatever certificate happens to answer (mandatory out-of-band check).
  const existingTlsPin =
    (existing && existing.asUrl === asUrl ? existing.tlsSpkiPinHex : undefined) ??
    resolvePinTlsExpectedFingerprint(dataDir);

  let candidateKey: string;
  if (pinnedKey) {
    candidateKey = pinnedKey;
  } else {
    const fetched = await fetchAsPublicKey(asUrl);
    if (!fetched.ok) {
      // The words go to gateway.log: a certificate problem must not read as a dead network there either.
      if (fetched.certificate) console.error(`[Control Plane] ${fetched.message}`);
      return { ok: false, error: 'as_unreachable', message: fetched.message, ...(fetched.certificate ? { certificate: true } : {}) };
    }
    candidateKey = fetched.publicKeyHex;
  }

  // Opt-in TLS pinning (`config set pin-tls on`) — see as-tls-pin.ts. This
  // challenge call ALWAYS captures/refreshes the pin once it verifies,
  // regardless of `enforce` — only `enforce` (pin-tls on) makes a mismatch
  // (or a missing pin) a refusal; every other AS call in this file only
  // ever enforces whatever is already on file, never captures.
  const pinning: AsFetchPinning = {
    enforce: resolvePinTls(dataDir),
    pinnedSpkiHex: existingTlsPin,
    capture: true,
  };

  let capturedTlsSpkiHex: string | undefined;
  try {
    const result = await verifyAsHoldsKey(asUrl, candidateKey, pinning);
    capturedTlsSpkiHex = result.capturedTlsSpkiHex;
  } catch (err) {
    if (err instanceof AsTlsMismatchError) {
      return { ok: false, error: 'as_tls_mismatch', message: err.message };
    }
    if (err instanceof AsChallengeUnreachableError) {
      // Network/5xx on the challenge itself — refuse fail-closed regardless
      // of whether a pin exists; this says nothing about a mismatch, only
      // that nothing could be verified.
      return { ok: false, error: 'as_unverified', message: `${err.message}. Refusing to sign in.` };
    }
    if (err instanceof AsChallengeInvalidError) {
      if (pinnedKey) {
        return {
          ok: false,
          error: 'as_key_mismatch',
          message:
            `The Authority Server at ${asUrl} does not match the one pinned when this gateway last ` +
            `signed in (pinned fingerprint ${fingerprintOf(pinnedKey)}) — its signing-key challenge did ` +
            `not verify (${err.message}). Sign-in was refused: the server may have been set up again, or something else is answering at that address. ` +
            `Nothing was signed in, and no credentials were sent.` +
            (isOwnAsUrl(asUrl)
              ? ' Your administrator, who runs the Authority Server, confirms whether the key changed on purpose. Only then clear the old pairing on this computer and sign in again.'
              : ' Do not sign in again.'),
        };
      }
      return {
        ok: false,
        error: 'as_unverified',
        message:
          `The Authority Server at ${asUrl} could not prove it holds the signing key it presented — ` +
          `${err.message}. Refusing to sign in.`,
      };
    }
    throw err;
  }

  return {
    ok: true,
    publicKeyHex: candidateKey,
    // A fresh capture (always present for https, unless pin-tls is on and
    // an existing pin was enforced instead — see fetchAs) wins; otherwise
    // whatever was already on file carries through unchanged.
    tlsSpkiPinHex: capturedTlsSpkiHex ?? existingTlsPin,
  };
}

/** Shown to the person exactly as written (approved by maintainer, 2026-11-12). */
export const SIGNED_IN_ELSEWHERE = 'This gateway is signed in to another account. Sign out first, then sign in with the new one.';


export function createAuthRouter(
  vault: Vault,
  logoutAuth: Middleware,
  loginRateLimit: Middleware,
  /**
   * Called right after a successful login sets `vault.setSessionExpiresAt`,
   * so the expiry scheduler can re-arm its timer against the NEW value
   * immediately rather than on its next coarse tick.
   */
  onSessionEstablished?: () => void,
  /**
   * Optional so existing callers (and this router's own tests) keep working
   * unpinned. Real production wiring (index.ts) always supplies it.
   */
  pairing?: AuthRouterPairingOptions,
  /**
   * Called on a TLS pin mismatch (as-tls-pin.ts) discovered on an AS call
   * made AFTER a session was already established (the background E2EE sweep,
   * logout) — the ongoing-session counterpart to the login-time refusal
   * below. Optional so existing callers/tests keep working; index.ts always
   * supplies it. Defaults to a no-op, not to the real lock, so a test that
   * doesn't pass one can't accidentally touch global state.
   */
  lockAsTlsMismatch: () => void = () => {},
  /**
   * WS4 (work-plan "Added 2026-10-11 — an account is Personal OR in one
   * team"): IT policy's locked team id (lib/policy.ts's `Team`), undefined
   * on an unmanaged gateway. When set, `/login` refuses (403) any account
   * whose active workspace is not this team — see managed-team.ts.
   */
  managedTeamId?: string,
  /**
   * The page session (lib/page-session.ts). Only consulted for a vault that
   * has an unlock password; a gateway without one never reads it.
   */
  pageSession?: PageSessionDeps,
  /**
   * Has this gateway set up device keys (a stored chain)? Only wired where
   * SUVEREN_DEVICE_KEYS=on. When it has, the account key is no longer how this
   * gateway signs in: it signs in by its device key (lib/device-signin.ts).
   * Unset everywhere else, and then /login is exactly what it was.
   */
  deviceChainState?: () => 'none' | 'present' | 'unreadable',
): Router {
  const router = Router();
  // The resolved server (index.ts passes it), else SUVEREN_AS_URL. There is no default: with neither, every route here
  // refuses with `as_not_configured` (index.ts refuses before this router already; this holds where it is mounted alone).
  const AS_URL_SET = pairing?.asUrl ?? (process.env.SUVEREN_AS_URL || undefined);
  if (AS_URL_SET === undefined) {
    router.use((_req: Request, res: Response) => {
      res.status(503).json({ error: AS_NOT_CONFIGURED, code: AS_NOT_CONFIGURED, message: AS_NOT_CONFIGURED_MESSAGE });
    });
    return router;
  }
  const SP_URL: string = AS_URL_SET;

  /**
   * POST /auth/login
   * Header: X-API-Key: hap_xxx
   *
   * 1. Rate-limited (10 attempts / minute per IP)
   * 2. Calls SP POST /api/auth/session with X-API-Key
   * 3. Captures SP session cookie -> server-side only
   * 4. Derives vault key from API key
   * 5. Pushes cookie + vault key to MCP
   * 6. Returns { user, groups } — NO Set-Cookie headers
   */
  router.post('/login', loginRateLimit, async (req: Request, res: Response) => {
    const apiKey = (req.headers['x-api-key'] as string) || (req.body as { apiKey?: string })?.apiKey;
    const confirmWipe = (req.body as { confirmWipe?: boolean })?.confirmWipe === true;
    if (!apiKey) {
      res.status(400).json({ error: 'Missing API key (X-API-Key header or body.apiKey)' });
      return;
    }

    // A gateway with a device chain signs in by its device key, never by the account key.
    const chainState = deviceChainState?.();
    if (chainState === 'present') {
      res.status(409).json({ error: 'use_device_signin', code: 'use_device_signin', message: 'Refused.' });
      return;
    }
    // A vault that cannot be read is neither "set up" nor "not set up": say so, and sign nothing in.
    if (chainState === 'unreadable') {
      res.status(409).json({ error: 'vault_unreadable', code: 'vault_unreadable', message: 'Refused.' });
      return;
    }

    // A vault with an unlock password is opened by the password, never by the
    // account key: this login then only signs the (already unlocked, page-
    // session-holding) gateway in to the Authority Server. It never derives or
    // adopts a key, and never wipes — the wipe-and-claim path is closed to an
    // account key once a password exists.
    const passwordVault = vault.hasPassword();
    if (passwordVault) {
      if (confirmWipe) {
        res.status(409).json({ error: 'wipe_refused', code: 'wipe_refused', message: 'Refused.' });
        return;
      }
      const v = pageSessionVerdict(vault, pageSession, req);
      if (!v.ok) {
        res.status(v.status).json({ error: 'Unauthorized', code: v.code });
        return;
      }
    }

    try {
      // Check the AS's signing key BEFORE the API key is sent anywhere — an
      // impostor server must not receive real credentials just to be told
      // "no" a moment later. See checkAsKeyBeforeLogin: this also refuses
      // outright (rather than proceeding unpinned) when the key can't be
      // fetched or is malformed.
      let keyCheck: AsKeyCheckResult | null = null;
      if (pairing) {
        keyCheck = await checkAsKeyBeforeLogin(pairing.asUrl, pairing.dataDir);
        if (!keyCheck.ok) {
          const status = keyCheck.error === 'as_key_mismatch' || keyCheck.error === 'as_tls_mismatch' ? 409 : 502;
          res.status(status).json({
            error: keyCheck.error,
            message: keyCheck.message,
          });
          return;
        }
      }

      // The EFFECTIVE TLS pin for this request (as established by the check
      // above — already pinned, or just captured/refreshed) — enforced on
      // every AS call this handler makes from here on, but ONLY when
      // pin-tls is actually on (`enforce: false` makes fetchAs behave
      // exactly like a bare `fetch`). Never captures — that's the challenge
      // call's job alone.
      const sessionPinning: AsFetchPinning = {
        enforce: Boolean(pairing && resolvePinTls(pairing.dataDir)),
        pinnedSpkiHex: keyCheck?.tlsSpkiPinHex,
      };

      // NOT `Response` bare — that identifier in this file resolves to
      // Express's type (imported above for `res`), not the Fetch API one
      // `fetchAs` actually returns.
      let spRes: Awaited<ReturnType<typeof fetchAs>>['res'];
      try {
        const result = await fetchAs(
          `${SP_URL}/api/auth/session`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-API-Key': apiKey,
              // The AS grants a 30-day gateway session ONLY to a login that
              // identifies itself this way; without it, a 24-hour browser
              // session (see doc at the top of this file).
              ...clientVersionHeaders(),
            },
            // Belt-and-suspenders on top of fetchAs's own default bound
            // (as-tls-pin.ts): this is the exact call that hung in
            // production (2026-10-02) with NO timeout at all — a dead
            // keep-alive socket left the whole login request stuck forever.
            signal: AbortSignal.timeout(10_000),
          },
          sessionPinning,
        );
        spRes = result.res;
      } catch (err) {
        if (err instanceof AsTlsMismatchError) {
          // No session exists yet at this point (the API key hasn't even
          // been accepted) — nothing to lock, just refuse, same shape as the
          // challenge-time refusal above. The API key was already written
          // into the request this handler built, but fetchAs aborts the TLS
          // handshake before Node ever writes a byte of it to the wire.
          res.status(409).json({ error: 'as_tls_mismatch', message: err.message });
          return;
        }
        // Network failure, or the timeout above firing — either way nothing
        // was verified; refuse the same way `checkAsKeyBeforeLogin` already
        // does for an unreachable Authority Server, rather than falling
        // through to the generic 500 below (which logs it, correctly, but
        // gives the caller no machine-readable reason to retry on).
        res.status(502).json({
          error: 'as_unreachable',
          message: `Could not reach the Authority Server at ${SP_URL} to sign in — ` +
            `${err instanceof Error ? err.message : String(err)}. Refusing to sign in.`,
        });
        return;
      }

      if (!spRes.ok) {
        const err = await spRes.json().catch(() => ({ error: 'Invalid API key' }));
        res.status(spRes.status).json(err);
        return;
      }

      // Pin the key now that the credentials are known good AND the key
      // check above already passed (fresh pairing, or matching an existing
      // pin — a mismatch already returned above). Only a fresh pairing needs
      // a write for the SIGNING key; matching an existing one is a no-op.
      // The TLS pin is different: it is captured/refreshed at EVERY verified
      // sign-in (as-tls-pin.ts's module doc comment), so recordTlsPin always
      // overwrites — whether this is a fresh pairing, pin-tls was just
      // turned on for an already-paired AS, or the certificate legitimately
      // rotated while pin-tls stayed off.
      if (pairing && keyCheck?.publicKeyHex) {
        const existing = readPairing(pairing.dataDir);
        if (!existing || existing.asUrl !== pairing.asUrl) {
          writePairing(pairing.dataDir, pairing.asUrl, keyCheck.publicKeyHex, {
            tlsSpkiPinHex: keyCheck.tlsSpkiPinHex,
          });
          console.error(`[Control Plane] Paired with Authority Server ${pairing.asUrl} (fingerprint ${fingerprintOf(keyCheck.publicKeyHex)})`);
        } else if (keyCheck.tlsSpkiPinHex && keyCheck.tlsSpkiPinHex !== existing.tlsSpkiPinHex) {
          recordTlsPin(pairing.dataDir, pairing.asUrl, keyCheck.tlsSpkiPinHex);
          console.error(`[Control Plane] TLS pin for Authority Server ${pairing.asUrl} captured/updated.`);
        }
        // A fingerprint staged via `--expect-fingerprint` before any
        // pairing existed (as-config.ts's `pinTlsExpectedFingerprint`) has
        // now either been verified and moved into as-pairing.json above, or
        // was never set — either way it has no further job. Clearing it is
        // a no-op in the latter case.
        clearPinTlsExpectedFingerprint(pairing.dataDir);
      }

      // Read the body once — reused below both for sessionExpiresAt and as
      // the response returned to the browser.
      const data = (await spRes.json()) as { sessionExpiresAt?: number } & Record<string, unknown>;

      // Capture SP session cookie — store server-side, never send to browser
      const setCookieHeaders = spRes.headers.getSetCookie?.() ?? [];
      const sessionCookie = setCookieHeaders.join('; ');
      // An answer that opens no session is no sign-in: no session is stored (the pairing record of the server may already be written), and the gateway is not shown as signed in with an empty credential.
      if (!sessionCookie) {
        res.status(502).json({
          error: 'as_no_session',
          message: 'You are not signed in. The server accepted your sign-in but did not finish it. Try again, and tell IT if it happens again.',
        });
        return;
      }

      // WS4 (work-plan "Added 2026-10-11 — an account is Personal OR in one
      // team"): a managed gateway (IT policy `Team`, lib/policy.ts) only
      // signs in an account whose ACTIVE workspace is that one team.
      // Checked here — credentials already proved good, but BEFORE the
      // vault stores anything — so a refusal leaves no half-signed-in
      // state. Any failure to even perform the check (network, malformed
      // reply) also refuses: this is sign-in time, where this file already
      // fails closed rather than proceed unverified (see
      // checkAsKeyBeforeLogin above).
      if (managedTeamId) {
        let activeTeam: string | null;
        try {
          activeTeam = await activeTeamId(SP_URL, sessionCookie, sessionPinning);
        } catch (err) {
          res.status(502).json({
            error: 'as_unreachable',
            message: `Could not confirm your team membership with the Authority Server — ` +
              `${err instanceof Error ? err.message : String(err)}. Refusing to sign in.`,
          });
          return;
        }
        if (activeTeam !== managedTeamId) {
          res.status(403).json({
            error: 'managed_wrong_team',
            message: managedWrongTeamMessage(managedTeamId),
          });
          return;
        }
      }

      // Nothing below touches the running session until the new key is
      // accepted: derive into a candidate, check it, swap only on success.
      // It used to set the cookie and the key first and check afterwards —
      // and the "different account" refusal then cleared the key, so a
      // foreign key signed the current person out (security review 2026-11,
      // finding A3).
      //
      // While a session is unlocked, another account is refused outright:
      // switching needs a sign-out first, and sign-out needs the current
      // key. The same account signing in again (same key) goes on as before.
      const sessionUser = (data as { user?: { id?: unknown; did?: unknown } }).user;
      // Who owns this vault is decided here, under the same turn-taking as the
      // move to a password: a wipe-and-claim in flight cannot wipe a vault that
      // just got a password. The password check is made AGAIN, after the round-trip.
      const proceed = await vault.exclusive(async () => {
        if (vault.hasPassword() !== passwordVault) {
          res.status(409).json({ error: 'password_changed', code: 'password_changed', message: PASSWORD_CHANGED });
          return false;
        }
        if (passwordVault) {
          // The vault belongs to the account the password was set for.
          const bound = vault.getPasswordAccountId();
          if (bound && sessionUser?.id !== bound) {
            res.status(409).json({ error: 'account_mismatch', code: 'account_mismatch', message: ACCOUNT_MISMATCH });
            return false;
          }
        } else if (vault.isUnlocked() && !vault.isCurrentApiKey(apiKey)) {
          const current = vault.getSessionUser();
          const sameAccount = Boolean(current && typeof sessionUser?.id === 'string' && sessionUser.id === current.id);
          if (!sameAccount) {
            res.status(409).json({ error: 'signed_in_to_another_account', message: SIGNED_IN_ELSEWHERE });
            return false;
          }
        }

        if (!passwordVault) {
          const candidate = await vault.deriveCandidateFromApiKey(apiKey);

          // Vault encryption key is derived from the API key. Logging in with a
          // different API key on the same gateway means the existing vault
          // contents (service credentials, integrations, E2EE keypair, gates)
          // become unreadable and must be wiped. This is destructive — block on
          // it until the UI has explicitly confirmed. keyMatch looks at the
          // vault's verifier, or — for a vault from before it — at every
          // encrypted store, so mandates and tickets count even without a
          // connector credential.
          if (vault.keyMatch(candidate) === 'conflict') {
            // The conflict is answered the same way whether or not the caller says it confirmed: this gateway never
            // wipes over HTTP. Whatever can reach this port (a browser page, a script, an AI) could otherwise send
            // `confirmWipe` and destroy the vault. Starting over for another person is done on the computer, in a
            // terminal (`suveren-gateway reset-data`). The vault is untouched: whoever is signed in stays signed in.
            const credentialIds = vault.listCredentials();
            const services = vault.listServices();
            res.status(409).json({
              error: 'different_account',
              wouldWipe: true,
              message: 'This gateway already holds data for another account. To use it for someone else, choose "Start over for someone else" on the sign-in page.',
              summary: {
                credentialCount: credentialIds.length,
                serviceCount: services.length,
                credentialIds,
              },
            });
            return false;
          }
          vault.adopt(candidate);
        }
        return true;
      });
      if (!proceed) return;

      vault.setSpCookie(sessionCookie);

      // Session length: the AS reports when THIS session ends (30 days, given
      // the version header above; older/unpatched AS deployments may omit
      // it). Held in memory only — see vault.ts's doc on spSessionExpiresAt.
      const sessionExpiresAt = typeof data.sessionExpiresAt === 'number' ? data.sessionExpiresAt : null;
      vault.setSessionExpiresAt(sessionExpiresAt);
      // Who this session belongs to — needed to create a mandate from the
      // gateway itself (lib/mandate-ceremony.ts), the way the sign page does.
      vault.setSessionUser(
        typeof sessionUser?.id === 'string' && typeof sessionUser?.did === 'string'
          ? { id: sessionUser.id, did: sessionUser.did }
          : null,
      );
      onSessionEstablished?.();

      // A move to a fresh vault key is finished from what the MCP server REPORTS
      // about its stores (never from our own record), before anything is
      // configured: it is handed the key its stores are sealed with, or nothing.
      let rekeyPending = false;
      let mcpKeyHex: string | null = vault.getVaultKeyHex();
      if (passwordVault && vault.hasPendingRekey()) {
        const moved = await vault.reconcileRekey(mcpRekeyClient);
        if (moved.outcome === 'locked') {
          res.status(503).json({ error: 'rekey_incomplete', code: 'rekey_incomplete', message: 'Not finished.' });
          return;
        }
        rekeyPending = moved.outcome === 'pending';
        mcpKeyHex = moved.mcpKeyHex;
      }

      // Push session cookie + vault key to MCP server (must complete before responding)
      if (sessionCookie && mcpKeyHex) {
        const handoff = await handOffToMcp(configure, sessionCookie, mcpKeyHex);
        if (!handoff.ok) {
          // The MCP server did not get the session: every gated call would fail. Do not report success;
          // end the half-open sign-in here (as logout does locally) so the page shows the failure.
          console.error('[Control Plane] Failed to configure MCP:', handoff.error);
          // Exactly what logout does: the MCP server may still hold an earlier session and key (a refused or
          // unanswered handoff), so it is told, and the new session ends on the Authority Server.
          vault.clearKey();
          await endSessionEverywhere(sessionCookie);
          res.status(503).json({ error: 'mcp_handoff_failed', code: 'mcp_handoff_failed', message: MCP_HANDOFF_FAILED_MESSAGE });
          return;
        }
      }

      // Return user data
      res.json(rekeyPending ? { ...data, rekeyPending } : data);

      // Background: re-push credentials, trigger a pending-integrations retry,
      // re-sync gates, and register the E2EE public key on the SP (non-blocking).
      //
      // The per-credential pushServiceCredentials path already fires
      // startIntegrationForService for integrations whose envKeys reference the
      // credId. The explicit startPendingIntegrations() afterwards catches
      // the case where an integration's envKeys reference a service id that
      // doesn't match the credId — so the sweep sees the updated credentials
      // and starts everything that's resolvable now. Silently-skipped
      // integrations log their missing keys on the MCP side.
      // Background work of this sign-in: it stops when the vault is locked (see Vault.sessionStillOpen).
      const stillOpen = vault.sessionStillOpen();
      (async () => {
        // P5.3: Auto-register E2EE public key on the SP (idempotent).
        try {
          const kp = await loadOrGenerateKeyPair(vault);
          const localPubkeyB64 = Buffer.from(kp.publicKey).toString('base64');

          // Once per sign-in: a reset connection here must not leave the account without a key
          // (every proposal to it would be refused) — retried on network errors only.
          await withTransientRetry(async () => {
          // Fetch currently registered key from SP and compare.
          const spCookie = vault.getSpCookie();
          const { res: meKeyRes } = await fetchAs(
            `${SP_URL}/api/users/me/pubkey`,
            { headers: spCookie ? { Cookie: spCookie } : {}, signal: AbortSignal.timeout(5000) },
            sessionPinning,
          );

          let needsUpdate = false;
          if (meKeyRes.status === 404) {
            needsUpdate = true;
          } else if (meKeyRes.ok) {
            const meKeyData = await meKeyRes.json() as { pubkey?: string };
            needsUpdate = meKeyData.pubkey !== localPubkeyB64;
          }

          if (needsUpdate) {
            const { res: putRes } = await fetchAs(
              `${SP_URL}/api/users/me/pubkey`,
              {
                method: 'PUT',
                headers: {
                  'Content-Type': 'application/json',
                  ...(spCookie ? { Cookie: spCookie } : {}),
                },
                body: JSON.stringify({ pubkey: localPubkeyB64 }),
                signal: AbortSignal.timeout(5000),
              },
              sessionPinning,
            );
            if (!putRes.ok) {
              console.error(`[Control Plane] E2EE pubkey registration failed: ${putRes.status}`);
            } else {
              console.error('[Control Plane] E2EE pubkey registered with SP');
            }
          } else {
            console.error('[Control Plane] E2EE pubkey already up to date');
          }
          }, { onRetry: (n, err) => console.error(`[Control Plane] E2EE pubkey auto-register: network error, retry ${n}:`, err instanceof Error ? err.message : err) });
        } catch (err) {
          if (err instanceof AsTlsMismatchError) {
            console.error('[Control Plane] E2EE pubkey auto-register aborted — TLS pin mismatch:', err.message);
            lockAsTlsMismatch();
          } else {
            console.error('[Control Plane] E2EE pubkey auto-register failed:', err);
          }
        }

        if (!stillOpen()) return;
        // Manifests decide which entries are shared sign-ins; if they cannot be
        // read, every entry is pushed as it is stored (own credentials).
        let manifestList: unknown = [];
        try {
          manifestList = (await getManifests() as { manifests?: unknown }).manifests ?? [];
        } catch (err) {
          console.error('[Control Plane] Could not read manifests for sign-in groups:', err);
        }
        if (!stillOpen()) return;
        // A connector that is no longer offered moves to its replacement (manifest `replaces`)
        // BEFORE the credentials are pushed, so the old one is never started on the way.
        try {
          await runReplacements(manifestList, {
            getCredential: n => vault.getCredential(n),
            setCredential: (n, f) => vault.setCredential(n, f),
            deleteCredential: n => vault.deleteCredential(n),
            replaceIntegration,
            log: m => console.error(`[Control Plane] Connector replacement ${m}`),
          });
        } catch (err) {
          console.error('[Control Plane] Connector replacement failed:', err);
        }
        for (const credId of vault.listCredentials()) {
          if (!stillOpen()) return;
          try {
            for (const [id, creds] of credentialsToPush(credId, manifestList, n => vault.getCredential(n))) {
              await pushServiceCredentials(id, creds);
              console.error(`[Control Plane] Pushed ${id} credentials to MCP`);
            }
          } catch (err) {
            console.error(`[Control Plane] Failed to push ${credId} credentials:`, err);
          }
        }
        if (!stillOpen()) return;
        try {
          const { running } = await startPendingIntegrations();
          console.error(`[Control Plane] Post-unlock sweep — running: ${running.join(', ') || '(none)'}`);
        } catch (err) {
          console.error('[Control Plane] Post-unlock sweep failed:', err);
        }
        if (!stillOpen()) return;
        try {
          const { synced } = await resyncGates();
          if (synced > 0) {
            console.error(`[Control Plane] Re-synced ${synced} gate(s) with SP`);
          }
        } catch (err) {
          console.error('[Control Plane] Failed to re-sync gates:', err);
        }
      })().catch(() => {});
    } catch (err) {
      console.error('[Control Plane] Login error:', err);
      res.status(500).json({ error: 'Login failed' });
    }
  });

  /**
   * Ends a session everywhere but the vault: in the MCP server (the AI gets no more tickets) and on the Authority
   * Server (a 30-day session must not outlive it). Best effort, never throws. Used by logout and by a sign-in whose
   * handoff to the MCP server failed.
   */
  async function endSessionEverywhere(cookie: string | null): Promise<void> {
    // Enforce the TLS pin here too, for the same reason as every other AS
    // call in this file — but a mismatch on LOGOUT must never block it: the
    // vault key is already cleared above (that's what actually matters
    // locally), and failing to tell a possibly-hostile network party "log me
    // out" is not a problem worth surfacing to the user as an error.
    const logoutPinning: AsFetchPinning = pairing
      ? { enforce: resolvePinTls(pairing.dataDir), pinnedSpkiHex: readPairing(pairing.dataDir)?.tlsSpkiPinHex }
      : { enforce: false };
    await Promise.allSettled([
      // `locked`: the AI is told that Logout was pressed, not that a sign-in ended.
      unconfigureSession('locked'),
      cookie
        ? fetchAs(
            // A device session ends where it was opened; a cookie session ends at /api/auth/logout, as before.
            isBearerCredential(cookie) ? `${SP_URL}/api/devices/session` : `${SP_URL}/api/auth/logout`,
            {
              method: isBearerCredential(cookie) ? 'DELETE' : 'POST',
              headers: isBearerCredential(cookie) ? { Authorization: cookie, ...clientVersionHeaders() } : { cookie, ...clientVersionHeaders() },
              redirect: 'manual',
              // Same reasoning as the session call above — this sat with no
              // timeout of its own before, which would have hung the
              // `Promise.allSettled` below (and this handler's response)
              // forever on a dead connection.
              signal: AbortSignal.timeout(10_000),
            },
            logoutPinning,
          ).catch(err => {
            if (err instanceof AsTlsMismatchError) {
              console.error('[Control Plane] Logout: TLS pin mismatch talking to the Authority Server — local sign-out still applied:', err.message);
              lockAsTlsMismatch();
            } else {
              throw err;
            }
          })
        : Promise.resolve(),
    ]);
  }

  /**
   * POST /auth/logout
   * Requires valid X-API-Key — prevents anonymous DoS.
   *
   * Clears the in-memory vault key + SP cookie. Deliberately leaves
   * running integrations and the integration registry alone — agents
   * acting under existing attestations continue working asynchronously
   * regardless of whether the human is logged into the UI. That's the
   * point of Suveren's bounded-authority model. To halt all agent traffic,
   * use `suveren-gateway stop` (clean process shutdown) or revoke the
   * relevant attestations (protocol-level, granular, audited).
   */
  router.post('/logout', logoutAuth, async (_req: Request, res: Response) => {
    // Signing out must stop the agent too. Clearing only the vault key left the
    // MCP server holding the AS session, so tickets kept being issued after the
    // UI showed "signed out". End the session everywhere: here, in the MCP
    // server, and on the Authority Server (a 30-day session must not outlive
    // the sign-out). The last two are best effort: the local lock is what counts.
    const cookie = vault.getSpCookie();
    vault.clearKey();
    await endSessionEverywhere(cookie);
    res.json({ ok: true });
  });

  return router;
}

/** A company's own Authority Server (known, and not suveren.ai): only there a text names its administrator (no support, 2027-01-01). */
function isOwnAsUrl(url: string | undefined): boolean {
  if (!url) return false;
  try { const h = new URL(url).host.toLowerCase(); return h !== '' && h !== 'suveren.ai' && h !== 'www.suveren.ai'; } catch { return false; }
}
