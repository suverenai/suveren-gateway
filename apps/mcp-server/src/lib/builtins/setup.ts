/**
 * `setup` — the gateway tools an AI uses to set up a test of itself AND
 * (since DL1, temp/briefs/dl-delegation-brief.md) to propose mandates and
 * its own working instructions on REAL systems, governed by the review-only
 * `delegation` profile: every call is a proposal a person approves before
 * anything changes.
 *
 * get_guide — and loading/clearing test data in connectors, declared on
 * THEIR manifests — stay simulation-only (decision 2): only `get_guide`
 * declares `simulationOnly` here; `create_mandate` / `set_agent_brief` no
 * longer do (decision 1).
 *
 * set_agent_brief — replaces the agent brief (context.md) with the proposed
 * text after approval; it applies from the next agent session.
 *
 * create_mandate — creates a new mandate for the signed-in person after
 * approval, exactly as the sign page would (control plane,
 * lib/mandate-ceremony.ts). Checked in full before the proposal (a dry run
 * with the same code), so nobody approves a mandate that could not be
 * created. Outside simulation,
 * the profile and mode it may propose are themselves bounded by the
 * delegation 0.4+ scope (decision 3: `allowed_profiles`/`allowed_modes`,
 * enforced by the Gatekeeper like any other scope — no new gating code);
 * Delegation itself can never be proposed (decision 4, enforced here,
 * independent of that scope).
 *
 * change_mandate — proposes a change to one of the person's own active mandates:
 * the AI names the mandate and only the changing values; the gateway builds the new
 * mandate from the signed old one and seals the differences. A Setup mandate can
 * never be changed.
 *
 * describe_mandate_proposal / describe_brief_proposal — internal (never
 * listed, never callable by an agent): the AU3 preview read `create_mandate`
 * / `set_agent_brief` declare for their own pending proposal, called only via
 * `/internal/preview` (see ../preview.ts).
 */
import { builtinText, builtinStructured, type BuiltinIntegration, type MandateCandidate } from '../builtin-integration';
import { CONTEXT_MAX_BYTES, writeContextFile, readContextFile } from '../context-loader';
import { isSimulationMode } from '../simulation-mode';
import type { BuiltinDeps } from './index';
import { controlPlaneMandate, controlPlaneMandateOffer, refusalText } from '../cp-mandate';
import { loadGuides, guideHeader, limitsSection, packageSection, fillGenerated, type SystemLine, type ProfileLike } from '../guides';
import { getAllManifests } from '../manifest-loader';
import { getConsumptionState } from '../consumption';
import { unifiedLineDiff } from '../unified-diff';
import { getProfile, listProfiles, type AgentProfile } from '@hap/core';
import { readSignedMandate, scopeValueRefusal, changeFacts, verifySignedCopy, type SignedMandateRead } from '../mandate-change';
import { BEFORE_PROPOSING, WHEN_TO_SUGGEST_A_CHANGE } from '../guidance';
import type { IntegrationManager } from '../integration-manager';
import { readSwitchGate } from './read-switch';
import { classifyEnumSwitches, type BoundsSchemaLike } from '../read-gate';
import { newestProfileOf } from '../guidance-runtime';
import { asHostOf, asHostText } from '../../../../../bundle/lib/as-host-words.mjs';

/**
 * A proposal that leaves out the target profile's read switch (the enum bound of exactly
 * unlimited|none) gets the profile's declared default, so the person sees on the card what
 * the AI did not say. A value the AI did set, `none` included, is never changed.
 */
export function withReadDefaults(args: Record<string, unknown>): Record<string, unknown> {
  const limits = args.limits;
  if (typeof args.profile !== 'string' || !limits || typeof limits !== 'object' || Array.isArray(limits)) return args;
  const pinned = typeof args.profile_id === 'string' ? getProfile(args.profile_id) : undefined;
  const fields = (pinned?.boundsSchema?.fields ?? newestProfileOf(args.profile.trim())?.profile.boundsSchema?.fields ?? {}) as Record<string, { default?: unknown }>;
  const filled: Record<string, unknown> = { ...(limits as Record<string, unknown>) };
  for (const field of classifyEnumSwitches({ fields } as BoundsSchemaLike).readSide) {
    if (filled[field] === undefined && typeof fields[field]?.default === 'string') filled[field] = fields[field].default;
  }
  return { ...args, limits: filled };
}

/** Setup's own profile, by its short name, as a manifest names it — declared once,
 *  here, and read from here everywhere else: a mandate under any version governs
 *  these tools (0.1 grants keep working), and a new mandate is created under the
 *  newest version the Authority Server serves. */
export const DELEGATION_PROFILE = 'delegation';

/**
 * Setup's own declaration (its manifest, in code): which scope field of its
 * profile bounds each argument of a mandate proposal — the `executionMapping`
 * of `create_mandate` and `change_mandate`. Declared once; the scope check
 * (Gatekeeper), the "does this mandate declare that scope" refusal and the
 * approval card's checks all read it from here, never a field name of their own.
 */
const PROPOSAL_SCOPE: Readonly<Record<'profile' | 'mode', string>> = { profile: 'allowed_profiles', mode: 'allowed_modes' };

/** Seeded into the Setup mandate's intent on a real gateway: the person's own words when they sign,
 *  and standing instructions for the AI. The test-mode text below is for a test run with test data. */
