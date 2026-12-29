/**
 * R3-1 (re-check 2026-12-29): whose records may the approval card read on THIS computer?
 *
 * The card's reads (the declared preview, the request link and the customer's history, an attachment's live copy) run on this
 * gateway's connectors. They show the records the action touches only when this gateway itself filed the request: then the action
 * runs here, against these connectors. A colleague's request runs on the owner's computer; this computer's connectors hold the
 * approver's own records, with a per-computer connector (ERP Local) other records under the same ids. The same person on a second
 * computer is no different: the action runs on the computer that filed it.
 *
 * The decision is a LOCAL fact, never the Authority Server's unsigned `createdBy`: this gateway's own submission record for the
 * proposal id, with the same tool and the same arguments (the hash it recorded when it filed them). No record: not read here (fail
 * closed). Trade-off: after this gateway's data folder is wiped, its own open cards lose their reads too (the values that run stay).
 */
import { hashToolArgs } from './execution-journal';
import type { SubmittedProposal } from './proposal-submission-store';

export const NOT_THIS_COMPUTER = 'not_this_computer' as const;

/** True only when this gateway filed this proposal with exactly this tool and these arguments. */
export function filedHere(record: SubmittedProposal | undefined, tool: string, toolArgs: unknown): boolean {
  if (!record) return false;
  if (record.tool !== tool) return false;
  return record.toolArgsHash === hashToolArgs(toolArgs);
}

/**
 * The Request and History rows for a request filed elsewhere, decided from the bound arguments and the manifest alone (no read):
 * "not on this computer" only where the card would otherwise read something; the ordinary "nothing linked" states where it would not.
 */
export function requestContextFiledElsewhere(
  toolArgs: Record<string, unknown>,
  gating: { contextKeys?: unknown; sourceFromArg?: { arg: string } } | null | undefined,
  sourceArg: string,
): { request: { status: 'none' } | { status: typeof NOT_THIS_COMPUTER }; history: { status: 'no_customer_link' } | { status: typeof NOT_THIS_COMPUTER } } {
  const present = (v: unknown): boolean => v !== undefined && v !== null && v !== '';
  const linked = present(toolArgs[sourceArg]) || (!!gating?.sourceFromArg?.arg && present(toolArgs[gating.sourceFromArg.arg]));
  const keyed = linked || (!!gating?.contextKeys && typeof gating.contextKeys === 'object' && Object.keys(gating.contextKeys as object).length > 0);
  return {
    request: linked ? { status: NOT_THIS_COMPUTER } : { status: 'none' },
    history: keyed ? { status: NOT_THIS_COMPUTER } : { status: 'no_customer_link' },
  };
}
