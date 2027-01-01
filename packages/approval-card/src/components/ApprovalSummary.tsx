import type { IntegrationManifest, Proposal } from '../types';
import { useProposalContent } from '../lib/use-proposal-content';
import { proposalSummary } from '../lib/proposal-summary';
import { SummaryLine } from './SummaryLine';
import { summaryPreviewFrom, useProposalPreview } from '../lib/preview-store';
import { useAreaCatalog } from '../lib/area-catalog';

/**
 * The approval's one sentence for list rows (UI spec §12.2): decrypts the
 * proposal's sealed values on this device — same path as the card — and fills
 * the manifest's summary template. Until then, or without a template, the
 * plain action name. What the AI wrote follows the sentence, labelled. A mandate proposal reads "New mandate for Email", then the
 * AI's title, labelled the same way.
 */
export function ApprovalSummary({ proposal, manifests }: { proposal: Proposal; manifests: IntegrationManifest[] | undefined }) {
  const content = useProposalContent(proposal);
  // `{x|ref}` names a record once the card has read it (preview-store.ts).
  const preview = useProposalPreview(proposal.id);
  const catalog = useAreaCatalog();
  return <SummaryLine summary={proposalSummary(proposal, content.toolArgs, { manifests, catalog, preview: summaryPreviewFrom(preview, content.toolArgs) })} />;
}
