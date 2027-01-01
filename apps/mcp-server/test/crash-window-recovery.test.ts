/**
 * Row 33 (gateway 1.0, G5): the crash window on the review path.
 *
 * The Authority Server marks a proposal `executed` when it issues the ticket. A gateway that dies after that and before
 * it writes its `intent` (or `not_run`) row leaves only a `requested` row. Before the fix a later by-id check said
 * "has already been EXECUTED" (nothing had run) and nothing ever ran it. Now the gateway asks for the ticket again, the
 * Authority Server gives back the original (its replay rule, modelled here as the real one in
 * suveren-authority-server apps/as/src/app/api/as/ticket/route.ts `alreadyExecutedResponse`), and it runs once.
 *
 * The crash is real: the review path runs in its own process, and the Authority Server kills that process after it
 * marked the proposal executed and before its answer leaves. The data folder is then read by a fresh process state.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ExecutionJournal, hashToolArgs } from '../src/lib/execution-journal';
import { checkPendingCommitmentsHandler, executeCommitted, installCommittedExecutor, recoverInterruptedProposals, newRecoveryMemo, RESUME_MAX_AGE_SECONDS, RESUME_TRY_EVERY_MS } from '../src/tools/commitments';
import { readFileSync, writeFileSync } from 'node:fs';
import { SPClient, type SPProposal } from '../src/lib/sp-client';
import type { SharedState } from '../src/lib/shared-state';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';
import { testReceiptKeypair, makeSignedReceipt } from './helpers/real-receipt';
import { ApprovedArgsStore } from '../src/lib/approved-args-store';
import { AS_VERSIONS_UNCONFIRMED } from '../src/lib/shared-state';
import { CommittedExecutor } from '../src/lib/committed-executor';
import { randomBytes } from 'node:crypto';

/** The vault key both processes (before and after the restart) unlock with. */
const VAULT_KEY = randomBytes(32);

const kp = testReceiptKeypair();

