/**
 * POST /api/mandate/sign, /api/mandate/renew — the web page's mandate signing.
 * The page no longer hashes or signs: it sends the values and the control plane
 * runs the same steps the AI path runs (lib/mandate-ceremony.ts), under the
 * person's own session. A refusal answers 422 { error, message, code? }.
 */
import { Router, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { createMandate, teamAreaVersions, renewMandate, renewOnPhone, prepareMandate, planMandateChange, changeMandate, changeOnPhone, giveOnPhone, pollPhoneGive, cancelPhoneGive, giveHereInstead, phoneHoldsOther, notePageWaiting, notePageDone, MandateRefused, type CeremonyDeps, type MandateRequest, type RenewRequest, type SignedMandate } from '../lib/mandate-ceremony';
import { approvalCapsOf, limitsOf, memberLabel, type TeamTerms } from '../lib/mandate-change-view';
import { GrantRefusal, type GiveVia } from '../lib/mandate-grants';
import { checkAuthFrom, type CheckAuth } from '../lib/platform-checks';
import { GATEWAY_OUTDATED, gatewayOutdatedText, type UpdateBy } from '@hap/core/profile-choice';
import { allowlisted, safeId } from '../lib/safe-text';
import { eventBus } from '../lib/event-bus';
import type { PersonsWord } from '../lib/mandate-grants';

function answerRefusal(res: Response, err: unknown): void {
  if (err instanceof MandateRefused) {
    res.status(422).json({ error: 'mandate_refused', message: err.person ?? err.message, ...(err.code ? { code: err.code } : {}), ...(err.detail ?? {}) });
    return;
  }
  if (err instanceof GrantRefusal) {
    res.status(422).json({ error: 'mandate_refused', message: err.message, code: 'grant_refused', grantCode: err.code, ...err.extra });
    return;
  }
  console.error('[Control Plane] /api/mandate failed:', err);
  res.status(500).json({ error: 'internal', message: err instanceof Error ? err.message : String(err) });
}

/** The MCP server's refusal to hand over a mandate: `refusal` is its sentence (also for the AI); `area`/`version` when the gateway is too old for it. */
export interface MandateUnreadable { refusal: string; code: string; area?: string; version?: string }

/** What the page's read-only routes ask of the MCP server (it owns the verdicts and the signed copies). */
export interface MandateReads {
  heldBack(): Promise<Array<{ authorizationId: string; code: string; profileId?: string; ownerDid?: string; mandateId?: string; removable?: boolean; listedByServer?: boolean }>>;
  signedMandate(id: string): Promise<{ old: SignedMandate; team: { approverDids: string[]; approvals: number | null; caps: Record<string, number> } } | MandateUnreadable>;
}

/** "Remove from this computer" (C4): the MCP server removes a mandate it keeps but does not use (mcp-bridge.ts removeKeptMandate). */
export interface KeptMandates {
  remove(authorizationId: string): Promise<{ removed: true } | { refused: 'not_kept' | 'bad_request' }>;
}

/**
 * The MCP server cannot hand over the mandate to change. Only "not active" means that it ended; any other answer (a copy that cannot be
 * read here, a version this gateway does not know) keeps its own code, so the page never says "ended" about a live mandate. Its
 * sentences are also the AI's: where they speak to the AI, the person's own stands here.
 */
function answerUnreadable(res: Response, r: MandateUnreadable, by: UpdateBy): void {
  if (r.code === 'GATEWAY_OUTDATED') {
    res.status(422).json({ error: 'mandate_refused', code: GATEWAY_OUTDATED, message: gatewayOutdatedText({ what: 'mandate', area: allowlisted(r.area) ?? 'an area', version: safeId(r.version) ?? '' }, by) });
    return;
  }
  const message = r.code === 'MANDATE_COPY_MISMATCH'
    ? `This gateway's copy of the mandate does not match what was signed, so it cannot be changed here. ${by === 'administrator' ? 'Ask your administrator to look at it.' : 'End it and give a new one.'}`
    : r.refusal;
  res.status(422).json({ error: 'mandate_refused', code: r.code === 'MANDATE_NOT_ACTIVE' ? 'mandate_not_active' : 'mandate_not_readable', message });
}

const NOT_SET_UP = { error: 'not_set_up', message: 'Device keys are not set up.', code: 'not_set_up' };

/** The AI proposal a give on the page carries out (`fromProposal`), taken out of the body so it is never part of what is planned. */
function takeProposalId(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as { fromProposal?: unknown };
  const id = b.fromProposal;
  delete b.fromProposal;
  return typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id) ? id : undefined;
}

