/**
 * The words for a refused approval check (B3): each gateway code reads as plain words, the password refusals as the existing texts,
 * and nothing is ever the raw code or text the gateway or the AI could have supplied.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { resetHelperPlatform, setHelperPlatform } from '@suveren/approval-card/lib/platform-words';
import { APPROVE_GATE_TEXTS as T, CHECK_BUSY_PASSWORD_DRAFT, passwordHintFor } from '@suveren/approval-card/lib/approve-gate';
import { ApproveCheckError } from './sp-client';
import { approveCheckWords } from './card-approve';
import { PW } from './device-texts';

afterEach(() => resetHelperPlatform());

describe('approveCheckWords', () => {
  it('a wrong password and the other password refusals read as the existing texts', () => {
    expect(approveCheckWords(new ApproveCheckError('wrong_password', 401))).toBe(PW.wrong);
    expect(approveCheckWords(new ApproveCheckError('check_password_required', 400))).toBe(PW.required);
    expect(approveCheckWords(new ApproveCheckError('too_many_attempts', 429, 120))).toBe(PW.tooMany('2 minutes'));
  });

  it('a touch that did not work, a check that did not fit, nothing set up', () => {
    expect(approveCheckWords(new ApproveCheckError('check_unavailable', 409))).toBe(T.touchFailed);
    expect(approveCheckWords(new ApproveCheckError('check_invalid', 403))).toBe(T.checkInvalid);
    expect(approveCheckWords(new ApproveCheckError('no_check_key', 409))).toBe(T.unsetText);
  });

  it('busy and unreadable have their own words: an unreadable way is never "nothing is set up"', () => {
    expect(approveCheckWords(new ApproveCheckError('check_busy', 409))).toBe(T.checkBusy);
    expect(approveCheckWords(new ApproveCheckError('check_unreadable', 409))).toBe(T.wayUnknown);
    expect(T.wayUnknown).not.toBe(T.unsetText);
  });

  it('an unknown code or a foreign error is never shown raw', () => {
    expect(approveCheckWords(new ApproveCheckError('some_new_code', 500))).not.toContain('some_new_code');
    expect(approveCheckWords(new Error('boom'))).toBe(T.checkInvalid);
  });

  it('on a Windows gateway the touch words name Windows Hello', () => {
    setHelperPlatform('windows');
    expect(T.touchButton).toBe('Approve with Windows Hello');
    expect(approveCheckWords(new ApproveCheckError('check_unavailable', 409))).toContain('Windows Hello');
    resetHelperPlatform();
    setHelperPlatform('macos');
    expect(T.touchButton).toBe('Approve with Touch ID');
  });
});

describe('passwordHintFor', () => {
  it('points to the phone only where a phone of the chain can approve', () => {
    expect(passwordHintFor(true)).toBe(`${T.passwordHint} ${T.passwordPhoneHint}`);
    expect(passwordHintFor(false)).toBe(T.passwordHint);
  });
});

describe('check_busy by way', () => {
  const busy = new ApproveCheckError('check_busy', 409);
  it('Touch ID, Windows Hello and the password each read their own sentence', () => {
    setHelperPlatform('macos');
    expect(approveCheckWords(busy, 'touch')).toContain('Touch ID');
    setHelperPlatform('windows');
    expect(approveCheckWords(busy, 'touch')).toContain('Windows Hello');
    expect(approveCheckWords(busy, 'touch')).not.toContain('Touch ID');
    expect(approveCheckWords(busy, 'password')).toBe(CHECK_BUSY_PASSWORD_DRAFT);
  });
});