const PROPOSAL: SPProposal = {
  id: 'prop-crash-1',
  authorizationId: 'authz_1',
  profileId: 'test-deploy@1', // unregistered: no content binding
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

/** An Authority Server with the review path's real rules: committed → executed on the first ticket; afterwards the
 *  original ticket again for the same request, PROPOSAL_ALREADY_EXECUTED for any other. */
class ReviewAs {
  proposals = new Map<string, SPProposal>();
  original = new Map<string, { request: Record<string, unknown>; ticket: Record<string, unknown> }>();
  ticketRequests = 0;
  /** Device keys on (AS v0.6.2 `executeProposalAtomic` → `deleteEndedContent`): the proposal's content is deleted in the
   *  same step that issues the ticket. Only the content hash stays, so a replay still matches. */
  deleteContentOnTicket = false;
  /** Called after the proposal is marked executed and before the answer is sent; may kill the caller. */
  beforeAnswer: (() => Promise<void>) | null = null;
  /** The next ticket request loses a race (AS ticket route, `executeProposalAtomic` → `actualStatus: 'executed'`): 409
   *  PROPOSAL_ALREADY_EXECUTED, and nothing changes here (the other request got the ticket). */
  loseNextRace = false;
  /** While set, a replay of the original ticket waits for it; `onReplay` is called when such a request arrives. */
  holdReplay: Promise<void> | null = null;
  onReplay: (() => void) | null = null;
  url = '';
  private server!: Server;

  async listen(): Promise<this> {
    this.server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>(r => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    return this;
  }
  close(): Promise<void> { return new Promise(r => { this.server.closeAllConnections?.(); this.server.close(() => r()); }); }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await new Promise<string>(r => { let d = ''; req.on('data', c => (d += c)); req.on('end', () => r(d)); });
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (status: number, body: unknown): void => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    let m: RegExpExecArray | null;
    if (req.method === 'GET' && (m = /^\/api\/proposals\/([^/]+)$/.exec(url.pathname))) {
      const p = this.proposals.get(decodeURIComponent(m[1]));
      return p ? json(200, { proposal: p }) : json(404, { error: 'Proposal not found' });
    }
    if (req.method === 'POST' && url.pathname === '/api/as/ticket') {
      this.ticketRequests++;
      const body = JSON.parse(raw) as Record<string, unknown>;
      const id = String(body.proposalId);
      const p = this.proposals.get(id);
      if (!p) return json(404, { approved: false, errors: [{ code: 'PROPOSAL_NOT_FOUND', message: 'not found' }] });
      const same = (a: Record<string, unknown>) =>
        a.action === body.action && a.actionType === body.actionType &&
        JSON.stringify(a.executionContext) === JSON.stringify(body.executionContext) &&
        a.proposalContentHash === body.proposalContentHash && a.contentHash === body.contentHash;
      if (this.loseNextRace) {
        this.loseNextRace = false;
        return json(409, { approved: false, errors: [{ code: 'PROPOSAL_ALREADY_EXECUTED', message: 'This proposal has already been executed', field: 'proposalId' }] });
      }
      if (p.status === 'executed') {
        const o = this.original.get(id);
        if (o && same(o.request)) {
          this.onReplay?.();
          if (this.holdReplay) await this.holdReplay;
          return json(200, { approved: true, ticket: o.ticket, idempotent: true });
        }
        return json(409, { approved: false, errors: [{ code: 'PROPOSAL_ALREADY_EXECUTED', message: 'This proposal has already been executed', field: 'proposalId' }] });
      }
      if (p.status !== 'committed') return json(403, { approved: false, errors: [{ code: 'PROPOSAL_NOT_APPROVED', message: `Proposal is in state ${p.status}` }] });
      const ticket = makeSignedReceipt(kp, {
        id: `ticket-${this.original.size + 1}`,
        action: p.tool,
        actionType: p.executionContext.action_type,
        executionContext: p.executionContext,
        authorizationId: p.authorizationId,
        profileId: p.profileId,
        proposalId: p.id,
      });
      this.proposals.set(id, this.deleteContentOnTicket
        ? { ...p, status: 'executed', toolArgs: undefined, content: undefined } as unknown as SPProposal
        : { ...p, status: 'executed' });
      this.original.set(id, { request: body, ticket });
      if (this.beforeAnswer) {
        await this.beforeAnswer();
        res.destroy(); // the caller is gone: nothing to answer
        return;
      }
      return json(200, { approved: true, ticket });
    }
    return json(404, { error: 'not found' });
  }
}

/** Run the review path in its own process; the Authority Server kills it after it issued the ticket. */
async function runAndCrash(as: ReviewAs, dir: string): Promise<{ killed: boolean; out: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', join('test', 'helpers', 'crash-window-child.ts')], {
    cwd: resolve(__dirname, '..'),
    env: {
      ...process.env,
      CRASH_AS_URL: as.url, CRASH_DATA_DIR: dir, CRASH_PROPOSAL: JSON.stringify(PROPOSAL), CRASH_TOOL: JSON.stringify(TOOL),
      CRASH_AS_KEY: kp.publicKeyHex, CRASH_AS_ISSUER: kp.issuer,
      SUVEREN_DATA_DIR: dir, SUVEREN_DEVICE_KEYS: '', SUVEREN_INTERNAL_SECRET: '', CRASH_VAULT_KEY: VAULT_KEY.toString('hex'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout!.on('data', c => { out += c; });
  child.stderr!.on('data', c => { out += c; });
  const exited = new Promise<NodeJS.Signals | null>(r => child.on('exit', (_code, signal) => r(signal)));
  as.beforeAnswer = async () => { child.kill('SIGKILL'); await exited; };
  const signal = await exited;
  as.beforeAnswer = null;
  return { killed: signal === 'SIGKILL', out };
}

/** The gateway after its restart: a fresh state over the same data folder. */
function restartedGateway(as: ReviewAs, dir: string) {
  const sp = new SPClient(as.url, { maxAttempts: 1, delaysMs: [0] });
  sp.setSessionCookie('Bearer after-restart');
  const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'dispatched' }] });
  const im = { getAllTools: () => [TOOL], callTool } as unknown as IntegrationManager;
  const approvedArgs = new ApprovedArgsStore(dir);
  approvedArgs.setVaultKey(VAULT_KEY);
  const state = {
    spClient: sp,
    approvedArgs,
    cache: { getAllAuthorizations: () => [], getPublicKey: async () => kp.publicKeyHex, getTrustedIssuer: async () => kp.issuer },
    proposalSubmissions: {
      get: (id: string) => (id === PROPOSAL.id ? {
        proposalId: PROPOSAL.id, tool: PROPOSAL.tool, toolArgsHash: hashToolArgs(PROPOSAL.toolArgs),
        executionContextHash: hashToolArgs(PROPOSAL.executionContext), authorizationId: PROPOSAL.authorizationId,
        profileId: PROPOSAL.profileId, submittedAt: Math.floor(Date.now() / 1000),
      } : undefined),
      record: vi.fn(),
    },
    executionLog: { record: vi.fn() },
    executionJournal: new ExecutionJournal(dir),
    archiveReceipt: vi.fn().mockResolvedValue(undefined),
  } as unknown as SharedState;
  return { state, im, callTool };
}

const textOf = (r: { content: Array<{ type: string; text?: string }> }) => (r.content[0] as { text: string }).text;

/** E5 B (text round addendum 2, approved 2026-12-30): stopped before running, too old or no kept copy. */
const E5_STOPPED = `Proposal ${PROPOSAL.id} was approved and its ticket was issued, but this gateway stopped before running it — nothing ran. That ticket still counts against the mandate's limits. A new attempt needs a new request and approval, and counts again.`;

