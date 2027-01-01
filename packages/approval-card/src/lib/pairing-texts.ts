/**
 * The device and pairing sentences that the gateway page and the phone app say IN THE SAME WORDS: one string, both apps import it
 * (apps/ui `lib/pairing-texts.ts` `PT`, apps/approve `texts.ts` `P`). A sentence that differs between the two (it names the phone in one
 * and the computer in the other) stays in its app. Settled in the text round of 2027-01-01 (neutral Fable check). Words follow DEC-78/79.
 * Pure: no React, no network.
 */
import { liveTexts } from './as-host';

export const SP = liveTexts({
  // The device list
  devicesTitle: 'Your devices',
  devKindComputer: 'Computer',
  devKindPhone: 'Phone',
  devCanConfirm: 'can confirm changes', // true with Touch ID, Windows Hello, the unlock password and the phone
  devRecent: 'added in the last 14 days',
  devAdded: (when: string): string => `added ${when}`,
  /** UI review (DEC-88): on the row of a device added in the last 14 days, where it can be removed. */
  devAddedWarn: (when: string): string => `Added ${when}. If this was not you, remove it.`,
  devRemove: 'Remove',
  devIdentity: 'Your identity code',
  devRefresh: 'Check the list again',
  whenToday: 'today',
  whenYesterday: 'yesterday',
  whenDaysAgo: (n: number): string => `${n} days ago`,
  // Adding a device (the admitter's screens)
  admitChooseTitle: (label: string): string => `Add "${label}"?`, // (20.11)
  admitListTitle: 'Your devices after this:',
  admitNew: 'new',
  admitDoneTitle: (label: string): string => `"${label}" was added`,
  admitDoneList: 'Your devices now:',
  // Joining (the joiner's screens)
  joinedBody: 'It is now one of your devices.',
  reviewTitle: 'You are about to join this account',
  reviewIdentity: 'Identity code',
  reviewIdentityNote: 'Check that a device you already use shows the same identity code.',
  reviewDevices: 'Devices in this account:',
  reviewNotMine: 'This is not my account',
  compareTitle: 'Check the code',
  // DEC-96: the side that SHOWS the number says plainly that the next step is on the other device.
  showOnComputerTitle: 'Now on your computer',
  showOnPhoneTitle: 'Now on your phone',
  tapThisNumber: (label: string): string => `On ${label}, tap this number.`,
  // DEC-96: the side that CHOOSES says the other device is ready.
  otherReadyPhone: 'Your phone is ready. Tap the number it shows.',
  otherReadyComputer: 'Your computer is ready. Tap the number it shows.',
  rotateWhy: 'Replace it if anyone could have seen your screen when you set up.', // (DEC-96)
  compareWaiting: (label: string): string => `Waiting for ${label}...`,
  sending: 'Sending to suveren.ai...',
  // Buttons
  cancel: 'Cancel', // = T.connectCancel (58)
  continue: 'Continue',
  back: 'Back',
  startAgain: 'Start again',
  tryAgain: 'Try again', // = tryAgain of device-texts.ts
} as const);

/** Where a line says when a device was added: today, yesterday, n days ago, else the date. */
export function whenText(epochSeconds: number, nowSeconds: number): string {
  const days = Math.floor((nowSeconds - epochSeconds) / 86400);
  if (days <= 0) return SP.whenToday;
  if (days === 1) return SP.whenYesterday;
  if (days < 14) return SP.whenDaysAgo(days);
  return new Date(epochSeconds * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** Pairing refusals whose sentence is the same on both apps, by code. */
export const SHARED_ERRORS: Record<string, string> = liveTexts({
  too_many_devices: 'Your account already has the most devices it can have. Remove one first.',
  qr_expired: 'This code has run out. Show a new one and scan it again.', // (10 minutes, plan 4.3)
  wrong_code: 'That was not the code. Nothing was added.', // (20.11)
  code_mismatch: 'The codes did not match. Nothing was added.',
  label_taken: 'Another device in your account has this name. Use another name.', // (DEC-47)
  label_invalid: 'This name does not work. Use another name.', // = T.nameInvalid (32)
  bad_message: 'Something went wrong while adding the device. Nothing was added. Start again.',
  commit_mismatch: 'Something went wrong while adding the device. Nothing was added. Start again.',
  open_invalid: 'Something went wrong while adding the device. Nothing was added. Start again.',
  mailbox_refused: 'suveren.ai did not accept this step. Nothing was added. Try again.',
  mailbox_missing: 'This code no longer works. Show a new one and scan it again.',
  chain_moved: 'Your list of devices changed meanwhile. Nothing was added. Start again.',
  chain_head_moved: 'Your list of devices changed meanwhile. Nothing was added. Start again.',
});
