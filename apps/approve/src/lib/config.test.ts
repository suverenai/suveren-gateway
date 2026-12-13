// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { resolveAsUrl } from './config';
import { sameAsOrigin } from './same-origin';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); document.head.innerHTML = ''; });

describe('the Authority Server address: page meta > build > none (refused)', () => {
  it('uses the meta tag first', () => {
    expect(resolveAsUrl('https://as.company.example/', 'https://build.example')).toBe('https://as.company.example');
  });
  it('uses the build address when the tag is empty', () => {
    expect(resolveAsUrl('', 'https://build.example')).toBe('https://build.example');
    expect(resolveAsUrl('  ', 'https://build.example')).toBe('https://build.example');
    expect(resolveAsUrl(null, 'https://build.example')).toBe('https://build.example');
  });
  it('refuses when neither is set: there is no default server', () => {
    expect(() => resolveAsUrl('', undefined)).toThrow(/VITE_AS_URL is not set/);
    expect(() => resolveAsUrl(null, '')).toThrow(/VITE_AS_URL is not set/);
  });
  it('an invalid meta value fails; it never falls back to the build address', () => {
    expect(() => resolveAsUrl('http://as.company.example', 'https://build.example')).toThrow(/suveren-as-url/);
    expect(() => resolveAsUrl('not a url', undefined)).toThrow(/suveren-as-url/);
  });
  it('accepts http only for localhost', () => {
    expect(resolveAsUrl('http://localhost:4100', undefined)).toBe('http://localhost:4100');
  });

  it('the module reads the tag from the page at load', async () => {
    document.head.innerHTML = '<meta name="suveren-as-url" content="https://as.company.example">';
    vi.stubEnv('VITE_AS_URL', 'https://build.example');
    const { AS_URL } = await import('./config');
    expect(AS_URL).toBe('https://as.company.example');
  });
  it('the module with an empty tag uses the build address (app.suveren.ai unchanged)', async () => {
    document.head.innerHTML = '<meta name="suveren-as-url" content="">';
    vi.stubEnv('VITE_AS_URL', 'https://build.example');
    const { AS_URL } = await import('./config');
    expect(AS_URL).toBe('https://build.example');
  });
  it('the module with an empty tag and no build address throws at load', async () => {
    document.head.innerHTML = '<meta name="suveren-as-url" content="">';
    vi.stubEnv('VITE_AS_URL', '');
    await expect(import('./config')).rejects.toThrow(/VITE_AS_URL is not set/);
  });
  it('the module with an invalid tag throws at load', async () => {
    document.head.innerHTML = '<meta name="suveren-as-url" content="ftp://x">';
    await expect(import('./config')).rejects.toThrow(/suveren-as-url/);
  });
});

describe('sameAsOrigin', () => {
  it('ignores a trailing slash, a path and letter case of the host', () => {
    expect(sameAsOrigin('https://as.test', 'https://as.test/')).toBe(true);
    expect(sameAsOrigin('https://AS.Test', 'https://as.test')).toBe(true);
    expect(sameAsOrigin('https://as.test:443', 'https://as.test')).toBe(true);
  });
  it('keeps different origins different, www included', () => {
    expect(sameAsOrigin('https://www.suveren.ai', 'https://suveren.ai')).toBe(false);
    expect(sameAsOrigin('https://as.test', 'http://as.test')).toBe(false);
    expect(sameAsOrigin('https://as.test:8443', 'https://as.test')).toBe(false);
  });
  it('an unparsable address is never the same', () => {
    expect(sameAsOrigin('nonsense', 'nonsense')).toBe(false);
  });
});