describe('the crash window: the gateway dies after the ticket was issued and before it wrote its next row', () => {
  let dir: string;
  let as: ReviewAs;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hap-crash-window-'));
    as = await new ReviewAs().listen();
    as.proposals.set(PROPOSAL.id, { ...PROPOSAL });
  });
  afterEach(async () => { await as.close(); rmSync(dir, { recursive: true, force: true }); });

  it('a later by-id check runs it once under the original ticket, and never says "executed" for an action that did not run', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    // what the crash left: the Authority Server says executed, the journal only "requested"
    expect(as.proposals.get(PROPOSAL.id)!.status).toBe('executed');
    expect(new ExecutionJournal(dir).findByProposal(PROPOSAL.id)).toMatchObject({ state: 'requested', ticketId: '' });

    const gw = restartedGateway(as, dir);
    const first = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(textOf(first)).not.toMatch(/has already been EXECUTED/);
    expect(first.isError, textOf(first)).toBeUndefined();
    expect(textOf(first)).toMatch(/committed and executed/);
    expect(gw.callTool).toHaveBeenCalledTimes(1);
    expect(as.ticketRequests).toBe(2); // the original, then the replay
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)).toMatchObject({ state: 'done', ticketId: 'ticket-1' });

    // asked again: it ran once, and it stays that way
    const second = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(second.isError).toBeUndefined();
    expect(gw.callTool).toHaveBeenCalledTimes(1);
    expect(as.ticketRequests).toBe(2);
  }, 60_000);

  it('the poll tick after the restart runs it once, without anyone asking', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    const gw = restartedGateway(as, dir);
    const run = (p: SPProposal) => executeCommitted(p, gw.state, gw.im);
    const memo = newRecoveryMemo();
    await recoverInterruptedProposals(gw.state, run, memo);
    expect(gw.callTool).toHaveBeenCalledTimes(1);
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)?.state).toBe('done');
    // the next tick does not ask again
    await recoverInterruptedProposals(gw.state, run, memo);
    expect(gw.callTool).toHaveBeenCalledTimes(1);
    expect(as.ticketRequests).toBe(2);
  }, 60_000);

  it('the connector is not running yet after the restart: no ticket is asked and nothing is closed; once it runs, the next tick runs it once', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    const gw = restartedGateway(as, dir);
    let up = false;
    const im = { getAllTools: () => (up ? [TOOL] : []), callTool: gw.callTool } as unknown as IntegrationManager;
    const run = (p: SPProposal) => executeCommitted(p, gw.state, im);
    const memo = newRecoveryMemo();
    await recoverInterruptedProposals(gw.state, run, memo);
    expect(as.ticketRequests).toBe(1); // only the original
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)?.state).toBe('requested');
    const asked = await checkPendingCommitmentsHandler(gw.state, im)({ proposal_id: PROPOSAL.id });
    expect(textOf(asked)).toBe(`Proposal ${PROPOSAL.id} was approved and will run as soon as its connector is running. Do not call the tool again.`);
    expect(textOf(asked)).not.toMatch(/EXECUTED/);
    up = true;
    await recoverInterruptedProposals(gw.state, run, memo); // within the minute: not tried again yet
    expect(gw.callTool).not.toHaveBeenCalled();
    await recoverInterruptedProposals(gw.state, run, memo, () => {}, () => Date.now() + RESUME_TRY_EVERY_MS);
    expect(gw.callTool).toHaveBeenCalledTimes(1);
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)?.state).toBe('done');
  }, 60_000);

  it('the Authority Server\'s versions are not confirmed (B1): the sweep asks nothing and spends no try; once confirmed, it runs once', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    const gw = restartedGateway(as, dir);
    let refusal: string | null = 'versions not confirmed';
    Object.defineProperty(gw.state, 'asVersionRefusal', { get: () => refusal });
    Object.defineProperty(gw.state, 'asVersions', { value: { ensure: async () => {} } });
    const run = (p: SPProposal) => executeCommitted(p, gw.state, gw.im);
    const memo = newRecoveryMemo();
    const t0 = Date.now();
    // longer than RESUME_TRIES minutes without confirmed versions
    const lines: string[] = [];
    for (let i = 0; i < 8; i++) {
      await recoverInterruptedProposals(gw.state, run, memo, l => lines.push(l), () => t0 + i * RESUME_TRY_EVERY_MS);
      // still once a minute while held: a second sweep within the minute does not try again
      await recoverInterruptedProposals(gw.state, run, memo, l => lines.push(l), () => t0 + i * RESUME_TRY_EVERY_MS + 5_000);
    }
    expect(lines.filter(l => /resuming\.$/.test(l))).toHaveLength(8);
    expect(as.ticketRequests).toBe(1); // only the original
    expect(gw.callTool).not.toHaveBeenCalled();
    expect(memo.done.has(PROPOSAL.id)).toBe(false);
    refusal = null;
    await recoverInterruptedProposals(gw.state, run, memo, () => {}, () => t0 + 8 * RESUME_TRY_EVERY_MS);
    expect(gw.callTool).toHaveBeenCalledTimes(1);
    expect(as.ticketRequests).toBe(2); // the original, then the replay
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)?.state).toBe('done');
  }, 60_000);

  it('a ticket request from longer ago than the resume limit is not run by itself: the person is told nothing ran', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    const file = join(dir, 'execution-journal.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    j.entries[0].startedAt -= RESUME_MAX_AGE_SECONDS + 60;
    writeFileSync(file, JSON.stringify(j));
    const gw = restartedGateway(as, dir);
    await recoverInterruptedProposals(gw.state, (p) => executeCommitted(p, gw.state, gw.im), newRecoveryMemo());
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(gw.callTool).not.toHaveBeenCalled();
    expect(as.ticketRequests).toBe(1);
    // E5 B (text round addendum 2, approved 2026-12-30): the sweep closed the row first; the check reads the one sentence.
    expect(textOf(r)).toBe(E5_STOPPED);
    // closed as not run (re-check R2 F2): the Tickets page reads "not run", not the action's label alone
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)).toMatchObject({ state: 'failed', outcome: 'not_run', detail: 'stopped-before-run' });
  }, 60_000);

  it('a row older than the resume limit whose proposal is still committed (the first ticket request never arrived) is left to the normal loop, which runs it once (review of #410, F1)', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    // As if the first ticket request had failed in transit: the Authority Server never issued, the proposal waits.
    const p = as.proposals.get(PROPOSAL.id)!;
    p.status = 'committed';
    as.original.delete(PROPOSAL.id);
    const file = join(dir, 'execution-journal.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    j.entries[0].startedAt -= RESUME_MAX_AGE_SECONDS + 60;
    writeFileSync(file, JSON.stringify(j));
    const gw = restartedGateway(as, dir);
    await recoverInterruptedProposals(gw.state, (q) => executeCommitted(q, gw.state, gw.im), newRecoveryMemo());
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)?.state).toBe('requested'); // not closed
    const r = await executeCommitted(as.proposals.get(PROPOSAL.id)!, gw.state, gw.im);
    expect(gw.callTool, JSON.stringify(r)).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('a check by id before any sweep, on a row older than the resume limit: E5 (replacing the "too old" sentence of item 29.1), and the row is closed as not run', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    const file = join(dir, 'execution-journal.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    j.entries[0].startedAt -= RESUME_MAX_AGE_SECONDS + 60;
    writeFileSync(file, JSON.stringify(j));
    const gw = restartedGateway(as, dir);
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(gw.callTool).not.toHaveBeenCalled();
    expect(as.ticketRequests).toBe(1);
    expect(textOf(r)).toBe(E5_STOPPED);
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)).toMatchObject({ state: 'failed', outcome: 'not_run', detail: 'stopped-before-run' });
  }, 60_000);

  it('the Authority Server will not replay (a different request): nothing runs, and the answer says the ticket was issued and nothing ran', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    as.original.get(PROPOSAL.id)!.request.action = 'something-else'; // the replay rule no longer matches
    const gw = restartedGateway(as, dir);
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(gw.callTool).not.toHaveBeenCalled();
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/nothing ran/);
    expect(textOf(r)).not.toMatch(/already been executed|EXECUTED/);
    // final: closed as not run
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)).toMatchObject({ state: 'failed', outcome: 'not_run' });
  }, 60_000);
});

