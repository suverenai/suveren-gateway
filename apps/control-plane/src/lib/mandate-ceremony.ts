/**
 * Creating a mandate on behalf of the signed-in person, from the gateway itself —
 * the same steps the sign page runs in the browser when the person clicks "Sign
 * mandate" (apps/ui/src/pages/AgentReviewPage.tsx handleCommit):
 *
 *   resolve workspace + profile → check rights, limits, scope, mode, duration →
 *   hash → encrypt the intent for the team's approvers → the Authority Server
 *   signs under the person's account → deliver the intent to the MCP server.
 *
 * Used by the `setup__create_mandate` tool (simulation setup S8): the AI proposes,
 * a person approves the proposal, and only then does this run. `check` runs the
 * same validation without creating anything, so the tool can refuse a proposal
 * that could never be created BEFORE a person is asked to approve it.
 *
 * Every Authority Server call goes through the injected `as` — the caller's
 * server-side session — so the AS applies all of its own checks again (team
 * authority gate, commitment modes, bounds against the profile, TTL). The checks
 * here are for a clear refusal up front, never the only line.
 */
import { allowlisted, safeId } from './safe-text';
import {
  allowedCommitmentModes,
  computeBoundsHash,
  computeScopeHash,
  computeIntentHash,
  computeExecutionContextHash,
  computeProfileHash,
  isCommitmentModeAllowed,
  validateBoundsParams,
  validateScopeParams,
  SUPPORTED_VERSIONS,
  type AgentProfile,
} from '@hap/core';
import { readRefusal } from '@hap/core/refusal';
import { carryValues, computeMandateDiff, diffIsEmpty, type MandateDiff } from '@hap/core/mandate-change';
import { atLeastOneBuildRefusal, unmetForMandate } from '@hap/core/scope-rules';
import { chooseVersion, compareProfileVersions, gatewayOutdatedForAi, gatewayOutdatedText, newerWaitsText, profileShortName as shortOf, profileVersion as versionOf, splitByShipped, GATEWAY_OUTDATED, type Outdated, type UpdateBy } from '@hap/core/profile-choice';
import { onlyAdds } from './only-adds';
import { AS_SILENT, shippedUnreadableText, type ShippedProfile } from './shipped-profiles';
import type { MandateGrants, GiveVia, Issued, IssueInput, PreparedGrant, PhoneGive, PhonePrevious } from './mandate-grants';
import { createHash } from 'node:crypto';
import { canonicalize } from '@hap/core';
import { GrantRefusal } from './mandate-grants';
import type { PhoneGiveRecord, PhoneGiveStore } from './phone-give-store';
import type { PersonsWord } from './mandate-grants';
import type { CheckAuth } from './platform-checks';

export interface MandateRequest {
  /**
   * Team id or name, or `"personal"`; absent = resolve via
   * {@link delegationWorkspace} (the workspace of the caller's own
   * Delegation mandate, else personal). `setup__create_mandate` (WS3,
   * work-plan "Added 2026-10-11 — an account is Personal OR in one team")
   * no longer sends this at all, so for that caller it is always absent —
   * which, since an account is active in only one workspace at a time,
   * always resolves to that active workspace. Kept here (not removed) for
   * any other direct caller of this module that still wants to name one
   * explicitly; the Authority Server re-checks membership either way.
   */
  team?: string;
  /**
   * With no `team`: the profile (short name) of the caller's own mandate whose
   * workspace the new mandate goes to — the Setup built-in sends its own
   * profile, declared once in the gateway (builtins/setup.ts). Absent too: the
   * personal workspace. Never a profile name written here.
   */
  workspaceOf?: string;
  /** Full profile id, or the short name ("sales") for its newest version that this gateway ships. */
  profile: string;
  /**
   * The version written into the AI's proposal this request carries out (`profile_id`). Only compared with this gateway's own choice: a
   * proposal from before the gateway wrote it itself may hold one the AI chose. When they differ nothing is given, whoever asks.
   */
  sealedProfile?: string;
  /** Limits (bounds), without `profile` — added here. */
  limits: Record<string, unknown>;
  /** Scope (context). */
  scope?: Record<string, unknown>;
  intent: string;
  mode: string;
  /** Lifetime in hours; absent = the profile's default. */
  durationHours?: number;
  /** Lifetime in seconds — the sign page's own unit. Wins over `durationHours`. */
  ttlSeconds?: number;
  title?: string;
  /** Show the owner's verified name on actions under this mandate (the sign page's checkbox). */
  discloseIdentity?: boolean;
  /** Discovered display names per scope field (value → label). Local only, never signed. */
  contextLabels?: Record<string, Record<string, string>>;
  /** Replace this mandate: after the new one is signed and delivered, it is revoked. */
  replaces?: string;
  /**
   * NOT USED any more (DEC-73): colleagues come from the team's verified member list (lib/team-trust.ts). Was, on a gateway with a device chain: the DIDs of approvers whose identity code the person
   * compared on the screen.
   */
  confirmedApproverDids?: string[];
}

export interface AsResponse { status: number; body: any }
export type AsCall = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<AsResponse>;

export interface EncryptedIntent {
  intentCiphertext: string;
  encryptedKeys: Record<string, { ct: string; enc: string }>;
  approversFrozen: string[];
  intentDisclosureHash: string;
}

export interface CeremonyDeps {
  as: AsCall;
  /**
   * The profile versions this gateway ships with the hash of each copy, as the MCP server loaded them (mcp-bridge.ts
   * `getShippedProfiles`). A mandate is given only under one of them, and only when the Authority Server holds the same copy: the MCP
   * server checks against its own. Throws when it cannot say; then nothing is given.
   */
  shippedProfiles: () => Promise<ShippedProfile[]>;
  /** Who updates this installation (IT manages it: the administrator). Words only. Default: the person. */
  updateBy?: UpdateBy;
  /** The signed-in person (from the login response); null when locked. */
  user: { id: string; did: string } | null;
  encrypt: (intent: string, recipients: Array<{ userId: string; publicKey: string }>) => Promise<EncryptedIntent>;
  deliverGateContent: (args: {
    authorizationId: string;
    boundsHash: string;
    contextHash: string;
    context: Record<string, string | number>;
    contextLabels?: Record<string, Record<string, string>>;
    gateContent: { intent: string };
    path?: string;
  }) => Promise<void>;
  newAuthorizationId: () => string;
  /** Drop a revoked mandate from the MCP server's list now rather than at next login. */
  resyncGates?: () => Promise<unknown>;
  /**
   * Present only on a gateway with SUVEREN_DEVICE_KEYS=on. With a device chain, a mandate is granted on this computer
   * with its check before the Authority Server is asked to sign it (device-keys plan 4.4). Absent or without a chain:
   * the steps below are exactly the ones of every earlier release.
   */
  grants?: MandateGrants;
  /**
   * The unlock password the person typed on the gateway page for THIS give (a computer with the password check key, owner decision
   * 2026-11-30). Only the page routes set it, from their own request body (routes/mandate.ts); the /internal routes never do, so a
   * password check key cannot sign a grant there. A Touch ID key ignores it.
   */
  checkAuth?: CheckAuth;
  /**
   * Where a give on this computer is (device-chain ceremony only), so the page never waits in silence: `touched` once the person's touch
   * was given, `requesting` while the Authority Server is asked, `delivering` while the gate content reaches this gateway. No content.
   */
  progress?: (stage: 'touched' | 'requesting' | 'delivering') => void;
  /** Told the moment the Authority Server ACCEPTED a mandate request of a device-chain ceremony: from here a retry would make a second live mandate. */
  onIssued?: (info: { mandateId: string; /** What the give was made with (the signing path that ran); unset where it is not reported. */ via?: GiveVia }) => void;
  /** The mandate id a NEW mandate must get (chosen when the approval was claimed); undefined: the grant picks one. */
  newMandateId?: () => string | undefined;
  /** This computer's copy of a mandate it holds (limits, scope, intent, end): what a change on the phone shows as the previous version. */
  signedMandate?: (authorizationId: string) => Promise<SignedMandate | null>;
  /**
   * The replaced-mandates record on the MCP server (replaced-mandates.ts): once
   * recorded, the old mandate is no longer honoured on this gateway, and the
   * record is the revoke outbox (replaced-revoke-retry.ts).
   */
  replaced?: {
    record: (authorizationId: string, replacedBy: string) => Promise<void>;
    noteAttempt: (authorizationId: string, error?: string) => Promise<void>;
    clear: (authorizationId: string) => Promise<void>;
  };
}

/** What happened to the replaced mandate after its replacement was delivered. */
export interface RetireResult {
  /** The revoke at the Authority Server did not go through (it is retried). */
  revokeError?: string;
  /** The old mandate is no longer honoured on this gateway (recorded locally). */
  oldStoppedLocally?: boolean;
}

/** Everything `create` needs, resolved and checked. */
export interface MandatePlan {
  groupId: string;
  groupName: string;
  isPersonal: boolean;
  domain: string;
  profile: AgentProfile;
  bounds: Record<string, string | number>;
  context: Record<string, string | number>;
  intent: string;
  mode: 'review' | 'automatic';
  ttlSeconds: number;
  title: string;
  /** Approvers whose public keys the intent is encrypted for (team only). */
  approvers: string[];
  /** The team's settings for this profile as read here (team only); a device-chain gateway puts them into the grant. */
  team: { approvers: string[]; approvals?: number; caps: Record<string, unknown>; eligible?: Array<{ user_id: string; did: string | null }> } | null;
}

/**
 * A refusal has two readers. `message` is for the AI (the fact and the one next step); `person` is the sentence for the person, set
 * wherever `message` speaks to the AI or about the person. The page's routes show `person ?? message` (routes/mandate.ts).
 */
export class MandateRefused extends Error {
  /** `code`: why, in a form a caller can act on without reading the sentence. */
  constructor(message: string, readonly code?: 'profile_not_enabled' | 'not_a_grantor' | 'not_your_mandate' | 'mandate_not_active' | 'no_change' | 'changed_since_proposal' | 'scope_at_least_one' | 'grant_refused' | 'delivery_failed' | 'approval_not_ready' | 'team_limit_exceeded' | 'duration_too_long' | 'phone_holds_other' | 'phone_keeps_change' | 'phone_unchecked' | 'given_already' | typeof GATEWAY_OUTDATED | 'value_needed' | 'profile_differs' | 'does_not_fit' | 'team_settings_unreadable' | 'version_changed', readonly detail?: Record<string, unknown>, readonly person?: string) { super(message); }
}

/**
 * The Authority Server could not take a request now (unreachable, 5xx, 429): the same request is safe to send again. A give waiting on
 * the phone is kept and asked again; everywhere else it is the ordinary refusal it extends.
 */
export class RetryLater extends MandateRefused {}

const INTENT_MAX = 2000; // the mandate screen's limit

/** AI-bound text from outside (a team's or profile's name): the allowlist of lib/safe-text.ts. */
const T = (v: unknown): string => allowlisted(v) ?? 'the team';

/** "30 days" / "12 hours" / "90 minutes" — whole days when it is whole days. */
function durationWords(seconds: number): string {
  if (seconds % 86400 === 0) { const d = seconds / 86400; return `${d} ${d === 1 ? 'day' : 'days'}`; }
  if (seconds % 3600 === 0) { const h = seconds / 3600; return `${h} ${h === 1 ? 'hour' : 'hours'}`; }
  const m = Math.round(seconds / 60);
  return `${m} ${m === 1 ? 'minute' : 'minutes'}`;
}

/**
 * The refusal of a duration above the profile's `ttl.max`, for the AI to pass on: what was asked, the longest
 * possible, in days and in `duration_hours`. Approved 2026-12-29 (text round item 34 A). Exported for its test.
 */
export function durationTooLongText(askedSeconds: number, maxSeconds: number, profileId: string): string {
  // duration_hours is a number of hours, so a maximum under an hour is said as a fraction (never "duration_hours 0").
  const hours = Math.round((maxSeconds / 3600) * 100) / 100;
  return `${durationWords(askedSeconds)} is too long: a mandate under ${profileId} can last at most ${durationWords(maxSeconds)} ` +
    `(duration_hours ${hours}). Nothing was created. Ask the person for ${durationWords(maxSeconds)} or less.`;
}

/** A refusal, in the AI's words or in both readers' (`{ ai, person }`). */
function refuse(said: string | { ai: string; person: string }, code?: MandateRefused['code']): never {
  if (typeof said === 'string') throw new MandateRefused(said, code);
  throw new MandateRefused(said.ai, code, undefined, said.person);
}

function refuseOutdated(why: Outdated, deps: Pick<CeremonyDeps, 'updateBy'>): never {
  return refuse({ ai: gatewayOutdatedForAi(why), person: gatewayOutdatedText(why, deps.updateBy ?? 'person') }, GATEWAY_OUTDATED);
}

