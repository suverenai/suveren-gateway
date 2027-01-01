/**
 * list-authorizations tool — Tier 2 of the two-tier context model.
 *
 * No argument: the short answer — the active mandates, what is possible here
 *   in one line, the ONE next step and what the AI can do itself.
 * With domain: the exact steps for that area, per connector state, and full
 *   detail for matching mandates — bounds, consumption, intent, capability map.
 */

import { unavailableCompanyConnectorsNotice, companyConnectorsServing, refusedConnectorText, companyFoldersSwitchedOff } from '../lib/company-connectors';
import { AI_ALL_SWITCHED_OFF } from '../lib/connector-fingerprint-texts';
import type { SharedState, EnrichedAuthorization } from '../lib/shared-state';
import { lockedNoticeNow } from '../lib/locked-notice-now';
import type { IntegrationManager } from '../lib/integration-manager';
import { getProfile } from '@hap/core';
import { getConsumptionState, formatConsumptionCompact, formatConsumptionFull, withAuthorityUsage, type AuthorityUsageRow } from '../lib/consumption';
import { readContextFile } from '../lib/context-loader';
import { profileMatches, toolAlwaysListed, areaName } from '../lib/tool-proxy';
import { isSimulationMode } from '../lib/simulation-mode';
import { firstMandateText, onHoldText, connectorOverview, manifestAreas, shortAnswer, possibleAreas, CALL_THROUGH_RULE, type GuideManifest } from '../lib/guidance';
import { givenOnRemovedDevice } from '../lib/kept-gates';
import { overviewInput, guideManifests, setupMandateFacts, withSignWay } from '../lib/guidance-runtime';
import { agentVisibleAuthorizations } from '../lib/agent-visibility';
import { AGENT_RULES } from '../lib/agent-rules';

/** Extract short profile name from full ID */
function shortProfileName(profileId: string): string {
  const withoutVersion = profileId.replace(/@.*$/, '');
  const parts = withoutVersion.split('/');
  return parts[parts.length - 1];
}

/**
 * Build a capability map for a profile from the already-resolved per-tool
 * gating (`tool.gating`, a `ToolGatingConfig` — integration-manager.ts's
 * `resolveToolGating`) + discovered tools.
 *
 * Reads each tool's OWN resolved gating directly rather than re-deriving it
 * from a profile-level `toolGating` block: hap-core 0.12 dropped
 * `AgentProfile.toolGating` (never a protocol concept — see
 * tool-gating-types.ts), and the manifest's per-tool entry was always the
 * preferred source anyway (integration-manager.ts: "prefer manifest
 * toolGating over profile's").
 */
function buildCapabilityMap(
  profileId: string,
  integrationManager: IntegrationManager | undefined,
): string {
  if (!integrationManager) return '';

  const allTools = integrationManager.getAllTools();
  const shortName = shortProfileName(profileId);

  const gated: string[] = [];
  const readOnly: string[] = [];
  /** Discovered but described by no manifest entry ⇒ refused at the gate. */
  const undescribed: string[] = [];

  for (const tool of allTools) {
    // A built-in's internal tools are never listed or callable by an agent —
    // naming them here (even as "refused") only invites a call.
    if (tool.internal || !tool.gating || !tool.gating.profile || (tool.simulationOnly && !isSimulationMode())) {
      continue;
    }

    // Only include tools matching this profile
    if (!profileMatches(tool.gating.profile, shortName) && tool.gating.profile !== profileId) {
      continue;
    }

    const gating = tool.gating;

    if (gating.category === 'read') {
      readOnly.push(tool.namespacedName);
    } else if (gating.category === 'disabled') {
      // Either explicitly disabled, or (disabledReason set) not described by
      // any manifest entry — either way the gate refuses it; no permissive
      // default exists to fall back on. Listing it as gated would tell the
      // agent it may call something every call of which is refused.
      undescribed.push(tool.namespacedName);
    } else {
      const mappingDesc = Object.entries(gating.executionMapping ?? {})
        .map(([arg, mapping]) => {
          if (typeof mapping === 'string') return `${mapping} from ${arg}`;
          if (Array.isArray(mapping)) return `${mapping.map(m => m.field).join('+')} from ${arg}`;
          if ('divisor' in mapping) return `${mapping.field} from ${arg} (/${mapping.divisor})`;
          return `${mapping.field} from ${arg}`;
        })
        .join(', ');
      const actionType = gating.staticExecution?.action_type ?? 'unknown';
      gated.push(`      - ${tool.namespacedName}: ${actionType}${mappingDesc ? `, ${mappingDesc}` : ''}`);
    }
  }

  const lines: string[] = [];
  lines.push('  Capability Map:');

  if (gated.length > 0) {
    lines.push('    Gated (checked per call):');
    lines.push(...gated);
  }

  if (readOnly.length > 0) {
    lines.push(`    Read-only (no authorization needed): ${readOnly.join(', ')}`);
  }

  if (undescribed.length > 0) {
    lines.push(
      `    Refused (no manifest entry — do not call): ${undescribed.join(', ')}`,
    );
  }

  if (gated.length === 0 && readOnly.length === 0 && undescribed.length === 0) {
    lines.push('    No tools discovered for this profile.');
  }

  return lines.join('\n');
}

