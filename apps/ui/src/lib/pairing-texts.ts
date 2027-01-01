/**
 * Every word the person reads on the pairing screens of the gateway page: the Devices page, "Add a phone" (this computer admits the
 * phone app) and "Add this computer" (a computer without the account is admitted by the phone). ONE module, the texts-module pattern
 * of `device-texts.ts` and the phone app's `texts.ts`.
 *
 * No signed-off mockup has a sentence for these screens; the wording was settled in the text round of 2027-01-01, with a
 * neutral Fable check. Words follow DEC-78/79 (`temp/device-keys-mockup/terms.md`): "device" on list and approval screens, "computer" for
 * set-up and connecting (adding a computer is that), "phone" for the phone app, "your AI" and never "agent", suveren.ai and never
 * "Authority Server", an identity code and a master code always with their noun, "Nothing changed." where it is true. No gendered pronoun
 * anywhere. Where a sentence is the SAME as one of the phone app's (`apps/approve/src/texts.ts`) it says so: the two are to become one
 * string once the device texts move into the shared package (open question in the hand-over).
 *
 * Pure: no React, no network.
 */
import { PW, textForCode } from './device-texts';
import { SP, SHARED_ERRORS, whenText } from '@suveren/approval-card/lib/pairing-texts';
import { liveTexts } from '@suveren/approval-card/lib/as-host';
import { TELL_ADMIN } from '@suveren/approval-card/lib/tell-admin';
import { onWindows } from '@suveren/approval-card/lib/platform-words';

export { whenText };

