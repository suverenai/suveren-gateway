/**
 * Guidance, at runtime — turns what this gateway knows (connector manifests,
 * running connectors, the person's mandates, the control plane's team check)
 * into the inputs of the pure builders in guidance.ts. No wording lives here.
 *
 * Every call on the integration manager is optional-chained: partial doubles
 * of it in tests predate these hooks, and a missing fact must read as "unknown",
 * never throw inside a read tool.
 */

import type { IntegrationManager } from './integration-manager';
import type { SharedState } from './shared-state';
import { getAllManifests, isCompanyManifest } from './manifest-loader';
import { companyConnectorUnavailableText } from './company-connectors';
import { isSimulationMode } from './simulation-mode';
import { controlPlaneMandate } from './cp-mandate';
import { localiseApproval, safeLabel, type ApprovalFacts } from './approval-guidance';
import { controlPlaneGiveWay, deviceKeysEnabled } from './device-decisions';
import { profileMatches, areaName } from './tool-proxy';
import { getProfile, listProfiles, allowedCommitmentModes } from '@hap/core';
import { GATEWAY_OUTDATED, newestOfArea } from '@hap/core/profile-choice';
import {
  manifestAreas,
  type GuideAuth,
  type GuideManifest,
  type MissingMandateFacts,
  type MandateEnded,
  type OverviewInput,
  type SetupMandateFacts,
  type ProfileFieldsLike,
  type SignWay,
  signWayFromEnv,
  GIVE_BUTTON_STEP,
} from './guidance';

/** The tool name an AI calls: `<connector>__<tool>`. */
export const toolNameOf = (connectorId: string, tool: string): string => `${connectorId}__${tool}`;

/** The manifests an AI is told about: those with an area, and — in test mode — only ones that can run there. */
export function guideManifests(im: IntegrationManager | undefined): GuideManifest[] {
  return (getAllManifests() as unknown as GuideManifest[])
    .filter(m => manifestAreas(m).length > 0)
    .filter(m => !isSimulationMode() || (im?.isSimulationSafe?.(m.id) ?? true));
}

/**
 * The built-in that proposes mandates, found by what it carries (the `mandate` action type),
 * not by name: its card name, the scope fields its arguments are checked against, and — when the
 * person holds a mandate for it — the tool the AI calls.
 */
export function setupMandateFacts(
  im: IntegrationManager | undefined,
  auths: GuideAuth[],
): SetupMandateFacts {
  const none: SetupMandateFacts = { card: 'Setup', held: [], fields: {} };
  const tool = im?.getAllTools?.().find(
    t => !!im?.isBuiltin?.(t.integrationId) && !t.internal && t.gating?.staticExecution?.action_type === 'mandate',
  );
  if (!im || !tool?.gating?.profile) return none;
  const builtin = im.getBuiltins?.().find(b => b.id === tool.integrationId);
  const mapping = (tool.gating.executionMapping ?? {}) as Record<string, unknown>;
  const field = (arg: string): string | undefined => (typeof mapping[arg] === 'string' ? (mapping[arg] as string) : undefined);
  const held = auths.filter(a => a.complete && !a.needsReapproval && profileMatches(a.profileId, tool.gating!.profile!));
  return {
    card: builtin?.name ?? none.card,
    area: tool.gating.profile.replace(/@.*$/, '').split('/').pop(),
    held,
    fields: { profile: field('profile'), mode: field('mode') },
    ...(held.length > 0 ? { tool: tool.namespacedName } : {}),
  };
}

/** The name of the card the person picks to give the mandate that lets an AI prepare mandates. */
export function setupCardName(im: IntegrationManager | undefined): string {
  return setupMandateFacts(im, []).card;
}

/** The newest known version of an area's profile, with the modes it may be signed with. */
export function newestProfileOf(area: string): { profile: ProfileFieldsLike; modes: readonly string[] } | undefined {
  const known = listProfiles().flatMap(key => { const p = getProfile(key); return p ? [p] : []; });
  const best = newestOfArea(area.toLowerCase(), known);
  return best ? { profile: best as unknown as ProfileFieldsLike, modes: allowedCommitmentModes(best) } : undefined;
}