const SETUP_INTENT_HINT_REAL = [
  'Why — I want to hand routine work to my AI, so I can focus on what matters. I decide what it may do.',
  '',
  'Goal — When I tell you what I want done, prepare the mandates it needs and your working instructions. Explain each one in simple words.',
  '',
  'Watch out — You only prepare. Nothing happens until I approve it. Ask, don\'t guess: never invent a rule, a limit or a step. Ask me what limits I want and how long it should last, and suggest what fits. One at a time. Anything other people would see starts with my review.',
].join('\n');

/** Seeded into the Delegation mandate's intent (the person edits it and signs their
 *  own words). Written for two readers: the person signing — what they allow, in
 *  plain words — and the setup AI, which reads it as standing instructions. */
const DELEGATION_INTENT_HINT = [
  'Why — With test data only, I want to find out which routine parts of my work an AI could take over, so people gain time — before anything touches real systems.',
  '',
  'Goal — Follow the setup guide: interview me about the company, the team and the work; prepare test data from real cases, renamed to .example names; propose the mandates and the working instructions (agent brief) that the AI doing the work will need.',
  '',
  'Watch out — You only propose; nothing happens until I approve it in the Suveren Gateway. Ask, don\'t guess: never invent a rule, a limit or a step. One proposal at a time. Steps customers would see start with my review. Never use real names or customer data in a test run — test data only. Never give the working AI a reporting mandate during a test run. Keep the setup and the working AI in separate conversations.',
  '',
  // DL1 — outside simulation, the same mandate also covers ongoing, real-system
  // use: the Scope above (which profiles, which mode) is what actually bounds
  // the AI from here, not simulation mode. Plain words, per the brief.
  'Outside simulation — once you have connected real systems: the AI proposes mandates and its own working instructions (agent brief) for the profiles you allow above; you approve each one before it takes effect. Setup itself can never be proposed.',
].join('\n');

function briefRefusal(args: Record<string, unknown>): string | undefined {
  if (typeof args.content !== 'string' || args.content.trim() === '') return '`content` must be the complete new brief (markdown text).';
  const bytes = Buffer.byteLength(args.content, 'utf-8');
  if (bytes > CONTEXT_MAX_BYTES) return `the brief is ${bytes} bytes; the limit is ${CONTEXT_MAX_BYTES}. Shorten it.`;
  return undefined;
}

/** The connectors as the guides see them — built-ins (this group included) are not systems.
 *  One line per connector AND area: a connector serving several areas (the ERP:
 *  sales and invoicing) is listed once per area with that area's own actions and
 *  tools, so a setup AI proposes the mandate of the right area. Internal tools
 *  (gateway-only) are never listed. */
export function connectedSystems(im: IntegrationManager): SystemLine[] {
  const byId = new Map<string, SystemLine>();
  for (const t of im.getAllTools()) {
    if (im.isBuiltin(t.integrationId) || t.internal || !t.gating?.profile || t.gating.category === 'disabled') continue;
    const key = `${t.integrationId}|${t.gating.profile}`;
    const s = byId.get(key) ?? { id: t.integrationId, profile: t.gating.profile, actionTypes: [], writeTools: [], readTools: [] };
    if (t.gating.category === 'read') {
      s.readTools.push(t.originalName);
    } else {
      s.writeTools.push(t.originalName);
      const at = t.gating.staticExecution?.action_type;
      if (typeof at === 'string' && !s.actionTypes.includes(at)) s.actionTypes.push(at);
    }
    byId.set(key, s);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id) || a.profile.localeCompare(b.profile));
}

/** Short profile name from a full id or a short name alike — always lowercase. */
function shortName(idOrName: string): string {
  const stripped = idOrName.replace(/@.*$/, '').split('/').pop() ?? idOrName;
  return stripped.toLowerCase();
}

/** The version suffix of a full profile id (e.g. "0.3" from ".../delegation@0.3"), or "". */
function versionOf(id: string): string {
  return id.split('@')[1] ?? '';
}

/** The action type `create_mandate` carries: the authority to create mandates. */
const MANDATE_ACTION = 'mandate';

/** Every version of a profile this gateway knows under `short` (its local
 *  profile catalog — the one the Gatekeeper verifies mandates against). */
function knownVersions(short: string): AgentProfile[] {
  const byId = new Map<string, AgentProfile>();
  for (const key of listProfiles()) {
    if (shortName(key) !== short) continue;
    const p = getProfile(key);
    if (p) byId.set(p.id, p);
  }
  return [...byId.values()];
}

/**
 * Decision 4 (DL1 brief): a profile that grants mandate creation can never be
 * proposed through `create_mandate` — the AI cannot widen its own delegation.
 * Derived from the profile definitions, not from a name: refused when ANY
 * version of the target this gateway knows declares the action type this
 * tool carries (`mandate`). Fail-closed: a target the gateway's catalog does
 * not know at all is refused too — nothing the Gatekeeper could later verify
 * a mandate against, and nothing to prove it does not delegate.
 * Independent of any held mandate's scope (a scope that somehow DID list such
 * a profile would still not be honoured). Checked before the control-plane dry
 * run (validate) and again before executing (handler) — approval can come
 * long after the proposal.
 */
function proposalTargetRefusal(args: Record<string, unknown>): { code: string; message: string } | undefined {
  const requested = typeof args.profile === 'string' ? shortName(args.profile.trim()) : '';
  const versions = requested ? knownVersions(requested) : [];
  if (versions.length === 0) {
    return { code: 'UNKNOWN_PROFILE', message: `Unknown profile "${requested}" — not in this gateway's profile catalog.` };
  }
  if (versions.some(p => p.boundsSchema?.actionTypes?.includes(MANDATE_ACTION))) {
    const name = versions.map(p => p.name).find(Boolean) ?? requested;
    return {
      code: 'DELEGATION_NOT_PROPOSABLE',
      message: `${name} can never be proposed — it lets an AI propose mandates, and the AI cannot widen its own delegation.`,
    };
  }
  return undefined;
}

