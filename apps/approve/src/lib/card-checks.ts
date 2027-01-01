/**
 * The checks before a decision is offered (device-keys plan 8, "What the app verifies before it offers a decision"; build step 12).
 *
 * One call per card, run when the person opens a request and run again by the decider just before it signs. Every check is
 * made on this phone, from the bytes it holds, and the first one that fails names its reason and the card shows NO buttons:
 *
 *   0. crypto        this browser has WebCrypto; without it nothing can be checked, and the card says so (never "forged")
 *   1. pending       the request is still waiting
 *   2. content       the content opens with this phone's own key and hashes to the proposal's fingerprint (rule 8)
 *   3. context       the card context the gateway sealed opens, and belongs to this very proposal (its fingerprint is in the sealed data)
 *   4. mandate       the signed mandate of the request's authorization verifies under the Authority Server key this phone PINNED,
 *                    is not revoked or expired, and is the mandate the request names (profile)
 *   5. profile       the profile bytes the server gives hash to the mandate's `profile_hash`
 *   6. owner         the mandate's owner is this person's own identity, OR a colleague's (team approval, slice S3): then this person
 *                    must be a named approver of the mandate and the request must wait for them (`not_an_approver`), and the owner's own
 *                    device chain is fetched and verified from the genesis on against this phone's pin (team-check.ts `chainOfPerson`)
 *   6a. grant        the owner's device granted exactly this mandate (plan 4.4): a grant that verifies against the owner's verified chain
 *                    (this phone's own, or the colleague's from 6), every member rebuilt from the signed mandate with hap-core
 *                    (grant-check.ts); a verified revoke ends it. The phone's pin (`checkGrantPinned`): once a version of this mandate's grant
 *                    verified here, an older one is refused (`mandate_not_granted`), here and on the decider's fresh check before it signs
 *                    (card-grant-pin.test.ts)
 *   6b. team         a colleague's mandate only: the team named in the owner's signed grant has a signed member list this phone verifies
 *                    itself (team-check.ts `verifyTeam`: this person's anchor or admin chain, every version, the leaves, the pin), and BOTH
 *                    this person and the owner are on it (`you_not_in_team`, `owner_not_in_team`)
 *   7. action type   the request carries its action type, and the profile's registry (when it has one) contains it
 *   8. execution     the execution context rebuilt from the decrypted arguments with the mapping in the sealed context (numeric strings of
 *                    declared numeric fields parsed as the gateway parses them), reduced to the fields a bound reads, equals what the
 *                    request carries reduced the same way: the SAME fields with the SAME values. The card then draws the rebuilt values,
 *                    never the server's copy.
 *
 * KNOWN GAPS (not checked here; decided, listed so nobody assumes them):
 *   - the grant pin starts fresh when the app's data is cleared or the account is paired again (grant-check.ts, RESET): the first
 *     check after that takes the newest grant the server shows. The gateway keeps its own pin.
 *   - the pin moves only with grants of the request's own authorization (`checkGrant` reads only rows that name it). A change that
 *     gives the mandate a new authorization raises the pin only once a card under the new one was checked here; a phone that has
 *     only seen cards under the old authorization still takes the old grant (B1/B2 review, 2026-12-28; not changed by B2).
 *   - M3: the proposal's profile id is compared with the mandate's, but nothing ties the request's `path`/`pendingDomains` to the mandate.
 *   - L2: the newest mandate is chosen by `issued_at` among those that verify, as the AS does; an older still-valid one is not asked about.
 *   - L3: a bound-read field produced by the manifest's STATIC execution (not by an argument) cannot be rebuilt: the sealed context
 *     carries the mapping only. Such a request shows `context_mismatch` and no buttons until the context carries those fields.
 *   - a colleague's mandate: the phone fetches the team list fresh at every check; the gateway's 5-minute refresh and 15-minute grace do not
 *     apply here. A person who is the ADMIN of the team and whose list was handed over to another admin is refused (`team_list_changed`).
 *
 * Nothing here is stored. Content, context and arguments live in the returned object, which the screen drops with the card.
 */
