import { describe, it, expect } from 'vitest';
import { T, DT, PW, EXTRA_CODE_LIST, textForCode, minutesText, hoursLeft, identityResetText, changeSentence, changeButton, changeDone, isSilentCode, isDecisionCode } from './device-texts';
import { DEVICE_MESSAGES } from '../../../control-plane/src/routes/device-setup';
import { PASSWORD_MESSAGES } from '../../../control-plane/src/routes/password';
import { PLATFORM_MESSAGES } from '../../../control-plane/src/routes/platform';
import { RECOVERY_MESSAGES } from '../../../control-plane/src/routes/device-recovery';
import { DECISION_MESSAGES } from '../../../control-plane/src/routes/device-decision';

/** Codes whose text is deliberately the generic one (103) or silent: no text of their own in the recommendation. */
const GENERIC_OR_SILENT = new Set([
  'bad_request', 'no_biometry', 'helper_unavailable', 'already_unlocked', 'touch_not_here', 'confirmation_required',
  'establish_failed', 'signin_failed', 'use_device_signin', 'vault_unreadable', 'wipe_refused',
]);

describe('every code of the control plane has a text of its own', () => {
  const all: Array<[string, Record<string, string>]> = [
    ['device', DEVICE_MESSAGES], ['password', PASSWORD_MESSAGES], ['platform', PLATFORM_MESSAGES],
    ['recovery', RECOVERY_MESSAGES], ['decision', DECISION_MESSAGES],
  ];
  for (const [name, table] of all) {
    it(`${name}: no code falls through to the placeholder or the raw code`, () => {
      for (const [code, placeholder] of Object.entries(table)) {
        const text = textForCode(code, { retryAfterSeconds: 600 });
        expect(text, code).not.toBe(code);
        expect(text.length, code).toBeGreaterThan(5);
        if (!GENERIC_OR_SILENT.has(code)) {
          // A mapped code must not read as the generic fallback (it has its own words) ...
          expect(text, `${code} fell through to the generic text`).not.toBe(T.generic);
        }
        // ... and the control plane's placeholder is never what the person reads, unless the final text happens to equal it.
        if (text === placeholder) expect(Object.values(T).includes(text as never) || Object.values(DT).includes(text as never) || EXTRA_CODE_LIST.includes(code)).toBe(true);
      }
    });
  }

  it('the page-session codes map to the three session sentences', () => {
    expect(textForCode('session_idle')).toBe(T.sessionIdle);
    expect(textForCode('session_expired')).toBe(T.sessionLong);
    expect(textForCode('session_missing')).toBe(T.sessionClosed);
    expect(textForCode('session_invalid')).toBe(T.sessionClosed);
    expect(textForCode('locked')).toBe(T.locked);
  });

  it('another account\'s key and a password changed mid-sign-in have their own words, the same on page and in the answer', async () => {
    const { ACCOUNT_MISMATCH, PASSWORD_CHANGED } = await import('../../../control-plane/src/lib/signin-texts');
    expect(textForCode('account_mismatch')).toBe('This gateway belongs to another account. Sign in with that account\'s key.');
    expect(textForCode('password_changed')).toBe('The unlock password of this gateway changed while you were signing in. Please sign in again.');
    expect(textForCode('account_mismatch')).toBe(ACCOUNT_MISMATCH);
    expect(textForCode('password_changed')).toBe(PASSWORD_CHANGED);
  });

  it('an unknown code reads as the generic text, never the code', () => {
    expect(textForCode('something_new')).toBe(T.generic);
    expect(textForCode(undefined)).toBe(T.generic);
  });

  it('the codes that show nothing: no Touch ID, already open, not this browser; never a helper that could not be used (owner, 2026-12-30)', () => {
    expect(['no_biometry', 'already_unlocked', 'touch_not_here'].every(isSilentCode)).toBe(true);
    expect(isSilentCode('helper_unavailable')).toBe(false);
    expect(isSilentCode('wrong_password')).toBe(false);
  });
});

