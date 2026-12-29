/**
 * What THIS gateway submitted, for every review-mode proposal it created —
 * so that when the proposal comes back "committed" and the gateway is about
 * to execute it, it can compare against what it itself asked for instead of
 * trusting the Authority Server's echoed-back tool/args/executionContext at
 * face value (see ticket-verify.ts and commitments.ts).
 *
 * Plaintext, like execution-journal.ts (same reasoning: readable without the
 * vault key, no content — a hash of the arguments, not the arguments).
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { checkDataFormat, isDataFileFormatError } from '../../../../bundle/lib/data-format.mjs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { hashToolArgs } from './execution-journal';

export interface SubmittedProposal {
  proposalId: string;
  tool: string;
  toolArgsHash: string;
  executionContextHash: string;
  authorizationId: string;
  profileId: string;
  submittedAt: number;
  /**
   * AU4 — snapshot hash of a declared preview read taken at submission, for
   * a tool whose preview carries NO `version` (see preview.ts's
   * computeSubmissionPreviewHash). executeCommitted re-reads and compares
   * against this right before the tool runs; a mismatch means the record
   * changed since approval and the action must not execute.
   */
  previewHash?: string;
  /**
   * v0.8 — the manifest's action type the proposal was submitted under. It no
   * longer travels inside executionContext (only what a bound reads does), so
   * the review path reads it from here to name it on the ticket request.
   */
  actionType?: string;
  /** The signed `mandate_id` of the mandate it was submitted under: a decision names this one, never "the newest issued". */
  mandateId?: string;
}

interface StoreFile {
  version: 1;
  entries: SubmittedProposal[];
}

const DEFAULT_DIR = process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren');
const FILE_NAME = 'proposal-submissions.json';
/** Rows older than this are pruned — longer than any proposal's approval window in practice. */
const MAX_AGE_SECONDS = 90 * 24 * 60 * 60;

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export class ProposalSubmissionStore {
  private readonly filePath: string;

  constructor(filePath?: string) {
    const baseDir = filePath && filePath.endsWith('.json') ? dirname(filePath) : (filePath ?? DEFAULT_DIR);
    this.filePath = join(baseDir, FILE_NAME);
  }

  /** Record what was submitted, right after a successful submitProposal(). */
  record(entry: {
    proposalId: string;
    tool: string;
    toolArgs: unknown;
    executionContext: Record<string, unknown>;
    authorizationId: string;
    profileId: string;
    previewHash?: string;
    actionType?: string;
    mandateId?: string;
  }): void {
    const file = this.load();
    file.entries = file.entries.filter(e => e.proposalId !== entry.proposalId);
    file.entries.push({
      proposalId: entry.proposalId,
      tool: entry.tool,
      toolArgsHash: hashToolArgs(entry.toolArgs),
      executionContextHash: hashToolArgs(entry.executionContext),
      authorizationId: entry.authorizationId,
      profileId: entry.profileId,
      submittedAt: nowSec(),
      ...(entry.previewHash ? { previewHash: entry.previewHash } : {}),
      ...(entry.actionType ? { actionType: entry.actionType } : {}),
      ...(entry.mandateId ? { mandateId: entry.mandateId } : {}),
    });
    this.persist(file);
  }

  /** Always reads from disk — another process (the poll loop lives in the
   *  same process, but this stays consistent with execution-journal.ts). */
  get(proposalId: string): SubmittedProposal | undefined {
    return this.load().entries.find(e => e.proposalId === proposalId);
  }

  /**
   * Every submission still on record (newest-pruned by `MAX_AGE_SECONDS`
   * — see `load`). "Awaiting others" stand-in (2026-10-15, real-gateway
   * e2e): until the Authority Server has a creator-scoped proposal query,
   * this (every id THIS gateway has ever submitted) is the only local
   * source for "proposals I created" — bin/http.ts's
   * `/internal/my-pending-proposals` resolves each id's CURRENT state from
   * the AS and filters to `status: 'pending'`.
   */
  list(): SubmittedProposal[] {
    return this.load().entries;
  }

  private load(): StoreFile {
    if (!existsSync(this.filePath)) return { version: 1, entries: [] };
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8')) as StoreFile;
      checkDataFormat(this.filePath, parsed);
      const cutoff = nowSec() - MAX_AGE_SECONDS;
      parsed.entries = (parsed.entries ?? []).filter(e => e.submittedAt >= cutoff);
      return parsed;
    } catch (err) {
      if (isDataFileFormatError(err)) throw err; // a newer gateway's file: refused, never started over
      return { version: 1, entries: [] };
    }
  }

  private persist(file: StoreFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    // Atomic write — a crash mid-write must not corrupt the whole file the
    // next process reads (matches execution-journal.ts).
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(file, null, 2), { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmpPath, this.filePath);
  }
}
