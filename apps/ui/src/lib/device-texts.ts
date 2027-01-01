/**
 * Every word the person reads on the device-key screens (unlock password, Connect, master code, unlock,
 * confirm a login change, errors). The texts are the maintainer's final choice
 * (temp/device-keys-mockup/wording-recommendation.md, DEC-70); the number in a comment is the item of that
 * file. A code the control plane sends is mapped to its text in {@link textForCode}; a code the
 * recommendation has no text for gets one in the same style (`DT`, `EXTRA_CODES`); those were settled in the 2027-01-01 text
 * round with a neutral Fable check.
 *
 * Pure: no React, no network. Sample values of the recommendation ("10 minutes", "71 hours", "Gmail") are
 * filled in by the functions here.
 */

import { liveTexts } from '@suveren/approval-card/lib/as-host';
import { onWindows } from '@suveren/approval-card/lib/platform-words';
import { APPROVE_GATE_TEXTS } from '@suveren/approval-card/lib/approve-gate';
import { touchNotStarted } from '@suveren/approval-card/lib/touch-start';

const T_BASE = liveTexts({
  // Screen 1: password
  passwordTitle: 'Set an unlock password', // 1
  passwordWhy: 'You type it when the gateway starts and to open this page. Without it, your connector logins (for example Gmail) stay locked.', // 2 (+ confusion note 2)
  passwordLabel: 'Password', // 3
  passwordHint: 'At least 10 characters.', // 3
  passwordAgainLabel: 'Password again', // 4
  passwordButton: 'Set password', // 5
  passwordNotNow: 'Not now', // text round 2026-12-31 item 5: leave the offer, keep the account-key sign-in
  passwordTooShort: 'Too short. Use at least 10 characters.', // 6
  passwordMismatch: 'The two passwords are different.', // 7
  passwordExists: 'A password is already set. Use it to unlock.', // 8
  passwordNotSignedIn: 'Sign in to your account first, then set a password.', // 9
  passwordSet: 'Password set.', // 10
  passwordSetPending: 'Password set. One step is still finishing in the background. It needs nothing from you.', // 11

  // Screen 2a: name this computer
  nameTitle: 'Set up this computer', // 29
  nameLabel: 'Name of this computer', // 30
  nameHint: 'For example: Office Mac. You will see it in your list of devices.', // 30
  nameButton: 'Continue', // 31
  nameInvalid: 'This name does not work. Use another name.', // 32
  setupPasswordFirst: 'Set an unlock password first.', // 33
  setupAlreadyDone: 'This computer is already set up.', // 34
  setupUnfinished: 'An earlier set-up was not finished. Cancel it, then start again.', // 35
  setupBusy: 'Another set-up step is still running. Wait a moment.', // 36
  setupGone: 'This set-up is no longer open. Start again.', // 37
  setupNotFinished: 'Not finished yet. Wait a moment and try again.', // 38

  // Screen 2b-2f: Connect
  connectTitle: 'Connect this computer to your Suveren account', // 52
  connectWhy: 'This gateway is not yet connected to your account. This step connects it. You do it once on every computer.', // 106
  connectHow: 'The button opens suveren.ai in your browser. Sign in there with your email, then follow the steps on that page. Then press Connect there and come back to this page.', // 53 (approved 2026-11-30, B5; sign-in sentence approved 2026-12-16)
  connectButton: 'Connect', // 54
  // Under the start page's Setup code field, and after a wrong code: where a person without a terminal gets a page that has it
  // (startCodeHint picks by the gateway's computer). Approved 2026-12-30: the Start-menu sentence on Windows only; macOS and
  // Linux have no Suveren app to open until the 1.1 .pkg.
  startCodeHintWindows: "Open Suveren again from your Start menu or your apps. If you can't find it, ask whoever set up Suveren on this computer.",
  startCodeHintOther: 'Ask whoever set up Suveren on this computer.',
  // Shown only while the gateway uses the hosted Authority Server (isHostedAs); never sent to the AI. Approved 2026-12-10 (B1, B2).
  testServerNote: 'This gateway uses Suveren\'s test server. It is for trying Suveren out, not for real work. For real work, your company runs its own server.', // B1
  testServerCardNote: 'This is Suveren\'s test server. It is for testing only. Your IT can set your company\'s own server instead.', // B2
  connectBadStart: 'Connect does not work with the way this gateway was started. Ask whoever set it up.', // 56
  connectWaiting: 'Finish in the browser window that just opened. This page goes on by itself.', // 57
  connectCancel: 'Cancel', // 58
  connectTimeout: 'Nothing came back from the browser in time. Press Connect to try again.', // 59
  connectOtherWindow: 'Connect was started in another window. Finish it there, or start again here.', // 60
  connectTabDone: 'Done. You can close this tab and go back to the gateway.', // 61
  connectTabGone: 'This link no longer works. Start again from the gateway page.', // 62
  connectedTitle: 'Connected', // 63
  connectedAs: (name: string, email: string): string => `Connected as ${name} (${email}). You are signed in.`, // 64
  startConnectedAs: (name: string, email: string): string => `Connected to ${name}'s account (${email}).`, // (DEC-93)
  connectedSigninFailed: 'Connected, but signing in did not work. Try again.', // 65
  connectRefused: 'The connection was refused. Nothing changed. Try again.', // 66
  connectNotAccepted: 'suveren.ai did not accept this set-up. Nothing changed. Try again.', // 67
  connectCodeBad: 'The code does not work. Connect again to get a new one.', // 68
  connectWrongList: 'suveren.ai answered with a list of devices that is not this computer\'s. Nothing was saved. Try again; if it repeats, tell support.', // 69
  connectedContinue: 'Continue', // (button of the Connected screen, as item 31 / 48)

  // Screen 3: master code
  codeTitle: 'Your master code', // 39
  codeWhy: 'This code is the master key to your account. With it you add new devices and replace lost ones. Suveren cannot make it again.', // 40, approved 2026-11-30
  codeOnce: 'It is shown only once.', // 41
  codePaper: 'Write it on paper or print it. Do not take a screenshot or save it in a file on this computer.', // 42
  codeNever: 'Never give this code to your AI or anyone else. Type it only on your gateway page or in the Suveren app on your phone.', // 43 (2027-01-01: the phone app takes the code too, to replace it)
  codePrint: 'Print the code', // 44
  codeCancel: 'Cancel set-up. This code stops working.', // 45
  codeKeptTitle: 'Did you keep it?', // 46
  codeKeptBox: 'I wrote the code down and keep it where my AI cannot read it.', // 47
  codeKeptButton: 'Continue', // 48
  conditionTitle: 'Keep your AI away from this page', // 49
  conditionBody: 'Use this page yourself. Your AI must not see or control your screen or your browser, and must not run as the same user as the gateway. If it can, it can read your logins as you type them, and Suveren cannot stop that.', // 50
  conditionButton: 'I understand', // 51

  // Screen 4: unlock
  unlockTitle: 'Unlock the gateway', // 12
  unlockWhy: 'The gateway restarted, so it is locked. Your AI cannot work until you unlock it.', // 13 (changed 2027-01-01 from B3's approved wording of 2026-11-30, which was untrue after an update or a crash)
  /** After a Logout or another lock while the gateway ran (approved 2026-11-30, B3). */
  unlockWhyLocked: 'The gateway is locked. Your AI cannot work until you unlock it.',
  unlockButton: 'Unlock', // 14
  /** The button after a failed device sign-in (approved 2026-11-30, B8). */
  unlockRetry: 'Try again',
  unlockSigningIn: 'Signing in to your account...', // 16
  unlockTouchButton: 'Unlock with Touch ID', // 18
  /** Touch ID is on, but this browser may not ask for a touch yet (never signed in here with the password, or the
   *  one-time key of `suveren-gateway open` is used up). Approved 2026-12-29 (text round item 23 A). */
  unlockTouchNotHere: 'Touch ID is not offered in this browser yet. To use it here, type your unlock password once, or run `suveren-gateway open` in a terminal.',
  unlockOr: 'or', // 19
  unlockTouchPrompt: 'unlock your gateway', // 20 (the helper's Touch ID window: "Suveren is trying to unlock your gateway")
  unlockDone: 'Unlocked.', // 26
  // The line of item 15 is not shown: see DT.unlockForgot.

  // Screen 5: confirm a login change
  confirmTitle: 'Confirm this change', // 70
  confirmScope: 'This confirms this one change only.', // 72
  confirmWithTouch: 'Confirm with Touch ID', // 76
  confirmReadTouch: 'Read what the Touch ID window says. It names this change.', // 77
  confirmUseTouch: 'On this computer, use Touch ID to confirm.', // 80
  confirmCancelled: 'Cancelled. Nothing changed.', // 81
  confirmTouchFailed: 'Touch ID did not work this time. Nothing changed. Try again.', // 82
  confirmTouchBroken: 'Touch ID no longer works for this computer. You can reset it with your password and your master code.', // 83
  confirmExpired: 'This confirmation has run out. Make the change again.', // 74
  // The phone path (plan 7, stage D3): on a computer without Touch ID the phone is asked first.
  confirmOnPhone: 'Confirm this change on your phone.',
  confirmOpenPhone: 'Open Suveren on your phone. The change is waiting there.', // new (plan 20.13: until notifications ship)
  confirmPhoneWaiting: 'Waiting for your phone…',
  confirmUsePassword: 'Use your unlock password instead',
  confirmPhoneDenied: 'You said no on your phone. Nothing changed.', // new (mockup E3)
  confirmPhoneUnreachable: 'Your phone could not be reached. Confirm with your unlock password instead.', // new (independent review L3)
  confirmPhoneInvalid: 'The answer from your phone could not be checked. Nothing changed. Try again; if it repeats, tell support.',

  // Screen 6: errors
  wrongPassword: 'Wrong password.', // 86
  locked: 'The gateway is locked. Unlock it with your password.', // 88
  sessionIdle: 'You were away for an hour, so this page closed. Unlock it again to go on.', // 89
  sessionLong: 'This page has been open for 12 hours, so it closed. Unlock it again to go on.', // 90
  /** DEC-95: the page lost its session (a reload, a new tab) while the gateway itself kept running. */
  pageNeedsUnlock: 'The gateway is still running and your AI can keep working. Unlock to use this page again.',
  sessionClosed: 'This page was closed, for example after a restart, sleep or a locked screen. Unlock it again to go on.', // 91
  asUnreachable: 'Cannot reach suveren.ai. Check your internet connection and try again.', // 92
  asWrongServer: 'The server that answered is not the suveren.ai this gateway was set up with. Nothing was sent. Do not go on, and tell whoever runs your gateway.', // 93
  asProblem: 'suveren.ai had a problem. Nothing changed. Try again later.', // 94
  chainMismatch: 'Your list of devices of this account does not match what this computer remembers. The gateway is locked until this is checked. Contact support.', // 95 (+ confusion note 6)
  deviceRemoved: 'This computer was removed from your account on another device. The gateway is locked.', // 96
  deviceCannotSignIn: 'This computer cannot sign in to your account. Use your master code to set it up again.', // 97
  deviceNotSetUp: 'This computer is not set up yet. Set it up first.', // 97 (split, confusion note 8)
  signinRefused: 'suveren.ai did not let this computer in. Try again; if it repeats, tell support.', // 98 (B)
  identityReset: (hours: number): string => `Someone asked to start your account again from scratch. Your mandates would have to be granted again. It takes effect in ${hours} ${hours === 1 ? 'hour' : 'hours'}. If this was not you, cancel it now.`, // 99
  identityResetDue: 'Someone asked to start your account again from scratch. Your mandates would have to be granted again. It takes effect any moment. If this was not you, cancel it now.', // 99 (no hours left)
  identityResetCancel: 'Cancel this request', // 100
  identityResetCancelled: 'Cancelled. Your account stays as it was.', // 100 (screen after cancelling)
  notLocal: 'This gateway can be reached from other computers, so passwords are off. Ask whoever runs it.', // 101 (B)
  originRefused: 'Request refused. Open the gateway page in your own browser and try again.', // 102
  generic: 'This did not work. Nothing was changed. Try again.', // 103 (B)
  // Text round 0.57 (S-01, S-02): the same words as the password sign-in (control plane MCP_HANDOFF_FAILED_MESSAGE).
  signinUnfinished: 'Signing in did not finish. Try again in a moment.',
  // Approved 2026-12-08 (option A): a key of another account on a gateway whose unlock password belongs to one account.
  accountMismatch: 'This gateway belongs to another account. Sign in with that account\'s key.',
  // Approved 2026-12-08 (option A): the unlock password was set or removed while this sign-in was under way.
  passwordChanged: 'The unlock password of this gateway changed while you were signing in. Please sign in again.',

  // Touch ID, unlock path
  touchCancelled: 'Cancelled. Use Touch ID again, or type your password.', // 21
  touchNotRecognised: 'Touch ID did not recognise you. Try again, or type your password.', // 22
  touchLocked: 'Touch ID is locked. Use your Mac password, or the unlock password here.', // 23
  touchCannot: 'Touch ID cannot open the gateway right now. Type your password.', // 24 (B)
  touchNoAsk: 'Touch ID could not ask for your touch. Bring this window to the front and try again.', // 25
  /** No prompt was shown: the helper could not be used (approval-card lib/touch-start.ts). Approved 2026-12-30 (owner: "as you recommend"). */
  touchNotStarted: 'Touch ID did not start. Type your unlock password instead.',
  /** The same on "Turn on Touch ID" (Settings): the password there is for turning it on, so it cannot be typed "instead". */
  touchOnNotStarted: 'Touch ID did not start. Nothing changed. Try again.',

  // The Touch ID window's own sentences (sent by the helper; kept here so the screens and the helper agree)
  touchWindowReplace: (name: string): string => `replace the login of "${name}"`, // 78
  touchWindowRemove: (name: string): string => `remove the login of "${name}"`, // 79
} as const);