describe('review of #410, the lows: a row is closed as not run only when nothing else can still run it', () => {
  let dir: string;
  let as: ReviewAs;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hap-crash-window-'));
    as = await new ReviewAs().listen();
    as.proposals.set(PROPOSAL.id, { ...PROPOSAL });
  });
  afterEach(async () => { await as.close(); rmSync(dir, { recursive: true, force: true }); });

  it('low 1: two processes ask at once; the one that loses (PROPOSAL_ALREADY_EXECUTED on a row it just wrote) leaves the row, so the other one runs it', async () => {
    const loser = restartedGateway(as, dir);
    as.loseNextRace = true;
    const lost = await executeCommitted(as.proposals.get(PROPOSAL.id)!, loser.state, loser.im);
    expect(lost.isError).toBe(true);
    expect(loser.callTool).not.toHaveBeenCalled();
    expect(new ExecutionJournal(dir).findByProposal(PROPOSAL.id)?.state).toBe('requested'); // not closed
    // the other process (its ticket answer arrives now): it runs the approved action once
    const winner = restartedGateway(as, dir);
    const won = await executeCommitted(as.proposals.get(PROPOSAL.id)!, winner.state, winner.im);
    expect(winner.callTool, JSON.stringify(won)).toHaveBeenCalledTimes(1);
    expect(new ExecutionJournal(dir).findByProposal(PROPOSAL.id)?.state).toBe('done');
  }, 60_000);

  it('low 1: an earlier row whose writer still runs (another process) is left open on PROPOSAL_ALREADY_EXECUTED; one whose writer is gone is closed (the case above)', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    as.original.get(PROPOSAL.id)!.request.action = 'something-else'; // no replay: PROPOSAL_ALREADY_EXECUTED
    const file = join(dir, 'execution-journal.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    j.entries[0].pid = process.ppid; // a running process that is not this one
    writeFileSync(file, JSON.stringify(j));
    const gw = restartedGateway(as, dir);
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(gw.callTool).not.toHaveBeenCalled();
    expect(textOf(r)).toMatch(/nothing ran/);
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)?.state).toBe('requested');
  }, 60_000);

  it('review L1: after a reboot the row\'s old pid belongs to another program; the row is older than this process, so PROPOSAL_ALREADY_EXECUTED on the resume closes it', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    as.original.get(PROPOSAL.id)!.request.action = 'something-else'; // no replay: PROPOSAL_ALREADY_EXECUTED
    const file = join(dir, 'execution-journal.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    j.entries[0].pid = process.ppid; // the old pid, reused by a running program
    j.entries[0].startedAt = Math.floor(Date.now() / 1000 - process.uptime()) - 3600; // before this process started (still under 24 h)
    writeFileSync(file, JSON.stringify(j));
    const gw = restartedGateway(as, dir);
    await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(gw.callTool).not.toHaveBeenCalled();
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)).toMatchObject({ state: 'failed', outcome: 'not_run', detail: 'stopped-before-run' });
  }, 60_000);

  it('low 1: the same race after a stop whose first ticket request never arrived (an old row, its process gone, the proposal still committed): the row stays for the winner', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    as.proposals.get(PROPOSAL.id)!.status = 'committed'; // the first request never arrived
    as.original.delete(PROPOSAL.id);
    const loser = restartedGateway(as, dir);
    as.loseNextRace = true;
    await executeCommitted(as.proposals.get(PROPOSAL.id)!, loser.state, loser.im);
    expect(new ExecutionJournal(dir).findByProposal(PROPOSAL.id)?.state).toBe('requested');
    const winner = restartedGateway(as, dir);
    const won = await executeCommitted(as.proposals.get(PROPOSAL.id)!, winner.state, winner.im);
    expect(winner.callTool, JSON.stringify(won)).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('low 3: a resume in flight when its row turns 24 h old runs to the end; the sweep does not close the row under it', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    const gw = restartedGateway(as, dir);
    const executor = new CommittedExecutor<SPProposal>((p) => executeCommitted(p, gw.state, gw.im));
    let release!: () => void;
    as.holdReplay = new Promise<void>((r) => { release = r; });
    const arrived = new Promise<void>((r) => { as.onReplay = r; });
    const resume = executor.execute(as.proposals.get(PROPOSAL.id)!);
    await arrived; // the resume has asked for its ticket again
    const file = join(dir, 'execution-journal.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    j.entries[0].startedAt -= RESUME_MAX_AGE_SECONDS + 60; // the row turns too old meanwhile
    writeFileSync(file, JSON.stringify(j));
    const sweep = recoverInterruptedProposals(gw.state, (p) => executor.execute(p), newRecoveryMemo(), () => {});
    await Promise.race([sweep, new Promise((r) => setTimeout(r, 500))]);
    release();
    const [r] = await Promise.all([resume, sweep]);
    expect(gw.callTool, JSON.stringify(r)).toHaveBeenCalledTimes(1);
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)?.state).toBe('done');
  }, 60_000);
});