/**
 * Tools listed to the agent (toolAlwaysListed) that no complete mandate
 * covers yet, grouped by profile — "listed, but a call is refused until the
 * person grants a mandate". Without this the agent cannot tell a listed tool
 * it may use from one it may not, and calls blind.
 */
function listedWithoutMandate(
  authorizations: Array<{ profileId: string; complete: boolean }>,
  integrationManager: IntegrationManager | undefined,
): Array<{ profile: string; line: string }> {
  if (!integrationManager) return [];
  // Optional call: test doubles of the manager predate this hook.
  const isBuiltin = (id: string) => integrationManager.isBuiltin?.(id) ?? false;
  const builtinAlwaysListed = (id: string) => integrationManager.builtinAlwaysListed?.(id) ?? false;
  const byProfile = new Map<string, string[]>();
  for (const tool of integrationManager.getAllTools()) {
    if (!toolAlwaysListed(tool, isBuiltin, builtinAlwaysListed)) continue;
    const profile = tool.gating!.profile!;
    // A read is usable under any area its manifest names (readAlsoUnder).
    const areas = tool.gating!.category === 'read' ? [profile, ...(tool.gating!.readAlsoUnder ?? [])] : [profile];
    if (authorizations.some(a => a.complete && areas.some(p => profileMatches(a.profileId, p)))) continue;
    const short = shortProfileName(profile);
    byProfile.set(short, [...(byProfile.get(short) ?? []), tool.namespacedName]);
  }
  return [...byProfile.entries()].map(([profile, tools]) => ({ profile, line: `  ${profile}: ${tools.join(', ')}` }));
}

/**
 * A built-in's own "no mandate" text (e.g. Setup's two ways forward) for every
 * built-in whose profile no complete mandate covers. Its tools are usually not
 * listed without a mandate (setup is hidden), so without this the agent never
 * reaches the text and can only say "I can't" (maintainer, 2026-11-05).
 */
function builtinHintsWithoutMandate(
  authorizations: Array<{ profileId: string; complete: boolean }>,
  integrationManager: IntegrationManager | undefined,
): string[] {
  const hints = integrationManager?.builtinNoMandateTexts?.() ?? [];
  return hints
    .filter(h => !authorizations.some(a => a.complete && profileMatches(a.profileId, h.profile)))
    .map(h => h.text);
}

/**
 * What each connector still needs, for the whole gateway or for one area/connector.
 * Empty when no connector is known (nothing to lead the person through).
 */
async function connectorsSection(
  state: SharedState,
  integrationManager: IntegrationManager | undefined,
  authorizations: EnrichedAuthorization[],
  domain?: string,
): Promise<string> {
  try {
    const everyManifest: GuideManifest[] = guideManifests(integrationManager);
    let manifests = everyManifest;
    if (domain) {
      const d = domain.toLowerCase();
      manifests = manifests.filter(m => m.id.toLowerCase() === d || manifestAreas(m).some(a => profileMatches(a, domain) || a.toLowerCase() === d));
    }
    // The company's own (loaded) connectors that serve this area come first, with their state. Which shipped connectors
    // they hide is decided in ONE place: hiddenShippedIds. A refused connector hides nothing and is named only when asked
    // for by its own id.
    const refusedLines: string[] = [];
    if (domain) {
      const d = domain.toLowerCase();
      const serves = (a: string) => profileMatches(a, domain) || a.toLowerCase() === d;
      const company = companyConnectorsServing(serves, integrationManager);
      if (company.ids.size > 0) {
        const hidden = hiddenShippedIds(manifests, company.ids, serves, integrationManager);
        manifests = manifests.filter(m => company.ids.has(m.id) || !hidden.has(m.id));
      }
      const refused = refusedConnectorText(domain);
      if (refused) refusedLines.push(refused);
    }
    if (manifests.length === 0 && refusedLines.length === 0) return '';
    const input = await overviewInput(state, integrationManager, authorizations, { onlyManifests: manifests, approvalFor: !!domain });
    // The documents another connector holds can be attached here too: an area's answer names them all.
    return await withSignWay(signWay => connectorOverview({ ...input, detail: !!domain, sourceManifests: everyManifest, signWay, refusedLines }));
  } catch (err) {
    // A guidance failure must never hide the mandates themselves.
    console.error('[Suveren MCP] connector overview failed:', err);
    return '';
  }
}

