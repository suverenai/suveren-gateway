/**
 * Approved-arguments store — this gateway's own sealed copy of what the person approved, kept only for the crash window.
 *
 * Re-check R2 F1 (2026-12-29): with device keys on, the Authority Server deletes a proposal's content in the same
 * transaction in which it issues the ticket (AS `executeProposalAtomic` → `deleteEndedContent`). A gateway that stops
 * after the ticket and before its `intent` ("started") row therefore finds no content to resume with: the action never
 * ran, and the ticket was spent. So the approved arguments are kept here, from just BEFORE the ticket request (before
 * the journal's `requested` row) until the `intent` row is written, then deleted. The resume reads them from here only.
 *
 * - Sealed with the vault key (AES-256-GCM, a `*.enc.json` blob, so a key move re-seals it like every other store). Never
 *   plaintext: without the vault key nothing is kept (and nothing runs then either: the executor needs the session).
 * - Deleted at "started", never later: a `requested` row someone writes by hand afterwards finds nothing to run.
 * - Pruned after {@link KEEP_SECONDS}: older than the resume limit, a copy can only be used to say "nothing ran".
 * - Each entry carries the hash the journal and proposal-submissions.json hold; the reader checks it before use.
 */
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { writeFileAtomic } from './atomic-write.js';
import { checkDataFormat, isDataFileFormatError } from '../../../../bundle/lib/data-format.mjs';
import { hashToolArgs } from './execution-journal.js';

export interface ApprovedArgsEntry {
  proposalId: string;
  tool: string;
  /** hashToolArgs(toolArgs): the same hash as the journal row and the submission record. */
  argsHash: string;
  toolArgs: Record<string, unknown>;
  /** Unix seconds. */
  storedAt: number;
}

interface StoreFile { version: 1; entries: ApprovedArgsEntry[] }
interface EncryptedBlob { iv: string; ciphertext: string; tag: string }
interface EncryptedStoreFile { version: 1; blob: EncryptedBlob }

export const APPROVED_ARGS_FILE = 'approved-args.enc.json';
/** A little longer than the resume limit (commitments.ts RESUME_MAX_AGE_SECONDS, 24 h). */
const KEEP_SECONDS = 25 * 60 * 60;
/** A copy older than this is never used (commitments.ts RESUME_MAX_AGE_SECONDS): an old file put back cannot run. */
const USE_SECONDS = 24 * 60 * 60;

export class ApprovedArgsStore {
  private entries: ApprovedArgsEntry[] = [];
  private vaultKey: Buffer | null = null;
  private refused: Error | null = null;
  /** The file was there but could not be opened with the key in force (another key, damaged). */
  private unreadable = false;
  private readonly baseDir: string;

