/**
 * The device check on the approval card (B3, owner decision 2026-12-17, option 1 of temp/b3-approve-mockup.html): every approval on the
 * gateway page asks for this computer's check (a touch; the unlock password on a computer without Touch ID), or sends the person to
 * their phone, or says why nothing can be done here. Reject and "Ask for changes" never ask.
 *
 * The texts below are the owner's decided wording (text round 0.57, 2026-12-18) unless a comment says otherwise. Nothing here takes
 * text from a proposal, a tool, a connector or the AI: the card shows only what is bound plus the gateway's own words.
 *
 * Pure: no React, no network.
 */
import { liveTexts } from './as-host';
import { onWindows } from './platform-words';
import type { ReactNode } from 'react';

const BASE = liveTexts({
  /** The button on a Mac with Touch ID (pattern of "Give this mandate with Touch ID"). */
  touchButton: 'Approve with Touch ID',
  /** Under the button, before the click. The prompt of the device names only the kind of action and the area; the card has the details. */
  touchNote: 'Your Mac will ask for your touch. Its window shows only the kind of action and the area. Check the details here first.',
  /** The wait for the touch: the existing give text. */
  touchWait: 'Waiting for your touch...',
  /** The touch did not work (cancelled, no sensor, helper failed). */
  touchFailed: 'Touch ID did not work this time. Nothing changed. Try again.',
  /** No prompt was shown: the helper could not be used (lib/touch-start.ts). Approved 2026-12-30 (owner: "as you recommend"). */
  touchNotStarted: 'Touch ID did not start. Nothing changed. Try again.',
  /** Computer without Touch ID, unlock password. */
  passwordHint: 'Type your unlock password to approve this action.',
  /** N-01 (owner, 2026-12-18): added to the password hint only where a phone of the chain can approve instead. */
  passwordPhoneHint: 'Approving on your phone is safer than typing your password here.',
  /** The button on the password card. */
  passwordButton: 'Approve',
  /** While the password is checked. */
  passwordWait: 'Checking your password...',
  /** Nothing is set up on this computer and no phone either. */
  unsetText: 'This computer cannot approve yet. Set it up under Settings, "This computer".',
  unsetButton: 'Open Settings',
  /** Owner wording (2026-12-17): nothing is set up here, a phone can approve. */
  phoneText: 'Nothing is set up on this computer to confirm with. Approve on your phone: it shows you the same, and you approve there with your touch.',
  /** The button that sends the person to the phone. */
  phoneButton: 'Approve on your phone',
  /** After the button, while the person goes to the phone. */
  phoneWaiting: 'Waiting for your phone... Open Suveren on your phone and approve it there.',
  /** The check did not fit this request (made for another, used, run out), and any unexpected error. */
  checkInvalid: 'This approval was not confirmed. Nothing changed. Try again.',
  /** The way this computer approves could not be read. */
  wayUnknown: 'This page cannot tell how you approve on this computer. Reload the page.',
  /** The page used the old approval route on a computer that now needs the device check. */
  outOfDate: 'This page is out of date. Nothing changed. Reload the page.',
  /** Another approval check is waiting for its touch. If the person did not start it, it is not theirs: they cancel it. */
  checkBusy: 'Your Mac is already asking for your touch for another approval. If you did not start that one, press Cancel in the Touch ID window. Then try again.',
});

const WINDOWS = liveTexts({
  touchButton: 'Approve with Windows Hello',
  touchNote: 'Windows Hello only asks you to confirm. The details are on this page.', // the existing Windows Hello hint (approved 2026-12-01)
  touchWait: 'Waiting for Windows Hello...', // approved 2026-12-01
  /** N-04 (owner, 2026-12-18). */
  checkBusy: 'Windows Hello is already asking you to confirm another approval. If you did not start that one, press Cancel in the Windows Hello window. Then try again.',
  touchFailed: 'Windows Hello did not work this time. Nothing changed. Try again, or use your unlock password.',
  touchNotStarted: 'Windows Hello did not start. Type your unlock password instead.',
});

/** N-05 (owner, 2026-12-18): the password check has no window to cancel. */
export const CHECK_BUSY_PASSWORD = 'Another approval is being checked right now. Wait a moment, then try again.';

export const APPROVE_GATE_TEXTS = onWindows(BASE, WINDOWS);

/** The hint of the password way: with the phone nudge only where a phone of the chain can approve (`phone` of the approve-way fact). */
export function passwordHintFor(phone: boolean): string {
  return phone ? `${APPROVE_GATE_TEXTS.passwordHint} ${APPROVE_GATE_TEXTS.passwordPhoneHint}` : APPROVE_GATE_TEXTS.passwordHint;
}

/** How this computer approves, as the gateway says it (`GET /device-decision/approve-way`). */
export type ApproveVia = 'touch' | 'password' | 'phone' | 'none';

/**
 * What a host that has a device check hands the card for ONE proposal (`ApprovalHost.useApproveGate`). A host without one (the phone
 * app, a gateway without device keys) returns null and the card is exactly what it was.
 */
export interface ApproveGate {
  /** `loading` until the gateway has said how this computer approves: no approve button yet (never a guess). */
  via: 'loading' | ApproveVia;
  /** The approve button's words. */
  label: string;
  /** A line above the buttons (the hint of this way); null for none. */
  hint: string | null;
  /** The unlock password field, where the check is the password. */
  field: ReactNode;
  /** The button can be pressed now (the password typed, the way known). */
  ready: boolean;
  /** The line while the check is made (a touch, a password check). */
  waitLine: string;
  /** More choices under the buttons (Windows Hello: "Use my unlock password instead"). */
  extra: ReactNode;
  /**
   * The press. Resolves with the proof to send with the approval; null where the press only hands over (Open Settings, the phone), after
   * which the card shows nothing more than the gateway's hint. Rejects with an Error whose message is the words for the person.
   */
  press: () => Promise<string | null>;
}