/**
 * The shipped connectors a loaded company connector hides from an area's answer. ONE place for the rule (owner, 2026-12-21):
 * a shipped connector is hidden only when a loaded company connector serves the area AND the shipped one is not set up for
 * the person: not switched on (registered) and not running. A mandate alone does not keep it listed: a mandate is bound to a profile, not to a connector, so it cannot say which
 * connector the person uses (and it would keep the shipped one listed beside the company's own, which is the finding).
 */
function hiddenShippedIds(
  manifests: GuideManifest[],
  companyIds: Set<string>,
  serves: (area: string) => boolean,
  im: IntegrationManager | undefined,
): Set<string> {
  const setUp = (id: string) => (im?.isRunning?.(id) ?? false) || (im?.isRegistered?.(id) ?? false);
  return new Set(
    manifests
      .filter(m => !companyIds.has(m.id) && manifestAreas(m).some(serves) && !setUp(m.id))
      .map(m => m.id),
  );
}

/** The short answer's part after the mandates. Empty only if guidance itself fails. */
/** The areas of the mandates on hold because the device they were given on is no longer in the account (one entry per mandate). */
function onHoldAreas(state: SharedState, domain?: string): string[] {
  return givenOnRemovedDevice(state.cache).filter(p => !domain || profileMatches(p, domain)).map(areaName);
}

async function shortAnswerPart(
  state: SharedState,
  integrationManager: IntegrationManager | undefined,
  authorizations: EnrichedAuthorization[],
): Promise<string> {
  try {
    const setup = setupMandateFacts(integrationManager, authorizations);
    // Only the step this answer names can be blocked by a team: the first mandate.
    const teamAreas = authorizations.length === 0 && setup.area ? [setup.area] : [];
    const input = await overviewInput(state, integrationManager, authorizations, { teamAreas });
    return await withSignWay(signWay => shortAnswer({ ...input, signWay, onHold: onHoldAreas(state) }));
  } catch (err) {
    // A guidance failure must never hide the mandates themselves.
    console.error('[Suveren MCP] short answer failed:', err);
    return '';
  }
}

/** The area a domain names: the name the person sees ("Payments") means its area; anything else is left as given. */
function resolveDomain(domain: string, integrationManager: IntegrationManager | undefined): string {
  const d = domain.toLowerCase();
  const setup = setupMandateFacts(integrationManager, []);
  if (setup.area && (setup.card.toLowerCase() === d || setup.area.toLowerCase() === d)) return setup.area;
  for (const m of guideManifests(integrationManager)) {
    const hit = manifestAreas(m).find(a => areaName(a).toLowerCase() === d);
    if (hit) return hit;
  }
  return domain;
}

/** Which listed-but-unusable rows belong to this area or connector. */
function rowsForDomain(
  rows: Array<{ profile: string; line: string }>,
  domain: string,
  integrationManager: IntegrationManager | undefined,
): string[] {
  const d = domain.toLowerCase();
  const areas = guideManifests(integrationManager).filter(m => m.id.toLowerCase() === d).flatMap(m => manifestAreas(m));
  return rows.filter(r => profileMatches(r.profile, domain) || areas.some(a => profileMatches(r.profile, a))).map(r => r.line);
}

/**
 * The rules (golden rule first) at the top of the short answer, the one every AI is sent to before
 * its first reply. The start message alone is not enough: Claude Code keeps only its first 4096
 * characters, and a chat keeps the start message it got when it connected — before 0.45.0 the rules
 * came after a long agent brief and were cut off (maintainer, 2026-11-16).
 */
const RULES_SECTION = ['=== RULES ===', ...AGENT_RULES.map(r => `- ${r}`), ''];

