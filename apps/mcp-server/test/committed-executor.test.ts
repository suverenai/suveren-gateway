/**
 * Committed-proposal executor + journal: the 2026-09-04 double execution,
 * pinned at the unit level.
 *
 * What happened: the control-plane nudge and the poll loop both ran the same
 * committed proposal; the AS replayed the original ticket to the second
 * caller (`idempotent: true`, as the spec requires for a same-caller retry)
 * and the tool ran twice. Two layers now prevent it, tested separately:
 *
 *   1. CommittedExecutor — same proposal in flight ⇒ one run, shared result.
 *   2. ExecutionJournal — even bypassing the executor (a second process, a
 *      restart), a replayed ticket with a `done` row does not run the tool.
 *
 * The end-to-end version (real AS, real gateway, nudge + poll overlapping)
 * lives in hap-e2e/test/exactly-once-execution.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommittedExecutor, ExecutorLock } from '../src/lib/committed-executor';
import { ExecutionJournal, hashToolArgs } from '../src/lib/execution-journal';
import { executeCommitted, checkPendingCommitmentsHandler } from '../src/tools/commitments';
import type { SharedState } from '../src/lib/shared-state';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';
import { SPReceiptError, type SPProposal } from '../src/lib/sp-client';
import { testReceiptKeypair, makeSignedReceipt, signTestReceipt } from './helpers/real-receipt';

// ─── 1. Executor ────────────────────────────────────────────────────────────

describe('CommittedExecutor', () => {
  it('runs the same proposal once for concurrent callers and shares the result', async () => {
    const run = vi.fn(async (p: { id: string }) => {
      await new Promise(r => setTimeout(r, 20));
      return { text: `ran ${p.id}` };
    });
    const ex = new CommittedExecutor(run);
    const [a, b, c] = await Promise.all([
      ex.execute({ id: 'p1' }),
      ex.execute({ id: 'p1' }),
      ex.execute({ id: 'p1' }),
    ]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(a).toEqual({ text: 'ran p1' });
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it('runs different proposals strictly one after another', async () => {
    const order: string[] = [];
    const run = vi.fn(async (p: { id: string }) => {
      order.push(`start ${p.id}`);
      await new Promise(r => setTimeout(r, 10));
      order.push(`end ${p.id}`);
      return { text: p.id };
    });
    const ex = new CommittedExecutor(run);
    await Promise.all([ex.execute({ id: 'a' }), ex.execute({ id: 'b' })]);
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b']);
  });

  it('a failing run does not wedge the queue', async () => {
    const run = vi.fn(async (p: { id: string }) => {
      if (p.id === 'boom') throw new Error('boom');
      return { text: p.id };
    });
    const ex = new CommittedExecutor(run);
    await expect(ex.execute({ id: 'boom' })).rejects.toThrow('boom');
    await expect(ex.execute({ id: 'ok' })).resolves.toEqual({ text: 'ok' });
  });

  it('after a run completes, the same proposal may be submitted again (the journal decides)', async () => {
    const run = vi.fn(async (p: { id: string }) => ({ text: p.id }));
    const ex = new CommittedExecutor(run);
    await ex.execute({ id: 'p1' });
    await ex.execute({ id: 'p1' });
    expect(run).toHaveBeenCalledTimes(2);
  });
});

// ─── Executor lock ──────────────────────────────────────────────────────────

describe('ExecutorLock', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hap-lock-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('first acquirer holds; a stale lock (dead pid) is taken over', () => {
    const a = new ExecutorLock(dir);
    expect(a.acquire()).toEqual({ held: true });
    expect(a.isHeld()).toBe(true);
    a.release();
    expect(a.isHeld()).toBe(false);

    // Simulate a crashed holder: a pid that cannot be alive.
    const { writeFileSync } = require('node:fs') as typeof import('node:fs');
    writeFileSync(join(dir, 'executor.lock'), JSON.stringify({ pid: 2 ** 22 - 1, startedAt: 0 }));
    const b = new ExecutorLock(dir);
    expect(b.acquire()).toEqual({ held: true });
    b.release();
  });

  it('a live holder is respected', () => {
    const { writeFileSync } = require('node:fs') as typeof import('node:fs');
    // Our own parent is certainly alive and is not us.
    writeFileSync(join(dir, 'executor.lock'), JSON.stringify({ pid: process.ppid, startedAt: 0 }));
    const l = new ExecutorLock(dir);
    expect(l.acquire()).toEqual({ held: false, holderPid: process.ppid });
    expect(l.isHeld()).toBe(false);
  });
});

// ─── 2. Journal through the real executeCommitted ───────────────────────────

const PROPOSAL: SPProposal = {
  id: 'prop-1',
  authorizationId: 'authz_1',
  profileId: 'test-deploy@1', // unregistered on purpose — no content binding applies
  path: 'deploy@0.9',
  pendingDomains: [],
  committedBy: { owner: { userId: 'maria', at: 0 } },
  rejectedBy: null,
  tool: 'deploy-github__release',
  toolArgs: { repo: 'o/r', commit: 'abc' },
  executionContext: { action_type: 'release' },
  status: 'committed',
  executionResult: null,
  createdAt: 0,
  expiresAt: 0,
};

const TOOL: DiscoveredTool = {
  originalName: 'release',
  namespacedName: 'deploy-github__release',
  integrationId: 'deploy-github',
  description: '',
  inputSchema: { type: 'object', properties: {} },
  gating: { profile: 'deploy', executionMapping: {}, staticExecution: {} } as unknown as DiscoveredTool['gating'],
};

// A real Ed25519 keypair, shared by every test in this file — ticket-verify.ts
// checks every receipt's signature against the pinned key (cache.getPublicKey())
// before executeCommitted trusts it for anything.
const kp = testReceiptKeypair();
/** A validly-signed receipt bound to PROPOSAL's own tool/executionContext/
 *  authorizationId/profileId/proposalId — everything ticket-verify.ts checks. */
