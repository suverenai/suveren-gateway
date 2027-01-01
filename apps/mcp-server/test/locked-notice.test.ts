/**
 * A locked gateway must not look like an unconfigured one.
 *
 * The gateway boots LOCKED by design, and autostart makes that state routine:
 * after a reboot it comes back, binds its port and answers happily, while
 * unable to read a single authorization.
 *
 * Reported as "No authorizations found", that is indistinguishable from a
 * correctly configured gateway belonging to someone who has not set anything
 * up. The agent then tells the user they have no authority, and the user goes
 * off to create an authorization they already have — when all they needed was
 * to enter their API key.
 *
 * Autostart makes the failure QUIETER, not louder: a dead gateway used to
 * produce an obvious connection error; now it connects fine and simply has no
 * authority. So the message has to carry the whole explanation and the fix.
 */
import { describe, it, expect } from 'vitest';
import { lockedNotice } from '../src/lib/locked-notice';

describe('lockedNotice', () => {
  it('says LOCKED, not "no authorizations"', () => {
    const notice = lockedNotice();
    expect(notice).toContain('LOCKED');
    // The exact phrase that caused the confusion must never appear.
    expect(notice.toLowerCase()).not.toContain('no authorizations found');
  });

  it('explicitly denies the wrong conclusion', () => {
    // Without this the agent may still infer "nothing is set up".
    expect(lockedNotice()).toContain('not the same as having no mandates');
  });

  it('tells the agent to pass it on — the agent cannot fix this itself', () => {
    expect(lockedNotice()).toContain('TELL THE USER');
  });

  it('gives the exact fix: the URL and what to enter', () => {
    const notice = lockedNotice();
    expect(notice).toContain('the Suveren Gateway page'); expect(notice).not.toMatch(/localhost/);
    expect(notice).toMatch(/API key/i);
  });

  it('with device keys on AND an unlock password, tells the person to unlock with the unlock password (approved copy A3), never the API key', () => {
    const notice = lockedNotice(undefined, 'restart', { SUVEREN_DEVICE_KEYS: 'on' }, true, { platform: 'darwin' });
    expect(notice).toMatch(/^The Suveren gateway is running but LOCKED/);
    expect(notice).toContain('TELL THE USER: open the Suveren Gateway page in your own browser and unlock it with your unlock password, or Touch ID if you turned it on. It starts locked after every restart; only the person can unlock it.');
    expect(notice).not.toMatch(/API key/i);
    expect(notice).not.toMatch(/localhost|http/);
  });

  it('[unlock] follows the OS: no Touch ID off a Mac', () => {
    for (const platform of ['win32', 'linux']) {
      const notice = lockedNotice(undefined, 'restart', { SUVEREN_DEVICE_KEYS: 'on' }, true, { platform });
      expect(notice).toContain('unlock it with your unlock password. It starts locked after every restart; only the person can unlock it.');
      expect(notice).not.toContain('Touch ID');
    }
  });

  it('with device keys on but no unlock password yet: finish setting it up (approved copy A3b), never the API key', () => {
    const notice = lockedNotice(undefined, 'restart', { SUVEREN_DEVICE_KEYS: 'on' }, false);
    expect(notice).toMatch(/TELL THE USER: open the Suveren Gateway page in your own browser and finish setting it up there\.$/);
    expect(notice).not.toMatch(/API key/i);
  });

  it('with device keys off, the API key text, whatever the vault has', () => {
    const hosted = { asUrl: 'https://www.suveren.ai' };
    expect(lockedNotice(undefined, 'restart', {}, true, hosted)).toMatch(/enter your Suveren API key/);
    expect(lockedNotice(undefined, 'restart', {}, false, hosted)).toMatch(/enter your Suveren API key/);
  });

  it('honours a non-default control-plane port', () => {
    const prev = process.env.SUVEREN_CP_PORT;
    process.env.SUVEREN_CP_PORT = '7400';
    try {
      // Sending someone to the wrong port is its own dead end.
      expect(lockedNotice()).toContain('the Suveren Gateway page'); expect(lockedNotice()).not.toMatch(/localhost/);
    } finally {
      if (prev === undefined) delete process.env.SUVEREN_CP_PORT;
      else process.env.SUVEREN_CP_PORT = prev;
    }
  });

  it('prefers the page port (SUVEREN_UI_PORT) — under pnpm dev the page is not on the control plane', () => {
    const prev = { ui: process.env.SUVEREN_UI_PORT, cp: process.env.SUVEREN_CP_PORT };
    process.env.SUVEREN_UI_PORT = '3401';
    process.env.SUVEREN_CP_PORT = '3402';
    try {
      expect(lockedNotice()).toContain('the Suveren Gateway page'); expect(lockedNotice()).not.toMatch(/localhost/);
    } finally {
      if (prev.ui === undefined) delete process.env.SUVEREN_UI_PORT; else process.env.SUVEREN_UI_PORT = prev.ui;
      if (prev.cp === undefined) delete process.env.SUVEREN_CP_PORT; else process.env.SUVEREN_CP_PORT = prev.cp;
    }
  });

  it('names the blocked action when given one', () => {
    expect(lockedNotice('use gmail__send_message')).toContain('Cannot use gmail__send_message');
  });

  it('reads sensibly with no action', () => {
    expect(lockedNotice()).toMatch(/^The Suveren gateway is running but LOCKED/);
  });

  it('explains that locking on restart is deliberate, not a fault', () => {
    // Otherwise it reads as a bug and gets reported as one.
    expect(lockedNotice()).toContain('boots locked by design');
  });
});

