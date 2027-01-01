/**
 * Proposal content encryption — PE1 (temp/briefs/pe1-encryption-brief.md).
 *
 * HPKE broadcast over JCS(toolArgs), or over a plain change-needed note
 * string — the SAME construction as intent encryption (e2e-crypto.ts /
 * intent-encryption.ts), reused as-is. The Authority Server stores only the
 * ciphertext and its fingerprint; it never sees toolArgs or the note.
 *
 * Unlike intent encryption (caller supplies recipients' pubkeys),
 * this module resolves recipients' E2EE public keys itself — the control
 * plane already owns the AS session (routes/auth.ts does the same kind of
 * direct AS call for the self pubkey-check) — and ALWAYS adds the gateway's
 * own signed-in user to the recipient set, so the submitter can read back
 * their own proposal. A recipient with no registered key is skipped, not
 * fatal (G4): the caller gets `unreadableFor` back to report it.
 */
import { createHash } from 'node:crypto';
import {
  canonicalize,
  encryptProposalContent as hapEncryptProposalContent,
  decryptProposalContent as hapDecryptProposalContent,
} from '@hap/core';
import { encryptForRecipients, decryptIntent, type RecipientWrap } from './e2e-crypto';
import { fetchAs, type AsFetchPinning } from './as-tls-pin';
import { readPairing } from './as-pairing';
import { resolvePinTls } from './as-config';
import { asAuthHeaders } from './as-credential';
import type { DeviceReaders, UnreadableCode } from './device-readers';
import { openContentKey, sealContext, openContext, ContextError, type CardContext } from './content-wraps';

/** Wire `alg` value — see the PE1 brief's wire contract. */
export const CONTENT_ALG = 'HPKE-X25519-HKDF-SHA256-AES256GCM' as const;

export interface ProposalContentWire {
  v: 1;
  alg: typeof CONTENT_ALG;
  ciphertext: string;
  /** Suveren-internal name (pre-0.8), kept through the transition. */
  keys: Record<string, { ct: string; enc: string }>;
  /** Suveren-internal name (pre-0.8) of the fingerprint `proposalContentHash`. */
  hash: string;
  /**
   * v0.8 normative envelope (protocol.md → Proposals — what the Authority
   * Server receives, rules 2–3): the content key wrapped per reader;
   * `readers` ∪ `unreadable` is the owner plus every signed decider, and
   * `readers` equals the key set of `encrypted_keys`. Under a 0.8 mandate
   * every one of them is a DID (the same CEK is also wrapped by account id
   * in `keys`, for 0.40 gateways); under a 0.7 mandate they name account ids
   * and `encrypted_keys` equals `keys`, as before.
   */
  encrypted_keys: Record<string, { ct: string; enc: string }>;
  readers: string[];
  unreadable: string[];
  /**
   * Device keys, step 8 (plan 5): one wrap per ACTIVE device of each reader, by device key id. Additive:
   * `keys` and `encrypted_keys` keep their meaning (for a reader with a chain, `encrypted_keys[did]` is the
   * wrap for that person's active device with the lowest `added_seq`, so `readers` still equals its key set).
   */
  device_keys?: Record<string, { ct: string; enc: string }>;
  /** The card context, a second ciphertext (base64url) under a key derived from the content key (content-wraps.ts). */
  context?: string;
}

/**
 * `content_hash` fingerprint: `sha256:` + hex of SHA-256 over JCS(toolArgs).
 * Uses hap-core's `canonicalize` (RFC 8785 JCS) — the Authority Server hashes
 * legacy (plaintext) rows the same way, so both sides agree independently of
 * which path a given proposal took (decision 4 of the PE1 brief).
 */
export function computeProposalContentHash(toolArgs: Record<string, unknown>): string {
  return `sha256:${createHash('sha256').update(canonicalize(toolArgs)).digest('hex')}`;
}

