/**
 * Follow-up review of the crash-window resume (re-check R2, #406): a failed ticket request without a refusal code, a
 * missing vault key during the sweep, a damaged kept-copy file. Same harness as crash-window-recovery.test.ts:
 *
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
import { mkdtempSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ExecutionJournal, hashToolArgs } from '../src/lib/execution-journal';
import { checkPendingCommitmentsHandler, executeCommitted, recoverInterruptedProposals, newRecoveryMemo, RESUME_MAX_AGE_SECONDS, RESUME_TRY_EVERY_MS } from '../src/tools/commitments';
import { readFileSync, writeFileSync } from 'node:fs';
import { SPClient, type SPProposal } from '../src/lib/sp-client';
import type { SharedState } from '../src/lib/shared-state';
import type { IntegrationManager, DiscoveredTool } from '../src/lib/integration-manager';
import { testReceiptKeypair, makeSignedReceipt } from './helpers/real-receipt';
import { ApprovedArgsStore } from '../src/lib/approved-args-store';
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
  failNext = 0;
  failBody: unknown = {};
  /** The next proposal read answers 403 too (a proxy in front of both). */
  failReadOnce = false;
  /** Device keys on (AS v0.6.2 `executeProposalAtomic` → `deleteEndedContent`): the proposal's content is deleted in the
   *  same step that issues the ticket. Only the content hash stays, so a replay still matches. */
  deleteContentOnTicket = false;
  /** Called after the proposal is marked executed and before the answer is sent; may kill the caller. */
  beforeAnswer: (() => Promise<void>) | null = null;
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
      if (this.failReadOnce) { this.failReadOnce = false; return json(403, {}); }
      const p = this.proposals.get(decodeURIComponent(m[1]));
      return p ? json(200, { proposal: p }) : json(404, { error: 'Proposal not found' });
    }
    if (req.method === 'POST' && url.pathname === '/api/as/ticket') {
      this.ticketRequests++;
      if (this.failNext) { const s = this.failNext; this.failNext = 0; return json(s, this.failBody); }
      const body = JSON.parse(raw) as Record<string, unknown>;
      const id = String(body.proposalId);
      const p = this.proposals.get(id);
      if (!p) return json(404, { approved: false, errors: [{ code: 'PROPOSAL_NOT_FOUND', message: 'not found' }] });
      const same = (a: Record<string, unknown>) =>
        a.action === body.action && a.actionType === body.actionType &&
        JSON.stringify(a.executionContext) === JSON.stringify(body.executionContext) &&
        a.proposalContentHash === body.proposalContentHash && a.contentHash === body.contentHash;
      if (p.status === 'executed') {
        const o = this.original.get(id);
        if (o && same(o.request)) return json(200, { approved: true, ticket: o.ticket, idempotent: true });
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


describe('review repro', () => {
  let dir: string; let as: ReviewAs;
  beforeEach(async () => { dir = mkdtempSync(join(tmpdir(), 'hap-rev-')); as = await new ReviewAs().listen(); as.proposals.set(PROPOSAL.id, { ...PROPOSAL }); });
  afterEach(async () => { await as.close(); rmSync(dir, { recursive: true, force: true }); });

  it('a 502 (no refusal code) on the ticket request of a committed proposal keeps the row; the retry runs it once', async () => {
    const gw = restartedGateway(as, dir);
    as.failNext = 502;
    const r1 = await executeCommitted(as.proposals.get(PROPOSAL.id)!, gw.state, gw.im);
    console.log('R1 first:', r1.text);
    console.log('R1 AS status after first:', as.proposals.get(PROPOSAL.id)!.status, 'rows:', JSON.stringify(gw.state.executionJournal.getAll().map(e => [e.ticketId, e.state, e.outcome])));
    const r2 = await executeCommitted(as.proposals.get(PROPOSAL.id)!, gw.state, gw.im);
    console.log('R1 second:', r2.text);
    // a 502 is not a refusal: the row stays, the retry gets the ticket and runs it once
    expect(gw.callTool).toHaveBeenCalledTimes(1);
    expect(as.original.size).toBe(1);
  }, 60_000);

  for (const [label, status, body, readBlocked] of [
    ['the Authority Server\'s own 500 (with a code, INTERNAL_ERROR)', 500, { errors: [{ code: 'INTERNAL_ERROR', message: 'Internal error' }] }, false],
    ['a proxy\'s bare 403', 403, {}, false],
    ['a proxy\'s bare 403 that blocks the proposal read too', 403, {}, true],
  ] as const) {
    it(`${label} leaves the proposal committed: nothing closed, the retry runs it once`, async () => {
      const gw = restartedGateway(as, dir);
      as.failNext = status; as.failBody = body; as.failReadOnce = readBlocked;
      await executeCommitted(as.proposals.get(PROPOSAL.id)!, gw.state, gw.im);
      expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)?.state).toBe('requested');
      await executeCommitted(as.proposals.get(PROPOSAL.id)!, gw.state, gw.im);
      expect(gw.callTool).toHaveBeenCalledTimes(1);
    }, 60_000);
  }

  it('a coded refusal that leaves the proposal committed (MANDATE_REVOKED) keeps its "Nothing ran" text and the row; a coded 401 does not get it', async () => {
    const gw = restartedGateway(as, dir);
    as.failNext = 403; as.failBody = { errors: [{ code: 'MANDATE_REVOKED', message: 'This mandate has been revoked.' }] };
    const r = await executeCommitted(as.proposals.get(PROPOSAL.id)!, gw.state, gw.im);
    expect(r.text).toMatch(/refused its ticket — This mandate has been revoked\. Nothing ran\./);
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)?.state).toBe('requested');
    as.failNext = 401; as.failBody = { errors: [{ code: 'SESSION_EXPIRED', message: 'Session expired' }] };
    const r2 = await executeCommitted(as.proposals.get(PROPOSAL.id)!, gw.state, gw.im);
    expect(r2.text).not.toMatch(/higher limit/);
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)?.state).toBe('requested');
  }, 60_000);

  it('the sweep spends no try while the store has no key; once the key arrives it runs once', async () => {
    const crash = await runAndCrash(as, dir); expect(crash.killed).toBe(true);
    const gw = restartedGateway(as, dir);
    const locked = new ApprovedArgsStore(dir); // no key yet
    (gw.state as unknown as { approvedArgs: ApprovedArgsStore }).approvedArgs = locked;
    const memo = newRecoveryMemo(); let t = 0; const logs: string[] = [];
    for (let i = 0; i < 6; i++) { await recoverInterruptedProposals(gw.state, (q) => executeCommitted(q, gw.state, gw.im), memo, l => logs.push(l), () => t); t += RESUME_TRY_EVERY_MS + 1; }
    console.log('R2 logs:', logs.filter(l => !l.includes('resuming.')).join(' | '), 'done:', [...memo.done]);
    locked.setVaultKey(VAULT_KEY);
    for (let i = 0; i < 3; i++) { await recoverInterruptedProposals(gw.state, (q) => executeCommitted(q, gw.state, gw.im), memo, l => logs.push(l), () => t); t += RESUME_TRY_EVERY_MS + 1; }
    // no try spent while the key is missing: once it is there, the sweep runs it once
    expect(gw.callTool).toHaveBeenCalledTimes(1);
    expect(gw.state.executionJournal.findByProposal(PROPOSAL.id)?.state).toBe('done');
  }, 60_000);

  it('after a damaged file, a new copy kept in the same process can be read', async () => {
    writeFileSync(join(dir, 'approved-args.enc.json'), '{not json');
    const s = new ApprovedArgsStore(dir); s.setVaultKey(VAULT_KEY);
    const ok = s.put({ proposalId: 'p9', tool: 't', toolArgs: { a: 1 } });
    console.log('R5 put:', ok, 'ready:', s.ready(), 'get:', JSON.stringify(s.get('p9', hashToolArgs({ a: 1 }))));
    const s2 = new ApprovedArgsStore(dir); s2.setVaultKey(VAULT_KEY);
    expect(ok).toBe(true);
    expect(s.ready()).toBe(true); // the file now holds what this process knows
    expect(s2.ready()).toBe(true);
  });
});