export const PT = liveTexts({
  // ─── The Devices page ─────────────────────────────────────────────────────────
  devicesTitle: SP.devicesTitle, // shared (approval-card pairing-texts)
  devicesBack: 'Back to settings',
  devKindComputer: SP.devKindComputer, // shared (approval-card pairing-texts)
  devKindPhone: SP.devKindPhone, // shared (approval-card pairing-texts)
  devCanConfirm: SP.devCanConfirm, // shared (approval-card pairing-texts)
  devRecent: SP.devRecent, // shared (approval-card pairing-texts)
  devAdded: SP.devAdded, // shared (approval-card pairing-texts)
  devThisComputer: 'This computer', // (P.devThisPhone for the phone)
  devIdentity: SP.devIdentity, // shared (approval-card pairing-texts)
  devAddPhone: 'Add a phone',
  devRefresh: SP.devRefresh, // shared (approval-card pairing-texts)
  devCannotAdd: 'This computer cannot add devices. Add the phone from one of your devices that can.',
  devFull: SHARED_ERRORS.too_many_devices, // shared (approval-card pairing-texts)
  devLoading: 'Loading...',
  devSettingsLink: SP.devicesTitle, // shared (approval-card pairing-texts)
  devSettingsBody: 'The computers and phones that belong to your account. Add a phone here.',
  whenToday: SP.whenToday, // shared (approval-card pairing-texts)
  whenYesterday: SP.whenYesterday, // shared (approval-card pairing-texts)
  whenDaysAgo: SP.whenDaysAgo, // shared (approval-card pairing-texts)

  // ─── Add a phone (this computer admits) ───────────────────────────────────────
  addPhoneTitle: 'Add a phone',
  // Changes when D2 ships (the phone approves): today the phone only reads, so "you approve or reject them here" is true; after D2 it is not.
  addPhoneIntro: 'The Suveren app on your phone becomes one of your devices. You can read requests there and approve or reject them.', // approved 2026-11-30 (B1)
  addPhoneShow: 'Show the code',
  addPhoneScan: 'On your phone, open the Suveren app, choose Add this phone to my account, and scan this code.', // (= P.welcomeJoin); the sentence of a server that names no phone app address (see addPhoneScanText)
  addPhoneQrLabel: 'Code to add a phone', // (the picture's text for a screen reader)
  addPhoneQrTime: 'The code works for 10 minutes. Show it to your own phone only.',
  addPhoneConnected: 'Your phone is connecting...',
  addPhoneChooseTitle: SP.admitChooseTitle, // shared (approval-card pairing-texts)
  addPhoneChooseBody: 'Tap the code your phone shows. A wrong code ends this, and nothing is added.', // (= P.admitChooseBody)
  addPhoneListTitle: SP.admitListTitle, // shared (approval-card pairing-texts)
  addPhoneNew: SP.admitNew, // shared (approval-card pairing-texts)
  addPhoneChecking: 'Adding the phone. Confirm on this computer if it asks you to.', // true with Touch ID, Windows Hello and a typed unlock password
  addPhoneDoneTitle: SP.admitDoneTitle, // shared (approval-card pairing-texts)
  addPhoneDone: SP.joinedBody, // shared (approval-card pairing-texts)
  addPhoneDoneList: SP.admitDoneList, // shared (approval-card pairing-texts)

  // ─── Add this computer (a computer without the account is admitted by the phone) ──
  addComputerTitle: 'Add this computer to my account',
  addComputerLink: 'Add this computer from my phone', // (the button on the screen of a computer that is not set up)
  addComputerIntro: 'Your account already exists on your phone. This computer becomes one of your devices. You approve what your AI asks of you here.',
  addComputerNeedsPhone: 'You need the Suveren app on a phone that already has your account.',
  addComputerShow: 'Show the code',
  addComputerScan: 'On your phone, open the Suveren app, choose Add a computer, and scan this code.', // (= P.admitScanWhy says "On the new computer, open the gateway page and choose Add this computer")
  addComputerQrLabel: 'Code to add this computer',
  addComputerQrTime: 'The code works for 10 minutes. Show it to your own phone only.',
  addComputerNoTouch: 'This computer will show your AI\'s requests. It cannot give mandates or add devices.',
  reviewTitle: SP.reviewTitle, // shared (approval-card pairing-texts)
  reviewMade: (label: string, when: string): string => `This account already has an identity, created ${when} on ${label}. This computer is being added to it.`, // (plan 4.3 step 8, DEC-47)
  reviewIdentity: SP.reviewIdentity, // shared (approval-card pairing-texts)
  reviewIdentityNote: SP.reviewIdentityNote, // shared (approval-card pairing-texts)
  reviewDevices: SP.reviewDevices, // shared (approval-card pairing-texts)
  reviewNameLabel: 'Name of this computer',
  reviewNameHint: 'For example: Office Mac. You will see it in your list of devices.', // (= T.nameHint)
  reviewButton: 'Add this computer to it',
  reviewNotMine: SP.reviewNotMine, // shared (approval-card pairing-texts)
  workCheck: 'This computer is setting itself up to approve. Confirm if it asks you to.', // true with Touch ID, Windows Hello and a typed unlock password
  workSend: SP.sending, // shared (approval-card pairing-texts)
  waitingFor: SP.compareWaiting, // shared (approval-card pairing-texts)
  compareTitle: SP.compareTitle, // shared (approval-card pairing-texts)
  compareBody: (label: string): string => `${label} shows three codes. Tap the one that matches this code. Then it asks for your touch.`,
  showTitle: SP.showOnPhoneTitle, // shared (DEC-96): the computer shows, the phone taps
  tapThis: SP.tapThisNumber, // shared (DEC-96)
  otherReady: SP.otherReadyPhone, // shared (DEC-96): the computer adds a phone
  addedComputerTitle: 'This computer was added',
  addedComputerBody: 'It is now one of your devices, and you are signed in.',
  addedComputerNoSignin: 'This computer was added, but signing in did not work. Try again.', // (T.connectedSigninFailed)

  // ─── Shared buttons ───────────────────────────────────────────────────────────
  cancel: SP.cancel, // shared (approval-card pairing-texts)
  continue: SP.continue, // shared (approval-card pairing-texts)
  back: SP.back, // shared (approval-card pairing-texts)
  startAgain: SP.startAgain, // shared (approval-card pairing-texts)
  tryAgain: SP.tryAgain, // shared (approval-card pairing-texts)
} as const);

