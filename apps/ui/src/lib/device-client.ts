/**
 * The page's calls to the control plane's device-key routes (/auth/password/*, /auth/unlock*, /auth/device/*,
 * /auth/platform/*, /auth/confirm*). One place, typed; every answer is `{ ok: true, data }` or
 * `{ ok: false, code, status, ... }` so a screen never reads a raw body. The control plane's `message` is a
 * placeholder and is never shown: screens map `code` with lib/device-texts.ts.
 */

import { spClient } from './sp-client';
import { keepTouchBrowserKey, touchBrowserHeaders } from './touch-browser-key';
import { checkBody, WITH_HELLO, type CheckSecret } from './check-secret';

/** The header of the one-time start session (DEC-93; control plane lib/first-start.ts). */
export const START_HEADER = 'x-suveren-start';

export type Result<T> =
  | { ok: true; data: T; status: number }
  | { ok: false; code: string; status: number; retryAfterSeconds?: number; asCode?: string; extra: Record<string, unknown> };

/** What the page can send: injected so tests run the screens without a network. */
export type Transport = (path: string, init?: RequestInit) => Promise<Response>;

const json = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body ?? {}) });

/** The unlock password typed again for a check by password (a body field only; never a URL, never kept). */
const withPassword = (password: string | undefined): { password?: string } => (password ? { password } : {});
/** The check a person gives again: the typed unlock password, or Windows Hello (`withPlatform: true`, Windows only). Body members only. */
const withSecret = checkBody;

async function read<T>(res: Response): Promise<Result<T>> {
  let body: Record<string, unknown> | null = null;
  try { body = await res.json() as Record<string, unknown>; } catch { body = null; }
  if (res.ok) return { ok: true, data: (body ?? {}) as T, status: res.status };
  const reason = typeof body?.reason === 'string' ? body.reason : undefined;
  const code = typeof body?.code === 'string' ? body.code : 'bad_request';
  return {
    ok: false,
    // A refused page session names its reason beside the neutral `unauthorized`: the reason is the useful word.
    code: code === 'unauthorized' && reason ? reason : code,
    status: res.status,
    ...(typeof body?.retryAfterSeconds === 'number' ? { retryAfterSeconds: body.retryAfterSeconds } : {}),
    ...(typeof body?.asCode === 'string' ? { asCode: body.asCode } : {}),
    extra: body ?? {},
  };
}

/** A network failure is one more refusal the screens know: nothing reached the gateway. */
function unreachable<T>(): Result<T> {
  return { ok: false, code: 'gateway_unreachable', status: 0, extra: {} };
}

// ─── Answers ──────────────────────────────────────────────────────────────

export interface PasswordStatus { passwordSet: boolean }
export interface UnlockAnswer { ok: true; rekeyPending?: boolean; sessionToken: string }
/** `touchHere`: this browser may ask for a touch (it signed in here with the password before). Missing on an older gateway. */
export interface PlatformStatus { unlockEnabled: boolean; touchHere?: boolean }
export interface PlatformUnlockAnswer { unlocked: true; sessionOpened: boolean; sessionToken?: string }
/** How a computer gives a check: `touch` (Touch ID), `password` (the unlock password typed again), `null` (it has none). */
export type CheckWith = 'touch' | 'password' | null;
export interface PlatformCapabilities {
  unlockEnabled: boolean;
  /** True only for a Touch ID check key (it chooses the Touch ID confirmation route). Not changed by the password check. */
  checkKey: boolean;
  available?: boolean;
  /** Why the helper is not available (with `available: false`), e.g. `helper_not_installed`, `helper_modified`, `helper_failed`. */
  reason?: string;
  /** How THIS computer gives a check now; `null` = it has no check key. An older gateway does not send it. */
  checkWith?: CheckWith;
  /** What a check key made here now would be; `null` = none can be made right now. An older gateway does not send it. */
  newCheckWith?: CheckWith;
  /** True on an Apple silicon Mac whose helper says it has no Touch ID right now: the person may CHOOSE the unlock password as the check (then `newCheckWith` is null). */
  passwordChoice?: boolean;
}