/**
 * Decision 5 (DL1 brief): outside simulation, only a Delegation mandate whose
 * PROFILE declares every scope field PROPOSAL_SCOPE names (0.4+) governs
 * create_mandate / set_agent_brief / get_guide. An older, unscoped mandate's
 * profile has no `scopeSchema` at all, so hap-core's generic scope check has
 * nothing to compare against and passes trivially — exactly the "unscoped
 * mandate would allow anything" danger the brief names. In simulation mode
 * every version keeps working exactly as before this existed (today's
 * behaviour) — real systems are blocked by the simulation gate regardless of
 * this check.
 */
function delegationMandateRefusal(auth: MandateCandidate): string | undefined {
  if (isSimulationMode()) return undefined;
  const profile = getProfile(auth.profileId);
  const scopeFields = profile?.scopeSchema?.fields ?? {};
  if (profile && Object.values(PROPOSAL_SCOPE).every(f => scopeFields[f])) return undefined;
  // A version this gateway's profile catalog does not know: say so — "does not declare"
  // was wrong (2026-11-06: delegation 0.6 signed on the AS, unknown to an older catalog).
  if (!profile) {
    return (
      `this gateway does not know ${shortName(auth.profileId)} ${versionOf(auth.profileId)} — the version your ` +
      'Setup mandate was signed on. Ask the person to update the Suveren Gateway; nothing is wrong with the mandate.'
    );
  }
  return (
    `your Setup mandate (${shortName(auth.profileId)} ${versionOf(auth.profileId)}) does not declare which ` +
    'profiles or modes you may propose — only a Setup mandate on delegation 0.4 or later works outside ' +
    'simulation mode. Ask the person to give a current Setup mandate.'
  );
}

// ─── Formatting for describe_mandate_proposal (AU3 preview) ────────────────

/** How a bound/scope field's unit reads next to its value, mirroring apps/ui's
 *  bound-format.ts (a separate package — duplicated, not imported, on purpose). */
function formatUnit(unit: string | undefined): string {
  if (!unit || unit === 'count') return '';
  if (unit === 'minutes') return 'min';
  if (unit === 'hours') return 'hr';
  if (unit === 'days') return 'days';
  if (unit === 'percent') return '%';
  if (unit.startsWith('currency:')) return unit.slice('currency:'.length);
  return unit;
}

function formatBoundValue(value: unknown, unit: string | undefined): string {
  if (typeof value !== 'number' && typeof value !== 'string') return String(value);
  const u = formatUnit(unit);
  if (!u) return String(value);
  if (unit === 'percent') return `${value}${u}`;
  if (unit?.startsWith('currency:')) {
    // "€2,000", as the approval card writes it (approval-card lib/bound-format.ts formatLimitValue; duplicated, like formatUnit).
    const n = typeof value === 'number' ? value : (value.trim() !== '' ? Number(value) : NaN);
    if (!Number.isFinite(n)) return `${value} ${u}`;
    try {
      return new Intl.NumberFormat('en-US', { style: 'currency', currency: u.toUpperCase(), currencyDisplay: 'narrowSymbol', minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 }).format(n);
    } catch { return `${n.toLocaleString('en-US')} ${u}`; }
  }
  return `${value} ${u}`;
}

/** `args.limits`/`args.scope` by FIELD NAME → the profile's displayName (fallback: the
 *  field name) with the value formatted by the field's unit (bounds only; scope fields
 *  carry no unit and so render as the plain value). */
function labeledRecord(
  values: unknown,
  fields: Record<string, { displayName?: string; unit?: string }> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!values || typeof values !== 'object' || Array.isArray(values)) return out;
  for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
    const def = fields?.[key];
    out[def?.displayName ?? key] = formatBoundValue(value, def?.unit);
  }
  return out;
}

/** "30 days" / "12 hours" — from `args.duration_hours`, else the target profile's default TTL. */
function formatValidity(args: Record<string, unknown>, profile: AgentProfile): string {
  const hours = typeof args.duration_hours === 'number' && args.duration_hours > 0 ? args.duration_hours : undefined;
  const totalSeconds = hours !== undefined ? Math.round(hours * 3600) : (profile.ttl?.default ?? 0);
  if (totalSeconds <= 0) return 'unknown';
  if (totalSeconds % 86400 === 0) {
    const days = totalSeconds / 86400;
    return `${days} day${days === 1 ? '' : 's'}`;
  }
  if (totalSeconds % 3600 === 0) {
    const hrs = totalSeconds / 3600;
    return `${hrs} hour${hrs === 1 ? '' : 's'}`;
  }
  return `${Math.round(totalSeconds / 3600)} hours`;
}

/**
 * Local-data-only sentences for the approval card (contract: "checks ...
 * local data only, each a plain sentence"). Re-derives, from the held
 * Delegation mandate(s)' own granted scope and today's proposal count, the
 * same things the Gatekeeper already checked before this proposal could
 * exist — shown so the approver does not have to trust that blindly.
 */