function receiptFor(id: string): Record<string, unknown> {
  return makeSignedReceipt(kp, {
    id,
    action: PROPOSAL.tool,
    actionType: PROPOSAL.executionContext.action_type,
    executionContext: PROPOSAL.executionContext,
    authorizationId: PROPOSAL.authorizationId,
    profileId: PROPOSAL.profileId,
    proposalId: PROPOSAL.id,
  });
}

function buildState(dir: string, postReceipt: ReturnType<typeof vi.fn>, getProposalById?: ReturnType<typeof vi.fn>) {
  const record = vi.fn();
  const state = {
    spClient: {
      postReceipt,
      isUnlocked: () => true,
      // A LATER check-pending-commitments(proposal_id) call sees the AS's
      // view of the proposal — 'executed', by construction, since postReceipt
      // already performed that transition even when this gateway's own run
      // failed afterwards (ticket-verify/archive window — see commitments.ts).
      getProposalById: getProposalById ?? vi.fn().mockResolvedValue({ ...PROPOSAL, status: 'executed' }),
    },
    cache: { getAllAuthorizations: () => [], getPublicKey: async () => kp.publicKeyHex, getTrustedIssuer: async () => kp.issuer },
    // A local record matching PROPOSAL exactly — commitments.ts now REFUSES
    // to execute a proposal with no matching local submission record.
    proposalSubmissions: {
      get: () => ({
        proposalId: PROPOSAL.id,
        tool: PROPOSAL.tool,
        toolArgsHash: hashToolArgs(PROPOSAL.toolArgs),
        executionContextHash: hashToolArgs(PROPOSAL.executionContext),
        authorizationId: PROPOSAL.authorizationId,
        profileId: PROPOSAL.profileId,
        submittedAt: Math.floor(Date.now() / 1000),
      }),
      record: vi.fn(),
    },
    executionLog: { record },
    executionJournal: new ExecutionJournal(dir),
    archiveReceipt: vi.fn().mockResolvedValue(undefined),
  } as unknown as SharedState;
  return { state, record };
}

function buildIntegrationManager() {
  const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'dispatched' }] });
  const im = { getAllTools: () => [TOOL], callTool } as unknown as IntegrationManager;
  return { im, callTool };
}

