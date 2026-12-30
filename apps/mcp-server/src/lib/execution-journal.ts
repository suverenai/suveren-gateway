/**
 * Execution Journal — the Gatekeeper's record of which tickets it has executed.
 *
 * The protocol guarantees ONE TICKET PER LOGICAL EXECUTION (Cumulative
 * Tracking rule 5): the AS dedups a retried ticket request and returns the
 * original ticket. It does not — and cannot — guarantee ONE EXECUTION PER
 * TICKET, because only the Gatekeeper knows whether it went on to call the
 * tool. This journal is that other half.
 *
 * Why it exists: on 2026-09-04 one gateway process executed a committed
 * proposal twice. Two triggers (the control-plane's post-resolve nudge and the
 * poll loop) both requested a ticket; the second arrived after the proposal
 * had transitioned and received the ORIGINAL ticket back, exactly as the spec
 * says a same-caller retry should. Nothing then stopped the tool from running
 * again. A replayed ticket is a recovery signal for a lost response, not an
 * authorization to act twice — but without a record of what already ran, the
 * two are indistinguishable.
 *
 * Write-ahead by design: `begin()` is persisted BEFORE the tool is called, so
 * a crash between the call and `complete()` leaves an `intent` row rather
 * than nothing. That row is the honest state — "started, outcome unknown" —
 * and callers surface it instead of guessing.
 *
 * Plaintext on purpose: rows hold ticket ids, tool names, and an argument
 * hash — no content, no addresses, no amounts. Keeping it readable without
 * the vault key lets a second process on the same data directory consult it
 * before it acts, which is the cross-process case an in-memory lock cannot
 * reach. Every read goes back to disk for the same reason.
 */

import * as nodeFs from 'node:fs';
import { checkDataFormat, isDataFileFormatError } from '../../../../bundle/lib/data-format.mjs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

/**
 * v0.8 (protocol.md → *One execution per ticket*, rule 1): `requested` is
 * written BEFORE the ticket request is sent, `intent` ("started") before the
 * downstream call, `done` / `failed` after. An interruption then leaves a
 * state, never nothing.
 */
/**
 * The journal file cannot be read: nothing may run until it is looked at. The message, which can reach the AI, names no
 * path and no cause (a file system error repeats the path); both are in `detail` and in the gateway's own log (text round
 * addendum 2, E4).
 */
export class ExecutionJournalUnreadableError extends Error {
  readonly detail: string;
  constructor(filePath: string, cause: unknown) {
    super('execution journal is unreadable; refusing to execute until it is inspected');
    this.name = 'ExecutionJournalUnreadableError';
    this.detail = `execution journal at ${filePath} is unreadable (${cause instanceof Error ? cause.message : String(cause)})`;
    if (!loggedUnreadable.has(filePath)) {
      loggedUnreadable.add(filePath);
      console.error(`[Suveren MCP] ${this.detail}; refusing to execute until it is inspected`);
    }
  }
}
const loggedUnreadable = new Set<string>();

export type JournalState = 'requested' | 'intent' | 'done' | 'failed';

