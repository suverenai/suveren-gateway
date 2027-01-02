/**
 * Asks the control plane to check or create a mandate for the signed-in person
 * (POST /internal/mandate — control-plane routes/internal-mandate.ts). The
 * control plane holds the person's Authority Server session and runs the sign
 * page's steps; this process only relays the request.
 */
import { internalSecret } from './internal-secret';
import { giveViaOf, type GiveVia } from './give-via';
import { internalFetch } from './internal-auth';
import { approvalNotReadyText, teamLimitText, localiseApproval, type WireApproval } from './approval-guidance';
import { getProfile } from '@hap/core';
const CP_PORT = process.env.SUVEREN_CP_PORT ?? '3402';
const CP_BASE = process.env.SUVEREN_CP_INTERNAL_URL ?? `http://127.0.0.1:${CP_PORT}`;

export interface MandateResult {
  ok: boolean;
  /** Refusal or failure text, when !ok. */
  message?: string;
  /** Why the control plane refused, when it said (`profile_not_enabled`, `not_a_grantor`). */
  code?: string;
  authorizationId?: string;
  profileId?: string;
  groupName?: string;
  /** In a team: a newer version of the area waits for an admin to enable it; `text` says so. `profileId` is the one used meanwhile. */
  waits?: { version: string; text: string };
  mode?: string;
  ttlSeconds?: number;
  /** Who has to approve above what, and whether they can now: with `approvalFacts` (ok) or with the refusal `approval_not_ready`. Null: nobody has to. */
  approval?: WireApproval | null;
  /** With `approval_not_ready`: the limits the proposal puts above what one person may give alone. */
  exceeds?: string[];
  /** With `exceeds`: those among them the proposal left out altogether. */
  omitted?: string[];
  /** A change's differences, computed from the signed old mandate. */
  diff?: unknown;
  /** The new mandate is live but the old one could not be revoked. */
  revokeError?: string;
  /** The old mandate is no longer honoured on this gateway (its revoke is retried). */
  oldStoppedLocally?: boolean;
  /** This computer cannot grant it (no Touch ID): it was sent to the person's phone and goes live with their touch there (DEC-90). */
}

/** What an approved call carries: the proposal, its signed ticket and the approved arguments (the control plane checks them). */
export interface CommittedClaim { proposalId: string; tool: string; ticket: Record<string, unknown>; args: Record<string, unknown> }

/** The words for a refused check: the facts and the one next step when approval is what is missing, else the control plane's own sentence. */
export function refusalText(r: MandateResult): string | undefined {
  if ((r.code === 'approval_not_ready' || r.code === 'team_limit_exceeded') && r.approval) {
    // Labels come from this gateway's own copy of the profile; a profile it does not know: the control plane's own sentence.
    const f = localiseApproval(r.approval, id => { try { return getProfile(id) as never; } catch { return undefined; } });
    if (f) return r.code === 'team_limit_exceeded' ? teamLimitText(f, r.exceeds ?? [], r.omitted ?? []) : approvalNotReadyText(f, r.exceeds);
  }
  return r.message;
}

export async function controlPlaneMandate(dryRun: boolean, request: Record<string, unknown>, committed?: CommittedClaim): Promise<MandateResult> {
  const secret = internalSecret();
  if (!secret) return { ok: false, message: 'the gateway is not fully started (no control plane connection).' };
  try {
    const res = await internalFetch(`${CP_BASE}/internal/mandate`, 'cp', secret, {
      method: 'POST',
      body: JSON.stringify({ dryRun, request, ...(committed ? { committed } : {}) }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok) return { ok: true, ...(body as Omit<MandateResult, 'ok'>) };
    return {
      ok: false,
      message: typeof body.message === 'string' ? body.message : `control plane answered ${res.status}`,
      ...(typeof body.code === 'string' ? { code: body.code } : {}),
      ...(body.approval && typeof body.approval === 'object' ? { approval: body.approval as WireApproval } : {}),
      ...(Array.isArray(body.omitted) ? { omitted: body.omitted.filter((x): x is string => typeof x === 'string') } : {}),
      ...(Array.isArray(body.exceeds) ? { exceeds: body.exceeds.filter((x): x is string => typeof x === 'string') } : {}),
    };
  } catch (err) {
    return { ok: false, message: `the control plane could not be reached (${err instanceof Error ? err.message : String(err)}).` };
  }
}

/**
 * An AI proposed a mandate or a change: ask the control plane to prepare its give for the person's phone now (POST
 * /internal/mandate/offer), so the phone shows it in the request's place. Best effort: no answer changes the proposal.
 */
export async function controlPlaneMandateOffer(o: { proposalId: string; tool: 'create' | 'change'; args: Record<string, unknown>; old?: unknown }): Promise<{ ok: boolean; code?: string }> {
  const secret = internalSecret();
  if (!secret) return { ok: false, code: 'no_control_plane' };
  try {
    const res = await internalFetch(`${CP_BASE}/internal/mandate/offer`, 'cp', secret, {
      method: 'POST',
      body: JSON.stringify(o),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: unknown; code?: unknown };
    const out = { ok: res.ok && body.ok === true, ...(typeof body.code === 'string' ? { code: body.code } : {}) };
    // Not offered: the card on the computer still gives it. Said once in the log, by code only (no content).
    if (!out.ok && out.code !== 'no_chain') console.warn(`[Suveren MCP] proposal ${o.proposalId}: not offered to the phone (${out.code ?? res.status})`);
    return out;
  } catch {
    return { ok: false, code: 'unreachable' };
  }
}

/** What became of an AI proposal's give, as the control plane knows it (GET /internal/mandate/given/:id). Empty when unknown or unreachable. */
export async function controlPlaneProposalGive(proposalId: string): Promise<{ given?: { authorizationId: string; op: 'grant' | 'change'; via?: GiveVia }; waiting?: boolean }> {
  const secret = internalSecret();
  if (!secret) return {};
  try {
    const res = await internalFetch(`${CP_BASE}/internal/mandate/given/${encodeURIComponent(proposalId)}`, 'cp', secret, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return {};
    const b = (await res.json().catch(() => ({}))) as { given?: { authorizationId?: unknown; op?: unknown; via?: unknown }; waiting?: unknown };
    if (b.given && typeof b.given.authorizationId === 'string') return { given: { authorizationId: b.given.authorizationId, op: b.given.op === 'change' ? 'change' : 'grant', ...(giveViaOf(b.given.via) ? { via: giveViaOf(b.given.via) } : {}) } };
    return b.waiting === true ? { waiting: true } : {};
  } catch {
    return {};
  }
}