const TEAM_CHECK_MS = 8000;
/** Refusals nobody in the chat can lift: the control plane's own sentence is the whole answer. */
const BLOCKED_HERE = new Set<string>([GATEWAY_OUTDATED, 'profile_differs', 'team_settings_unreadable']);

/**
 * Who has to approve above what, and can they now, for each of `areas` (only an area asked for by name; a team can have such a rule
 * only where it enabled the area). Best effort like the team check: anything unclear is left out.
 */
async function approvalChecks(state: SharedState | undefined, areas: string[]): Promise<Map<string, ApprovalFacts>> {
  const out = new Map<string, ApprovalFacts>();
  if (areas.length === 0 || typeof state?.spClient?.getActiveTeamGroupId !== 'function') return out;
  let teamId: string | null = null;
  try { teamId = await state.spClient.getActiveTeamGroupId(); } catch { return out; }
  if (!teamId) return out;
  await Promise.all(areas.map(async area => {
    try {
      const r = await Promise.race([
        controlPlaneMandate(true, { profile: area, team: teamId, approvalFacts: true }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), TEAM_CHECK_MS).unref?.()),
      ]);
      if (r.ok && r.approval) {
        // Labels from this gateway's own copy of the profile; one it does not know says nothing.
        const f = localiseApproval(r.approval, id => { try { return getProfile(id) as never; } catch { return undefined; } });
        if (f) out.set(area.replace(/@.*$/, '').split('/').pop()!.toLowerCase(), f);
      }
    } catch { /* unknown: say nothing */ }
  }));
  return out;
}

/**
 * For each area with no mandate: may the person give it in their team? Only a team can say no,
 * and only for a connector that already runs (an unset one has an earlier step). Best effort:
 * anything unclear is left out, and the sign page still says it.
 */
async function teamChecks(
  state: SharedState | undefined,
  areas: string[],
): Promise<{ checks: Map<string, MissingMandateFacts>; versions?: Map<string, string>; teamName?: string }> {
  const checks = new Map<string, MissingMandateFacts>();
  /** In a team: the version the control plane would give each checked area under. An area without an entry: not known, so not guessed. */
  const versions = new Map<string, string>();
  if (areas.length === 0 || typeof state?.spClient?.getActiveTeamGroupId !== 'function') return { checks };
  let teamId: string | null = null;
  try { teamId = await state.spClient.getActiveTeamGroupId(); } catch { return { checks }; }
  if (!teamId) return { checks };
  await Promise.all(areas.map(async area => {
    try {
      const r = await Promise.race([
        controlPlaneMandate(true, { profile: area, team: teamId, rightsOnly: true }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), TEAM_CHECK_MS).unref?.()),
      ]);
      if (!r.ok && r.code) checks.set(area, { teamCode: r.code, teamName: teamNameFrom(r.message), ...(BLOCKED_HERE.has(r.code) && r.message ? { blocked: r.message } : {}) });
      if (r.ok && r.profileId) {
        versions.set(area, r.profileId);
        if (r.waits?.text) checks.set(area, { waits: r.waits.text });
      }
    } catch { /* unknown: say nothing */ }
  }));
  return { checks, versions };
}

/** The refusal names the team in quotes: `... in "Sales Vienna". Ask ...`. */
function teamNameFrom(message: string | undefined): string | undefined {
  return safeLabel(message?.match(/"([^"]+)"/)?.[1]);
}

/**
 * How this computer gives a mandate, for the button the AI names (guidance.ts SignWay). Device keys off: the old button, and
 * the control plane is not asked. On: as the control plane says it; when it does not answer, the device-key text.
 */
export async function signWayNow(env: NodeJS.ProcessEnv = process.env): Promise<SignWay> {
  if (!deviceKeysEnabled(env)) return 'legacy';
  return (await controlPlaneGiveWay()) ?? 'device';
}

/**
 * A text with the Sign step in it, asking the control plane how this computer gives a mandate ONLY when the text names
 * the give button: built first from the environment alone (no call), and built again only when the answer differs. So
 * a mandate list or a refusal without a Sign step never waits on the control plane (or, through it, the Authority Server).
 */
export async function withSignWay(build: (way: SignWay) => string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const first = build(signWayFromEnv(env));
  if (!first.includes(GIVE_BUTTON_STEP)) return first;
  const way = await signWayNow(env);
  return way === 'device' ? first : build(way);
}

