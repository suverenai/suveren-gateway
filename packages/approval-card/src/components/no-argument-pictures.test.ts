/** No picture is drawn from the arguments of a request (security plan A4): not a web address, not inline data, not `_imagePreview`. */
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { ArgValue, NotSealedArgs } from './ProposalArgs';
import { argRows } from '../lib/approval-view';

const PIC = 'data:image/png;base64,AAAA';
const display = { approvalView: { imagePath: { label: 'Image file', note: 'not sealed' }, imageUrl: { label: 'Image link', note: 'not sealed' } } };

describe('an argument is never drawn as a picture', () => {
  it('inline image data and web addresses in arguments are text, not <img>', () => {
    const args = { banner: PIC, photo: 'https://x.example/a.png', image_url: 'https://x.example/b.png' };
    for (const row of argRows(args, undefined)) expect(renderToStaticMarkup(createElement(ArgValue, { row }))).not.toContain('<img');
    const row = argRows(args, undefined).find((r) => r.key === 'banner')!;
    expect(renderToStaticMarkup(createElement(ArgValue, { row }))).toContain(PIC);
  });
  it('a request carrying _imagePreview (data or web) draws no <img> in the Not sealed block', () => {
    for (const v of [PIC, 'https://x.example/c.png']) {
      const html = renderToStaticMarkup(createElement(NotSealedArgs, { args: { imagePath: '/a.png', imageUrl: 'https://x.example/a.png', _imagePreview: v }, display }));
      expect(html).not.toContain('<img');
    }
  });
});