/**
 * "Add a phone": where the person opens the phone app. The address comes from the gateway (`appOrigin`: SUVEREN_APP_ORIGIN, or
 * app.suveren.ai for suveren.ai), never from the Authority Server. Without one the sentence is `PT.addPhoneScan`.
 * Outside `PT` on purpose: the host of the app is not the name of the Authority Server and must not be rewritten with it.
 */
export function addPhoneScanText(appOrigin: string | undefined): string {
  let host = '';
  try { host = appOrigin ? new URL(appOrigin).host : ''; } catch { host = ''; }
  return host ? `On your phone, open ${host}, choose Add this phone to my account, and scan this code.` : PT.addPhoneScan;
}

/** The sentence for a pairing code, in the style of the phone app's `ERRORS`; a code nobody here knows falls to the device-key texts, then the generic one. */
const ERRORS_BASE: Record<string, string> = liveTexts({
  ...SHARED_ERRORS, // the pairing sentences both apps say in the same words
  other_account: 'This phone belongs to another account than the one this computer is signed in to. Nothing was added.', // (plan 20.2)
  sign_in_first: 'This computer holds logins for connected systems. Sign in to your account first, then add this computer.', // (plan 20.2)
  pairing_busy: 'Another step of this is still running. Wait a moment.',
  pairing_pending: 'You are already adding a device. Cancel that first, then start again.',
  pairing_unknown: 'This request to add a device has ended. Start again.',
  cannot_grant: 'This computer cannot add devices. Nothing changed.',
  admitter_cannot_grant: 'The phone that scanned this code cannot add devices. Use another device.',
  as_key_mismatch: 'The phone and this computer do not use the same suveren.ai. Nothing was added. Do not go on.' + TELL_ADMIN,
  check_cancelled: 'Cancelled on the phone. Nothing was added.',
  cancelled_by_phone: 'The phone ended this. Nothing was added.',
  store_failed: 'suveren.ai has added this computer, but this computer could not keep the account. Use your master code to set it up again.', // (= P.store_failed)
  passkey_required: 'suveren.ai did not accept the passkey of the phone. Nothing changed. Try again later.' + TELL_ADMIN, // (= P.passkey_required)
  too_many_tries: 'Too many tries. Wait a few minutes, then try again.',
  no_user_verification: 'The phone did not check that it was you (Face ID, fingerprint or PIN). Nothing was added.',
  helper_unavailable: 'This computer cannot ask for Touch ID right now. Nothing changed.',
  no_biometry: 'This computer has no Touch ID. Nothing changed.',
  // A computer without Touch ID gives its check with the unlock password: the pairing stays in its step, so it can be typed again.
  check_password_required: PW.required, // approved 2026-11-30
  wrong_password: PW.wrong, // approved 2026-11-30
  too_many_attempts: 'Too many tries. Wait a few minutes, then try again.', // approved 2026-11-30
});

/** On a Windows gateway the two sentences that name Touch ID name Windows Hello (lib/platform-words.ts). */
const ERRORS_WINDOWS: Record<string, string> = liveTexts({
  helper_unavailable: 'This computer cannot ask for Windows Hello right now. Nothing changed.',
  no_biometry: 'This computer has no Windows Hello. Nothing changed.',
});
const ERRORS: Record<string, string> = onWindows(ERRORS_BASE, ERRORS_WINDOWS);

export function pairingErrorText(code: string | undefined): string {
  const key = (code ?? '').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ERRORS, key)) return ERRORS[key];
  return textForCode(code, { screen: 'general' });
}

/** Every pairing code with a text of its own (so a test can list them, and the hand-over can). */
export const PAIRING_ERROR_CODES: readonly string[] = Object.keys(ERRORS);