function toB64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function keysToWire(encryptedKeys: Record<string, RecipientWrap>): Record<string, { ct: string; enc: string }> {
  const keys: Record<string, { ct: string; enc: string }> = {};
  for (const [userId, wrap] of Object.entries(encryptedKeys)) {
    keys[userId] = { ct: toB64(wrap.ct), enc: toB64(wrap.enc) };
  }
  return keys;
}

export interface ContentCryptoDeps {
  spUrl: string;
  /** The control plane's own AS session cookie (vault.getSpCookie()). */
  cookie: string;
  dataDir: string;
  /** The gateway's own signed-in user id — always added as a recipient. */
  selfUserId: string;
  /** v0.8 — the signed-in user's DID and this gateway's own reader public
   *  key. For its own Mandate Owner a Gatekeeper MUST use the key it holds
   *  locally, never an AS-served one (protocol.md → Proposals, rule 2). */
  selfDid?: string;
  selfPublicKey?: Uint8Array;
  /**
   * Device keys, step 8: set only on a gateway that has a device chain. Readers then come from verified chains
   * (lib/device-readers.ts) and every active device of each gets a wrap. `selfPrivateKey` is this gateway's own
   * reading key from its vault: it opens the content key once, to seal the card context, and is never sent anywhere.
   */
  device?: { readers: DeviceReaders; selfPrivateKey: Uint8Array };
}

/** Which reader could not get a wrap and why: codes only (the page's wording is approval-card `S8`). */
export interface UnreadableReader { did: string; code: UnreadableCode | 'no_reading_key' }

/** v0.8 — who a proposal under a 0.8 mandate is encrypted to, by DID. */
export interface V08Readers {
  /** `mandate_owners[0].did` of the signed mandate. */
  ownerDid: string;
  /** The signed `above_cap_approvers` (may be empty). */
  deciders: string[];
}

/**
 * Fetch one user's registered E2EE public key from the AS, by account id or
 * (v0.8) by DID. `did` is the account's current DID when the AS reports it.
 * null = unregistered (404) or unreachable.
 */
async function fetchUserPubkeyEntry(userIdOrDid: string, deps: ContentCryptoDeps): Promise<{ pubkey: string; did?: string; userId?: string } | null> {
  const pin = readPairing(deps.dataDir);
  const pinning: AsFetchPinning = {
    enforce: resolvePinTls(deps.dataDir),
    pinnedSpkiHex: pin && pin.asUrl === deps.spUrl ? pin.tlsSpkiPinHex : undefined,
  };
  try {
    const { res } = await fetchAs(
      `${deps.spUrl}/api/users/${encodeURIComponent(userIdOrDid)}/pubkey`,
      { headers: asAuthHeaders(deps.cookie), signal: AbortSignal.timeout(5_000) },
      pinning,
    );
    if (!res.ok) return null;
    const data = (await res.json().catch(() => ({}))) as { pubkey?: string; did?: string; userId?: string };
    if (typeof data.pubkey !== 'string') return null;
    return { pubkey: data.pubkey, ...(typeof data.did === 'string' ? { did: data.did } : {}), ...(typeof data.userId === 'string' ? { userId: data.userId } : {}) };
  } catch {
    return null;
  }
}