import { jcs, sha256Hash, utf8 } from '@hap/core/device-keys';
import { mapExecutionArgs, coerceNumericFields, type MappingValue } from '@hap/core/execution-mapping';
import { readProposalHead } from '@hap/core/decision-input';
import type { Proposal } from '@suveren/approval-card/types';
import type { ToolDisplay, ApprovalView } from '@suveren/approval-card/lib/approval-view';
import type { AsApi } from './as-api';
import type { AccountStore } from './account-store';
import type { DeviceKeyStore } from './key-store';
import type { DeviceSession } from './session';
import { openContent, openContext, NoWrapError, ContentMismatchError, type CardContext, type ContentWire } from './content';
import { verifyMandateBlob, profileHashOf, wireFilter, type MandatePayloadView } from './mandate-check';
import { checkGrantPinned, grantRowsOf } from './grant-check';
import { chainOfPerson, verifyTeam, TeamFailure } from './team-check';
import type { MandatePayload } from '@hap/core/browser';

export type CardReason =
  | 'not_pending' | 'content_not_here' | 'content_unreadable' | 'content_mismatch'
  | 'context_missing' | 'context_unreadable' | 'context_mismatch'
  | 'crypto_unavailable' | 'mandate_unavailable' | 'mandate_invalid' | 'mandate_signature' | 'mandate_expired' | 'mandate_ended'
  | 'profile_unavailable' | 'profile_mismatch' | 'not_an_approver' | 'mandate_not_granted' | 'action_type_missing' | 'action_type_unknown'
  | 'session_ended' | 'reads_failed' | 'proposal_invalid'
  // a colleague's request (team approval, slice S3)
  | 'owner_chain_unavailable' | 'owner_chain_invalid' | 'owner_chain_changed'
  | 'team_unavailable' | 'team_list_invalid' | 'team_list_changed' | 'team_anchor_missing' | 'you_not_in_team' | 'owner_not_in_team'
  // a colleague's mandate whose owner's grant does not verify: the sentence names the owner's devices, not this person's
  | 'colleague_mandate_not_granted';

/** Which of the Authority Server's routes carries this decision. */
export type DecisionRoute =
  | { kind: 'approver' }                                // above-cap approver: `approve` / `reject`
  | { kind: 'domain'; domain: string };                 // the proposal's own queue: `resolve` with `action` and `domain`

export interface ReadyCard {
  /** The mandate and the action type a decision names. */
  facts: { mandateId: string; actionType: string };
  /** The fingerprint of the content this phone opened and hashed itself: what the person sees is what is signed. */
  contentHash: string;
  /** The opened arguments, kept in memory for the card's lifetime only. */
  args: Record<string, unknown>;
  /** The execution context rebuilt from the arguments (bound-read fields only): what the card draws as "in the ticket". */
  executionContext: Record<string, string | number>;
  /** What the card shows the arguments with (labels, order, money), from the gateway's own sealed context. */
  display: ToolDisplay;
  route: DecisionRoute;
  /**
   * Set when the request is a colleague's: the name the team's signed member list gives the owner (the admin typed it at the join, this
   * phone verified the list). The card says so; it never shows anything the AI wrote about the person.
   */
  colleague?: { name: string; /** No pin of this team existed on this phone before this check: the server's word was taken as it came. */ firstCheck: boolean };
  /** The owner of the mandate and, for a colleague's request, the team: a decision names the same ones the card was shown. */
  ownerDid: string;
  teamId?: string;
}

/**
 * Refusals after which the card shows NO arguments: the request cannot be attributed to a person this phone verified (who made it, whether
 * the mandate is theirs, whether the rules are the ones it was made under). Harmless states (already decided, session ended, a server that
 * could not be reached) keep the arguments. While the checks run nothing is drawn either (RequestCard).
 */
const HIDE = new Set<CardReason>(['not_an_approver', 'mandate_signature', 'mandate_invalid', 'mandate_not_granted', 'colleague_mandate_not_granted', 'profile_mismatch', 'owner_not_in_team', 'you_not_in_team']);
export function hidesArguments(reason: CardReason): boolean {
  return HIDE.has(reason) || reason.startsWith('owner_chain_') || reason.startsWith('team_');
}

export type CardCheck = { ok: true; ready: ReadyCard } | { ok: false; reason: CardReason };