describe('lockedNotice(action, "expired")', () => {
  it('says the sign-in ended, not that the gateway just booted', () => {
    const notice = lockedNotice(undefined, 'expired');
    expect(notice).toContain('LOCKED');
    expect(notice).toContain("sign-in has ended");
    expect(notice).toContain('30 days');
    expect(notice).not.toContain('boots locked by design');
  });

  it('names the blocked action', () => {
    const notice = lockedNotice('use gmail__send_message', 'expired');
    expect(notice).toContain(
      "Cannot use gmail__send_message: the Suveren gateway's sign-in has ended",
    );
  });

  it('reassures that nothing ran and mandates are intact', () => {
    const notice = lockedNotice(undefined, 'expired');
    expect(notice).toContain('Your mandates are safe; nothing ran');
  });

  it('tells the agent to relay the fix, with the URL', () => {
    const notice = lockedNotice(undefined, 'expired');
    expect(notice).toContain('TELL THE USER');
    expect(notice).toContain('the Suveren Gateway page'); expect(notice).not.toMatch(/localhost/);
    expect(notice).toContain('open the Suveren Gateway page in your own browser and sign in again');
    expect(notice).not.toMatch(/API key/i);
  });

  it('defaults to the restart notice when no reason is given', () => {
    expect(lockedNotice()).toBe(lockedNotice(undefined, 'restart'));
  });
});

describe('lockedNotice(action, "locked") — Logout was pressed on the page', () => {
  it('device keys on: says Logout, not an ended sign-in (approved copy A1)', () => {
    expect(lockedNotice('use gmail__send_message', 'locked', { SUVEREN_DEVICE_KEYS: 'on' }, true, { platform: 'darwin' })).toBe(
      'Cannot use gmail__send_message: the Suveren gateway is locked because Logout was pressed on its page. Nothing ran and the mandates are safe. ' +
      'TELL THE USER: open the Suveren Gateway page in your own browser and unlock it with your unlock password, or Touch ID if you turned it on.',
    );
    expect(lockedNotice('use x', 'locked', { SUVEREN_DEVICE_KEYS: 'on' }, true, { platform: 'linux' })).toMatch(/unlock it with your unlock password\.$/);
  });

  it('device keys on, no unlock password: finish setting it up', () => {
    expect(lockedNotice(undefined, 'locked', { SUVEREN_DEVICE_KEYS: 'on' }, false)).toMatch(/finish setting it up there\.$/);
  });

  it('device keys off: exactly what an API-key gateway said after a Logout before', () => {
    expect(lockedNotice('use x', 'locked', {}, true)).toBe(lockedNotice('use x', 'expired', {}, true));
  });
});