export interface PendingIdentityReset { id: string; effectiveAt: number; raisedAt?: number }
export interface RecoveryStatus { recoveryPending: boolean; kind?: 'reset' | 'rotate' | 'set'; recoveryId?: string; handoff?: 'waiting' | 'authorised' | 'failed' | 'expired'; confirmCode?: string; /** The server sends no email: its administrator's one-time code confirms. */ byAdminCode?: boolean }
export interface DeviceStatus {
  setUp: boolean;
  setupPending: boolean;
  connect?: 'waiting' | 'ready' | 'failed';
  signedIn: boolean;
  expiresAt?: number;
  pendingIdentityReset?: PendingIdentityReset | null;
  recovery?: RecoveryStatus;
  /** DEC-93: Connect ran in the one-time start access; set-up skips its own Connect. */
  preConnected?: ConnectAccount;
}
export interface ConnectAccount { name: string; email: string }
export interface SetupStarted { setupId: string; recoveryCode: string; rootDid: string; deviceKeyId: string; label: string }
export interface ConnectStarted { authorizeUrl: string; expiresAt: number }
export interface ConnectStatus { state: 'waiting' | 'ready' | 'failed' | 'expired'; code?: string; asCode?: string; account?: ConnectAccount }
export interface SetupFinished { rootDid: string; deviceKeyId: string; signedIn: boolean; signinCode?: string; account?: ConnectAccount }
export interface SignedIn { expiresAt: number }
export interface HandoffStarted {
  recoveryId: string; pageUrl: string; confirmCode: string; expiresAt: number; rootDid?: string;
  removes?: Array<{ label: string; kind: string }>; pendingIdentityReset?: { id: string; effectiveAt: number };
  adopted?: true;
  /** The server sends no email: its administrator's one-time code confirms. */
  byAdminCode?: boolean;
}
export interface HandoffStatus { state: 'waiting' | 'authorised' | 'failed' | 'expired'; code?: string; asCode?: string }
export interface RecoverFinished { rootDid: string; deviceKeyId: string; signedIn: boolean; signinCode?: string }
export interface RotateStarted { rotateId: string; recoveryCode: string; expiresAt: number }
export interface ChangeRequest { request_id: string; kind: 'replace' | 'remove'; name: string; change_hash: string; expires_at: number }

// ─── Pairing with the phone app (control plane routes/device-pairing.ts; plan 4.3) ──────────────────────

export interface PairingDeviceRow {
  keyId: string; label: string; kind: 'gateway' | 'approve-app'; thisDevice: boolean; canGrant: boolean; addedAt: number; recent: boolean;
  /** Only in the list an admitter shows before it appends: the device being added. */
  adding?: boolean;
}
export interface PairingOrigin { label: string; kind: 'gateway' | 'approve-app'; at: number }

/** What the control plane's `DevicePairing.view()` says; the page only draws it. */
export type PairingView =
  | { flow: 'none' }
  | { flow: 'admit'; step: 'qr'; qr: string; expiresAt: number }
  | { flow: 'admit'; step: 'connected' }
  | { flow: 'admit'; step: 'choose'; label: string; kind: 'gateway' | 'approve-app'; codes: string[]; rows: PairingDeviceRow[] }
  | { flow: 'admit'; step: 'checking' }
  | { flow: 'admit'; step: 'done'; label: string; rows: PairingDeviceRow[] }
  | { flow: 'admit'; step: 'failed'; code: string }
  | { flow: 'join'; step: 'qr'; qr: string; expiresAt: number; canGrant: boolean }
  | { flow: 'join'; step: 'review'; identityCode: string; origin: PairingOrigin | null; devices: PairingDeviceRow[]; admitterLabel: string; suggestedLabel: string; canGrant: boolean; error?: string }
  | { flow: 'join'; step: 'working'; doing: 'check' | 'send' }
  | { flow: 'join'; step: 'waiting'; admitterLabel: string }
  | { flow: 'join'; step: 'compare'; code: string; admitterLabel: string }
  | { flow: 'join'; step: 'done'; signedIn: boolean; signinCode?: string }
  | { flow: 'join'; step: 'failed'; code: string };