/** The Windows words (lib/platform-words.ts): on a Windows gateway Windows Hello unlocks, where a Mac has Touch ID. */
const T_WINDOWS = liveTexts({
  unlockTouchButton: 'Unlock with Windows Hello', // approved 2026-12-01
  /** No Windows Hello wording was approved for item 23: nothing is shown on Windows (as before). */
  unlockTouchNotHere: '',
  touchCancelled: 'Cancelled. Use Windows Hello again, or type your password.', // approved 2026-12-01
  touchNotRecognised: 'Windows Hello did not recognise you. Try again, or type your password.', // approved 2026-12-01
  touchLocked: 'Windows Hello is locked after too many tries. Type your unlock password here.', // approved 2026-12-01
  touchCannot: 'Windows Hello cannot open the gateway right now. Type your password.', // approved 2026-12-01
  touchNoAsk: 'Windows Hello could not ask you. Bring this window to the front and try again.', // approved 2026-12-01
  touchNotStarted: 'Windows Hello did not start. Type your unlock password instead.', // approved 2026-12-30
  touchOnNotStarted: 'Windows Hello did not start. Nothing changed. Try again.',
});
export const T = onWindows(T_BASE, T_WINDOWS as unknown as Partial<typeof T_BASE>);

/** The card of screen 5 (item 71) and the done line (item 75). */
export function changeSentence(kind: 'replace' | 'remove', name: string): string {
  return kind === 'replace'
    ? `Replace the login of "${name}".`
    : `Remove the login of "${name}". Your AI can no longer use ${name}.`; // 71
}
export function changeButton(kind: 'replace' | 'remove'): string {
  return kind === 'replace' ? 'Replace login' : 'Remove login'; // 73
}
export function changeDone(kind: 'replace' | 'remove', name: string): string {
  return `Done. The login of "${name}" was ${kind === 'replace' ? 'replaced' : 'removed'}.`; // 75
}

