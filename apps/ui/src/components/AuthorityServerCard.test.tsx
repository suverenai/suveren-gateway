import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import { FingerprintCheck } from './AuthorityServerCard';

/** Text only, whitespace collapsed, so the sentence is checked as the person reads it. */
const text = (asUrl: string) => renderToString(<FingerprintCheck asUrl={asUrl} />).replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();

describe('where the key fingerprint is compared', () => {
  it.each(['https://www.suveren.ai', 'https://suveren.ai', 'https://WWW.SUVEREN.AI/'])('the hosted server (%s): the fingerprint published at suveren.ai/security', (url) => {
    expect(text(url)).toBe('Compare it with the fingerprint published at suveren.ai/security.');
    expect(renderToString(<FingerprintCheck asUrl={url} />)).toContain('href="https://www.suveren.ai/security"');
  });

  it.each(['https://as.example.com', 'http://127.0.0.1:4100', 'https://staging.suveren.ai'])('a company\'s own server (%s): ask the administrator, by phone or in person', (url) => {
    expect(text(url)).toBe("Ask your administrator for this server's key fingerprint and compare it with the one above, by phone or in person. If they differ, stop and tell your administrator.");
  });

  it('neither text points to an admin page that does not exist', () => {
    for (const url of ['https://www.suveren.ai', 'https://as.example.com']) expect(text(url)).not.toMatch(/admin page/i);
  });
});