/** The person's words of a change that no longer fits what it was made for. Approved with the Change screen (304). */
const ASK_AGAIN = 'The mandate or its area changed after this was proposed. Nothing was signed. Ask for the change again.';
/** A field name that came from outside: letters, digits and `_` only. */
const fieldName = (k: string): string => k.replace(/[^A-Za-z0-9_]/g, '').slice(0, 60) || 'unknown';

type VersionDeps = Pick<CeremonyDeps, 'as' | 'shippedProfiles' | 'updateBy'>;

/** What the Authority Server lists of one area, split by what this gateway ships. Names and ids pass the allowlist (they reach the AI). */
async function versionsOf(deps: VersionDeps, area: string) {
  let shipped: ShippedProfile[];
  try { shipped = await deps.shippedProfiles(); } catch (err) { return refuse(shippedUnreadableText(err, true)); }
  const list = await deps.as('GET', '/api/profiles').catch(() => null);
  if (list?.status !== 200 || !Array.isArray(list.body?.profiles)) return refuse(AS_SILENT);
  const listed = (list.body.profiles as Array<{ id?: unknown; name?: unknown }>).flatMap(p => {
    const id = safeId(p.id);
    if (!id || id !== p.id || shortOf(id) !== shortOf(area)) return [];
    const name = allowlisted(p.name);
    return [{ id, ...(name ? { name } : {}) }];
  });
  return { ...splitByShipped(listed, shipped.map(p => p.id)), shipped };
}

/**
 * The profile a mandate is given under: a short name means the newest version that the Authority Server lists and this gateway ships; a
 * full id is taken as it is, but only when this gateway ships it. Refused here, before anything is signed: the MCP server does not
 * honour a mandate under a version it does not know, nor under another copy of one. `of`: whose version a full id is, for the words.
 */
async function resolveProfile(deps: VersionDeps, requested: string, of: 'version' | 'mandate' = 'version'): Promise<AgentProfile> {
  let id = requested.trim();
  const lists = await versionsOf(deps, id);
  const unknown = `Unknown profile "${requested}".`;
  if (!id.includes('@')) {
    const choice = chooseVersion(id, lists);
    if ('refused' in choice) return choice.refused === GATEWAY_OUTDATED ? refuseOutdated(choice.why, deps) : refuse(unknown);
    id = choice.profile.id;
  } else if (!lists.shipped.some(p => p.id === id)) {
    const listed = lists.notShipped.find(p => p.id === id);
    return listed ? refuseOutdated({ what: of, area: listed.name ?? shortOf(id), version: versionOf(id) }, deps) : refuse(unknown);
  }
  return profileBody(deps, lists, id);
}

/** The profile under this id as the Authority Server has it, when it is the copy this gateway ships; otherwise refused. */
async function profileBody(deps: VersionDeps, lists: Awaited<ReturnType<typeof versionsOf>>, id: string): Promise<AgentProfile> {
  const own = lists.shipped.find(p => p.id === id)?.hash;
  const res = await deps.as('GET', `/api/profiles/${encodeURIComponent(id)}`);
  if (res.status !== 200 || !res.body?.id) refuse(`Unknown profile "${id}".`);
  // The gateway's own copy is what the MCP server checks the mandate against, so the profile_hash sent with the request must be ITS hash
  // (protocol.md, Profile hash). Another body under this id (another id in it, or other content) is refused here, before the touch.
  let same = false;
  try { same = res.body.id === id && computeProfileHash(res.body) === own; } catch { /* not a profile */ }
  if (!same) {
    const area = `${[...lists.profiles, ...lists.notShipped].find(p => p.id === id)?.name ?? shortOf(id)} ${versionOf(id)}`;
    refuse({
      ai: `Blocked: ${area} on the Authority Server and on this gateway are not the same. Tell the person their administrator has to look at it. Nothing else helps until then.`,
      person: `${area} on your Authority Server and on this gateway are not the same. Nothing was given. Ask your administrator to look at it.`,
    }, 'profile_differs');
  }
  return res.body as AgentProfile;
}

/** A team's settings for one version: who may give, and whether somebody saved them for this very version (not carried over). */
interface TeamSettings { config: Record<string, any>; eligible: unknown; grantors: string[] | 'all'; saved: boolean }

const SETTINGS_UNREADABLE = 'The team settings could not be read. Nothing was given. Try again in a moment.';

async function teamSettings(deps: VersionDeps, groupId: string, id: string): Promise<TeamSettings | null> {
  const res = await deps.as('GET', `/api/groups/${encodeURIComponent(groupId)}/profile-config/${encodeURIComponent(id)}`).catch(() => null);
  if (res?.status === 404) return null; // not enabled
  if (res?.status !== 200) return refuse(SETTINGS_UNREADABLE, 'team_settings_unreadable');
  // Only "not found" means not enabled. An answer that is not settings says nothing about the team, so nothing is given on it.
  const config = res.body?.config as Record<string, any> | null | undefined;
  const ids = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string');
  const grantors = config?.grantors ?? config?.approvers;
  if (!config || Array.isArray(config) || !(grantors === 'all' ? config.grantors === 'all' : ids(grantors)) || !(config.approvers === undefined || ids(config.approvers))) {
    return refuse(SETTINGS_UNREADABLE, 'team_settings_unreadable');
  }
  return { config, eligible: res.body.eligible_approvers, grantors, saved: !res.body.inheritedFrom };
}

function refuseNotEnabled(area: string, id: string, group: { name: string }, enabledVersion?: string): never {
  const what = `${area} ${safeId(versionOf(id))}`;
  throw new MandateRefused(
    `${what} is not enabled in "${T(group.name)}". Ask an admin of "${T(group.name)}" to enable ${what} and name who may give its mandates.`,
    'profile_not_enabled', { version: versionOf(id), ...(enabledVersion ? { enabledVersion } : {}) });
}

/**
 * THE place that decides the version of a mandate in a team: a new one, an extension, a change, the AI's proposal, a give on the phone;
 * the picker, the card and the AI's field list ask here too. The newest version the server lists and this gateway ships, when the team
 * enabled it. While it waits for the admin, the newest older one the team enabled, but only when every version after it adds permission
 * and nothing else (lib/only-adds.ts): otherwise the older one may have a hole that was closed since, and nothing is given.
 */
async function teamVersion(deps: VersionDeps, group: { id: string; name: string }, requested: string): Promise<{ profile: AgentProfile; settings: TeamSettings; waits?: { version: string; text: string } }> {
  const lists = await versionsOf(deps, requested);
  const choice = chooseVersion(requested, lists);
  if ('refused' in choice) return choice.refused === GATEWAY_OUTDATED ? refuseOutdated(choice.why, deps) : refuse(`Unknown profile "${requested}".`);
  const newest = choice.profile;
  const area = newest.name ?? safeId(shortOf(newest.id)) ?? 'this area';
  const newestFirst = (a: { id: string }, b: { id: string }) => compareProfileVersions(b.id, a.id);

  const shipped = [...lists.profiles].sort(newestFirst);
  for (const p of [...lists.profiles, ...lists.notShipped].sort(newestFirst)) {
    const settings = await teamSettings(deps, group.id, p.id);
    if (!settings) continue;
    if (!shipped.includes(p)) {
      if (!settings.saved) continue; // only carried over by the server: nobody decided anything about a version this gateway lacks
      // Saved for a version this gateway does not ship: the team's word, so nothing older comes back. Newer than all it ships: update it.
      if (settings.grantors.length > 0 && compareProfileVersions(p.id, newest.id) > 0) return refuseOutdated({ what: 'team', area, version: versionOf(p.id) }, deps);
      return refuseNotEnabled(area, newest.id, group);
    }
    if (settings.grantors.length === 0) return refuseNotEnabled(area, newest.id, group); // nobody may give: nothing older comes back
    const profile = await profileBody(deps, lists, p.id);
    if (p === shipped[0]) return { profile, settings };
    if (!(await mayStay(deps, lists, p.id))) return refuseNotEnabled(area, newest.id, group, versionOf(p.id));
    return { profile, settings, waits: { version: versionOf(newest.id), text: newerWaitsText(area, versionOf(newest.id), T(group.name)) } };
  }
  return refuseNotEnabled(area, newest.id, group);
}

/** May a mandate be given or extended under this older version? Only when every later one this gateway ships adds and nothing else. */
async function mayStay(deps: VersionDeps, lists: Awaited<ReturnType<typeof versionsOf>>, id: string): Promise<boolean> {
  const own = await profileBody(deps, lists, id);
  for (const later of lists.profiles.filter(p => compareProfileVersions(p.id, id) > 0)) {
    if (!onlyAdds(own, await profileBody(deps, lists, later.id))) return false;
  }
  return true;
}

/**
 * A plain renewal keeps its mandate's version, so in a team that version must pass the same rule as a new mandate, and the person must be
 * one of those who may give it now. Refused before anything is signed or sent; where the team is on a newer version, Edit moves the
 * mandate there. A personal account is not asked anything.
 */
async function checkRenewal(req: Pick<RenewRequest, 'groupId' | 'profileId'>, deps: CeremonyDeps): Promise<void> {
  const team = await teamOf(deps, req.groupId);
  if (!team) return;
  const now = await resolveWorkspaceAndRight({ team: team.id, profile: shortOf(req.profileId) }, deps);
  if (compareProfileVersions(req.profileId, now.profile.id) > 0) refuseNotEnabled(now.name, req.profileId, team);
  const why = await editFirst(deps, now, req.profileId);
  if (why) refuse(why, 'version_changed');
}

/** Why a mandate on this version cannot be extended as it is, or null: the team is on a newer one that does more than add permission. */
async function editFirst(deps: VersionDeps, now: { name: string; profile: AgentProfile }, held: string): Promise<string | null> {
  if (compareProfileVersions(held, now.profile.id) >= 0) return null;
  const lists = await versionsOf(deps, held);
  if (!lists.profiles.some(p => p.id === held)) return null; // not listed or not shipped: resolveProfile says why
  if (await mayStay(deps, lists, held)) return null;
  const v = safeId(versionOf(now.profile.id));
  return `Your team uses ${now.name} ${v} now, and this mandate is on ${safeId(versionOf(held))}. Nothing was extended. Choose Edit on the mandate to move it to ${v}.`;
}

/** The team a mandate belongs to, or null for the personal workspace. */
async function teamOf(deps: VersionDeps, groupId: string): Promise<{ id: string; name: string } | null> {
  const res = await deps.as('GET', '/api/groups').catch(() => null);
  if (res?.status !== 200 || !Array.isArray(res.body?.groups)) return refuse('Your workspaces could not be read. Nothing was changed. Try again in a moment.');
  const group = (res.body.groups as Array<{ id: string; name: string; isPersonal?: boolean }>).find(g => g.id === groupId);
  if (!group) return refuse('This mandate belongs to a workspace you are not in.');
  return group.isPersonal ? null : group;
}

function scalarRecord(label: string, value: unknown): Record<string, string | number> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) refuse(`\`${label}\` must be an object.`);
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'string' && typeof v !== 'number') refuse(`\`${label}.${fieldName(k)}\` must be a string or a number.`);
    out[k] = v as string | number;
  }
  return out;
}

/**
 * The approvers' public keys, from the AS's
 * `GET /api/groups/:id/profile-config/:profileId/approvers/pubkeys`, which answers
 * `{ pubkeys: { <userId>: <base64 key> } }`.
 */
export function approverPubkeys(body: unknown): Array<{ userId: string; publicKey: string }> {
  const map = (body as { pubkeys?: unknown })?.pubkeys;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  return Object.entries(map as Record<string, unknown>)
    .filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].length > 0)
    .map(([userId, publicKey]) => ({ userId, publicKey }));
}

/**
 * The workspace of the person's active mandate(s) under `workspaceOf` (the
 * caller's own profile — Setup's): that one when they all sit in one
 * workspace, the personal workspace when there are none (or no profile is
 * named), and a refusal naming the workspaces when there are several — the AI
 * must then say which (`team`), never guess.
 */
async function delegationWorkspace<G extends { id: string; name: string; isPersonal?: boolean }>(
  deps: CeremonyDeps,
  groups: G[],
  workspaceOf: string | undefined,
): Promise<G | undefined> {
  const personal = groups.find(g => g.isPersonal);
  if (!workspaceOf) return personal;
  const mine = await deps.as('GET', '/api/mandates/mine?status=active');
  const rows = (mine.status === 200 ? mine.body?.mandates ?? [] : []) as Array<{ profileId?: string; groupId?: string }>;
  const own = shortOf(workspaceOf);
  const ids = new Set(rows.filter(r => r.profileId && shortOf(r.profileId) === own && r.groupId).map(r => r.groupId!));
  const found = groups.filter(g => ids.has(g.id));
  if (found.length === 0) return personal;
  if (found.length === 1) return found[0];
  const names = found.map(g => (g.isPersonal ? 'the personal workspace' : `"${T(g.name)}"`)).join(', ');
  refuse(`Setup mandates exist in several workspaces (${names}): say which in \`team\` — a team's name, or "personal".`);
}

