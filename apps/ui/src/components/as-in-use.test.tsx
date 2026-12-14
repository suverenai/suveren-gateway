import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthorityServerInUseLine, AuthorityServerInUse } from './AuthorityServerInUse';
import { AS_IN_USE } from '../lib/as-in-use-texts';

const text = (html: string): string => html.replace(/<[^>]+>/g, '');

describe('the line that names the Authority Server before sign-in', () => {
  it('has the approved words', () => expect(AS_IN_USE.line('as.example.com')).toBe('This gateway uses as.example.com'));

  it('names the host of the server the gateway reports', () => {
    expect(text(renderToStaticMarkup(<AuthorityServerInUseLine asUrl="https://as.example-company.com" />))).toBe(AS_IN_USE.line('as.example-company.com'));
    expect(text(renderToStaticMarkup(<AuthorityServerInUseLine asUrl="http://127.0.0.1:4100" />))).toBe(AS_IN_USE.line('127.0.0.1:4100'));
    expect(text(renderToStaticMarkup(<AuthorityServerInUseLine asUrl="https://www.suveren.ai" />))).toBe(AS_IN_USE.line('suveren.ai'));
  });

  it('shows nothing until the address is known: never a guessed server', () => {
    for (const u of [undefined, null, '', 'not a url']) expect(renderToStaticMarkup(<AuthorityServerInUseLine asUrl={u} />)).toBe('');
    expect(renderToStaticMarkup(<AuthorityServerInUse />)).toBe(''); // outside the auth context
  });
});
