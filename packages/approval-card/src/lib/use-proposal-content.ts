/**
 * PE1 (temp/briefs/pe1-encryption-brief.md) — decrypt a proposal's sealed
 * content (toolArgs) locally, for display and for computing the fingerprint
 * a decision sends back. A legacy (pre-encryption) row's plain `toolArgs`
 * passes straight through — this module has no opinion about which shape
 * a given proposal is in, every caller goes through it either way so that
 * never drifts again.
 *
 * `decryptProposalArgs` is a plain async function (not a hook) so decision
 * handlers (approve/reject/change-needed — mandate-ceremony-adjacent code,
 * not components) can compute the content_hash of what was JUST decrypted
 * without re-rendering anything. `useProposalContent` is the component-facing
 * wrapper, used for display (mockup §4: the card shows "end-to-end encrypted
 * · decrypted on this device", or "Encrypted for another device" with no
 * decision buttons when this device has no key wrap for it).
 */
import { useEffect, useState } from 'react';
import type { Proposal } from '../types';
import { hostData, type SealedWire } from '../host';
import { computeContentHashBrowser } from './content-hash';
import { addedLineOf, type AddedLine } from './added-line';
import { verifyExecutionContext } from './verified-context';

/** Opens a sealed payload with this device's own key; rejects when this device has no wrap for it. */
export type SealedDecryptor = (wire: SealedWire) => Promise<{ plaintext: string; context?: unknown }>;

export type ProposalForContent = Pick<Proposal, 'toolArgs' | 'content'> & { id?: string; executionContext?: Record<string, unknown> };

export interface ProposalContentState {
  /** Resolved toolArgs, or null while loading or when this device cannot decrypt it. */
  toolArgs: Record<string, unknown> | null;
  loading: boolean;
  /** True once we know this row carries sealed `content` rather than plain `toolArgs`. */
  sealed: boolean;
  /** The server's plain `toolArgs` differ from the sealed content: nothing is shown, no decision is offered. */
  mismatch: boolean;
  /** True once decryption has settled and failed (sealed, not loading, toolArgs null). */
  undecryptable: boolean;
  /** The line the gateway adds at the end of the message text, from the sealed card context (null: none, or not readable). */
  addedLine: AddedLine | null;
  /**
   * The execution context to show and check (security review A3-2): verified against the sealed content and the card
   * context's mapping. Null while loading, when unreadable, and when the proposal has no card context to verify against
   * (`contextUnverified` then says the server's values are all there is).
   */
  executionContext: Record<string, string | number> | null;
  /** Every value the sealed mapping gives, with `executionContext`; null otherwise. */
  rebuiltContext: Record<string, string | number> | null;
  contextUnverified: boolean;
}

/**
 * Resolve a proposal's toolArgs: the plain field on a legacy row, or decrypt
 * `content` with this device's own vault key (CP's /api/decrypt-proposal-content,
 * same construction as /api/decrypt-intent). Returns null — never throws —
 * when this device has no key wrap for it; callers render "Encrypted for
 * another device" rather than treating it as an error.
 */
export async function decryptProposalArgs(
  proposal: ProposalForContent,
  /** Opens a sealed payload with this device's key. Defaults to the configured host's. */
  decrypt: SealedDecryptor = (wire) => hostData().decryptProposalContent(wire),
): Promise<Record<string, unknown> | null> {
  return (await openProposalArgs(proposal, decrypt)).args;
}

export interface OpenedArgs {
  args: Record<string, unknown> | null;
  /** The row carries sealed content AND plain `toolArgs`, and they are not the same arguments. Nothing is shown or decided. */
  mismatch: boolean;
  /** The added line from the opened card context, only when it names a text field these arguments carry. */
  addedLine?: AddedLine | null;
  /** The execution context verified against the opened content (A3-2); absent when there is no card context to verify against. */
  executionContext?: Record<string, string | number>;
  rebuiltContext?: Record<string, string | number>;
  /** No card context: the server's execution context could not be verified here. */
  contextUnverified?: boolean;
}

/**
 * The arguments to SHOW and to HASH for a decision. A row with sealed content shows only what the sealed content opens to: plain
 * `toolArgs` served beside it is the server's word, never the person's. If both are present and differ, nothing is returned and
 * `mismatch` says why (a server that shows one thing and seals another). Only a legacy row (no sealed content) uses `toolArgs`.
 */