/** A team-only account in no team (approved wording, 2026-12-10). */
const NO_TEAM_YET = 'No workspace found for this account. Ask its administrator to add it to the team.';

/** The account's active team (`GET /api/groups/me`), as an entry of `groups`; undefined when it has none. */
async function activeTeamOf<G extends { id: string }>(deps: CeremonyDeps, groups: G[]): Promise<G | undefined> {
  const me = await deps.as('GET', '/api/groups/me');
  const id = me.status === 200 ? (me.body?.group as { id?: unknown } | null | undefined)?.id : undefined;
  return typeof id === 'string' ? groups.find(g => g.id === id) : undefined;
}

/** The workspace, the profile and the person's right to give it — everything before limits and scope. */
export async function resolveWorkspaceAndRight(req: Pick<MandateRequest, 'team' | 'profile' | 'sealedProfile' | 'workspaceOf'>, deps: CeremonyDeps) {
  const user = deps.user;
  if (!user) refuse('The gateway is not signed in.');

  // Workspace: a named team, or — unnamed — where the person's Delegation
  // mandate lives. That mandate is the person's "AI may set up mandates for me
  // here"; creating in another workspace sends the new mandate's review
  // requests to a queue the person is not looking at (found 2026-10-05).
  const groupsRes = await deps.as('GET', '/api/groups');
  const groups = (groupsRes.body?.groups ?? []) as Array<{ id: string; name: string; isPersonal?: boolean; allowLazyEnable?: boolean }>;
  // A team-only Authority Server (self-hosted) gives an account no personal workspace: there, "personal" or "no
  // workspace named" means the account's active team. An account that has a personal workspace (every hosted one)
  // never reaches this.
  const teamOnly = groupsRes.status === 200 && Array.isArray(groupsRes.body?.groups) && !groups.some(g => g.isPersonal);
  const activeTeam = teamOnly ? await activeTeamOf(deps, groups) : undefined;
  if (teamOnly && req.team === 'personal') {
    refuse(activeTeam
      ? `There is no personal workspace here. Leave out \`team\` and the mandate goes to "${activeTeam.name}".`
      : NO_TEAM_YET);
  }
  const group = req.team === 'personal'
    ? groups.find(g => g.isPersonal)
    : req.team
      ? groups.find(g => !g.isPersonal && (g.id === req.team || g.name === req.team))
      : (await delegationWorkspace(deps, groups, req.workspaceOf)) ?? activeTeam;
  if (!group) refuse(req.team && req.team !== 'personal' ? `You are not a member of a team "${req.team}".` : teamOnly ? NO_TEAM_YET : 'No personal workspace found.');
  const isPersonal = !!group.isPersonal;

  const team = isPersonal ? null : await teamVersion(deps, group, req.profile.trim().includes('@') ? shortOf(req.profile.trim()) : req.profile.trim());
  const profile = team?.profile ?? await resolveProfile(deps, req.profile);
  const name = allowlisted(profile.name) ?? safeId(shortOf(profile.id)) ?? 'this area';
  if (req.sealedProfile !== undefined) {
    const now = team ? profile : req.profile.includes('@') ? await resolveProfile(deps, shortOf(req.profile.trim())) : profile;
    if (req.sealedProfile !== now.id) {
      const v = safeId(versionOf(now.id));
      const asked = shortOf(req.sealedProfile) === shortOf(now.id) ? versionOf(req.sealedProfile) : '';
      refuse({
        ai: `${team ? `Your team uses ${name} ${v}` : `${name} ${v} is used`} now, so this proposal no longer fits. Nothing was given. Propose the mandate again.`,
        person: `This proposal is for ${/^[0-9.]{1,12}$/.test(asked) ? `${name} ${asked}` : 'another version'}, but ${v} is used now. Nothing was given. Ask your AI to propose it again.`,
      }, 'version_changed');
    }
  }
  // A version named in full is the one the person was shown. When it is not the team's (any more), nothing is switched under them.
  if (team && req.profile.includes('@') && req.profile.trim() !== profile.id) {
    refuse(`Your team uses ${name} ${safeId(versionOf(profile.id))} now. Nothing was given. Start again, so you see what you sign.`, 'version_changed');
  }

  // Rights — the Authority Server's team authority gate, up front.
  let approvers: string[] = [];
  let teamCaps: Record<string, unknown> = {};
  let teamApprovals: number | undefined;
  let teamEligible: Array<{ user_id: string; did: string | null }> | undefined;
  if (team) {
    const { config, eligible, grantors } = team.settings;
    approvers = config.approvers ?? [];
    teamCaps = config.caps ?? {};
    teamApprovals = typeof config.approvals === 'number' ? config.approvals : undefined;
    teamEligible = Array.isArray(eligible) ? eligible : undefined;
    // Who may give this mandate is `grantors`; `approvers` only decide above-cap actions, and a team may have none.
    if (grantors !== 'all' && !grantors.includes(user.id)) refuse({
      ai: `Only ${name}'s approvers in "${T(group.name)}" can give this mandate, and the signed-in person is not one of them.`,
      person: `Only the people your team named for ${name} can give this mandate. Ask a team admin to add you.`,
    }, 'not_a_grantor');
  }
  return { user, group, isPersonal, profile, name, approvers, teamCaps, teamApprovals, teamEligible, ...(team?.waits ? { waits: team.waits } : {}) };
}

/**
 * Only the team authority gate: may the signed-in person give a mandate for this profile in this
 * workspace? Throws {@link MandateRefused} (with a code) when not — so the gateway can tell a person,
 * before anything is proposed, that a team admin must enable a profile.
 */
export async function checkMandateRight(
  req: Pick<MandateRequest, 'team' | 'profile'>,
  deps: CeremonyDeps,
): Promise<{ groupName: string; profileId: string; waits?: { version: string; text: string } }> {
  const r = await resolveWorkspaceAndRight(req, deps);
  return { groupName: r.group.name, profileId: r.profile.id, ...(r.waits ? { waits: r.waits } : {}) };
}

/** What the page shows for one area of a team before anything is filled in: the version to give, or why there is none. */
export type TeamAreaVersion =
  | { profileId: string; waits?: { version: string; text: string }; /** With `held`: it cannot be extended on its own version; this says why and what to do. */ editFirst?: string }
  | { code: string; message: string; version?: string; enabledVersion?: string };

/**
 * For the picker, the card, Edit, Give again and Extend: {@link teamVersion} for each area of a team, asked once per area. `held`: the
 * version of the mandate it is for; one the team does not have enabled any more is refused, never moved back.
 */
export async function teamAreaVersions(team: string, areas: string[], deps: CeremonyDeps, held?: string): Promise<Record<string, TeamAreaVersion>> {
  const reads = new Map<string, Promise<AsResponse>>();
  const once: AsCall = (method, path, body) => {
    if (method !== 'GET') return deps.as(method, path, body);
    const r = reads.get(path) ?? deps.as(method, path);
    reads.set(path, r);
    return r;
  };
  const d = { ...deps, as: once };
  const entries = await Promise.all(areas.map(async (area): Promise<[string, TeamAreaVersion]> => {
    try {
      const r = await resolveWorkspaceAndRight({ team, profile: area }, d);
      if (held && compareProfileVersions(held, r.profile.id) > 0) {
        await resolveProfile(d, held, 'mandate');
        refuseNotEnabled(r.name, held, r.group);
      }
      const edit = held ? await editFirst(d, r, held) : null;
      return [area, { profileId: r.profile.id, ...(r.waits ? { waits: r.waits } : {}), ...(edit ? { editFirst: edit } : {}) }];
    } catch (err) {
      if (!(err instanceof MandateRefused)) throw err;
      return [area, { code: err.code ?? 'refused', message: err.person ?? err.message, ...(err.detail ?? {}) }];
    }
  }));
  return Object.fromEntries(entries);
}

/**
 * A bound the profile marks `required` and gives a `default` is filled with that default when the
 * request leaves it out (hap-core's validation ignores defaults). Generic: read from the profile
 * schema only. A value the request did set, 0 included, is never changed.
 */
export function fillRequiredDefaults<T extends Record<string, unknown>>(limits: T, profile: { boundsSchema?: { fields?: Record<string, unknown> } }): T {
  const out: Record<string, unknown> = { ...limits };
  for (const [field, def] of Object.entries(profile.boundsSchema?.fields ?? {})) {
    const d = def as { required?: boolean; default?: unknown } | undefined;
    if (d?.required === true && out[field] === undefined && d.default !== undefined && d.default !== null) out[field] = d.default;
  }
  return out as T;
}

/**
 * The request for an AI's proposed mandate as the card on this computer sends it (apps/ui lib/card-give.tsx `giveRequestFromProposal`):
 * the area's own version, every limit and scope field it has a default for filled in, the verified name shown as on the card. The
 * give offered to the phone is then the very one the card would give, and the card can wait for it.
 */
export async function asCardSends(req: MandateRequest, deps: CeremonyDeps): Promise<MandateRequest> {
  const { profile } = await resolveWorkspaceAndRight(req, deps);
  const fill = (values: unknown, schema: unknown): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...(values && typeof values === 'object' && !Array.isArray(values) ? values : {}) };
    for (const [k, def] of Object.entries((schema as { fields?: Record<string, { default?: unknown }> } | undefined)?.fields ?? {})) {
      const d = def?.default;
      if (k !== 'profile' && k !== 'path' && out[k] === undefined && (typeof d === 'string' || (typeof d === 'number' && Number.isFinite(d)))) out[k] = d;
    }
    return out;
  };
  return { ...req, profile: profile.id, limits: fill(req.limits, profile.boundsSchema) as MandateRequest['limits'], scope: fill(req.scope, profile.scopeSchema) as MandateRequest['scope'], discloseIdentity: true };
}

/** Validate the request and resolve everything needed — creates nothing. */
export async function planMandate(req: MandateRequest, deps: CeremonyDeps): Promise<MandatePlan> {
  const { user, group, isPersonal, profile, name, approvers, teamCaps, teamApprovals, teamEligible } = await resolveWorkspaceAndRight(req, deps);

  // Limits and scope against the profile.
  const bounds = { ...fillRequiredDefaults(scalarRecord('limits', req.limits), profile), profile: profile.id };
  const bv = validateBoundsParams(bounds as never, profile);
  const errors = [...bv.errors];
  for (const [field, value] of Object.entries(bounds)) {
    const bt = profile.boundsSchema?.fields[field]?.boundType as { kind?: string; values?: string[] } | undefined;
    if (bt?.kind === 'enum' && Array.isArray(bt.values) && !bt.values.includes(String(value))) {
      errors.push(`Field "${field}" must be one of ${bt.values.join(', ')}.`);
    }
    // A profile-declared ceiling on what a mandate may grant (e.g. reporting@0.2
    // read_max_age_days: 366) — refused here, before any proposal exists.
    const maximum = (profile.boundsSchema?.fields[field] as { maximum?: unknown } | undefined)?.maximum;
    if (typeof maximum === 'number' && typeof value === 'number' && value > maximum) {
      errors.push(`Field "${field}" may be at most ${maximum}.`);
    }
  }
  // A team's cap on a limit the gateway enforces itself must be set on the mandate; the Authority Server
  // refuses it otherwise. Say so now, before the person is asked to approve something that cannot be created.
  for (const [field, cap] of Object.entries(teamCaps)) {
    const def = profile.boundsSchema?.fields[field] as { enforcedBy?: string } | undefined;
    if (def?.enforcedBy !== 'gatekeeper' || bounds[field as keyof typeof bounds] !== undefined) continue;
    const value = typeof cap === 'object' && cap !== null ? (cap as { value?: unknown }).value : cap;
    errors.push(`"${T(group.name)}" requires limit "${field}" on this mandate: set it in \`limits\`, at most ${typeof value === 'number' ? value : (allowlisted(value) ?? 'the team\'s cap')}.`);
  }
  const context = scalarRecord('scope', req.scope);
  errors.push(...validateScopeParams(context as never, profile).errors);
  if (errors.length) refuse(`The mandate does not fit profile ${safeId(profile.id)}: ${errors.join(' ')}`, 'does_not_fit');
  // The profile's `scopeSchema.atLeastOne`: while the limits allow a listed action,
  // an empty group would mean "no limit" (scope-rules.ts). Never reaches the AS.
  const unmet = unmetForMandate(profile, context, bounds);
  if (unmet.length) refuse(atLeastOneBuildRefusal(profile, unmet[0]), 'scope_at_least_one');

  if (!isCommitmentModeAllowed(profile, req.mode)) {
    refuse(`Profile ${safeId(profile.id)} allows mode ${allowedCommitmentModes(profile).join(' or ') || 'none'}, not "${req.mode}".`);
  }

  const ttlSeconds = req.ttlSeconds !== undefined
    ? req.ttlSeconds
    : req.durationHours === undefined ? profile.ttl.default : Math.round(req.durationHours * 3600);
  if (!(ttlSeconds > 0)) refuse('`duration_hours` must be positive.');
  // Never cut: a duration above the profile's maximum is refused with the longest possible (owner decision 2026-12-29).
  if (ttlSeconds > profile.ttl.max) refuse({
    ai: durationTooLongText(ttlSeconds, profile.ttl.max, safeId(profile.id) ?? 'this profile'),
    person: `This mandate can last at most ${durationWords(profile.ttl.max)}. Choose ${durationWords(profile.ttl.max)} or less.`,
  }, 'duration_too_long');

  const intent = typeof req.intent === 'string' ? req.intent.trim() : '';
  if (!intent) refuse('`intent` is required — the why, goal and watch-outs, in the person\'s words.');
  if (intent.length > INTENT_MAX) refuse(`\`intent\` is ${intent.length} characters; the limit is ${INTENT_MAX}.`);

  return {
    groupId: group.id,
    groupName: group.name,
    isPersonal,
    domain: isPersonal ? 'owner' : user.id,
    profile,
    bounds,
    context,
    intent,
    mode: req.mode as 'review' | 'automatic',
    ttlSeconds,
    title: (req.title ?? '').trim() || `${name} (proposed by AI)`,
    approvers,
    team: isPersonal ? null : { approvers, ...(teamApprovals !== undefined ? { approvals: teamApprovals } : {}), caps: teamCaps, ...(teamEligible ? { eligible: teamEligible } : {}) },
  };
}

