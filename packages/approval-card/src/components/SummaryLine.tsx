import { AI_TEXT_LABEL, type Summary } from '../lib/approval-summary';

/**
 * A headline in a one-line place (a list row, a ticket, "Next: …"): the gateway's sentence, then the AI's words, told apart
 * by the label in words, never by colour alone. The blanks are part of the text, so it reads right aloud and when copied.
 */
export function SummaryLine({ summary }: { summary: Summary }) {
  return (
    <>
      {summary.headline}
      {summary.aiText && (
        <>
          {' '}
          <span className="sum-ai" data-testid="summary-ai-text">
            <span className="sum-ai-l">{AI_TEXT_LABEL}:</span> <bdi>{summary.aiText}</bdi>
          </span>
        </>
      )}
    </>
  );
}

/** The card's own line under its title (owner's decision 2027-01-01): the label, then what the AI wrote.
 *  The colon is for a screen reader and for copied text: without it both would run into one sentence. */
export function CardAiText({ text }: { text: string }) {
  return (
    <p className="av3-ai" style={{ order: 1 }} data-testid="approval-ai-text">
      <span className="av3-ai-l">{AI_TEXT_LABEL}<span className="sr-only">:</span></span> <bdi className="av3-ai-t">{text}</bdi>
    </p>
  );
}