  constructor(dir?: string) {
    this.baseDir = dir && dir.endsWith('.json') ? dirname(dir) : (dir ?? process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren'));
  }

  private get filePath(): string { return join(this.baseDir, APPROVED_ARGS_FILE); }

  setVaultKey(key: Buffer): void {
    this.vaultKey = key;
    this.load();
  }

  /**
   * Keep the approved arguments of one proposal. False when they could not be kept (no vault key, a write error): the
   * caller goes on, and a resume after a crash then says nothing ran instead of running.
   */
  put(input: { proposalId: string; tool: string; toolArgs: Record<string, unknown> }, now = nowSec()): boolean {
    if (!this.vaultKey || this.refused) return false;
    const entry: ApprovedArgsEntry = { ...input, argsHash: hashToolArgs(input.toolArgs), storedAt: now };
    const before = this.entries;
    this.entries = [...this.entries.filter(e => e.proposalId !== input.proposalId), entry];
    try {
      this.persist(now);
      return true;
    } catch (err) {
      this.entries = before;
      console.error(`[Suveren MCP] Could not keep the approved arguments of proposal ${input.proposalId}:`, err instanceof Error ? err.message : err);
      return false;
    }
  }

  /**
   * Can this store answer "is there a copy" now? False without the vault key, or when its file could not be opened:
   * then a missing copy means "not known yet", never "none" (the caller waits instead of closing the row).
   */
  ready(): boolean {
    return !!this.vaultKey && !this.refused && !this.unreadable;
  }

  /**
   * The kept arguments of a proposal, only if they still match `argsHash` and were kept within the resume limit;
   * otherwise undefined.
   */
  get(proposalId: string, argsHash: string, now = nowSec()): Record<string, unknown> | undefined {
    const e = this.entries.find(x => x.proposalId === proposalId);
    if (!e) return undefined;
    if (typeof e.storedAt !== 'number' || now - e.storedAt > USE_SECONDS || e.storedAt > now + 300) return undefined;
    if (e.argsHash !== argsHash || hashToolArgs(e.toolArgs) !== argsHash) return undefined;
    return e.toolArgs;
  }

  /** Drop the copy (the run started, or the request ended without one). Never throws. */
  delete(proposalId: string): void {
    if (!this.entries.some(e => e.proposalId === proposalId)) return;
    this.entries = this.entries.filter(e => e.proposalId !== proposalId);
    try { this.persist(nowSec()); } catch (err) {
      console.error(`[Suveren MCP] Could not delete the kept approved arguments of proposal ${proposalId}:`, err instanceof Error ? err.message : err);
    }
  }

  /** Diagnostic / tests. */
  get size(): number { return this.entries.length; }

  private load(): void {
    this.unreadable = false;
    if (!existsSync(this.filePath)) { this.entries = []; return; }
    try {
      const data = JSON.parse(readFileSync(this.filePath, 'utf8')) as EncryptedStoreFile;
      checkDataFormat(this.filePath, data);
      const inner = JSON.parse(this.decrypt(data.blob)) as StoreFile;
      checkDataFormat(this.filePath, inner);
      const now = nowSec();
      this.entries = (Array.isArray(inner.entries) ? inner.entries : []).filter(e => typeof e.storedAt === 'number' && e.storedAt >= now - KEEP_SECONDS);
    } catch (err) {
      if (isDataFileFormatError(err)) { this.refused = err as Error; throw err; }
      // Unreadable: nothing can be resumed from it; a resume then says nothing ran. Never run on a guess.
      console.error(`[Suveren MCP] Could not open ${this.filePath}; kept approved arguments are not used:`, err instanceof Error ? err.message : err);
      this.entries = [];
      this.unreadable = true;
    }
  }

  private persist(now: number): void {
    if (this.refused) throw this.refused;
    if (!this.vaultKey) throw new Error('No vault key');
    this.entries = this.entries.filter(e => e.storedAt >= now - KEEP_SECONDS);
    if (this.entries.length === 0) {
      try { unlinkSync(this.filePath); } catch { /* not there */ }
      this.unreadable = false;
      return;
    }
    const inner: StoreFile = { version: 1, entries: this.entries };
    const data: EncryptedStoreFile = { version: 1, blob: this.encrypt(JSON.stringify(inner)) };
    // Flushed before the rename (atomic-write.ts); the journal's `requested` row written right after flushes the folder.
    writeFileAtomic(this.filePath, JSON.stringify(data));
    this.unreadable = false; // the file now holds what this process knows
  }

  private encrypt(plaintext: string): EncryptedBlob {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.vaultKey!, iv);
    const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
    return { iv: iv.toString('hex'), ciphertext: ct.toString('hex'), tag: c.getAuthTag().toString('hex') };
  }

  private decrypt(blob: EncryptedBlob): string {
    const d = createDecipheriv('aes-256-gcm', this.vaultKey!, Buffer.from(blob.iv, 'hex'));
    d.setAuthTag(Buffer.from(blob.tag, 'hex'));
    return Buffer.concat([d.update(Buffer.from(blob.ciphertext, 'hex')), d.final()]).toString('utf8');
  }
}

function nowSec(): number { return Math.floor(Date.now() / 1000); }