export interface JournalEntry {
  /** The ticket (receipt) id this execution ran under. Primary key once a
   *  ticket exists; `''` while the row is only `requested`. */
  ticketId: string;
  /**
   * v0.8 — the request the ticket answers: the `idempotencyKey` on the
   * synchronous path, the `proposalId` on the review path. The record is
   * keyed on this as well as on the ticket id, so a second ticket with a new
   * id for the same request finds the row and is not executed again.
   */
  requestKey?: string;
  /** Review path only — the proposal the ticket executed. */
  proposalId?: string;
  /** Namespaced tool name, e.g. `deploy-github__release`. */
  tool: string;
  /** Stable hash of the tool arguments, so a replay with different args is visible. */
  argsHash: string;
  state: JournalState;
  /**
   * Set with state 'failed': 'refused' when the connector answered but
   * refused the action (as opposed to throwing); 'changed' (AU4) when the
   * gateway itself refused to call the tool because a declared preview read
   * (with no `version` of its own) showed the record had changed since the
   * proposal was submitted; 'as_refused' (2026-10-12 fix) when the
   * AUTHORITY SERVER itself refused to issue a ticket for an approved
   * proposal (a bound exceeded after approval) — distinct from 'refused'
   * (the connector ran and said no): here nothing was ever attempted
   * downstream, and there is no ticket to key this row by (postReceipt threw
   * before one was issued) — see commitments.ts's `postReceipt` catch block,
   * which synthesizes a stable ticketId from the proposalId itself. Kept
   * even after the Authority Server itself started reporting
   * `status: 'refused'` directly (the primary signal going forward) as a
   * deploy-window/compat fallback: a gateway running this fix against an AS
   * that has not yet deployed its own still shows the truth locally instead
   * of the AS's stale `executed`.
   */
  outcome?: 'refused' | 'changed' | 'as_refused' | 'not_run';
  /**
   * The connector's own refusal text, for outcome 'refused' only — capped
   * (see `complete`'s DETAIL_CAP). This file is otherwise plaintext with no
   * content; a connector's refusal sentence ("quote is at revision 2…") is
   * judged safe to keep here because it is the SAME text already shown to
   * the agent/approver, never the record itself.
   */
  detail?: string;
  /**
   * Records this execution created, read from the FULL result of a tool a
   * manifest source names in `writtenBy` (before any truncation). Durable like
   * the row itself, so a record the gateway wrote stays recognisable as AI-written.
   */
  createdRecords?: Array<{ kind: string; id: string }>;
  /** Unix seconds. */
  startedAt: number;
  finishedAt?: number;
  /** Process that wrote the row — diagnostic only. */
  pid: number;
}

interface JournalFile {
  version: 1;
  entries: JournalEntry[];
}

const DEFAULT_DIR = process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren');
const FILE_NAME = 'execution-journal.json';
/** Rows older than this are pruned. Longer than any ticket validity window in use. */
const MAX_AGE_SECONDS = 90 * 24 * 60 * 60;
/** Cap on a stored 'refused' detail string — a connector's refusal sentence, never the record. */
const DETAIL_CAP = 500;

export type BeginResult =
  | { ok: true }
  | { ok: false; existing: JournalEntry };

/**
 * Stable hash over tool arguments: keys sorted at every level, so two
 * structurally equal argument objects hash the same regardless of insertion
 * order. Not JCS — this never leaves the machine and is compared only with
 * itself.
 */