export interface DevicesAnswer { rows: PairingDeviceRow[]; identityCode: string; origin: PairingOrigin | null; canGrant: boolean; hasRoom: boolean }

export interface DashboardPasskey {
  requestId: string; credId: string; rpId: string; code: string;
  createdAt: number; credentialAt: number; expiresAt: number;
  account: { email: string; name: string };
}
export interface DashboardPasskeysAnswer { canApprove: boolean; pending: DashboardPasskey[] }

export class DeviceClient {
  constructor(private readonly send: Transport = (p, i) => spClient.request(p, i)) {}

  private async go<T>(path: string, init?: RequestInit): Promise<Result<T>> {
    let r: Result<T>;
    try { r = await read<T>(await this.send(path, init)); } catch { return unreachable<T>(); }
    // A password sign-in (or the password at turning Touch ID on) hands this browser its touch key (lib/touch-browser-key.ts).
    if (r.ok) keepTouchBrowserKey(r.data);
    return r;
  }

  // Probes that need no session
  /** Start over for another account: confirmed by the unlock password; the gateway stops and sets the data aside at its next start. */
  resetData(password: string) { return this.go<{ stopped: boolean }>('/auth/reset-data', json({ password })); }
  passwordStatus() { return this.go<PasswordStatus>('/auth/password/status'); }
  /** With this browser's touch key: `touchHere` says whether a touch can open the page in this browser. */
  platformStatus() { return this.go<PlatformStatus>('/auth/platform/status', { headers: touchBrowserHeaders() }); }
  /** Is the gateway itself (its vault) open? `/health` answers without a session (DEC-95: the unlock screen's reason). */
  vaultState() { return this.go<{ vaultUnlocked?: boolean; lockedThisRun?: boolean }>('/health'); }

  // Password and unlock
  setPassword(apiKey: string, password: string) {
    return this.go<UnlockAnswer & { rekeyPending?: boolean }>('/auth/password/set', { ...json({ password }), headers: { 'X-API-Key': apiKey, ...touchBrowserHeaders() } });
  }
  /** With this browser's touch key, so a browser that already has one keeps it (lib/touch-browser-key.ts). */
  unlock(password: string) { return this.go<UnlockAnswer>('/auth/unlock', { ...json({ password }), headers: touchBrowserHeaders() }); }
  /** `opener`: the single-use touch opener from the address, for a browser the gateway does not know yet (start-claim.ts). */
  unlockPlatform(opener?: string) { return this.go<PlatformUnlockAnswer>('/auth/unlock/platform', { ...json(opener ? { opener } : {}), headers: touchBrowserHeaders() }); }
  platformCapabilities() { return this.go<PlatformCapabilities>('/auth/platform/capabilities'); }
  /** Turn unlock by Touch ID on (page session; the unlock password, and the touches the helper asks for). */
  enablePlatform(password: string) { return this.go<{ backend: string; policy: string }>('/auth/platform/enable', { ...json({ password }), headers: touchBrowserHeaders() }); }

