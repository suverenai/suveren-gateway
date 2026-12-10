/**
 * Option B (owner decision 2026-12-10): "Create a team" turns the person's own Personal workspace into the team, in
 * place — their mandates stay. Shown ONLY when the Authority Server says so (`growsInPlace` on the create preview,
 * the earlier-rules answer); an Authority Server without it keeps today's texts.
 *
 * DRAFT — every text here waits for the owner's approval before merge. The options are in
 * HAP/temp/open-items-2026-12-10/grow-personal-design.md (ids G1–G11); the first option is used.
 */
const s = (n: number) => (n === 1 ? '' : 's');

export const GROW_TEXT = {
  // G1 DRAFT
  intro: 'Create a team from your workspace and your mandates stay. Join someone else\'s team and your mandates end (kept in your history).',
  // G2 DRAFT
  createLine: 'Your workspace becomes a team you run. Invite colleagues with a code.',
  // G3 DRAFT
  createKept: (n: number) =>
    `Your workspace becomes this team and you are its admin. Your ${n} mandate${s(n)} stay as you signed ${n === 1 ? 'it' : 'them'}. New mandates follow the team settings you set.`,
  // G4 DRAFT
  createColleagues: 'A colleague who joins does not see requests under these mandates.',
  // G5 DRAFT
  createSignAgain: (n: number) =>
    `${n} of them use${n === 1 ? 's' : ''} an older protocol version. Sign ${n === 1 ? 'it' : 'them'} again in the team so ${n === 1 ? 'its' : 'their'} limits are fixed.`,
  // G6 DRAFT
  createButton: 'Create team',
  // G7 DRAFT
  grownTitle: 'Mandates from before the team',
  grownBody: 'These were signed before your workspace became a team. They keep their terms. A colleague does not see their requests. End any you no longer want.',
  // G8 DRAFT
  handoverTitle: 'You are now the admin: check these mandates',
  handoverBody: 'They were signed before you took over and keep their terms. You can end any of them.',
  // G9 DRAFT (also shown to the mandate's owner on the Team page)
  signAgainTag: 'Sign again',
  signAgainLine: 'Older protocol version: it reads the team settings when it is used, so it may now need a team approver.',
  ownSignAgainTitle: 'Your mandates to sign again',
  // G10 DRAFT
  end: 'End',
  ending: 'Ending…',
  hide: 'Done, hide this',
  // G11 DRAFT
  soloText: 'Every mandate you create here is in your personal workspace. Create a team and your workspace becomes the team, mandates included. Join another team and your mandates end.',
  // A3 DRAFT — the revocation reason kept in the mandate's history
  endReason: 'Ended by the team admin after a review of earlier mandates',
} as const;