describe('recovery runs only what this gateway asked a ticket for and never started', () => {
  let dir: string;
  let as: ReviewAs;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hap-crash-window-'));
    as = await new ReviewAs().listen();
  });
  afterEach(async () => { await as.close(); rmSync(dir, { recursive: true, force: true }); });

  it('executed with no local row at all: nothing runs (a replay that is not ours)', async () => {
    as.proposals.set(PROPOSAL.id, { ...PROPOSAL, status: 'executed' });
    const gw = restartedGateway(as, dir);
    const r = await executeCommitted({ ...PROPOSAL, status: 'executed' }, gw.state, gw.im);
    expect(gw.callTool).not.toHaveBeenCalled();
    expect(as.ticketRequests).toBe(0);
    expect(r.text).not.toMatch(/committed and executed/);
  });

  it('the poll tick leaves a requested row alone while its proposal is committed, refused or gone', async () => {
    const gw = restartedGateway(as, dir);
    for (const [id, status] of [['p-committed', 'committed'], ['p-refused', 'refused'], ['p-gone', null]] as const) {
      gw.state.executionJournal.requested({ requestKey: id, proposalId: id, tool: PROPOSAL.tool, argsHash: 'x' });
      if (status) as.proposals.set(id, { ...PROPOSAL, id, status });
    }
    const run = vi.fn();
    await recoverInterruptedProposals(gw.state, run, newRecoveryMemo());
    expect(run).not.toHaveBeenCalled();
    expect(as.ticketRequests).toBe(0);
  });
});