function decodeReaderKey(pubkeyB64: string): Uint8Array | null {
  try {
    const bytes = new Uint8Array(Buffer.from(pubkeyB64, 'base64'));
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * Resolve recipient userIds (plus `selfUserId`, always added, deduplicated)
 * to their registered E2EE public keys. Anyone with no registered key (or
 * a malformed one) lands in `unreadableFor` instead of failing the whole
 * call — G4.
 */
async function resolveRecipientPubkeys(
  recipientUserIds: string[],
  deps: ContentCryptoDeps,
): Promise<{ resolved: Array<{ userId: string; publicKey: Uint8Array; did?: string }>; unreadableFor: string[] }> {
  const ids = Array.from(new Set([deps.selfUserId, ...recipientUserIds]));
  const resolved: Array<{ userId: string; publicKey: Uint8Array; did?: string }> = [];
  const unreadableFor: string[] = [];
  for (const userId of ids) {
    const entry = await fetchUserPubkeyEntry(userId, deps);
    const bytes = entry ? decodeReaderKey(entry.pubkey) : null;
    if (!entry || !bytes) {
      unreadableFor.push(userId);
      continue;
    }
    resolved.push({ userId, publicKey: bytes, ...(entry.did ? { did: entry.did } : {}) });
  }
  return { resolved, unreadableFor };
}

/**
 * v0.8 — each expected reader DID (owner + signed deciders) to a reader key:
 * this gateway's own local key for its own user's DID (rule 2: never an
 * AS-served key for the Gatekeeper's own Mandate Owner), else the key of an
 * account already resolved whose current DID it is, else a lookup by DID.
 * A DID with no usable key is `unreadable`.
 */
async function resolveReaderDids(
  v08: V08Readers,
  resolved: ReadonlyArray<{ publicKey: Uint8Array; did?: string }>,
  deps: ContentCryptoDeps,
): Promise<{ readers: Array<{ did: string; publicKey: Uint8Array }>; unreadable: string[] }> {
  const dids = Array.from(new Set([v08.ownerDid, ...v08.deciders]));
  const readers: Array<{ did: string; publicKey: Uint8Array }> = [];
  const unreadable: string[] = [];
  for (const did of dids) {
    if (deps.selfDid && did === deps.selfDid) {
      // Own user: the local key or nothing — never the AS's word for it.
      if (deps.selfPublicKey?.length === 32) readers.push({ did, publicKey: deps.selfPublicKey });
      else unreadable.push(did);
      continue;
    }
    const known = resolved.find((r) => r.did === did);
    if (known) {
      readers.push({ did, publicKey: known.publicKey });
      continue;
    }
    const entry = await fetchUserPubkeyEntry(did, deps);
    const bytes = entry && (entry.did === undefined || entry.did === did) ? decodeReaderKey(entry.pubkey) : null;
    if (bytes) readers.push({ did, publicKey: bytes });
    else unreadable.push(did);
  }
  return { readers, unreadable };
}

/**
 * Encrypt a proposal's toolArgs for the submitter plus every listed
 * recipient. Throws only when NOBODY (not even the submitter) has a usable
 * key — an unreadable proposal must never be created.
 */
export async function encryptProposalContent(
  toolArgs: Record<string, unknown>,
  recipientUserIds: string[],
  deps: ContentCryptoDeps,
  /** v0.8 only: name readers by DID (protocol.md → Proposals, rule 2). Omit under a 0.7 mandate. */
  v08?: V08Readers,
  /** Device keys only: the card context to seal beside the content (plan 5). */
  cardContext?: CardContext,
): Promise<{ content: ProposalContentWire; unreadableFor: string[]; unreadableReaders?: UnreadableReader[] }> {
  // A gateway with a device chain under a 0.8 mandate: readers and their devices come from verified chains.
  if (v08 && deps.device && deps.device.readers.active()) {
    return encryptToDevices(toolArgs, v08, deps as ContentCryptoDeps & { device: NonNullable<ContentCryptoDeps['device']> }, cardContext);
  }
  const { resolved, unreadableFor } = await resolveRecipientPubkeys(recipientUserIds, deps);
  if (v08) {
    // v0.8: ONE content key, wrapped twice — by DID for the signed readers
    // (`encrypted_keys`, what the AS checks: readers ∪ unreadable = owner +
    // signed deciders), and by account id as `keys` for every 0.40 gateway
    // that decrypts by its account id. An account id never starts with
    // `did:`, so the two label sets cannot collide.
    const didReaders = await resolveReaderDids(v08, resolved, deps);
    if (didReaders.readers.length === 0) {
      throw new Error('No reader of this proposal (the mandate owner or a signed decider) has an end-to-end key — cannot encrypt this proposal.');
    }
    // The account-id wraps follow the same rules as the DID wraps (rule 2):
    // only accounts whose DID is the owner or a signed decider — a team
    // member outside the signed set must not open the content through
    // `keys` — and this gateway's own account is wrapped to its LOCAL key,
    // never the one the AS serves for it.
    const signed = new Set([v08.ownerDid, ...v08.deciders]);
    const legacyReaders = resolved
      .filter((r) => (r.userId === deps.selfUserId && deps.selfDid ? signed.has(deps.selfDid) : r.did !== undefined && signed.has(r.did)))
      .map((r) => (r.userId === deps.selfUserId && deps.selfPublicKey?.length === 32 ? { ...r, publicKey: deps.selfPublicKey } : r));
    const { content: env, proposalContentHash } = await hapEncryptProposalContent(toolArgs, [
      ...legacyReaders.map((r) => ({ did: r.userId, publicKey: r.publicKey })),
      ...didReaders.readers,
    ]);
    const byDid = new Set(didReaders.readers.map((r) => r.did));
    const keys: Record<string, { ct: string; enc: string }> = {};
    const encryptedKeys: Record<string, { ct: string; enc: string }> = {};
    for (const r of legacyReaders) keys[r.userId] = env.encrypted_keys[r.userId];
    for (const did of byDid) encryptedKeys[did] = env.encrypted_keys[did];
    return {
      content: {
        v: 1, alg: CONTENT_ALG, ciphertext: env.ciphertext,
        keys, hash: proposalContentHash,
        encrypted_keys: encryptedKeys, readers: [...byDid], unreadable: didReaders.unreadable,
      },
      unreadableFor,
    };
  }
  if (resolved.length === 0) {
    throw new Error('No recipient (including the submitter) has a registered end-to-end key — cannot encrypt this proposal.');
  }
  // v0.7 mandate: hap-core's construction (protocol.md → Proposals, rules
  // 1–4), byte for byte the conformance vector's — JCS content, AES-256-GCM
  // under a fresh CEK, the CEK HPKE-sealed per reader, base64url throughout.
  // Readers are named by account id. The same wraps also travel as `keys` and the
  // fingerprint as `hash`, the names today's AS stores and every 0.40
  // gateway reads (Node's base64 decoder reads base64url too, so a 0.40
  // gateway decrypts this content unchanged).
  const { content: env, proposalContentHash } = await hapEncryptProposalContent(
    toolArgs,
    resolved.map((r) => ({ did: r.userId, publicKey: r.publicKey })),
    { unreadable: unreadableFor },
  );
  return {
    content: {
      v: 1, alg: CONTENT_ALG, ciphertext: env.ciphertext,
      keys: env.encrypted_keys, hash: proposalContentHash,
      encrypted_keys: env.encrypted_keys, readers: env.readers, unreadable: env.unreadable,
    },
    unreadableFor,
  };
}

/**
 * Device keys, step 8 (plan 5). ONE content key, wrapped once per ACTIVE device of every reader, each reader's
 * devices taken from a chain this gateway verified (lib/device-readers.ts):
 *   - `device_keys[keyId]`: the wrap of every such device;
 *   - `encrypted_keys[did]`: for a reader with a chain, the wrap of that person's device with the lowest `added_seq`
 *     (v0.8 requires `readers` to equal the key set of `encrypted_keys`, and this keeps it true);
 *   - a reader WITHOUT a chain gets today's wrap to their legacy key (`encrypted_keys[did]` and, by account id,
 *     `keys[userId]` for a released gateway) — it still opens the proposal;
 *   - a reader whose chain fails verification gets none: they are in `unreadable`, with a code in `unreadableReaders`.
 * The owner's own devices come from the own chain and this gateway's vault key, never from the Authority Server.
 */
async function encryptToDevices(
  toolArgs: Record<string, unknown>,
  v08: V08Readers,
  deps: ContentCryptoDeps & { device: NonNullable<ContentCryptoDeps['device']> },
  cardContext: CardContext | undefined,
): Promise<{ content: ProposalContentWire; unreadableFor: string[]; unreadableReaders: UnreadableReader[] }> {
  if (deps.selfPublicKey?.length !== 32) throw new Error('This gateway has no reading key of its own to encrypt with.');
  const expected = Array.from(new Set([v08.ownerDid, ...v08.deciders]));
  const res = await deps.device.readers.resolve(expected, deps.selfPublicKey, { deciders: v08.deciders });

  const hapReaders: Array<{ did: string; publicKey: Uint8Array }> = [];
  for (const devs of res.chain.values()) for (const dev of devs) hapReaders.push({ did: dev.keyId, publicKey: dev.readPub });

  // A reader the Authority Server holds no chain for: the legacy key, as today.
  const legacyUser = new Map<string, string>();
  const unreadableReaders: UnreadableReader[] = [...res.unreadable];
  for (const did of res.legacy) {
    const entry = await fetchUserPubkeyEntry(did, deps);
    // The answer must NAME this DID: an Authority Server that answers for a DID with a key and no DID (or another) is not believed.
    const bytes = entry && entry.did === did ? decodeReaderKey(entry.pubkey) : null;
    if (!bytes) { unreadableReaders.push({ did, code: 'no_reading_key' }); continue; }
    hapReaders.push({ did, publicKey: bytes });
    if (entry?.userId) legacyUser.set(did, entry.userId);
  }
  const unreadableDids = new Set(unreadableReaders.map((u) => u.did));

  const readerDids = expected.filter((d) => !unreadableDids.has(d));
  if (readerDids.length === 0) {
    throw new Error('No reader of this proposal (the mandate owner or a signed decider) can be encrypted to — cannot encrypt this proposal.');
  }
  const { content: env, proposalContentHash } = await hapEncryptProposalContent(toolArgs, hapReaders, { unreadable: [...unreadableDids] });

  const deviceKeys: Record<string, { ct: string; enc: string }> = {};
  for (const devs of res.chain.values()) for (const dev of devs) deviceKeys[dev.keyId] = env.encrypted_keys[dev.keyId];
  const encryptedKeys: Record<string, { ct: string; enc: string }> = {};
  const keys: Record<string, { ct: string; enc: string }> = {};
  for (const did of readerDids) {
    const devs = res.chain.get(did);
    if (devs && devs.length > 0) { encryptedKeys[did] = env.encrypted_keys[devs[0].keyId]; continue; }
    encryptedKeys[did] = env.encrypted_keys[did];
    const uid = legacyUser.get(did);
    if (uid) keys[uid] = env.encrypted_keys[did];
  }

  let context: string | undefined;
  if (cardContext) {
    // Open the content key from this computer's own wrap, seal the context under the key derived from it, forget it.
    const cek = await openContentKey(env.encrypted_keys[res.self.keyId], deps.device.selfPrivateKey);
    try { context = await sealContext(cek, cardContext, proposalContentHash); } finally { cek.fill(0); }
  }

  return {
    content: {
      v: 1, alg: CONTENT_ALG, ciphertext: env.ciphertext, keys, hash: proposalContentHash,
      encrypted_keys: encryptedKeys, readers: readerDids, unreadable: [...unreadableDids],
      device_keys: deviceKeys, ...(context ? { context } : {}),
    },
    unreadableFor: [],
    unreadableReaders,
  };
}

/**
 * A note on a gateway with a device chain: no legacy account key is needed or asked for the own person. The wraps are
 * labelled by device key id inside `keys` (the shape the phone's own change note already has; `pickWrap` reads it, the
 * Authority Server only checks the shape):
 *   - the own person: every active device of the own chain, verified from the genesis on, with this gateway's own reading key
 *     (DeviceReaders.own) — never the Authority Server's word;
 *   - anyone else (e.g. a colleague who submitted): their account key by account id, exactly as before device keys; a DID the
 *     Authority Server names is never used to add a chain's devices as readers;
 *   - a recipient without a key, or whose id equals one of the own device labels, lands in `unreadableFor`, not fatal.
 */
async function encryptNoteToDevices(
  note: string,
  recipientUserIds: string[],
  deps: ContentCryptoDeps & { device: NonNullable<ContentCryptoDeps['device']> },
): Promise<{ noteEncrypted: { ciphertext: string; keys: Record<string, { ct: string; enc: string }> }; unreadableFor: string[] }> {
  // The person's OWN devices come from the own verified chain, with this gateway's vault key matched to its record: the
  // Authority Server has no say in them. That is the case the device path exists for (a note to one's own AI).
  const me = await deps.device.readers.own(deps.selfPublicKey as Uint8Array);
  const recipients: Array<{ userId: string; publicKey: Uint8Array }> = me.devices.map(dev => ({ userId: dev.keyId, publicKey: dev.readPub }));
  // Anyone else: exactly as before device keys (their account key, by account id). Their DID is NOT taken from the
  // Authority Server's answer to build a chain here: an identity the gateway did not verify must neither add a reader nor
  // write this gateway's chain pins (security review 2026-12-01). Colleagues on device keys are a separate, open item.
  const unreadableFor: string[] = [];
  const ownLabels = new Set(recipients.map(r => r.userId));
  for (const userId of new Set(recipientUserIds)) {
    if (userId === deps.selfUserId) continue;
    // A label already used by an own device must not be overwritten by a key the Authority Server serves.
    if (ownLabels.has(userId)) { unreadableFor.push(userId); continue; }
    const entry = await fetchUserPubkeyEntry(userId, deps);
    const bytes = entry ? decodeReaderKey(entry.pubkey) : null;
    if (!bytes) { unreadableFor.push(userId); continue; }
    recipients.push({ userId, publicKey: bytes });
  }
  if (recipients.length === 0) {
    throw new Error('No recipient (including the submitter) has a registered end-to-end key — cannot encrypt this note.');
  }
  const encrypted = await encryptForRecipients(note, recipients);
  return {
    noteEncrypted: { ciphertext: toB64(encrypted.intentCiphertext), keys: keysToWire(encrypted.encryptedKeys) },
    unreadableFor,
  };
}

/**
 * Note recipients are account ids (`unreadableFor`, the wrap labels and the reader's `keys[userId]` all are). The card takes them
 * from the labels of `content.keys`, which under a v0.8 mandate also holds DIDs. A DID is turned into the account id the Authority
 * Server says carries it, and only when that answer NAMES this DID (as `encryptToDevices` requires for a legacy reader); a DID with
 * no such answer (a person on device keys has no account key to seal a note to) is unreadable, never sealed to whatever came back.
 * Two labels of the same person (own DID and own account id) collapse to one.
 */
async function accountIdsOfRecipients(ids: string[], deps: ContentCryptoDeps): Promise<{ accountIds: string[]; unnamed: string[] }> {
  const accountIds = new Set<string>();
  const unnamed: string[] = [];
  for (const id of new Set(ids)) {
    if (!id.startsWith('did:')) { accountIds.add(id); continue; }
    const entry = await fetchUserPubkeyEntry(id, deps);
    if (entry && entry.did === id && entry.userId) accountIds.add(entry.userId);
    else unnamed.push(id);
  }
  return { accountIds: [...accountIds], unnamed };
}

/**
 * Encrypt a change-needed note (G5) for the submitter plus every listed
 * recipient (normally just the mandate owner). Unlike proposal content,
 * a note is plain text — no JCS, no fingerprint (the AS only caps its size).
 */
export async function encryptProposalNote(
  note: string,
  recipientIds: string[],
  deps: ContentCryptoDeps,
): Promise<{ noteEncrypted: { ciphertext: string; keys: Record<string, { ct: string; enc: string }> }; unreadableFor: string[] }> {
  // The card hands over the labels of `content.keys`. Under a v0.8 mandate those include DIDs (the readers' wraps are keyed by DID),
  // while everything below works by account id.
  const { accountIds: recipientUserIds, unnamed } = await accountIdsOfRecipients(recipientIds, deps);
  if (deps.device && deps.selfPublicKey?.length === 32 && deps.device.readers.active()) {
    const r = await encryptNoteToDevices(note, recipientUserIds, deps as ContentCryptoDeps & { device: NonNullable<ContentCryptoDeps['device']> });
    return { ...r, unreadableFor: [...r.unreadableFor, ...unnamed] };
  }
  const { resolved, unreadableFor: unreadableIds } = await resolveRecipientPubkeys(recipientUserIds, deps);
  const unreadableFor = [...unreadableIds, ...unnamed];
  if (resolved.length === 0) {
    throw new Error('No recipient (including the submitter) has a registered end-to-end key — cannot encrypt this note.');
  }
  const encrypted = await encryptForRecipients(note, resolved);
  return {
    noteEncrypted: { ciphertext: toB64(encrypted.intentCiphertext), keys: keysToWire(encrypted.encryptedKeys) },
    unreadableFor,
  };
}

/**
 * Decrypt proposal content (or a note) sealed the same way, for `myUserId`.
 * Generic over the plaintext: the caller decides whether it is JCS(toolArgs)
 * (then JSON.parse it) or a plain note.
 */
/**
 * v0.8 (protocol.md → Proposals, rule 8): an approval surface MUST recompute
 * `proposalContentHash` over the plaintext it decrypted and MUST NOT offer a
 * decision on a mismatch — AES-GCM is not key-committing, so one ciphertext
 * can open to different plaintexts under different wrapped keys, and only the
 * fingerprint shows it. Throws on a mismatch; a wire without a fingerprint
 * (a note) is not checked.
 */
export function assertContentFingerprint(plaintext: string, wire: { hash?: string; proposalContentHash?: string }): void {
  const expected = wire.proposalContentHash ?? wire.hash;
  if (!expected) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new Error('Decrypted proposal content is not JSON — refusing to show it.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Decrypted proposal content is not a JSON object — refusing to show it.');
  }
  const actual = computeProposalContentHash(parsed as Record<string, unknown>);
  if (actual !== expected) {
    throw new Error('Decrypted proposal content does not match its fingerprint — refusing to show it.');
  }
}

const STRICT_B64URL = /^[A-Za-z0-9_-]+$/;

type Wrap = { ct: string; enc: string };

/** This device holds no wrap of the proposal (yet): not a decryption failure. The message keeps its old wording; the code is stable. */
export class NoWrapError extends Error {
  readonly code = 'no_wrap_for_this_device';
  constructor() {
    super('No key wrap for this account in this content — this device cannot read it.');
    this.name = 'NoWrapError';
  }
}

/** The parts of a proposal's `content` this module reads. */
export interface ContentWire {
  ciphertext: string;
  keys?: Record<string, Wrap>;
  encrypted_keys?: Record<string, Wrap>;
  /** Device keys, step 8: what the Authority Server serves a device session is its OWN entry only. */
  device_keys?: Record<string, Wrap>;
  context?: string;
  hash?: string;
  proposalContentHash?: string;
}

/**
 * This reader's wrap: the device entry first (this computer's own key id; failing that the single entry a device
 * session is served), then the wrap by DID, then by account id (the legacy path, which every released gateway reads), then by this
 * computer's key id inside `keys` (a note the phone sealed for the computers of the chain).
 */
function pickWrap(wire: ContentWire, myUserId: string, myDid?: string, myKeyId?: string): Wrap | undefined {
  const dev = wire.device_keys;
  if (dev && typeof dev === 'object') {
    const own = myKeyId ? dev[myKeyId] : Object.keys(dev).length === 1 ? Object.values(dev)[0] : undefined;
    if (own) return own;
  }
  const keys = { ...(wire.keys ?? {}), ...(wire.encrypted_keys ?? {}) };
  // A change note sealed on the person's phone is labelled with each reading computer's device key id (apps/approve lib/change-note.ts).
  return (myDid ? keys[myDid] : undefined) ?? keys[myUserId] ?? (myKeyId ? keys[myKeyId] : undefined);
}

/** The card context of this proposal, opened (null: the proposal carries none), or the code that says why it could not be. */
export type ContextResult = { context: CardContext } | { contextError: string } | null;

/**
 * Open the card context on this device (plan 5): the content key comes from this reader's own wrap, the context key is
 * derived from it, and the associated data binds the context to THIS proposal's fingerprint. A context moved to another
 * proposal, a tampered one, or a wrap that does not open fails with a code; the arguments are shown in full regardless.
 */
export async function decryptProposalContext(
  wire: ContentWire,
  myUserId: string,
  myPrivateKey: Uint8Array,
  myDid?: string,
  myKeyId?: string,
): Promise<ContextResult> {
  if (wire.context === undefined) return null;
  const fingerprint = wire.proposalContentHash ?? wire.hash;
  const wrap = pickWrap(wire, myUserId, myDid, myKeyId);
  if (!fingerprint || !wrap || typeof wire.context !== 'string' || !STRICT_B64URL.test(wire.context) || !STRICT_B64URL.test(wrap.ct) || !STRICT_B64URL.test(wrap.enc)) {
    return { contextError: 'context_unreadable' };
  }
  let cek: Uint8Array;
  try { cek = await openContentKey(wrap, myPrivateKey); } catch { return { contextError: 'context_unreadable' }; }
  try {
    return { context: await openContext(cek, wire.context, fingerprint) };
  } catch (e) {
    return { contextError: e instanceof ContextError ? e.code : 'context_unreadable' };
  } finally {
    cek.fill(0);
  }
}

export async function decryptProposalContent(
  wire: {
    ciphertext: string;
    keys?: Record<string, { ct: string; enc: string }>;
    encrypted_keys?: Record<string, { ct: string; enc: string }>;
    device_keys?: Record<string, { ct: string; enc: string }>;
    context?: string;
    hash?: string;
    proposalContentHash?: string;
  },
  myUserId: string,
  myPrivateKey: Uint8Array,
  /** v0.8 — this user's DID: under a 0.8 mandate the reader wrap is keyed by
   *  DID (`encrypted_keys`), with the same CEK by account id in `keys`. */
  myDid?: string,
  /** Device keys, step 8: this computer's own device key id; its `device_keys` entry is read first. */
  myKeyId?: string,
): Promise<string> {
  const wrap = pickWrap(wire, myUserId, myDid, myKeyId);
  if (!wrap) {
    // A device added after the proposal was made holds no wrap until another device of the person passes it on.
    throw new NoWrapError();
  }
  const fingerprint = wire.proposalContentHash ?? wire.hash;
  // v0.8 content (base64url, a fingerprint to check against): hap-core's
  // decryption, which treats any failure as unreadable, never as partial
  // content (Proposals, rule 3).
  if (fingerprint && [wire.ciphertext, wrap.ct, wrap.enc].every((x) => STRICT_B64URL.test(x))) {
    let opened: { contentJcs: string; proposalContentHash: string };
    try {
      opened = await hapDecryptProposalContent(
        { ciphertext: wire.ciphertext, encrypted_keys: { [myUserId]: wrap }, readers: [myUserId], unreadable: [] },
        myUserId,
        myPrivateKey,
      );
    } catch (err) {
      throw new Error(`This content could not be opened on this device: ${err instanceof Error ? err.message : String(err)}`);
    }
    // v0.8 rule 8 — never show content whose fingerprint does not match.
    if (opened.proposalContentHash !== fingerprint) {
      throw new Error('Decrypted proposal content does not match its fingerprint — refusing to show it.');
    }
    return opened.contentJcs;
  }
  // Pre-0.41 content (standard base64) and change-needed notes (no fingerprint).
  const encrypted = {
    intentCiphertext: new Uint8Array(Buffer.from(wire.ciphertext, 'base64')),
    encryptedKeys: {
      [myUserId]: {
        ct: new Uint8Array(Buffer.from(wrap.ct, 'base64')),
        enc: new Uint8Array(Buffer.from(wrap.enc, 'base64')),
      },
    },
  };
  const plaintext = await decryptIntent(encrypted, myUserId, myPrivateKey);
  // v0.8 rule 8 — never show content whose fingerprint does not match.
  assertContentFingerprint(plaintext, wire);
  return plaintext;
}
