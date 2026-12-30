/**
 * R3-1 (re-check 2026-12-29): the card for a request filed on another computer. What the approver's own connectors would have shown
 * ("Now (from ERP)", "Unchanged in ERP", "You approve revision N") never appears; the box says the records are not available here.
 */
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PreviewBoxBody } from './PreviewBox';

describe('a colleague\'s card: no record read on this computer (R3-1)', () => {
  it('the preview box names no system record, no change and no revision; it says not available on this computer', () => {
    const h = renderToStaticMarkup(
      <PreviewBoxBody resp={{ status: 'unavailable', reason: 'not_this_computer' }} systemName="ERP" toolArgs={{ quote_id: 'A-2026-002', revision: 1 }} />,
    );
    expect(h).toMatch(/not available on this computer/i);
    expect(h).toContain('data-preview-status="unavailable"');
    expect(h).not.toMatch(/Now \(from|from ERP|Unchanged in|You approve revision|revision 1/);
  });
});