export async function openProposalArgs(
  proposal: ProposalForContent,
  decrypt: SealedDecryptor = (wire) => hostData().decryptProposalContent(wire),
): Promise<OpenedArgs> {
  if (!proposal.content) return { args: proposal.toolArgs ?? null, mismatch: false };
  let opened: Record<string, unknown> | null = null;
  let context: unknown;
  try {
    const result = await decrypt(proposal.content);
    const { plaintext } = result;
    context = result.context;
    const parsed = JSON.parse(plaintext);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) opened = parsed as Record<string, unknown>;
  } catch {
    opened = null;
  }
  if (!opened) return { args: null, mismatch: false };
  if (proposal.toolArgs && (await computeContentHashBrowser('jcs', proposal.toolArgs)) !== (await computeContentHashBrowser('jcs', opened))) {
    return { args: null, mismatch: true };
  }
  // A3-2: the values the card shows and checks are rebuilt from the sealed content; a contradiction is a mismatch.
  const verified = verifyExecutionContext(proposal.executionContext, opened, context);
  if (verified.status === 'mismatch') return { args: null, mismatch: true };
  return {
    args: opened, mismatch: false, addedLine: addedLineOf(context, opened),
    ...(verified.status === 'verified' ? { executionContext: verified.executionContext, rebuiltContext: verified.rebuilt } : { contextUnverified: true }),
  };
}

/**
 * G4 — who this proposal was INTENDED to reach but could not be sealed for
 * (no registered end-to-end key at submit time), computed purely from
 * fields already on the wire: the recipient roster (the mandate owner, via
 * `createdBy`, plus every approver the proposal names) minus whoever DOES
 * have a key wrap in `content.keys`. No lookup, no new field — "UI shows
 * backend truth" (decision 10). Empty for a legacy row (no `content`) or
 * when everyone named could be reached.
 */
export function missingRecipients(proposal: Pick<Proposal, 'content' | 'createdBy' | 'pendingApprovers'>): string[] {
  if (!proposal.content) return [];
  // A v0.8 envelope names its own unreadable readers (by DID). Do NOT compare the roster (account ids) with `content.keys`
  // there: a reader with a device chain is wrapped under their DID and device key ids, never under an account id, so every
  // such reader (the proposer, the approver reading it) would show as "cannot read".
  if (Array.isArray(proposal.content.unreadable)) return [...new Set(proposal.content.unreadable)];
  const roster = new Set<string>([
    ...(proposal.createdBy ? [proposal.createdBy] : []),
    ...(proposal.pendingApprovers ?? []),
  ]);
  const haveKeys = new Set(Object.keys(proposal.content.keys));
  return Array.from(roster).filter((id) => !haveKeys.has(id));
}

/**
 * Decision 10 (mockup §4) — whether a pending proposal's decision buttons
 * (Approve/Change needed/Reject) may show at all: "no Approve button:
 * nothing can be approved that this device cannot show you." Pulled out as
 * a pure function so the gating logic itself is testable without a
 * component — both ActionCard and ApproverProposalCard call it from their
 * own `onContentState` callback (passed to ApprovalBody).
 *
 * False while still loading (never render buttons on a guess) and once
 * settled-but-unreadable; true only once settled AND readable.
 */
export function decisionButtonsVisible(state: { loading: boolean; readable: boolean }): boolean {
  return !state.loading && state.readable;
}

/**
 * G5 — who a change-needed note must be sealed for: EXACTLY the user ids
 * who can already read the proposal's own content — `content.keys`' own
 * keys, resolved once at submit time (the submitter, the owner, every
 * approver — whoever a registered key let the gateway reach, decision 3) —
 * plus the deciding gateway's own signed-in user, always (covers a device
 * added after submission, or any gap in that roster). A legacy row (no
 * `content`) has no such roster to read; falls back to `createdBy` +
 * `pendingApprovers` + self, the closest approximation available. Never
 * `pendingDomains` — a domain name is not a user id (team mode's "domain
 * IS the account id" convention applies to PROFILE delegation, not to
 * arbitrary proposal routing fields), and this function's signature does
 * not accept it.
 */
export function noteRecipients(
  proposal: Pick<Proposal, 'content' | 'createdBy' | 'pendingApprovers'>,
  selfUserId: string,
): string[] {
  const roster = new Set<string>();
  if (proposal.content) {
    for (const id of Object.keys(proposal.content.keys)) roster.add(id);
  } else {
    if (proposal.createdBy) roster.add(proposal.createdBy);
    for (const id of proposal.pendingApprovers ?? []) roster.add(id);
  }
  if (selfUserId) roster.add(selfUserId);
  return Array.from(roster);
}

/**
 * PE1 wire contract — "Decisions send content_hash of what was decrypted
 * and shown". Re-decrypts (independently of whatever a card's own display
 * hook already resolved — same "separate, best-effort decrypt" philosophy
 * ApproverProposalCard already uses for the approved-intent record) and
 * hashes it the same way the gateway and the AS do (hap-core JCS mirror —
 * content-hash.ts). Undefined (never a guess) when this device cannot
 * decrypt it — the decision call then simply omits content_hash, same as a
 * legacy gateway would.
 */