/** Which words of this give are the person's own (the form says so). Taken out of the body, like the proposal id. */
export function takePersonsWords(body: unknown): PersonsWord[] {
  if (!body || typeof body !== 'object') return [];
  const b = body as { personsWords?: unknown };
  const said = Array.isArray(b.personsWords) ? b.personsWords : [];
  delete b.personsWords;
  return (['title', 'intent'] as const).filter((w) => said.includes(w));
}

/**
 * The unlock password the person typed for THIS give, or `withPlatform: true` (Windows Hello instead; a computer with the password
 * check key): taken OUT of the body, so it is never
 * part of the mandate request, its plan hash, anything stored or anything sent to the Authority Server. Only the signer reads it.
 */
function takeCheckAuth(body: unknown): CheckAuth | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const auth = checkAuthFrom(body);
  delete (body as { password?: unknown }).password;
  // Windows Hello in place of the password (lib/platform-checks.ts platformPresence): a choice for this one give, never part of the request.
  delete (body as { withPlatform?: unknown }).withPlatform;
  return auth;
}

export function createMandateRouter(deps: () => Omit<CeremonyDeps, 'newAuthorizationId'>, reads?: MandateReads, kept?: KeptMandates): Router {
  const router = Router();
  // Every request of this router: the password leaves the body before anything reads it (see takeCheckAuth).
  router.use((req, res, next) => { res.locals.checkAuth = takeCheckAuth(req.body); next(); });
  const authOf = (res: Response): { checkAuth?: CheckAuth } => (res.locals.checkAuth ? { checkAuth: res.locals.checkAuth as CheckAuth } : {});
  // ── Step 13 screens (page session only: this router sits behind it; a gateway with a device chain only) ──

  // The mandates this gateway holds back, with its own verdict code. Read-only: nothing is changed, signed or fetched for the AI.
  router.get('/held-back', async (_req, res) => {
    try {
      const d = deps();
      if (!d.grants?.active() || !reads) { res.status(409).json(NOT_SET_UP); return; }
      const held = await reads.heldBack();
      const names = new Map<string, string>();
      for (const id of new Set(held.map(h => h.profileId).filter((x): x is string => !!x))) {
        const r = await d.as('GET', `/api/profiles/${encodeURIComponent(id)}`);
        const n = r.status === 200 && typeof r.body?.name === 'string' && r.body.name ? r.body.name : id.replace(/@.*$/, '').split('/').pop() ?? id;
        names.set(id, n);
      }
      // Who gave it and where (On-hold mockup v2): the mandate's creator and its workspace, read from the Authority Server.
      // Names only label the card; nothing here decides anything. Unreadable: no name, counted as a team (the safe wording).
      const groups = new Map<string, { personal: boolean; adminName: string | null; names: Map<string, string> } | null>();
      const groupOf = async (gid: string) => {
        if (groups.has(gid)) return groups.get(gid)!;
        const g = await d.as('GET', `/api/groups/${encodeURIComponent(gid)}`).catch(() => null);
        const ok = g && g.status === 200 && g.body?.group;
        const members = (ok ? g!.body.members ?? [] : []) as Array<{ userId?: string; id?: string; name?: string; email?: string }>;
        const names = new Map(members.map(m => [String(m.userId ?? m.id ?? ''), (m.name || m.email || '').trim()] as const).filter(([k, v]) => k && v));
        const v = ok ? { personal: !!g!.body.group.isPersonal, adminName: names.get(String(g!.body.group.createdBy ?? '')) ?? null, names } : null;
        groups.set(gid, v);
        return v;
      };
      const out = [];
      for (const h of held) {
        const a = await d.as('GET', `/api/authorizations/${encodeURIComponent(h.authorizationId)}`).catch(() => null);
        const createdBy = a && a.status === 200 && typeof a.body?.created_by === 'string' ? a.body.created_by as string : null;
        const gid = a && a.status === 200 && typeof a.body?.group_id === 'string' ? a.body.group_id as string : null;
        const g = gid ? await groupOf(gid) : null;
        const ownerIsYou = (!!h.ownerDid && h.ownerDid === d.user?.did) || (!!createdBy && createdBy === d.user?.id);
        out.push({
          authorizationId: h.authorizationId, mandateId: h.mandateId ?? h.authorizationId, code: h.code,
          profileName: h.profileId ? names.get(h.profileId) ?? h.profileId : 'a mandate',
          ownerIsYou,
          ownerName: !ownerIsYou && createdBy && g ? g.names.get(createdBy) ?? null : null,
          adminName: g?.adminName ?? null,
          workspace: g?.personal ? 'personal' : 'team',
          // not given on this computer, only listed by the Authority Server: the card says so until the person gives it again
          listedByServer: h.listedByServer === true,
          // the MCP server's own word: a mandate it keeps but does not use, which the person may remove from this computer (C4)
          removable: h.removable === true,
        });
      }
      res.json({ held: out });
    } catch (err) { answerRefusal(res, err); }
  });

  // The version a mandate of each area goes under in this team, or why none can be given (lib/mandate-ceremony.ts `teamVersion`, the one
  // place that decides). Read-only. `?team=<id>&areas=<short name>,…[&held=<profile id of the mandate>]`.
  router.get('/versions', async (req, res) => {
    try {
      const { team, areas, held } = req.query;
      const list = typeof areas === 'string' ? [...new Set(areas.split(','))] : [];
      if (typeof team !== 'string' || !team || list.length === 0 || list.length > 60 || list.some(a => !/^[A-Za-z0-9-]{1,40}$/.test(a))
        || (held !== undefined && (typeof held !== 'string' || held.length > 200))) { res.status(400).json({ error: 'bad_request', code: 'bad_request', message: 'Bad request.' }); return; }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ areas: await teamAreaVersions(team, list, { ...deps(), newAuthorizationId: () => '' }, held) });
    } catch (err) { answerRefusal(res, err); }
  });

  // "Give again" of a mandate given on a device that was removed since: what it said, each part only when it is what that device signed.
  // Read-only: nothing is given here. The person sees it on the give page and confirms a NEW mandate.
  router.get('/give-again/:authorizationId', async (req, res) => {
    try {
      const d = deps();
      const id = req.params.authorizationId;
      if (!d.grants?.active()) { res.status(409).json(NOT_SET_UP); return; }
      if (!/^authz_[0-9a-f-]{36}$/.test(id)) { res.status(400).json({ error: 'bad_request', code: 'bad_request', message: 'Bad request.' }); return; }
      const content = await d.grants.formerContent(id, async (profileId) => {
        const r = await d.as('GET', `/api/profiles/${encodeURIComponent(profileId)}`);
        return r.status === 200 && r.body && typeof r.body === 'object' ? r.body as never : null;
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(content);
    } catch (err) { answerRefusal(res, err); }
  });

  // "Remove from this computer" (C4, owner 2026-12-30): the person removes a mandate this gateway keeps but does not use. Page session
  // only (this router sits behind it); the MCP server decides and refuses anything else (an active mandate) with nothing removed.
  router.post('/held-back/remove', async (req, res) => {
    try {
      const id = (req.body as { authorizationId?: unknown } | undefined)?.authorizationId;
      if (!kept) { res.status(409).json(NOT_SET_UP); return; }
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) { res.status(400).json({ error: 'bad_request', code: 'bad_request', message: 'Bad request.' }); return; }
      const r = await kept.remove(id);
      if ('removed' in r) { res.json({ ok: true }); return; }
      res.status(r.refused === 'bad_request' ? 400 : 409).json({ error: r.refused, code: r.refused });
    } catch (err) { answerRefusal(res, err); }
  });

  // The change the person prepares for a mandate: the hap-core diff and the team's terms before (signed) and after (settings now).
  // Computed here from the signed mandate; creates and signs nothing.
  const parseChanges = (raw: unknown): Record<string, unknown> | null => {
    try { const v = typeof raw === 'string' ? JSON.parse(raw) : raw; return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
  };
  const readOld = async (id: unknown) => {
    if (typeof id !== 'string' || !/^authz_[0-9a-f-]{36}$/.test(id)) return { bad: true as const };
    const r = await reads!.signedMandate(id);
    return 'refusal' in r ? { refusal: r as MandateUnreadable } : { ok: r };
  };
  router.get('/change-preview', async (req, res) => {
    try {
      const d = deps();
      if (!d.grants?.active() || !reads) { res.status(409).json(NOT_SET_UP); return; }
      const changes = parseChanges(req.query.changes ?? '{}');
      const got = await readOld(req.query.authorizationId);
      if (!changes || 'bad' in got) { res.status(400).json({ error: 'bad_request', code: 'bad_request', message: 'Bad request.' }); return; }
      if ('refusal' in got) { answerUnreadable(res, got.refusal!, d.updateBy ?? 'person'); return; }
      const full: CeremonyDeps = { ...d, newAuthorizationId: () => `authz_${randomUUID()}` };
      const { plan, diff } = await planMandateChange({ old: got.ok.old, changes: changes as never }, full);
      let before: TeamTerms | null = null;
      let after: TeamTerms | null = null;
      if (!plan.isPersonal && plan.team) {
        // labels: the team's member list; a DID is read through the settings' eligible approvers (user id, DID)
        const g = await d.as('GET', `/api/groups/${encodeURIComponent(plan.groupId)}`);
        const members = (g.status === 200 ? g.body?.members ?? [] : []) as Array<{ id: string; name?: string; email?: string }>;
        const labelOfUser = (id: string) => { const m = members.find(x => x.id === id); return m ? memberLabel(m) : id; };
        const userOfDid = new Map((plan.team.eligible ?? []).filter(e => e.did).map(e => [e.did as string, e.user_id]));
        const labelOfDid = (did: string) => (userOfDid.has(did) ? labelOfUser(userOfDid.get(did)!) : 'someone no longer an approver');
        const newCaps = approvalCapsOf(plan.team, plan.profile);
        before = { approvers: got.ok.team.approverDids.map(labelOfDid), approvals: got.ok.team.approvals ?? 0, limits: limitsOf(got.ok.team.caps, plan.profile) };
        after = {
          approvers: (plan.team.eligible ?? []).filter(e => e.did).map(e => labelOfUser(e.user_id)),
          approvals: Object.keys(newCaps).length > 0 ? (plan.team.approvals ?? 1) : 0,
          limits: limitsOf(newCaps, plan.profile),
        };
      }
      res.json({ profileName: plan.profile.name ?? plan.profile.id.replace(/@.*$/, ''), diff, before, after });
    } catch (err) { answerRefusal(res, err); }
  });

  // The Touch ID change call of the Change screen: signs a new version with this computer's check. `sealedDiff` is the diff the person
  // was shown: a change that would differ from it is refused (changed_since_proposal), never signed.
  router.post('/change', async (req, res) => {
    try {
      const d = deps();
      if (!d.grants?.active() || !reads) { res.status(409).json(NOT_SET_UP); return; }
      const proposalId = takeProposalId(req.body);
      const b = (req.body ?? {}) as { authorizationId?: unknown; changes?: unknown; sealedDiff?: unknown };
      const changes = parseChanges(b.changes ?? {});
      const got = await readOld(b.authorizationId);
      if (!changes || 'bad' in got || !b.sealedDiff || typeof b.sealedDiff !== 'object') { res.status(400).json({ error: 'bad_request', code: 'bad_request', message: 'Bad request.' }); return; }
      if ('refusal' in got) { answerUnreadable(res, got.refusal!, d.updateBy ?? 'person'); return; }
      let via: GiveVia | undefined;
      const full: CeremonyDeps = { ...d, newAuthorizationId: () => `authz_${randomUUID()}`, onIssued: (i) => { via = i.via; }, ...authOf(res) };
      const r = await giveHereInstead(proposalId, 'change', full, () => changeMandate({ old: got.ok.old, changes: changes as never, sealedDiff: b.sealedDiff as never }, full), () => via);
      void d.resyncGates?.().catch(() => {});
      res.json({ ok: true, authorizationId: r.authorizationId });
    } catch (err) { answerRefusal(res, err); }
  });

  // The same change sent to the phone (DEC-90, a computer without Touch ID; the Extend button lands here too): the diff shown is checked
  // like /change, then it waits as a give does (GET /give-on-phone/:mandateId).
  router.post('/change-on-phone', async (req, res) => {
    try {
      const d = deps();
      if (!d.grants?.active() || !reads) { res.status(409).json(NOT_SET_UP); return; }
      const proposalId = takeProposalId(req.body);
      const b = (req.body ?? {}) as { authorizationId?: unknown; changes?: unknown; sealedDiff?: unknown };
      const changes = parseChanges(b.changes ?? {});
      const got = await readOld(b.authorizationId);
      if (!changes || 'bad' in got || !b.sealedDiff || typeof b.sealedDiff !== 'object') { res.status(400).json({ error: 'bad_request', code: 'bad_request', message: 'Bad request.' }); return; }
      if ('refusal' in got) { answerUnreadable(res, got.refusal!, d.updateBy ?? 'person'); return; }
      const full: CeremonyDeps = { ...d, newAuthorizationId: () => `authz_${randomUUID()}` };
      const sent = await changeOnPhone({ old: got.ok.old, changes: changes as never, sealedDiff: b.sealedDiff as never }, full, { proposalId });
      // This page waits for it from now on (its first poll comes 2 s later; the phone can be quicker).
      notePageWaiting(sent.mandateId);
      res.json({ ok: true, ...sent });
    } catch (err) { answerRefusal(res, err); }
  });

  // A dry run of the give (chain gateways): exactly what would be granted and what the give would refuse before the touch. No touch, no write.
  router.post('/prepare', async (req, res) => {
    try {
      const d = deps();
      if (!d.grants?.active()) { res.status(409).json(NOT_SET_UP); return; }
      const proposalId = takeProposalId(req.body);
      const request = (req.body ?? {}) as MandateRequest;
      const full: CeremonyDeps = { ...d, newAuthorizationId: () => `authz_${randomUUID()}` };
      const prepared = await prepareMandate(request, full);
      // The phone may hold an earlier version of this very request: the page says so before its button is pressed.
      const other = proposalId && prepared.onPhone ? await phoneHoldsOther(proposalId, request, full).catch(() => null) : null; // the send itself refuses
      res.json({ ...prepared, ...(other ? { phoneHoldsOther: other } : {}) });
    } catch (err) { answerRefusal(res, err); }
  });

  router.post('/sign', async (req, res) => {
    const proposalId = takeProposalId(req.body);
    const request = (req.body ?? {}) as MandateRequest;
    let via: GiveVia | undefined;
    try {
      // The page shows each step of a give with Touch ID (never a silent wait): the stage only, no content.
      const d: CeremonyDeps = { ...deps(), newAuthorizationId: () => `authz_${randomUUID()}`, progress: (stage) => eventBus.emit('give-progress', { stage }), onIssued: (i) => { via = i.via; }, ...authOf(res) };
      // A chain gateway gives only what was prepared for this page: the request is prepared again here and must hash to what the page echoed.
      if (d.grants?.active()) {
        const echoed = (req.body as { planHash?: unknown } | undefined)?.planHash;
        if (typeof echoed !== 'string') { res.status(422).json({ error: 'mandate_refused', code: 'prepare_required', message: 'The mandate was not prepared on this page; nothing was signed.' }); return; }
        const now = await prepareMandate(request, d);
        if (now.planHash !== echoed) { res.status(422).json({ error: 'mandate_refused', code: 'changed_since_prepare', message: 'What would be granted changed since it was shown; nothing was signed. Look at it again.' }); return; }
      }
      const { authorizationId, revokeError, oldStoppedLocally } = await giveHereInstead(proposalId, 'grant', d, () => createMandate(request, d), () => via);
      res.json({ ok: true, authorizationId, ...(revokeError ? { revokeError } : {}), ...(oldStoppedLocally ? { oldStoppedLocally } : {}) });
    } catch (err) { answerRefusal(res, err); }
  });
  // Give on the phone (plan 4.4 "Transport", DEC-86): the same prepared plan as /sign, sealed to the person's devices; the phone grants it.
  router.post('/give-on-phone', async (req, res) => {
    const proposalId = takeProposalId(req.body);
    const personsWords = takePersonsWords(req.body);
    const request = (req.body ?? {}) as MandateRequest;
    try {
      const d: CeremonyDeps = { ...deps(), newAuthorizationId: () => `authz_${randomUUID()}` };
      if (!d.grants?.active()) { res.status(409).json(NOT_SET_UP); return; }
      const echoed = (req.body as { planHash?: unknown } | undefined)?.planHash;
      if (typeof echoed !== 'string') { res.status(422).json({ error: 'mandate_refused', code: 'prepare_required', message: 'The mandate was not prepared on this page; nothing was sent.' }); return; }
      const now = await prepareMandate(request, d);
      if (now.planHash !== echoed) { res.status(422).json({ error: 'mandate_refused', code: 'changed_since_prepare', message: 'What would be granted changed since it was shown; nothing was sent. Look at it again.' }); return; }
      const sent = await giveOnPhone(request, d, { proposalId, personsWords });
      // This page waits for it from now on (its first poll comes 2 s later; the phone can be quicker).
      notePageWaiting(sent.mandateId);
      res.json({ ok: true, ...sent });
    } catch (err) { answerRefusal(res, err); }
  });
  router.get('/give-on-phone/:mandateId', async (req, res) => {
    try {
      const d: CeremonyDeps = { ...deps(), newAuthorizationId: () => `authz_${randomUUID()}` };
      if (!d.grants?.active()) { res.status(409).json(NOT_SET_UP); return; }
      const id = req.params.mandateId;
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) { res.status(400).json({ error: 'bad_request', code: 'bad_request', message: 'Bad request.' }); return; }
      notePageWaiting(id);
      let r: Awaited<ReturnType<typeof pollPhoneGive>>;
      try { r = await pollPhoneGive(id, d); } catch (err) { notePageDone(id); throw err; }
      if (r.state !== 'waiting') notePageDone(id);
      if (r.state === 'done') void d.resyncGates?.().catch(() => {});
      res.json(r);
    } catch (err) { answerRefusal(res, err); }
  });
  router.delete('/give-on-phone/:mandateId', (req, res) => {
    notePageDone(req.params.mandateId);
    try {
      const d: CeremonyDeps = { ...deps(), newAuthorizationId: () => `authz_${randomUUID()}` };
      res.json(cancelPhoneGive(req.params.mandateId, d));
    } catch (err) { answerRefusal(res, err); }
  });
  // End a mandate on a gateway with a device chain: signed by this computer's device key, final (plan 4.4).
  // Anything else (no chain) is not served here: the page revokes through the Authority Server as before.
  router.post('/revoke', async (req, res) => {
    try {
      const d = deps();
      const authorizationId = (req.body as { authorizationId?: unknown } | undefined)?.authorizationId;
      if (!d.grants?.active()) { res.status(409).json({ error: 'not_set_up', message: 'Device keys are not set up.', code: 'not_set_up' }); return; }
      if (typeof authorizationId !== 'string' || !/^authz_[0-9a-f-]{36}$/.test(authorizationId)) { res.status(400).json({ error: 'bad_request', code: 'bad_request', message: 'Bad request.' }); return; }
      const r = await d.grants.revoke(authorizationId);
      void d.resyncGates?.().catch(() => {});
      res.json({ ok: true, mandateId: r.mandateId, version: r.version });
    } catch (err) {
      // Already ended by another device: the gate here learns it now, not at its next check in up to five minutes.
      if ((err as { code?: unknown })?.code === 'mandate_revoked') void deps().resyncGates?.().catch(() => {});
      answerRefusal(res, err);
    }
  });
  // The person compared another person's identity code (their own screen against this one): that DID is then one this gateway
  // honours mandates of, and names as an approver. Page session only (this router sits behind it); never the AI path.
  router.post('/confirm-identity', async (req, res) => {
    try {
      const d = deps();
      if (!d.grants?.active()) { res.status(409).json({ error: 'not_set_up', message: 'Device keys are not set up.', code: 'not_set_up' }); return; }
      const b = (req.body ?? {}) as { did?: unknown; code?: unknown };
      await d.grants.confirmIdentity(b.did, b.code);
      res.json({ ok: true });
    } catch (err) { answerRefusal(res, err); }
  });
  // The person withdraws a confirmation. Page session only (this router sits behind it); never the AI path.
  // The team's verified member list, or why there is none (a code; the page words it). `?refresh=1` fetches and verifies now. Page session only.
  router.get('/team-trust', async (req, res) => {
    try {
      const d = deps();
      if (!d.grants?.active()) { res.status(409).json(NOT_SET_UP); return; }
      res.json(await d.grants.teamTrustStatus(req.query.refresh === '1'));
    } catch (err) { answerRefusal(res, err); }
  });
  router.post('/forget-identity', async (req, res) => {
    try {
      const d = deps();
      if (!d.grants?.active()) { res.status(409).json({ error: 'not_set_up', message: 'Device keys are not set up.', code: 'not_set_up' }); return; }
      d.grants.forgetIdentity((req.body as { did?: unknown } | undefined)?.did);
      res.json({ ok: true });
    } catch (err) { answerRefusal(res, err); }
  });
  // Extend on the phone (DEC-90): a computer without a check key sends the renewal to the phone; the page then waits as for a give.
  router.post('/renew-on-phone', async (req, res) => {
    const request = (req.body ?? {}) as RenewRequest;
    try {
      const d: CeremonyDeps = { ...deps(), newAuthorizationId: () => request.authorizationId };
      if (!d.grants?.active()) { res.status(409).json(NOT_SET_UP); return; }
      res.json({ ok: true, ...(await renewOnPhone(request, d)) });
    } catch (err) { answerRefusal(res, err); }
  });
  router.post('/renew', async (req, res) => {
    const request = (req.body ?? {}) as RenewRequest;
    try {
      const d: CeremonyDeps = { ...deps(), newAuthorizationId: () => request.authorizationId, ...authOf(res) };
      res.json({ ok: true, ...(await renewMandate(request, d)) });
    } catch (err) { answerRefusal(res, err); }
  });
  return router;
}
