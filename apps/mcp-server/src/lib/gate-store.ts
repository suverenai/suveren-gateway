/**
 * Gate Store — durable local storage for gate content (intent).
 *
 * v0.4: single `intent` field.
 * v0.3 compat: `problem`, `objective`, `tradeoffs` still accepted and stored.
 *
 * Supports two modes:
 * - Plaintext (gates.json) — used when no vault key is set
 * - Encrypted (gates.enc.json) — used when vault key is provided
 *
 * On first load with a vault key, migrates from gates.json to gates.enc.json.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { writeFileAtomic } from './atomic-write.js';
import { checkDataFormat, isDataFileFormatError } from '../../../../bundle/lib/data-format.mjs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface GateContent {
  intent: string;
}

export interface GateEntry {
  authorizationId: string;
  boundsHash?: string;         // v0.4
  contextHash?: string;        // v0.4
  path: string;
  profileId: string;
  gateContent: GateContent;
  context?: Record<string, string | number>;  // v0.4 context content (encrypted at rest)
  /** Discovered display names per context field (value → label) — UI sugar, never enforced. */
  contextLabels?: Record<string, Record<string, string>>;
  /** The latest end date signed into the mandate (Unix seconds), when known: past it, the re-sync removes this gate (gate-resync.ts). */
  expiresAt?: number;
  /**
   * Who owns the mandate and its signed mandate id, as this gateway read them from the mandate it verified when it stored or re-synced
   * this gate (never from an unsigned server answer). After a restart this is the only local record of whose mandate a kept gate is.
   */
  ownerDid?: string;
  mandateId?: string;
  storedAt: string;
}

interface GateFile {
  version: 1;
  entries: Record<string, GateEntry>;
}

interface EncryptedBlob {
  iv: string;
  ciphertext: string;
  tag: string;
}

interface EncryptedGateFile {
  version: 1;
  entries: Record<string, EncryptedBlob>;
}

const DEFAULT_DIR = process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren');

export class GateStore {
  private entries = new Map<string, GateEntry>();
  private baseDir: string;
  private vaultKey: Buffer | null = null;

  constructor(filePath?: string) {
    // Accept either a directory or a legacy file path
    if (filePath && filePath.endsWith('.json')) {
      this.baseDir = dirname(filePath);
    } else {
      this.baseDir = filePath ?? DEFAULT_DIR;
    }
    this.loadPlaintext();
  }

  /** Set when the sealed file is in a format this gateway does not know (V10): every write is refused from then on. */
  private refused: Error | null = null;

  private loadRefusing(): void {
    try { this.loadEncrypted(); } catch (err) {
      if (isDataFileFormatError(err)) this.refused = err as Error;
      throw err;
    }
  }

  /**
   * Set the vault key for encryption. Triggers migration from plaintext if needed.
   */
  setVaultKey(key: Buffer): void {
    this.vaultKey = key;

    // If encrypted file exists, load from it
    if (existsSync(this.encryptedFilePath)) {
      this.loadRefusing();
    } else if (this.entries.size > 0) {
      // Migrate existing plaintext entries to encrypted
      this.persistEncrypted();
      // Remove plaintext file after successful migration
      if (existsSync(this.plaintextFilePath)) {
        try { unlinkSync(this.plaintextFilePath); } catch { /* ignore */ }
      }
    }
  }

  set(path: string, entry: GateEntry): void {
    this.entries.set(path, entry);
    this.persist();
  }

  get(path: string): GateEntry | null {
    return this.entries.get(path) ?? null;
  }

  getAll(): GateEntry[] {
    return Array.from(this.entries.values());
  }

  delete(path: string): void {
    this.entries.delete(path);
    this.persist();
  }

  /** Whether a gate for this authorization is stored, under whatever key it was stored. */
  hasAuthorization(authorizationId: string): boolean {
    for (const e of this.entries.values()) if (e.authorizationId === authorizationId) return true;
    return false;
  }

  /** Delete every gate stored for this authorization, under whatever key (an older file may key one by its path). */
  deleteAuthorization(authorizationId: string): void {
    let changed = false;
    for (const [k, e] of this.entries) if (k === authorizationId || e.authorizationId === authorizationId) { this.entries.delete(k); changed = true; }
    if (changed) this.persist();
  }

