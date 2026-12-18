/**
 * Every word of the notice on the connectors page for an IT policy file the gateway did not trust. ONE module.
 * Wording decided by the owner (text round 0.57, N-11 option A). The path and the reason are the gateway's own (backend
 * truth). Nothing here reaches the AI.
 */
import type { PolicyFileNotice } from './sp-client';

export const POLICY_NOTICE = {
  heading: 'Not loaded',
  sub: "your company's connectors",
  body: "This gateway did not load your company's connectors. The file with IT's settings on this computer is not protected the way this version needs. Your AI cannot use them until IT fixes it.",
  forIt: (path: string | null, reason: string) =>
    `For IT: ${path ?? 'the policy file'} does not count as IT's: ${reason}.`,
} as const;

export function policyNoticeForIt(n: PolicyFileNotice): string {
  return POLICY_NOTICE.forIt(n.path, n.reason);
}