describe('the final texts, exactly (wording-recommendation.md, DEC-70)', () => {
  it('screen 1', () => {
    expect(T.passwordTitle).toBe('Set an unlock password');
    expect(T.passwordButton).toBe('Set password');
    expect(T.passwordTooShort).toBe('Too short. Use at least 10 characters.');
    expect(T.passwordMismatch).toBe('The two passwords are different.');
    expect(T.passwordExists).toBe('A password is already set. Use it to unlock.');
    expect(T.passwordNotSignedIn).toBe('Sign in to your account first, then set a password.');
    expect(T.passwordSet).toBe('Password set.');
    expect(T.passwordSetPending).toBe('Password set. One step is still finishing in the background. It needs nothing from you.');
  });
  it('screens 2 and 3', () => {
    expect(T.connectTitle).toBe('Connect this computer to your Suveren account');
    expect(T.connectWaiting).toBe('Finish in the browser window that just opened. This page goes on by itself.');
    expect(T.connectTimeout).toBe('Nothing came back from the browser in time. Press Connect to try again.');
    expect(T.connectedAs('Anna Muster', 'anna@example.com')).toBe('Connected as Anna Muster (anna@example.com). You are signed in.');
    expect(T.codeTitle).toBe('Your master code');
    expect(T.codeOnce).toBe('It is shown only once.');
    expect(T.codePrint).toBe('Print the code');
    expect(T.codeCancel).toBe('Cancel set-up. This code stops working.');
    expect(T.codeKeptBox).toBe('I wrote the code down and keep it where my AI cannot read it.');
    expect(T.conditionTitle).toBe('Keep your AI away from this page');
    expect(T.conditionButton).toBe('I understand');
  });
  it('screens 4 to 6', () => {
    expect(T.unlockTitle).toBe('Unlock the gateway');
    expect(T.unlockTouchButton).toBe('Unlock with Touch ID');
    expect(T.unlockSigningIn).toBe('Signing in to your account...');
    expect(T.touchCancelled).toBe('Cancelled. Use Touch ID again, or type your password.');
    expect(T.touchNoAsk).toBe('Touch ID could not ask for your touch. Bring this window to the front and try again.');
    expect(T.confirmTitle).toBe('Confirm this change');
    expect(changeSentence('replace', 'Gmail')).toBe('Replace the login of "Gmail".');
    expect(changeSentence('remove', 'Gmail')).toBe('Remove the login of "Gmail". Your AI can no longer use Gmail.');
    expect(changeButton('replace')).toBe('Replace login');
    expect(changeButton('remove')).toBe('Remove login');
    expect(changeDone('remove', 'Gmail')).toBe('Done. The login of "Gmail" was removed.');
    expect(T.touchWindowReplace('Gmail')).toBe('replace the login of "Gmail"');
    expect(T.wrongPassword).toBe('Wrong password.');
    expect(T.sessionIdle).toBe('You were away for an hour, so this page closed. Unlock it again to go on.');
    expect(T.sessionLong).toBe('This page has been open for 12 hours, so it closed. Unlock it again to go on.');
    expect(T.generic).toBe('This did not work. Nothing was changed. Try again.');
    expect(T.identityResetCancel).toBe('Cancel this request');
  });
  it('the sample values are filled in', () => {
    expect(textForCode('too_many_attempts', { retryAfterSeconds: 600 })).toBe('Too many tries. Try again in 10 minutes.');
    expect(minutesText(30)).toBe('1 minute');
    expect(T.identityReset(71)).toContain('It takes effect in 71 hours.');
    expect(hoursLeft(1000 + 71 * 3600 - 5, 1000)).toBe(71);
    expect(identityResetText(1000, 2000)).toBe(T.identityResetDue);
    expect(textForCode('cancelled', { screen: 'unlock' })).toBe(T.touchCancelled);
    expect(textForCode('cancelled', { screen: 'confirm' })).toBe(T.confirmCancelled);
    expect(textForCode('key_invalid', { screen: 'confirm' })).toBe(T.confirmTouchBroken);
  });
  it('a refused Connect for an account that already has a device chain says to add the computer from a device (plan 20.18 point 6)', () => {
    expect(textForCode('connect_refused', { screen: 'connect', asCode: 'CHAIN_EXISTS' })).toBe(DT.connectChainExists);
    expect(textForCode('connect_refused', { screen: 'connect' })).toBe(T.connectRefused);
    expect(textForCode('connect_refused', { screen: 'connect', asCode: 'SOMETHING_ELSE' })).toBe(T.connectRefused);
  });

  it('decision codes are recognised', () => {
    expect(isDecisionCode('content_mismatch')).toBe(true);
    expect(isDecisionCode('wrong_password')).toBe(false);
  });
});

