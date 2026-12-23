/**
 * POST /internal/mandate — the MCP server asking the control plane to check or
 * create a mandate for the signed-in person (simulation setup S8,
 * `setup__create_mandate`). Body: `{ dryRun: boolean, request: MandateRequest }`.
 *
 * - dryRun: validate only (rights, profile, limits, scope, mode, duration, intent);
 *   with `request.rightsOnly` only the rights (team authority gate) — the 422 then carries
 *   a `code` (`profile_not_enabled` / `not_a_grantor`) so the gateway can name the next step
 *   — the tool calls this BEFORE a proposal exists, so a person is never asked to
 *   approve a mandate that could not be created;
 * - otherwise: create it, exactly as the sign page does (lib/mandate-ceremony.ts).
 *   Only ever called by the MCP server's committed executor, i.e. after a person
 *   approved the proposal, under a ticket.
 *
 * Authenticated by the shared internal secret (like /internal/event); the session
 * used towards the Authority Server is the control plane's own — the person's.
 * Refusals come back as 422 { error, message } so the tool can show the reason.
 */
import { Router } from 'express';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { getToolRequestContext } from '../lib/mcp-bridge';
import { planMandate, createMandate, checkMandateRight, planMandateChange, changeMandate, giveOnPhone, changeOnPhone, proposalGiveState, dropWaitingIfProposalEnded, MandateRefused, type CeremonyDeps, type MandateChangeRequest, type MandateRequest } from '../lib/mandate-ceremony';
import { eventBus } from '../lib/event-bus';
import { approvalFactsFor, approvalGate } from '../lib/approval-facts';
import { verifyCommitted, CommittedRefused, type CommittedDeps } from '../lib/committed-mandate';

/** The workspace the Setup tools' mandates go to (the same name builtins/setup.ts declares; keep the two in step). */
const DELEGATION_PROFILE = 'delegation';

/** The request the Setup tool builds from the arguments a person approved (mirror of builtins/setup.ts `mandateRequest` and `changesFrom`). */
function createRequestFrom(args: Record<string, unknown>): MandateRequest {
  return {
    workspaceOf: DELEGATION_PROFILE, profile: args.profile, limits: args.limits, scope: args.scope, intent: args.intent, mode: args.mode,
    durationHours: args.duration_hours, title: args.title,
  } as MandateRequest;
}
function changeRequestFrom(args: Record<string, unknown>, old: unknown): { change: MandateChangeRequest } {
  return { change: {
    old: old as MandateChangeRequest['old'],
    changes: {
      limits: args.limits as Record<string, unknown> | undefined, scope: args.scope as Record<string, unknown> | undefined,
      mode: typeof args.mode === 'string' ? args.mode : undefined, durationHours: typeof args.duration_hours === 'number' ? args.duration_hours : undefined,
      intent: typeof args.intent === 'string' ? args.intent : undefined,
    },
    sealedDiff: args.change as MandateChangeRequest['sealedDiff'],
  } };
}