describe('re-check R2 F1: an Authority Server that deletes the content when it issues the ticket (device keys on)', () => {
  let dir: string;
  let as: ReviewAs;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hap-crash-window-'));
    as = await new ReviewAs().listen();
    as.deleteContentOnTicket = true;
    as.proposals.set(PROPOSAL.id, { ...PROPOSAL });
  });
  afterEach(async () => { await as.close(); rmSync(dir, { recursive: true, force: true }); });

  it('the resume runs it once from the gateway\'s own sealed copy, and the copy is gone once it started', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    expect(as.proposals.get(PROPOSAL.id)!.toolArgs).toBeUndefined(); // what the real server leaves
    // the copy is sealed: the arguments are not readable on the disk
    const sealed = readFileSync(join(dir, 'approved-args.enc.json'), 'utf8');
    expect(sealed).not.toContain('o/r'); // hex never holds a slash; a short word like 'abc' can occur in hex by chance
    const gw = restartedGateway(as, dir);
    const run = (p: SPProposal) => executeCommitted(p, gw.state, gw.im);
    await recoverInterruptedProposals(gw.state, run, newRecoveryMemo());
    expect(gw.callTool).toHaveBeenCalledTimes(1);
    expect(gw.callTool.mock.calls[0][2]).toMatchObject({ repo: 'o/r', commit: 'abc' });
    expect(as.ticketRequests).toBe(2); // the original, then the replay
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)).toMatchObject({ state: 'done', ticketId: 'ticket-1' });
    expect((gw.state as unknown as { approvedArgs: ApprovedArgsStore }).approvedArgs.size).toBe(0);
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(textOf(r)).not.toMatch(/neither tool_args nor content/);
  }, 60_000);

  it('a row set back to "requested" by hand after it started finds no copy: nothing runs again, and the row is closed as not run', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    const gw = restartedGateway(as, dir);
    await recoverInterruptedProposals(gw.state, (p) => executeCommitted(p, gw.state, gw.im), newRecoveryMemo());
    expect(gw.callTool).toHaveBeenCalledTimes(1);
    // the edit (R2 case 4a): done → requested
    const file = join(dir, 'execution-journal.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    j.entries[0].state = 'requested';
    writeFileSync(file, JSON.stringify(j));
    const again = restartedGateway(as, dir);
    await recoverInterruptedProposals(again.state, (p) => executeCommitted(p, again.state, again.im), newRecoveryMemo());
    expect(again.callTool).not.toHaveBeenCalled();
    expect(as.ticketRequests).toBe(2);
    expect(again.state.executionJournal.findByProposal(PROPOSAL.id)).toMatchObject({ state: 'failed', outcome: 'not_run' });
  }, 60_000);

  it('no copy at all (kept by an older gateway, or the vault key was not there): nothing runs, the row is closed, the AI hears nothing ran', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    rmSync(join(dir, 'approved-args.enc.json'));
    const gw = restartedGateway(as, dir);
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(gw.callTool).not.toHaveBeenCalled();
    expect(as.ticketRequests).toBe(1);
    // E5 B (text round addendum 2, approved 2026-12-30): the same sentence as "too old"
    expect(textOf(r)).toBe(E5_STOPPED);
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)).toMatchObject({ state: 'failed', outcome: 'not_run' });
    // asked again: the same sentence, never the team-list cause of the other not-run row
    const again = textOf(await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id }));
    expect(again).toBe(E5_STOPPED);
    expect(again).not.toMatch(/member list/);
    // and the sweep does not try it again
    const run = vi.fn();
    await recoverInterruptedProposals(gw.state, run, newRecoveryMemo());
    expect(run).not.toHaveBeenCalled();
  }, 60_000);
});

