/**
 * The line the gateway adds at the end of an outgoing message (security plan A5).
 * The gateway builds it once (apps/mcp-server receipt-footer.ts `addedLinePreview`) and
 * seals it in the card context as `added_line: { field, text }`; the gateway page and the
 * phone read it from there, so the card shows exactly the line that will be sent, with
 * "(number after approval)" where the ticket number goes.
 */

export interface AddedLine {
  /** The argument the line is added to (the tool's declared message text). */
  field: string;
  /** The exact line. */
  text: string;
}

/** The label above the line. The approved wording. */
export const ADDED_LINE_LABEL = 'Added at the end by Suveren:';

const MAX_TEXT = 2000;

/**
 * The added line of an opened card context, or null. Shown only when the context
 * carries one in the right shape; the gateway leaves it out when a call must get none
 * (an update without the text). Anything else is no line, never a guess. Older gateways send none.
 */
export function addedLineOf(context: unknown, args: Record<string, unknown> | null): AddedLine | null {
  if (typeof context !== 'object' || context === null || Array.isArray(context)) return null;
  const line = (context as Record<string, unknown>).added_line;
  if (typeof line !== 'object' || line === null || Array.isArray(line)) return null;
  const { field, text } = line as Record<string, unknown>;
  if (typeof field !== 'string' || field === '' || typeof text !== 'string' || text === '' || text.length > MAX_TEXT) return null;
  return { field, text };
}