describe('executeCommitted × ExecutionJournal', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hap-exec-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('the 2026-09-04 case: fresh ticket then replayed ticket ⇒ tool runs ONCE, local count 1', async () => {
    // First call: AS mints. Second call: AS replays the same ticket.
    const postReceipt = vi
      .fn()
      .mockResolvedValueOnce({ receipt: receiptFor('rcpt-1'), idempotent: false })
      .mockResolvedValueOnce({ receipt: receiptFor('rcpt-1'), idempotent: true });
    const { state, record } = buildState(dir, postReceipt);
    const { im, callTool } = buildIntegrationManager();

    const first = await executeCommitted(PROPOSAL, state, im);
    const second = await executeCommitted(PROPOSAL, state, im);

    expect(first.isError).toBeUndefined();
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(second.isError).toBeUndefined();
    expect(second.text).toMatch(/already executed under ticket rcpt-1/);
  });

  it('a replayed ticket with NO journal row is lost-response recovery: runs once', async () => {
    const postReceipt = vi.fn().mockResolvedValue({ receipt: receiptFor('rcpt-1'), idempotent: true });
    const { state } = buildState(dir, postReceipt);
    const { im, callTool } = buildIntegrationManager();
    const r = await executeCommitted(PROPOSAL, state, im);
    expect(r.isError).toBeUndefined();
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it('an intent row with no completion (crash window) is surfaced, never re-run', async () => {
    const postReceipt = vi.fn().mockResolvedValue({ receipt: receiptFor('rcpt-1'), idempotent: true });
    const { state } = buildState(dir, postReceipt);
    const { im, callTool } = buildIntegrationManager();
    // Someone got as far as calling the tool and vanished.
    state.executionJournal.begin({ ticketId: 'rcpt-1', proposalId: 'prop-1', tool: PROPOSAL.tool, argsHash: 'x' });

    const r = await executeCommitted(PROPOSAL, state, im);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/never reported completion/);
    expect(r.text).toMatch(/may already have taken effect/);
    expect(callTool).not.toHaveBeenCalled();
  });

  it('a tool that throws leaves a `failed` row, and a retry on the same ticket is refused', async () => {
    const postReceipt = vi.fn().mockResolvedValue({ receipt: receiptFor('rcpt-1'), idempotent: false });
    const { state, record } = buildState(dir, postReceipt);
    const callTool = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue({ content: [] });
    const im = { getAllTools: () => [TOOL], callTool } as unknown as IntegrationManager;

    const first = await executeCommitted(PROPOSAL, state, im);
    expect(first.isError).toBe(true);
    expect(first.text).toMatch(/tool execution failed/);
    expect(state.executionJournal.get('rcpt-1')?.state).toBe('failed');
    expect(record).not.toHaveBeenCalled();

    postReceipt.mockResolvedValue({ receipt: receiptFor('rcpt-1'), idempotent: true });
    const second = await executeCommitted(PROPOSAL, state, im);
    expect(second.isError).toBe(true);
    expect(second.text).toMatch(/reported failure/);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it('a ticket without an id is refused before anything runs', async () => {
    // Validly signed and otherwise fully bound to PROPOSAL (so this exercises
    // the "no id" refusal specifically, not one of ticket-verify.ts's other
    // checks, which would otherwise catch a bare `{}` first for a different
    // reason).
    const idlessReceipt = signTestReceipt({
      action: PROPOSAL.tool,
    actionType: PROPOSAL.executionContext.action_type,
      executionContext: PROPOSAL.executionContext,
      authorizationId: PROPOSAL.authorizationId,
      profileId: PROPOSAL.profileId,
      proposalId: PROPOSAL.id,
      timestamp: Math.floor(Date.now() / 1000),
      issuer: kp.issuer,
    }, kp.privateKey);
    const postReceipt = vi.fn().mockResolvedValue({ receipt: idlessReceipt, idempotent: false });
    const { state } = buildState(dir, postReceipt);
    const { im, callTool } = buildIntegrationManager();
    const r = await executeCommitted(PROPOSAL, state, im);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/carries no id/);
    expect(callTool).not.toHaveBeenCalled();
  });

  // A request filed by an older gateway and approved after an update: the manifest as it is now decides.
  it('an argument the manifest now blocks is not run, and no ticket is requested', async () => {
    const postReceipt = vi.fn().mockResolvedValue({ receipt: receiptFor('rcpt-1'), idempotent: false });
    const { state } = buildState(dir, postReceipt);
    const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'dispatched' }] });
    const blocking = { ...TOOL, gating: { ...TOOL.gating, blockedArgs: ['commit'] } } as unknown as DiscoveredTool;
    const im = { getAllTools: () => [blocking], callTool } as unknown as IntegrationManager;
    const r = await executeCommitted(PROPOSAL, state, im);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/"commit".*now blocks/);
    expect(r.text).toMatch(/no ticket was requested/);
    expect(postReceipt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  // Security review 2026-12, 5a: a request that carries a name the gateway does not accept for a tool that acts (filed
  // before the rule, or by an older gateway) does not run, and no ticket is requested.
  it('a request carrying a refused argument name ("secret") is not run, and no ticket is requested', async () => {
    const postReceipt = vi.fn().mockResolvedValue({ receipt: receiptFor('rcpt-1'), idempotent: false });
    const { state } = buildState(dir, postReceipt);
    const withSecret = { ...PROPOSAL, toolArgs: { ...PROPOSAL.toolArgs, secret: 's3cr3t' } };
    const own = state.proposalSubmissions.get(PROPOSAL.id)!;
    (state as unknown as { proposalSubmissions: { get: () => unknown } }).proposalSubmissions.get = () => ({ ...own, toolArgsHash: hashToolArgs(withSecret.toolArgs) });
    const { im, callTool } = buildIntegrationManager();
    const r = await executeCommitted(withSecret, state, im);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/"secret"/);
    expect(r.text).toMatch(/no ticket was requested/);
    expect(postReceipt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it('a value from the person\'s own setting ("api_key" via settingArgs) is not refused', async () => {
    const postReceipt = vi.fn().mockResolvedValue({ receipt: receiptFor('rcpt-1'), idempotent: false });
    const { state } = buildState(dir, postReceipt);
    const withSetting = { ...PROPOSAL, toolArgs: { ...PROPOSAL.toolArgs, api_key: 'from-the-setting' } };
    const own = state.proposalSubmissions.get(PROPOSAL.id)!;
    (state as unknown as { proposalSubmissions: { get: () => unknown } }).proposalSubmissions.get = () => ({ ...own, toolArgsHash: hashToolArgs(withSetting.toolArgs) });
    const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'dispatched' }] });
    const setting = { ...TOOL, gating: { ...TOOL.gating, settingArgs: { api_key: 'apiKeySetting' } } } as unknown as DiscoveredTool;
    const im = { getAllTools: () => [setting], callTool } as unknown as IntegrationManager;
    const r = await executeCommitted(withSetting, state, im);
    expect(r.text).not.toMatch(/does not accept/);
    expect(postReceipt).toHaveBeenCalled();
  });

  it('a tool this gateway does not offer now is not run, and no ticket is requested', async () => {
    const postReceipt = vi.fn().mockResolvedValue({ receipt: receiptFor('rcpt-1'), idempotent: false });
    const { state } = buildState(dir, postReceipt);
    const callTool = vi.fn();
    const im = { getAllTools: () => [], callTool } as unknown as IntegrationManager;
    const r = await executeCommitted(PROPOSAL, state, im);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/not available on this gateway/);
    expect(postReceipt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it('a tool the manifest now disables is not run, and no ticket is requested', async () => {
    const postReceipt = vi.fn().mockResolvedValue({ receipt: receiptFor('rcpt-1'), idempotent: false });
    const { state } = buildState(dir, postReceipt);
    const callTool = vi.fn();
    const off = { ...TOOL, gating: { ...TOOL.gating, category: 'disabled', disabledReason: 'switched off for safety' } } as unknown as DiscoveredTool;
    const im = { getAllTools: () => [off], callTool } as unknown as IntegrationManager;
    const r = await executeCommitted(PROPOSAL, state, im);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/switched off by the connector's manifest \(switched off for safety\)/);
    expect(postReceipt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it('a 503 with the server\'s own sentence reaches the AI as that sentence, with no "do not retry" and nothing journaled', async () => {
    const said = 'The rules of this mandate could not be checked just now. Try again in a few minutes. Nothing ran.';
    const postReceipt = vi.fn().mockRejectedValue(new SPReceiptError(said, 503, { approved: false, errors: [{ code: 'PROFILE_UNAVAILABLE', message: said }] }));
    const { state } = buildState(dir, postReceipt);
    const { im, callTool } = buildIntegrationManager();
    const r = await executeCommitted(PROPOSAL, state, im);
    expect(r.isError).toBe(true);
    expect(r.text).toBe(`Proposal prop-1: ${said}`);
    expect(r.text).not.toContain('Do not retry');
    expect(state.executionJournal.get('as_refused:prop-1')).toBeUndefined();
    expect(callTool).not.toHaveBeenCalled();
  });

  // V8: fail-closed, write-ahead archive — same guarantee as the automatic
  // path (tools.test.ts), exercised here on the review path's executor.
  it('a failed local archive write blocks execution, even though the AS already issued the ticket', async () => {
    const postReceipt = vi.fn().mockResolvedValue({ receipt: receiptFor('rcpt-1'), idempotent: false });
    const { state } = buildState(dir, postReceipt);
    const { ArchiveWriteError } = await import('../src/lib/receipt-archive');
    (state.archiveReceipt as ReturnType<typeof vi.fn>).mockRejectedValue(
      new ArchiveWriteError('disk full (simulated)'),
    );
    const { im, callTool } = buildIntegrationManager();

    const r = await executeCommitted(PROPOSAL, state, im);

    expect(postReceipt).toHaveBeenCalledOnce();
    expect(callTool).not.toHaveBeenCalled();
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/could not be archived locally/);

    // Root cause, pinned: before the fix, the journal `begin()` ran only
    // AFTER archiveReceipt succeeded, so a throw here (the AS having ALREADY
    // committed→executed via postReceipt above) left no local row at all. A
    // later check-pending-commitments(proposal_id) call then found nothing,
    // and defaulted to "approved and already EXECUTED ... the gateway did
    // not retain its output" — indistinguishable from a real success, even
    // though the downstream tool was never called. The row must exist now,
    // 'failed', with the real reason.
    const row = state.executionJournal.get('rcpt-1');
    expect(row?.state).toBe('failed');
    expect(row?.detail).toMatch(/disk full \(simulated\)/);
  });

  // The live bug this test file is named for, reproduced at the unit level:
  // the FIRST call (status still 'committed') gets an honest error. The
  // regression was a SECOND, LATER call — once the AS already shows
  // 'executed' — silently reading like a success.
  it('check-pending-commitments on a LATER call (status already "executed") surfaces the real failure, not a silent success', async () => {
    const postReceipt = vi.fn().mockResolvedValue({ receipt: receiptFor('rcpt-1'), idempotent: false });
    const { state } = buildState(dir, postReceipt);
    const { ArchiveWriteError } = await import('../src/lib/receipt-archive');
    (state.archiveReceipt as ReturnType<typeof vi.fn>).mockRejectedValue(
      new ArchiveWriteError('disk full (simulated)'),
    );
    const { im, callTool } = buildIntegrationManager();

    const first = await executeCommitted(PROPOSAL, state, im);
    expect(first.isError).toBe(true);

    // The AS's own view, as a LATER caller would see it: already 'executed'
    // (postReceipt committed it before the archive write even ran).
    const handler = checkPendingCommitmentsHandler(state, im);
    const second = await handler({ proposal_id: PROPOSAL.id });

    expect(callTool).not.toHaveBeenCalled();
    expect(second.isError).toBe(true);
    const text = (second.content as Array<{ text: string }>)[0].text;
    expect(text).not.toMatch(/gateway did not retain its output/);
    expect(text).toMatch(/disk full \(simulated\)/);
  });

  // Task: localOutcomeOfExecuted dropped the stored reason for 'refused' and
  // 'changed' — the connector's/AU4's own detail, already shown on the FIRST
  // call, went missing on a LATER check-pending-commitments(proposal_id)
  // call, which said only "X refused to run it" with no reason at all.
  it('a LATER check surfaces the connector refusal reason, not just that it refused', async () => {
    const postReceipt = vi.fn();
    const { state } = buildState(dir, postReceipt);
    state.executionJournal.begin({ ticketId: 'rcpt-refused', proposalId: PROPOSAL.id, tool: PROPOSAL.tool, argsHash: 'x' });
    state.executionJournal.complete('rcpt-refused', 'failed', 'refused', 'Quote Q-0001 is at revision 2; this request is for revision 1.');

    const handler = checkPendingCommitmentsHandler(state, undefined);
    const r = await handler({ proposal_id: PROPOSAL.id });

    expect(r.isError).toBe(true);
    const text = (r.content as Array<{ text: string }>)[0].text;
    expect(text).toMatch(/answered with an error\. Whether the action ran is unknown\./);
    expect(text).toMatch(/Reason: Quote Q-0001 is at revision 2; this request is for revision 1\./);
  });

  it('a LATER check surfaces the AU4 "record changed" reason, not just that it changed', async () => {
    const postReceipt = vi.fn();
    const { state } = buildState(dir, postReceipt);
    state.executionJournal.begin({ ticketId: 'rcpt-changed', proposalId: PROPOSAL.id, tool: PROPOSAL.tool, argsHash: 'x' });
    state.executionJournal.complete('rcpt-changed', 'failed', 'changed', 'The record changed in deploy-github since it was requested.');

    const handler = checkPendingCommitmentsHandler(state, undefined);
    const r = await handler({ proposal_id: PROPOSAL.id });

    expect(r.isError).toBe(true);
    const text = (r.content as Array<{ text: string }>)[0].text;
    expect(text).toMatch(/was approved, but running it was refused — nothing was done\./);
    expect(text).toMatch(/Reason: The record changed in deploy-github since it was requested\./);
  });

  it('a changed ATTACHMENT does not blame the email connector: neutral first line, the fingerprint as Reason (Rehearsal A14)', async () => {
    const postReceipt = vi.fn();
    const { state } = buildState(dir, postReceipt);
    state.executionJournal.begin({ ticketId: 'rcpt-attach', proposalId: PROPOSAL.id, tool: PROPOSAL.tool, argsHash: 'x' });
    state.executionJournal.complete('rcpt-attach', 'failed', 'changed',
      'Refused: could not re-resolve attachment "REH-2026-1.pdf" (erp:invoice-pdf/REH-2026-1) at execution — the archived document does not match its stored fingerprint.');

    const r = await checkPendingCommitmentsHandler(state, undefined)({ proposal_id: PROPOSAL.id });
    const text = (r.content as Array<{ text: string }>)[0].text;
    expect(r.isError).toBe(true);
    expect(text).not.toMatch(/record changed in/);
    expect(text).toMatch(/was approved, but running it was refused — nothing was done\./);
    expect(text).toMatch(/Reason: Refused: could not re-resolve attachment "REH-2026-1\.pdf"/);
  });
});

// ─── 2026-10-12 fix: the Authority Server itself refuses the ticket ────────
//
// Live bug (demo gateway log): "Auto-exec proposal 4a0de6460d47: SP rejected
// receipt — Cumulative daily count (3) exceeds setup_daily_max=2", then a
// LATER check-pending-commitments(proposal_id) call said the proposal "was
// approved and has already been EXECUTED ... the gateway did not retain its
// output" — though nothing ran. The Authority Server side of this is fixed
// (it now answers `status: 'refused'` with a `refusal` field — see
// commitment-status.test.ts's REFUSED tests, which cover that primary path).
// These tests cover the OTHER half: this gateway's own catch block in
// commitments.ts, which (a) never says EXECUTED on the immediate response,
// and (b) journals the refusal locally (keyed by proposalId — no ticket was
// ever issued) so a LATER call stays correct even talking to an AS that has
// not yet deployed its own fix (still answers `status: 'executed'`).
describe('executeCommitted: the Authority Server refuses the ticket (bound exceeded after approval)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hap-as-refused-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('the immediate response names the refusal, says nothing ran, and never claims EXECUTED', async () => {
    const postReceipt = vi.fn().mockRejectedValue(
      new SPReceiptError('Cumulative daily count (3) exceeds setup_daily_max=2', 403, {
        approved: false,
        errors: [{ code: 'CUMULATIVE_LIMIT_EXCEEDED', message: 'Cumulative daily count (3) exceeds setup_daily_max=2' }],
      }),
    );
    const { state } = buildState(dir, postReceipt);
    const { im, callTool } = buildIntegrationManager();

    const r = await executeCommitted(PROPOSAL, state, im);

    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Authority Server refused its ticket/i);
    expect(r.text).toContain('Cumulative daily count (3) exceeds setup_daily_max=2');
    expect(r.text).toMatch(/nothing ran/i);
    expect(r.text).toMatch(/do not retry/i);
    expect(r.text).not.toMatch(/EXECUTED/);
    expect(callTool).not.toHaveBeenCalled();
  });

  it('journals the refusal locally, keyed by the proposal (no ticket was ever issued)', async () => {
    const postReceipt = vi.fn().mockRejectedValue(
      new SPReceiptError('Cumulative daily count (3) exceeds setup_daily_max=2', 403, {
        approved: false,
        errors: [{ code: 'CUMULATIVE_LIMIT_EXCEEDED', message: 'Cumulative daily count (3) exceeds setup_daily_max=2' }],
      }),
    );
    const { state } = buildState(dir, postReceipt);
    const { im } = buildIntegrationManager();

    await executeCommitted(PROPOSAL, state, im);

    const row = state.executionJournal.findByProposal(PROPOSAL.id);
    expect(row?.state).toBe('failed');
    expect(row?.outcome).toBe('as_refused');
    expect(row?.detail).toContain('CUMULATIVE_LIMIT_EXCEEDED');
    expect(row?.detail).toContain('Cumulative daily count (3) exceeds setup_daily_max=2');
  });

  it('a LATER check-pending-commitments(proposal_id) call — AS not yet fixed, still says executed — still never says EXECUTED', async () => {
    const postReceipt = vi.fn().mockRejectedValue(
      new SPReceiptError('Cumulative daily count (3) exceeds setup_daily_max=2', 403, {
        approved: false,
        errors: [{ code: 'CUMULATIVE_LIMIT_EXCEEDED', message: 'Cumulative daily count (3) exceeds setup_daily_max=2' }],
      }),
    );
    const { state } = buildState(dir, postReceipt);
    const { im } = buildIntegrationManager();
    await executeCommitted(PROPOSAL, state, im);

    // Simulate an AS that has NOT yet deployed the 2026-10-12 fix: it still
    // answers `status: 'executed'` for this proposal (the old, buggy
    // behaviour) — the local journal row from above is what keeps this
    // gateway honest regardless.
    (state.spClient.getProposalById as ReturnType<typeof vi.fn>).mockResolvedValue({ ...PROPOSAL, status: 'executed' });
    const handler = checkPendingCommitmentsHandler(state, im);
    const r = await handler({ proposal_id: PROPOSAL.id });

    expect(r.isError).toBe(true);
    const text = (r.content as Array<{ text: string }>)[0].text;
    expect(text).toMatch(/Authority Server refused its ticket/i);
    expect(text).not.toMatch(/EXECUTED/);
  });

  it('a retry of an already-refused proposal (PROPOSAL_REFUSED) is a terminal stop, not journaled as a fresh refusal', async () => {
    const postReceipt = vi.fn().mockRejectedValue(
      new SPReceiptError('This proposal was refused by the Authority Server and can never be executed. Submit a new proposal.', 409, {
        approved: false,
        errors: [{ code: 'PROPOSAL_REFUSED', message: 'This proposal was refused by the Authority Server and can never be executed. Submit a new proposal.' }],
      }),
    );
    const { state } = buildState(dir, postReceipt);
    const { im, callTool } = buildIntegrationManager();

    const r = await executeCommitted(PROPOSAL, state, im);

    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/refused this proposal's ticket earlier/i);
    expect(r.text).not.toMatch(/EXECUTED/);
    expect(callTool).not.toHaveBeenCalled();
    // PROPOSAL_REFUSED returns before the synthetic `as_refused:<id>` journal
    // write — that exists only for the generic "this call was just refused"
    // case. v0.8: the attempt's own `requested` row (written before the
    // ticket request, One execution per ticket rule 1) is closed: nothing ran.
    const row = state.executionJournal.findByProposal(PROPOSAL.id);
    expect(row?.ticketId).toBe('');
    expect(row?.state).toBe('failed');
    expect(row?.outcome).toBe('as_refused');
    expect(state.executionJournal.get(`as_refused:${PROPOSAL.id}`)).toBeUndefined();
  });

  it('PROPOSAL_REFUSED because a removal closed it meanwhile (approval from someone who left, AS 0.6.1): that line, never "a higher limit"', async () => {
    const postReceipt = vi.fn().mockRejectedValue(
      new SPReceiptError('This proposal was refused by the Authority Server and can never be executed. Submit a new proposal.', 409, {
        approved: false,
        errors: [{ code: 'PROPOSAL_REFUSED', message: 'This proposal was refused by the Authority Server and can never be executed. Submit a new proposal.' }],
      }),
    );
    const { state } = buildState(dir, postReceipt);
    const left = 'An approval on this action came from someone who is no longer in the team, so it no longer counts. Nothing ran.';
    (state.spClient.getProposalById as ReturnType<typeof vi.fn>).mockResolvedValue({ ...PROPOSAL, status: 'refused', refusal: { code: 'APPROVAL_REQUIRED', message: left, at: 1 } });
    const { im, callTool } = buildIntegrationManager();
    const r = await executeCommitted(PROPOSAL, state, im);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Tell the person that an approver left the team; they decide who approves it now.');
    expect(r.text).not.toMatch(/higher limit/);
    expect(callTool).not.toHaveBeenCalled();
  });
});