/**
 * Texts the recommendation does not have: written in its style (what happened, then what to do, "Nothing
 * changed" only where it is true). Settled in the 2027-01-01 text round.
 */
const DT_BASE = liveTexts({
  connectChainExists: 'This account already has a device. Add this computer from a device you already have. If you no longer have one, use your master code. Nothing changed.', // (plan 20.18 point 6)
  loading: 'Loading…',
  connectWaitingWhat: 'Press Connect on the suveren.ai page in the other tab.',
  connectStuck: 'Nothing has arrived yet. Start again if you closed that tab, or if it shows Done but no Connect button.',
  connectStartAgain: 'Start connecting again',
  // DEC-92: Touch ID opens the gateway page; turned on at set-up where this computer has Touch ID, or later in Settings.
  touchSetupWaiting: 'Touch the sensor when your Mac asks. This touch lets you unlock the gateway with Touch ID.', // (touch 1 of 2 at set-up)
  touchCheckKeyWaiting: 'Touch the sensor once more when your Mac asks. This touch lets this computer give mandates and confirm changes.', // (touch 2 of 2 at set-up)
  // DEC-93: the first screen of a gateway nobody has used yet (no account key)
  startTitle: 'Connect to your Suveren account',
  startWhy: 'This gateway is new. First connect it to your Suveren account. Then you set an unlock password.',
  // A page closed at the master code after the start access (DEC-93): the account stays connected, the code is made anew.
  setupResumeWhy: 'The master code shown before no longer works. Get a new one to finish setting up.', // approved 2026-12-13
  setupResumeButton: 'Get a new master code', // approved 2026-12-13
  setupOtherWays: 'Other ways to set up this computer', // approved 2026-12-13 (owner: option C)

  // Set-up: the touch did not turn it on (cancelled, missed, timed out). Shown as "<NotOnYet> [Try again] <OnLater>"; approved by the owner 2026-12-21 (option A).
  touchNotOnYet: 'Touch ID is not on yet.', // approved 2026-12-21
  touchOnLater: 'or turn it on later in Settings.', // approved 2026-12-21
  // The same screen with no Try again (a retry cannot work), and its reasons: the screen's own words, not the unlock screen's.
  touchNotOnYetLater: 'Touch ID is not on yet. Turn it on later in Settings.', // approved 2026-12-21
  touchScreenCancelled: 'You cancelled the touch.', // approved 2026-12-21
  touchScreenNotAvailable: 'Touch ID is not available right now.', // approved 2026-12-21
  touchScreenCouldNot: 'Touch ID could not be turned on right now.', // approved 2026-12-21
  touchScreenNotRecognised: 'Touch ID did not recognise you.', // approved 2026-12-22
  touchScreenLocked: 'Touch ID is locked. Unlock your Mac with its password first.', // approved 2026-12-22
  touchScreenNotWorking: 'Windows Hello does not work for the gateway on this computer.', // approved 2026-12-22 (only a Windows gateway sends hello_not_deterministic)
  // Turn on Touch ID for approvals on a computer set up without it (a root-signed `set`): master code + email link, then two touches.
  addCheckTitle: 'Turn on Touch ID for approvals',
  addCheckWhy: 'This computer was set up without Touch ID, so it cannot give mandates or confirm changes. Turn Touch ID on with your master code. You confirm it in your browser.',
  addCheckPasswordHint: 'Type your unlock password. It is also needed to turn on unlocking the gateway with Touch ID.',
  addCheckButton: 'Turn on Touch ID',
  addCheckDone: 'Touch ID is on. This computer can now give mandates and confirm changes, and you can unlock the gateway with Touch ID.',
  addCheckDoneNoUnlock: 'Touch ID is on for approvals. Unlocking with Touch ID did not turn on. You can turn it on in Settings.',
  addCheckCardBody: 'This computer cannot give mandates yet: it was set up without Touch ID.',
  touchCardTitle: 'Unlock with Touch ID',
  touchCardBody: 'Unlock this gateway with your fingerprint instead of typing the unlock password. The password still works.',
  touchCardOn: 'Touch ID is on for this gateway.',
  touchCardButton: 'Turn on Touch ID',
  touchCardDone: 'Touch ID is on. Next time, unlock with your fingerprint.',
  // Item 15 says "Your master code gets you back in" after a forgotten password. #217 has no route that
  // does that (recovery needs an unlocked gateway), so the line is not shown on the unlock screen.
  unlockForgot: 'Forgot your password? Your master code gets you back in. You will have to type your connector logins again.', // 15, NOT SHOWN
  // Recovery with the master code (a new computer, or one set up again)
  /** On the start page, above the two other ways. */
  startHaveDevice: 'Already use Suveren on another computer or phone?',
  recoverLink: 'Use your master code',
  recoverTitle: 'Use your master code',
  recoverWhy: 'Use this on a computer that is not set up yet. It connects this computer to your existing account and removes your other computers and phones from the account.',
  recoverMandates: 'Your mandates were given on those devices, so they all stop. Your AI can do nothing for you until you give them again here. They wait for you under Mandates.',
  recoverTouch: 'Your computer asks for Touch ID now, so that you can give mandates here. It asks again each time you give one.',
  recoverWithoutTouch: 'Go on without Touch ID. I turn it on later.',
  recoverPasswordHint: 'Type your unlock password. From now on you type it again to give a mandate on this computer.',
  recoverNext: 'Mandates you gave before have stopped. Under Mandates, give again the ones you still want.',
  recoverNextButton: 'Go to Mandates',
  recoverNoCheck: 'This computer cannot give mandates yet. Press the button below first. Then give again, under Mandates, the ones you still want.',
  recoverCodeLabel: 'Master code',
  recoverButton: 'Continue',
  recoverBack: 'Back',
  recoverRemoves: 'This removes these devices from your account:',
  recoverCompare: 'Check that suveren.ai shows this code:',
  recoverMail: 'Check your email for a link from suveren.ai. Open it in this same browser, then come back to this page.',
  // The same step on a company's server that sends no email: its page asks for the administrator's one-time code.
  recoverAskAdmin: 'The page in that window asks for a one-time code. Ask the administrator of your server for it, in person or by phone. You have 10 minutes. Then come back to this page.',
  recoverAskAdminCompare: 'Tell the administrator this number. The page must show the same number before you confirm:',
  recoverWaiting: 'Finish in the browser window that just opened. This page goes on by itself.', // = 57
  recoverFinishing: 'Finishing...',
  recoverDone: 'Done. This computer is set up and signed in.',
  recoverDoneNoSignin: 'Done. This computer is set up, but signing in did not work. Unlock the gateway again.',
  recoverPendingClosed: 'This recovery also ended the request to start your account again from scratch.',
  // Replace the master code
  // An email-link flow is waiting while the person is elsewhere on the page (e.g. after an unlock): a notice with a link to it.
  flowWaitingRotate: 'Replacing your master code is waiting for you.', // approved 2026-11-30
  flowWaitingSet: 'Turning on Touch ID is waiting for you.', // approved 2026-11-30
  // The same notice on a computer whose check is (or would be) the password check key.
  flowWaitingSetPassword: 'Letting this computer give mandates is waiting for you.', // approved 2026-11-30
  flowWaitingReset: 'A recovery is waiting for you.', // approved 2026-11-30
  flowWaitingContinue: 'Continue', // approved 2026-11-30
  // A flow of the master code driven from another open window of this gateway (connect_other_session on these screens).
  recoverOtherWindow: 'This was started in another window of the gateway. Finish it there, or cancel it here.', // approved 2026-11-30
  rotateTitle: 'Replace your master code',
  rotateWhy: 'Replace it if anyone could have seen your screen when you set up. The old code stops working.', // (DEC-96)
  rotateStart: 'Make a new code',
  rotateNewTitle: 'Your new master code',
  rotateOldLabel: 'Old master code',
  rotateNewLabel: 'Type the new master code again',
  rotateSubmit: 'Replace code',
  rotateDone: 'Done. Your new master code works. The old one does not.',
  oauthContinue: 'Go to sign in',
  // Pending identity reset (item 99/100), cancelling
  cancelling: 'Cancelling...',
  // Settings entry
  deviceKeysCardTitle: 'Devices and master code', // (DEC-96)
  deviceCardTitle: 'Master code',
  deviceCardBody: 'This code is the master key to your account.', // approved 2026-11-30
  // Waiting-state messages (neutral)
  working: 'One moment...',
  tryAgain: 'Try again',
  // Signing in with the device key after an unlock
  signinFailedRetry: 'Signing in did not work. Try again.',
} as const);

