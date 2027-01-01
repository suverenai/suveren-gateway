/**
 * Every word the person reads in the phone app, in ONE module (the texts-module pattern of the shared package: approval-card
 * `S13` and `S8`; the gateway page's `device-texts.ts`).
 *
 * The wording was settled in the 2027-01-01 text round (the owner's delegation, with a neutral Fable check). Words follow DEC-75/78/79 (`temp/device-keys-mockup/terms.md`): mandate, device (on approval and
 * list screens), computer only for set-up and connecting (adding a computer is that), member, "your AI" and never "agent", suveren.ai
 * and never "Authority Server", an identity code and a master code always with their noun, "Nothing changed." where it is true.
 * Where a sentence is the SAME as a gateway-page sentence it says so; the two are to be one string once the device texts move
 * into the shared package (open question in the hand-over).
 *
 * Texts that already exist in the shared package are imported where they are used, never copied: `S8.notYetOpenable` and
 * `S8.contextMissing` (approval-card `proposal-readers`), `S13.giveBusy`.
 *
 * Pure: no React, no network.
 */

import { SP, SHARED_ERRORS } from '@suveren/approval-card/lib/pairing-texts';
import { liveTexts } from '@suveren/approval-card/lib/as-host';
import { TELL_ADMIN, OWN_SERVER_ADMIN } from '@suveren/approval-card/lib/tell-admin';