describe('lockedNotice(action, "reconnecting") — a device session renews while the vault stays open', () => {
  it('says the gateway is reconnecting and that there is nothing to unlock (approved copy A2)', () => {
    expect(lockedNotice('use gmail__send_message', 'reconnecting', { SUVEREN_DEVICE_KEYS: 'on' }, true, { asUrl: 'https://www.suveren.ai' })).toBe(
      'Cannot use gmail__send_message: the Suveren gateway cannot reach suveren.ai right now and is reconnecting by itself. Nothing ran. Try again in a minute. ' +
      'If it still fails, tell the user that Suveren cannot reach suveren.ai and ask them to check their internet connection. There is nothing to unlock.',
    );
  });

  it('names the Authority Server in use, and never LOCKED or a sign-in', () => {
    const notice = lockedNotice('use x', 'reconnecting', { SUVEREN_DEVICE_KEYS: 'on' }, true, { asUrl: 'http://localhost:4100' });
    expect(notice).toContain('cannot reach localhost:4100 right now');
    expect(notice).not.toMatch(/LOCKED|sign-in|sign in/);
  });
});

describe('lockedNotice(action, "device-refused") — the Authority Server refused this computer for good (approved 2026-11-30)', () => {
  it('names the server, says nothing ran, sends the person to the page', () => {
    expect(lockedNotice('use gmail__send_message', 'device-refused', { SUVEREN_DEVICE_KEYS: 'on' }, true, { asUrl: 'https://www.suveren.ai' })).toBe(
      "Cannot use gmail__send_message: suveren.ai no longer accepts this computer's sign-in. Nothing ran. " +
      'TELL THE USER: open the Suveren Gateway page in your own browser; it shows what to do.',
    );
    expect(lockedNotice('use x', 'device-refused', { SUVEREN_DEVICE_KEYS: 'on' }, true, { asUrl: 'https://as.example.com' })).toContain('as.example.com no longer accepts');
  });
});

describe('lockedNotice(action, "device-alarm") — this gateway refused the device chain the server showed (approved 2026-12-30, addendum 2 B1)', () => {
  it('says the gateway does not trust the server\'s answer, nothing ran, and sends the person to the page', () => {
    expect(lockedNotice('use gmail__send_message', 'device-alarm', { SUVEREN_DEVICE_KEYS: 'on' }, true, { asUrl: 'https://www.suveren.ai' })).toBe(
      "Cannot use gmail__send_message: the Suveren gateway does not trust suveren.ai's answer about this person's devices, so it did not sign in. Nothing ran. " +
      'TELL THE USER: open the Suveren Gateway page in your own browser; it shows what to do.',
    );
    expect(lockedNotice(undefined, 'device-alarm', { SUVEREN_DEVICE_KEYS: 'on' }, true, { asUrl: 'http://localhost:4100' })).toBe(
      "The Suveren gateway does not trust localhost:4100's answer about this person's devices, so it did not sign in. Nothing ran. " +
      'TELL THE USER: open the Suveren Gateway page in your own browser; it shows what to do.',
    );
  });
  it('never sends the person to look for a network problem', () => {
    expect(lockedNotice('use x', 'device-alarm', { SUVEREN_DEVICE_KEYS: 'on' }, true, { asUrl: 'https://as.example.com' })).not.toMatch(/cannot reach|reconnecting|internet|Try again/);
  });
});

describe('lockedNotice(action, "expired") with device keys on (approved 2026-11-30)', () => {
  it('unlock, then Connect; no "30 days", no "sign in again"', () => {
    expect(lockedNotice('use x', 'expired', { SUVEREN_DEVICE_KEYS: 'on' }, false, { asUrl: 'https://suveren.ai', platform: 'darwin' })).toBe(
      "Cannot use x: the Suveren gateway's sign-in to suveren.ai has ended. Nothing ran and the mandates are safe. " +
      'TELL THE USER: open the Suveren Gateway page in your own browser, unlock it with your unlock password, or Touch ID if you turned it on, then press **Connect**.',
    );
    expect(lockedNotice('use x', 'expired', { SUVEREN_DEVICE_KEYS: 'on' }, true, { platform: 'linux' })).toContain('unlock it with your unlock password, then press **Connect**.');
  });
  it('device keys off: unchanged', () => {
    expect(lockedNotice('use x', 'expired', {})).toContain("Suveren gateway's sign-in has ended (sign-ins last 30 days");
  });
});