describe('the unlock password texts and the master code, as the owner approved them on 2026-11-30', () => {
  it('the password texts, word for word', () => {
    expect(PW.fieldLabel).toBe('Unlock password');
    expect(PW.noTouchChoice).toBe('This Mac has no Touch ID. Use your unlock password instead.');
    expect(PW.noTouchChoiceButton).toBe('Use my unlock password');
    expect(PW.addCheckButton).toBe('Turn it on');
    expect(textForCode('password_check_not_offered')).toBe('Touch ID works on this Mac now. Nothing changed. Try again.');
    expect(PW.giveHint).toBe('Type your unlock password to give this mandate.');
    expect(PW.changeHint).toBe('Type your unlock password to sign this change.');
    expect(PW.addPhoneHint).toBe('Type your unlock password to add this phone.');
    expect(PW.addComputerHint).toBe('Type your unlock password to add this computer.');
    expect(PW.dashboardPasskeyHint).toBe('Type your unlock password to approve this passkey.');
    expect(PW.setupHint).toBe('Type your unlock password to set up this computer.');
    expect(PW.teamHint).toBe('Type your unlock password to sign the team list.');
    expect(PW.rotateHint).toBe('Type your unlock password to replace the master code.');
    expect(PW.cancelResetHint).toBe('Type your unlock password to cancel this request.');
    expect(PW.giveButton).toBe('Give this mandate');
    expect(PW.giveBusy).toBe('Giving this mandate...');
    expect(PW.wrong).toBe('This is not your unlock password. Nothing changed. Try again.');
    expect(PW.tooMany('10 minutes')).toBe('Too many tries. Try again in 10 minutes.');
    expect(PW.required).toBe('Type your unlock password first. Nothing changed.');
    expect(PW.setupButton).toBe('Continue');
    expect(PW.addCheckTitle).toBe('Let this computer give mandates');
    expect(PW.addCheckWhy).toBe('This computer cannot give mandates yet. Turn it on with your master code. You confirm it in your browser.');
    expect(PW.addCheckDone).toBe('Done. This computer gives mandates when you type your unlock password.');
    expect(PW.addCheckCardBody).toBe('This computer cannot give mandates yet.');
    expect(PW.addCheckPasswordHint).toBe('Type your unlock password. From now on you type it again to give a mandate on this computer.');
  });
  it('the master code reasons', () => {
    expect(T.codeWhy).toBe('This code is the master key to your account. With it you add new devices and replace lost ones. Suveren cannot make it again.');
    expect(DT.deviceCardBody).toBe('This code is the master key to your account.');
  });
});

describe('a wrong first-start code on the Connect screen', () => {
  it('is told as the code not matching, with where to get the right one (no terminal command), not as the generic refusal', () => {
    const text = textForCode('claim_wrong', { screen: 'connect' });
    // Approved 2026-12-30: the Start menu only where the gateway runs on Windows; elsewhere, and where it is not known, only who set it up.
    expect(textForCode('claim_wrong', { screen: 'connect', gatewayPlatform: 'win32' })).toBe("The code does not match. Open Suveren again from your Start menu or your apps. If you can't find it, ask whoever set up Suveren on this computer.");
    expect(textForCode('claim_wrong', { screen: 'connect', gatewayPlatform: 'darwin' })).toBe('The code does not match. Ask whoever set up Suveren on this computer.');
    expect(textForCode('claim_wrong', { screen: 'connect', gatewayPlatform: 'linux' })).toBe('The code does not match. Ask whoever set up Suveren on this computer.');
    expect(text).toBe('The code does not match. Ask whoever set up Suveren on this computer.');
    expect(text).not.toBe(textForCode('some_unknown_code', { screen: 'connect' }));
  });
});