function delegationChecks(
  deps: BuiltinDeps,
  args: Record<string, unknown>,
  targetShortName: string,
  targetDisplayName: string,
): string[] {
  const governing = deps.state.getEnrichedAuthorizations()
    .filter(a => a.complete && shortName(a.profileId) === DELEGATION_PROFILE);

  const listed = (ctx: Record<string, string | number> | undefined, field: string): string[] =>
    typeof ctx?.[field] === 'string'
      ? (ctx[field] as string).split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
      : [];

  const profileOk = governing.some(g => listed(g.context, PROPOSAL_SCOPE.profile).includes(targetShortName.toLowerCase()));
  const mode = typeof args.mode === 'string' ? args.mode : '';
  const modeOk = mode !== '' && governing.some(g => listed(g.context, PROPOSAL_SCOPE.mode).includes(mode.toLowerCase()));

  const checks: string[] = [
    profileOk
      ? `${targetDisplayName} is allowed by your Setup mandate`
      : `${targetDisplayName} is not confirmed as allowed by an active Setup mandate`,
  ];
  checks.push(
    mode === ''
      ? 'No mode was given'
      : modeOk
        ? `${mode} — within the modes your Setup mandate allows`
        : `${mode} is not among the modes your Setup mandate allows`,
  );

  const first = governing[0];
  if (first) {
    const delegationProfile = getProfile(first.profileId);
    const entry = getConsumptionState(first, deps.state.executionLog, delegationProfile)
      .find(e => e.field === 'mandate_daily_max');
    if (entry && entry.limit !== null) {
      checks.push(`Proposals today: ${entry.current} of ${entry.limit}`);
    }
  }
  return checks;
}

/** `getProfile(args.profile)` + its short name, or undefined for an unknown profile. */
function resolveTargetProfile(input: unknown): { profile: AgentProfile; shortName: string } | undefined {
  if (typeof input !== 'string' || !input.trim()) return undefined;
  const profile = getProfile(input.trim());
  if (!profile) return undefined;
  return { profile, shortName: shortName(profile.id) };
}

// ─── Shared input schemas (describe_* previews take the SAME args as the action) ──

const CREATE_MANDATE_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    // Short name only (e.g. "sales") — a full profile id is refused here, at input
    // validation, before the tool ever runs (DL1 Interface contract).
    profile: { type: 'string', pattern: '^[a-z][a-z0-9-]*$', description: 'Profile short name, e.g. "sales" (newest version).' },
    limits: { type: 'object', description: 'The limits (bounds) by field name, as the profile defines them.' },
    scope: { type: 'object', description: 'The scope (context) by field name, as the profile defines it.' },
    intent: { type: 'string', description: 'Why, goal and watch-outs — signed with the mandate (at most 2000 characters).' },
    mode: { type: 'string', enum: ['review', 'automatic'], description: 'review = each action needs approval; automatic = within the limits. Ask the person which they want; do not choose for them.' },
    duration_hours: { type: 'number', description: 'How long the mandate is valid, in hours. Ask the person, and always set it.' },
    title: { type: 'string', description: 'A short name for the mandate.' },
    ticket_id: {
      type: 'string',
      description: 'Authorization reference for this call, set by the governing gateway — agents do not set this.',
    },
  },
  required: ['profile', 'limits', 'intent', 'mode'],
};

const SET_AGENT_BRIEF_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    content: { type: 'string', description: 'The complete new agent brief, in markdown (at most 16 KB).' },
    ticket_id: {
      type: 'string',
      description: 'Authorization reference for this call, set by the governing gateway — agents do not set this.',
    },
  },
  required: ['content'],
};

const DESCRIBE_MANDATE_PROPOSAL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    proposal: { type: 'string', title: 'Proposal' },
    profile_version: { type: 'string', title: 'Version' },
    workspace: { type: 'string', title: 'Workspace' },
    mode: { type: 'string', title: 'Mode' },
    valid: { type: 'string', title: 'Valid' },
    limits: { type: 'object', title: 'Limits' },
    scope: { type: 'object', title: 'Scope' },
    title: { type: ['string', 'null'], title: 'Title' },
    intent: { type: 'string', title: 'Intent', description: 'Written by the AI — becomes your words when you sign' },
    checks: { type: 'array', title: 'Checks', items: { type: 'string' } },
  },
  required: ['proposal', 'profile_version', 'workspace', 'mode', 'valid', 'limits', 'scope', 'title', 'intent', 'checks'],
};

const DESCRIBE_BRIEF_PROPOSAL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    change: { type: 'string', title: 'Change', contentMediaType: 'text/x-diff' },
    words: { type: 'number', title: 'Words' },
  },
  required: ['change', 'words'],
};

const CHANGE_MANDATE_DESCRIPTION =
  'Propose a change to one of the person\'s active mandates. Name it by `mandate_id` (shown by list-authorizations) ' +
  'and give only what should change: `limits`, `scope`, `mode`, `duration_hours` or `intent`. The gateway builds the new ' +
  'mandate from the signed one and shows the person only the differences. A person approves or rejects; nothing changes ' +
  'until then, even for a reduction. A Setup mandate can never be changed. Any other argument is refused. ' +
  WHEN_TO_SUGGEST_A_CHANGE;

const CHANGE_MANDATE_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    mandate_id: { type: 'string', description: 'The mandate to change, as shown by list-authorizations.' },
    limits: { type: 'object', description: 'Only the limits that change, by field name.' },
    scope: { type: 'object', description: 'Only the scope fields that change, by field name. The full new value of each.' },
    mode: { type: 'string', enum: ['review', 'automatic'], description: 'Only if the mode should change.' },
    duration_hours: { type: 'number', description: 'Only if the end date should change: new lifetime in hours from now.' },
    intent: { type: 'string', description: 'The full new intent, only if it should change.' },
  },
  required: ['mandate_id'],
};

const CHANGE_ARGS = new Set(Object.keys(CHANGE_MANDATE_INPUT_SCHEMA.properties));