const DT_WINDOWS = liveTexts({
  recoverTouch: 'Your computer asks for Windows Hello now, so that you can give mandates here. It asks again each time you give one.',
  recoverWithoutTouch: 'Go on without Windows Hello. I turn it on later.',
  touchSetupWaiting: 'Windows asks you to confirm with Windows Hello up to four times. This happens only once.', // approved 2026-12-01
  touchNotOnYet: 'Windows Hello is not on yet.', // approved 2026-12-21 (same sentence, the platform's own name)
  touchNotOnYetLater: 'Windows Hello is not on yet. Turn it on later in Settings.', // approved 2026-12-21
  touchScreenNotAvailable: 'Windows Hello is not available right now.', // approved 2026-12-21
  touchScreenCouldNot: 'Windows Hello could not be turned on right now.', // approved 2026-12-21
  touchScreenNotRecognised: 'Windows Hello did not recognise you.', // approved 2026-12-22
  touchScreenLocked: 'Windows Hello is locked after too many tries.', // approved 2026-12-22
  touchCardTitle: 'Unlock with Windows Hello', // approved 2026-12-01
  touchCardBody: 'Open this gateway and give mandates with Windows Hello instead of typing the unlock password. The password still works.', // approved 2026-12-01
  touchCardOn: 'Windows Hello is on for this gateway.', // approved 2026-12-01
  touchCardButton: 'Turn on Windows Hello', // approved 2026-12-01
  touchCardDone: 'Windows Hello is on. Next time, unlock and give mandates with Windows Hello.', // approved 2026-12-01
});
export const DT = onWindows(DT_BASE, DT_WINDOWS as unknown as Partial<typeof DT_BASE>);

