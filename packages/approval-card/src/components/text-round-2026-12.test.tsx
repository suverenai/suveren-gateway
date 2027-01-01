/**
 * The owner's text round of 29 Dec 2026, item 26 (A): on a mandate proposal card the title is the AI's, labelled like the
 * intent. A host whose mandate the person wrote (the phone's own gives) keeps "Title". Rendered, not read from source.
 */
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MandateProposalBody, MANDATE_TITLE_BY_AI, type MandateCardModel } from './MandateProposalCard';

const model: MandateCardModel = {
  headline: 'New mandate for Records', aiTitle: 'Weekly invoices', area: 'Records', age: '2 min', mode: 'review', name: 'Weekly invoices', summary: '', intent: 'Send the weekly invoices.',
  valid: '', limits: [], scope: [], technical: { one: 'New mandate · Records' },
};
const label = (m: MandateCardModel) => /data-testid="mandate-title-label">([^<]*)</.exec(renderToStaticMarkup(<MandateProposalBody model={m} />))?.[1];

describe('item 26 (A): the mandate title on the card', () => {
  it('the label, verbatim, on a card the AI proposed', () => {
    expect(MANDATE_TITLE_BY_AI).toBe('Title, written by the AI');
    expect(label(model)).toBe('Title, written by the AI');
  });
  it('the headline is the action and the area; the AI\'s title stands right below it, labelled', () => {
    const html = renderToStaticMarkup(<MandateProposalBody model={model} />);
    expect(html).toMatch(/<h2[^>]*>New mandate for Records<\/h2><p[^>]*data-testid="approval-ai-text"><span[^>]*>Written by the AI<span class="sr-only">:<\/span><\/span> <bdi[^>]*>Weekly invoices<\/bdi>/);
    // The intent has its own label, once.
    expect(html.match(/Intent — written by the AI/g)).toHaveLength(1);
  });
  it('the person\'s own give keeps "Title"', () => {
    expect(label({ ...model, titleLabel: 'Title' })).toBe('Title');
  });
});