export const P = liveTexts({
  // ─── The phone cannot pair (compat.ts) ───────────────────────────────────────
  needsTitle: 'This phone cannot be set up yet',
  needsIntro: 'To work, this app needs:',
  needsInstall: 'Its own icon on your home screen. In Safari, tap Share, then Add to Home Screen, then open Suveren from that icon.',
  needsSystem: 'A newer system. An iPhone needs iOS 18.4 or later (iPhone XS or newer). An Android phone needs Android 10 or later and Chrome 137 or later.', // (DEC-19)
  needsPasskey: 'A screen lock (Face ID, Touch ID, a fingerprint or a PIN) and a place that keeps passkeys: iCloud Keychain on an iPhone, a signed-in Google account on Android. Turn them on, then open this page again.',
  needsStorage: 'A browser that can keep data for the app. Open this page in another browser.',

  // ─── Start ────────────────────────────────────────────────────────────────────
  welcomeTitle: 'Your AI asks, you decide',
  welcomeBody: 'This phone becomes one of your devices. Here you read what your AI wants to do, and you decide.',
  welcomeReadOnly: 'Here you approve or reject what your AI asks for.', // (D2: decisions on the phone)
  welcomeNew: 'Set up my account on this phone',
  welcomeNewWhy: 'You started on suveren.ai and it shows you a setup code.',
  welcomeJoin: 'Add this phone to my account',
  welcomeJoinWhy: 'Your account is already on your computer.',
  storagePersistent: 'This phone keeps the app\'s data.',
  secondIcon: 'Keep only one Suveren icon on your home screen. A second icon is a separate app and must be set up again.', // (step 1, check 16: a second icon on an iPhone is a separate app)
  storageNotPersistent: 'This phone may clear the app\'s data when it runs low on space. If that happens, add this phone to your account again.',

  // ─── Scanning ─────────────────────────────────────────────────────────────────
  scanStart: 'Scan the code',
  scanStop: 'Stop',
  scanFrame: 'Hold the phone so the code is inside the frame.', // (the preview can stay black on an iPhone: this line and the frame carry the screen)
  scanBlackNote: 'The picture may stay black. The phone is still looking for the code.', // (step 1, check 7)
  scanProgress: (seconds: number): string => `Looking for the code... ${seconds} s`,
  scanCameraRefused: 'The camera is off for this app. Allow the camera in your phone settings, then try again.',
  scanCameraUnavailable: 'The camera cannot be used right now.',
  scanTimeout: 'No code was found. Try again.',

  // ─── Set up with a code from suveren.ai ───────────────────────────────────────
  setupTitle: 'Set up this phone',
  setupCodeWhy: 'On suveren.ai, open your account and choose to set up your phone. It shows a code. Scan it here.',
  setupTypeInstead: 'Type the code instead',
  setupCodeLabel: 'Code from suveren.ai',
  setupCodeButton: 'Continue',
  setupChecking: 'Checking suveren.ai...',
  nameTitle: 'Name this phone',
  nameLabel: 'Name of this phone',
  nameHint: 'For example: My iPhone. You will see it in your list of devices.',
  nameButton: 'Continue',

  // Master code: the same sentences as the gateway page's `T.code*` (device-texts.ts 39-45), "computer" changed to "phone".
  codeTitle: 'Your master code', // = T.codeTitle (39)
  codeWhy: 'This code is the master key to your account. With it you add new devices and replace lost ones. Suveren cannot make it again.', // = T.codeWhy (40), approved 2026-11-30
  codeOnce: 'It is shown only once.', // = T.codeOnce (41)
  codePaper: 'Write it on paper or print it. Do not take a screenshot or save it in a file on this phone.', // (T.codePaper 42 says "computer")
  codeNever: 'Never give this code to your AI or anyone else. Type it only in this app or on the gateway page on your computer.', // (T.codeNever 43 names the gateway page; DEC-16)
  codePrint: 'Print the code', // = T.codePrint (44)
  codeCancel: 'Cancel. This code stops working.', // (T.codeCancel 45)
  codeContinue: 'Continue', // = T.codeKeptButton (48)
  keptTitle: 'Did you keep it?', // = T.codeKeptTitle (46)
  keptBox: 'I wrote the code down and keep it where my AI cannot read it.', // = T.codeKeptBox (47)
  keptButton: 'Continue', // = T.codeKeptButton (48)

  doKeys: 'Setting up this phone...',
  doPasskey: 'Your phone now asks for your screen lock. This saves a passkey for this app.',
  doSign: 'Preparing your account...',
  doCheck: 'Your phone asks for your screen lock once more, to confirm your account.',
  doSend: SP.sending, // shared (approval-card pairing-texts)
  setupDoneTitle: 'This phone is ready',
  setupDoneBody: SP.joinedBody, // shared (approval-card pairing-texts)
  tryAgain: SP.tryAgain, // shared (approval-card pairing-texts)
  startAgain: SP.startAgain, // shared (approval-card pairing-texts)
  cancel: SP.cancel, // shared (approval-card pairing-texts)
  continue: SP.continue, // shared (approval-card pairing-texts)
  back: SP.back, // shared (approval-card pairing-texts)

  // ─── Join: this phone is added to an account that exists ──────────────────────
  joinTitle: 'Add this phone to your account',
  joinIntro: 'This phone becomes one of your devices. Here you read what your AI wants to do, and you approve or reject it.', // (DEC-83: the start screen is this one)
  joinScanWhy: 'On the gateway page on your computer, open the settings, then Your devices, and choose Add a phone. It shows a code. Scan it here.',
  reviewTitle: SP.reviewTitle, // shared (approval-card pairing-texts)
  reviewIdentity: SP.reviewIdentity, // shared (approval-card pairing-texts)
  reviewIdentityNote: SP.reviewIdentityNote, // shared (approval-card pairing-texts)
  reviewMade: (label: string, when: string): string => `Your account was set up on ${label}, ${when}.`,
  reviewDevices: SP.reviewDevices, // shared (approval-card pairing-texts)
  reviewNotMine: SP.reviewNotMine, // shared (approval-card pairing-texts)
  reviewButton: 'Add this phone to it',
  compareTitle: SP.compareTitle, // shared (approval-card pairing-texts)
  compareBody: (label: string): string => `Check that ${label} shows the same six digits. Then confirm on ${label}.`, // (replaced by showTitle/tapThis on the compare screen, DEC-96)
  showTitle: SP.showOnComputerTitle, // shared (DEC-96)
  tapThis: SP.tapThisNumber, // shared (DEC-96)
  otherReady: SP.otherReadyComputer, // shared (DEC-96): the phone admits a computer
  rotateWhy: SP.rotateWhy, // shared (DEC-96)
  compareWaiting: SP.compareWaiting, // shared (approval-card pairing-texts)
  joinDoneTitle: 'This phone was added',

  // ─── Admit: this phone adds a computer ────────────────────────────────────────
  admitTitle: 'Add a computer',
  admitScanWhy: 'On the new computer, open the gateway page and choose "Add this computer from my phone". It shows a code. Scan it here.',
  admitOpening: 'Waiting for the computer...',
  admitChooseTitle: SP.admitChooseTitle, // shared (approval-card pairing-texts)
  admitChooseBody: 'Tap the code your computer shows. A wrong code ends this, and nothing is added.', // (20.11)
  admitListTitle: SP.admitListTitle, // shared (approval-card pairing-texts)
  admitNew: SP.admitNew, // shared (approval-card pairing-texts)
  admitChecking: 'Your phone asks for your screen lock, to add the computer.',
  admitDoneTitle: SP.admitDoneTitle, // shared (approval-card pairing-texts)
  admitDoneList: SP.admitDoneList, // shared (approval-card pairing-texts)
  admitAfter: 'Do not type a login for a connected system (for example your email password) on the new computer until it appears in this list.', // (4.3 "The admitter's device list is the truth")

  // ─── Device list ──────────────────────────────────────────────────────────────
  devicesTitle: SP.devicesTitle, // shared (approval-card pairing-texts)
  devThisPhone: 'This phone',
  devKindComputer: SP.devKindComputer, // shared (approval-card pairing-texts)
  devKindPhone: SP.devKindPhone, // shared (approval-card pairing-texts)
  devCanConfirm: SP.devCanConfirm, // shared (approval-card pairing-texts)
  devRecent: SP.devRecent, // shared (approval-card pairing-texts)
  devAdded: SP.devAdded, // shared (approval-card pairing-texts)
  devIdentity: SP.devIdentity, // shared (approval-card pairing-texts)
  devAddComputer: 'Add a computer',
  devRefresh: SP.devRefresh, // shared (approval-card pairing-texts)
  appVersion: (version: string, build: string): string => `App ${version} (${build})`, // (plan 8: the app shows its version and build commit)
  appUpdated: 'The app was updated.', // (plan 8)

  // ─── The session ──────────────────────────────────────────────────────────────
  openTitle: 'Open the app',
  openBody: 'Open the app with your screen lock. It locks itself when you leave it for a while, so nobody else can read your requests.', // (DEC-47)
  openButton: 'Open with your screen lock',
  openBusy: 'Waiting for your screen lock...', // = S13.giveBusy
  openEnded: 'The app locked itself because you left it for a while. Open it again with your screen lock.',
  forgetButton: 'Clear this app\'s data on this phone',
  forgetNote: 'This clears only this app\'s data on this phone. Your account and your other devices stay as they are.',

  // ─── Requests (read-only) ─────────────────────────────────────────────────────
  listTitle: 'Approvals', // the shared Approvals page's title (the gateway's)
  listEmpty: 'Nothing waiting for you.', // the shared Approvals page's text (the gateway's)
  listRefresh: 'Refresh',
  listLoading: 'Loading...',
  listOpen: 'Open',
  listBack: 'Back to the list',
  cardChecking: 'Checking this request...',
  cardFirstCheck: 'This phone has not checked your team before. It trusts what the server shows now.',
  // Ask for changes went through, but this phone seals the note only for the decider's own computers: {name} (whose AI asked) cannot read it.
  noteNotReadable: (name: string): string => `Sent back to ${name}. They cannot read your note yet, so tell them yourself what to change.`, // approved 2026-12-23
  noteNotReadableNoName: 'Sent back. The person who asked cannot read your note yet, so tell them yourself what to change.', // approved 2026-12-23
  cardFromColleague: (name: string) => `From ${name}. Checked on this phone: ${name} is on your team and you may decide this.`,
  cardBlockedTitle: 'You cannot decide this request here',
  cardBlockedNothing: 'Nothing was decided.',
  decideAskTouch: 'The app locked itself meanwhile. Use your screen lock to go on with your decision.', // (the check comes before the decision, DEC-47)
  // An AI-proposed mandate (or change) whose give the computer has not sent here (yet): the person gives it with their touch, never by approving.
  mandateGettingReady: 'Your computer is getting this ready…', // approved 2026-12-01
  mandateGivenNotApproved: 'You give this mandate with your screen lock, not by approving it. It appears here once your computer has prepared it. You can also give it on your computer.',
  listFailed: 'The list could not be read. Nothing changed. Try again.',

  // ─── Time ─────────────────────────────────────────────────────────────────────
  whenToday: SP.whenToday, // shared (approval-card pairing-texts)
  whenYesterday: SP.whenYesterday, // shared (approval-card pairing-texts)
  whenDaysAgo: SP.whenDaysAgo, // shared (approval-card pairing-texts)

  // ─── Notifications (stage D4, plan 8) ────────────────────────────────────────
  // The notification itself: fixed and generic, no name, no amount, no action (F14). public/sw.js carries a copy of
  // these three (a service worker cannot import this module); texts.test.ts fails when they drift.
  pushTitle: 'Suveren',
  pushOne: 'A request is waiting for you.',
  pushMany: (n: number) => `${n} requests are waiting for you.`,
  pushDevicesChanged: 'Your devices changed. Open Suveren to see what changed.',
  pushRecoveryStarted: 'Someone started a change with your master code. If this was not you, open Suveren now.',
  pushIdentityReset: 'Someone asked for a new identity for your account. If this was not you, open Suveren now.',
  pushOfferTitle: 'Get a notification when something waits for you',
  pushOfferBody: 'The notification says only that a request is waiting. You see what it is about after you open the app.',
  pushTurnOn: 'Turn on notifications',
  pushNotNow: 'Not now',
  pushTurnOff: 'Turn off notifications',
  pushStateOn: 'Notifications on this phone are on.',
  pushStateOff: 'Notifications on this phone are off.',
  pushStateDenied: 'This phone blocks notifications for Suveren. Allow them in the phone\'s settings, then come back here.',
  pushStateUnsupported: 'This phone cannot show notifications from this app. Open the app now and then to see what waits.',
  pushMissed: (n: number) => (n === 1 ? '1 waiting request came without a notification.' : `${n} waiting requests came without a notification.`), // (plan 8: the app counts them)
  // ─── Remove a device (stage D3, mockup C1–C5) ─────────────────────────────────
  devRemove: 'Remove',
  removeTitle: (label: string): string => `Remove "${label}"?`,
  removeSelfTitle: 'Remove this phone?',
  removeComputerEffect: (label: string): string => `${label} can no longer sign in, read new requests or decide. Suveren on ${label} locks.`,
  removePhoneEffect: (label: string): string => `${label} can no longer sign in, read new requests or decide.`,
  removeLogins: (label: string): string => `The logins of your connected systems stay on ${label} until someone clears Suveren\'s data on it. If it was lost or stolen, change those passwords too.`,
  /** What stops with the device: mandates given on it. `n` undefined = not read (yet), so it is said without a number. */
  removeMandates: (n: number | undefined, self: boolean): string => {
    const on = self ? 'on this phone' : 'on it';
    const again = 'You give them again on a computer.';
    if (n === undefined) return `Mandates given ${on} stop: your AI can no longer use them. ${again}`;
    return n === 1 ? `1 mandate was given ${on}. It stops: your AI can no longer use it. You give it again on a computer.`
      : `${n} mandates were given ${on}. They stop: your AI can no longer use them. ${again}`;
  },
  /** The device signed the member list of a team this person runs. */
  removeSignedTeam: (label: string): string => `${label} signed your team's member list. After you remove it, open Team on a computer of yours and sign the list again; it may ask for a code that a member reads to you. Until then, your team may not be able to approve for each other.`,
  removeSelfEffect: 'This phone can no longer sign in, read requests or decide. The app then clears its data on this phone.',
  removeListAfter: SP.admitListTitle, // shared (approval-card pairing-texts): "Your devices after this:"
  removeButton: 'Remove with your screen lock', // (DEC-85 "... with your touch"; 2027-01-01 "screen lock": true on Face ID, fingerprint and PIN phones)
  /** UI review (DEC-88): the destructive button names what it removes. Replaces removeButton on the screen. */
  // Approved 2026-12-23: shown when, after this removal, ONE device that can confirm changes is left (read from this person's own verified chain).
  removeLastButOne: 'This leaves you one device that can confirm changes. If it is lost, you need your master code.',
  // Approved 2026-12-23: the button on that screen.
  removeAnyway: (_label: string, _self: boolean): string => 'Remove it anyway', // approved 2026-12-23
  removeButtonNamed: (label: string, self: boolean): string => (self ? 'Remove this phone with your screen lock' : `Remove ${label} with your screen lock`),
  touchWait: 'Waiting for your screen lock…', // (maintainer 2026-11-20: the only line while the system's check window comes)
  /** The dashboard passkey card's button on the phone (the shared card says "touch", untrue on a Face ID or PIN phone). */
  passkeyApprove: 'Approve with your screen lock',
  // A computer's change to a connector login, confirmed here (stage D3, mockup E1–E3; plan 7 phone path)
  changeRowType: 'Change', // (mockup E1)
  changeRemoveTitle: (name: string) => `Remove the login of "${name}"`, // (mockup E1; gateway changeSentence)
  changeReplaceTitle: (name: string) => `Replace the login of "${name}"`, // (gateway changeSentence)
  changeConfirmTitle: 'Confirm this change', // = T.confirmTitle (70)
  changeAskedBy: (computer: string) => `Asked by ${computer}.`, // (mockup E2)
  changeRemoveEffect: (name: string) => `Your AI can no longer use ${name}.`, // (mockup E2)
  changeReplaceEffect: 'Your AI then works with the new login.',
  changeFieldSecret: 'changes (the value is not shown)',
  changeScope: 'This confirms this one change only.', // = T.confirmScope (72)
  changeRunsOut: (left: string) => `Runs out in ${left}.`, // (mockup E2)
  changeConfirmButton: 'Confirm with your screen lock', // (DEC-85 "... with your touch"; 2027-01-01 "screen lock": true on Face ID, fingerprint and PIN phones)
  changeDeny: 'Do not allow', // (mockup E2)
  changeConfirming: 'Confirming…', // (approved mockup v6: after the touch)
  changeConfirmed: 'Confirmed', // (approved mockup v6: the gateway's result stamp)
  changeRecorded: 'Recorded', // (approved mockup v6: no ticket line)
  changeNext: (title: string) => `Next: ${title}`, // (approved mockup v6: during the 1.5 s auto-advance)
  changeNotAllowed: (computer: string, name: string) => `Not allowed. ${computer} keeps the current login of "${name}".`, // (mockup E3)
  changeExpired: 'This confirmation has run out. Make the change again.', // = T.confirmExpired (74)
  removeDone: (label: string): string => `${label} was removed.`,
  removeListNow: SP.admitDoneList, // shared (approval-card pairing-texts): "Your devices now:"
  removedSelf: 'This phone was removed from your account.',

  // ─── Replace the master code after joining (DEC-85, mockup D1–D5) ───────────
  rotateOfferTitle: 'Replace your master code',
  rotateOfferBody: (label: string): string => `Your master code was made on ${label}. Replace it now on this phone, so only the new code works.`,
  rotateNeedPaper: 'You need the paper with your old code.',
  rotateOfferJoined: 'Your master code was made on another of your devices. Replace it now on this phone, so only the new code works.', // (the join knows no label yet)
  rotateStart: 'Make a new code',
  rotateLater: 'Later',
  rotateTitle: 'Replace your master code',
  rotateOldScan: 'Scan the code on your master code paper.',
  rotateTypeInstead: 'Type it instead',
  rotateOldLabel: 'Old master code',
  rotateNewTitle: 'Your new master code',
  rotateNewPaper: 'Write it on paper. Do not take a screenshot or save it in a file on this phone.', // (DEC-85: paper only, no print)
  rotateNewAgain: 'New master code, typed again',
  rotateButton: 'Replace code with your screen lock', // (DEC-85 "... with your touch"; 2027-01-01 "screen lock": true on Face ID, fingerprint and PIN phones)
  rotateEmail: (to: string | null): string => (to ? `We sent an email to ${to}. Open the link in it on this phone.` : 'We sent an email to the address of your account. Open the link in it on this phone.'),
  rotateCompare: 'Check that the page from the email shows this number:',
  rotateWaiting: 'Waiting for the email link...',
  rotateDone: 'Done. Your new master code works. The old one does not.',
  rotateThrowAway: 'Throw away the paper with the old code.',
  rotateGoDevices: 'Go to your devices',

  // ─── Notices from the other devices (mockup F1–F3, plan 20.17) ────────────────
  noticeAdded: (label: string, when: string, by: string): string => `${label} was added to your account ${when} on ${by}. If this was not you, remove it.`,
  noticeRemoved: (label: string, by: string): string => `${label} was removed from your account on ${by}.`,
  noticeRotated: (by: string): string => `${by} replaced your master code. The old code no longer works. If you did not do this, someone else has the new code. Then do not approve anything until you know who replaced it.${TELL_ADMIN}`, // (no way back is offered here: see the review report, open product gap)
  noticeTouchId: (label: string, when: string): string => `Touch ID was turned on for ${label} ${when}, with your master code. If this was not you, someone has your master code: replace it.`,
  noticeByCode: 'your master code', // (who signed: the master code, not a device)

  // ─── Navigation ───────────────────────────────────────────────────────────────
  navRequests: 'Approvals', // the gateway's word (one UI for all devices)
  navMandates: 'Mandates', // the gateway's word
  navTickets: 'Tickets', // the gateway's word
  navDevices: 'Devices',
  // Mandates on the phone (stage D3; mockup A1–A6, B2, F2).
  giveRowKind: 'Mandate to give', // (mockup A1)
  giveTitle: (title: string) => `Give the mandate for ${title}`, // = S13 screen 1 title
  renewTitle: (title: string) => `Extend the mandate for ${title}`, // (DEC-90: a renewal on the phone)
  giveFrom: (device: string, when: string) => `Prepared on ${device}, ${when}.`,
  giveRead: 'This is what you sign with your screen lock. Read it first.',
  giveMay: 'What your AI may do', // = S13
  giveLimits: 'Limits', // = S13
  giveScope: 'Scope', // = S13
  giveHowLong: 'How long', // = S13
  giveLasts: 'From when you sign, for', // = S13
  giveApprovals: 'Approvals', // = S13
  giveAboveCap: (n: number) => `Above the limit, ${n} of these people must approve first:`,
  giveCheckCode: 'Check identity code', // (UI review, DEC-88)
  giveWhy: 'Why you give it (your words)', // = S13
  giveFromRules: (area: string) => `From the rules of ${area}.`, // (UI review, DEC-88)
  giveAnyDevice: 'You can do this on any of your devices. The mandate then holds for all of them.', // = S13
  giveReject: 'Reject', // = the gateway card's word
  giveAskChanges: 'Ask for changes', // = the gateway card's word
  giveButton: 'Give this mandate with your screen lock', // (DEC-85)
  changeButton: 'Change with your screen lock', // (mockup B1, DEC-85)
  changeRowKind: 'Change to give',
  giveSigning: 'Signing…', // = the gateway's working word
  giveSigned: 'Signed', // = the gateway's stamp word
  giveReceivedBy: (device: string) => `${device} received it. Your AI can use it now.`, // (mockup A5)
  giveNotReceivedWord: 'Signed',
  giveNotReceived: (device: string) => `${device} has not received it yet, so your AI cannot use it.`, // (mockup A4, UI review)
  giveNotReceivedHint: (device: string) => `If it does not arrive, open the gateway page on ${device}.`,
  giveRefusedAs: 'suveren.ai did not accept the mandate. Try again.', // = S13
  endTitle: 'End a mandate', // = S13 screen 4
  endStops: 'Your AI stops using it at once.', // = S13
  endFinal: 'This cannot be undone. To work again, you give a new mandate.', // = S13
  endNoTouch: 'You do not need your screen lock to end a mandate.', // (mockup B2)
  endKeep: 'Keep it', // = S13
  endButton: (title: string) => `End the mandate for ${title}`, // = S13.endButtonNamed
  endDone: (title: string) => `The mandate for ${title} has ended.`,
  mineTitle: 'Your mandates',
  mineEnd: 'End',
  mineActiveUntil: (when: string) => `Active until ${when}`,
  noticeGiven: (title: string, by: string) => `The mandate for ${title} was given on ${by}.`, // (mockup F2)
  noticeEnded: (title: string, by: string) => `The mandate for ${title} was ended on ${by}.`, // (mockup F2)
} as const);

