import { describe, it, expect } from 'vitest';
import { P, errorText, ERROR_CODES, scanFailureText, blockedText, BLOCKED_REASONS } from './texts';

/** Every visible string of the module, with sample arguments for the functions. */
function allTexts(): string[] {
  const out: string[] = [];
  for (const v of Object.values(P)) {
    if (typeof v === 'string') out.push(v);
    else if (typeof v === 'function') out.push((v as (...a: never[]) => string)(...(['Anna\'s iPhone', 'last week', 3, 'abcd1234'] as never[])));
  }
  for (const c of ERROR_CODES) out.push(errorText(c));
  for (const r of BLOCKED_REASONS) out.push(blockedText(r));
  out.push(scanFailureText('camera_refused'), scanFailureText('camera_unavailable'), scanFailureText('timeout'));
  return out;
}

describe('the phone app\'s words (DEC-75, 78, 79)', () => {
  it('every code has a text of its own; an unknown code, and no code, get the generic text, never the code', () => {
    for (const c of ERROR_CODES) {
      const t = errorText(c);
      expect(t.length, c).toBeGreaterThan(10);
      expect(t, c).not.toBe(c);
    }
    expect(errorText('SOMETHING_NEW')).toBe(errorText('generic'));
    expect(errorText(undefined)).toBe(errorText('generic'));
    expect(errorText('ENROLMENT_CODE_USED')).toBe(errorText('enrolment_code_used'));
  });

  it('uses the one word per concept: never agent, Authority Server, colleague, receipt, attestation, "Sign mandate"', () => {
    for (const t of allTexts()) {
      expect(t).not.toMatch(/\bagents?\b/i);
      expect(t).not.toMatch(/authority server/i);
      expect(t).not.toMatch(/\bcolleagues?\b/i);
      expect(t).not.toMatch(/\breceipts?\b/i);
      expect(t).not.toMatch(/attestation/i);
      expect(t).not.toMatch(/sign mandate|approve and sign/i);
    }
  });

  it('never uses a gendered pronoun', () => {
    for (const t of allTexts()) expect(t).not.toMatch(/\b(he|she|his|hers?|him)\b/i);
  });

  it('names a code with its noun: no sentence says a bare "the code" without recovery, identity, setup or the screen\'s own', () => {
    // "Scan the code" / "Type the code instead" are about the one code on the screen in front of the person; the sensitive ones carry their noun.
    expect(P.codeTitle).toBe('Your master code');
    expect(P.codeWhy).toBe('This code is the master key to your account. With it you add new devices and replace lost ones. Suveren cannot make it again.');
    expect(P.devIdentity).toContain('identity code');
    expect(P.reviewIdentity).toBe('Identity code');
  });

  it('says what happened and what to do, and says "Nothing changed" only for refusals', () => {
    expect(errorText('as_unreachable')).toMatch(/internet/i);
    expect(errorText('as_busy')).not.toMatch(/internet/i);
    expect(errorText('as_busy')).toMatch(/busy/i);
    expect(errorText('wrong_code')).toMatch(/Nothing was added/);
    expect(errorText('store_failed')).toMatch(/master code/);
  });

  it('is plain text: no markup and no inline code', () => {
    for (const t of allTexts()) expect(t).not.toMatch(/[<>]|&[a-z]+;/);
  });

  it('the scan screen says the picture can stay black (iPhone, step 1 check 7)', () => {
    expect(P.scanBlackNote).toMatch(/black/);
    expect(P.scanProgress(3)).toBe('Looking for the code... 3 s');
  });
});

describe('the notification words (stage D4)', () => {
  it('public/sw.js carries exactly texts.ts\'s pushTitle, pushOne and pushMany (a service worker cannot import the module)', async () => {
    const { readFileSync } = await import('node:fs');
    // A Windows checkout has CRLF line endings (git core.autocrlf); the block is read line-ending agnostic.
    const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const block = /\/\/ BEGIN PUSH TEXTS\nconst PUSH_TEXT = (\{[\s\S]*?\});\n\/\/ END PUSH TEXTS/.exec(sw);
    expect(block).not.toBeNull();
    const t = new Function(`return ${block![1]}`)() as { title: string; one: string; many: string; devicesChanged: string; recoveryStarted: string; identityReset: string };
    expect(t.title).toBe(P.pushTitle);
    expect(t.one).toBe(P.pushOne);
    for (const n of [2, 3, 17]) expect(t.many.replace('{n}', String(n))).toBe(P.pushMany(n));
    expect(t.devicesChanged).toBe(P.pushDevicesChanged);
    expect(t.recoveryStarted).toBe(P.pushRecoveryStarted);
    expect(t.identityReset).toBe(P.pushIdentityReset);
  });

  it('the notification names nothing of the request: no amount, no name, no action word', () => {
    for (const t of [P.pushTitle, P.pushOne, P.pushMany(3)]) {
      expect(t).not.toMatch(/approve|reject|€|\$|\d+\s*(eur|usd)/i);
    }
  });
});

describe('no "touch" on the phone (independent review 2027-01-01)', () => {
  // A Face ID or PIN phone is not touched: the phone's check is its screen lock (P.needsPasskey defines it). "Touch ID" names the
  // Mac's sensor (a notice about a computer) and stays.
  const words = (v: unknown): string[] => typeof v === 'string' ? [v]
    : typeof v === 'function' ? [String((v as (...a: unknown[]) => unknown)('Office Mac', 'today', 'x'))] : [];
  const touch = (s: string): boolean => /\btouch/i.test(s.replace(/Touch ID/g, ''));
  it('no text of the app', () => {
    const all = [...Object.values(P).flatMap(words), ...ERROR_CODES.map(c => errorText(c)), ...BLOCKED_REASONS.map(r => blockedText(r))];
    expect(all.filter(touch)).toEqual([]);
  });
  it('the shared texts the phone shows', async () => {
    const { S13 } = await import('@suveren/approval-card/mandate-screens');
    expect(touch(S13.heldGiveAgainPhone)).toBe(false);
    expect(touch(S13.givePhoneWaitingNote)).toBe(false);
  });
});
