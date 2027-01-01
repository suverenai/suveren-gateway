/**
 * A proposal's headline and, apart from it, the AI's words: one function for the card, the rows, "Next: …" and the phone.
 *  - a mandate the AI proposes: the action and the area; the AI's title beside it (lib/mandate-proposal.ts);
 *  - every other action: the connector's sentence (lib/approval-summary.ts). The gateway has the manifests; a host without them takes
 *    the sentence from its own code (host.ts `builtInHeadlines`), and only for a tool in the proposal's own area. Any other tool shows
 *    its bare name, drawn as a name.
 */
import { approvalHost } from '../host';
import type { IntegrationManifest, Proposal } from '../types';
import { AREA_NOT_CHECKED, resolveAreaName, type AreaCatalogEntry } from './area';
import { approvalSummary, unknownToolSummary, type Summary, type SummaryPreview } from './approval-summary';
import { splitTool } from './approval-view';
import { isMandateTool, mandateSummary, mandateTargetProfile } from './mandate-proposal';
import { shortProfileId } from './profile-identity';

/** The area's name when the catalog holds the area; null otherwise, so a made-up area id never becomes words of a headline. */
export function knownAreaName(profileId: string, catalog: readonly AreaCatalogEntry[]): string | null {
  const short = shortProfileId(profileId);
  if (!catalog.some((p) => shortProfileId(p.id) === short)) return null;
  const name = resolveAreaName(profileId, catalog);
  return name === AREA_NOT_CHECKED ? null : name;
}

/** The built-in sentences that may speak for this proposal: the tool's own, when its area is the proposal's. */
function builtInFor(proposal: Pick<Proposal, 'tool' | 'profileId'>, all: IntegrationManifest[]): IntegrationManifest[] {
  const { integrationId, toolName } = splitTool(proposal.tool);
  const m = all.find((x) => x.id === integrationId);
  const rules = m?.toolGating?.overrides;
  const rule = rules && Object.prototype.hasOwnProperty.call(rules, toolName) ? (rules[toolName] as { profile?: string } | null) : null;
  const area = rule?.profile ?? m?.profile;
  return m && rule && area && shortProfileId(area) === shortProfileId(proposal.profileId) ? [m] : [];
}

export function proposalSummary(
  proposal: Pick<Proposal, 'tool' | 'profileId'>,
  args: Record<string, unknown> | null | undefined,
  o: { manifests?: IntegrationManifest[]; catalog: readonly AreaCatalogEntry[]; preview?: SummaryPreview },
): Summary {
  if (isMandateTool(proposal.tool)) {
    return mandateSummary(proposal.tool, args, args ? knownAreaName(mandateTargetProfile(args, ''), o.catalog) : null);
  }
  const own = approvalHost().builtInHeadlines;
  if (!own) return approvalSummary(proposal.tool, args, o.manifests, undefined, o.preview);
  const known = builtInFor(proposal, own);
  return known.length > 0 ? approvalSummary(proposal.tool, args, known, undefined, o.preview, false) : unknownToolSummary(proposal.tool);
}