/**
 * Why a request shows no buttons (card-checks.ts). One sentence each, written for a person who knows nothing of keys or
 * fingerprints: what is wrong in their words, that nothing was decided, and what to do.
 */
const BLOCKED: Record<string, string> = liveTexts({
  not_pending: 'This request was already decided, or it ran out.',
  content_not_here: 'This phone cannot open this request yet. Another of your devices will pass on the key it needs. Try again in a little while.', // (= S8.notYetOpenable, shorter)
  content_unreadable: 'This phone cannot open this request. Decide it on another of your devices.',
  content_mismatch: 'What this phone reads in this request is not what suveren.ai says your AI asked. Do not approve it.' + TELL_ADMIN, // (the fingerprint differs)
  context_missing: 'The details that belong to this request did not arrive. Decide it on your computer.',
  context_unreadable: 'The details that belong to this request could not be opened. Decide it on your computer.',
  context_mismatch: 'The details suveren.ai holds for this request do not match what your AI asked. Do not approve it.' + TELL_ADMIN, // (the execution context differs)
  crypto_unavailable: 'This browser cannot run the checks this app needs, so you cannot decide requests here. Nothing was decided. Decide this one on your computer.', // (no WebCrypto in this browser)
  mandate_unavailable: 'The mandate behind this request could not be found. Try again, or decide on your computer.',
  mandate_invalid: 'The mandate behind this request cannot be read. Decide it on your computer.',
  mandate_signature: 'The mandate behind this request has no valid signature from suveren.ai. Do not approve it.' + TELL_ADMIN,
  mandate_expired: 'The mandate behind this request has run out. Nothing can be approved under it.',
  mandate_ended: 'The mandate behind this request was ended. Nothing can be approved under it.',
  profile_unavailable: 'The rules that this mandate refers to could not be found. Try again later.',
  profile_mismatch: 'The rules that suveren.ai gave for this mandate are not the ones it was made under. Do not approve it.' + TELL_ADMIN,
  not_an_approver: 'You are not one of the people who may approve this request. Nothing was decided.',
  owner_chain_unavailable: 'Cannot check who made this request right now. Nothing was decided. Try again soon.',
  owner_chain_invalid: 'Who made this request could not be confirmed. Do not approve it.' + TELL_ADMIN,
  owner_chain_changed: 'Something about this person\'s devices changed in a way that cannot be right. Do not approve it.' + TELL_ADMIN,
  team_unavailable: 'Your team\'s list of members is not available. Nothing was decided. Ask your team\'s administrator.',
  team_list_invalid: 'Your team\'s list of members could not be verified. Do not approve this request. Tell your team\'s administrator.',
  team_list_changed: 'Your team\'s list of members changed in a way this phone does not accept. Do not approve this request. Tell your team\'s administrator.',
  team_anchor_missing: 'Your computer has not yet confirmed who runs your team. Do that on your computer first. Nothing was decided.',
  you_not_in_team: 'Your team\'s list does not include you. Nothing was decided. Ask your team\'s administrator.',
  owner_not_in_team: 'The person who made this request is not on your team\'s list. Do not approve it. Tell your team\'s administrator.',
  // No device of the owner signed the mandate: the card and its buttons are hidden (card-checks HIDE). The owner gives it again on
  // the computer (the gateway page's held card offers "Give again"); only the owner can (heldOnlyOwner). 2027-01-01.
  mandate_not_granted: 'None of your devices signed this mandate, so nothing can be approved or run under it. Give it again on your computer if you want your AI to use it.', // (no owner grant verifies)
  colleague_mandate_not_granted: 'This mandate was not signed on any device of the person who made this request, so nothing can be approved under it. Only they can give it again. Ask them.', // (a colleague's request: the owner's grant does not verify; recheck R5 F5, text round addendum 2)
  action_type_missing: 'This request does not say what kind of action it is, so it cannot be checked here. Decide it on your computer.',
  action_type_unknown: 'This request names a kind of action that its rules do not know. Do not approve it.' + TELL_ADMIN,
  session_ended: 'The app locked itself. Open it again with your screen lock.',
  reads_failed: 'This request could not be checked right now. Nothing was decided. Try again.',
  proposal_invalid: 'This request could not be read. Nothing was decided.',
});

