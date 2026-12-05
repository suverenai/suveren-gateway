/**
 * The line Suveren adds at the end of an outgoing message, shown under the text so the person
 * approves what is really sent. One box for the gateway page and the phone (security plan A5).
 * The words are the gateway's own, never the AI's; the number of the ticket is issued after approval.
 */
import { ADDED_LINE_LABEL, type AddedLine } from '../lib/added-line';

export function AddedLineBox({ line }: { line: AddedLine }) {
  return (
    <div className="preview-box" data-testid="added-line">
      <h4>{ADDED_LINE_LABEL}</h4>
      <p data-testid="added-line-text" style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere' }}>{line.text}</p>
    </div>
  );
}
