/**
 * The owner's text round of 29 Dec 2026, item 26 (A): on a mandate proposal card the title is the AI's, labelled like the
 * intent. Pinned verbatim so a later edit is deliberate.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { MANDATE_TITLE_BY_AI } from './MandateProposalCard';

describe('item 26 (A): the mandate title on the card', () => {
  it('the label, verbatim, and the card row uses it', () => {
    expect(MANDATE_TITLE_BY_AI).toBe('Title, written by the AI');
    const body = readFileSync(new URL('./ApprovalBody.tsx', import.meta.url), 'utf8');
    expect(body).toContain('{parts.title && <><dt>{MANDATE_TITLE_BY_AI}</dt><dd>{parts.title}</dd></>}');
    expect(body).not.toContain('<dt>Title</dt>');
  });
});