function changesFrom(args: Record<string, unknown>) {
  return {
    limits: args.limits as Record<string, unknown> | undefined,
    scope: args.scope as Record<string, unknown> | undefined,
    mode: typeof args.mode === 'string' ? args.mode : undefined,
    durationHours: typeof args.duration_hours === 'number' ? args.duration_hours : undefined,
    intent: typeof args.intent === 'string' ? args.intent : undefined,
  };
}

function signedOldMandate(deps: BuiltinDeps, id: unknown): SignedMandateRead | { refusal: string; code: string } {
  return typeof id === 'string' && id
    ? readSignedMandate(deps.state, id)
    : { refusal: '`mandate_id` is required — the id list-authorizations shows.', code: 'MANDATE_ID_REQUIRED' };
}

/**
 * The step before the Gatekeeper. Reads the signed old mandate, fills in `profile` and
 * `mode` (the fields the scope check reads) from it, overwriting anything the AI sent,
 * computes the differences and seals them as the proposal's arguments.
 */
async function prepareChange(deps: BuiltinDeps, args: Record<string, unknown>): Promise<{ args: Record<string, unknown> } | { refusal: string; code: string }> {
  // Nothing may reach the card or the signing that the person's AI should not set.
  const extra = Object.keys(args).filter(k => !CHANGE_ARGS.has(k));
  if (extra.length > 0) return { refusal: `${extra.map(k => `\`${k}\``).join(', ')} ${extra.length === 1 ? 'is' : 'are'} not part of a mandate change. Give only \`mandate_id\` and the values that change.`, code: 'CHANGE_ARGUMENT_REFUSED' };

  const read = signedOldMandate(deps, args.mandate_id);
  if ('refusal' in read) return read;
  const fixed = proposalTargetRefusal({ profile: read.short });
  if (fixed) return { refusal: fixed.code === 'DELEGATION_NOT_PROPOSABLE' ? 'A Setup mandate can never be changed by an AI.' : fixed.message, code: fixed.code };

  try {
    await verifySignedCopy(deps.state, read.authorization);
  } catch {
    return { refusal: 'This mandate\'s signature could not be verified, so it cannot be changed. Tell the person.', code: 'MANDATE_SIGNATURE_INVALID' };
  }

  const scopeBad = scopeValueRefusal(args.scope);
  if (scopeBad) return { refusal: scopeBad, code: 'SCOPE_VALUE_REFUSED' };

  const check = await controlPlaneMandate(true, { change: { old: read.old, changes: changesFrom(args) } });
  if (!check.ok) return { refusal: refusalText(check) ?? 'The change could not be checked.', code: check.code ?? 'CHANGE_REFUSED' };

  // What the Gatekeeper and the card see: the signed area, the resulting mode, the sealed differences.
  return { args: { ...args, profile: read.short, mode: check.mode, change: check.diff, ...(read.old.title ? { mandate_title: read.old.title } : {}) } };
}

/** True only when the Authority Server answered that this account has no Personal workspace; any failure ⇒ false. */
async function hasNoPersonalWorkspace(state: BuiltinDeps['state']): Promise<boolean> {
  try {
    return (await state.spClient.getPersonalGroupId()) === null;
  } catch {
    return false;
  }
}