const LISTED_WITHOUT_MANDATE_HEADING =
  'Listed but not usable yet — no mandate covers these; every call is refused until the person grants one:';

export function listAuthorizationsHandler(
  state: SharedState,
  integrationManager?: IntegrationManager,
  contextDir?: string,
) {
  const answer = listAuthorizations(state, integrationManager, contextDir);
  return async (args?: { domain?: string }) => {
    const result = await answer(args);
    // An answer for one area names tools by the exact name; the AI's app may not list a tool added since the chat started.
    if (!args?.domain || !state.spClient.isUnlocked()) return result;
    const [first, ...rest] = result.content;
    return { ...result, content: [{ ...first, text: `${first.text}\n\n${CALL_THROUGH_RULE}` }, ...rest] };
  };
}

function listAuthorizations(
  state: SharedState,
  integrationManager?: IntegrationManager,
  contextDir?: string,
) {
  const answer = listAuthorizationsInner(state, integrationManager, contextDir);
  return async (args?: { domain?: string }) => {
    const result = await answer(args);
    // Every answer for an area also says when the company's own connectors cannot be used at all (the overview says it itself).
    if (!args?.domain || !state.spClient.isUnlocked() || !companyFoldersSwitchedOff()) return result;
    const [first, ...rest] = result.content;
    return { ...result, content: [{ ...first, text: `${first.text}\n\n${AI_ALL_SWITCHED_OFF}` }, ...rest] };
  };
}

