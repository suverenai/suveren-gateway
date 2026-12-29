/**
 * Execution Log — durable local storage for approved execution records.
 *
 * Mirrors the GateStore pattern: encrypted local storage with vault key support.
 * Records every approved tool execution for cumulative constraint tracking.
 *
 * Provides `sumByWindow()` for the consumption display (consumption.ts): display only, the Gatekeeper reads no log
 * (gatekeeper.ts). It counts every version of one area together, as the Authority Server does.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { writeFileAtomic } from './atomic-write.js';
import { checkDataFormat, isDataFileFormatError } from '../../../../bundle/lib/data-format.mjs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { ExecutionLogEntry, ExecutionLogQuery, CumulativeWindow } from '@hap/core';

interface LogFile {
  version: 1;
  entries: ExecutionLogEntry[];
}

interface EncryptedBlob {
  iv: string;
  ciphertext: string;
  tag: string;
}

interface EncryptedLogFile {
  version: 1;
  blob: EncryptedBlob;
}

const DEFAULT_DIR = process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren');

/** Max age for log entries — 31 days covers the longest window (monthly). */
const MAX_AGE_SECONDS = 31 * 24 * 60 * 60;

/** The area of a profile id: the id up to its last `@` ("github.com/…/customers" from "github.com/…/customers@0.10"). */
export function areaOf(profileId: string): string {
  const at = profileId.lastIndexOf('@');
  return at >= 0 ? profileId.slice(0, at) : profileId;
}

export class ExecutionLog implements ExecutionLogQuery {
  private entries: ExecutionLogEntry[] = [];
  private baseDir: string;
  private vaultKey: Buffer | null = null;

  constructor(filePath?: string) {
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

    if (existsSync(this.encryptedFilePath)) {
      this.loadRefusing();
    } else if (this.entries.length > 0) {
      this.persistEncrypted();
      if (existsSync(this.plaintextFilePath)) {
        try { unlinkSync(this.plaintextFilePath); } catch { /* ignore */ }
      }
    }
  }

  /**
   * Record an approved execution.
   */
  record(entry: ExecutionLogEntry): void {
    this.entries.push(entry);
    this.prune();
    this.persist();
  }

  /**
   * Sum a field's values within a time window for a given profile and path.
   *
   * @param profileId - The profile ID to filter by
   * @param path - The execution path to filter by
   * @param field - The execution field to sum ("_count" for plain counting)
   * @param window - Time window (daily, weekly, monthly)
   * @param now - Current timestamp in seconds (for testing)
   * @param actionTypes - Only count entries whose `execution.action_type` is one
   *   of these (omitted → all). Consumption is partitioned by action type, as at
   *   the Authority Server: without it, the usage shown for sales' "orders per
   *   day" counted every quote and send. An entry with no action_type counts against every filter —
   *   an unknown action is not evidence of headroom.
   */
  sumByWindow(
    profileId: string,
    path: string,
    field: string,
    window: CumulativeWindow,
    now: number = Math.floor(Date.now() / 1000),
    actionTypes?: readonly string[],
  ): number {
    const cutoff = windowCutoff(window, now);
    const area = areaOf(profileId);
    const pathArea = areaOf(path);

    let total = 0;
    for (const entry of this.entries) {
      // Every version of one area counts together, as the Authority Server counts it (AS 0.6.2, security review
      // A6-1). Counted per exact version, a mandate moved to a newer version showed 0 used while the AS refused.
      if (areaOf(entry.profileId) !== area) continue;
      // A mandate's path is its versioned profile id (attestation-cache.ts), so the path is compared by area too.
      if (areaOf(entry.path) !== pathArea) continue;
      if (entry.timestamp < cutoff) continue;
      if (actionTypes) {
        const at = entry.execution.action_type;
        if (typeof at === 'string' && !actionTypes.includes(at)) continue;
      }

      if (field === '_count') {
        total += 1;
      } else {
        const val = entry.execution[field];
        if (typeof val === 'number') {
          total += val;
        } else if (val !== undefined) {
          total += Number(val) || 0;
        }
      }
    }

    return total;
  }

