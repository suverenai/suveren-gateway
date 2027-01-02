/**
 * Step 13: every word the person reads on the mandate screens (held back, End, Change, identity codes at the join).
 * ONE module for every device: the gateway page and the later phone app import these same strings. The number in a
 * comment is the item in temp/device-keys-mockup/step13.html rev 2 (signed off), terms in terms.md (DEC-75/78/79).
 * A text the mockup has no sentence for was settled in the text round of 2027-01-01, with a neutral Fable check.
 *
 * Pure: no React, no network.
 */

import { TELL_ADMIN } from '../lib/tell-admin';
import { liveTexts } from '../lib/as-host';
import { onWindows } from '../lib/platform-words';

/**
 * On a Windows gateway (lib/platform-words.ts, set by the gateway page only; the phone app never sets it) the sentences that name
 * Touch ID name Windows Hello: there it stands in for typing the unlock password (owner decision 2026-11-30).
 */
const S13_WINDOWS = liveTexts({
  giveButton: 'Give this mandate with Windows Hello', // approved 2026-12-01
  /** The give button once the signed duration is known (owner decision 2026-12-30, verbatim pattern). */
  giveButtonFor: (duration: string): string => `Give for ${duration} with Windows Hello`, // approved 2026-12-30
  giveBusy: 'Waiting for Windows Hello...', // approved 2026-12-01
  giveTouchNote: 'Windows Hello asks you to confirm. It does not show the mandate ({area}); the details are on this page.', // approved 2026-12-01
  giveErrTouch: 'Windows Hello did not work this time. Nothing changed. Try again, or use your unlock password.', // approved 2026-12-01
  giveErrTouchNotStarted: 'Windows Hello did not start. Type your unlock password instead.', // approved 2026-12-30 (owner: "as you recommend")
  changeWhenTouch: 'When you confirm with Windows Hello, the new mandate starts and the old one ends.', // approved 2026-12-01
  changeButton: 'Change with Windows Hello', // approved 2026-12-01
  extendButton: 'Extend with Windows Hello', // approved 2026-12-01
  endNoTouch: 'You do not need Windows Hello to end a mandate.', // approved 2026-12-01
  joinAddButton: (member: string): string => `Add ${member} with Windows Hello`, // approved 2026-12-01
  joinAdminTouchNote: (member: string): string => `Windows Hello asks you to confirm that you add ${member}. Check the code first.`, // approved 2026-12-01
  joinMemberTrust: (admin: string): string => `Trust ${admin} with Windows Hello`, // approved 2026-12-01
  joinMemberTouchNote: 'Windows Hello asks you to confirm. Its window says: confirm your team\'s admin. Check the code first.', // approved 2026-12-23
  joinErrTouch: 'Windows Hello did not work this time. Nothing changed. Try again, or use your unlock password.', // approved 2026-12-01
  changesRemoveButton: (name: string): string => `Remove ${name} with Windows Hello`, // approved 2026-12-01
  changesNewIdentityButton: (name: string): string => `Confirm ${name}'s new identity with Windows Hello`, // approved 2026-12-01
  changesResignButton: 'Sign the list again with Windows Hello', // approved 2026-12-01
  changesHandoverIntro: 'Choose who becomes the admin. You and they both confirm on your own devices. Your members do not need to do anything.', // approved 2026-12-01
  changesHandoverSignOld: 'Hand over with Windows Hello', // approved 2026-12-01
  changesHandoverBuild: 'Take over with Windows Hello', // approved 2026-12-01
  listStartButton: 'Sign the team list with Windows Hello', // approved 2026-12-22
  changesRemoveNoneButton: 'Remove a colleague with Windows Hello', // approved 2026-12-28 (no colleague chosen yet)
  listStartTouchNote: 'Windows Hello asks you to confirm. Its window says: start the member list of your team.', // approved 2026-12-23: the Windows helper shows its reason as it is (reason.go reasonStartList); change together
});

