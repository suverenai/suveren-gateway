import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import { FingerprintCheck } from './AuthorityServerCard';

/** Text only, whitespace collapsed, so the sentence is checked as the person reads it. */
const text = (asUrl: string) => renderToString(<FingerprintCheck asUrl={asUrl} />).replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();

describe('where the key fingerprint is compared', () => {
  it.each(['https://as.example.com', 'http://127.0.0.1:4100', 'https://staging.suveren.ai', 'https://www.suveren.ai', 'https://suveren.ai', 'https://WWW.SUVEREN.AI/'])('every server (%s): ask the administrator, by phone or in person', (url) => {
    expect(text(url)).toBe("Ask your administrator for this server's key fingerprint and compare it with the one above, by phone or in person. If they differ, stop and tell your administrator.");
  });

  it('the text points to no admin page and no suveren.ai page', () => {
    for (const url of ['https://www.suveren.ai', 'https://as.example.com']) expect(text(url)).not.toMatch(/admin page|suveren\.ai\/security/i);
  });
});
