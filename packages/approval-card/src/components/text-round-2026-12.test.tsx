/**
 * The owner's text round of 29 Dec 2026, item 26 (A): on a mandate proposal card the title is the AI's, labelled like the
 * intent. A host whose mandate the person wrote (the phone's own gives) keeps "Title". Rendered, not read from source.
 */
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MandateProposalBody, MANDATE_TITLE_BY_AI, type MandateCardModel } from './MandateProposalCard';

const model: MandateCardModel = {
  area: 'Records', age: '2 min', mode: 'review', name: 'Weekly invoices', summary: '', intent: 'Send the weekly invoices.',
  valid: '', limits: [], scope: [], technical: { one: 'New mandate · Records' },
};
const label = (m: MandateCardModel) => /data-testid="mandate-title-label">([^<]*)</.exec(renderToStaticMarkup(<MandateProposalBody model={m} />))?.[1];

describe('item 26 (A): the mandate title on the card', () => {
  it('the label, verbatim, on a card the AI proposed', () => {
    expect(MANDATE_TITLE_BY_AI).toBe('Title, written by the AI');
    expect(label(model)).toBe('Title, written by the AI');
  });
  it('the person\'s own give keeps "Title"', () => {
    expect(label({ ...model, titleLabel: 'Title' })).toBe('Title');
  });
});