/** Wording for codes the recommendation has no text for, in the same style. */
const EXTRA_CODES_WINDOWS: Record<string, string> = liveTexts({
  busy: 'Another Windows Hello step is running. Wait a moment.', // approved 2026-12-01
  already_enabled: 'Windows Hello unlock is already on.', // approved 2026-12-01
  not_enabled: 'Windows Hello unlock is not on.', // approved 2026-12-01
});
const EXTRA_CODES_TABLE: Record<string, string> = liveTexts({
  // The Authority Server's certificate comes from a CA this computer does not trust (Connect). The fix is the company CA file.
  as_certificate: 'Cannot reach suveren.ai: this computer does not trust its certificate. Ask your IT to add the company certificate to the gateway, then try again.',
  // Windows Hello (owner decision 2026-11-30): only a Windows gateway sends these.
  hello_not_deterministic: 'Windows Hello does not work for the gateway on this computer. Nothing changed. Use your unlock password.', // approved 2026-12-01
  platform_presence_unavailable: 'Windows Hello is not on for this gateway. Type your unlock password instead.', // approved 2026-12-01
  recovery_code_invalid: 'This is not a master code. Check it and try again.',
  recovery_code_unknown: 'No account belongs to this master code. Check it and try again.',
  recovery_code_wrong: 'This is not the current master code of this account. Use the newest one.',
  recovery_pending: 'A recovery was started and not finished. Cancel it, then start again.',
  recovery_unknown: 'This recovery is no longer open. Start again.',
  recovery_not_done: 'suveren.ai does not have the new entry yet. Finish in the browser, then try again.',
  recovery_refused: 'suveren.ai refused this. Nothing changed. Try again; if it repeats, tell support.',
  device_key_in_chain: 'This computer was part of that account before. Nothing changed. Use another computer or tell support.',
  entry_invalid: 'suveren.ai sent an entry that is not valid. Nothing was saved. Try again; if it repeats, tell support.',
  chain_moved: 'Your list of devices changed meanwhile. Nothing was saved. Start again.',
  handoff_not_started: 'The browser step was not started. Start again.',
  handoff_refused: 'The browser step was refused. Nothing changed. Start again.',
  handoff_failed: 'The browser step failed. Nothing changed. Start again.',
  handoff_timeout: 'Nothing came back from the browser in time. Start again.',
  root_key_taken: 'This master code is already in use. Make another.',
  mail_failed: 'The email with the link could not be sent. Try again.',
  rotate_unknown: 'This new code is no longer open. Make another.',
  rotate_expired: 'The new code was not used in time. Make another.',
  new_code_mismatch: 'The new code you typed is not the one shown. Check it and try again.',
  granting_device_required: 'This computer needs Touch ID to replace the master code.',
  password_check_not_offered: 'Touch ID works on this Mac now. Nothing changed. Try again.', // approved 2026-11-30
  check_key_present: 'Touch ID is already on for approvals on this computer.',
  check_unavailable: 'Touch ID is not available on this computer. Nothing changed.',
  not_signed_in: 'This computer is not signed in to your account. Unlock the gateway again.',
  reset_unknown: 'This request no longer exists. Nothing changed.',
  cancel_refused: 'suveren.ai refused the cancel. Try again; if it repeats, tell support.',
  // Decisions on the gateway page (signed with this computer's device key)
  proposal_unknown: 'This request no longer exists. Nothing changed.',
  proposal_not_pending: 'This request is no longer waiting for a decision. Nothing changed.',
  content_mismatch: 'What this page shows is not what was sent. Nothing changed. Reload the page.',
  content_not_shown: 'Open the details first, then decide. Nothing changed.',
  content_unreadable: 'This computer cannot show the details, so it cannot approve. Nothing changed.',
  facts_unavailable: 'The gateway could not tell which mandate this decision is for. Nothing changed. Try again.',
  gateway_unreachable: 'The gateway does not answer. Check that it is running, then try again.',
  // Resetting this computer's Touch ID key (no screen yet; #217's route needs the password and the master code)
  wrong_recovery_code: 'This is not the master code of this account. Check it and try again.',
  no_check_key: 'This computer cannot give mandates or confirm changes yet. Nothing changed.',
  key_not_reported_invalid: 'Touch ID still works here, so nothing was cleared.',
  // Touch ID turning on and off (no Settings screen yet)
  already_enabled: 'Touch ID unlock is already on.',
  not_enabled: 'Touch ID unlock is not on.',
  busy: 'Another Touch ID step is running. Wait a moment.',
  vault_changed: 'The gateway changed meanwhile. Try again.',
});
const EXTRA_CODES: Record<string, string> = onWindows(EXTRA_CODES_TABLE, EXTRA_CODES_WINDOWS);