/** Everything `connectorOverview` needs, from live state. */
export async function overviewInput(
  state: SharedState | undefined,
  im: IntegrationManager | undefined,
  auths: GuideAuth[],
  opts: { onlyManifests?: GuideManifest[]; checkTeam?: boolean; teamAreas?: string[]; approvalFor?: boolean } = {},
): Promise<OverviewInput> {
  const manifests = opts.onlyManifests ?? guideManifests(im);
  const setup = setupMandateFacts(im, auths);
  const facts = (id: string) => {
    const creds = im?.getServiceCredentials?.(id);
    const token = manifests.find(m => m.id === id)?.oauth?.tokenStorage;
    return {
      running: im?.isRunning?.(id) ?? false,
      blocked: im?.modeBlock?.(id),
      ...(isCompanyManifest(id) ? { company: true } : {}),
      ...(isCompanyManifest(id) ? (() => { const u = companyConnectorUnavailableText(id, im); return u ? { unavailable: u } : {}; })() : {}),
      hasCredentials: !!creds,
      registered: im?.isRegistered?.(id),
      // Only said when the manifest names the token field; the same field the card reads.
      ...(token ? { signedIn: !!creds?.[token] } : {}),
    };
  };
  let team: Map<string, MissingMandateFacts> | undefined;
  let versions: Map<string, string> | undefined;
  let asked: string[] = [];
  if (opts.teamAreas) {
    asked = opts.teamAreas;
    ({ checks: team, versions } = await teamChecks(state, asked));
  } else if (opts.checkTeam !== false) {
    const missing = new Set<string>();
    for (const m of manifests) {
      if (!facts(m.id).running) continue;
      for (const a of manifestAreas(m)) {
        if (!auths.some(x => x.complete && !x.needsReapproval && profileMatches(x.profileId, a))) missing.add(a);
      }
    }
    asked = [...missing];
    ({ checks: team, versions } = await teamChecks(state, asked));
  }
  // An area asked for by name: the team's approval rule for it (who, above what, whether they can now).
  // An area the team has not opened to this person (the check above refused it) has no rule to tell: it is left out.
  const blocked = (a: string) => !!team?.get(a.replace(/@.*$/, '').split('/').pop()!)?.teamCode;
  const approval = opts.approvalFor ? await approvalChecks(state, [...new Set(manifests.filter(m => facts(m.id).running).flatMap(m => manifestAreas(m)))].filter(a => !blocked(a))) : undefined;
  // An area that has run under a mandate before, and has none now, ended: only the local execution log can say.
  let history: Array<{ profileId: string }> = [];
  try { history = state?.executionLog?.getAll?.() ?? []; } catch { /* unknown: say nothing */ }
  const hadMandate = (area: string) => history.some(e => profileMatches(e.profileId, area));
  // The Authority Server's list says what became of each mandate, so the AI can say so. Best effort:
  // when it cannot be read, the local history above still gives the vaguer line.
  let mine: Array<{ profileId: string; status: string; createdAt: number }> = [];
  try { mine = (await state?.spClient?.getMyMandateStatuses?.()) ?? []; } catch { /* unknown: say nothing */ }
  const endedMandate = (area: string): MandateEnded | undefined => {
    const newest = mine.filter(r => profileMatches(r.profileId, area)).sort((a, b) => b.createdAt - a.createdAt)[0];
    return newest?.status === 'revoked' || newest?.status === 'expired' ? newest.status : undefined;
  };
  return { manifests, facts, auths, areaName, setup, team, ...(approval && approval.size > 0 ? { approval } : {}), toolName: toolNameOf, simulation: isSimulationMode(), hadMandate, endedMandate,
    // The fields of the version a proposal would go under: in a team the control plane's answer, and nothing where it gave none.
    profileOf: (area) => {
      if (!versions || !asked.includes(area)) return newestProfileOf(area);
      const p = getProfile(versions.get(area) ?? '');
      return p ? { profile: p as unknown as ProfileFieldsLike, modes: allowedCommitmentModes(p) } : undefined;
    },
    mandateProfileOf: (id) => getProfile(id) as never };
}