describe('text round addendum 2 (approved 2026-12-30): what the AI is told about an approved action after a stop', () => {
  let dir: string;
  let as: ReviewAs;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hap-crash-window-'));
    as = await new ReviewAs().listen();
    as.proposals.set(PROPOSAL.id, { ...PROPOSAL });
  });
  afterEach(async () => { await as.close(); rmSync(dir, { recursive: true, force: true }); });

  it('R2a A: the kept copy cannot be read until the gateway is unlocked', async () => {
    as.deleteContentOnTicket = true;
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    const gw = restartedGateway(as, dir);
    (gw.state as unknown as { approvedArgs: ApprovedArgsStore }).approvedArgs = new ApprovedArgsStore(dir); // no vault key yet
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(textOf(r)).toBe(`Proposal ${PROPOSAL.id} was approved and has not run yet: this gateway cannot read its kept copy until it is unlocked. It runs by itself then. Do not call the tool again.`);
    expect(gw.callTool).not.toHaveBeenCalled();
  }, 60_000);

  it('E3 A: an interrupted action whose ticket was issued waits for the version check; a new one keeps item 27', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    const gw = restartedGateway(as, dir);
    Object.defineProperty(gw.state, 'asVersionRefusal', { get: () => AS_VERSIONS_UNCONFIRMED });
    Object.defineProperty(gw.state, 'asVersions', { value: { ensure: async () => {} } });
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(textOf(r)).toBe(`Proposal ${PROPOSAL.id} was approved and is waiting to run: the gateway is still checking that its Authority Server fits it. It runs by itself once that is done. Do not call the tool again.`);
    expect(textOf(r)).not.toMatch(/No ticket was requested/);
    expect(as.ticketRequests).toBe(1);
    // a new approved request (no ticket yet): item 27's sentence stands
    const fresh = await executeCommitted({ ...PROPOSAL, id: 'prop-new' }, gw.state, gw.im);
    expect(fresh.text).toBe(`Proposal prop-new is approved but has not run: ${AS_VERSIONS_UNCONFIRMED}`);
  }, 60_000);

  it('E2 A: it started and the gateway stopped before it learned the result', async () => {
    as.proposals.set(PROPOSAL.id, { ...PROPOSAL, status: 'executed' });
    const gw = restartedGateway(as, dir);
    const j = gw.state.executionJournal;
    j.requested({ requestKey: PROPOSAL.id, proposalId: PROPOSAL.id, tool: PROPOSAL.tool, argsHash: hashToolArgs(PROPOSAL.toolArgs) });
    expect(j.begin({ ticketId: 'ticket-1', requestKey: PROPOSAL.id, proposalId: PROPOSAL.id, tool: PROPOSAL.tool, argsHash: hashToolArgs(PROPOSAL.toolArgs) }).ok).toBe(true);
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(textOf(r)).toBe(`Proposal ${PROPOSAL.id} was approved and started, but this gateway stopped before it learned the result, so it is not known whether it happened. Do not call the tool again. Check with a read in deploy-github whether it happened, then tell the person.`);
    expect(gw.callTool).not.toHaveBeenCalled();
  });

  it('E1 A: neither the arguments nor the sealed content are there', async () => {
    const gone = { ...PROPOSAL, toolArgs: undefined, content: undefined } as unknown as SPProposal;
    as.proposals.set(PROPOSAL.id, gone);
    const gw = restartedGateway(as, dir);
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(textOf(r)).toBe(`Proposal ${PROPOSAL.id} was approved, but this gateway cannot read what was approved any more. Nothing ran. Tell the person; a new attempt needs a new request and approval.`);
    expect(r.isError).toBe(true);
    expect(gw.callTool).not.toHaveBeenCalled();
    expect(as.ticketRequests).toBe(0);
  });

  it('E4 A: the record of what ran cannot be read; its path never reaches the AI', async () => {
    writeFileSync(join(dir, 'execution-journal.json'), '{ not json');
    const gw = restartedGateway(as, dir);
    const E4 = `Proposal ${PROPOSAL.id} was not run: this gateway cannot read its own record of what ran, so it runs nothing until that is fixed. Tell the person to restart the gateway. If this message comes back, tell them nothing was run.`;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // a committed proposal: the journal is read when its ticket is asked for
      const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
      expect(textOf(r)).toBe(E4);
      expect(textOf(r)).not.toContain(dir);
      // an executed one: whether it ran is not known, so not E4 ("was not run"); the generic line, without the path
      as.proposals.set(PROPOSAL.id, { ...PROPOSAL, status: 'executed' });
      const again = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
      expect(textOf(again)).toBe('Failed to check commitments: execution journal is unreadable; refusing to execute until it is inspected');
      // run directly: the path-free error goes on, never E4
      await expect(executeCommitted({ ...PROPOSAL, status: 'executed' }, gw.state, gw.im)).rejects.toThrow(/^execution journal is unreadable; refusing to execute until it is inspected$/);
      // the list: no path either
      const list = await checkPendingCommitmentsHandler(gw.state, gw.im)({});
      expect(textOf(list)).not.toContain(dir);
      expect(gw.callTool).not.toHaveBeenCalled();
      expect(as.ticketRequests).toBe(0);
      // the path stays in the gateway's own log
      expect(errors.mock.calls.some(c => String(c[0]).includes(dir))).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });

  it('review H1: a check while the action runs in this process waits for its result, never "the gateway stopped"', async () => {
    const gw = restartedGateway(as, dir);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    gw.callTool.mockImplementation(async () => { await gate; return { content: [{ type: 'text', text: 'dispatched' }] }; });
    const running = executeCommitted(PROPOSAL, gw.state, gw.im);
    for (let i = 0; i < 200 && gw.callTool.mock.calls.length === 0; i++) await new Promise(r => setTimeout(r, 10));
    expect(gw.callTool).toHaveBeenCalledTimes(1);
    expect(as.proposals.get(PROPOSAL.id)!.status).toBe('executed'); // what the AS says while it runs
    const asked = checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    // the check has its answer from the AS (executed) well before the tool returns
    setTimeout(release, 500);
    const [r, first] = await Promise.all([asked, running]);
    expect(textOf(r)).not.toMatch(/stopped before it learned the result/);
    expect(textOf(r)).toBe(first.text);
    expect(textOf(r)).toMatch(/committed and executed/);
    expect(gw.callTool).toHaveBeenCalledTimes(1);
  });

  it('review M2: E3 is not given for an interrupted action that will not run (too old, or no kept copy)', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    rmSync(join(dir, 'approved-args.enc.json')); // no kept copy
    const gw = restartedGateway(as, dir);
    Object.defineProperty(gw.state, 'asVersionRefusal', { get: () => AS_VERSIONS_UNCONFIRMED });
    Object.defineProperty(gw.state, 'asVersions', { value: { ensure: async () => {} } });
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(textOf(r)).toBe(E5_STOPPED);
    expect(as.ticketRequests).toBe(1);
    expect(gw.callTool).not.toHaveBeenCalled();
  }, 60_000);

  it('review M2: too old, while the versions are being checked: nothing ran, not "it runs by itself"', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    const file = join(dir, 'execution-journal.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    j.entries[0].startedAt -= RESUME_MAX_AGE_SECONDS + 60;
    writeFileSync(file, JSON.stringify(j));
    const gw = restartedGateway(as, dir);
    Object.defineProperty(gw.state, 'asVersionRefusal', { get: () => AS_VERSIONS_UNCONFIRMED });
    Object.defineProperty(gw.state, 'asVersions', { value: { ensure: async () => {} } });
    const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
    expect(textOf(r)).toBe(E5_STOPPED);
    expect(as.ticketRequests).toBe(1);
  }, 60_000);

  it('review L3: a journal saved by a newer gateway: the AI is told the file\'s name, never its path (the path is in the log)', async () => {
    writeFileSync(join(dir, 'execution-journal.json'), JSON.stringify({ version: 99, entries: [] }));
    const gw = restartedGateway(as, dir);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
      expect(textOf(r)).not.toContain(dir);
      expect(textOf(r)).toContain('execution-journal.json was saved by a newer version of the Suveren gateway');
      as.proposals.set(PROPOSAL.id, { ...PROPOSAL, status: 'executed' });
      const again = await checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
      expect(textOf(again)).not.toContain(dir);
      expect(textOf(again)).toContain('Failed to check commitments: execution-journal.json was saved by a newer version');
      expect(gw.callTool).not.toHaveBeenCalled();
      expect(errors.mock.calls.some(c => String(c[0]).includes(dir))).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });

  it('re-review L-e: no kept copy and the connector is not running yet: nothing ran, never "will run as soon as its connector is running"', async () => {
    const crash = await runAndCrash(as, dir);
    expect(crash.killed, crash.out).toBe(true);
    rmSync(join(dir, 'approved-args.enc.json'));
    const gw = restartedGateway(as, dir);
    const down = { getAllTools: () => [], callTool: gw.callTool } as unknown as IntegrationManager;
    const r = await checkPendingCommitmentsHandler(gw.state, down)({ proposal_id: PROPOSAL.id });
    expect(textOf(r)).toBe(E5_STOPPED);
    expect(as.ticketRequests).toBe(1);
  }, 60_000);

  it('re-review L-a: with the installed executor running it, a check waits for its result, never "the gateway stopped"', async () => {
    const gw = restartedGateway(as, dir);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let started = false;
    // The installed executor runs it (the production wiring); executeCommitted itself is not involved.
    const executor = new CommittedExecutor<SPProposal>(async () => { started = true; await gate; return { text: 'the real result' }; });
    installCommittedExecutor(executor);
    try {
      void executor.execute({ ...PROPOSAL });
      for (let i = 0; i < 200 && !started; i++) await new Promise(r => setTimeout(r, 5));
      // what the server and the journal say while it runs: executed, and only "started"
      as.proposals.set(PROPOSAL.id, { ...PROPOSAL, status: 'executed' });
      const j = gw.state.executionJournal;
      j.requested({ requestKey: PROPOSAL.id, proposalId: PROPOSAL.id, tool: PROPOSAL.tool, argsHash: hashToolArgs(PROPOSAL.toolArgs) });
      j.begin({ ticketId: 'ticket-1', requestKey: PROPOSAL.id, proposalId: PROPOSAL.id, tool: PROPOSAL.tool, argsHash: hashToolArgs(PROPOSAL.toolArgs) });
      const asked = checkPendingCommitmentsHandler(gw.state, gw.im)({ proposal_id: PROPOSAL.id });
      setTimeout(release, 300);
      expect(textOf(await asked)).toBe('the real result');
    } finally {
      release();
      installCommittedExecutor(null as unknown as CommittedExecutor<SPProposal>);
    }
  });
});