  // One-time start access (DEC-93): a gateway nobody has used starts at Connect, without an account key.
  // Its own session: the token goes in START_HEADER, never in the page session's header.
  /** `resume`: Connect already bound this gateway and its page went away before the password; the claim code carries on from there. */
  /** `platform`: the gateway's computer (process.platform), not the browser's. */
  startStatus() { return this.go<{ available: boolean; claimRequired?: boolean; resume?: boolean; platform?: string }>('/auth/start/status'); }
  /** `resumed`: this start session took over the Connect made earlier; the next step is the password. */
  startOpen(claim?: string, opener?: string) { return this.go<{ startToken: string; resumed?: boolean }>('/auth/start/open', json(opener ? { opener } : { claim })); }
  startConnect(token: string) { return this.go<ConnectStarted>('/auth/start/connect', { ...json({}), headers: { [START_HEADER]: token } }); }
  startConnectStatus(token: string) { return this.go<ConnectStatus>('/auth/start/connect/status', { headers: { [START_HEADER]: token } }); }
  /** `withoutConnect`: the account already has a device; the person goes on by adding this computer from it or with the master code. */
  startPassword(token: string, password: string, withoutConnect = false) {
    return this.go<{ sessionToken: string; account?: ConnectAccount }>('/auth/start/password', { ...json({ password, ...(withoutConnect ? { withoutConnect } : {}) }), headers: { [START_HEADER]: token } });
  }

  // Device status and sign-in
  status() { return this.go<DeviceStatus>('/auth/device/status'); }
  signIn() { return this.go<SignedIn>('/auth/device/signin', json({})); }

  // Set-up
  /** No label: the gateway names the device after this computer (DEC-91). */
  setupStart(label?: string, checkKey?: boolean, password?: string, checkWith?: 'password') { return this.go<SetupStarted>('/auth/device/setup/start', json({ ...(label !== undefined ? { label } : {}), ...(checkKey !== undefined ? { checkKey } : {}), ...(checkWith ? { checkWith } : {}), ...withPassword(password) })); }
  setupCancel() { return this.go<Record<string, never>>('/auth/device/setup/cancel', json({})); }
  connectStart(setupId: string) { return this.go<ConnectStarted>('/auth/device/setup/connect', json({ setupId })); }
  connectStatus(setupId: string) { return this.go<ConnectStatus>(`/auth/device/setup/connect/status?setupId=${encodeURIComponent(setupId)}`); }
  setupFinish(setupId: string) { return this.go<SetupFinished>('/auth/device/setup/finish', json({ setupId })); }

  // Recovery with the master code, replacing it, cancelling a request for a new identity
  recoverStart(code: string, label?: string, checkKey?: boolean, password?: string, checkWith?: 'password') { return this.go<HandoffStarted>('/auth/device/recover/start', json({ code, ...(label ? { label } : {}), ...(checkKey !== undefined ? { checkKey } : {}), ...(checkWith ? { checkWith } : {}), ...withPassword(password) })); }
  recoverStatus(recoveryId: string) { return this.go<HandoffStatus>(`/auth/device/recover/status?recoveryId=${encodeURIComponent(recoveryId)}`); }
  recoverFinish(recoveryId: string) { return this.go<RecoverFinished>('/auth/device/recover/finish', json({ recoveryId })); }
  recoverCancel() { return this.go<{ cancelled?: true }>('/auth/device/recover/cancel', json({})); }
  rotateStart() { return this.go<RotateStarted>('/auth/device/rotate-root/start', json({})); }
  rotateSubmit(rotateId: string, oldCode: string, newCode: string, secret?: CheckSecret) { return this.go<HandoffStarted>('/auth/device/rotate-root/submit', json({ rotateId, oldCode, newCode, ...withSecret(secret) })); }
  rotateStatus(recoveryId: string) { return this.go<HandoffStatus>(`/auth/device/rotate-root/status?recoveryId=${encodeURIComponent(recoveryId)}`); }
  rotateFinish(recoveryId: string) { return this.go<{ rootDid: string }>('/auth/device/rotate-root/finish', json({ recoveryId })); }
  // A computer set up without Touch ID gets its check key (a root-signed `set`, master code + email link).
  checkKeySubmit(code: string, password?: string, checkWith?: 'password') { return this.go<HandoffStarted>('/auth/device/check-key/submit', json({ code, ...(checkWith ? { checkWith } : {}), ...withPassword(password) })); }
  checkKeyStatus(recoveryId: string) { return this.go<HandoffStatus>(`/auth/device/check-key/status?recoveryId=${encodeURIComponent(recoveryId)}`); }
  checkKeyFinish(recoveryId: string) { return this.go<{ rootDid: string; checkKey: true }>('/auth/device/check-key/finish', json({ recoveryId })); }
  identityResetCancel(requestId: string, secret?: CheckSecret) { return this.go<{ cancelled: true; requestId: string }>('/auth/device/identity-reset/cancel', json({ requestId, ...withSecret(secret) })); }