  /**
   * Wipe every locally cached gate. Used when the Authority Server this
   * gateway points at changes (re-pairing, see as-pairing.ts): a stored
   * authorization id and its intent/context are meaningless against a
   * different AS's grants, and keeping them around risks a `getAll()` caller
   * (e.g. list-authorizations) advertising authority that no longer exists.
   *
   * Removes BOTH the plaintext and encrypted files, not just the one
   * currently active — this runs at boot, before any vault key is set, so
   * `persist()` would otherwise only touch `gates.json` and leave a stale
   * `gates.enc.json` in place for `setVaultKey()` to resurrect on the next
   * unlock.
   */
  clearAll(): void {
    this.entries = new Map();
    try { if (existsSync(this.plaintextFilePath)) unlinkSync(this.plaintextFilePath); } catch { /* ignore */ }
    try { if (existsSync(this.encryptedFilePath)) unlinkSync(this.encryptedFilePath); } catch { /* ignore */ }
  }

  // ─── Encryption helpers ─────────────────────────────────────────────────

  private encrypt(plaintext: string): EncryptedBlob {
    if (!this.vaultKey) throw new Error('No vault key');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.vaultKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      iv: iv.toString('hex'),
      ciphertext: encrypted.toString('hex'),
      tag: tag.toString('hex'),
    };
  }

  private decrypt(blob: EncryptedBlob): string {
    if (!this.vaultKey) throw new Error('No vault key');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.vaultKey,
      Buffer.from(blob.iv, 'hex'),
    );
    decipher.setAuthTag(Buffer.from(blob.tag, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(blob.ciphertext, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  }

  // ─── File paths ─────────────────────────────────────────────────────────

  private get plaintextFilePath(): string {
    return join(this.baseDir, 'gates.json');
  }

  private get encryptedFilePath(): string {
    return join(this.baseDir, 'gates.enc.json');
  }

  // ─── Load / Persist ─────────────────────────────────────────────────────

  private loadPlaintext(): void {
    if (!existsSync(this.plaintextFilePath)) {
      mkdirSync(this.baseDir, { recursive: true });
      return;
    }
    try {
      const raw = readFileSync(this.plaintextFilePath, 'utf-8');
      const data: GateFile = JSON.parse(raw);
      checkDataFormat(this.plaintextFilePath, data);
      this.entries = new Map(Object.entries(data.entries));
    } catch (err) {
      if (isDataFileFormatError(err)) throw err; // a newer gateway's file: refused, never started over
      console.error(`[GateStore] Could not parse ${this.plaintextFilePath}, starting fresh`);
      this.entries = new Map();
    }
  }

  private loadEncrypted(): void {
    if (!existsSync(this.encryptedFilePath)) return;
    try {
      const raw = readFileSync(this.encryptedFilePath, 'utf-8');
      const data: EncryptedGateFile = JSON.parse(raw);
      checkDataFormat(this.encryptedFilePath, data);
      this.entries = new Map();
      for (const [key, blob] of Object.entries(data.entries)) {
        const entry: GateEntry = JSON.parse(this.decrypt(blob));
        this.entries.set(key, entry);
      }
    } catch (err) {
      if (isDataFileFormatError(err)) throw err;
      console.error(`[GateStore] Could not decrypt ${this.encryptedFilePath}:`, err);
      this.entries = new Map();
    }
  }

  private persist(): void {
    if (this.refused) throw this.refused; // a newer gateway's file stays exactly as it is
    if (this.vaultKey) {
      this.persistEncrypted();
    } else {
      this.persistPlaintext();
    }
  }

  private persistPlaintext(): void {
    const data: GateFile = {
      version: 1,
      entries: Object.fromEntries(this.entries),
    };
    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.plaintextFilePath, JSON.stringify(data, null, 2));
  }

  private persistEncrypted(): void {
    const data: EncryptedGateFile = {
      version: 1,
      entries: {},
    };
    for (const [key, entry] of this.entries) {
      data.entries[key] = this.encrypt(JSON.stringify(entry));
    }
    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.encryptedFilePath, JSON.stringify(data, null, 2));
  }
}