export interface CheckDeps {
  api: AsApi;
  session: DeviceSession;
  keys: DeviceKeyStore;
  accounts: AccountStore;
  now: () => number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const no = (reason: CardReason): CardCheck => ({ ok: false, reason });

/** The Authority Server's answer to a read, as a reason when it failed. */
function readFailure(r: { status: number; code: string }, session: DeviceSession, bearer: string): CardReason {
  if (r.status === 401 || r.code === 'SESSION_EXPIRED') { session.lost(bearer); return 'session_ended'; }
  return 'reads_failed';
}

/** A mapping value the shared mapper may run on: a field name, an entry, or a list of entries; anything else is not a mapping. */
function isMapping(v: unknown): v is Record<string, MappingValue> {
  if (!isObj(v)) return false;
  const entry = (e: unknown): boolean => isObj(e) && typeof e.field === 'string' && e.field.length > 0;
  return Object.values(v).every((m) => typeof m === 'string' || entry(m) || (Array.isArray(m) && m.every(entry)));
}

/**
 * The card's layout from the display hints the gateway sealed (a connector's `display`, AU8): labels, order and money of top-level
 * arguments, and the AI-text argument. A hint that names an argument the request does not carry is dropped, and so is an `aiText` that
 * is not a non-empty string argument (that argument would otherwise leave the table and show nowhere). Hints about the preview's read
 * data (nested paths, attached reads) are ignored: this phone has no preview. A hint never hides an argument.
 */
export function toolDisplayOf(display: unknown, executionMapping: Record<string, MappingValue>, args: Record<string, unknown> = {}): ToolDisplay {
  const out: ToolDisplay = { executionMapping: executionMapping as ToolDisplay['executionMapping'] };
  if (!isObj(display)) return out;
  const top = (k: unknown): k is string => typeof k === 'string' && k.length > 0 && !/[.[\]]/.test(k) && Object.prototype.hasOwnProperty.call(args, k);
  const labels = isObj(display.labels) ? display.labels : {};
  const order = Array.isArray(display.order) ? display.order.filter(top) : [];
  const money = new Set(Array.isArray(display.money) ? display.money.filter(top) : []);
  const view: ApprovalView = {};
  for (const k of [...order, ...Object.keys(labels).filter(top), ...money]) {
    if (k in view) continue;
    const label = typeof labels[k] === 'string' ? (labels[k] as string) : undefined;
    view[k] = {
      ...(label ? { label } : {}),
      ...(money.has(k) ? { kind: 'money' as const, ...(top(display.currencyField) ? { currencyArg: display.currencyField } : {}) } : {}),
    };
  }
  if (Object.keys(view).length) out.approvalView = view;
  if (top(display.aiText) && typeof args[display.aiText] === 'string' && (args[display.aiText] as string).length > 0) out.aiTextArg = display.aiText;
  return out;
}

/** Which route decides this proposal for this person (`pendingApprovers` names them: above-cap; else their own queue). */
export function routeFor(proposal: Proposal, userId: string): DecisionRoute | null {
  // The owner's own open decision first (protocol 0.8, Group roles, rule 7): an owner who is also on the team's approver list is
  // named among the approvers of her own `review` proposal above the cap, but decides it as its owner (the approver route refuses her).
  const committed = proposal.committedBy ?? {};
  const own = (proposal.pendingDomains ?? []).find((d) => d === userId && !(d in committed));
  if (own && (proposal.pendingApprovers?.length ?? 0) > 0) return { kind: 'domain', domain: own };
  if ((proposal.pendingApprovers ?? []).includes(userId)) return { kind: 'approver' };
  const domains = proposal.pendingDomains ?? [];
  // The Personal domain is the account id or the placeholder `owner` (the AS accepts both for the owner).
  const domain = domains.includes(userId) ? userId : domains.includes('owner') ? 'owner' : domains[0];
  return domain ? { kind: 'domain', domain } : null;
}

export async function checkCard(d: CheckDeps, proposal: Proposal): Promise<CardCheck> {
  // 0. without WebCrypto no signature, content or grant can be checked here: one clear reason, before any check could read it as a forgery
  if (!(globalThis as { crypto?: { subtle?: unknown } }).crypto?.subtle) return no('crypto_unavailable');
  const bearer = d.session.bearer();
  const open = d.session.current();
  const account = await d.accounts.read();
  if (!bearer || !open || !account) return no('session_ended');

  // The two reads that need nothing from the content start now, beside the decryption, instead of one after the other (a phone over
  // Tailscale pays ~150 ms per request: dev lane 2026-11-23, a tapped request took seconds to show). Every check below still runs, in
  // the same order, on what they return: nothing is taken on trust, nothing is kept from an earlier card.
  const mandatesRead = d.api.mandates(proposal.authorizationId, bearer);
  const profileRead = d.api.profile(proposal.profileId);

  // 1. the request is the one asked for and still waits
  const head = readProposalHead(proposal, proposal.id);
  if (!head.ok) return no(head.code === 'proposal_not_pending' ? 'not_pending' : 'proposal_invalid');
  const route = routeFor(proposal, open.user.id);
  if (!route) return no('proposal_invalid');

  // 2. the content, opened with this phone's key, must hash to the proposal's fingerprint
  const wire = proposal.content as unknown as ContentWire | undefined;
  if (!wire) return no('content_unreadable');
  let args: Record<string, unknown>;
  try {
    const { plaintext } = await openContent(wire, account.key_id, d.keys);
    args = JSON.parse(plaintext) as Record<string, unknown>;
    // `openContent` compared with the fingerprint named INSIDE the content; a decision names the PROPOSAL's.
    if ((await sha256Hash(utf8(jcs(args)))) !== head.head.contentHash) return no('content_mismatch');
  } catch (e) {
    return no(e instanceof NoWrapError ? 'content_not_here' : e instanceof ContentMismatchError ? 'content_mismatch' : 'content_unreadable');
  }

  // 3. the card context
  const ctx = await openContext(wire, account.key_id, d.keys);
  if (ctx === null) return no('context_missing');
  if ('contextError' in ctx) return no('context_unreadable');
  const context: CardContext = ctx.context;
  if (!isMapping(context.execution_mapping)) return no('context_unreadable');

  // 4. the signed mandate
  const mandates = await mandatesRead;
  if (!mandates.ok) return no(readFailure(mandates, d.session, bearer));
  if (mandates.data.revoked) return no('mandate_ended');
  const blobs = (Array.isArray(mandates.data.mandates) ? mandates.data.mandates : [])
    .map((m) => (isObj(m) && typeof m.blob === 'string' ? m.blob : null)).filter((b): b is string => b !== null);
  if (blobs.length === 0) return no('mandate_unavailable');
  let payload: MandatePayloadView | null = null;
  let full: MandatePayload | null = null;
  let firstFailure: CardReason = 'mandate_invalid';
  let failed = false;
  for (const blob of blobs) {
    const v = await verifyMandateBlob(blob, account.as_key, d.now());
    if (!v.ok) { if (!failed) { firstFailure = v.code; failed = true; } continue; }
    // The AS checks a decision against the most recently issued mandate: so does this phone.
    if (!payload || v.payload.issued_at > payload.issued_at) { payload = v.payload; full = v.full; }
  }
  if (!payload) return no(firstFailure);
  if (payload.profile_id !== proposal.profileId) return no('mandate_invalid');

  // 5. the profile bytes (read above under the proposal's profile id, which the signed mandate must name: checked just before)
  const grantsRead = d.api.grants(payload.mandate_id, bearer);
  const profile = await profileRead;
  if (!profile.ok) return no(profile.status === 404 ? 'profile_unavailable' : 'reads_failed');
  if ((await profileHashOf(profile.data)) !== payload.profile_hash) return no('profile_mismatch');

  // 6. the owner is this person, or a colleague whose chain, grant and team membership this phone verifies itself
  const ownerDid = payload.mandate_owners[0].did;
  const mine = ownerDid === account.root_did;
  let ownerChain = open.chain;
  // On the approver route this person must be a named approver of the mandate, whoever owns it, and is never the one who filed the request.
  if (route.kind === 'approver' && (!(payload.above_cap_approvers ?? []).includes(account.root_did) || proposal.createdBy === open.user.id)) return no('not_an_approver');
  if (!mine) {
    // A colleague's request is this person's to decide only as a named approver whom the request waits for.
    if (route.kind !== 'approver') return no('not_an_approver');
    try { ownerChain = await chainOfPerson({ api: d.api, accounts: d.accounts, session: d.session, bearer }, ownerDid); } catch (e) {
      if (e instanceof TeamFailure) return no(e.reason);
      throw e;
    }
  }

  // 6a. the owner's grant of exactly this mandate, against the owner's own verified chain
  const grants = await grantsRead;
  if (!grants.ok) return no(readFailure(grants, d.session, bearer));
  const rows = grantRowsOf(grants.data);
  if (!rows || !full) return no('reads_failed');
  let granted: Awaited<ReturnType<typeof checkGrantPinned>>;
  try {
    granted = await checkGrantPinned(d.accounts, { payload: full, authorizationId: proposal.authorizationId, chain: ownerChain, rows });
  } catch {
    return no(mine ? 'mandate_not_granted' : 'colleague_mandate_not_granted');
  }
  // Whose grant is missing decides the sentence (recheck R5 F5): this person's own, or the colleague's who made the request.
  if (!granted.ok) return no(granted.code === 'mandate_revoked' ? 'mandate_ended' : mine ? 'mandate_not_granted' : 'colleague_mandate_not_granted');

  // 6b. a colleague's mandate: both of us are on the team's verified member list (the team is the one the owner's signed grant names)
  let colleague: { name: string; firstCheck: boolean } | undefined;
  let teamId: string | undefined;
  if (!mine) {
    try {
      const team = await verifyTeam({ api: d.api, accounts: d.accounts, session: d.session, bearer, own: open.chain, ownDid: account.root_did }, granted.groupId, { did: ownerDid, chain: ownerChain });
      if (!team.members.some((m) => m.did === account.root_did)) return no('you_not_in_team');
      const owner = team.members.find((m) => m.did === ownerDid);
      if (!owner) return no('owner_not_in_team');
      colleague = { name: owner.name, firstCheck: team.firstCheck };
      teamId = team.teamId;
    } catch (e) {
      if (e instanceof TeamFailure) return no(e.reason);
      throw e;
    }
  }

  // 7. the action type
  const actionType = head.head.actionType;
  if (!actionType) return no('action_type_missing');
  const registry = (profile.data as { boundsSchema?: { actionTypes?: unknown } } | null)?.boundsSchema?.actionTypes;
  if (Array.isArray(registry) && registry.length > 0 && !registry.includes(actionType)) return no('action_type_unknown');

  // 8. the execution context, rebuilt exactly as the gateway builds it, and reduced to what a bound reads on both sides
  let rebuilt: Record<string, string | number>;
  try {
    // A clock-dependent field (days ahead) is rebuilt at the instant the gateway computed it, sealed in the context: a request
    // filed on one day and opened on the next must not mismatch. Without it (an older gateway) the phone's own clock is used.
    const mapped = mapExecutionArgs(context.execution_mapping, isObj(context.completed_args) ? { ...args, ...context.completed_args } : args, typeof context.submitted_at_ms === 'number' ? { nowMs: context.submitted_at_ms } : {});
    coerceNumericFields(profile.data, mapped);
    rebuilt = wireFilter(mapped, profile.data) as Record<string, string | number>;
  } catch {
    return no('context_unreadable');
  }
  const carried = wireFilter(isObj(proposal.executionContext) ? proposal.executionContext : {}, profile.data);
  const rk = Object.keys(rebuilt).sort();
  const ck = Object.keys(carried).sort();
  if (rk.length !== ck.length || rk.some((k, i) => k !== ck[i] || carried[k] !== rebuilt[k])) return no('context_mismatch');

  return {
    ok: true,
    ready: { facts: { mandateId: payload.mandate_id, actionType }, contentHash: head.head.contentHash, args, executionContext: rebuilt, display: toolDisplayOf(context.display, context.execution_mapping, args), route, ownerDid, ...(colleague ? { colleague } : {}), ...(teamId ? { teamId } : {}) },
  };
}