  // Pairing with the phone app: the list, "Add a phone" (admit), "Add this computer" (join)
  devices() { return this.go<DevicesAnswer>('/auth/device/devices'); }
  /** Whether the person approved a proposal on their phone. The control plane answers `true` only for a decision that verifies against their own chain. */
  decidedOnPhone(proposalId: string) { return this.go<{ onPhone: boolean }>(`/auth/device/decided-on-phone/${encodeURIComponent(proposalId)}`); }
  /** The dashboard passkeys waiting for one of this person's devices (AS step 17, the device side), and whether this computer can approve. */
  dashboardPasskeys() { return this.go<DashboardPasskeysAnswer>('/auth/device/dashboard-passkeys'); }
  /** Approve one with this computer's key and its check (one touch). */
  approveDashboardPasskey(requestId: string, secret?: CheckSecret) { return this.go<{ registered: true; credId: string; code: string }>(`/auth/device/dashboard-passkeys/${encodeURIComponent(requestId)}/approve`, json({ ...withSecret(secret) })); }
  pairingStatus() { return this.go<{ view: PairingView }>('/auth/device/pairing/status'); }
  /** Where the phone app is opened, as the gateway holds it; no `appOrigin` when it has none. */
  pairingAppOrigin() { return this.go<{ appOrigin?: string }>('/auth/device/pairing/app-origin'); }
  admitStart() { return this.go<{ view: PairingView }>('/auth/device/pairing/admit/start', json({})); }
  admitChoose(code: string, secret?: CheckSecret) { return this.go<{ view: PairingView }>('/auth/device/pairing/admit/choose', json({ code, ...withSecret(secret) })); }
  joinStart() { return this.go<{ view: PairingView }>('/auth/device/pairing/join/start', json({})); }
  joinConfirm(label: string, secret?: CheckSecret) { return this.go<{ view: PairingView }>('/auth/device/pairing/join/confirm', json({ label, ...withSecret(secret) })); }
  pairingCancel() { return this.go<{ view: PairingView }>('/auth/device/pairing/cancel', json({})); }

  // Confirming a change to a stored login
  confirmRequest(kind: 'replace' | 'remove', name: string, change: unknown) { return this.go<{ request: ChangeRequest }>('/auth/confirm/request', json({ kind, name, change })); }
  confirmWithPassword(requestId: string, password: string) { return this.go<{ confirmation: string }>('/auth/confirm', json({ request_id: requestId, password })); }
  /** Windows, unlock by Windows Hello on: the same confirmation as the typed password, given with Windows Hello (`withPlatform: true`). */
  confirmWithHello(requestId: string) { return this.go<{ confirmation: string }>('/auth/confirm/check', json({ request_id: requestId, ...checkBody(WITH_HELLO) })); }
  confirmWithTouch(requestId: string) { return this.go<{ confirmation: string }>('/auth/confirm/check', json({ request_id: requestId })); }
  /** The phone path (plan 7): send the request to the person's phones; then read what became of it; or withdraw it. */
  confirmViaPhone(requestId: string) { return this.go<{ expiresAt: number; phones: string[] }>('/auth/confirm/phone', json({ request_id: requestId })); }
  confirmPhoneStatus(requestId: string) { return this.go<{ status: 'waiting' | 'confirmed' | 'denied' | 'expired' | 'invalid' }>(`/auth/confirm/phone/${encodeURIComponent(requestId)}`); }
  confirmPhoneCancel(requestId: string) { return this.go<Record<string, never>>(`/auth/confirm/phone/${encodeURIComponent(requestId)}`, { method: 'DELETE' }); }
}

export const deviceClient = new DeviceClient();