/**
 * Retire a mandate after its replacement is signed AND delivered — never before,
 * so a failed delivery can never leave the person with no mandate at all.
 *
 * First the old mandate stops being honoured on this gateway (the local record,
 * replaced-mandates.ts): from that moment only the new limits apply here, even
 * while the Authority Server still serves the old one. Then the revoke at the
 * AS. A failed revoke is returned, never swallowed, and stays in the record so
 * replaced-revoke-retry.ts retries it until the AS confirms.
 */
async function retireReplaced(oldId: string, newId: string, deps: CeremonyDeps): Promise<RetireResult> {
  let oldStoppedLocally = false;
  if (deps.replaced) {
    try {
      await deps.replaced.record(oldId, newId);
      oldStoppedLocally = true;
    } catch (err) {
      console.error('[Control Plane] could not record the replaced mandate locally:', err instanceof Error ? err.message : err);
    }
  }
  const revokeError = await revokeReplaced(oldId, newId, deps);
  if (revokeError) {
    if (oldStoppedLocally) await deps.replaced!.noteAttempt(oldId, revokeError).catch(() => {});
    return { revokeError, ...(oldStoppedLocally ? { oldStoppedLocally } : {}) };
  }
  if (oldStoppedLocally) await deps.replaced!.clear(oldId).catch(() => {});
  void deps.resyncGates?.().catch(() => {});
  return {};
}