export function hashToolArgs(args: unknown): string {
  return 'sha256:' + createHash('sha256').update(stableStringify(args)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

/**
 * The file operations the journal uses. The real one is node:fs; a test passes a simulated disk
 * that loses what was not flushed when it "crashes" (test/execution-journal-crash.test.ts).
 */
export interface JournalDisk {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
  mkdirSync(path: string, opts: { recursive: true; mode: number }): unknown;
  openSync(path: string, flags: 'w' | 'r' | 'r+', mode?: number): number;
  writeFileSync(fd: number, data: string, encoding: 'utf8'): void;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  renameSync(from: string, to: string): void;
}

const NODE_DISK: JournalDisk = nodeFs as unknown as JournalDisk;

export class ExecutionJournal {
  private readonly filePath: string;
  private readonly disk: JournalDisk;

  constructor(filePath?: string, opts: { disk?: JournalDisk } = {}) {
    const baseDir = filePath && filePath.endsWith('.json') ? dirname(filePath) : (filePath ?? DEFAULT_DIR);
    this.filePath = join(baseDir, FILE_NAME);
    this.disk = opts.disk ?? NODE_DISK;
  }

  /** Look a ticket up. Always reads from disk — another process may have written. */
  get(ticketId: string): JournalEntry | undefined {
    return this.load().entries.find(e => e.ticketId === ticketId && ticketId !== '');
  }

  /** The row for a request (idempotencyKey / proposalId), whatever its state. */
  getByRequest(requestKey: string): JournalEntry | undefined {
    return this.load().entries.find(e => e.requestKey === requestKey);
  }

  /**
   * v0.8 — record that a ticket is about to be REQUESTED for this request,
   * before the request leaves the machine (*One execution per ticket*, rule 1).
   * A lost response then leaves a `requested` row: "the ticket never arrived,
   * so the action cannot have started" — the one case a replayed ticket may
   * run (rule 2). Idempotent for the same request key: a retry of the request
   * itself keeps the one row.
   */
  requested(entry: { requestKey: string; tool: string; argsHash: string; proposalId?: string }): void {
    const file = this.load();
    if (file.entries.some(e => e.requestKey === entry.requestKey)) return;
    file.entries.push({
      ticketId: '',
      ...entry,
      state: 'requested',
      startedAt: nowSec(),
      pid: process.pid,
    });
    this.persist(file);
  }

  /**
   * Close a `requested` row whose ticket was never issued (the AS refused).
   * Nothing ran; the row records that the request was judged and refused.
   */
  refusedBeforeTicket(requestKey: string, outcome: 'as_refused', detail?: string): void {
    const file = this.load();
    const row = file.entries.find(e => e.requestKey === requestKey && e.state === 'requested');
    if (!row) return;
    row.state = 'failed';
    row.outcome = outcome;
    if (detail !== undefined) row.detail = detail.length > DETAIL_CAP ? detail.slice(0, DETAIL_CAP) : detail;
    row.finishedAt = nowSec();
    this.persist(file);
  }

  /**
   * Close a `requested` row as not run: its ticket may have been issued, but this gateway stopped before it started the
   * action and will not start it now (no approved arguments to run, or asked too long ago). Nothing ran. Only a
   * `requested` row is closed; any other state stays as it is.
   */
  closeNotRun(requestKey: string, detail: string): void {
    const file = this.load();
    const row = file.entries.find(e => e.requestKey === requestKey && e.state === 'requested');
    if (!row) return;
    row.state = 'failed';
    row.outcome = 'not_run';
    row.detail = detail.length > DETAIL_CAP ? detail.slice(0, DETAIL_CAP) : detail;
    row.finishedAt = nowSec();
    this.persist(file);
  }

  /**
   * Claim the ticket for execution — the atomic move to `intent` ("started")
   * BEFORE the downstream call (*One execution per ticket*, rule 2). Refuses
   * if a row for that ticket already exists, whatever its state — deciding
   * what an existing row means is the caller's job, and it differs by state
   * (see commitments.ts). With a `requestKey`, a row for the SAME request that
   * is already `intent`/`done`/`failed` refuses too — a second ticket with a
   * new id for the same request is not executed again; a `requested` row is
   * upgraded in place.
   */
  begin(entry: Omit<JournalEntry, 'state' | 'startedAt' | 'pid'>): BeginResult {
    const file = this.load();
    const existing = file.entries.find(e => e.ticketId === entry.ticketId && e.ticketId !== '');
    if (existing) return { ok: false, existing };
    if (entry.requestKey) {
      const sameRequest = file.entries.find(e => e.requestKey === entry.requestKey);
      if (sameRequest && sameRequest.state !== 'requested') return { ok: false, existing: sameRequest };
      if (sameRequest) {
        Object.assign(sameRequest, entry, { state: 'intent', startedAt: nowSec(), pid: process.pid });
        this.persist(file);
        return { ok: true };
      }
    }
    file.entries.push({
      ...entry,
      state: 'intent',
      startedAt: nowSec(),
      pid: process.pid,
    });
    this.persist(file);
    return { ok: true };
  }

  /**
   * Close an `intent` row. Missing row is a programming error, not a silent
   * no-op. `detail` (capped to DETAIL_CAP) is stored only alongside outcome
   * 'refused' — see JournalEntry's doc comment.
   */
  complete(
    ticketId: string,
    state: 'done' | 'failed',
    outcome?: 'refused' | 'changed' | 'as_refused' | 'not_run',
    detail?: string,
    createdRecords?: Array<{ kind: string; id: string }>,
  ): void {
    const file = this.load();
    const row = file.entries.find(e => e.ticketId === ticketId);
    if (!row) throw new Error(`execution journal: no row for ticket ${ticketId} to complete`);
    row.state = state;
    if (outcome) row.outcome = outcome;
    if (detail !== undefined) {
      row.detail = detail.length > DETAIL_CAP ? detail.slice(0, DETAIL_CAP) : detail;
    }
    if (createdRecords && createdRecords.length > 0) row.createdRecords = createdRecords;
    row.finishedAt = nowSec();
    this.persist(file);
  }

  /** Did a finished execution of one of `tools` create this record? (journal row, never the kept result) */
  wasCreatedBy(tools: Set<string>, kind: string, id: string): JournalEntry | undefined {
    return this.load().entries.find(e =>
      e.state === 'done' && tools.has(e.tool) && e.createdRecords?.some(r => r.kind === kind && r.id === id));
  }

  /** The newest row for a review-path proposal — what really happened when it
   *  ran on this gateway (the AS marks a proposal "executed" when it issues the
   *  ticket, before the action runs). Undefined when it never ran here. */
  findByProposal(proposalId: string): JournalEntry | undefined {
    const rows = this.load().entries.filter(e => e.proposalId === proposalId);
    return rows[rows.length - 1];
  }

  /** All rows, newest last. Diagnostic. */
  getAll(): JournalEntry[] {
    return [...this.load().entries];
  }

  // ─── Persistence ────────────────────────────────────────────────────────

  private load(): JournalFile {
    if (!this.disk.existsSync(this.filePath)) return { version: 1, entries: [] };
    try {
      const parsed = JSON.parse(this.disk.readFileSync(this.filePath, 'utf8')) as JournalFile;
      checkDataFormat(this.filePath, parsed);
      if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) {
        throw new Error('unexpected shape');
      }
      return parsed;
    } catch (err) {
      if (isDataFileFormatError(err)) throw err;
      // An unreadable journal must not become "nothing has ever executed".
      // Fail loudly: the caller refuses to execute rather than risk a repeat.
      throw new ExecutionJournalUnreadableError(this.filePath, err);
    }
  }

  private persist(file: JournalFile): void {
    const cutoff = nowSec() - MAX_AGE_SECONDS;
    file.entries = file.entries.filter(e => e.startedAt >= cutoff);
    this.disk.mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    // Write-then-rename so a crash mid-write cannot leave a truncated file
    // that the next start reads as "nothing executed".
    //
    // Flushed to the disk before this returns (security review A3-3): the file before the
    // rename, the folder after it. Recovery reads `requested` as "the action cannot have
    // started" and may run it; a `intent` row that was only in the OS cache when the power
    // went would come back as `requested` and the action would run twice. On macOS Node's
    // fsync is F_FULLFSYNC (libuv; measured 2026-12-29: 3.7 ms, as F_FULLFSYNC, against
    // 0.02 ms for a plain fsync).
    // One temp name per process: a second process on the same data folder must not truncate
    // the temp file this one is about to rename.
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    const fd = this.disk.openSync(tmp, 'w', 0o600);
    try {
      this.disk.writeFileSync(fd, JSON.stringify(file, null, 2), 'utf8');
      flush(() => this.disk.fsyncSync(fd));
    } finally {
      this.disk.closeSync(fd);
    }
    this.disk.renameSync(tmp, this.filePath);
    this.flushFolder(dirname(this.filePath));
  }

  /**
   * Make the rename durable. POSIX: fsync the folder. Windows cannot open a folder for this;
   * there the renamed file itself is flushed (FlushFileBuffers through fsync), which on NTFS
   * writes the file's metadata, its new name included. Not verified by a real power loss on
   * Windows.
   */
  private flushFolder(dir: string): void {
    const fd = process.platform === 'win32' ? this.disk.openSync(this.filePath, 'r+') : this.disk.openSync(dir, 'r');
    try { flush(() => this.disk.fsyncSync(fd)); } finally { this.disk.closeSync(fd); }
  }
}

/**
 * `complete(…, 'done')` once the tool has RUN and answered. A journal write that fails here
 * (a full disk, an I/O error from the flush) must not change what is reported: the action ran.
 * The row stays `intent` ("started, outcome unknown"), which never runs again, and the failure
 * is logged (security review A3-3, review of the fix).
 */
export function completeAfterRun(
  journal: Pick<ExecutionJournal, 'complete'>,
  ticketId: string,
  createdRecords?: Array<{ kind: string; id: string }>,
): void {
  try {
    if (createdRecords && createdRecords.length > 0) journal.complete(ticketId, 'done', undefined, undefined, createdRecords);
    else journal.complete(ticketId, 'done');
  } catch (err) {
    console.error(`[ExecutionJournal] ticket ${ticketId} ran, but its row could not be closed; it stays "started":`, err);
  }
}

/**
 * Run an fsync. A file system that cannot flush at all (EINVAL, ENOTSUP) is accepted as it is;
 * any other failure (EIO, ENOSPC) throws, so the caller refuses to run the action rather than
 * run it on a record that may not survive.
 */
function flush(fsync: () => void): void {
  try {
    fsync();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EINVAL' || code === 'ENOTSUP') return;
    throw err;
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
