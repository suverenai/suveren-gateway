/**
 * Audit M14: look-alike and invisible characters in addresses. Made-up connector arguments (`guests`, `copy`, `who`), so a
 * name written into code would fail these cases.
 */
import { describe, it, expect } from 'vitest';
import { checkAddress, checkAddressArgs } from '../src/lib/address-safety';

const MAP = {
  guests: [{ field: 'g', transform: 'join', item: 'mail', format: 'email' }],
  copy: [{ field: 'g', transform: 'join', format: 'email' }],
  note: 'n',
} as never;

describe('checkAddress', () => {
  it('a plain ASCII address is unchanged', () => {
    expect(checkAddress('anna.k+x@Example.com')).toEqual({ ok: true, address: 'anna.k+x@Example.com' });
  });
  it('normalises compatibility forms to NFKC (a full-width @ and letters)', () => {
    expect(checkAddress('anna＠example.com')).toEqual({ ok: true, address: 'anna@example.com' });
    expect(checkAddress('ａnna@example.com')).toEqual({ ok: true, address: 'anna@example.com' });
  });
  it.each([
    ['zero-width space', 'an​na@example.com'],
    ['word joiner', 'anna@exam⁠ple.com'],
    ['byte-order mark', '﻿anna@example.com'],
    ['soft hyphen', 'anna@exam­ple.com'],
    ['right-to-left override', 'anna@example‮.com'],
    ['hangul filler', 'annaㅤ@example.com'],
    ['variation selector', 'anna@example.com️'],
    ['control character', 'anna@example\u0007.com'],
  ])('refuses %s', (_n, a) => {
    expect(checkAddress(a).ok).toBe(false);
  });
  it('refuses a domain label that mixes Latin and Cyrillic', () => {
    const v = checkAddress('anna@pаypal.com'); // Cyrillic a
    expect(v).toMatchObject({ ok: false });
    expect((v as { reason: string }).reason).toMatch(/mixes alphabets/);
  });
  it('a domain in one other alphabet is allowed, and sent in its punycode form', () => {
    expect(checkAddress('anna@bücher.de')).toEqual({ ok: true, address: 'anna@xn--bcher-kva.de' });
    expect(checkAddress('anna@аррӏе.com')).toMatchObject({ ok: true });
    expect((checkAddress('anna@аррӏе.com') as { address: string }).address).toMatch(/@xn--/);
  });
});

describe('checkAddressArgs', () => {
  it('rewrites string, list and object items; other arguments are untouched', () => {
    const r = checkAddressArgs(MAP, { guests: [{ mail: 'a＠x.example', name: 'A' }, { mail: 'b@y.example' }], copy: 'c@bücher.de', note: 'z​' });
    expect(r).toEqual({ ok: true, args: { guests: [{ mail: 'a@x.example', name: 'A' }, { mail: 'b@y.example' }], copy: 'c@xn--bcher-kva.de', note: 'z​' } });
  });
  it('names the argument and the reason of the first refusal, in a list', () => {
    const r = checkAddressArgs(MAP, { guests: [{ mail: 'a@x.example' }, { mail: 'b​@y.example' }] });
    expect(r).toMatchObject({ ok: false, arg: 'guests' });
  });
  it('returns the same object when nothing changed', () => {
    const args = { guests: [{ mail: 'a@x.example' }] };
    expect(checkAddressArgs(MAP, args)).toEqual({ ok: true, args });
    expect((checkAddressArgs(MAP, args) as { args: unknown }).args).toBe(args);
  });
  it('arguments without a declared email format are not touched', () => {
    const args = { note: 'x​' };
    expect(checkAddressArgs(MAP, args)).toEqual({ ok: true, args });
  });
});

describe('no connector argument name is written into the proxy (audit H10 leftover)', () => {
  it('tool-proxy.ts names neither the image path argument nor the preview key', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'lib', 'tool-proxy.ts'), 'utf8');
    expect(src).not.toMatch(/imagePath|_imagePreview|attachImagePreview/);
  });
});