export async function contentHashForDecision(proposal: ProposalForContent, decrypt?: SealedDecryptor): Promise<string | undefined> {
  const toolArgs = await decryptProposalArgs(proposal, decrypt);
  if (!toolArgs) return undefined;
  return computeContentHashBrowser('jcs', toolArgs);
}

/** A note-carrying decision — rejectedBy or approverRejectedBy, whichever is set. */
type NoteCarrier = Pick<NonNullable<Proposal['rejectedBy']>, 'note' | 'noteEncrypted'>;

/**
 * Decrypt a change-needed note for display — the submitter/owner's own
 * read of what the approved/then-rejected proposal's "CHANGE NEEDED" note
 * said (ActionCard's after-state, mockup §3). A legacy row's plain `note`
 * passes through unchanged. Null while loading or undecryptable.
 */
export function useDecryptedNote(by: NoteCarrier | null | undefined): string | null {
  const [note, setNote] = useState<string | null>(by?.note ?? null);
  useEffect(() => {
    let live = true;
    if (by?.note) { setNote(by.note); return; }
    if (!by?.noteEncrypted) { setNote(null); return; }
    setNote(null);
    hostData().decryptProposalContent(by.noteEncrypted)
      .then(({ plaintext }) => { if (live) setNote(plaintext); })
      .catch(() => { if (live) setNote(null); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [by?.note, by?.noteEncrypted?.ciphertext]);
  return note;
}

/** Asks the gateway for the added line of one proposal; null when none applies. */
export type AddedLineLoader = (proposalId: string) => Promise<AddedLine | null>;

/**
 * The line to show under the message text. The sealed card context carries it for a v0.8 mandate with a device chain; every other
 * proposal (a v0.7 mandate has no context) asks the gateway, whose function is the one the send appends the line with. A host that
 * cannot ask (a phone) or an answer that is not a line shows none. Never a guess made here.
 */
export async function resolveAddedLine(
  proposal: ProposalForContent,
  fromContext: AddedLine | null | undefined,
  load: AddedLineLoader | undefined = hostData().getProposalAddedLine?.bind(hostData()),
): Promise<AddedLine | null> {
  if (fromContext) return fromContext;
  if (!load || !proposal.id) return null;
  try {
    const l = await load(proposal.id);
    return l && typeof l.field === 'string' && l.field !== '' && typeof l.text === 'string' && l.text !== '' && l.text.length <= 2000 ? { field: l.field, text: l.text } : null;
  } catch {
    return null;
  }
}

const INITIAL: ProposalContentState = { toolArgs: null, loading: false, sealed: false, undecryptable: false, mismatch: false, addedLine: null, executionContext: null, rebuiltContext: null, contextUnverified: false };

/** `askForAddedLine`: ask the gateway for the added line when the sealed context has none. Only the full card shows it; lists and headlines do not ask. */
export function useProposalContent(proposal: ProposalForContent, opts: { askForAddedLine?: boolean } = {}): ProposalContentState {
  const [state, setState] = useState<ProposalContentState>(INITIAL);

  useEffect(() => {
    let live = true;
    if (!proposal.content) {
      setState({ toolArgs: proposal.toolArgs ?? null, loading: false, sealed: false, undecryptable: false, mismatch: false, addedLine: null, executionContext: null, rebuiltContext: null, contextUnverified: true });
      if (proposal.toolArgs && opts.askForAddedLine) void resolveAddedLine(proposal, null).then(l => { if (live && l) setState(st => ({ ...st, addedLine: l })); });
      return () => { live = false; };
    }
    setState({ toolArgs: null, loading: true, sealed: true, undecryptable: false, mismatch: false, addedLine: null, executionContext: null, rebuiltContext: null, contextUnverified: false });
    (async () => {
      const { args, mismatch, addedLine, executionContext, rebuiltContext, contextUnverified } = await openProposalArgs(proposal);
      if (!live) return;
      setState({ toolArgs: args, loading: false, sealed: true, undecryptable: args === null && !mismatch, mismatch, addedLine: addedLine ?? null, executionContext: executionContext ?? null, rebuiltContext: rebuiltContext ?? null, contextUnverified: contextUnverified === true });
      if (args && !addedLine && opts.askForAddedLine) {
        const l = await resolveAddedLine(proposal, null);
        if (live && l) setState(st => ({ ...st, addedLine: l }));
      }
    })();
    return () => { live = false; };
    // Re-run exactly when the sealed payload (or the legacy field) actually
    // changes — not on every re-render of the card.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposal.content?.ciphertext, proposal.toolArgs, JSON.stringify(proposal.executionContext ?? null)]);

  return state;
}
