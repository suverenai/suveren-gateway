/**
 * Option B (owner decision 2026-12-10): "Create a team" turns the person's own Personal workspace into the team, in
 * place — their mandates stay. Shown ONLY when the Authority Server says so (`growsInPlace` on the create preview,
 * the earlier-rules answer); an Authority Server without it keeps today's texts.
 *
 * Approved by the owner 2026-12-10 (ids G1–G11, A3 in HAP/temp/open-items-2026-12-10/grow-personal-design.md):
 * option (b) word for word, except G6 (a) and G10 "End mandate" / "I have checked them". Only the singular forms
 * ("1 mandate keeps") are adapted for a count of one.
 */
const one = (n: number) => n === 1;

export const GROW_TEXT = {
  // G1 (b)
  intro: 'Creating a team keeps your mandates. Joining another team ends them (kept in your history).',
  // G2 (b)
  createLine: 'Turn your workspace into a team and invite colleagues.',
  // G3 (b)
  createKept: (n: number) =>
    `Nothing ends. Your ${n} mandate${one(n) ? ' keeps' : 's keep'} working as signed. New mandates need team settings, which you set as admin.`,
  // G4 (b)
  createColleagues: 'Requests under your current mandates stay yours: colleagues do not see them.',
  // G5 (b)
  createSignAgain: (n: number) =>
    one(n)
      ? '1 mandate follows older rules. Sign it again so the team settings apply to it clearly.'
      : `${n} mandates follow older rules. Sign them again so the team settings apply to them clearly.`,
  // G6 (a)
  createButton: 'Create team',
  // G7 (b)
  grownTitle: 'Signed before the team',
  grownBody: 'They keep working as signed. Review them and end what you no longer need.',
  // G8 (b)
  handoverTitle: 'Mandates from before you were admin',
  handoverBody: 'Review each one. Ending one is final; it stays in history.',
  // G9 (b) — also shown to the mandate's owner on the Team page
  signAgainTag: 'Older rules',
  signAgainLine: 'Sign it again so its limits are fixed in the mandate.',
  // Not in the approved list: the title of a member's own list (G9's context). Owner to confirm.
  ownSignAgainTitle: 'Your mandates to sign again',
  // G10 (owner's choice)
  end: 'End mandate',
  // Not in the approved list: the button while ending, and the confirm dialog. Owner to confirm.
  ending: 'Ending…',
  endConfirm: 'End this mandate? This cannot be undone. It stays in the history.',
  hide: 'I have checked them',
  // G11 (b)
  soloText: 'You work alone here. Create a team to bring colleagues in (your mandates stay), or join one (your mandates end).',
  // A3 (b) — the revocation reason kept in the mandate's history
  endReason: "Ended in the admin's review",
} as const;
