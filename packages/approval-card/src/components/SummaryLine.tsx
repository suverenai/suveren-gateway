import { AI_TEXT_LABEL, type Summary } from '../lib/approval-summary';
import { MANDATE_TITLE_LABEL } from '../lib/mandate-proposal';

/** The headline's words; a tool's bare name stands in code style, so it reads as a name and never as a sentence. */
export function Headline({ summary }: { summary: Summary }) {
  return summary.isToolName ? <code className="sum-tool">{summary.headline}</code> : <>{summary.headline}</>;
}

/**
 * A headline in a one-line place (a list row, a ticket, "Next: …"): the gateway's sentence, then the AI's words, told apart
 * by the label in words, never by colour alone. The blanks are part of the text, so it reads right aloud and when copied.
 */
export function SummaryLine({ summary }: { summary: Summary }) {
  return (
    <>
      <Headline summary={summary} />
      {summary.aiText && (
        <>
          {' '}
          <span className="sum-ai" data-testid="summary-ai-text">
            <span className="sum-ai-l">{AI_TEXT_LABEL}:</span> <bdi>{summary.aiText}</bdi>
          </span>
        </>
      )}
      {summary.title && (
        <>
          {' '}
          <span className="sum-ai sum-own" data-testid="summary-title">
            <span className="sum-ai-l">{MANDATE_TITLE_LABEL}:</span> <bdi>{summary.title}</bdi>
          </span>
        </>
      )}
    </>
  );
}

/** A mandate's own title under a card's headline: the person's, so its label does not name the AI. */
export function CardOwnTitle({ text }: { text: string }) {
  return (
    <p className="av3-ai av3-own" style={{ order: 1 }} data-testid="card-own-title">
      <span className="av3-ai-l">{MANDATE_TITLE_LABEL}<span className="sr-only">:</span></span> <bdi className="av3-ai-t">{text}</bdi>
    </p>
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