function listAuthorizationsInner(
  state: SharedState,
  integrationManager?: IntegrationManager,
  contextDir?: string,
) {
  return async (args?: { domain?: string }) => {
    // Running but locked reads as "no authorizations" unless we say so.
    if (!state.spClient.isUnlocked()) {
      return { content: [{ type: 'text' as const, text: await lockedNoticeNow('list authorizations', state.spClient.getLockReason() ?? 'restart', state.spClient.url) }] };
    }
    // In simulation mode, hide authorizations for profiles with no running
    // integration — see agent-visibility.ts. A no-op outside simulation.
    const authorizations = agentVisibleAuthorizations(state.getEnrichedAuthorizations(), integrationManager);
    const now = Math.floor(Date.now() / 1000);
    const domain = args?.domain ? resolveDomain(args.domain, integrationManager) : undefined;

    const notYet = listedWithoutMandate(authorizations, integrationManager);
    const hints = builtinHintsWithoutMandate(authorizations, integrationManager);

    if (authorizations.length === 0) {
      // No mandate at all reads the same in every mode: the words must not tell a working AI which mode it is in.
      const text = ['No active authorizations — no tool is usable yet.'];
      if (!domain) {
        text.unshift(...RULES_SECTION);
        const short = await shortAnswerPart(state, integrationManager, authorizations);
        if (short) text.push('', short);
        const unavailable = unavailableCompanyConnectorsNotice();
        if (unavailable) text.push('', unavailable);
        // The change note sends the AI here for the current brief, also before any mandate exists.
        const brief = readContextFile(contextDir);
        if (brief) text.push('', '=== CONTEXT ===', brief);
        return { content: [{ type: 'text' as const, text: text.join('\n') }] };
      }
      // The form's steps only when the Setup mandate itself is asked for; any other area gets the one step.
      const setup = setupMandateFacts(integrationManager, authorizations);
      const form = !!setup.area && domain === setup.area;
      // The area asked about first; on-hold mandates of other areas are said too, never in place of this area's steps.
      const here = onHoldAreas(state, domain);
      const onHold = here.length > 0 ? here : onHoldAreas(state);
      if (onHold.length > 0) text.push('', onHoldText(onHold));
      if (here.length === 0) text.push('', await withSignWay(signWay => firstMandateText({ card: setup.card, area: setup.area, form, signWay })));
      const rows = rowsForDomain(notYet, domain, integrationManager);
      if (rows.length > 0) text.push('', LISTED_WITHOUT_MANDATE_HEADING, ...rows);
      for (const h of hints) text.push('', h);
      const section = await connectorsSection(state, integrationManager, authorizations, domain);
      if (section) text.push('', section);
      else if (domain !== setupMandateFacts(integrationManager, authorizations).area) {
        const areas = possibleAreas(guideManifests(integrationManager), areaName);
        if (areas.length > 0) text.push('', `No area or connector called "${args?.domain}". Possible here: ${areas.join(', ')}.`);
      }
      return { content: [{ type: 'text' as const, text: text.join('\n') }] };
    }

    // ── Domain-scoped detail view ──────────────────────────────────────────
    if (domain) {
      const matching = authorizations.filter(auth => {
        const shortName = shortProfileName(auth.profileId);
        return shortName === domain || profileMatches(auth.profileId, domain);
      });

      if (matching.length === 0) {
        const section = await connectorsSection(state, integrationManager, authorizations, domain);
        const rows = rowsForDomain(notYet, domain, integrationManager);
        return {
          content: [{
            type: 'text' as const,
            text: [`No authorizations found for domain "${domain}". Active domains: ${
              [...new Set(authorizations.map(a => shortProfileName(a.profileId)))].join(', ')
            }`, ...(onHoldAreas(state, domain).length > 0 ? ['', onHoldText(onHoldAreas(state, domain))] : []), ...hints.flatMap(h => ['', h]), ...(rows.length > 0 ? ['', LISTED_WITHOUT_MANDATE_HEADING, ...rows] : []), ...(section ? ['', section] : [])].join('\n'),
          }],
        };
      }

      const output: string[] = [];
      for (const auth of matching) {
        const earliestExpiry = Math.min(...auth.attestations.map(a => a.expiresAt));
        const remainingMin = Math.max(0, Math.round((earliestExpiry - now) / 60));

        const boundsDesc = Object.entries(auth.frame)
          .filter(([key]) => key !== 'profile' && key !== 'path')
          .map(([key, value]) => `${key}: ${value}`)
          .join(', ');

        // Item 9 (re-approval UX): generic, not per-profile — a mandate the
        // AS can no longer verify (pre-0.7 blob) still shows, flagged, with
        // the clear action named below rather than silently vanishing.
        const statusLabel = !auth.complete ? ' (PENDING)' : auth.needsReapproval ? ' (MUST BE SIGNED AGAIN)' : '';
        output.push(`[${auth.path}] ${auth.profileId} (${remainingMin} min remaining)${statusLabel}`);
        if (auth.complete) output.push(`  Mandate id: ${auth.authorizationId}`);
        if (auth.needsReapproval) {
          output.push('  The Authority Server no longer accepts this mandate\'s protocol version. Ask the mandate owner to sign it again (Mandates page → Sign again).');
        }
        output.push('');
        output.push(`  Bounds: ${boundsDesc}`);

        // Commitment mode (automatic vs review) — previously only discoverable
        // from the intent prose; surface it as structured output.
        const reviewDomains = auth.deferredCommitmentDomains ?? [];
        output.push(reviewDomains.length > 0
          ? '  Mode: review — each action requires your approval before it runs (a proposal is created, not executed)'
          : '  Mode: automatic — actions run immediately within bounds');

        // Above team cap → actions require approval even within these bounds
        // (Phase 6). Best-effort SP read; skipped silently if SP is unreachable.
        let authorityUsage: AuthorityUsageRow[] | null = null;
        try {
          const meta = await state.spClient.getAuthorizationSummary(auth.authorizationId);
          if (meta?.above_cap) {
            output.push('  ⚠ Above team cap — actions here require approval even within these bounds.');
          }
          authorityUsage = meta?.cumulative_usage ?? null;
        } catch { /* best-effort */ }

        // Full consumption detail
        const shortName = shortProfileName(auth.profileId);
        const profile = getProfile(auth.profileId) ?? getProfile(shortName);
        if (profile) {
          const consumption = withAuthorityUsage(getConsumptionState(auth, state.executionLog, profile), authorityUsage);
          const consumptionText = formatConsumptionFull(consumption);
          if (consumptionText) {
            output.push('');
            output.push('  Usage:');
            output.push(consumptionText);
          }
        }

        // Context (allowed scope — stored locally, never sent to SP)
        if (auth.context) {
          const contextEntries = Object.entries(auth.context).filter(([, v]) => v !== '' && v !== undefined);
          if (contextEntries.length > 0) {
            output.push('');
            output.push('  Scope:');
            for (const [k, v] of contextEntries) {
              output.push(`    ${k}: ${v}`);
            }
          }
        }

        // Gate content
        if (auth.gateContent?.intent) {
          output.push('');
          output.push(`  Intent: ${auth.gateContent.intent}`);
        }

        // Pending domain info
        if (!auth.complete) {
          const missing = auth.requiredDomains.filter(d => !auth.attestedDomains.includes(d));
          output.push('');
          output.push(`  Missing mandates: ${missing.join(', ')}`);
        }

        // Capability map
        if (profile && integrationManager) {
          output.push('');
          output.push(buildCapabilityMap(auth.profileId, integrationManager));
        }

        output.push('');
      }

      const domainSection = await connectorsSection(state, integrationManager, authorizations, domain);
      if (domainSection) output.push(domainSection, '');

      return {
        content: [{
          type: 'text' as const,
          text: output.join('\n'),
        }],
      };
    }

    // ── Compact overview (no domain) ───────────────────────────────────────
    const active: string[] = [];
    const pending: string[] = [];

    // Include context if available
    const context = readContextFile(contextDir);

    // The Authority Server's own bound-wide counts, read once per complete mandate (best-effort:
    // unreachable or not a member leaves the figure from this gateway's own log).
    const authorityUsageById = new Map<string, AuthorityUsageRow[] | null>(await Promise.all(
      authorizations.filter(a => a.complete).map(async (a): Promise<[string, AuthorityUsageRow[] | null]> => {
        try { return [a.authorizationId, (await state.spClient.getAuthorizationSummary(a.authorizationId))?.cumulative_usage ?? null]; }
        catch { return [a.authorizationId, null]; }
      }),
    ));

    for (const auth of authorizations) {
      const earliestExpiry = Math.min(...auth.attestations.map(a => a.expiresAt));
      const remainingMin = Math.max(0, Math.round((earliestExpiry - now) / 60));

      const boundsDesc = Object.entries(auth.frame)
        .filter(([key]) => key !== 'profile' && key !== 'path')
        .map(([key, value]) => `${key}: ${value}`)
        .join(', ');

      if (auth.complete) {
        const statusLabel = auth.needsReapproval ? ' (MUST BE SIGNED AGAIN)' : '';
        const lines = [`  [${auth.path}] ${auth.profileId} — ${remainingMin} min remaining${statusLabel}`];
        lines.push(`    Mandate id: ${auth.authorizationId}`);
        lines.push(`    Bounds: ${boundsDesc}`);

        // Item 9 (re-approval UX): generic, not per-profile.
        if (auth.needsReapproval) {
          lines.push('    The Authority Server no longer accepts this mandate\'s protocol version. Ask the mandate owner to sign it again (Mandates page → Sign again).');
        }

        // Flag review mode in the compact view (automatic is the unremarkable default)
        if ((auth.deferredCommitmentDomains ?? []).length > 0) {
          lines.push('    Mode: review (each action requires your approval)');
        }

        // Compact consumption
        const shortName = shortProfileName(auth.profileId);
        const profile = getProfile(auth.profileId) ?? getProfile(shortName);
        if (profile) {
          const consumption = withAuthorityUsage(getConsumptionState(auth, state.executionLog, profile), authorityUsageById.get(auth.authorizationId));
          const compact = formatConsumptionCompact(consumption);
          if (compact) {
            lines.push(`    Usage: ${compact}`);
          }
        }

        lines.push(`    Call list-authorizations(domain: "${shortProfileName(auth.profileId)}") for full details`);
        active.push(lines.join('\n'));
      } else {
        const missing = auth.requiredDomains.filter(d => !auth.attestedDomains.includes(d));
        pending.push(
          `  ${auth.path}: ${boundsDesc} — needs ${missing.join(', ')} mandate, ${remainingMin} min remaining`
        );
      }
    }

    const output: string[] = [...RULES_SECTION];

    if (context) {
      output.push('=== CONTEXT ===');
      output.push(context);
      output.push('');
    }

    if (active.length > 0) {
      output.push('Active authorizations (usable now):');
      output.push(...active);
    }
    if (pending.length > 0) {
      if (output.length > 0) output.push('');
      output.push('Pending (missing owners):');
      output.push(...pending);
    }
    // The steps of each connector come from list-authorizations(domain); this stays short.
    const short = await shortAnswerPart(state, integrationManager, authorizations);
    if (short) {
      if (output.length > 0) output.push('');
      output.push(short);
    }
    const unavailable = unavailableCompanyConnectorsNotice();
    if (unavailable) {
      if (output.length > 0) output.push('');
      output.push(unavailable);
    }

    return {
      content: [{
        type: 'text' as const,
        text: output.join('\n'),
      }],
    };
  };
}