function secretMatches(provided: string | undefined, expected: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The Request and History the card on this computer would show for an AI-proposed mandate, read now so the phone can show them too
 * (the same read the card's Request and History rows make). A failed read is no data, never an invented one: the phone then says so.
 */
async function requestContextOf(args: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  try { return (await getToolRequestContext({ tool: 'setup__create_mandate', toolArgs: args })) as unknown as Record<string, unknown>; } catch { return undefined; }
}

export function createInternalMandateRouter(
  getSecret: () => string,
  deps: () => Omit<CeremonyDeps, 'newAuthorizationId'>,
  committedDeps?: () => Pick<CommittedDeps, 'pinnedKeyHex' | 'dataDir' | 'toolFacts'> & Partial<Pick<CommittedDeps, 'now'>>,
): Router {
  const router = Router();
  router.post('/mandate', async (req, res) => {
    if (!secretMatches(req.header('X-Internal-Secret') ?? undefined, getSecret())) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const { dryRun, request } = (req.body ?? {}) as { dryRun?: unknown; request?: MandateRequest };
    if (!request || typeof request !== 'object') {
      res.status(400).json({ error: 'missing request' });
      return;
    }
    // Whether a person compared an approver's identity code is for the page to say, never for the AI path (nor for a proposal's sealed copy).
    delete (request as { confirmedApproverDids?: unknown }).confirmedApproverDids;
    if ((request as { change?: { confirmedApproverDids?: unknown } }).change) delete (request as { change?: { confirmedApproverDids?: unknown } }).change!.confirmedApproverDids;
    const d: CeremonyDeps = { ...deps(), newAuthorizationId: () => `authz_${randomUUID()}` };
    // A gateway with a device chain: a mandate is GIVEN by the person on the gateway page (Touch ID or the phone), never created
    // here from an approval. The approval card's "Give this mandate" opens that page from the proposal and the page closes the
    // proposal once the mandate is live, so this path is not reached for it (one mechanism, maintainer 2026-11-20). Read-only
    // checks (dry runs) still answer: they tell the AI whether the mandate could be given at all.
    if (dryRun !== true && d.grants?.active()) {
      res.status(403).json({ error: 'give_on_page', code: 'give_on_page', message: 'On this computer the person gives a mandate on the gateway page with Touch ID or the phone; nothing was created here. They give it from the approval card.' });
      return;
    }
    let effective: MandateRequest = request;
    let spent: { done: () => void; release: () => void } | null = null;
    // Creating or changing (not a dry run) carries out an approved request: it needs the proposal and its signed ticket,
    // and what is carried out is rebuilt from the approved arguments, never taken from this body.
    if (dryRun !== true) {
      try {
        const claim = (req.body as { committed?: { proposalId?: unknown; ticket?: unknown; args?: unknown } }).committed;
        if (!committedDeps) throw new CommittedRefused('committed_required', 'A mandate is created only from an approved request and its ticket.');
        const wantsChange = !!(request as { change?: unknown }).change;
        spent = await verifyCommitted(claim, { as: d.as, ...committedDeps() }, wantsChange);
        const args = (claim as { args: Record<string, unknown> }).args;
        effective = wantsChange
          ? (changeRequestFrom(args, ((request as unknown as { change: { old: unknown } }).change.old)) as unknown as MandateRequest)
          : createRequestFrom(args);
      } catch (err) {
        if (err instanceof CommittedRefused) { res.status(403).json({ error: 'committed_refused', code: err.code, message: err.message }); return; }
        console.error('[Control Plane] /internal/mandate could not verify the approved request:', err);
        res.status(502).json({ error: 'committed_unverifiable', message: 'The approved request could not be checked.' });
        return;
      }
    }
    try {
      const change = (effective as { change?: MandateChangeRequest }).change;
      if (change) {
        if (dryRun === true) {
          const { plan, diff } = await planMandateChange(change, d);
          // The same rule the give will meet: a colleague must be able to approve above the team's limits.
          await approvalGate(plan, d);
          res.json({ ok: true, groupName: plan.groupName, profileId: plan.profile.id, mode: plan.mode, ttlSeconds: plan.ttlSeconds, diff });
          return;
        }
        const { authorizationId, plan, revokeError, oldStoppedLocally } = await changeMandate(change, d);
        // The Authority Server holds the new mandate now: the Mandates list and the
        // dashboard re-read it at once (this path never crosses the /api proxy,
        // which is where every other mandate write announces itself).
        eventBus.emit('attestation-changed');
        spent?.done();
        res.json({ ok: true, authorizationId, profileId: plan.profile.id, groupName: plan.groupName, mode: plan.mode, ttlSeconds: plan.ttlSeconds, ...(revokeError ? { revokeError } : {}), ...(oldStoppedLocally ? { oldStoppedLocally } : {}) });
        return;
      }
      if (dryRun === true && (request as { approvalFacts?: unknown }).approvalFacts === true) {
        // Who has to approve above what, and can they now (lib/approval-facts.ts) — for the AI's guidance. Reads only.
        const r = await checkMandateRight(request, d);
        res.json({ ok: true, groupName: r.groupName, profileId: r.profileId, approval: await approvalFactsFor(request, d) });
        return;
      }
      if (dryRun === true && (request as { rightsOnly?: unknown }).rightsOnly === true) {
        // Only "may this person give a mandate for this profile here?" — no limits needed.
        const r = await checkMandateRight(request, d);
        res.json({ ok: true, groupName: r.groupName, profileId: r.profileId });
        return;
      }
      if (dryRun === true) {
        const plan = await planMandate(request, d);
        await approvalGate(plan, d);
        res.json({ ok: true, groupName: plan.groupName, profileId: plan.profile.id, mode: plan.mode, ttlSeconds: plan.ttlSeconds });
        return;
      }
      const { authorizationId, plan } = await createMandate(effective, d);
      eventBus.emit('attestation-changed'); // see the change branch above
      spent?.done();
      res.json({ ok: true, authorizationId, profileId: plan.profile.id, groupName: plan.groupName, mode: plan.mode, ttlSeconds: plan.ttlSeconds });
    } catch (err) {
      spent?.release(); // nothing was created: the ticket stays usable for a retry
      if (err instanceof MandateRefused) {
        res.status(422).json({ error: 'mandate_refused', message: err.message, ...(err.code ? { code: err.code } : {}), ...(err.detail ?? {}) });
        return;
      }
      console.error('[Control Plane] /internal/mandate failed:', err);
      res.status(500).json({ error: 'internal', message: err instanceof Error ? err.message : String(err) });
    }
  });
  // POST /internal/mandate/offer — an AI proposed a mandate or a change (setup__create_mandate / setup__change_mandate) on a gateway with
  // a device chain. The person gives it with their touch, on this computer's card or on their phone; so that the phone can show it at
  // once, in the request's place, the give is prepared now and sealed to the person's devices, exactly as the card's "Give this mandate
  // on your phone" does (one give per proposal: the card then waits for this one). Nothing is granted or signed here: the phone's grant
  // is checked against what was planned, and the proposal is closed by whoever gives it. Body: `{ proposalId, tool, args, old? }`.
  router.post('/mandate/offer', async (req, res) => {
    if (!secretMatches(req.header('X-Internal-Secret') ?? undefined, getSecret())) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const b = (req.body ?? {}) as { proposalId?: unknown; tool?: unknown; args?: unknown; old?: unknown };
    const args = b.args && typeof b.args === 'object' && !Array.isArray(b.args) ? b.args as Record<string, unknown> : null;
    if (typeof b.proposalId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(b.proposalId) || !args || (b.tool !== 'create' && b.tool !== 'change')) {
      res.status(400).json({ error: 'bad_request', code: 'bad_request' });
      return;
    }
    const d: CeremonyDeps = { ...deps(), newAuthorizationId: () => `authz_${randomUUID()}` };
    if (!d.grants?.active()) { res.json({ ok: false, code: 'no_chain' }); return; }
    try {
      const r = b.tool === 'change'
        ? await changeOnPhone(changeRequestFrom(args, b.old).change, d, { proposalId: b.proposalId })
        : await giveOnPhone(createRequestFrom(args), d, { proposalId: b.proposalId, requestContext: await requestContextOf(args) });
      res.json({ ok: true, ...r });
    } catch (err) {
      // Not offered (no phone that can give, the plan refused): the card on the computer still gives it; the phone shows the request.
      if (err instanceof MandateRefused) { res.json({ ok: false, code: err.code ?? 'refused', message: err.message }); return; }
      console.error('[Control Plane] /internal/mandate/offer failed:', err);
      res.status(500).json({ error: 'internal', message: err instanceof Error ? err.message : String(err) });
    }
  });
  // GET /internal/mandate/given/:proposalId — what became of an AI proposal's give (see proposalGiveState): the AI path names the
  // mandate its proposal put in force instead of "the person signed their own version".
  router.get('/mandate/given/:proposalId', async (req, res) => {
    if (!secretMatches(req.header('X-Internal-Secret') ?? undefined, getSecret())) { res.status(401).json({ error: 'unauthorized' }); return; }
    const id = req.params.proposalId;
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) { res.status(400).json({ error: 'bad_request' }); return; }
    const d = { ...deps(), newAuthorizationId: () => '' };
    // A give still waiting for a request that has ended, with no grant of the phone stored, is stale: it is dropped here, so the AI
    // is never told a give is "arriving" that nobody can make. (A stored grant stays: the next check puts the mandate in force.)
    const waiting = proposalGiveState(id, d);
    if ('waiting' in waiting) {
      const mine = d.grants?.phoneGives.byProposal(id);
      if (mine) await dropWaitingIfProposalEnded(mine.mandateId, d).catch(() => false);
    }
    res.json(proposalGiveState(id, d));
  });
  return router;
}