/** One revoke attempt at the AS. Undefined = done (revoked now, or already). */
export async function revokeReplaced(oldId: string, newId: string, deps: Pick<CeremonyDeps, 'as'>): Promise<string | undefined> {
  let res: AsResponse;
  try {
    res = await deps.as('POST', `/api/authorizations/${encodeURIComponent(oldId)}/revoke`, { reason: `Replaced by ${newId}` });
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  // Already revoked (409) is what was wanted.
  if (res.status >= 300 && res.status !== 409) return readRefusal(res.body, `status ${res.status}`).message;
  return undefined;
}

/** Create the mandate the plan describes (and retire the one it replaces). Returns its authorization id. */
export async function createMandate(req: MandateRequest, deps: CeremonyDeps): Promise<{ authorizationId: string; plan: MandatePlan } & RetireResult> {
  const plan = await planMandate(req, deps);
  const user = deps.user!;
  // A device chain: the mandate is granted on this computer with its check first, then requested (device-keys plan 4.4).
  if (deps.grants?.active()) return createGranted(req, plan, deps);

  const boundsHash = computeBoundsHash(plan.bounds as never, plan.profile);
  const scopeHash = computeScopeHash(plan.context as never, plan.profile);
  const intentHash = computeIntentHash(plan.intent);
  // v0.8: the hash of the profile's executionContextSchema, not of per-call values.
  const ecHash = computeExecutionContextHash(plan.profile);

  // Encrypt the intent for the team's approvers, like the sign page (eager, so a
  // cap tightened later still has the record).
  let enc: EncryptedIntent | undefined;
  if (!plan.isPersonal) {
    const keys = await deps.as(
      'GET',
      `/api/groups/${encodeURIComponent(plan.groupId)}/profile-config/${encodeURIComponent(plan.profile.id)}/approvers/pubkeys`,
    );
    const recipients = approverPubkeys(keys.body);
    if (recipients.length > 0) enc = await deps.encrypt(plan.intent, recipients);
  }

  const authorizationId = deps.newAuthorizationId();
  const res = await deps.as('POST', '/api/as/mandate', {
    authorization_id: authorizationId,
    profile_id: plan.profile.id,
    profile_hash: computeProfileHash(plan.profile),
    // v0.8: every version this gateway verifies and enforces, newest first
    // (protocol.md → Version negotiation, rule 1). Today's 0.7 AS issues 0.7,
    // a 0.8 AS issues 0.8 — the gateway reads each under its own rules.
    supported_versions: [...SUPPORTED_VERSIONS],
    bounds: plan.bounds,
    bounds_hash: boundsHash,
    scope_hash: scopeHash,
    domain: plan.domain,
    did: user.did,
    mandate_owners: [{ did: user.did }],
    gate_content_hashes: { intent: intentHash },
    execution_context_hash: ecHash,
    group_id: plan.groupId,
    ttl: plan.ttlSeconds,
    commitment_mode: plan.mode,
    title: plan.title,
    intent_ciphertext: enc?.intentCiphertext,
    encrypted_keys: enc?.encryptedKeys,
    approvers_frozen: enc?.approversFrozen,
    intent_disclosure_hash: enc?.intentDisclosureHash,
    ...(req.replaces ? { replaces: req.replaces } : {}),
    ...(req.discloseIdentity !== undefined ? { disclose_identity: req.discloseIdentity } : {}),
  });
  if (res.status >= 300) {
    refuse(`The Authority Server refused the mandate: ${readRefusal(res.body, `status ${res.status}`).message}`);
  }

  try {
    await deps.deliverGateContent({
      authorizationId,
      boundsHash,
      contextHash: scopeHash,
      context: plan.context,
      ...(req.contextLabels && Object.keys(req.contextLabels).length > 0 ? { contextLabels: req.contextLabels } : {}),
      gateContent: { intent: plan.intent },
    });
  } catch (err) {
    // Same rule as the sign page: a mandate whose intent never reached the
    // gateway must not stay active.
    await deps.as('POST', `/api/authorizations/${encodeURIComponent(authorizationId)}/revoke`, {
      reason: 'Auto-revoked: gate content delivery failed',
    }).catch(() => {});
    refuse(`The mandate was signed but its intent could not be delivered to the gateway, so it was revoked. (${err instanceof Error ? err.message : String(err)})`, 'delivery_failed');
  }
  const retired = req.replaces ? await retireReplaced(req.replaces, authorizationId, deps) : {};
  return { authorizationId, plan, ...retired };
}

/** A refusal of the grant, in the ceremony's own words: the code and, for an approver's identity code, the people to compare. */
function grantRefused(err: unknown): never {
  if (err instanceof GrantRefusal) {
    throw new MandateRefused(err.message, 'grant_refused', { grantCode: err.code, ...err.extra });
  }
  throw err;
}

/** Will the Authority Server put the owner's verified name on the mandate? It stamps `subjects` for a verified identity the person (or their standing choice) discloses; the grant covers the result. */
async function subjectsDisclosed(deps: CeremonyDeps, discloseIdentity: boolean | undefined): Promise<boolean> {
  const r = await deps.as('GET', '/api/users/me/identity-disclosure');
  if (r.status !== 200) refuse('The Authority Server did not say whether your verified name is shown, so the mandate was not granted.');
  return r.body?.verified === true && (discloseIdentity === true || r.body?.always === true);
}

/**
 * The same ceremony for a gateway with a device chain (device-keys plan 4.4): the mandate is built here with the
 * team's approvers, caps and count, granted on this computer with its check (a Touch ID touch), its sealed body
 * stored, and only then requested from the Authority Server, which signs exactly what was granted or refuses.
 * Nothing falls back to a mandate without a grant. A change of an existing mandate is a new version under the
 * same mandate id; the Authority Server ends the older authorization when the new one is issued.
 */
/** Everything the request of a granted mandate needs besides the grant itself. */
interface GrantedContext {
  req: MandateRequest;
  plan: MandatePlan;
  authorizationId: string;
  profileHash: string;
  boundsHash: string;
  scopeHash: string;
  intentHash: string;
  ecHash: string;
  enc?: EncryptedIntent;
  issueInput: Parameters<MandateGrants['issue']>[0];
}

/** The hashes, the intent sealed to the approvers and the input of the grant: computed once, the same for a give here and on the phone. */
async function grantedContext(req: MandateRequest, plan: MandatePlan, deps: CeremonyDeps): Promise<GrantedContext> {
  const user = deps.user!;
  const boundsHash = computeBoundsHash(plan.bounds as never, plan.profile);
  const scopeHash = computeScopeHash(plan.context as never, plan.profile);
  const intentHash = computeIntentHash(plan.intent);
  const ecHash = computeExecutionContextHash(plan.profile);
  const profileHash = computeProfileHash(plan.profile);

  let enc: EncryptedIntent | undefined;
  if (!plan.isPersonal) {
    const keys = await deps.as('GET', `/api/groups/${encodeURIComponent(plan.groupId)}/profile-config/${encodeURIComponent(plan.profile.id)}/approvers/pubkeys`);
    const recipients = approverPubkeys(keys.body);
    if (recipients.length > 0) enc = await deps.encrypt(plan.intent, recipients);
  }
  const disclosed = await subjectsDisclosed(deps, req.discloseIdentity);

  const authorizationId = deps.newAuthorizationId();
  const preChosenMandateId = deps.newMandateId?.();
  const issueInput: Parameters<MandateGrants['issue']>[0] = {
    ownUserId: user.id, ownDid: user.did, groupId: plan.groupId, isPersonal: plan.isPersonal, profile: plan.profile,
    bounds: plan.bounds as Record<string, string | number>, scope: plan.context, intent: plan.intent, title: plan.title, mode: plan.mode, ttlSeconds: plan.ttlSeconds,
    authorizationId, ...(req.replaces ? { replaces: req.replaces } : {}),
    ...(preChosenMandateId ? { mandateId: preChosenMandateId } : {}),
    hashes: { profile: profileHash, bounds: boundsHash, scope: scopeHash, intent: intentHash, executionContext: ecHash },
    ...(enc ? { intentDisclosureHash: enc.intentDisclosureHash } : {}),
    subjectsDisclosed: disclosed, team: plan.team,
    ...(req.confirmedApproverDids ? { confirmedApproverDids: req.confirmedApproverDids } : {}),
    as: deps.as,
  };
  return { req, plan, authorizationId, profileHash, boundsHash, scopeHash, intentHash, ecHash, ...(enc ? { enc } : {}), issueInput };
}

async function createGranted(req: MandateRequest, plan: MandatePlan, deps: CeremonyDeps): Promise<{ authorizationId: string; plan: MandatePlan; revokeError?: string }> {
  const ctx = await grantedContext(req, plan, deps);
  let issued: Issued;
  try {
    issued = await deps.grants!.issue(ctx.issueInput, { onTouched: () => deps.progress?.('touched'), ...(deps.checkAuth ? { auth: deps.checkAuth } : {}) });
  } catch (err) { return grantRefused(err); }
  return requestGranted(ctx, issued, deps);
}

// ─── give on the phone (device-keys plan 4.4 "Transport", DEC-86) ──────────────

/** What the ceremony keeps of a give waiting on the phone: the context without its functions (it is sealed in the vault, see phone-give-store.ts). */
type StoredContext = Omit<GrantedContext, 'issueInput'>;

/**
 * Prepare the give for the person's phone instead of granting it here (a computer without a check key, or the person chose the phone):
 * the same plan and the same grant members as `createMandate` on this gateway, sealed to the person's devices. Nothing is requested from
 * the Authority Server until the phone's grant is here and matches (`pollPhoneGive`). The wait is kept in the vault across a restart.
 */
export async function giveOnPhone(req: MandateRequest, deps: CeremonyDeps, o: { proposalId?: string; /** The words that are the person's, although this give carries out an AI proposal (edited before signing). */ personsWords?: PersonsWord[]; requestContext?: Record<string, unknown> } = {}): Promise<{ mandateId: string; mandateVersion: number; expiresAt: number }> {
  if (!deps.grants?.active()) refuse('This gateway has no device chain, so there is no phone to give the mandate on.');
  return o.proposalId ? oneAtATime(o.proposalId, () => sendGive(req, deps, o)) : sendGive(req, deps, o);
}

async function sendGive(req: MandateRequest, deps: CeremonyDeps, o: { proposalId?: string; personsWords?: PersonsWord[]; requestContext?: Record<string, unknown> }): Promise<{ mandateId: string; mandateVersion: number; expiresAt: number }> {
  const plan = await planMandate(req, deps);
  const ctx = await grantedContext(req, plan, deps);
  let proposalId = o.proposalId;
  if (proposalId) {
    // One give per AI proposal: the phone shows one card for it, and the Authority Server cannot withdraw a prepared give. So the one
    // already waiting is the answer when it says exactly what was confirmed here, and anything else is refused: the person must never
    // find on the phone something other than what they last saw on the computer, nor two cards of which only one works.
    await refuseIfGiven(proposalId, deps);
    let waiting = deps.grants!.phoneGives.byProposal(proposalId);
    // Past its own end the phone offers it no more, and it could never be given.
    if (waiting && (waiting.record.give as unknown as PhoneGive).expiresAt <= deps.grants!.phoneGives.nowSeconds()) {
      deps.grants!.phoneGives.drop(waiting.mandateId);
      waiting = null;
    }
    if (waiting) {
      const g = waiting.record.give as unknown as PhoneGive;
      const theOneWaiting = { mandateId: waiting.mandateId, mandateVersion: g.mandateVersion, expiresAt: g.expiresAt };
      const same = await sameGive(waiting.record, ctx.issueInput, deps);
      // Not when its request was decided (rejected on the phone): the phone shows that give no more, so waiting for it would wait for
      // nothing. Only the Authority Server's plain answer counts; "not found" does not.
      if (same && !(await proposalDecided(proposalId, deps))) return theOneWaiting;
      if (!(await dropWaitingIfProposalEnded(waiting.mandateId, deps))) {
        if (same) return theOneWaiting; // the phone's grant is stored already: it is finished, never given twice
        return g.op === 'change' ? refuse(PHONE_KEEPS_CHANGE, 'phone_keeps_change') : refuse(PHONE_HOLDS_OTHER, 'phone_holds_other');
      }
    }
    // A request that is closed (the person rejected the earlier version on the phone): this is the person's own give. Under the closed
    // request the phone would not show it.
    if (await proposalDecided(proposalId, deps)) proposalId = undefined;
  }
  // A change from the Change screen: the Authority Server keeps one per version, so the same change sent again is the one already waiting.
  if (req.replaces) {
    const store = deps.grants!.phoneGives;
    for (const { mandateId } of store.list()) {
      const record = store.get(mandateId);
      const g = record?.give as unknown as PhoneGive | undefined;
      if (!record || !g || g.op !== 'change' || record.proposalId !== proposalId || g.expiresAt <= store.nowSeconds()) continue;
      if ((record.ctx as { req?: { replaces?: unknown } }).req?.replaces !== req.replaces) continue;
      if (await sameGive(record, ctx.issueInput, deps)) return { mandateId, mandateVersion: g.mandateVersion, expiresAt: g.expiresAt };
    }
  }
  let give: PhoneGive;
  try {
    give = await deps.grants!.sendToPhone(ctx.issueInput, {
      title: plan.title,
      workspace: plan.groupName,
      ...(req.replaces ? { previous: await previousOf(req.replaces, deps) } : {}),
      ...(proposalId ? { proposalId } : {}),
      // Said for every give that began as an AI's proposal, also when that request is closed by now and the give goes out under none:
      // the phone must still show the AI's unchanged words as the AI's. Empty: all of them are the AI's.
      // A give the person wrote themselves names its words too.
      ...(o.proposalId || o.personsWords?.length ? { personsWords: o.personsWords ?? [] } : {}),
      ...(o.requestContext ? { requestContext: o.requestContext } : {}),
    });
  } catch (err) {
    // A change is the next version of its mandate, and the Authority Server keeps one prepared give per version, also of a closed request.
    if (err instanceof GrantRefusal && err.code === 'PREPARED_EXISTS') return refuse(PHONE_KEEPS_CHANGE, 'phone_keeps_change');
    return grantRefused(err);
  }
  const { issueInput: _fn, ...stored } = ctx;
  deps.grants!.phoneGives.hold(give.mandateId, { give: give as unknown as Record<string, unknown>, ctx: stored as unknown as Record<string, unknown>, ...(proposalId ? { proposalId } : {}) });
  return { mandateId: give.mandateId, mandateVersion: give.mandateVersion, expiresAt: give.expiresAt };
}

const PHONE_HOLDS_OTHER = 'The phone still holds an earlier version of this mandate. Nothing was sent.';
const PHONE_KEEPS_CHANGE = 'An earlier change of this mandate is still kept for the phone. Nothing was sent.';

/** Is the give that waits on the phone exactly this one: every signed member, how long it lasts, and the title? */
async function sameGive(record: PhoneGiveRecord, input: IssueInput, deps: CeremonyDeps): Promise<boolean> {
  const held = (record.ctx as { plan?: { title?: unknown; ttlSeconds?: unknown } }).plan;
  if (!held || held.title !== input.title) return false;
  try {
    return await deps.grants!.plansSame(input, record.give as unknown as PhoneGive, held.ttlSeconds === input.ttlSeconds);
  } catch (err) { return grantRefused(err); }
}

/** For the give page, before the button is pressed: does the phone hold another version of the mandate this request would give? */
export async function phoneHoldsOther(proposalId: string, req: MandateRequest, deps: CeremonyDeps): Promise<'mandate' | 'change' | null> {
  const waiting = deps.grants?.phoneGives.byProposal(proposalId);
  const g = waiting?.record.give as unknown as PhoneGive | undefined;
  if (!waiting || !g || g.expiresAt <= deps.grants!.phoneGives.nowSeconds()) return null;
  const plan = await planMandate(req, deps);
  const ctx = await grantedContext(req, plan, deps);
  if (await sameGive(waiting.record, ctx.issueInput, deps)) return null;
  if (await dropWaitingIfProposalEnded(waiting.mandateId, deps)) return null;
  return g.op === 'change' ? 'change' : 'mandate';
}

/** Everything that gives one AI proposal (sent to the phone, or given on this computer) runs one after the other. */
const proposalQueue = new Map<string, Promise<unknown>>();
function oneAtATime<T>(proposalId: string, run: () => Promise<T>): Promise<T> {
  const before = proposalQueue.get(proposalId) ?? Promise.resolve();
  const mine = before.then(run, run);
  const settled = mine.catch(() => undefined).then(() => { if (proposalQueue.get(proposalId) === settled) proposalQueue.delete(proposalId); });
  proposalQueue.set(proposalId, settled);
  return mine;
}

const GIVEN_ALREADY = 'This mandate was already given on the phone. Nothing more was given.';
/** AI proposals being given on this computer right now: the phone's give for them is not put in force meanwhile. */
const givingHere = new Set<string>();
/** Gives of the phone whose mandate is being requested right now. */
const requesting = new Set<string>();

/** One proposal becomes one mandate: refuse when it was given already, or the phone's grant is stored and only waits to be put in force. */
async function refuseIfGiven(proposalId: string, deps: CeremonyDeps): Promise<void> {
  const g = givenForProposal.get(proposalId);
  if (g && Date.now() - g.at < GIVEN_KEEP_MS) refuse(GIVEN_ALREADY, 'given_already');
  const waiting = deps.grants?.phoneGives.byProposal(proposalId);
  if (!waiting) return;
  if (requesting.has(waiting.mandateId)) refuse(GIVEN_ALREADY, 'given_already');
  let issued: Issued | null;
  try { issued = await deps.grants!.phoneGrant(waiting.record.give as unknown as PhoneGive); } catch (err) {
    // A grant that can never be used stands in no one's way; an answer that did not come does.
    if (isFinalGrantRefusal(err)) return;
    return refuse('The gateway could not check whether your phone has given this mandate already. Nothing was given. Try again.', 'phone_unchecked');
  }
  if (issued) refuse(GIVEN_ALREADY, 'given_already');
}

/**
 * Give an AI proposal on this computer while its give may still wait on the phone: only one of the two may become a mandate. The phone's
 * grant is looked for first; while the person confirms here the phone's give is not put in force; once given here it is forgotten, so a
 * phone that still signs it gives nothing.
 */
export async function giveHereInstead<T extends { authorizationId: string }>(proposalId: string | undefined, op: 'grant' | 'change', deps: CeremonyDeps, run: () => Promise<T>, via: () => GiveVia | undefined): Promise<T> {
  if (!proposalId) return run();
  return oneAtATime(proposalId, async () => {
    givingHere.add(proposalId);
    try {
      await refuseIfGiven(proposalId, deps);
      const r = await run();
      dropProposalGive(proposalId, deps);
      noteProposalGiven(proposalId, r.authorizationId, op, via());
      return r;
    } finally { givingHere.delete(proposalId); }
  });
}

/** Stop waiting for the give of this AI proposal on the phone (it was given on this computer instead). True when one was waiting. */
function dropProposalGive(proposalId: string, deps: CeremonyDeps): boolean {
  const waiting = deps.grants?.phoneGives.byProposal(proposalId);
  return waiting ? deps.grants!.phoneGives.drop(waiting.mandateId) : false;
}

/** The version a change continues, from this computer's own copy; undefined when it cannot be read (the grants refuse then). */
async function previousOf(authorizationId: string, deps: CeremonyDeps): Promise<PhonePrevious | undefined> {
  const old = await deps.signedMandate?.(authorizationId).catch(() => null);
  if (!old) return undefined;
  const profile = await resolveProfile(deps, old.profileId, 'mandate').catch(() => null);
  if (!profile) return undefined;
  return { profile, bounds: old.bounds, scope: old.context, intent: old.intent, expires_at: old.expiresAt };
}

/**
 * Has the phone given it? `waiting` while no grant of that version is stored; `done` once the phone's grant verified here with exactly the
 * planned members AND the Authority Server issued the mandate; a refusal throws (and ends the wait). `unknown`: nothing waits under this id.
 */
/** `transient`: the give still waits, but this check could not tell (the Authority Server did not answer, or only said "not now"). */
export type PollResult = { state: 'waiting'; transient?: true; why?: string } | { state: 'unknown' } | { state: 'done'; authorizationId: string; revokeError?: string };

export async function pollPhoneGive(mandateId: string, deps: CeremonyDeps): Promise<PollResult> {
  // The page and the background completion may ask at the same moment: one check at a time per give, so a mandate is never requested twice.
  if (phoneGiveInFlight.has(mandateId)) return { state: 'waiting', transient: true };
  phoneGiveInFlight.add(mandateId);
  try {
    return await pollPhoneGiveOnce(mandateId, deps);
  } finally {
    phoneGiveInFlight.delete(mandateId);
  }
}

const phoneGiveInFlight = new Set<string>();

/** A short code for why a check could not settle a give (no message text: nothing of the request or its answers is logged). */
function whyKept(err: unknown): string {
  if (err instanceof GrantRefusal) return err.code;
  if (err instanceof RetryLater) return 'as_not_now';
  return err instanceof Error ? err.name : 'error';
}
const loggedKept = new Set<string>();

/** The give ends for good: forget it, remember why for the page that asks next, and answer with the refusal. */
function endGive(mandateId: string, err: unknown, store: PhoneGiveStore): never {
  store.drop(mandateId);
  phoneGiveRefused.set(mandateId, { at: Date.now(), err });
  for (const [id, r] of phoneGiveRefused) if (Date.now() - r.at >= PHONE_GIVE_DONE_KEEP_MS) phoneGiveRefused.delete(id);
  return grantRefused(err);
}

/** A grant refusal that cannot change by asking again: the grant does not match, the mandate was ended, this computer is no longer a device. */
const FINAL_GRANT_CODES = new Set(['grant_invalid', 'mandate_revoked', 'device_removed']);
export function isFinalGrantRefusal(err: unknown): boolean {
  return err instanceof GrantRefusal && FINAL_GRANT_CODES.has(err.code);
}

/**
 * AI proposals a give carried out, by proposal id: the mandate now in force and whether it was a change. The proposal is closed as
 * `replaced` (the Authority Server knows no other word for "closed because the person gave a mandate"); this tells the AI path that
 * it was ITS proposal that went into force, not a version of the person's own. Kept a day in this process: a restart forgets it and
 * the AI then hears the generic "replaced" line, which names list-authorizations.
 */
const givenForProposal = new Map<string, { at: number; authorizationId: string; op: 'grant' | 'change'; via?: GiveVia }>();
const GIVEN_KEEP_MS = 24 * 3600_000;
export function noteProposalGiven(proposalId: string, authorizationId: string, op: 'grant' | 'change', via?: GiveVia): void {
  givenForProposal.set(proposalId, { at: Date.now(), authorizationId, op, ...(via ? { via } : {}) });
  for (const [id, g] of givenForProposal) if (Date.now() - g.at >= GIVEN_KEEP_MS) givenForProposal.delete(id);
}
/** What became of an AI proposal's give: in force (`given`), still waiting on the phone (`waiting`), or nothing known here. */
export function proposalGiveState(proposalId: string, deps: CeremonyDeps): { given: { authorizationId: string; op: 'grant' | 'change'; via?: GiveVia } } | { waiting: true } | Record<string, never> {
  const g = givenForProposal.get(proposalId);
  if (g && Date.now() - g.at < GIVEN_KEEP_MS) return { given: { authorizationId: g.authorizationId, op: g.op, ...(g.via ? { via: g.via } : {}) } };
  return deps.grants?.phoneGives.byProposal(proposalId) ? { waiting: true } : {};
}
/** Gives finished in this process, kept a little while so a later ask (the page after the background, or the reverse) hears "done". */
const phoneGiveDone = new Map<string, { at: number; authorizationId: string; revokeError?: string }>();
const PHONE_GIVE_DONE_KEEP_MS = 10 * 60_000;
/** Gives REFUSED in this process, kept as long: whoever asks next (the page after the background completion) hears the same refusal, never
 *  "nothing waits" — the person must see why nothing was given (a phone's grant over other values), not "Stopped". */
const phoneGiveRefused = new Map<string, { at: number; err: unknown }>();

async function pollPhoneGiveOnce(mandateId: string, deps: CeremonyDeps): Promise<PollResult> {
  const store = deps.grants!.phoneGives;
  const p = store.get(mandateId);
  if (!p) {
    // Finished a moment ago by the other asker (the page or the background completion): the same answer, not "nothing waits".
    const done = phoneGiveDone.get(mandateId);
    if (done && Date.now() - done.at < PHONE_GIVE_DONE_KEEP_MS) return { state: 'done', authorizationId: done.authorizationId, ...(done.revokeError ? { revokeError: done.revokeError } : {}) };
    const refused = phoneGiveRefused.get(mandateId);
    if (refused && Date.now() - refused.at < PHONE_GIVE_DONE_KEEP_MS) grantRefused(refused.err);
    return { state: 'unknown' };
  }
  let issued: Issued | null;
  try {
    issued = await deps.grants!.phoneGrant(p.give as unknown as PhoneGive);
  } catch (err) {
    // Only an answer that cannot change ends the wait. The Authority Server not answering, a 5xx or 429, a sign-in that ran out, a
    // chain read that failed: the give stays, and is asked again later (the person may give on the phone any time in its 7 days).
    if (!isFinalGrantRefusal(err)) return { state: 'waiting', transient: true, why: whyKept(err) };
    return endGive(mandateId, err, store);
  }
  if (!issued) return { state: 'waiting' };
  const rc = p.ctx as { kind?: unknown; req?: RenewRequest; asBody?: Record<string, unknown>; boundsHash?: string; scopeHash?: string };
  // The person is giving the same proposal on this computer at this moment: only one of the two becomes a mandate (giveHereInstead).
  if (p.proposalId && givingHere.has(p.proposalId)) return { state: 'waiting', transient: true };
  requesting.add(mandateId);
  // The give is dropped only once the mandate is requested (or the request failed for good): a failure on the way keeps it.
  let r: { authorizationId: string; revokeError?: string };
  try {
    r = rc.kind === 'renew'
      ? await requestRenewal(rc.req!, rc.asBody!, rc.boundsHash!, rc.scopeHash!, issued, deps)
      : await requestGranted(p.ctx as unknown as StoredContext, issued, deps);
  } catch (err) {
    if (err instanceof RetryLater) return { state: 'waiting', transient: true, why: whyKept(err) };
    return endGive(mandateId, err, store);
  } finally { requesting.delete(mandateId); }
  store.drop(mandateId);
  phoneGiveDone.set(mandateId, { at: Date.now(), authorizationId: r.authorizationId, ...(r.revokeError ? { revokeError: r.revokeError } : {}) });
  if (p.proposalId) noteProposalGiven(p.proposalId, r.authorizationId, (p.give as { op?: unknown }).op === 'change' ? 'change' : 'grant', 'phone');
  for (const [id, d] of phoneGiveDone) if (Date.now() - d.at >= PHONE_GIVE_DONE_KEEP_MS) phoneGiveDone.delete(id);
  return { state: 'done', authorizationId: r.authorizationId, ...(r.revokeError ? { revokeError: r.revokeError } : {}) };
}

/**
 * A change the person approved (an AI proposal, setup__change_mandate) on a computer that cannot grant it: the same checks as
 * `changeMandate` (the diff still the one approved), then sent to the phone like a give from the page (DEC-90).
 */
export async function changeOnPhone(req: MandateChangeRequest, deps: CeremonyDeps, o: { proposalId?: string } = {}): Promise<{ mandateId: string; mandateVersion: number; expiresAt: number }> {
  const { diff, request } = await planMandateChange(req, deps);
  if (req.sealedDiff && diffForCompare(diff) !== diffForCompare(req.sealedDiff)) {
    refuse('The mandate or its area changed after this was proposed, so what you approved is no longer what would be signed. Nothing was signed. Ask for the change again.', 'changed_since_proposal');
  }
  return giveOnPhone(request, deps, o);
}

/** Gives a page on this computer is waiting for (its card or give page asks every 2 s): that page shows "Signed" and then closes
 *  the AI's request itself — closing it here first would take the card away before the person sees the result. */
const pageWaiting = new Map<string, number>();
const PAGE_WAITING_MS = 6_000;
export function notePageWaiting(mandateId: string): void { pageWaiting.set(mandateId, Date.now()); }
/** The page heard the end of its give: it no longer waits. (A change keeps its mandate's id: without this, the page that gave
 *  version 1 a moment ago still counted as waiting when version 2 came from the phone, and that request was never closed —
 *  e2e 45264582001, 45253266621.) */
export function notePageDone(mandateId: string): void { pageWaiting.delete(mandateId); }
export function pageIsWaiting(mandateId: string): boolean {
  const at = pageWaiting.get(mandateId);
  return at !== undefined && Date.now() - at < PAGE_WAITING_MS;
}

/** Is any give waiting on the person's phone? (The completion checks every second while one waits, every 5 s otherwise.) */
export function anyGiveWaiting(deps: CeremonyDeps): boolean {
  try { return !!deps.grants?.active() && deps.grants.phoneGives.list().length > 0; } catch { return false; }
}

/** Can this gateway hand a grant to the person's phone (an active device of the chain, other than this one, with a check key)? */
export function isNoCheckKeyRefusal(err: unknown): boolean {
  return err instanceof MandateRefused && err.code === 'grant_refused' && (err.detail as { grantCode?: unknown } | undefined)?.grantCode === 'no_check_key';
}

/**
 * Finish every give that waits on the phone, page or not (an approved AI proposal has no page that polls): what the timer in index.ts
 * runs. A give whose phone grant arrived is requested and delivered; a refusal ends it. `onDone` is told of each mandate that went live.
 */
export async function completeWaitingGives(deps: CeremonyDeps, onDone: (r: { mandateId: string; authorizationId: string; proposalId?: string }) => void, onRefused?: (r: { mandateId: string; message: string }) => void): Promise<void> {
  if (!deps.grants?.active()) return;
  const store = deps.grants.phoneGives;
  let waiting: Array<{ mandateId: string; startedAt: number; proposalId?: string }>;
  try { waiting = store.list(); } catch { return; }
  const now = store.nowSeconds();
  let slow = 0; // a give that waits long is asked about one at a time per tick, never all in one burst
  for (const g of waiting) {
    const last = lastGiveCheck.get(g.mandateId);
    const page = pageIsWaiting(g.mandateId);
    if (last !== undefined && now - last < giveCheckEvery(now - g.startedAt, page)) continue;
    if (now - g.startedAt >= GIVE_YOUNG_S && !page && slow++ >= 1) continue;
    lastGiveCheck.set(g.mandateId, now);
    try {
      const r = await pollPhoneGive(g.mandateId, deps);
      if (r.state === 'done') { onDone({ mandateId: g.mandateId, authorizationId: r.authorizationId, ...(g.proposalId ? { proposalId: g.proposalId } : {}) }); lastGiveCheck.delete(g.mandateId); continue; }
      if (r.state === 'unknown') { lastGiveCheck.delete(g.mandateId); continue; }
      if (r.state === 'waiting' && r.why && !loggedKept.has(`${g.mandateId}:${r.why}`)) {
        loggedKept.add(`${g.mandateId}:${r.why}`);
        console.warn(`[Control Plane] a give waiting on the phone could not be checked (${r.why}); it keeps waiting and is asked again (${g.mandateId})`);
      }
      // Still waiting: now and then ask whether the AI request it carries out is still open. A request that ended (sent back, rejected,
      // expired, closed) leaves no one to give it: the wait ends.
      if (g.proposalId && now - (lastProposalCheck.get(g.mandateId) ?? g.startedAt) >= PROPOSAL_CHECK_EVERY_S) {
        lastProposalCheck.set(g.mandateId, now);
        if (await dropWaitingIfProposalEnded(g.mandateId, deps)) onRefused?.({ mandateId: g.mandateId, message: 'the request this give carried out has ended' });
      }
    } catch (err) {
      lastGiveCheck.delete(g.mandateId);
      onRefused?.({ mandateId: g.mandateId, message: err instanceof Error ? err.message : String(err) });
    }
  }
  for (const id of lastGiveCheck.keys()) if (!waiting.some(w => w.mandateId === id)) { lastGiveCheck.delete(id); lastProposalCheck.delete(id); }
}

// How often the background completion asks about one waiting give (seconds): every second for its first 5 minutes (and while a page
// waits on it: the card and the phone see the give at once), then every 30 seconds up to an hour, then every 5 minutes.
const GIVE_YOUNG_S = 5 * 60;
const GIVE_MIDDLE_S = 60 * 60;
function giveCheckEvery(age: number, pageWaits: boolean): number {
  if (pageWaits || age < GIVE_YOUNG_S) return 1;
  return age < GIVE_MIDDLE_S ? 30 : 5 * 60;
}
const PROPOSAL_CHECK_EVERY_S = 60;
const lastGiveCheck = new Map<string, number>();
const lastProposalCheck = new Map<string, number>();

/** Is the AI request still open at the Authority Server? false = it ended (any status but pending, or gone); null = could not tell. */
async function proposalOpen(proposalId: string, deps: CeremonyDeps): Promise<boolean | null> {
  try {
    const got = await deps.as('GET', `/api/proposals/${encodeURIComponent(proposalId)}`);
    if (got.status === 404) return false;
    if (got.status !== 200) return null;
    const p = (got.body?.proposal ?? got.body) as { status?: unknown } | undefined;
    return typeof p?.status === 'string' ? p.status === 'pending' : null;
  } catch { return null; }
}

/** Was the AI request decided (rejected, sent back, closed)? Only the Authority Server's plain answer counts; anything else is "no". */
async function proposalDecided(proposalId: string, deps: CeremonyDeps): Promise<boolean> {
  try {
    const got = await deps.as('GET', `/api/proposals/${encodeURIComponent(proposalId)}`);
    const p = (got.body?.proposal ?? got.body) as { status?: unknown } | undefined;
    return got.status === 200 && typeof p?.status === 'string' && p.status !== 'pending';
  } catch { return false; }
}

/**
 * The AI request a waiting give carries out has ended: drop the give, unless the phone's grant is already stored (then the next check
 * finishes it: the phone closes the request itself once it has given). True when the give was dropped.
 */
export async function dropWaitingIfProposalEnded(mandateId: string, deps: CeremonyDeps): Promise<boolean> {
  const store = deps.grants?.phoneGives;
  const rec = store?.get(mandateId);
  if (!store || !rec?.proposalId) return false;
  if (await proposalOpen(rec.proposalId, deps) !== false) return false;
  let issued: Issued | null;
  try { issued = await deps.grants!.phoneGrant(rec.give as unknown as PhoneGive); } catch { return false; }
  if (issued) { store.markProposalEnded(mandateId); return false; }
  return store.drop(mandateId);
}

/**
 * The person stopped waiting for the phone on this page. The prepared row runs out at the Authority Server by itself. The give of an AI
 * proposal stays: the phone had it before this page asked and still shows it, so it must still work there, and an edited version must
 * still be held against it (`kept`). So does a change: the Authority Server keeps it for its version and takes no other meanwhile.
 */
export function cancelPhoneGive(mandateId: string, deps: CeremonyDeps): { ok: boolean; kept: boolean } {
  const record = deps.grants?.phoneGives.get(mandateId);
  if (record && (record.proposalId || (record.give as { op?: unknown }).op === 'change')) return { ok: true, kept: true };
  return { ok: deps.grants?.phoneGives.drop(mandateId) ?? false, kept: false };
}

/** POST /api/as/mandate. An answer that says "not now" (no answer, 5xx, 429, 401 sign-in ran out) is a {@link RetryLater}: nothing was issued. */
async function asMandatePost(deps: CeremonyDeps, body: Record<string, unknown>): ReturnType<CeremonyDeps['as']> {
  let res: Awaited<ReturnType<CeremonyDeps['as']>>;
  try { res = await deps.as('POST', '/api/as/mandate', body); } catch (err) {
    throw new RetryLater(`The Authority Server could not be reached: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.status >= 500 || res.status === 429 || res.status === 401) throw new RetryLater(`The Authority Server could not take the mandate now (status ${res.status}).`);
  return res;
}

/** Request the granted mandate from the Authority Server, deliver its gate content, retire what it replaces. */
async function requestGranted(ctx: StoredContext, issued: Issued, deps: CeremonyDeps): Promise<{ authorizationId: string; plan: MandatePlan; revokeError?: string }> {
  const { req, plan, authorizationId, profileHash, boundsHash, scopeHash, intentHash, ecHash, enc } = ctx;
  const user = deps.user!;
  const grants = deps.grants!;
  deps.progress?.('requesting');
  const res = await asMandatePost(deps, {
    authorization_id: authorizationId,
    profile_id: plan.profile.id,
    profile_hash: profileHash,
    supported_versions: [...SUPPORTED_VERSIONS],
    bounds: plan.bounds,
    bounds_hash: boundsHash,
    scope_hash: scopeHash,
    domain: plan.domain,
    did: user.did,
    gate_content_hashes: { intent: intentHash },
    execution_context_hash: ecHash,
    group_id: plan.groupId,
    title: plan.title,
    intent_ciphertext: enc?.intentCiphertext,
    encrypted_keys: enc?.encryptedKeys,
    approvers_frozen: enc?.approversFrozen,
    intent_disclosure_hash: enc?.intentDisclosureHash,
    ...(req.replaces ? { replaces: req.replaces } : {}),
    ...(req.discloseIdentity !== undefined ? { disclose_identity: req.discloseIdentity } : {}),
    // What the grant covers, as the grant names it: the mandate id and version, the expiry (no ttl), mode, caps, approvers, count.
    ...issued.request,
  });
  if (res.status >= 300) {
    refuse(`The Authority Server refused the mandate: ${readRefusal(res.body, `status ${res.status}`).message}`);
  }
  deps.onIssued?.({ mandateId: issued.mandateId, ...(issued.via ? { via: issued.via } : {}) });
  deps.progress?.('delivering');
  try {
    await deps.deliverGateContent({
      authorizationId, boundsHash, contextHash: scopeHash, context: plan.context,
      ...(req.contextLabels && Object.keys(req.contextLabels).length > 0 ? { contextLabels: req.contextLabels } : {}),
      gateContent: { intent: plan.intent },
    });
  } catch (err) {
    // A mandate whose intent never reached the gateway must not stay active: ended with a device signature (final).
    await grants.revoke(authorizationId).catch(() => {});
    refuse(`The mandate was signed but its intent could not be delivered to the gateway, so it was revoked. (${err instanceof Error ? err.message : String(err)})`, 'delivery_failed');
  }
  // A new mandate in place of one from before this chain: the old one is a different mandate, so the Authority Server did not end it.
  // It stops here first, then it is revoked (the same retirement as a give without device keys; a failed revoke is told and retried).
  if (req.replaces && issued.retiresReplaced) {
    // Given on a removed device: this device can also sign its end, so the person's other devices see a proven end. Without a grant to end
    // (from before device keys) this is refused, and the retirement below does it alone.
    await grants.revoke(req.replaces).catch(() => {});
    const retired = await retireReplaced(req.replaces, authorizationId, deps);
    return { authorizationId, plan, ...retired };
  }
  // The Authority Server ended the authorization this one replaces in the same moment the new version was issued. The person did
  // this here, so this gateway stops the old one and removes its stored gate now: the re-sync never deletes a gate on the server's
  // word alone (recheck R4 F2), and would otherwise keep the old intent until its signed end date.
  if (req.replaces) {
    if (deps.replaced) {
      try {
        await deps.replaced.record(req.replaces, authorizationId);
        await deps.replaced.clear(req.replaces);   // no revoke to retry: the Authority Server ended it already
      } catch (err) {
        console.error('[Control Plane] could not remove the replaced mandate\'s gate locally:', err instanceof Error ? err.message : err);
      }
    }
    void deps.resyncGates?.().catch(() => {});
  }
  return { authorizationId, plan };
}

/** One shown value: the profile's label and unit for the field, from this gateway's copy of the profile. */
export interface PreparedRow { field: string; label: string; value: string | number; unit?: string }

/** What a give would grant, as this gateway checked it. The page shows exactly this and echoes `planHash` back with the give. */
export interface PreparedMandate {
  /** Binds the give to this plan: the gateway refuses a give whose request, or whose team part, differs (`changed_since_prepare`). */
  planHash: string;
  profileId: string;
  profileName: string;
  profileHash: string;
  mode: PreparedGrant['mode'];
  ttlSeconds: number;
  expiresAt: number;
  bounds: PreparedRow[];
  scope: PreparedRow[];
  intent: string;
  team: { approvers: PreparedGrant['approvers']; approvals: number | null; caps: PreparedRow[] } | null;
  /** The first refusal the real give would meet before the touch, or null. */
  blocked: PreparedGrant['blocked'];
  /** The person's phone can give it instead (`/give-on-phone`): another active device of their chain names a check key. */
  onPhone: boolean;
}

type FieldDef = { displayName?: string; unit?: string };
const rowsOf = (values: Record<string, string | number>, fields: Record<string, FieldDef> | undefined, skip: string[] = []): PreparedRow[] =>
  Object.entries(values).filter(([k]) => !skip.includes(k)).map(([field, value]) => ({ field, label: fields?.[field]?.displayName ?? field, value, ...(fields?.[field]?.unit ? { unit: fields[field]!.unit } : {}) }));

/**
 * A dry run of a give on a gateway with a device chain: the same validation and the same team computation as the real give, WITHOUT the touch
 * and without any write at the Authority Server or here (nothing is remembered, no grant, no body, no mandate). Refusals of the validation
 * (rights, limits, scope, duration) are thrown as {@link MandateRefused}, as the real give would; those the team part meets before the touch come
 * back as `blocked`, with the approvers the team's verified member list does not hold.
 */
export async function prepareMandate(req: MandateRequest, deps: CeremonyDeps): Promise<PreparedMandate> {
  const grants = deps.grants;
  if (!grants?.active()) refuse('Device keys are not set up on this gateway.');
  const plan = await planMandate(req, deps);
  const user = deps.user!;
  const profileHash = computeProfileHash(plan.profile);
  const disclosed = await subjectsDisclosed(deps, req.discloseIdentity);
  const pg = await grants.prepare({
    ownUserId: user.id, ownDid: user.did, groupId: plan.groupId, isPersonal: plan.isPersonal, profile: plan.profile,
    bounds: plan.bounds as Record<string, string | number>, scope: plan.context, intent: plan.intent, mode: plan.mode, ttlSeconds: plan.ttlSeconds,
    authorizationId: deps.newAuthorizationId(), ...(req.replaces ? { replaces: req.replaces } : {}),
    hashes: { profile: profileHash, bounds: computeBoundsHash(plan.bounds as never, plan.profile), scope: computeScopeHash(plan.context as never, plan.profile), intent: computeIntentHash(plan.intent), executionContext: computeExecutionContextHash(plan.profile) },
    subjectsDisclosed: disclosed, team: plan.team,
    ...(req.confirmedApproverDids ? { confirmedApproverDids: req.confirmedApproverDids } : {}),
    as: deps.as,
  });
  const caps = pg.caps ?? {};
  const planHash = `sha256:${createHash('sha256').update(canonicalize({
    profile_id: plan.profile.id, profile_hash: profileHash, group_id: plan.groupId, bounds: plan.bounds, scope: plan.context, intent: plan.intent,
    ttl_seconds: plan.ttlSeconds, title: plan.title, disclose_identity: req.discloseIdentity ?? null, replaces: req.replaces ?? null,
    mode: pg.mode, caps: pg.caps, approvals: pg.approvals, approvers: pg.approvers.map(a => a.did).sort(),
  } as never)).digest('hex')}`;
  return {
    planHash, profileId: plan.profile.id, profileName: plan.profile.name ?? plan.profile.id.replace(/@.*$/, '').split('/').pop() ?? plan.profile.id,
    profileHash, mode: pg.mode, ttlSeconds: plan.ttlSeconds, expiresAt: pg.expiresAt,
    bounds: rowsOf(plan.bounds as Record<string, string | number>, plan.profile.boundsSchema?.fields as Record<string, FieldDef> | undefined, ['profile', 'path']),
    scope: rowsOf(plan.context, plan.profile.scopeSchema?.fields as Record<string, FieldDef> | undefined),
    intent: plan.intent,
    team: plan.isPersonal ? null : { approvers: pg.approvers, approvals: pg.approvals, caps: rowsOf(caps, plan.profile.boundsSchema?.fields as Record<string, FieldDef> | undefined) },
    blocked: pg.blocked,
    onPhone: pg.onPhone,
  };
}

export interface RenewRequest {
  authorizationId: string;
  profileId: string;
  groupId: string;
  /** Exactly the signed values: renewing moves only the expiry, the AS refuses any other change. */
  bounds: Record<string, string | number>;
  context: Record<string, string | number>;
  intent: string;
  mode: 'automatic' | 'review';
  domain: string;
  ttlSeconds: number;
  path?: string;
}

/** Extend = renew: the same per-ceremony id with `renew: true`. Only the expiry moves. */
export async function renewMandate(req: RenewRequest, deps: CeremonyDeps): Promise<{ authorizationId: string }> {
  const user = deps.user;
  if (!user) refuse('The gateway is not signed in.');
  await checkRenewal(req, deps);
  const profile = await resolveProfile(deps, req.profileId, 'mandate');
  const boundsHash = computeBoundsHash(req.bounds as never, profile);
  const scopeHash = computeScopeHash(req.context as never, profile);
  if (deps.grants?.active()) return renewGranted(req, profile, boundsHash, scopeHash, deps);
  const res = await deps.as('POST', '/api/as/mandate', {
    authorization_id: req.authorizationId,
    renew: true,
    profile_id: profile.id,
    profile_hash: computeProfileHash(profile),
    supported_versions: [...SUPPORTED_VERSIONS],
    bounds: req.bounds,
    bounds_hash: boundsHash,
    scope_hash: scopeHash,
    domain: req.domain,
    did: user.did,
    mandate_owners: [{ did: user.did }],
    gate_content_hashes: { intent: computeIntentHash(req.intent) },
    execution_context_hash: computeExecutionContextHash(profile),
    group_id: req.groupId,
    commitment_mode: req.mode,
    ttl: req.ttlSeconds,
  });
  if (res.status >= 300) refuse(`The Authority Server refused the renewal: ${readRefusal(res.body, `status ${res.status}`).message}`);
  await deps.deliverGateContent({
    authorizationId: req.authorizationId,
    boundsHash: res.body?.bounds_hash ?? boundsHash,
    contextHash: scopeHash,
    context: req.context,
    gateContent: { intent: req.intent },
    ...(req.path ? { path: req.path } : {}),
  });
  return { authorizationId: req.authorizationId };
}


/** What a renewal grants: the issue input for the grant and the request it then makes (shared by this computer and the phone path). */
interface RenewPlan {
  input: IssueInput;
  asBody: Record<string, unknown>;
}

async function planRenewal(req: RenewRequest, profile: AgentProfile, boundsHash: string, scopeHash: string, deps: CeremonyDeps): Promise<RenewPlan> {
  const user = deps.user!;
  const groups = ((await deps.as('GET', '/api/groups')).body?.groups ?? []) as Array<{ id: string; isPersonal?: boolean }>;
  const group = groups.find(g => g.id === req.groupId);
  if (!group) refuse('This mandate belongs to a workspace you are not in.');
  let team: MandatePlan['team'] = null;
  if (!group.isPersonal) {
    const cfg = await deps.as('GET', `/api/groups/${encodeURIComponent(group.id)}/profile-config/${encodeURIComponent(profile.id)}`);
    if (cfg.status !== 200) refuse('The team settings could not be read, so the mandate was not extended.');
    team = {
      approvers: cfg.body?.config?.approvers ?? [],
      ...(typeof cfg.body?.config?.approvals === 'number' ? { approvals: cfg.body.config.approvals } : {}),
      caps: cfg.body?.config?.caps ?? {},
      ...(Array.isArray(cfg.body?.eligible_approvers) ? { eligible: cfg.body.eligible_approvers } : {}),
    };
  }
  const intentHash = computeIntentHash(req.intent);
  const ecHash = computeExecutionContextHash(profile);
  const profileHash = computeProfileHash(profile);
  // A renewal sends no title to the Authority Server (it keeps the one it has); the body carries the title this gateway sent when it created the mandate.
  const renewedTitle = ((await deps.signedMandate?.(req.authorizationId).catch(() => null))?.title ?? '').trim();
  return {
    input: {
      ownUserId: user.id, ownDid: user.did, groupId: req.groupId, isPersonal: !!group.isPersonal, profile,
      bounds: req.bounds, scope: req.context, intent: req.intent, ...(renewedTitle ? { title: renewedTitle } : {}), mode: req.mode, ttlSeconds: req.ttlSeconds,
      authorizationId: req.authorizationId, renewal: true,
      hashes: { profile: profileHash, bounds: boundsHash, scope: scopeHash, intent: intentHash, executionContext: ecHash },
      subjectsDisclosed: false, team, as: deps.as,
    },
    asBody: {
      authorization_id: req.authorizationId,
      profile_id: profile.id,
      profile_hash: profileHash,
      supported_versions: [...SUPPORTED_VERSIONS],
      bounds: req.bounds,
      bounds_hash: boundsHash,
      scope_hash: scopeHash,
      domain: req.domain,
      did: user.did,
      gate_content_hashes: { intent: intentHash },
      execution_context_hash: ecHash,
      group_id: req.groupId,
    },
  };
}

/** Request the renewed version and deliver its gate content (after the grant, here or from the phone). */
async function requestRenewal(req: RenewRequest, asBody: Record<string, unknown>, boundsHash: string, scopeHash: string, issued: Issued, deps: CeremonyDeps): Promise<{ authorizationId: string }> {
  const res = await asMandatePost(deps, { ...asBody, ...issued.request });
  if (res.status >= 300) refuse(`The Authority Server refused the renewal: ${readRefusal(res.body, `status ${res.status}`).message}`);
  await deps.deliverGateContent({
    authorizationId: req.authorizationId,
    boundsHash: res.body?.bounds_hash ?? boundsHash,
    contextHash: scopeHash,
    context: req.context,
    gateContent: { intent: req.intent },
    ...(req.path ? { path: req.path } : {}),
  });
  return { authorizationId: req.authorizationId };
}

/** Extend = a `change` of the same mandate under the same authorization: granted again on this computer, only the expiry moves. */
async function renewGranted(req: RenewRequest, profile: AgentProfile, boundsHash: string, scopeHash: string, deps: CeremonyDeps): Promise<{ authorizationId: string }> {
  const plan = await planRenewal(req, profile, boundsHash, scopeHash, deps);
  let issued: Issued;
  try {
    issued = await deps.grants!.issue(plan.input, deps.checkAuth ? { auth: deps.checkAuth } : {});
  } catch (err) { return grantRefused(err); }
  return requestRenewal(req, plan.asBody, boundsHash, scopeHash, issued, deps);
}

/**
 * Extend on the phone (a computer without a check key, DEC-90): the same renewal plan, sent to the phone with the version it continues
 * (this computer's own copy), so the phone shows "lasts until" old → new and checks the rest is unchanged against the previous grant.
 */
export async function renewOnPhone(req: RenewRequest, deps: CeremonyDeps): Promise<{ mandateId: string; mandateVersion: number; expiresAt: number }> {
  if (!deps.grants?.active()) refuse('This gateway has no device chain, so there is no phone to extend the mandate on.');
  if (!deps.user) refuse('The gateway is not signed in.');
  await checkRenewal(req, deps);
  const profile = await resolveProfile(deps, req.profileId, 'mandate');
  const boundsHash = computeBoundsHash(req.bounds as never, profile);
  const scopeHash = computeScopeHash(req.context as never, profile);
  const plan = await planRenewal(req, profile, boundsHash, scopeHash, deps);
  const previous = await previousOf(req.authorizationId, deps);
  if (!previous) refuse('The mandate being extended could not be read on this computer, so it was not sent to your phone.');
  let give: PhoneGive;
  try {
    give = await deps.grants!.sendToPhone(plan.input, { title: plan.input.title || (profile.name ?? profile.id), previous });
  } catch (err) { return grantRefused(err); }
  deps.grants!.phoneGives.hold(give.mandateId, {
    give: give as unknown as Record<string, unknown>,
    ctx: { kind: 'renew', req, asBody: plan.asBody, boundsHash, scopeHash } as unknown as Record<string, unknown>,
  });
  return { mandateId: give.mandateId, mandateVersion: give.mandateVersion, expiresAt: give.expiresAt };
}

// ─── Changing a mandate ─────────────────────────────────────────────────────

/** The signed mandate being changed, as the MCP server read it from its signed copy. */
export interface SignedMandate {
  authorizationId: string;
  profileId: string;
  groupId: string;
  ownerDid: string;
  bounds: Record<string, string | number>;
  context: Record<string, string | number>;
  intent: string;
  mode: 'review' | 'automatic';
  /** Seconds since the epoch. */
  expiresAt: number;
  title?: string;
  /** The verified name shows on this mandate's actions. */
  disclosesIdentity?: boolean;
}

export interface MandateChangeRequest {
  old: SignedMandate;
  changes: {
    limits?: Record<string, unknown>;
    scope?: Record<string, unknown>;
    mode?: string;
    durationHours?: number;
    intent?: string;
  };
  /** On execution: the diff sealed with the proposal. A mandate that would differ from it is refused. */
  sealedDiff?: MandateDiff;
}

export interface MandateChangePlan {
  plan: MandatePlan;
  diff: MandateDiff;
  request: MandateRequest;
}

function unknownFields(label: string, values: Record<string, unknown> | undefined, schema: AgentProfile['boundsSchema'] | AgentProfile['scopeSchema'] | undefined): string[] {
  const declared = schema?.fields ?? {};
  return Object.keys(values ?? {}).filter(k => !(k in declared) || k === 'profile' || k === 'path').map(k => `\`${label}.${fieldName(k)}\``);
}

/** The values a newer profile version needs that the old mandate does not have. */
function newRequiredFields(values: Record<string, unknown>, schema: AgentProfile['boundsSchema'] | AgentProfile['scopeSchema'] | undefined): string[] {
  return Object.entries(schema?.fields ?? {})
    .filter(([k, def]) => k !== 'profile' && k !== 'path' && (def as { required?: boolean }).required && values[k] === undefined)
    .map(([k, def]) => (def as { displayName?: string }).displayName ?? k);
}

/** Build the new mandate from the signed old one and the changing values, and compute what differs. Creates nothing. */
export async function planMandateChange(req: MandateChangeRequest, deps: CeremonyDeps): Promise<MandateChangePlan> {
  const user = deps.user;
  if (!user) refuse('The gateway is not signed in.');
  const { old, changes } = req;

  // Only the person's own mandates. A group admin can revoke a colleague's on the AS;
  // the gateway must not turn that into a way for an AI to replace someone else's.
  if (old.ownerDid !== user.did) refuse('This mandate was given by someone else. Only the person who gave it can change it.', 'not_your_mandate');

  // Still active — the local list can lag behind the Authority Server.
  const mine = await deps.as('GET', '/api/mandates/mine?status=active');
  const rows = (mine.status === 200 ? mine.body?.mandates ?? [] : []) as Array<{ authorization_id?: string; authorizationId?: string }>;
  if (!rows.some(r => (r.authorization_id ?? r.authorizationId) === old.authorizationId)) {
    refuse('This mandate is no longer active, so there is nothing to change.', 'mandate_not_active');
  }

  // A change moves to the version a new mandate would get: the newest this gateway ships, in a team the one teamVersion allows. The card
  // names the move. A mandate on a newer one (not shipped here, or not enabled in the team) is refused, never moved back.
  const team = await teamOf(deps, old.groupId);
  const oldProfile = await resolveProfile(deps, old.profileId, 'mandate');
  const newest = team ? (await teamVersion(deps, team, shortOf(old.profileId))).profile : await resolveProfile(deps, shortOf(old.profileId));
  if (team && compareProfileVersions(old.profileId, newest.id) > 0) refuseNotEnabled(allowlisted(newest.name) ?? 'this area', old.profileId, team);

  const bad = [...unknownFields('limits', changes.limits, newest.boundsSchema), ...unknownFields('scope', changes.scope, newest.scopeSchema)];
  if (bad.length) refuse({ ai: `${bad.join(', ')} ${bad.length === 1 ? 'is' : 'are'} not part of ${safeId(shortOf(newest.id))} ${safeId(versionOf(newest.id))}.`, person: ASK_AGAIN });

  const limits = { ...carryValues(old.bounds, newest.boundsSchema), ...scalarRecord('limits', changes.limits) } as Record<string, string | number>;
  const scope = { ...carryValues(old.context, newest.scopeSchema), ...scalarRecord('scope', changes.scope) } as Record<string, string | number>;

  // A field new in the newest version has no signed value and no default to lean on:
  // the person must say what it should be, so it reaches the card as a value they gave.
  const missing = [...newRequiredFields(limits, newest.boundsSchema), ...newRequiredFields(scope, newest.scopeSchema)];
  if (missing.length) {
    refuse({
      ai: `${safeId(shortOf(newest.id))} ${safeId(versionOf(newest.id))} needs a value this mandate does not have yet: ${missing.join(', ')}. Ask the person, and include it in the change.`,
      person: `The new version of this area needs a value for ${missing.join(', ')}. Close this, choose Edit on the mandate and set it.`,
    }, 'value_needed');
  }

  // The end date stays unless a new one is proposed.
  const nowSec = Math.floor(Date.now() / 1000);
  if (old.expiresAt <= nowSec) refuse('This mandate has already ended.', 'mandate_not_active');
  const ttlSeconds = changes.durationHours !== undefined
    ? Math.round(changes.durationHours * 3600)
    : Math.min(old.expiresAt - nowSec, newest.ttl.max);
  const expiresAt = changes.durationHours !== undefined ? nowSec + ttlSeconds : Math.min(old.expiresAt, nowSec + newest.ttl.max);

  const request: MandateRequest = {
    team: team ? team.id : 'personal',
    profile: newest.id,
    limits,
    scope,
    intent: changes.intent ?? old.intent,
    mode: changes.mode ?? old.mode,
    ttlSeconds,
    title: old.title || (newest.name ?? shortOf(newest.id)),
    replaces: old.authorizationId,
    ...(old.disclosesIdentity ? { discloseIdentity: true } : {}),
  };
  // The same validation as a new mandate: rights, limits, scope, mode, duration, intent.
  const plan = await planMandate(request, deps).catch((err: unknown) => {
    // Worded for the AI, field by field. On the Change screen the person can only go back and edit.
    if (!(err instanceof MandateRefused) || err.person || (err.code !== 'does_not_fit' && err.code !== 'scope_at_least_one')) throw err;
    const area = allowlisted(newest.name) ?? safeId(shortOf(newest.id)) ?? 'this area';
    throw new MandateRefused(err.message, err.code, err.detail, `The limits of this mandate do not fit the newest version of ${area}. Close this, choose Edit on the mandate and check them.`);
  });

  const diff = computeMandateDiff({
    before: { profile: oldProfile, bounds: old.bounds, scope: old.context, intent: old.intent, mode: old.mode, expiresAt: old.expiresAt },
    after: { profile: newest, bounds: limits, scope, intent: plan.intent, mode: plan.mode, expiresAt },
  });
  if (diffIsEmpty(diff)) refuse('These values are what the mandate already says, so there is nothing to change.', 'no_change');

  return { plan, diff, request };
}

/**
 * A change's end date moves when it is signed, so it is compared without its moving
 * part. Stable key order: the sealed copy travels as canonical JSON.
 */
function diffForCompare(d: MandateDiff): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v as object).sort().map(k => [k, sorted((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  return JSON.stringify(sorted({ ...d, ...(d.lastsUntil ? { lastsUntil: { ...d.lastsUntil, after: 0 } } : {}) }));
}

/**
 * Sign the new mandate, deliver it, retire the old one. Runs after a person approved the
 * proposal, possibly long after: everything is computed again from the signed old mandate,
 * and anything that would differ from what the person saw is refused.
 */
export async function changeMandate(req: MandateChangeRequest, deps: CeremonyDeps): Promise<{ authorizationId: string; plan: MandatePlan } & RetireResult> {
  const { diff, request } = await planMandateChange(req, deps);
  if (req.sealedDiff && diffForCompare(diff) !== diffForCompare(req.sealedDiff)) {
    refuse('The mandate or its area changed after this was proposed, so what you approved is no longer what would be signed. Nothing was signed. Ask for the change again.', 'changed_since_proposal');
  }
  return createMandate(request, deps);
}