export function setupBuiltin(deps: BuiltinDeps): BuiltinIntegration {
  // The setup guides' read gate: the read switch Setup's own profile declares.
  const readGate = readSwitchGate(DELEGATION_PROFILE);
  return {
    id: 'setup',
    // Shown as the picker card title (apps/ui AuthorizePicker) — the person
    // reads this as the mandate they're giving, so it must match the profile
    // name they'll see everywhere else (Mandates page, dashboard first-run
    // card), not the internal "test setup" framing. Description is unchanged.
    name: 'Setup',
    description:
      'Your AI proposes mandates and its agent brief — in a test (simulation mode) and, within the profiles ' +
      'and modes you allow, on your real systems too. Every proposal waits for your approval.',
    get intentHint() { return isSimulationMode() ? DELEGATION_INTENT_HINT : SETUP_INTENT_HINT_REAL; },
    profile: DELEGATION_PROFILE,
    simulation: true,
    // DL1: no longer simulationOnly at the GROUP level — create_mandate and
    // set_agent_brief now work outside simulation too (decision 1); only
    // get_guide keeps the per-tool flag below (decision 2).
    mandateRefusal: delegationMandateRefusal,
    // Wording A, signed off by maintainer 2026-11-05. The agent passes it on to the person.
    noMandateText:
      'Not done: I may only prepare mandates once you have given me a **Setup** mandate. Two ways: ' +
      '(1) In the gateway, open **Mandates → New mandate → Setup** and sign it. Then I prepare mandates and you approve each one. ' +
      '(2) Or sign the mandate you want yourself: **Mandates → New mandate**, then pick the area. Tell me which you prefer.',
    toolGating: {
      overrides: {
        set_agent_brief: {
          executionMapping: {},
          staticExecution: { action_type: 'brief' },
          actionLabel: 'Agent brief set',
          hideUnlessAuthorized: true,
          approvalView: { content: { label: 'New agent brief', kind: 'markdown' } },
          // AU3 — the approval card's preview of this pending proposal (DL1
          // Interface contract). Identity arg mapping: same field name either side.
          preview: { tool: 'describe_brief_proposal', args: { content: 'content' } },
        },
        get_guide: readGate,
        create_mandate: {
          // Declared here, read by the control plane before it creates a mandate from an approved call (committed-mandate.ts).
          createsMandate: 'create',
          executionMapping: { ...PROPOSAL_SCOPE },
          staticExecution: { action_type: MANDATE_ACTION },
          actionLabel: 'Mandate proposed',
          hideUnlessAuthorized: true,
          // Shown like the mandate screen: limits and scope by the profile's own names.
          approvalView: {
            profile: { label: 'Profile', kind: 'profile' },
            profile_id: { label: 'Version', kind: 'profile-version' },
            limits: { label: 'Limits', kind: 'profile-limits', profileArg: 'profile' },
            scope: { label: 'Scope', kind: 'profile-scope', profileArg: 'profile' },
            intent: { label: 'Intent', kind: 'markdown' },
            mode: { label: 'Mode' },
            duration_hours: { label: 'Valid for (hours)' },
            title: { label: 'Title' },
          },
          preview: { tool: 'describe_mandate_proposal', args: { profile: 'profile', profile_id: 'profile_id', limits: 'limits', scope: 'scope', intent: 'intent', mode: 'mode', duration_hours: 'duration_hours', title: 'title' } },
        },
        // Internal preview tools (DL1): never listed, never callable by an
        // agent (BuiltinTool.internal — enforced in index.ts and
        // tool-proxy.ts); explicitly disabled here too, so a direct call
        // through the normal gate (defence in depth) refuses cleanly instead
        // of falling through to the "not described in manifest" default.
        describe_mandate_proposal: { category: 'disabled' },
        describe_brief_proposal: { category: 'disabled' },
        change_mandate: {
          createsMandate: 'change',
          // The scope check reads `profile` and `mode`: filled in by `prepare` from the
          // signed mandate, never taken from the AI.
          executionMapping: { ...PROPOSAL_SCOPE },
          staticExecution: { action_type: MANDATE_ACTION },
          actionLabel: 'Mandate change proposed',
          hideUnlessAuthorized: true,
          preview: { tool: 'describe_mandate_change', args: { mandate_id: 'mandate_id', change: 'change' }, displayOnly: true },
        },
        describe_mandate_change: { category: 'disabled' },
      },
    } as unknown as BuiltinIntegration['toolGating'],
    tools: [
      {
        name: 'get_guide',
        // DL1 decision 2: stays simulation-only, per-tool (the group no longer is).
        simulationOnly: true,
        description:
          'Start here when the person asks how to begin with Suveren or how to set up their work with it. ' +
          'Simulation mode only: the setup guides — how to interview the person, build the test data, propose ' +
          'mandates and the agent brief, set up the working AI\'s process, and what can make a test misleading. ' +
          'Call without `topic` for the list and the order to follow; then read each topic before doing that step.',
        inputSchema: {
          type: 'object',
          properties: {
            topic: { type: 'string', description: 'The guide to read, e.g. "interview". Omit for the list of topics.' },
          },
          required: [],
        },
        handler: async (args) => {
          if (!isSimulationMode()) return { ...builtinText('Refused: not available outside simulation mode.'), isError: true };
          const guides = loadGuides();
          const systems = connectedSystems(deps.integrationManager);
          const running = new Set(systems.map(s => s.id));
          // Simulated systems this gateway knows but has not started — the person
          // activates them in the gateway; the AI cannot. `isSimulationSafe`
          // (not mere capability) so a connector currently SET to a real mode
          // (e.g. ERP's mode=live) is never listed as something to "activate
          // for the test" — it would just be refused.
          const inactive = getAllManifests()
            .filter(m => deps.integrationManager.isSimulationSafe(m.id) && !running.has(m.id))
            .map(m => m.name);
          const header = guideHeader(systems, inactive);
          const topic = typeof args.topic === 'string' ? args.topic.trim().toLowerCase() : '';
          if (!topic) {
            const list = guides.map((g, i) => `${i + 1}. **${g.topic}** — ${g.summary}`).join('\n');
            return builtinText(`${header}\n\n**Setup guides, in order:**\n\n${list || '- none installed'}\n\nRead each topic with get_guide(topic) before doing that step.`);
          }
          const guide = guides.find(g => g.topic === topic);
          if (!guide) {
            return { ...builtinText(`Unknown topic "${topic}". Topics: ${guides.map(g => g.topic).join(', ') || 'none installed'}.`), isError: true };
          }
          const body = fillGenerated(guide.body.trim(), {
            limits: () => limitsSection(systems.map(s => ({ id: s.id, profile: getProfile(s.profile) as ProfileLike | undefined }))),
            package: () => packageSection(
              deps.integrationManager.getAllTools().find(t => !deps.integrationManager.isBuiltin(t.integrationId) && t.originalName === 'load_simulation'),
            ),
          });
          return builtinText(`${header}\n\n${body}`);
        },
      },
      {
        name: 'set_agent_brief',
        description:
          'Propose a new agent brief — the standing instructions every agent session starts with. `content` ' +
          'replaces the whole brief (markdown, at most 16 KB). A person approves or rejects the proposal; only ' +
          'after approval is the brief replaced, and it applies from the next session. Write the complete brief, ' +
          'not a change to the current one.',
        inputSchema: SET_AGENT_BRIEF_INPUT_SCHEMA,
        validate: briefRefusal,
        handler: async (args) => {
          // Approval can come long after the proposal: check again before writing.
          const refusal = briefRefusal(args);
          if (refusal) return { ...builtinText(`Refused: ${refusal}`), isError: true };
          writeContextFile(args.content as string);
          return builtinText(
            `Agent brief replaced (${Buffer.byteLength(args.content as string, 'utf-8')} bytes). It applies from the next agent session.`,
          );
        },
      },
      {
        name: 'create_mandate',
        description:
          'Propose a new mandate for the person running this gateway — the authority another tool needs (e.g. ' +
          'sales quotes up to a value). Always goes to the person\'s current workspace (their team, or Personal ' +
          'where the account has one) — there is no way to name a different one. A person approves or rejects the ' +
          'proposal; only after approval is the mandate created, exactly as if they had signed it on the mandate ' +
          'screen. Checked against the profile before the proposal: unknown limits, a mode the profile does not ' +
          'allow, or a team where the person may not give this mandate are refused at once. Outside simulation ' +
          'mode, the profile and mode you may propose are themselves limited by your Setup mandate\'s scope ' +
          '— the Setup mandate itself can never be proposed. In a team, who approves above a limit is the team\'s setting: never name or promise an approver ' +
          '(list-authorizations(domain) shows the rule). Create only. ' + BEFORE_PROPOSING,
        inputSchema: CREATE_MANDATE_INPUT_SCHEMA,
        prepare: async (args: Record<string, unknown>) => ({ args: withReadDefaults(await pinVersion(args)) }),
        validate: async (args) => {
          const fixed = proposalTargetRefusal(args);
          // Decision 7: never silent — recorded under Blocked even though
          // this refuses before any proposal exists (`precheckBuiltin`'s
          // short-circuit has no `state` of its own to record through).
          if (fixed) {
            deps.state.denialLog?.record({
              ts: Date.now(), tool: 'create_mandate', integrationId: 'setup', profile: DELEGATION_PROFILE,
              kind: 'bound', detail: fixed.message, who: 'gateway', code: fixed.code,
            });
            return fixed.message;
          }
          const check = await controlPlaneMandate(true, mandateRequest(args));
          return check.ok ? undefined : refusalText(check);
        },
        // A gateway with a device chain: the give goes to the person's phone at once, in the request's place (they give it there or on the card).
        proposed: async (args, proposalId) => { await controlPlaneMandateOffer({ proposalId, tool: 'create', args }); },
        handler: async (args, ctx) => {
          // Approval can come long after the proposal: check the fixed rule again before creating.
          const fixed = proposalTargetRefusal(args);
          if (fixed) return { ...builtinText(`Refused: ${fixed.message}`), isError: true };
          // A gateway with a device chain refuses this (the person gives the mandate on the gateway page from the card).
          const r = await controlPlaneMandate(false, mandateRequest(args), ctx?.committed);
          if (!r.ok) return { ...builtinText(`Refused: ${r.message}`), isError: true };
          return builtinText(
            `Mandate created: ${r.authorizationId} — profile ${r.profileId}, ${r.groupName}, mode ${r.mode}, ` +
            `valid for ${Math.round((r.ttlSeconds ?? 0) / 3600)} h. It is active now.`,
          );
        },
      },
      {
        name: 'change_mandate',
        description: CHANGE_MANDATE_DESCRIPTION,
        inputSchema: CHANGE_MANDATE_INPUT_SCHEMA,
        prepare: async (args: Record<string, unknown>) => prepareChange(deps, args),
        // As create_mandate: the changed mandate goes to the person's phone at once, with its differences.
        proposed: async (args, proposalId) => {
          const read = signedOldMandate(deps, args.mandate_id);
          if ('refusal' in read) return;
          await controlPlaneMandateOffer({ proposalId, tool: 'change', args, old: read.old });
        },
        handler: async (args: Record<string, unknown>, ctx) => {
          // Approval can come long after the proposal: everything is checked again.
          const read = signedOldMandate(deps, args.mandate_id);
          if ('refusal' in read) return { ...builtinText(`Refused: ${read.refusal}`), isError: true };
          const fixed = proposalTargetRefusal({ profile: read.short });
          if (fixed) return { ...builtinText(`Refused: ${fixed.message}`), isError: true };
          const r = await controlPlaneMandate(false, { change: { old: read.old, changes: changesFrom(args), sealedDiff: args.change } }, ctx?.committed);
          if (!r.ok) return { ...builtinText(`Refused: ${r.message}`), isError: true };
          if (r.revokeError && r.oldStoppedLocally) {
            // The change happened: the new mandate is in place and the old one is no
            // longer used on this gateway. Only its revoke at the Authority Server is
            // still open, and the gateway retries it — not a failed action.
            return builtinText(changeRevokePendingText(r.authorizationId!, read.old.authorizationId, r.revokeError, deps.state?.spClient?.url));
          }
          if (r.revokeError) {
            return {
              ...builtinText(`The new mandate ${r.authorizationId} is signed and active, but the old mandate ${read.old.authorizationId} could not be revoked and is still live with its old limits. Tell the person: they should revoke the old one in the gateway. (${r.revokeError})`),
              isError: true,
            };
          }
          return builtinText(
            `Mandate changed: ${r.authorizationId} replaces ${read.old.authorizationId} — profile ${r.profileId}, ${r.groupName}, mode ${r.mode}. It is active now.`,
          );
        },
      }, {
        // Internal, like describe_mandate_proposal: the card's local facts, never listed.
        name: 'describe_mandate_change',
        internal: true,
        description: 'Internal — the local facts on the approval card of a pending change_mandate proposal. Not for agent use.',
        inputSchema: { type: 'object', properties: { mandate_id: { type: 'string' }, change: { type: 'object' } } },
        outputSchema: {
          type: 'object',
          properties: { limitReached: { type: 'array' }, today: { type: 'array' }, waiting: { type: ['number', 'null'] } },
          required: ['limitReached', 'today', 'waiting'],
        },
        handler: async (args: Record<string, unknown>) => builtinStructured({ ...(await changeFacts(deps.state, args.mandate_id, args.change)) }),
      },
      {
        // AU3 internal preview (DL1 Interface contract) — never listed, never
        // callable by an agent. Builds the "What you would sign" card for a
        // pending create_mandate proposal from the SAME args, local data only.
        name: 'describe_mandate_proposal',
        internal: true,
        description: 'Internal — the approval card\'s preview of a pending create_mandate proposal. Not for agent use.',
        inputSchema: CREATE_MANDATE_INPUT_SCHEMA,
        outputSchema: DESCRIBE_MANDATE_PROPOSAL_OUTPUT_SCHEMA,
        handler: async (args) => {
          const resolved = resolveTargetProfile(args.profile);
          if (!resolved) {
            return { ...builtinText(`Refused: unknown profile "${String(args.profile)}".`), isError: true };
          }
          // WS3 (work-plan "Added 2026-10-11 — an account is Personal OR
          // in one team"): `create_mandate` no longer takes `team` — the
          // mandate always goes to the person's active workspace. Read the
          // REAL one from the same dry-run check `create_mandate`'s own
          // `validate` already runs, rather than echoing back anything the
          // AI said (there is nothing left to echo — the field is gone).
          const check = await controlPlaneMandate(true, mandateRequest(args));
          // The version it is given under: the one sealed into the proposal, else the control plane's answer (in a team not always the newest).
          const named = typeof args.profile_id === 'string' ? args.profile_id : check.ok ? check.profileId : undefined;
          const profile = (named ? getProfile(named) : undefined) ?? resolved.profile;
          const targetShortName = resolved.shortName;
          const displayName = profile.name ?? targetShortName;
          // The check could not name the workspace: "Personal" (as always) unless the account has no Personal
          // workspace (a team-only Authority Server), where that would be wrong.
          const workspace = check.ok && check.groupName ? check.groupName : (await hasNoPersonalWorkspace(deps.state)) ? 'not checked' : 'Personal';
          const mode = typeof args.mode === 'string' ? args.mode : '';
          const structured = {
            proposal: `New mandate · ${displayName}`,
            profile_version: `${targetShortName} ${profile.version}`,
            workspace,
            mode,
            valid: formatValidity(args, profile),
            limits: labeledRecord(args.limits, profile.boundsSchema?.fields),
            scope: labeledRecord(args.scope, profile.scopeSchema?.fields),
            title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : null,
            intent: typeof args.intent === 'string' ? args.intent : '',
            checks: delegationChecks(deps, args, targetShortName, displayName),
          };
          return builtinStructured(structured);
        },
      },
      {
        // AU3 internal preview (DL1 Interface contract) — never listed, never
        // callable by an agent. Builds the "New agent brief" diff card.
        name: 'describe_brief_proposal',
        internal: true,
        description: 'Internal — the approval card\'s preview of a pending set_agent_brief proposal. Not for agent use.',
        inputSchema: SET_AGENT_BRIEF_INPUT_SCHEMA,
        outputSchema: DESCRIBE_BRIEF_PROPOSAL_OUTPUT_SCHEMA,
        handler: async (args) => {
          const proposed = typeof args.content === 'string' ? args.content : '';
          const current = readContextFile() ?? '';
          const change = unifiedLineDiff(current, proposed);
          const trimmed = proposed.trim();
          const words = trimmed === '' ? 0 : trimmed.split(/\s+/).length;
          return builtinStructured({ change, words });
        },
      },
    ],
  };
}