const S13_BASE = liveTexts({
  // Screen 1: give a mandate (step 13; today's review step, changed in place: DEC-80)
  giveButton: 'Give this mandate with Touch ID', // 211
  /** The give button once the signed duration is known: `duration` is givenDuration(ttl_seconds) (owner decision 2026-12-30, verbatim pattern). */
  giveButtonFor: (duration: string): string => `Give for ${duration} with Touch ID`, // approved 2026-12-30
  /** while the touch is asked for. */
  giveBusy: 'Waiting for your touch...',
  /** after the touch, while the give runs (never a silent wait). */
  giveWorkingSigning: 'Signing…',
  giveWorkingSending: 'Sending to suveren.ai…',
  giveWorkingDelivering: 'Getting it ready on this computer…',
  /** the gateway's result stamp after a give with Touch ID. */
  giveSigned: 'Signed',
  giveRecorded: 'Recorded',
  giveResultClose: 'Close',
  giveCardButton: 'Give this mandate', // the AI-proposal card's "Sign mandate" only until the gateway knows how this computer gives it
  giveCardButtonFor: (duration: string): string => `Give for ${duration}`, // approved 2026-12-30 (pattern)
  /** The card's give button where this computer gives with Touch ID is `giveButton`; where it gives on the phone, this (maintainer 2026-11-22). */
  giveCardPhoneButton: 'Give this mandate on your phone',
  giveCardPhoneButtonFor: (duration: string): string => `Give for ${duration} on your phone`, // approved 2026-12-30 (pattern)
  giveCardApprove: 'Approve', // the card's "Approve and sign"
  giveTouchNote: 'Your device asks for your touch. It names only the area ({area}). The details are on this page.', // 212 (device, not Mac)
  giveHowLong: 'How long', // 206
  giveUntil: (duration: string, end: string): string => `${duration} (until ${end})`, // 206
  giveApproversAbove: (cap: string, n: number): string => `Above ${cap}, ${n} of these people must approve first:`, // 208
  /** The header for a cap that counts over time (`several` false) or several caps, labelled (text round 2027-01-01, Fable check). */
  giveApproversOver: (caps: string, n: number, several: boolean): string => `When an action goes over ${several ? 'a cap' : 'the cap'} (${caps}), ${n} of these people must approve it first:`,
  /** A limit of the mandate above a team cap nobody can approve past: the server refuses the give; the button is off (2027-01-01). */
  // A limit of the mandate above a team cap nobody can approve past (the Authority Server refuses the give). `allowed`: for a
  // choice (enum) cap, the choices at or below it, in the profile's order; absent for a number. `hiddenStep`: the limit is not
  // listed on this page (only test-data tools use it) and the wizard's step with this number lowers it to the cap itself.
  giveLimitAboveHardCap: (label: string, value: string, cap: string, o: { allowed?: readonly string[]; hiddenStep?: number } = {}): string => {
    if (o.hiddenStep !== undefined) return `${label} is ${value}. Your team allows at most ${cap}, and nobody can approve more. This limit is not on this page because only test-data tools use it. Open step ${o.hiddenStep}, which sets it to ${cap}. Then give this mandate.`;
    if (o.allowed) return `${label} is ${value}. Your team allows at most ${cap}, and nobody can approve more. Set ${label} to ${o.allowed.join(' or ')} to give this mandate.`;
    return `${label} is ${value}, above your team's cap of ${cap}. Nobody can approve more than that cap. Lower ${label} to ${cap} or less to give this mandate.`;
  },
  /** No caps, and the person giving is the only approver: nothing needs approval and there is nobody else to list (2027-01-01). */
  giveApproversNoneOther: 'Your team set no caps, so no action needs anyone else\'s approval.', // (true under Review too: the giver still approves their own)
  giveApproversAll: (_n: number): string => "Your team set no caps, so no action needs these people's approval. They can read your intent:", // team without caps: approvers gate nothing (text round 2027-01-01)
  giveWithinCaps: (cap: string): string => `Up to ${cap} your AI acts alone.`, // 207
  giveApproverConfirmed: (admin: string): string => `confirmed by ${admin}`, // 330
  giveApproverUnconfirmed: 'not confirmed by your admin yet', // 330
  giveYou: 'You', // 245
  giveYouNote: 'Someone else must approve your AI\'s actions above this limit.', // 245
  giveUnconfirmedReason: (name: string, admin: string): string => `${name} is not confirmed by your admin yet. They cannot approve until ${admin} confirms them.`, // 214
  giveUnconfirmedStep: (admin: string): string => `Ask ${admin} to confirm them.`, // 215
  /** shown until the check can read confirmations before the touch (DEC-73 member list). */
  giveApproversChecked: 'Checking who can approve…', // shown only until the gateway has answered
  giveDone: (area: string, end: string): string => `Done. The mandate for ${area} is active until ${end}.`, // 217
  giveErrCap: 'A limit is higher than your team allows. Nothing changed. Lower it and try again.', // 218
  giveErrApprovers: 'suveren.ai did not say who may approve for this team. Nothing changed. Try again.', // 219
  giveErrNoChain: 'An approver has not finished setting up Suveren yet. Nothing changed. Ask them to finish it.', // 220
  giveErrNoChainNamed: (names: string[]): string => `${names.length === 1 ? `${names[0]} has` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} have`} not finished setting up Suveren yet. Nothing changed. Ask them to finish it.`, // names the approvers
  giveErrNoCheckKey: 'This computer cannot give mandates yet. Nothing changed. Set it up under Settings, "This computer".',
  giveNoCheckKeyOpen: 'Open Settings',
  giveErrCancelled: 'Cancelled. Nothing changed.', // 221
  giveErrTouch: 'Touch ID did not work this time. Nothing changed. Try again.', // 222
  /** No prompt was shown: the helper could not be used (lib/touch-start.ts). A Mac's Touch ID check key has no password to fall back on. */
  giveErrTouchNotStarted: 'Touch ID did not start. Nothing changed. Try again.', // approved 2026-12-30 (owner: "as you recommend"), give wording
  giveErrChanged: 'This mandate changed after you opened it. Nothing was given. Look at it again.',
  giveErrNotAccepted: 'suveren.ai did not accept the mandate. Try again.', // 223
  giveErrApproverNotInList: 'One of the approvers is not on the member list. Nothing changed. Ask your admin to add them (Team page) or to choose other approvers.', // approved (owner, 2026-12-23)
  /** The team has no member list at all (not "could not be checked"): the admin starts it. */
  giveErrTeamListMissing: 'No colleague can approve yet: your team has no member list. Nothing changed. Ask your admin to start it on the Team page.', // approved 2026-12-22
  giveErrTeamListUnavailable: "Your team's member list could not be checked. Nothing changed. Open Team on this computer: if it shows a step, do it. If not, try again later." + TELL_ADMIN,
  giveErrNotDelivered: 'The mandate could not reach the gateway, so it was ended again. Give it again.', // 224
  giveAnyDevice: 'You can do this on any of your devices. The mandate then holds for all of them.', // 225
  // "Give on your phone" on a computer without Touch ID (DEC-90, mockup phone-d3-live.html v7, Gateway view).
  givePhoneOffer: 'This computer cannot give mandates. Give this one on your phone instead. It shows you the same mandate.',
  givePhoneButton: 'Give this mandate on your phone', // maintainer 2026-11-22 (was "Give on your phone")
  givePhoneButtonFor: (duration: string): string => `Give for ${duration} on your phone`, // approved 2026-12-30 (pattern)
  /** The phone holds an earlier version than the one on this page (owner's order 2027-01-01: never sign something else without being told). */
  givePhoneHoldsOther: 'Your phone still shows an earlier version of this mandate. It differs from this one. Reject it there first. Then you can send this one.',
  givePhoneKeepsChange: 'An earlier change of this mandate was already sent to your phone. Another one cannot be sent there until that one runs out, at most 7 days after it was sent.',
  giveErrGivenAlready: 'You already gave this mandate on your phone. Nothing more was given.',
  giveErrPhoneUnchecked: 'The gateway could not check whether your phone has given this mandate already. Nothing was given. Try again.',
  givePhoneStoppedKept: 'This page stopped waiting. Nothing was given. Your phone still shows the request, and you can give it there.',
  givePhoneWaiting: 'Waiting for your phone… Open Suveren on your phone and give it there.',
  givePhoneWaitingNote: 'Nothing is given until you confirm it on your phone with your screen lock. You can close this page and give it on your phone later.', // approved 2026-12-01; 2027-01-01 "screen lock" (a "touch" is untrue on Face ID and PIN phones)
  givePhoneStop: 'Stop waiting',
  givePhoneGiven: 'Signed', // the gateway's result stamp
  givePhoneGivenOn: 'Given on your phone',
  givePhoneStopped: 'Stopped. Nothing was given. The request on your phone runs out by itself.',
  givePhoneAgain: 'Give on your phone again',
  givePhoneMismatch: 'The answer from your phone does not match what is shown here. Nothing was given.',
  givePhoneClose: 'Close',
  givePhoneCancel: 'Cancel',

  // Screen 3: a mandate held back (approved On-hold mockup v2, maintainer 2026-11-24; new texts settled 2027-01-01)
  heldTitle: 'On hold: Your AI cannot use these yet', // 250
  heldTitlePhone: 'On hold', // (mockup v2, phone)
  heldName: (profile: string, owner: string): string => `${profile}, from ${owner}`, // 251
  heldOwnerYou: 'you', // 251
  heldNotReceived: 'This device has not received this mandate yet. Your AI cannot use it until it does.', // 252
  heldCheckAgain: 'Check again', // 253
  heldOnHold: 'This mandate is on hold. Your AI cannot use it until it is given again.', // maintainer 2026-11-24 (B): any reason that is not a known, specific one
  heldAlarm: (owner: string): string => `✕ This mandate does not match what ${owner} confirmed.`, // (mockup v2, case 3)
  heldAlarmPersonal: 'Your AI cannot use it. If you did not change it yourself, end it.', // (mockup v2, case 3, Personal workspace)
  heldAlarmTeam: 'Your AI cannot use it. If you did not change it yourself, end it and tell your admin.', // (mockup v2, case 3, team)
  heldAlarmColleague: (owner: string): string => `Your AI cannot use it. Only ${owner} can give it again. Tell them, and tell your admin.`, // (mockup v2: "Tell her" made neutral)
  heldRulesChanged: (area: string): string => `The rules for ${area} changed after you gave this. Give it again under the new rules so your AI can use it.`, // (mockup v2, case 4)
  heldRulesChangedColleague: (area: string, owner: string): string => `The rules for ${area} changed after ${owner} gave this. Your AI cannot use it.`,
  heldTouchMissing: 'None of your devices signed this mandate, so nothing can run under it. Give it again if you want your AI to use it.', // (no End here: ending needs a grant of this chain, mandate-grants revoke; review 2027-01-01) // mockup v2, case 4 (text round 2027-01-01: true on every way of giving)
  heldTouchMissingColleague: (owner: string): string => `None of ${owner}'s devices signed this mandate. Your AI cannot use it.`,
  /** Given on a device that was removed since, by another device or by a recovery with the master code. Nobody revoked it. */
  heldDeviceRemoved: 'You gave this on a device that is no longer in your account. Your AI cannot use it until you give it again.',
  heldDeviceRemovedPhone: 'You gave this on a device that is no longer in your account. Your AI cannot use it until you give it again on your computer.',
  /** This computer never held it: what the card shows comes from the server, until the person gives it again. */
  heldListedBy: (server: string): string => `This card comes from the list of ${server}, not from this computer. Check every value before you give it again.`,
  heldOnlyOwner: (owner: string): string => `Only ${owner} can give it again.`, // (mockup v2 table: a colleague's mandate)
  heldGiveAgain: 'Give again', // (mockup v2; was "Give it again")
  heldGiveAgainPhone: 'Give again with your screen lock', // (mockup v2, phone; 2027-01-01 "screen lock": true on Face ID, fingerprint and PIN phones)
  heldEnd: 'End', // the End button's word, as on the mandate list
  /** A mandate this gateway keeps but does not use (the server no longer knows it): the person removes the kept copy (C4). */
  heldRemove: 'Remove from this computer', // approved (owner 2026-12-30, text round addendum 2, C4)
  heldWaitTitle: 'Waiting for someone else', // (mockup v2, case 1)
  heldWaitPill: 'Waiting', // (mockup v2, case 1)
  heldWaitConfirm: (admin: string, owner: string): string => `Waiting for ${admin} to confirm ${owner}. Your AI cannot use this mandate until then.`, // (mockup v2 table)
  heldNotReceivedPhone: (device: string): string => `${device} has not received this yet, so your AI cannot use it. Is ${device} switched off or asleep?`, // (mockup v2, case 2)
  heldGivenAgo: (minutes: number): string => `Given ${minutes} minutes ago.`, // (mockup v2, case 2)
  /** the mockup names no admin when the gateway does not know one; the step is then said without a name. */
  heldAdminUnknown: 'your admin',
  heldSomeone: 'someone in your team', // a colleague whose name this gateway does not know

  // Screen 4: End a mandate
  endTitle: 'End a mandate', // 270
  endNames: (profile: string): string => `The mandate for ${profile}`, // 280
  endAtOnce: 'Your AI stops using it at once.', // 271
  endFinal: 'This cannot be undone. To work again, you give a new mandate.', // 272
  endNoTouch: 'You do not need Touch ID to end a mandate.', // 273
  endButton: 'End this mandate', // 274
  endKeep: 'Keep it', // 275
  /** (UI review, DEC-88): the destructive button names what ends. Replaces endButton on the screen. */
  endButtonNamed: (profile: string): string => `End the mandate for ${profile}`,
  endActiveUntil: 'Active until', // (row label of 4a)
  endDone: (profile: string): string => `Ended. Your AI can no longer act under the mandate for ${profile}.`, // 276
  endAlready: 'This mandate was already ended.', // 277
  endUnknown: 'This mandate could not be found. Nothing changed.', // 278
  endOffline: 'Cannot reach suveren.ai. Nothing changed. Check your internet connection and try again.', // 279
  /** Closes the result of End. */
  endClose: 'Close',
  /** Not in the mockup: the gateway refused for another reason (locked, device removed, bad request). */
  endOther: 'The mandate was not ended. Nothing changed. Try again.',

  // Screen 5: change a mandate
  changeTitle: (profile: string): string => `Change the mandate for ${profile}`, // 290
  changeOnlyListed: 'Only what changes is listed. Everything else stays as you gave it.', // 291
  changeOnlyOwner: 'Only you change this mandate. Approvers are not asked.', // 309
  changeLimits: 'Limits', // 292
  changeScope: 'Scope', // 292
  changeHowLong: 'How long', // 295
  changeUntil: 'Until', // 295
  changeWhy: 'Why', // 296
  changeStays: 'Stays the same', // 297
  changeWhenTouch: 'When you touch, the new mandate starts and the old one ends.', // 298
  /** The same sentence on a computer that gives with the unlock password (owner decision 2026-11-30). */
  changeWhenPassword: 'When you type your unlock password, the new mandate starts and the old one ends.', // approved 2026-11-30
  changeButton: 'Change with Touch ID', // 299
  changeCancel: 'Cancel', // 213
  changeFromAi: 'The AI wrote these words.', // amber marker of the why (open Q5 of the mockup)
  extendTitle: (profile: string): string => `Extend the mandate for ${profile}`, // 300
  extendNothingElse: 'Nothing else changes.', // 301
  extendButton: 'Extend with Touch ID', // 302
  changeDone: (profile: string): string => `Done. The mandate for ${profile} now says what you read. The old one ended.`, // 303
  changeChangedSince: 'The mandate or its area changed after this was proposed. Nothing was signed. Ask for the change again.', // 304
  changeNoChange: 'This changes nothing. Nothing to sign.', // 305
  changeNotYours: 'Only the person who gave this mandate can change it.', // 306
  changeNotActive: 'This mandate has ended already, so there is nothing to change.', // 307
  changeCancelled: 'Cancelled. Nothing changed.', // 308
  /** DRAFT: longer than the area allows (the gateway's own sentence is written for the AI). */
  changeTooLong: (max: string): string => `This mandate can last at most ${max}. Choose ${max} or less.`,
  /** DRAFT: the newer version of the area has a limit this mandate does not set (the gateway's own sentence is written for the AI). */
  changeValueNeeded: (fields: string): string => `The new version of this area needs a value for: ${fields}. Choose Edit and set it.`,
  /** DRAFT: the gateway did not answer, or not with a reason. Claims nothing about the mandate: a lost answer may follow a signature. */
  changeOther: 'The gateway did not confirm the change. Look at the mandate, then try again.',
  changeVersionMove: (from: string, to: string): string => `This also moves the area from version ${from} to ${to}.`, // 297
  // Step 13 rule: the difference list also covers approvers, team limits and the approval count (open Q15 of the mockup).
  // No sentence in the mockup (settled 2027-01-01):
  changeApprovals: 'Approvals',
  /** label of the commitment-mode line ("Your AI asks you before every action" -> "acts alone"). */
  changeMode: 'How your AI acts',
  changeApprovers: 'Who must approve',
  changeApprovalCount: 'How many must approve',
  changeTeamLimit: (label: string): string => `Team limit: ${label}`,
  tagMore: 'More', tagLess: 'Less', tagChanged: 'Changed', tagNew: 'New', tagRemoved: 'Removed', // 293, 294

  // Screen 2: identity codes at the join (option B, DEC-73 design 20.21.5: each side shows its own code and TYPES the other's).
  // Numbers are the mockup's (step13.html rev 2). Every code is named with its noun (terms.md row 32), so "Your code" became
  // "Your identity code". Where the typed variant needs a sentence the mockup has none for, it was settled in the text round of 2027-01-01.
  joinAdminTitle: (member: string, team: string): string => `Confirm ${member} to join ${team}`, // 310
  joinAdminIntro: (member: string): string => `${member} asked to join your team. Compare identity codes with them first. You do this once.`, // 311 (+ "identity")
  /** the name from the sign-up is not checked by anyone (design 20.21.5 step 1). */
  joinNameNotChecked: (member: string): string => `${member} typed this name at sign-up. Nobody has checked it.`,
  joinYourCode: 'Your identity code', // 312 (+ noun)
  joinTheirCode: (name: string): string => `${name}'s identity code`, // 313 (+ noun)
  /** Under "Your identity code", on both sides (admin and member, every variant): `other` is the other person, the colleague on the
   * admin's side, the admin on the member's side. One instruction for both (owner walk 2026-12-28, finding 2). */
  joinRead: (other: string): string => `Read it to ${other} in person or by phone. Never send it by email or chat, and never take it from your AI.`, // approved 2026-12-28
  /** label of the field. */
  joinAdminType: (member: string): string => `Type ${member}'s identity code`,
  /** label of the check button (239 "Check the code", with the noun). */
  joinCheck: 'Check the identity code',
  joinChecking: 'Checking...',
  /** the design's wrong-code text (20.21.5 step 2). */
  joinWrongAdmin: (member: string): string => `This is not ${member}'s identity code. Do not continue.`,
  joinWrongMember: "This is not the admin's identity code. Do not continue.",
  /** How many tries are left. */
  joinTriesLeft: (n: number): string => `${n} ${n === 1 ? 'try' : 'tries'} left.`,
  /** after three wrong codes, before 318 / 329. */
  joinTriesUsed: 'Three identity codes did not match.',
  /** after the right code, on the admin's side. */
  joinAdminMatched: (member: string): string => `The identity code is ${member}'s.`,
  /** design 20.21.5 step 4, the button is off. */
  joinAnchorWaiting: (member: string): string => `${member} has not compared your identity code yet.`,
  /** the member's anchor is there and verified. */
  joinAnchorThere: (member: string): string => `${member} compared your identity code.`,
  /** the member's anchor does not verify against their own device list. */
  joinAnchorInvalid: (member: string): string => `What ${member} signed does not match their devices. Do not add them. Ask them to try again.`,
  /** the admin's button (design: "Add Maria"); the touch follows. */
  joinAddButton: (member: string): string => `Add ${member} with Touch ID`,
  /** The same button on a computer that signs with the unlock password (no Touch ID, no Windows Hello). */
  joinAddPasswordButton: (member: string): string => `Add "${member}" with your unlock password`, // approved 2026-12-27
  /** names what the system window will say, as step 13 screen 1 does (212). */
  joinAdminPasswordNote: (member: string): string => `Type your unlock password to add ${member}. Check the code first.`, // approved 2026-11-30 (password computers)
  joinAdminTouchNote: (member: string): string => `Your device asks for your touch. It says you add ${member} and shows the code.`,
  joinMemberTitle: (admin: string): string => `Compare identity codes with ${admin}`, // 320 (+ "identity")
  joinMemberIntro: (team: string, admin: string): string => `You asked to join ${team}. ${admin} confirms it. Compare identity codes with them first. You do this once.`, // 321 (+ "identity")
  /** label of the field. */
  joinMemberType: (admin: string): string => `Type ${admin}'s identity code`,
  /** the button after the right code; the touch follows. */
  joinMemberTrust: (admin: string): string => `Trust ${admin} with Touch ID`,
  joinMemberTrustPassword: (admin: string): string => `Trust ${admin} with your unlock password`, // approved 2026-12-28 (password computers)
  /** names what the system window will say. */
  joinMemberPasswordNote: 'Type your unlock password to confirm your team\'s admin. Check the code first.', // approved 2026-12-23 (password computers)
  joinMemberTouchNote: 'Your device asks for your touch. Its window says it is trying to confirm your team\'s admin. Check the code first.', // approved 2026-12-23
  joinMemberMatched: (admin: string): string => `The identity code is ${admin}'s.`,
  joinWaiting: (admin: string): string => `Waiting for ${admin} to confirm.`, // 327
  joinAdminDone: (member: string): string => `${member} has joined. Your members now trust them because you confirmed them.`, // 317
  joinDifferResult: (member: string): string => `${member} is not added. Nothing changed. Do not go on until you know why the codes differ: suveren.ai may have shown one of you the wrong code.`, // 318
  joinMemberDone: (team: string, admin: string): string => `You have joined ${team}. You trust the members ${admin} confirmed.`, // 328
  joinMemberDifferResult: 'Nothing changed. Do not go on until you know why the codes differ. Tell whoever runs your team.', // 329
  joinBusyPassword: 'Signing...', // approved 2026-11-30 (password computers; the touch version is giveBusy)
  joinErrTouch: 'Touch ID did not work this time. Nothing changed. Try again.', // 222
  joinErrOffline: 'Cannot reach suveren.ai. Nothing changed. Check your internet connection and try again.', // 279
  /** the list moved while the admin looked (409 LIST_HEAD_MOVED). */
  joinErrMoved: "The team's list changed while you were adding. Nothing changed. Try again.",
  /** the gateway could not check the team's list. */
  joinErrTrust: "Your team's member list could not be checked. Nothing changed. Try again in a moment.", // approved 2026-12-01
  /** the person asking has no device keys (the request carries no identity). */
  joinErrNoChain: (member: string): string => `${member} has not finished setting up Suveren yet. Ask them to finish it.`,
  /** the check key of this device is missing or not named by the device list. */
  joinErrNoCheck: 'This device cannot confirm team changes yet. Nothing changed.',
  joinErrLocked: 'The gateway is locked. Unlock it and try again.',
  /** anything else. */
  joinErrOther: 'This did not work. Nothing changed. Try again.',
  /** the admin's list of requests on the Team page. */
  joinRequestsTitle: 'Requests to join',
  joinRequestsNone: 'No one is asking to join.',
  joinOpen: 'Compare identity codes', // the button on a request
  // Team approval S1 (all approved 2026-12-23): the admin starts the team's member list; people already in the team
  // are added to it one by one after the same identity-code comparison as a new member.
  listStartTitle: "Your team's member list", // approved 2026-12-28 (owner walk, finding 1, option A)
  listStartIntro: 'Only colleagues on this list can approve for any AI in your team. You sign it as admin, and every member\'s gateway checks it. Start it with only you on it, then add each colleague after you compare identity codes.', // approved 2026-12-28
  listStartButton: 'Sign the team list with Touch ID', // approved 2026-12-22
  // macOS puts "<program> is trying to" before the helper's reason (Reason.swift startList, check-object-rules.ts); change them together.
  listStartTouchNote: 'Your device asks for your touch. Its window says it is trying to start the member list of your team.',
  listStartPasswordNote: 'Type your unlock password to start the member list of your team.',
  listStartPasswordButton: 'Sign the team list with your unlock password', // approved 2026-12-23 (password computers)
  // P1 (approved 2026-12-23, option A): the admin needs a second device that can sign before the member list is started.
  listNeedDevice: "Before you start the member list, add a second device: your phone, or another computer. If you have only one and lose it, you can only sign for your team again with your master code and a code from a member.",
  // The member list EXISTS and only one device of the admin can sign (approved 2026-12-23).
  listOneDevice: 'Only one of your devices can sign for your team. If you lose it, you can only sign for your team again with your master code and a code from a member. Add a second device.',
  listNeedDeviceButton: 'Add a device', // approved 2026-12-23
  listErrSecondDevice: 'Add a second device first. Nothing changed.', // approved 2026-12-23
  listStartAs: (name: string): string => `The list will name you ${name}.`, // approved 2026-12-23: the name the list will carry for you, shown before you sign
  listErrNameChanged: 'Your name changed since you looked. Look at it again. Nothing changed.', // approved 2026-12-23
  listStartDone: 'The member list is started. Add your colleagues below, one by one.',
  listErrExists: 'The team already has a member list. Nothing changed.',
  listErrAsTooOld: 'The server that holds your team is too old for this step. Nothing changed. Ask whoever runs it to update it.', // approved 2026-12-23
  listErrRemoveFirst: 'Someone who left your team is still on the member list. Remove them first, then add this person. Nothing changed.', // approved 2026-12-23
  listErrNotAdmin: 'Only the admin of the team can do this. Nothing changed.',
  listExistingTitle: 'Colleagues not on the list yet',
  joinExistingTitle: (member: string): string => `Add ${member} to the member list`,
  joinExistingIntro: (member: string): string => `${member} is already in your team. To let them approve for your AI, compare identity codes with them first. You do this once.`,
  joinExistingDone: (member: string): string => `${member} is on the member list now and can approve for your AI.`,
  listMemberTitle: (admin: string): string => `Compare identity codes with ${admin}`,
  listMemberIntro: (team: string, admin: string): string => `${admin.charAt(0).toUpperCase()}${admin.slice(1)}, the admin of ${team}, started the team's member list. To be on it, compare identity codes with them first. You do this once.`,
  listMemberDone: (team: string): string => `You are on the member list of ${team}.`,
  colleaguesTitle: 'Members', // 331
  confirmedBy: (name: string): string => `confirmed by ${name}`, // 330
  confirmedByYou: 'confirmed by you', // 333
  colleaguesWhy: (admin: string): string => `You trust them because ${admin}, your admin, compared codes with each of them. You do not compare codes yourself.`, // 332

  // Changes of the team's list after the join (DEC-73 step 5, design 20.21.5, 20.21.3, 20.21.8). The mockup has no sentence for
  // them; settled in the text round of 2027-01-01. Never a gendered pronoun for a named person.
  /** title of the panel on the Team page. */
  changesTitle: 'Changes to your team',
  changesNone: 'Nothing to change.',
  changesChecking: 'Checking...',
  // someone left or was removed (admin)
  changesLeftIntro: (name: string): string => `${name} left the team. Your members still trust them until you sign a new list.`,
  changesRemovedIntro: (name: string): string => `${name} was removed from the team. Your members still trust them until you sign a new list.`,
  changesGoneIntro: (name: string): string => `${name} is no longer in the team. Your members still trust them until you sign a new list.`,
  changesRemoveButton: (name: string): string => `Remove ${name} with Touch ID`,
  /** The same button on a computer that signs with the unlock password (no Touch ID, no Windows Hello). */
  changesRemovePasswordButton: (name: string): string => `Remove "${name}" with your unlock password`, // approved 2026-12-27
  /** The Remove button while no colleague is chosen yet. */
  changesRemoveNoneButton: 'Remove a colleague with Touch ID', // approved 2026-12-28
  changesRemoveNonePasswordButton: 'Remove a colleague with your unlock password', // approved 2026-12-28 (password computers)
  changesRemoveDone: (name: string): string => `${name} is removed. Your members no longer trust them.`,
  // Team approval S2: the admin removes someone who is still in the team, and a member leaves by themselves. All approved (owner, 2026-12-23).
  changesRemoveTitle: 'Remove a colleague', // approved (owner, 2026-12-23)
  changesRemoveIntro: 'From now on they cannot approve actions for this team. Their own mandates in the team stop. This needs your confirmation.', // approved (owner, 2026-12-23)
  changesRemoveChoose: 'Colleague', // approved (owner, 2026-12-23)
  leaveErrAdmin: 'The team needs an admin. Hand it over to a colleague, then you can leave.', // approved (owner, 2026-12-23)
  changesErrNotMember: 'They are already off the list. Nothing changed.', // approved (owner, 2026-12-23)
  // a new identity of a member (admin): a new join
  changesNewIdentityIntro: (name: string): string => `${name} took a new identity. Compare identity codes with them again, as when they joined. Until you do, they are not trusted.`,
  /** which identity is replaced by which (the ends of the two identities), so the admin sees WHAT is confirmed. */
  changesNewIdentityFromTo: (oldTail: string, newTail: string | null): string => (newTail ? `Old identity ${oldTail}, new identity ${newTail}.` : `Old identity ${oldTail}.`),
  changesNewIdentityNotYet: (name: string): string => `${name} has not set up the new identity yet.`,
  changesNewIdentityType: (name: string): string => `Type ${name}'s new identity code`,
  changesNewIdentityAnchorWaiting: (name: string): string => `${name} has not compared your identity code yet.`,
  changesNewIdentityButton: (name: string): string => `Confirm ${name}'s new identity with Touch ID`,
  changesNewIdentityPasswordButton: (name: string): string => `Confirm ${name}'s new identity with your unlock password`, // approved 2026-12-28 (password computers)
  changesNewIdentityDone: (name: string): string => `${name}'s new identity is confirmed. The old one no longer counts.`,
  // re-sign (admin)
  changesResignIntro: 'You removed the device that signed your team list. Your members need the list signed again by a device you still have.',
  changesResignButton: 'Sign the list again with Touch ID',
  changesResignPasswordButton: 'Sign the list again with your unlock password', // approved 2026-12-28 (password computers)
  changesResignDone: 'The list is signed again.',
  // ── the list is signed again on a computer that cannot check it by itself (recovery with the master code, signing computer removed) ──
  repairTitle: 'Check your member list and sign it again',
  repairIntro: 'The device that signed this list is no longer in your account, so check the names before you sign it again.',
  repairYou: '(you)',
  repairSince: (date: string): string => `On the list since ${date}`,
  repairLeft: (name: string): string => `${name} left the team and is taken off.`,
  repairRemoved: (name: string): string => `${name} was removed from the team and is taken off.`,
  repairGone: (name: string): string => `${name} is no longer in the team and is taken off.`,
  repairAsk: 'Ask someone who is in your team today to read you the list code from their Team page, in person or by phone.',
  repairNoCodeTitle: 'They see no code?',
  repairNoCode: 'They update Suveren Gateway and open Team again, or you ask someone else. If nobody can read you a code, you cannot sign this list and need a new team.',
  repairType: 'List code',
  repairCheck: 'Check the list code',
  repairWrong: 'This code does not match. Check what you typed, or ask someone else for theirs.',
  repairMatched: 'The code matches.',
  repairClosed: 'Three list codes did not match. Nothing was signed. If you mistyped, restart Suveren Gateway and try again. If not, do not sign this list: you need a new team.',
  repairAlone: 'This list names only you. If your team has other members, do not sign it: this is the wrong list.',
  repairWrongName: 'Someone should not be on the list? Sign first, then remove them on this page.',
  repairErrChanged: 'The list changed since you looked. Nothing was signed. Check it again from the start.',
  repairErrCode: 'Check the list code first. Nothing was signed.',
  listCodeTitle: 'List code of your team',
  listCodeWhy: 'Your admin may ask you for this code after losing a device. Read it to them in person or by phone, never by email or chat. You do not need to do anything else.',
  listCodeWhyAdmin: 'Your members see the same code. After losing a device, you ask one of them for it.',
  againIntro: (admin: string): string => `This computer can no longer check that you confirmed ${admin}. Ask ${admin} to read you the identity code from their Devices page, in person or by phone, never by email or chat. Until then, approvals from your colleagues do not count here.`,
  againTitle: (admin: string): string => `Confirm ${admin} again`,
  againDone: 'Done. This computer accepts your team again.',
  // hand-over, both sides
  changesHandoverTitle: 'Hand the team over',
  changesHandoverIntro: 'Choose who becomes the admin. You and they both confirm on your own devices. Your members do not need to do anything.', // = the approved Windows sentence: true on every way of confirming
  changesHandoverChoose: 'New admin',
  changesHandoverStart: (name: string): string => `Ask ${name} to take over`,
  changesHandoverWaitingNew: 'Waiting for the new admin to confirm.',
  changesHandoverSignedOld: (name: string): string => `${name} confirmed. Confirm too, and ${name} becomes the admin.`,
  changesHandoverSignOld: 'Hand over with Touch ID',
  changesHandoverSignOldPassword: 'Hand over with your unlock password', // approved 2026-12-28 (password computers)
  changesHandoverIncoming: 'Your admin wants to hand the team over to you. You become the admin of the team.',
  changesHandoverBuild: 'Take over with Touch ID',
  changesHandoverBuildPassword: 'Take over with your unlock password', // approved 2026-12-28 (password computers)
  changesHandoverWaitingOld: 'Waiting for the old admin to confirm.',
  changesHandoverWithdraw: 'Cancel the hand-over',
  changesHandoverDone: 'The team has a new admin.',
  // the admin changed (member): compare again
  changesAdminChanged: 'Your team has a new admin. Compare identity codes with them so you trust them.',
  // the admin took a new identity (member)
  /** the admin took a new identity; a take-over is deferred (DEC-82), so the member is only told what must happen. */
  changesAdminGone: 'Your admin took a new identity and cannot sign for the team any more. The admin must set up the team again. Until then your team list does not change.',
  // refusals
  changesErrTrust: "Your team's member list could not be checked. Nothing changed. Try again in a moment.", // approved 2026-12-01
  changesErrNoReplacement: 'There is nothing to confirm for this person any more. Nothing changed.',
  changesErrNotCompared: 'Compare identity codes first. Nothing changed.',
  changesErrAnchor: 'This person has not compared your identity code yet. Nothing changed.',
  changesErrMismatch: 'What the new admin signed is not what you expected. Nothing was signed.',
} as const);

export const S13 = onWindows(S13_BASE, S13_WINDOWS as unknown as Partial<typeof S13_BASE>);

/** Never a gendered pronoun for a named person: "them", "their". */

/** Group a code of digits in fours for the eye: "73142208556109423375" -> "7314 2208 5561 0942 3375". */
export function groupCode(digits: string): string {
  return digits.replace(/\D/g, '').replace(/(\d{4})(?=\d)/g, '$1 ');
}