/**
 * A computer WITHOUT Touch ID gives every "grant" by typing the unlock password again (owner decision 2026-11-30). Wording approved 2026-11-30.
 */
export const PW = liveTexts({
  fieldLabel: 'Unlock password', // approved 2026-11-30
  giveHint: 'Type your unlock password to give this mandate.', // approved 2026-11-30
  giveButton: 'Give this mandate', // approved 2026-11-30
  /** Once the signed duration is known (owner decision 2026-12-30, the give button's pattern). */
  giveButtonFor: (duration: string): string => `Give for ${duration}`, // approved 2026-12-30
  giveBusy: 'Giving this mandate...', // approved 2026-11-30
  changeHint: 'Type your unlock password to sign this change.', // approved 2026-11-30
  addPhoneHint: 'Type your unlock password to add this phone.', // approved 2026-11-30
  addComputerHint: 'Type your unlock password to add this computer.', // approved 2026-11-30
  dashboardPasskeyHint: 'Type your unlock password to approve this passkey.', // approved 2026-11-30
  setupHint: 'Type your unlock password to set up this computer.', // approved 2026-11-30
  setupButton: 'Continue', // approved 2026-11-30
  /** An Apple silicon Mac without Touch ID right now: the unlock password is offered as a choice, never by itself. */
  noTouchChoice: 'This Mac has no Touch ID. Use your unlock password instead.', // approved 2026-11-30
  noTouchChoiceButton: 'Use my unlock password', // approved 2026-11-30
  addCheckTitle: 'Let this computer give mandates', // approved 2026-11-30
  addCheckWhy: 'This computer cannot give mandates yet. Turn it on with your master code. You confirm it in your browser.',
  addCheckPasswordHint: 'Type your unlock password. From now on you type it again to give a mandate on this computer.', // approved 2026-11-30
  addCheckButton: 'Turn it on', // approved 2026-11-30
  addCheckDone: 'Done. This computer gives mandates when you type your unlock password.', // approved 2026-11-30
  addCheckCardBody: 'This computer cannot give mandates yet.', // approved 2026-11-30
  teamHint: 'Type your unlock password to sign the team list.', // approved 2026-11-30
  rotateHint: 'Type your unlock password to replace the master code.', // approved 2026-11-30
  cancelResetHint: 'Type your unlock password to cancel this request.', // approved 2026-11-30
  required: 'Type your unlock password first. Nothing changed.', // approved 2026-11-30
  wrong: 'This is not your unlock password. Nothing changed. Try again.', // approved 2026-11-30
  tooMany: (wait: string): string => `Too many tries. Try again in ${wait}.`, // approved 2026-11-30
  // Windows, where unlock by Windows Hello is on: Windows Hello stands in for typing the password; the password stays below it.
  helloUsePassword: 'Use my unlock password instead', // approved 2026-12-01
  helloUseHello: 'Use Windows Hello instead', // approved 2026-12-01
  helloHint: 'Windows Hello only asks you to confirm. The details are on this page.', // approved 2026-12-01
  helloButton: 'Confirm with Windows Hello', // approved 2026-12-01
});

/**
 * The sentence under the start page's Setup code field, for the GATEWAY's computer (`platform` from GET /auth/start/status,
 * the control plane's process.platform), never the browser's. Not known: the sentence that is true everywhere.
 */
export function startCodeHint(gatewayPlatform?: string): string {
  return gatewayPlatform === 'win32' ? T.startCodeHintWindows : T.startCodeHintOther;
}

/** A first-start code that is not the gateway's (POST /auth/start/open answers claim_wrong). Approved 2026-12-30. */
const claimWrongText = (gatewayPlatform?: string): string => `The code does not match. ${startCodeHint(gatewayPlatform)}`;

/** The three codes a check by password can be refused with. */
export const PASSWORD_CHECK_CODES: readonly string[] = ['check_password_required', 'wrong_password', 'too_many_attempts'];

/**
 * The words for a refusal of a request that carried the unlock password as a check (give, add a phone, approve a passkey, set-up…).
 * Match on the body's `code`, never the HTTP status. Any other code falls to {@link textForCode}.
 */