/**
 * Seals the version a proposal is checked under into it, as `profile_id`: what the card shows is then what an approval gives, and when
 * the team moved on in between, the approval is refused (`version_changed`), never switched. Always the gateway's own answer: a value the
 * AI sent is dropped. Without an answer nothing is sealed, and the check that follows refuses with the reason.
 */
async function pinVersion(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { profile_id: _sent, ...own } = args;
  if (proposalTargetRefusal(own)) return own;
  const r = await controlPlaneMandate(true, { ...mandateRequest(own), rightsOnly: true });
  return r.ok && r.profileId ? { ...own, profile_id: r.profileId } : own;
}

/**
 * The tool's arguments as the control plane's MandateRequest. No `team` —
 * WS3 dropped that argument; mandate-ceremony.ts's own `team`-omitted
 * fallback (the workspace of the person's Delegation mandate) now always
 * resolves to the active workspace, since an account can only ever be
 * active in one place at a time (decision 1, WS1/WS2 on the Authority
 * Server side).
 */
function mandateRequest(args: Record<string, unknown>): Record<string, unknown> {
  return {
    // The new mandate goes to the workspace of the person's own Setup mandate.
    workspaceOf: DELEGATION_PROFILE,
    profile: args.profile,
    // The version sealed into the proposal (see `pinVersion`): the control plane holds it against its own choice. Absent in an older one.
    ...(args.profile_id !== undefined ? { sealedProfile: String(args.profile_id) } : {}),
    limits: args.limits,
    scope: args.scope,
    intent: args.intent,
    mode: args.mode,
    durationHours: args.duration_hours,
    title: args.title,
  };
}

/**
 * The change went through, but the old mandate's revoke at the Authority Server
 * did not yet: the old one is no longer used on this gateway and the gateway
 * ends it there by itself (approved wording, maintainer 2026-11-20). The id pair
 * and the reason follow for the AI's own record. Exported for its test.
 */
export function changeRevokePendingText(newId: string, oldId: string, revokeError: string, asUrl?: string): string {
  return (
    'The change is in place. The old mandate is no longer used on this computer. ' +
    asHostText('It will be ended on suveren.ai as soon as possible.', asHostOf(asUrl)) +
    ` (New mandate ${newId}, old mandate ${oldId}; ending it there did not go through yet: ${revokeError})`
  );
}