  /**
   * Get all entries (for debugging/inspection).
   */
  getAll(): ExecutionLogEntry[] {
    return [...this.entries];
  }

  /**
   * Get entry count.
   */
  get size(): number {
    return this.entries.length;
  }

  // ─── Pruning ────────────────────────────────────────────────────────────

  private prune(now: number = Math.floor(Date.now() / 1000)): void {
    const cutoff = now - MAX_AGE_SECONDS;
    const before = this.entries.length;
    this.entries = this.entries.filter(e => e.timestamp >= cutoff);
    if (this.entries.length < before) {
      console.log(`[ExecutionLog] Pruned ${before - this.entries.length} expired entries`);
    }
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
    return join(this.baseDir, 'execution-log.json');
  }

  private get encryptedFilePath(): string {
    return join(this.baseDir, 'execution-log.enc.json');
  }

  // ─── Load / Persist ─────────────────────────────────────────────────────

  private loadPlaintext(): void {
    if (!existsSync(this.plaintextFilePath)) {
      mkdirSync(this.baseDir, { recursive: true });
      return;
    }
    try {
      const raw = readFileSync(this.plaintextFilePath, 'utf-8');
      const data: LogFile = JSON.parse(raw);
      checkDataFormat(this.plaintextFilePath, data);
      this.entries = data.entries;
      this.prune();
    } catch (err) {
      if (isDataFileFormatError(err)) throw err; // a newer gateway's file: refused, never started over
      console.error(`[ExecutionLog] Could not parse ${this.plaintextFilePath}, starting fresh`);
      this.entries = [];
    }
  }

  private loadEncrypted(): void {
    if (!existsSync(this.encryptedFilePath)) return;
    try {
      const raw = readFileSync(this.encryptedFilePath, 'utf-8');
      const data: EncryptedLogFile = JSON.parse(raw);
      checkDataFormat(this.encryptedFilePath, data);
      const decrypted = this.decrypt(data.blob);
      const logFile: LogFile = JSON.parse(decrypted);
      checkDataFormat(this.encryptedFilePath, logFile);
      this.entries = logFile.entries;
      this.prune();
    } catch (err) {
      if (isDataFileFormatError(err)) throw err;
      console.error(`[ExecutionLog] Could not decrypt ${this.encryptedFilePath}:`, err);
      this.entries = [];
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
    const data: LogFile = { version: 1, entries: this.entries };
    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.plaintextFilePath, JSON.stringify(data, null, 2));
  }

  private persistEncrypted(): void {
    const logFile: LogFile = { version: 1, entries: this.entries };
    const data: EncryptedLogFile = {
      version: 1,
      blob: this.encrypt(JSON.stringify(logFile)),
    };
    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.encryptedFilePath, JSON.stringify(data, null, 2));
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Start of the window a cumulative bound is measured over.
 *
 * daily/weekly are ROLLING; monthly is the CALENDAR month, anchored to the 1st
 * at 00:00 UTC. That asymmetry is not arbitrary — it mirrors what the Authority
 * Server actually enforces (see receipts-store: "monthly → CALENDAR month,
 * anchored to the 1st at 00:00 UTC").
 *
 * This used to be a rolling 30 days here while the AS reset on the 1st, so the
 * two disagreed about what "monthly" meant. Just after a month boundary the
 * agent could be told it had used 48 of 50 posts and hold back, while the AS
 * had already reset it to zero — and near month end, the reverse. Nothing was
 * unsafe (the enforcing side was the strict one), but the number reported did
 * not describe the rule being applied.
 */
export function windowCutoff(window: CumulativeWindow, now: number): number {
  switch (window) {
    case 'daily':
      return now - 24 * 60 * 60;
    case 'weekly':
      return now - 7 * 24 * 60 * 60;
    case 'monthly': {
      const d = new Date(now * 1000);
      return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0) / 1000);
    }
  }
}