export function passwordCheckText(code: string | undefined, retryAfterSeconds?: number, fallback?: (code: string | undefined) => string): string {
  if (code === 'check_password_required') return PW.required;
  if (code === 'wrong_password') return PW.wrong;
  if (code === 'too_many_attempts') return PW.tooMany(minutesText(retryAfterSeconds));
  return fallback ? fallback(code) : textForCode(code);
}

/** The codes with a text of their own outside the recommendation (so a test can list them, and the report can). */
export const EXTRA_CODE_LIST: readonly string[] = Object.keys(EXTRA_CODES);

export interface TextContext {
  /** Where the code was met. Some codes read differently there (a cancelled Touch ID on unlock vs on confirm). */
  screen?: 'password' | 'setup' | 'connect' | 'unlock' | 'confirm' | 'signin' | 'recover' | 'general';
  retryAfterSeconds?: number;
  /** The Authority Server's own refusal code, where the control plane passed it on (Connect: `asCode`). */
  asCode?: string;
  /** The request carried the unlock password as a check (a computer without Touch ID): the three password codes read as the PW texts. */
  check?: 'password';
  /** The gateway's computer (`platform` of GET /auth/start/status): the wrong-code text names the Start menu only on Windows. */
  gatewayPlatform?: string;
}

/** "10 minutes" for the wait the control plane named; at least one minute. */
export function minutesText(retryAfterSeconds: number | undefined): string {
  const minutes = Math.max(1, Math.ceil((retryAfterSeconds ?? 600) / 60));
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

/**
 * The words for a refusal code of the control plane (any of its routers). Total: a code nobody knows gets the
 * generic text 103, never the raw code and never the control plane's placeholder message.
 */
export function textForCode(code: string | undefined, ctx: TextContext = {}): string {
  const screen = ctx.screen ?? 'general';
  // Plan 20.18 point 6: an account that already has a device chain gets no enrolment code. Trying again never helps,
  // so the generic "refused … Try again" would send the person round in circles.
  if (ctx.asCode === 'CHAIN_EXISTS') return DT.connectChainExists;
  if (code === 'check_password_required') return PW.required;
  if (ctx.check === 'password' && PASSWORD_CHECK_CODES.includes(code ?? '')) return passwordCheckText(code, ctx.retryAfterSeconds);
  switch (code) {
    // The page session (DEC-47)
    case 'session_idle': return T.sessionIdle;
    case 'session_expired': return T.sessionLong;
    case 'session_missing':
    case 'session_invalid': return T.sessionClosed;
    case 'locked': return T.locked;
    // The device check an approval needs (B3): the words are in approval-card lib/approve-gate.ts
    case 'check_required': return APPROVE_GATE_TEXTS.checkInvalid;
    case 'check_busy': return APPROVE_GATE_TEXTS.checkBusy;
    case 'check_unreadable': return APPROVE_GATE_TEXTS.wayUnknown;
    case 'device_decision_required': return APPROVE_GATE_TEXTS.outOfDate;
    case 'unauthorized': return T.sessionClosed;
    case 'origin_refused': return T.originRefused;
    case 'not_local': return T.notLocal;
    // Password
    case 'wrong_password': return T.wrongPassword;
    case 'claim_wrong': return claimWrongText(ctx.gatewayPlatform); // the Connect screen's typed code
    case 'too_many_attempts':
    case 'rate_limited': return `Too many tries. Try again in ${minutesText(ctx.retryAfterSeconds)}.`; // 87
    case 'password_invalid': return T.passwordTooShort;
    case 'password_exists': return T.passwordExists;
    case 'not_signed_in': return screen === 'password' ? T.passwordNotSignedIn : EXTRA_CODES.not_signed_in;
    case 'no_password':
    case 'password_required': return T.setupPasswordFirst;
    case 'rekey_pending':
    case 'rekey_incomplete': return T.setupNotFinished;
    case 'account_mismatch': return T.accountMismatch;
    case 'password_changed': return T.passwordChanged;
    case 'wipe_refused': return T.generic;
    // Set-up
    case 'already_set_up': return T.setupAlreadyDone;
    case 'setup_pending': return T.setupUnfinished;
    case 'setup_busy': return T.setupBusy;
    case 'setup_unknown': return T.setupGone;
    case 'label_invalid': return T.nameInvalid;
    case 'enrolment_code_missing':
    case 'enrolment_code_invalid': return T.connectCodeBad;
    case 'setup_refused': return T.connectNotAccepted;
    case 'head_mismatch': return T.connectWrongList;
    // Connect
    case 'connect_not_started': return T.setupGone;
    // On the master-code screens (recovery, replace, add the check key) it is their own flow, never Connect.
    case 'connect_other_session': return screen === 'recover' ? DT.recoverOtherWindow : T.connectOtherWindow;
    case 'connect_port_unsupported':
    case 'connect_loopback_unsupported': return T.connectBadStart;
    case 'connect_refused':
    case 'connect_failed': return T.connectRefused;
    case 'connect_timeout': return T.connectTimeout;
    case 'connect_callback_done': return T.connectTabDone;
    case 'connect_callback_unknown': return T.connectTabGone;
    // The Authority Server (shown as suveren.ai)
    case 'as_unreachable': return T.asUnreachable;
    case 'as_unverified':
    case 'as_key_mismatch':
    case 'as_tls_mismatch':
    case 'as_url_mismatch':
    case 'aud_mismatch': return T.asWrongServer;
    case 'as_error':
    case 'as_answer_invalid': return T.asProblem;
    // Sign-in with the device key
    case 'not_set_up': return T.deviceNotSetUp;
    case 'chain_unreadable':
    case 'key_mismatch':
    case 'chain_invalid':
    case 'chain_rollback':
    case 'chain_fork': return T.chainMismatch;
    case 'device_removed': return T.deviceRemoved;
    case 'key_missing': return T.deviceCannotSignIn;
    case 'signin_refused': return T.signinRefused;
    case 'mcp_handoff_failed': return T.signinUnfinished;
    case 'establish_failed':
    case 'signin_failed':
    case 'use_device_signin':
    case 'vault_unreadable': return T.generic;
    // Touch ID (this computer's helper)
    case 'cancelled': return screen === 'confirm' ? T.confirmCancelled : T.touchCancelled;
    case 'not_recognised': return screen === 'confirm' ? T.confirmTouchFailed : T.touchNotRecognised;
    case 'biometry_locked': return T.touchLocked;
    case 'interaction_required': return screen === 'confirm' ? T.confirmTouchFailed : T.touchNoAsk;
    case 'key_invalid': return screen === 'confirm' ? T.confirmTouchBroken : T.touchCannot;
    case 'helper_failed':
    case 'wrap_mismatch':
    case 'check_invalid': return screen === 'confirm' ? T.confirmTouchFailed : T.touchCannot;
    case 'check_key_required': return T.confirmUseTouch;
    case 'request_unknown': return T.confirmExpired;
    case 'confirmation_required': return T.generic;
    // Recovery, decisions, Touch ID settings
    default:
      if (code && Object.prototype.hasOwnProperty.call(EXTRA_CODES, code)) return EXTRA_CODES[code];
      // No text of its own: "no_biometry", "already_unlocked" and "touch_not_here" are silent (isSilentCode); a touch that did not start
      // (helper_unavailable) has its words where its button is (touchStartRefusal, owner 2026-12-30), the generic line elsewhere.
      return T.generic;
  }
}

/**
 * The reason on the "not on yet" screen of the set-up (TouchNotOnYet): its own words for the codes turning it on meets,
 * else the unlock screen's text for the code (what Settings shows too). `touchScreenReasonOwn` says which codes have their own.
 */
export const TOUCH_SCREEN_OWN_CODES: readonly string[] = ['cancelled', 'helper_unavailable', 'no_biometry', 'helper_failed', 'wrap_mismatch', 'not_recognised', 'biometry_locked', 'key_invalid', 'check_invalid', 'hello_not_deterministic'];
export function touchScreenReason(code: string, retryAfterSeconds?: number): string {
  switch (code) {
    case 'cancelled': return DT.touchScreenCancelled;
    case 'helper_unavailable':
    case 'no_biometry': return DT.touchScreenNotAvailable;
    case 'helper_failed':
    case 'wrap_mismatch':
    case 'key_invalid':
    case 'check_invalid': return DT.touchScreenCouldNot;
    case 'not_recognised': return DT.touchScreenNotRecognised;
    case 'biometry_locked': return DT.touchScreenLocked;
    case 'hello_not_deterministic': return DT.touchScreenNotWorking;
    default: return textForCode(code, { screen: 'unlock', retryAfterSeconds });
  }
}

/**
 * Codes that mean "show nothing": the person's way on is simply another path
 * (no Touch ID on this computer, no helper, the vault is already open).
 */
export function isSilentCode(code: string | undefined): boolean {
  // touch_not_here: this browser has not signed in here with the password yet (finding 1b); no prompt was shown.
  // Not `helper_unavailable` (owner, 2026-12-30: never fail silently): the person pressed the button, so they are told the touch
  // did not start ({@link touchStartRefusal}).
  return code === 'no_biometry' || code === 'already_unlocked' || code === 'touch_not_here';
}

/**
 * A refusal of a Touch ID / Windows Hello route that means the touch never started (the helper could not be used, so no prompt
 * was shown): `helper_unavailable` (any reason), or `helper_failed` whose `helperCode` is a start failure. Reads the refusal as
 * device-client.ts gives it (`code`, `extra`).
 */
export function touchStartRefusal(r: { code: string; extra?: Record<string, unknown> }): boolean {
  if (r.code === 'helper_unavailable') return true;
  const h = r.extra?.helperCode;
  return r.code === 'helper_failed' && typeof h === 'string' && touchNotStarted(h);
}

/** Hours until a request for a new identity takes effect, from epoch seconds; never below 0. */
export function hoursLeft(effectiveAt: number, nowSeconds: number): number {
  return Math.max(0, Math.ceil((effectiveAt - nowSeconds) / 3600));
}

/** The alarm sentence (item 99) for a request taking effect at `effectiveAt`. */
export function identityResetText(effectiveAt: number, nowSeconds: number): string {
  const h = hoursLeft(effectiveAt, nowSeconds);
  return h <= 0 ? T.identityResetDue : T.identityReset(h);
}

/** The codes of `/device-decision` (control plane routes/device-decision.ts and lib/device-decision.ts). */
const DECISION_CODES: ReadonlySet<string> = new Set([
  'unauthorized', 'origin_refused', 'not_local', 'bad_request', 'locked', 'not_set_up', 'chain_unreadable', 'not_signed_in',
  'key_missing', 'key_mismatch', 'proposal_unknown', 'proposal_not_pending', 'content_mismatch', 'content_not_shown',
  'content_unreadable', 'facts_unavailable', 'as_unreachable', 'as_tls_mismatch', 'as_answer_invalid',
  'check_required', 'check_invalid', 'check_busy', 'check_unreadable', 'device_decision_required',
]);

export function isDecisionCode(code: string): boolean {
  return DECISION_CODES.has(code);
}

/**
 * The sentence for a refused cancel of a started recovery: the existing text of the code, or the approved
 * "suveren.ai refused the cancel" when the code has no text of its own.
 */
export function cancelRefusedText(code: string, retryAfterSeconds?: number): string {
  const t = textForCode(code, { screen: 'recover', retryAfterSeconds });
  return t === T.generic ? textForCode('cancel_refused', { screen: 'recover' }) : t;
}