export function blockedText(reason: string): string {
  return Object.prototype.hasOwnProperty.call(BLOCKED, reason) ? BLOCKED[reason] : BLOCKED.reads_failed;
}

/** Every reason with a text of its own. */
export const BLOCKED_REASONS: readonly string[] = Object.keys(BLOCKED);

/** The sentence for a code. Total: a code nobody knows gets the generic text, never the code itself and never the server's message. */
const ERRORS: Record<string, string> = liveTexts({
  ...SHARED_ERRORS, // the pairing sentences both apps say in the same words
  generic: 'This did not work. Nothing was changed. Try again.', // (= T.generic 103)
  // The phone's passkey
  cancelled: 'Cancelled. Nothing changed.', // = T.confirmCancelled (81)
  check_failed: 'The screen lock check did not work this time. Nothing changed. Try again.', // (T.confirmTouchFailed 82 names Touch ID)
  no_user_verification: 'This phone did not ask for your screen lock. Turn on a screen lock for this phone, then try again.',
  unsupported: 'This phone cannot make the passkey this app needs.',
  // suveren.ai
  as_unreachable: 'Cannot reach suveren.ai. Check your internet connection and try again.', // = T.asUnreachable (92)
  as_busy: 'The server is busy. Try again in a minute.',
  as_unverified: 'The server that answered is not the suveren.ai this app expects. Nothing was sent. Do not go on.' + TELL_ADMIN, // (T.asWrongServer 93)
  as_key_mismatch: 'The server that answered is not the suveren.ai this app expects. Nothing was sent. Do not go on.' + TELL_ADMIN, // (T.asWrongServer 93)
  aud_mismatch: 'The server that answered is not the suveren.ai this app expects. Nothing was sent. Do not go on.' + TELL_ADMIN, // (T.asWrongServer 93)
  as_answer_invalid: 'suveren.ai had a problem. Nothing changed. Try again later.', // = T.asProblem (94)
  as_error: 'suveren.ai had a problem. Nothing changed. Try again later.', // = T.asProblem (94)
  rate_limited: 'Too many tries. Wait a few minutes, then try again.', // (T 87)
  signin_refused: 'suveren.ai did not let this phone in. You can try again.' + TELL_ADMIN, // = T.signinRefused (98)
  session_ended: 'The app locked itself. Open it again with your screen lock.',
  // The chain
  chain_invalid: 'Your list of devices could not be checked. Nothing was saved.' + TELL_ADMIN, // (T.chainMismatch 95)
  chain_rollback: 'The list of your devices from the server does not match what this phone remembers. This phone did not accept the list. Do not approve anything on this phone.' + TELL_ADMIN, // (setting up again would accept the list this phone refused: not offered) // (T.chainMismatch 95)
  chain_fork: 'The list of your devices from the server does not match what this phone remembers. This phone did not accept the list. Do not approve anything on this phone.' + TELL_ADMIN, // (setting up again would accept the list this phone refused: not offered) // (T.chainMismatch 95)
  head_mismatch: 'suveren.ai answered with a list of devices that does not fit. Nothing was saved. Try again later.' + TELL_ADMIN, // (T.connectWrongList 69)
  device_removed: 'This phone was removed from your account on another device.', // (T.deviceRemoved 96)
  not_paired: 'This phone is not set up yet.',
  keys_missing: 'This phone no longer has its keys. Add this phone to your account again.',
  already_paired: 'This phone is already set up. Remove it from your account first to set it up again.', // (plan 4.3 rules)
  store_failed: 'suveren.ai has your account, but this phone could not keep it. Use your master code to add this phone again.',
  // Names
  // Enrolment code and genesis (suveren-as codes, lower-cased)
  enrolment_code_invalid: 'The code does not work. Go back to suveren.ai and get a new one.', // = T.connectCodeBad (68)
  enrolment_code_used: 'This code was already used. Go back to suveren.ai and get a new one.',
  enrolment_code_expired: 'This code has run out. Go back to suveren.ai and get a new one.',
  enrolment_key_mismatch: 'This code belongs to another device. Go back to suveren.ai and get a new one.',
  chain_exists: 'This account already has devices. Add this phone from one of them instead.',
  root_key_taken: 'This master code is already in use. Start again.', // = the gateway page's root_key_taken (device-texts.ts)
  passkey_required: 'suveren.ai did not accept the passkey of this phone. Nothing changed. Try again later.',
  account_suspended: 'This account is suspended. Nothing was changed.' + OWN_SERVER_ADMIN, // (a team admin cannot lift it; on an own server its administrator can)
  // QR codes and pairing
  qr_invalid: 'This is not a code from Suveren. Nothing changed.',
  qr_wrong_kind: 'This code is for another step. Nothing changed.',
  qr_other_server: 'This code is for another suveren.ai than this app uses. Nothing changed.',
  qr_not_open: SHARED_ERRORS.mailbox_missing, // shared (approval-card pairing-texts)
  admitter_cannot_grant: 'The device that shows this code cannot add devices. Use another device.',
  cannot_grant: 'This phone cannot add devices.',
  check_cancelled: 'Cancelled. Nothing was added.',
  // A decision (decide.ts): the Authority Server's codes, lower-cased. None of them tells the person a code or the server's words.
  not_pending: 'This request was already decided, or it ran out. Nothing changed.',
  content_changed: 'This request changed while you looked at it. Nothing was decided. Open it again.',
  content_mismatch: 'What suveren.ai holds for this request is not what you saw. Nothing was decided. Do not try to approve it again.' + TELL_ADMIN,
  device_decision_required: 'suveren.ai needs this phone\'s signature on the decision, and it was missing. Nothing was decided. Try again later.',
  device_mismatch: 'suveren.ai did not accept this phone for this decision. Nothing was decided. Try again later.',
  not_active: 'This phone is no longer one of your devices. Nothing was decided.',
  wrong_root: 'This phone does not belong to the account that owns this request. Nothing was decided.',
  bad_signature: 'suveren.ai did not accept this phone\'s signature. Nothing was decided. Try again later.',
  fork: 'Your list of devices does not match what suveren.ai holds. Nothing was decided.' + TELL_ADMIN,
  chain_ahead: 'Your list of devices changed meanwhile. Nothing was decided. Open the app again and try again.',
  proposal_mismatch: 'suveren.ai did not find this request the way this phone checked it. Nothing was decided. Open it again.',
  action_type_unknown: 'suveren.ai does not know the kind of action in this request. Nothing was decided. Decide it on your computer.',
  decision_nonce_reused: 'This decision was already sent once. Nothing changed. Open the request again.',
  device_decision_exists: 'You already decided this request. Nothing changed.',
  proposal_already_decided: 'This request was already decided. Nothing changed.',
  mandate_revoked: 'The mandate behind this request was ended. Nothing can be approved under it.',
  mandate_expired: 'The mandate behind this request has run out. Nothing can be approved under it.',
  check_required: 'Your screen lock is needed first. Nothing was decided. Try again.',
  // Notifications (push.ts; suveren-as codes lower-cased)
  push_unsupported: 'This phone cannot show notifications from this app.',
  push_denied: 'This phone blocks notifications for Suveren. Allow them in the phone\'s settings, then try again.',
  push_dismissed: 'Notifications stay off. You can turn them on here at any time.',
  push_subscribe_failed: 'The phone did not set up notifications. Nothing changed. Try again.',
  push_not_configured: 'suveren.ai does not send notifications yet. Open the app now and then to see what waits.',
  push_endpoint_not_allowed: 'suveren.ai could not turn on notifications for this phone. Open the app now and then to see what waits for you.',
  // Removing a device (stage D3)
  last_granting_self: 'This phone is the only one of your devices that can confirm changes. Nothing changed. Add a device that can, then remove this phone.', // (mockup C3)
  last_granting: 'Then none of your devices could confirm changes. Add a device that can first. Nothing changed.',
  no_granting_device: 'Then none of your devices could confirm changes. Add a device that can first. Nothing changed.', // (the AS code NO_GRANTING_DEVICE)
  bad_target: 'This device is no longer in your list. Nothing changed.', // (BAD_TARGET)
  recovery_code_invalid: 'This is not a master code. Check each character and try again.',
  recovery_code_wrong: 'This is not the master code of your account. Nothing changed.',
  new_code_mismatch: 'What you typed is not the new code. Look at it again.',
  handoff_expired: 'The email link ran out. Nothing changed. Start again.',
  handoff_used: 'This email link was already used. Nothing changed. Start again.',
  mail_failed: 'The email could not be sent. Nothing changed. Try again.',
  no_chain: 'suveren.ai did not accept the old code. Nothing changed. Check the code and try again.', // (NO_CHAIN: the same answer for every failure before the root signature)
  bad_op: 'suveren.ai did not accept this change. Nothing changed. Try again later.',
  rotate_chain_moved: 'Your list of devices changed meanwhile. Nothing changed. Start again.',
  list_not_refreshed: 'The list could not be refreshed. Look at it again in a moment.',
  remove_chain_moved: 'Your list of devices changed meanwhile. Nothing was removed. Look at the list again.',
  // Confirming a computer's change (stage D3)
  change_answered: 'This change was already answered on another of your devices. Nothing changed here.',
  // Giving a mandate on the phone (stage D3, mockup A2–A6)
  give_renewal_is_a_change: 'This extension would change more than the end date. Nothing was signed. Extend it again on your computer.', // (DEC-90)
  give_expired: 'This mandate was waiting too long and has run out. Nothing was signed. Prepare it again on your computer.', // (mockup A6)
  grant_version_refused: 'suveren.ai did not accept this version of the mandate. It may have been given or changed on another device meanwhile. Nothing was signed. Prepare it again on your computer.', // (mockup A6; 2027-01-01: true for every cause of GRANT_VERSION_REFUSED, not only a newer version)
  mandate_expired_grant: 'This mandate was waiting too long and has run out. Nothing was signed. Prepare it again on your computer.',
  check_required_grant: 'Your screen lock is needed to give a mandate. Nothing was signed. Try again.',
  end_failed: 'suveren.ai did not accept ending the mandate. It still runs. Try again.',
});

export function errorText(code: string | undefined): string {
  const key = (code ?? '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(ERRORS, key) ? ERRORS[key] : ERRORS.generic;
}

/** Every code with a text of its own (so a test can list them, and the hand-over can). */
export const ERROR_CODES: readonly string[] = Object.keys(ERRORS);

/** The scan failures, as sentences. */
export function scanFailureText(code: 'camera_refused' | 'camera_unavailable' | 'timeout'): string {
  return code === 'camera_refused' ? P.scanCameraRefused : code === 'timeout' ? P.scanTimeout : P.scanCameraUnavailable;
}
