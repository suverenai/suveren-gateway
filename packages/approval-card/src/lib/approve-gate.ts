/**
 * The device check on the approval card (B3, owner decision 2026-12-17, option 1 of temp/b3-approve-mockup.html): every approval on the
 * gateway page asks for this computer's check (a touch; the unlock password on a computer without Touch ID), or sends the person to
 * their phone, or says why nothing can be done here. Reject and "Ask for changes" never ask.
 *
 * ALL TEXTS BELOW ARE DRAFT (one place, listed in the hand-over report) except where a comment says otherwise. Nothing here takes text
 * from a proposal, a tool, a connector or the AI: the card shows only what is bound plus the gateway's own words.
 *
 * Pure: no React, no network.
 */
import { liveTexts } from './as-host';
import { onWindows } from './platform-words';
import type { ReactNode } from 'react';

const BASE = liveTexts({
  /** DRAFT: the button on a Mac with Touch ID (pattern of "Give this mandate with Touch ID"). */
  touchButton: 'Approve with Touch ID',
  /** DRAFT: under the button. The prompt of the device names the action and the area (the gateway's own words); the card has the details. */
  touchNote: 'Your device asks for your touch. It names the action and the area. The details are on this page.',
  /** The wait for the touch: the existing give text. */
  touchWait: 'Waiting for your touch...',
  /** DRAFT: the touch did not work (cancelled, no sensor, helper failed). */
  touchFailed: 'Touch ID did not work this time. Nothing changed. Try again.',
  /** DRAFT: computer without Touch ID, unlock password. */
  passwordHint: 'Type your unlock password to approve this action.',
  /** DRAFT: the button on the password card. */
  passwordButton: 'Approve',
  /** DRAFT: while the password is checked. */
  passwordWait: 'Checking your password...',
  /** DRAFT: nothing is set up on this computer and no phone either. */
  unsetText: 'This computer cannot approve yet: nothing is set up on it to confirm with. Nothing changed. Open Settings, "This computer", and turn it on.',
  unsetButton: 'Open Settings',
  /** Owner wording (2026-12-17): nothing is set up here, a phone can approve. */
  phoneText: 'Nothing is set up on this computer to confirm with. Approve on your phone: it shows you the same, and you approve there with your touch.',
  /** DRAFT. */
  phoneButton: 'Approve on your phone',
  /** DRAFT: after the button, while the person goes to the phone. */
  phoneWaiting: 'Waiting for your phone... Open Suveren on your phone and approve it there.',
  /** DRAFT: the check did not fit this request (made for another, used, run out). */
  checkInvalid: 'The check did not fit this request. Nothing changed. Try again.',
  /** DRAFT: the way this computer approves could not be read. */
  wayUnknown: 'This page could not check how this computer approves. Nothing changed. Reload the page.',
  /** DRAFT: the page used the old approval route on a computer that now needs the device check. */
  outOfDate: 'This page is out of date. Nothing changed. Reload the page.',
  /** DRAFT: another approval check is waiting for its touch. */
  checkBusy: 'Another approval is waiting for your touch. Finish that one first, then try again.',
});

const WINDOWS = liveTexts({
  touchButton: 'Approve with Windows Hello',
  touchNote: 'Windows Hello only asks you to confirm. The details are on this page.', // the existing Windows Hello hint (approved 2026-12-01)
  touchWait: 'Waiting for Windows Hello...', // approved 2026-12-01
  touchFailed: 'Windows Hello did not work this time. Nothing changed. Try again, or use your unlock password.',
});

export const APPROVE_GATE_TEXTS = onWindows(BASE, WINDOWS);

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
