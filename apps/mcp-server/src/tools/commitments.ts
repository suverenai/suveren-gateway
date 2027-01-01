/**
 * check-pending-commitments tool — lets agents check on deferred commitment proposals.
 *
 * With proposal_id: returns status of a specific proposal. If the proposal is
 *   committed (fully approved), the gateway requests a signed receipt from the
 *   SP (which atomically transitions the proposal committed→executed) and then
 *   executes the original tool call.
 * Without: returns all pending proposals across all domains.
 *
 * v0.4 flow:
 *   committed proposal → postReceipt(proposalId, toolArgs, executionContext)
 *   → SP verifies the match, atomically marks executed, issues receipt
 *   → gateway executes the tool
 *
 * The legacy updateProposalStatus('executed') call is gone — the state
 * transition is atomic with receipt issuance, not a separate step.
 */

import { readRefusal } from '@hap/core/refusal';
import { closedByPersonText } from '../lib/outcome-outbox';
import type { SharedState } from '../lib/shared-state';
import { AS_VERSIONS_WAIT_MS, AS_VERSIONS_UNCONFIRMED } from '../lib/shared-state';
import { lockedNoticeNow } from '../lib/locked-notice-now';
import { endedFromRefusal, mandateEndedProposalText, approvalImpossibleText, isApproverLeftRefusal, approverLeftText, approvalClosedText, CLOSED_LISTED_FOR_S } from '../lib/guidance';
import type { IntegrationManager } from '../lib/integration-manager';
import { SPReceiptError, asRetryLaterMessage, type SPProposal } from '../lib/sp-client';
import { appendVerificationFooter, shouldAttachFooter } from '../lib/receipt-footer';
import { computeContentBinding, attachTicketId } from '../lib/content-binding';
import { encodeOutgoingArgs } from '../lib/arg-encoding';
import { injectComputedArgs, MappingRefusal } from '../lib/time-mapping';
import { completeAfterRun, hashToolArgs, ExecutionJournalUnreadableError } from '../lib/execution-journal';
import { isDataFileFormatError, dataFileFormatLine } from '../../../../bundle/lib/data-format.mjs';
import { basename } from 'node:path';
import { previewChangedSinceSubmission } from '../lib/preview';
import { stripSourceLink, createdRecordsOf } from '../lib/request-context';
import { finalizeAttachmentsForExecution, stripAttachmentsSealedMeta } from '../lib/attachment-resolution';
import { processGone, type CommittedExecutor, type ExecutionResult } from '../lib/committed-executor';
import { ContentBindingError, getProfile } from '@hap/core';
import { cumulativeSumValue } from '../lib/tool-proxy';
import { AsKeyMismatchError } from '../lib/attestation-cache';
import { ArchiveWriteError } from '../lib/receipt-archive';
import { verifyTicket, TicketBindingMismatchError, mandateForTicket } from '../lib/ticket-verify';
import { notifyControlPlane } from '../lib/cp-notify';
import { controlPlaneProposalGive } from '../lib/cp-mandate';
import { resolveWhoLabel } from '../lib/who-label';
import { resolveProposalToolArgs, decryptRejectionNote, computeProposalContentHash, ProposalContentError, ProposalContentGoneError } from '../lib/proposal-content';
import { checkDeviceDecisions, controlPlaneDevice, signedMandateFacts, type DeviceCheck } from '../lib/device-decisions';
import { makeGrantGate } from '../lib/mandate-grants';
import { givenWithPhrase, type GiveVia } from '../lib/give-via';
import { eligibleReviewers } from '../lib/approver-count';
import { limitText, resultLimitFor, CONNECTOR_RESULT_MAX_BYTES, refusedArgNames } from '../lib/connector-limits';
import { getManifest } from '../lib/manifest-loader';

/**
 * Retain what a committed proposal's execution actually produced — the
 * content half of the execution journal's done/failed row (see
 * execution-result-store.ts's doc comment for why this exists). Best-effort:
 * a store write failure must never be why an already-decided outcome fails
 * to return to the caller, so this swallows its own errors. Optional
 * chaining on `state.executionResults` keeps every existing test fixture
 * (partial `SharedState` mocks) working unchanged.
 */
/** Said to the AI when this gateway's last guard refused to run an approved action (the one cause of `not_run`: the approver is not on the verified team list). */
const NOT_RUN_TELL = "Tell the person: the approver is no longer on the team's member list."; // approved 2026-12-23

function recordExecutionOutcome(
  state: SharedState,
  proposalId: string,
  ticketId: string,
  ok: boolean,
  text: string,
  structuredContent?: Record<string, unknown>,
): void {
  try {
    state.executionResults?.record({ proposalId, ticketId, ok, text, structuredContent });
  } catch (err) {
    console.error(`[Suveren MCP] Could not record the execution result for proposal ${proposalId}:`, err);
  }
}

/**
 * One line to gateway.log per execution attempt — presence and a short,
 * generic classification, never the tool's actual content (no args, no
 * amounts, no connector response text). `shortMessage` must stay a fixed
 * label or an error's type name — never `err.message`/the connector's own
 * text, which can carry whatever the downstream system put in it.
 */
function logExecutionOutcome(proposalId: string, ok: boolean, shortMessage?: string): void {
  console.error(
    `[Suveren MCP] Proposal ${proposalId}: execution outcome=${ok ? 'ok' : `error (${shortMessage ?? 'unknown'})`}`,
  );
}

/**
 * The message shown for a committed proposal this gateway has no local
 * submission record for — used both when an agent asks about it directly
 * (executeCommitted's skip path, below) and when listing every committed
 * proposal (checkPendingCommitmentsHandler), so the wording is the same
 * everywhere a human or agent might see it.
 *
 * Deliberately says "approved" up front: from the human's point of view they
 * DID approve the action, and nothing happening looks exactly like a bug
 * unless the reason is stated plainly. "Re-run the request here" is the only
 * recovery available today (see the design gap noted in executeCommitted).
 */
export function buildSkippedProposalNote(proposalId: string): string {
  return (
    `Proposal ${proposalId} was approved, but was submitted from another device/installation of ` +
    `this operator (or one whose local record is gone) — this gateway will not execute it. ` +
    `Re-run the same request here to execute it from this gateway.`
  );
}

// ─── The one executor ────────────────────────────────────────────────────────
// Installed by the HTTP entrypoint once the integration manager exists. Every
// trigger — poll loop, control-plane nudge, agent's check-pending call — goes
// through it so the same proposal cannot run twice in this process. Absent
// (a test harness, or an entrypoint that never installed one), execution is
// direct; the execution journal still refuses a repeat.
let installedExecutor: CommittedExecutor<SPProposal> | null = null;

export function installCommittedExecutor(executor: CommittedExecutor<SPProposal>): void {
  installedExecutor = executor;
}

// Proposal ids already explained as "skipped, submitted elsewhere" — so the
// reason is logged at most once per proposal, not on every 5s poll tick.
const warnedSkippedProposalIds = new Set<string>();

function runCommitted(
  proposal: SPProposal,
  state: SharedState,
  integrationManager: IntegrationManager | undefined,
): Promise<ExecutionResult> {
  return installedExecutor
    ? installedExecutor.execute(proposal)
    : executeCommitted(proposal, state, integrationManager);
}

/**
 * Ask the SP for a signed receipt bound to the committed proposal, then
 * execute the stored tool call. The SP does the atomic committed→executed
 * transition; the gateway runs the tool only if the receipt was issued.
 */
export async function executeCommitted(
  proposal: SPProposal,
  state: SharedState,
  integrationManager: IntegrationManager | undefined,
): Promise<ExecutionResult> {
  // Already running in this process (a second trigger, or a direct caller): its result, never a second run or a guess.
  const running = runningHere.get(proposal.id);
  if (running) return running;
  const run = executeCommittedGuarded(proposal, state, integrationManager);
  runningHere.set(proposal.id, run);
  try {
    return await run;
  } finally {
    runningHere.delete(proposal.id);
  }
}

/** Proposals executeCommitted is running in this process now: a check by id waits for the result (review of #425, H1). */
const runningHere = new Map<string, Promise<ExecutionResult>>();

async function executeCommittedGuarded(
  proposal: SPProposal,
  state: SharedState,
  integrationManager: IntegrationManager | undefined,
): Promise<ExecutionResult> {
  // "Was not run" is certain only for a proposal the server has not marked executed and before this run's "started" row is on
  // the disk; otherwise the error goes on as it is (path-free, see ExecutionJournalUnreadableError).
  const progress = { begun: false };
  try {
    return await executeCommittedOnce(proposal, state, integrationManager, progress);
  } catch (err) {
    if (err instanceof ExecutionJournalUnreadableError && !progress.begun && proposal.status !== 'executed') {
      return { text: journalUnreadableText(proposal.id), isError: true };
    }
    throw err;
  }
}

/** An error's message for the AI: a data file of a newer gateway is named by its file name only; its full path goes to the log. */
function aiErrorMessage(err: unknown): string {
  if (isDataFileFormatError(err)) {
    const e = err as { message: string; path: string; found: unknown; supported: number };
    console.error(`[Suveren MCP] ${e.message}`);
    return dataFileFormatLine(basename(e.path), e.found, e.supported);
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * The journal file cannot be read, so nothing runs. The file's path stays in the gateway's log, never in the AI's text.
 * Approved 2026-12-30 (text round addendum 2, E4 A).
 */
export function journalUnreadableText(proposalId: string): string {
  return `Proposal ${proposalId} was not run: this gateway cannot read its own record of what ran, so it runs nothing until that is fixed. ` +
    'Tell the person to restart the gateway. If this message comes back, tell them nothing was run.';
}

async function executeCommittedOnce(
  proposal: SPProposal,
  state: SharedState,
  integrationManager: IntegrationManager | undefined,
  progress: { begun: boolean },
): Promise<ExecutionResult> {
  if (!integrationManager) {
    return { text: `Proposal ${proposal.id} committed but integration manager unavailable for execution.`, isError: true };
  }

  // B1 (review finding 3): an approved proposal is run like any gated call — not while the Authority Server's protocol versions
  // are unconfirmed. Before the ticket request (which marks the proposal executed at the server): nothing is asked, nothing runs,
  // the proposal stays committed and the poll picks it up again once the versions are confirmed.
  if (state.asVersionRefusal && state.asVersions) await state.asVersions.ensure(AS_VERSIONS_WAIT_MS);
  const versionRefusal = state.asVersionRefusal;
  if (versionRefusal) {
    // An interrupted action (row 33) already has its ticket, so item 27's "No ticket was requested" is untrue for it; it runs
    // by itself once the versions are confirmed. Approved 2026-12-30 (text round addendum 2, E3 A).
    // Only when it will run: young enough, and its kept copy is there (or cannot be read yet). Otherwise it is not held: the resume
    // checks below answer that nothing ran, without asking the server anything.
    const interrupted = proposal.status === 'executed' && interruptedBeforeStart(state, proposal.id);
    const held = !interrupted || willResume(state, proposal.id);
    if (held && interrupted && versionRefusal === AS_VERSIONS_UNCONFIRMED) {
      return {
        text: `Proposal ${proposal.id} was approved and is waiting to run: the gateway is still checking that its Authority Server fits it. ` +
          'It runs by itself once that is done. Do not call the tool again.',
        skipped: true,
      };
    }
    if (held) return { text: `Proposal ${proposal.id} is approved but has not run: ${versionRefusal}`, skipped: true };
  }

  // Parse namespaced tool name: "<integrationId>__<toolName>"
  const sep = proposal.tool.indexOf('__');
  if (sep < 0) {
    return { text: `Proposal ${proposal.id} has invalid tool name: ${proposal.tool}`, isError: true };
  }
  const integrationId = proposal.tool.slice(0, sep);
  const toolName = proposal.tool.slice(sep + 2);

  // Resolve the downstream tool once — used for the content binding (text kind
  // needs the tool's schema) and the verification footer below.
  const discovered = integrationManager
    .getAllTools()
    .find(t => t.integrationId === integrationId && t.originalName === toolName);

  // Request a signed receipt FIRST — this atomically transitions the
  // proposal to executed. If another path (e.g. the background loop) has
  // already consumed it, the SP returns PROPOSAL_ALREADY_EXECUTED.
  //
  // `action` MUST be proposal.tool (the full namespaced name) for the
  // SP's PROPOSAL_MISMATCH equality check. `actionType` is resolved below,
  // once this gateway's own submission record is found.

  // Look up the cached authorization for this grant — parity with the
  // automatic path, which sends the boundsHash cross-check and the subject
  // for the footer's identity line. Absent (e.g. cache evicted) is fine:
  // both are optional, and the SP still enforces bounds from its own record.
  const cachedAuth = state.cache
    .getAllAuthorizations()
    .find(a => a.authorizationId === proposal.authorizationId);

  // Cross-check against what THIS gateway itself submitted
  // (proposal-submission-store.ts) — "never trust AS-supplied tool/args
  // alone" for the review path, where everything (tool, args, "committed"
  // status) comes from the server.
  //
  // No local record → SKIP, quietly, not an attack. A genuine Authority
  // Server legitimately lists every committed proposal for the operator, no
  // matter which of their gateways submitted it — the SAME person's laptop
  // and desktop both poll the same list. Refusing-and-locking here would fire
  // on that completely ordinary case every time, a false alarm that locks the
  // second gateway on every poll tick. So this gateway leaves a proposal it
  // never submitted for whichever one DID to pick up: no receipt is
  // requested (nothing is marked executed OR failed on the AS), nothing is
  // journaled, and the human is not interrupted.
  //
  // This does NOT weaken the impostor defense: an injected proposal has no
  // local record on ANY real gateway either, so it is skipped here exactly
  // the same way — it simply never gets a receipt requested for it, which is
  // what stops it from running. What DOES still refuse-and-lock is a local
  // record that EXISTS but disagrees with the proposal (below), and a ticket
  // whose signature or bound fields don't check out (further down) — those
  // are the cases that are never legitimate.
  //
  // Known gap this leaves open: this gateway has no way to tell "a proposal
  // legitimately submitted by my other device" apart from "an impostor's
  // injected proposal" other than by looking for its OWN record — so it
  // treats both identically (skip). A proposal genuinely meant for a
  // different device of the SAME operator is not executed here even after
  // approval; the operator has to wait for the submitting device, or
  // re-submit the same tool call from this one. Closing that gap for real
  // needs the Authority Server itself to attest who submitted a proposal.
  const submitted = state.proposalSubmissions.get(proposal.id);
  if (!submitted) {
    // The poll loop calls executeCommitted again every 5s for as long as
    // this proposal stays committed (skipping never transitions it to
    // executed) — log the explanation at most once per proposal, not on
    // every tick.
    if (!warnedSkippedProposalIds.has(proposal.id)) {
      warnedSkippedProposalIds.add(proposal.id);
      console.error(
        `[Suveren MCP] Proposal ${proposal.id} is committed but has no local submission record on this ` +
          'gateway — leaving it for whichever gateway submitted it (this is normal for a different device ' +
          'of the same operator, or the AS lists a proposal we never submitted).',
      );
    }
    // Visible, not silent: the human approved this, and nothing ran — see
    // buildSkippedProposalNote's doc comment for why the wording matters.
    // `skipped: true` tells callers (the poll loop) that nothing ran, so it
    // must not be logged as "Auto-executed" — see describeAutoExecutionLog.
    return { text: buildSkippedProposalNote(proposal.id), skipped: true };
  }
  // Row 33, the crash window: the Authority Server marks a proposal `executed` when it issues the ticket. A proposal it
  // already reports as executed is run here only when this gateway's newest record of it is `requested` (the ticket was
  // asked for, nothing started: the gateway stopped in between). Then the ticket request below gets the original ticket
  // back, and the run continues as it would have (v0.8, One execution per ticket, rule 2). Any other record, or none
  // (a replay that is not ours), is never run: its outcome is reported as it stands.
  // Row 33 resume: the approved arguments come from this gateway's own sealed copy (approved-args-store.ts), never from
  // the Authority Server, which (device keys on) deleted the content when it issued the ticket (re-check R2 F1).
  let resumeArgs: Record<string, unknown> | undefined;
  if (proposal.status === 'executed') {
    if (!interruptedBeforeStart(state, proposal.id)) {
      // Not a resume (it started, ran, or was never ours): a copy left behind (a crash before its delete) goes now.
      state.approvedArgs?.delete(proposal.id);
      return localOutcomeOfExecuted(proposal, state) ?? { text: `Proposal ${proposal.id} has already been executed by another request.` };
    }
    // Too long ago to run now without the person: an action approved long before should not happen silently later.
    if (!resumable(state, proposal.id)) {
      state.executionJournal?.closeNotRun?.(proposal.id, STOPPED_BEFORE_RUN);
      return { text: stoppedBeforeRunningText(proposal.id), isError: true };
    }
    // Not known yet (no vault key here yet, or its file could not be opened): wait, never close the row on that.
    if (state.approvedArgs && !state.approvedArgs.ready()) {
      return {
        // Approved 2026-12-30 (text round addendum 2, R2a A).
        text: `Proposal ${proposal.id} was approved and has not run yet: this gateway cannot read its kept copy until it is unlocked. It runs by itself then. Do not call the tool again.`,
        isError: true,
      };
    }
    resumeArgs = state.approvedArgs?.get(proposal.id, submitted.toolArgsHash);
    if (!resumeArgs) {
      // No copy (none was kept, it does not match, or it is unreadable): nothing can run. The row is closed as not run, so
      // nothing tries again and every later check and the Tickets page say nothing ran.
      state.executionJournal?.closeNotRun?.(proposal.id, STOPPED_BEFORE_RUN);
      return { text: stoppedBeforeRunningText(proposal.id), isError: true };
    }
    // (After the copy checks: an action with no copy never runs, so it is never told it will — re-review of #425, L-e.)
    // The connector is not running yet (right after a restart): asking for the ticket now would spend it on a call that
    // cannot reach the connector. Nothing is asked and nothing is written; the next tick or check tries again.
    if (!discovered) {
      return {
        // Approved 2026-12-29 (text round item 29.2 B).
        text: `Proposal ${proposal.id} was approved and will run as soon as its connector is running. Do not call the tool again.`,
        isError: true,
      };
    }
  }
  // `actionType` — from the manifest's staticExecution, captured at
  // submission. v0.8: it travels once, as the proposal's own `actionType`,
  // and is no longer repeated inside executionContext (Ticket Request Schema,
  // rule 7) — so this gateway's own record of the submission is the source;
  // a proposal submitted before 0.41 still carries it in executionContext.
  // Never derived from the tool name.
  const proposalActionType =
    submitted.actionType ??
    (typeof proposal.executionContext.action_type === 'string'
      ? proposal.executionContext.action_type
      : undefined);
  if (!proposalActionType) {
    console.error(
      `[Suveren MCP] Warning: proposal ${proposal.id} has no action_type. ` +
        `Bounds check may be skipped. Fix the integration manifest for ${proposal.tool}.`,
    );
  }
  // PE1 — resolve the approved content: the plain field on a legacy row, or
  // decrypt + verify the fingerprint on an encrypted one. Every later
  // reference to what was approved uses this local, resolved copy — never
  // `proposal.toolArgs`/`proposal.content` directly.
  let toolArgs: Record<string, unknown>;
  try {
    toolArgs = resumeArgs ?? await resolveProposalToolArgs(proposal);
  } catch (err) {
    if (err instanceof ProposalContentGoneError) return { text: err.message, isError: true };
    const msg = err instanceof ProposalContentError ? err.message : `Could not resolve the approved content on this device: ${err instanceof Error ? err.message : String(err)}`;
    return {
      text: `Proposal ${proposal.id}: blocked — ${msg} The action was not executed.`,
      isError: true,
    };
  }

  {
    const mismatches: string[] = [];
    if (submitted.tool !== proposal.tool) mismatches.push('tool');
    if (submitted.toolArgsHash !== hashToolArgs(toolArgs)) mismatches.push('arguments');
    if (submitted.executionContextHash !== hashToolArgs(proposal.executionContext)) mismatches.push('executionContext');
    if (submitted.authorizationId !== proposal.authorizationId) mismatches.push('authorizationId');
    if (submitted.profileId !== proposal.profileId) mismatches.push('profileId');
    if (mismatches.length > 0) {
      void notifyControlPlane('as-key-mismatch');
      return {
        text:
          `Blocked: proposal ${proposal.id} no longer matches what this gateway submitted ` +
          `(${mismatches.join(', ')} differ) — refusing to execute.`,
        isError: true,
      };
    }
  }

  // The manifest as it is NOW decides what may run, not as it was when the request was filed: a request filed by an
  // older gateway and approved after an update must not run a tool the manifest now disables, or an argument it now
  // blocks. BEFORE the ticket request (asking for it marks the proposal executed on the Authority Server).
  // A tool this gateway does not offer now (its connector is not running, or the tool is left out, e.g. by the
  // argument-name rule below) does not run: without it the gateway cannot do its own steps (ticket id, footer, encoding).
  // Nothing is requested, so the proposal stays committed and runs once the tool is offered again.
  if (!discovered) {
    return {
      // Approved 2026-12-29 (text round item 30.2).
      text: `Proposal ${proposal.id}: not run — "${proposal.tool}" is not available on this gateway right now. Nothing ran and no ticket was requested.`,
      isError: true,
    };
  }
  if (discovered?.gating?.category === 'disabled') {
    const why = discovered.gating.disabledReason;
    return {
      text: `Proposal ${proposal.id}: blocked — "${proposal.tool}" is switched off by the connector's manifest${why ? ` (${why})` : ''}. ` +
        `Nothing ran and no ticket was requested. The person can ask the AI for a new request once it is available.`,
      isError: true,
    };
  }
  {
    // An argument name the gateway does not accept for a tool that acts (connector-limits.ts REFUSED_ACTION_ARG_NAMES,
    // security review 2026-12, 5a): a request filed before this rule, or by an older gateway, does not run with one.
    // A value from the person's own connector setting (manifest `settingArgs`) is the person's, not the AI's: the write
    // path put it into the request before the card, as on the automatic path, where the call check never sees it.
    const fromSettings = new Set(Object.keys(discovered?.gating?.settingArgs ?? {}));
    const refusedNow = refusedArgNames(Object.keys(toolArgs).filter(k => !fromSettings.has(k)));
    if (refusedNow.length > 0) {
      return {
        // Approved 2026-12-29 (text round item 30.3 B): the AI reads it, so it makes the new request itself.
        text: `Proposal ${proposal.id}: blocked — the request carries ${refusedNow.map(x => `"${x}"`).join(', ')}, a name the gateway does not accept for a tool that changes something. ` +
          `Nothing ran and no ticket was requested. Make a new request without it.`,
        isError: true,
      };
    }
  }
  {
    const blockedNow = (discovered?.gating?.blockedArgs ?? []).filter(a => a in toolArgs);
    if (blockedNow.length > 0) {
      return {
        text: `Proposal ${proposal.id}: blocked — the request carries ${blockedNow.map(x => `"${x}"`).join(', ')}, which the connector's manifest now blocks. ` +
          `Nothing ran and no ticket was requested. Ask the AI for a new request without it.`,
        isError: true,
      };
    }
  }

  // Device keys (plan 4.2, step 12): a gateway with a device chain runs a committed proposal only
  // on device decisions it verified itself. BEFORE the ticket request: asking for the ticket is what
  // marks the proposal executed on the Authority Server. With the switch off, or without a chain,
  // this answers `skipped` at once and nothing else changes.
  const deviceCheck = await checkDeviceDecisions({
    sp: state.spClient,
    cp: controlPlaneDevice,
    auth: cachedAuth,
    loadAuth: () => state.cache.syncAuthorization(proposal.authorizationId),
    proposal,
    actionType: proposalActionType,
    proposalContentHash: computeProposalContentHash(toolArgs),
    // the mandate must stand on its owner's grant; the above-cap reading comes from its signed caps (plan 4.4, step 13)
    grantGate: makeGrantGate({ sp: state.spClient, cp: controlPlaneDevice }),
    // (`?.` only for SharedState test doubles that predate the gate)
    whyMissing: () => state.cache.withheldReason?.(proposal.authorizationId),
    mandateId: submitted.mandateId,
    executionContext: proposal.executionContext,
    profile: getProfile(proposal.profileId),
  });
  // Owner's decision 2026-12-23, "server first": a decision from someone who is not on the verified team list does NOT stop the ticket
  // request. The Authority Server decides first (and closes the proposal as refused with its own text, instead of it staying committed
  // for ever); this check is the LAST guard: if a ticket comes anyway, it is not used (below, right after the request). Every other
  // refusal of the check still stops here, before the request.
  let lastGuard: Extract<DeviceCheck, { ok: false }> | undefined;
  if (!deviceCheck.ok) {
    if (deviceCheck.code !== 'approver_not_on_team_list') {
      return {
        text: `Proposal ${proposal.id}: blocked — ${deviceCheck.text} The action was not executed.`,
        isError: true,
      };
    }
    lastGuard = deviceCheck;
  }

  // Receipt id captured here so the verification footer (Category-A profiles)
  // can be embedded on the review-mode send too — not just automatic sends.
  let receiptId: string | undefined;
  // True when the AS replayed a ticket it had already issued for this
  // proposal instead of minting one — i.e. someone (possibly this process,
  // moments ago) already got this far. Not by itself proof the tool ran;
  // the execution journal below is.
  let replayed = false;
  let priorRequested: { pid: number; startedAt: number } | undefined;
  let binding: ReturnType<typeof computeContentBinding>;
  let receipt: Record<string, unknown>;
  try {
    // The receipt references the grant by its per-ceremony id — no hash surgery.
    // v0.5 Content Provenance: hash the approved content (toolArgs is the
    // pre-footer content captured at proposal time, resolved above) when the
    // profile binds.
    binding = computeContentBinding(
      proposal.profileId,
      discovered,
      toolArgs,
      proposalActionType,
    );
    // v0.8 — One execution per ticket, rule 1: the `requested` row, keyed on
    // the proposal, is written BEFORE the ticket request leaves the machine.
    // (`?.` only for SharedState test doubles that predate the requested state.)
    // Re-check R2 F1: the approved arguments are kept, sealed, BEFORE the `requested` row, so a resume after a stop
    // between the ticket and "started" has them (the Authority Server may delete its copy with the ticket).
    if (!resumeArgs) state.approvedArgs?.put({ proposalId: proposal.id, tool: proposal.tool, toolArgs });
    // The `requested` row as it was before this call wrote one: an earlier attempt's. Only such a row is evidence that a
    // PROPOSAL_ALREADY_EXECUTED below is final (review of #410, low 1).
    const before = state.executionJournal?.findByProposal?.(proposal.id);
    priorRequested = before?.state === 'requested' ? before : undefined;
    state.executionJournal?.requested?.({
      requestKey: proposal.id, proposalId: proposal.id, tool: proposal.tool, argsHash: hashToolArgs(toolArgs),
    });
    const { receipt: r, idempotent } = await state.spClient.postReceipt({
      authorizationId: proposal.authorizationId,
      // Optional cross-check — the AS fails closed on a mismatch. Parity
      // with the automatic path (tool-proxy.ts).
      boundsHash: cachedAuth?.boundsHash,
      // v0.8 — the mandate by its signed id (Ticket Request Schema, rule 1).
      mandateId: cachedAuth?.mandateId,
      profileId: proposal.profileId,
      action: proposal.tool,
      actionType: proposalActionType,
      executionContext: proposal.executionContext,
      amount: cumulativeSumValue(getProfile(proposal.profileId), proposal.executionContext),
      proposalId: proposal.id,
      // v0.8 (Ticket Request Schema; Proposals, rule 1): the content itself
      // never travels on the ticket request — only its fingerprint below.
      // Today's AS matches by `proposal_content_hash` first, so dropping the
      // readable `toolArgs` it used to receive changes nothing it checks.
      // PE1 — the fingerprint of what THIS gateway resolved (decrypted, or
      // read plain on a legacy row) and is about to execute. The AS compares
      // it against its own stored content_hash and refuses without echoing
      // content on a mismatch.
      proposalContentHash: computeProposalContentHash(toolArgs),
      // Deliberately NO idempotencyKey: the spec has review-mode commits carry
      // a proposalId INSTEAD of a key — the proposal's committed→executed
      // transition is their replay protection, and the AS replays the ORIGINAL
      // receipt to the same caller if a retry arrives after it committed.
      // SPClient therefore treats proposalId as retry-safe on its own; a
      // PROPOSAL_ALREADY_EXECUTED answer is still a definitive rejection
      // (never retried) and means a *different* caller consumed the proposal.
      // Privacy: hash + how to reproduce it only. `binding.boundContent` is
      // the plaintext preimage (what the human approved) and never leaves
      // this machine — see the archive call below.
      ...(binding
        ? { contentHash: binding.contentHash, contentBinding: binding.contentBinding }
        : {}),
    });
    receipt = r;
    receiptId = typeof receipt?.id === 'string' ? receipt.id : undefined;
    replayed = idempotent;
  } catch (err) {
    // Approved content that cannot be bound. Refuse rather than execute on a
    // receipt that would verify while committing to less than the approver saw.
    // (computeContentBinding is the only thing in this block that can throw
    // this — postReceipt never does.)
    if (err instanceof ContentBindingError) {
      return {
        text: `Proposal ${proposal.id}: blocked — the approved content cannot be bound to the receipt. ${err.message}`,
        isError: true,
      };
    }
    if (err instanceof ExecutionJournalUnreadableError) throw err; // executeCommitted's answer (E4)
    const retryLater = asRetryLaterMessage(err);
    if (retryLater) {
      // Not a refusal of the request: nothing is journaled, the proposal stays as it is, and the AI is told the server's own sentence.
      return { text: `Proposal ${proposal.id}: ${retryLater}`, isError: true };
    }
    if (err instanceof SPReceiptError) {
      const code = readRefusal(err.body).code;
      // No refusal code and not a final client answer (5xx, 429, 401, 408): the server did not refuse this request, it
      // could not answer it. Nothing is closed and the kept copy stays: the proposal is still committed, and the next
      // try gets the ticket (re-check R2 follow-up review, finding 1: closing here spent the ticket and lost the run).
      if (!code && (err.statusCode >= 500 || err.statusCode === 429 || err.statusCode === 401 || err.statusCode === 408)) {
        return {
          text: `Proposal ${proposal.id}: receipt request failed — ${err.message}`,
          isError: true,
        };
      }
      if (code === 'PROPOSAL_ALREADY_EXECUTED') {
        // This gateway asked for the ticket and never started (row 33), and the Authority Server will not give it back.
        if (interruptedBeforeStart(state, proposal.id)) {
          // The Authority Server will not give the ticket back. Final, and closed as not run, only when no other process can
          // be about to run it: this call is a resume (the proposal was already `executed` when it began, so this is no race
          // for a first ticket), the row was left by an earlier attempt (not written by this call or a concurrent one), and
          // the process that wrote it is this one (its calls run one at a time) or gone. Two processes asking at once for a
          // first ticket (the executor's loop and a check by id in a second process) get one ticket and one
          // PROPOSAL_ALREADY_EXECUTED; closing the row then made the winner's begin() refuse, and the approved action never
          // ran (review of #410, low 1).
          if (proposal.status === 'executed' && priorRequested && writerGone(priorRequested)) {
            state.approvedArgs?.delete(proposal.id);
            state.executionJournal?.closeNotRun?.(proposal.id, STOPPED_BEFORE_RUN);
          }
          return { text: notHandedBackText(proposal.id), isError: true };
        }
        const local = localOutcomeOfExecuted(proposal, state);
        if (local) return local;
        return {
          text: `Proposal ${proposal.id} has already been executed by another request.`,
        };
      }
      // 2026-10-12 fix (AS docs/architecture.md §3.4): this gateway (or
      // another one for the same operator) already had this exact proposal
      // refused by the Authority Server — a terminal state, same footing as
      // PROPOSAL_ALREADY_EXECUTED above. Never retried.
      if (code === 'PROPOSAL_REFUSED') {
        state.approvedArgs?.delete(proposal.id); // refused: no ticket, nothing to resume
        // Close this attempt's `requested` row: the ticket never came.
        state.executionJournal?.refusedBeforeTicket?.(proposal.id, 'as_refused', `${code}: ${err.message}`);
        // Closed meanwhile because of who may approve it (a removal, a leave, another gateway's ticket request): its own line, read
        // from the proposal itself, never "a higher limit".
        let now: SPProposal | null = null;
        try { now = (await state.spClient.getProposalById?.(proposal.id)) ?? null; } catch { now = null; }
        const closed = now?.status === 'refused' ? approvalClosedText(proposal.id, now.refusal) : undefined;
        if (closed) return { text: closed, isError: true };
        return {
          text: `Proposal ${proposal.id}: the Authority Server refused this proposal's ticket earlier — ${err.message} ` +
            `Nothing ran. Do not retry the same values; ask the person (e.g. for a higher limit).`,
          isError: true,
        };
      }
      // Item 9 (re-approval UX) — see tool-proxy.ts's
      // isVersionUnsupportedRefusal doc comment: flag, never invalidate.
      if (code === 'VERSION_UNSUPPORTED') {
        state.cache.markNeedsReapproval(proposal.authorizationId);
        return {
          text: `Proposal ${proposal.id}: blocked — mandate ${proposal.authorizationId} must be signed again ` +
            `— the Authority Server no longer accepts its protocol version. Ask the mandate owner to ` +
            `sign it again (Mandates page → Sign again; see list-authorizations). ${err.message}`,
          isError: true,
        };
      }
      // Every OTHER refusal here (BOUND_EXCEEDED, CUMULATIVE_LIMIT_EXCEEDED,
      // APPROVAL_REQUIRED, ...) means the Authority Server refused THIS
      // request's ticket — see the live bug this fixes in the file header.
      // For a review-mode request riding an approved proposal, the AS has
      // (2026-10-12 fix) ALSO just marked that proposal `refused` — so a
      // LATER check-pending-commitments(proposal_id) call reads that status
      // directly (see checkPendingCommitmentsHandler below) and needs
      // nothing from this gateway. This local journal row exists ONLY for
      // the deploy-window/compat case: an AS that has not yet deployed its
      // own fix still (incorrectly) marks the proposal `executed` — without
      // this row, `localOutcomeOfExecuted` would have nothing to override
      // that with, and a later call would repeat the original bug. Keyed by
      // the proposalId (there is no ticketId — none was ever issued), not by
      // a real ticket: `begin()`'s dedup on that synthetic id keeps a second
      // identical write here a no-op rather than an error.
      // Final only when the Authority Server closed the proposal. Its own 500s (INTERNAL_ERROR, …), a proxy's bare 403/404
      // and some coded answers leave it committed: closing the row then lost the run, because the next try gets and counts
      // the ticket and the closed row refuses it (re-check R2, second follow-up review). Still committed, or not readable
      // now: nothing is closed, the kept copy stays, and the next try asks again.
      {
        let after: SPProposal | null = null;
        let read = false;
        try { after = (await state.spClient.getProposalById?.(proposal.id)) ?? null; read = true; } catch { read = false; }
        // Closed only on evidence: a proposal read back whose status is no longer committed, or "not found" said both by
        // the refusal and by the read. A null read alone (a proxy's 403/404 on the read too) proves nothing.
        const closedByServer = read && (after ? after.status !== 'committed' : code === 'PROPOSAL_NOT_FOUND');
        if (!closedByServer) {
          // A coded refusal of this request (MANDATE_REVOKED, ...): the server's own reason and the one step; nothing is
          // closed, so the request runs if the cause goes away. No code, or a server error: it could not answer.
          // (Not a sign-in, version or rate answer: 401, 408, 426, 429 are about this gateway, not the values.)
          if (code && err.statusCode >= 400 && err.statusCode < 500 && ![401, 408, 426, 429].includes(err.statusCode)) {
            return {
              text: `Proposal ${proposal.id}: the Authority Server refused its ticket — ${err.message} Nothing ran. ` +
                `Do not retry the same values; ask the person (e.g. for a higher limit).`,
              isError: true,
            };
          }
          return {
            text: `Proposal ${proposal.id}: receipt request failed — ${err.message}`,
            isError: true,
          };
        }
      }
      state.approvedArgs?.delete(proposal.id); // refused: no ticket, nothing to resume
      if (proposal.id) {
        state.executionJournal?.refusedBeforeTicket?.(proposal.id, 'as_refused', `${code ?? 'TICKET_REFUSED'}: ${err.message}`);
        const asRefusedTicketId = `as_refused:${proposal.id}`;
        const begun = state.executionJournal.begin({
          ticketId: asRefusedTicketId,
          proposalId: proposal.id,
          tool: proposal.tool,
          argsHash: hashToolArgs(toolArgs),
        });
        if (begun.ok) {
          state.executionJournal.complete(asRefusedTicketId, 'failed', 'as_refused', `${code ?? 'TICKET_REFUSED'}: ${err.message}`);
        }
      }
      // approved by the owner (2026-12-23): an approval that came from someone who left the team. The Authority Server states the fact; this
      // is the one next step. (The generic text below, "ask for a higher limit", would send the person the wrong way.)
      if (isApproverLeftRefusal(code, err.message)) return { text: approverLeftText(proposal.id, err.message), isError: true };
      // Too few people who may approve it are left: closed, never "ask for a higher limit".
      if (code === 'APPROVAL_IMPOSSIBLE') return { text: approvalImpossibleText(proposal.id, err.message), isError: true };
      return {
        text: `Proposal ${proposal.id}: the Authority Server refused its ticket — ${err.message} Nothing ran. ` +
          `Do not retry the same values; ask the person (e.g. for a higher limit).`,
        isError: true,
      };
    }
    return {
      text: `Proposal ${proposal.id}: receipt request failed — ${aiErrorMessage(err)}`,
      isError: true,
    };
  }

  // The last guard (see above): the Authority Server issued a ticket although an approver is not on this gateway's verified list.
  // Nothing runs on it, and the proposal is CLOSED for good: the Authority Server marks it executed and never reopens it, so the journal
  // row is begun under the ticket id and completed as failed with this text (as the ticket-verify failure below does). A later check
  // then says approved, nothing ran, a new request is needed; never "already executed".
  if (lastGuard) {
    state.approvedArgs?.delete(proposal.id);
    // Closed under the ticket's id; a ticket without one is closed under a key of the proposal's, so a later check never hears "executed".
    const guardTicket = receiptId ?? `not_run:${proposal.id}`;
    const guardRow = state.executionJournal.begin({ ticketId: guardTicket, requestKey: proposal.id, proposalId: proposal.id, tool: proposal.tool, argsHash: hashToolArgs(toolArgs) });
    if (guardRow.ok) state.executionJournal.complete(guardTicket, 'failed', 'not_run', lastGuard.text);
    const told = `${NOT_RUN_TELL} The action was not executed. A new request is needed.`;
    recordExecutionOutcome(state, proposal.id, guardTicket, false, told);
    logExecutionOutcome(proposal.id, false, 'approver not on the verified team list');
    void notifyControlPlane('execution-failed');
    return {
      text: `Proposal ${proposal.id}: blocked. The action was not executed. A new request is needed. ${NOT_RUN_TELL}`, // approved 2026-12-23 (the guard's own sentence stays in the journal and the log)
      isError: true,
    };
  }

  // A ticket without an id cannot be journaled, so it cannot be proven to have
  // run once. Refuse rather than execute unrecorded.
  if (!receiptId) {
    return {
      text: `Proposal ${proposal.id}: the ticket carries no id — refusing to execute an action that could not be recorded.`,
      isError: true,
    };
  }

  // ── One execution per ticket ──────────────────────────────────────────────
  // The AS guarantees one ticket per execution; this journal row is what
  // guarantees one execution per ticket. Written BEFORE the tool is called —
  // and, just as importantly, BEFORE verifyTicket/archiveReceipt below: by
  // the time postReceipt returns, the AS has ALREADY committed the
  // committed→executed transition (status is "executed" there from this
  // point on), whatever happens next on this gateway. Originally this begin()
  // ran only after verifyTicket/archiveReceipt succeeded, so a throw in that
  // window (a ticket-binding mismatch, a local archive-write failure) left
  // the AS saying "executed" with NO local record at all and the downstream
  // tool never called. A later check-pending-commitments(proposal_id) call
  // then found no journal entry, fell through to the generic "approved and
  // has already been EXECUTED ... the gateway did not retain its output"
  // text (checkPendingCommitmentsHandler) — reading exactly like a quiet
  // success for an action that never ran. Beginning the journal entry here,
  // before that window, means any failure in it is captured below and
  // surfaces honestly instead.
  const begun = state.executionJournal.begin({
    ticketId: receiptId,
    requestKey: proposal.id,
    proposalId: proposal.id,
    tool: proposal.tool,
    argsHash: hashToolArgs(toolArgs),
  });
  progress.begun = begun.ok;
  // "Started" (or already further) is on the disk: the copy is not needed any more, and a `requested` row written by hand
  // later must find nothing to run.
  state.approvedArgs?.delete(proposal.id);
  if (!begun.ok) {
    const prior = begun.existing;
    const when = new Date(prior.startedAt * 1000).toISOString();
    if (prior.state === 'done') {
      return {
        text:
          `Proposal ${proposal.id} was already executed under ticket ${receiptId} at ${when}. ` +
          'Not running it again.',
      };
    }
    // `intent` or `failed`: an earlier attempt got as far as calling the tool
    // and this process cannot know whether the effect happened. Guessing
    // either way is wrong; the person who approved it has to look.
    return {
      text:
        `Proposal ${proposal.id}: an execution under ticket ${receiptId} started at ${when} ` +
        `(pid ${prior.pid}) and ${prior.state === 'failed' ? 'reported failure' : 'never reported completion'}. ` +
        'Not re-running: the action may already have taken effect. Check the downstream system before deciding.',
      isError: true,
    };
  }

  try {
    // Verify the ticket BEFORE trusting it for anything — signature against
    // the PINNED key, and its own bound fields against the proposal,
    // INCLUDING proposalId: a receipt minted for some other request (or for
    // no proposal — a plain automatic-mode ticket) must never be accepted
    // just because its action/executionContext happen to match. This is the
    // review path's whole defense against a server that hands the gateway a
    // tool call it never approved: everything else here (tool name,
    // arguments, "committed" status) comes from the AS, so without this
    // check a receipt minted by ANY key at all — valid or not — would be
    // enough to make the gateway run it.
    // No `idempotencyKey` here, matching the postReceipt call above: this
    // path's retry-safe key is `proposalId`, not an idempotency key, so
    // ticket-verify.ts's idempotencyKey check (G4) simply does not apply —
    // `proposalId` above is this path's equivalent binding.
    await verifyTicket(state.cache, receipt, {
      action: proposal.tool,
      executionContext: proposal.executionContext,
      authorizationId: proposal.authorizationId,
      profileId: proposal.profileId,
      actionType: proposalActionType,
      boundsHash: cachedAuth?.boundsHash,
      mandateId: cachedAuth?.mandateId,
      mandateIds: cachedAuth?.mandateIds,
      // v0.8 — lets the ticket's version be checked against its mandate and
      // the approval signatures be verified under the deciders' own DIDs.
      mandate: mandateForTicket(cachedAuth?.attestations, receipt.mandateId),
      proposalId: proposal.id,
      proposalContentHash: computeProposalContentHash(toolArgs),
      contentHash: binding?.contentHash,
      contentBinding: binding?.contentBinding,
      replay: replayed,
    });

    // Subject custody: archive the complete signed receipt locally (parity
    // with the automatic path). FAIL-CLOSED (V8) — written BEFORE the handler
    // runs; a throw here (ArchiveWriteError) refuses below, same as the
    // automatic path. cachedAuth may be evicted — the attestation blobs
    // merge in on a later call, but the entry itself still MUST write.
    await state.archiveReceipt(receipt, {
      authorizationId: proposal.authorizationId,
      profileId: proposal.profileId,
      boundsHash: cachedAuth?.boundsHash,
      contextHash: cachedAuth?.contextHash,
      bounds: cachedAuth?.bounds ?? cachedAuth?.frame,
      context: cachedAuth?.context,
      attestations: cachedAuth?.attestations,
      // What the human actually approved, kept next to the receipt that cites
      // it — otherwise `proposalId` is a pointer to a server we may not have.
      // PE1: the archived copy carries the RESOLVED (decrypted on an
      // encrypted row) toolArgs, never the sealed `content` — this archive
      // is this gateway's own local evidence and has always stored it
      // readable, same as every legacy row.
      proposal: { ...proposal, toolArgs } as unknown as Record<string, unknown>,
      boundContent: binding?.boundContent,
    });
  } catch (err) {
    // The ticket is already begun in the journal (above) — close it as
    // 'failed' so a LATER check-pending-commitments call finds this record
    // instead of the ambiguous "approved and already EXECUTED ... the
    // gateway did not retain its output" default (see the comment on begin()
    // above). The downstream tool was never called in this branch, so
    // nothing happened — the detail (surfaced by localOutcomeOfExecuted)
    // says why.
    const detail = err instanceof Error ? err.message : String(err);
    state.executionJournal.complete(receiptId, 'failed', undefined, detail);
    // The ticket didn't verify — signature disagrees with the pinned
    // Authority Server key, or its own bound fields disagree with the
    // proposal. Refuse AND lock: a server that can do this is exactly what
    // pinning exists to catch, on the path with the least other protection.
    if (err instanceof AsKeyMismatchError || err instanceof TicketBindingMismatchError) {
      void notifyControlPlane('as-key-mismatch');
      return {
        text: `Proposal ${proposal.id}: blocked — ${err.message}`,
        isError: true,
      };
    }
    // V8: the local evidence archive could not be written before the
    // handler would have run. A local fault (disk, missing issuer key) —
    // not a statement about the Authority Server, so no lock/invalidate.
    if (err instanceof ArchiveWriteError) {
      return {
        text: `Proposal ${proposal.id}: blocked — the ticket could not be archived locally — ${err.message}. The action was not executed.`,
        isError: true,
      };
    }
    return {
      text: `Proposal ${proposal.id}: blocked — ${detail}`,
      isError: true,
    };
  }

  if (replayed) {
    // The AS replayed the ticket but we hold no record of executing under it:
    // an earlier attempt lost the AS response before it could record intent.
    // Executing now is the recovery the replay exists for — and it is the
    // only case in which a replayed ticket is allowed to run anything.
    console.error(
      `[Suveren MCP] Proposal ${proposal.id}: ticket ${receiptId} was replayed by the AS with no local ` +
        'execution record — executing once (lost-response recovery).',
    );
  }

  // AU4 fallback — for a tool whose declared preview carries NO `version`
  // (the connector has no revision enforcement of its own, unlike ERP
  // 0.6.0's send_quote/convert_quote_to_order), re-read now and compare
  // against the hash snapshotted at submission (tool-proxy.ts). Any
  // difference — or a read that cannot positively confirm "unchanged" —
  // refuses rather than running on a record the approver no longer saw.
  // The ticket is already spent (journal row written above); a retry needs
  // a fresh request and approval, same as a connector 'refused' outcome.
  if (submitted.previewHash) {
    const changed = await previewChangedSinceSubmission(
      integrationManager,
      integrationId,
      toolName,
      toolArgs,
      submitted.previewHash,
    );
    if (changed) {
      // Detail (not just the outcome tag) so a LATER check-pending-commitments
      // call — localOutcomeOfExecuted below — can say WHY, not just THAT.
      state.executionJournal.complete(receiptId, 'failed', 'changed', `The record changed in ${integrationId} since it was requested.`);
      return {
        text:
          `Proposal ${proposal.id} was approved, but the record changed in ${integrationId} since it was ` +
          `requested — nothing was done. A new attempt needs a new request and approval.`,
        isError: true,
      };
    }
  }

  // Documents/inserts by reference, item 3 of "emails carry documents by
  // reference" — finalize now, after approval: re-resolve every sealed
  // attachment/insert reference FRESH and refuse (nothing sent) if a
  // document's fingerprint or an inserted value no longer matches what was
  // shown/sealed at proposal time, then build the transport payload. Same
  // posture as the AU4 check above (ticket already spent; a retry needs a
  // fresh request and approval) — a no-op when this proposal carried no
  // attachment/insert references at all.
  let finalToolArgs = toolArgs;
  let rebuildTransport: ((a: Record<string, unknown>) => Record<string, unknown>) | undefined;
  {
    const finalized = await finalizeAttachmentsForExecution(integrationManager, integrationId, toolArgs, discovered?.gating?.message, discovered?.gating?.maxAttachmentBytes);
    if (!finalized.ok) {
      state.executionJournal.complete(receiptId, 'failed', 'changed', finalized.message);
      recordExecutionOutcome(state, proposal.id, receiptId, false, finalized.message);
      logExecutionOutcome(proposal.id, false, 'attachment or inserted value changed since approval');
      void notifyControlPlane('execution-failed');
      return {
        text: `Proposal ${proposal.id} was approved, but ${finalized.message} Nothing was sent.`,
        isError: true,
      };
    }
    finalToolArgs = finalized.args;
    rebuildTransport = finalized.rebuildTransport;
  }

  // Receipt issued — now execute the tool, appending the verification footer
  // (Category-A profiles) just like the automatic-send path does.
  try {
    let outgoingArgs = finalToolArgs;
    if (discovered && receiptId) {
      if (shouldAttachFooter()) {
        // Parity with the automatic path: pass the cached authorization's
        // subject so an approved send footers with the verified identity
        // line instead of always footering as anonymous.
        outgoingArgs = appendVerificationFooter(discovered, outgoingArgs, receiptId, cachedAuth?.subjects?.[0]);
      }
      outgoingArgs = attachTicketId(discovered, outgoingArgs, receiptId);
      // A MIME message (Gmail `raw`) carries the text inside it — rebuild it
      // so the footer just added to `body` is in what is actually sent. Same
      // step as tool-proxy.ts (the automatic path).
      if (rebuildTransport) outgoingArgs = rebuildTransport(outgoingArgs);
      // LAST: transport encoding — see arg-encoding.ts for why order matters.
      outgoingArgs = encodeOutgoingArgs(discovered, outgoingArgs);
      // The values the gateway computes (manifest `injectArgs`), as on the automatic path.
      try { outgoingArgs = injectComputedArgs(discovered, outgoingArgs); } catch (err) {
        if (!(err instanceof MappingRefusal)) throw err;
        state.executionJournal.complete(receiptId, 'failed', 'changed', err.message);
        recordExecutionOutcome(state, proposal.id, receiptId, false, err.message);
        logExecutionOutcome(proposal.id, false, 'a time in the call can no longer be worked out');
        void notifyControlPlane('execution-failed');
        return { text: `Proposal ${proposal.id} was approved, but ${err.message}. Nothing was sent.`, isError: true };
      }
    }
    // AU10 — `_source` never reaches the downstream tool (doc §1), on this
    // path too — the review/committed executor, not just the automatic one.
    outgoingArgs = stripSourceLink(outgoingArgs);
    // Same reasoning — `_attachmentsSealed` is a local display-only summary
    // (ticket view), never a valid downstream argument, on this path too.
    outgoingArgs = stripAttachmentsSealedMeta(outgoingArgs);
    let result;
    try {
      result = await integrationManager.callTool(integrationId, toolName, outgoingArgs, { committed: { proposalId: proposal.id, tool: proposal.tool, ticket: receipt as unknown as Record<string, unknown>, args: toolArgs } });
    } catch (err) {
      // The tool threw. Whether the effect happened is unknown — record that
      // honestly so no later trigger re-runs it on the same ticket. Retain
      // the error text (capped, encrypted) so a LATER check-pending-commitments
      // call can still say what went wrong, not just that something did.
      const msg = err instanceof Error ? err.message : String(err);
      state.executionJournal.complete(receiptId, 'failed');
      recordExecutionOutcome(state, proposal.id, receiptId, false, `The tool call threw: ${msg}`);
      logExecutionOutcome(proposal.id, false, err instanceof Error ? err.name : 'thrown error');
      void notifyControlPlane('execution-failed');
      throw err;
    }
    const resultText = (result.content as Array<{ text: string }>)?.[0]?.text ?? JSON.stringify(result);
    // The connector answered but REFUSED (e.g. the ERP: "Quote Q-0001 is at
    // revision 2; this request is for revision 1"). The approved action did
    // not happen — never report it as executed, never count it. The ticket
    // is spent (one execution per ticket); a retry needs a new approval.
    if ((result as { isError?: boolean }).isError) {
      state.executionJournal.complete(receiptId, 'failed', 'refused', resultText);
      recordExecutionOutcome(state, proposal.id, receiptId, false, resultText);
      logExecutionOutcome(proposal.id, false, 'the connector returned an error');
      void notifyControlPlane('execution-failed');
      return {
        text:
          `Proposal ${proposal.id} was approved, but ${integrationId} answered with an error. Whether the action ran is unknown. ` +
          `Before asking again, check with a read in ${integrationId} whether it happened. A new attempt needs a new request and a new approval.\n` +
          `Reason: ${limitText(resultText)}`,
        isError: true,
      };
    }
    const created = createdRecordsOf(integrationId, toolName, result as { content?: unknown; structuredContent?: unknown });
    // The tool ran: a journal write failure from here on never turns this into "failed".
    completeAfterRun(state.executionJournal, receiptId, created);
    recordExecutionOutcome(state, proposal.id, receiptId, true, resultText, (result as { structuredContent?: Record<string, unknown> }).structuredContent);
    logExecutionOutcome(proposal.id, true);
    // Record locally for cumulative tracking (parity with the automatic path).
    // Reached once per ticket, by construction of the journal above.
    // v0.8: the wire context no longer carries `action_type` (it travels as the proposal's own
    // `actionType`). Without it here the entry counted against every limit of the mandate, so one
    // approved send read "1/0" on its test-data loads (sumByWindow counts an untyped entry everywhere).
    state.executionLog.record({
      profileId: proposal.profileId,
      path: proposal.path,
      execution: proposalActionType
        ? { ...proposal.executionContext, action_type: proposalActionType }
        : proposal.executionContext,
      timestamp: Math.floor(Date.now() / 1000),
    });
    const declaredLimit = (getManifest(integrationId)?.toolGating?.overrides as Record<string, { maxResultBytes?: unknown } | null> | undefined)?.[toolName]?.maxResultBytes;
    const shownMax = resultLimitFor(declaredLimit);
    return { text: `Proposal ${proposal.id} committed and executed.\nResult: ${limitText(resultText, { maxBytes: shownMax, declared: shownMax > CONNECTOR_RESULT_MAX_BYTES, ran: true })}` };
  } catch (err) {
    // Receipt is already signed at the SP — the user got credit for this
    // commitment. The tool itself failed, which is a local error.
    const msg = err instanceof Error ? err.message : String(err);
    // The inner try above already journals/retains/notifies for every error
    // that originates from the actual tool call. This outer catch ALSO
    // catches errors from the footer/ticket-id/encoding steps BEFORE the
    // tool is ever called — those never ran the inner try, so the journal
    // row (begun above, still 'intent') and the retained result would
    // otherwise be left incomplete. Idempotent: `complete()` on an
    // already-'failed' row from the inner catch is a harmless overwrite with
    // the same state.
    if (state.executionJournal.get(receiptId)?.state === 'intent') {
      state.executionJournal.complete(receiptId, 'failed');
      recordExecutionOutcome(state, proposal.id, receiptId, false, `Receipt issued but tool execution failed: ${msg}`);
      logExecutionOutcome(proposal.id, false, err instanceof Error ? err.name : 'error');
      void notifyControlPlane('execution-failed');
    }
    return {
      text: `Proposal ${proposal.id} receipt issued but tool execution failed: ${msg}`,
      isError: true,
    };
  }
}

/**
 * Row 33: did this gateway ask for the proposal's ticket and stop before anything started? True when its newest journal
 * row for the proposal is `requested`. That row proves the tool was never called here: `intent` is written to disk
 * before every downstream call.
 */
/** This process's start, in journal seconds. */
const PROCESS_STARTED_AT = Math.floor(Date.now() / 1000 - process.uptime());

/**
 * The process that wrote this row will not touch it again: it is this process (its calls run one at a time), it is gone,
 * or the row is older than this process. The last one covers a reboot, where the old pid can now belong to another
 * program (review of #410 at 34b920a1, L1). Risk accepted: a second gateway process that started before this one and is
 * still resuming the same row; both processes on one data folder, and a resume that differs in its request.
 */
function writerGone(row: { pid: number; startedAt: number }): boolean {
  return row.pid === process.pid || processGone(row.pid) || row.startedAt < PROCESS_STARTED_AT;
}

function interruptedBeforeStart(state: SharedState, proposalId: string): boolean {
  return state.executionJournal?.findByProposal?.(proposalId)?.state === 'requested';
}

/**
 * How long after its ticket request an interrupted proposal is still run by itself. Older: the person is told it did
 * not run and asks again; an action approved long ago must not happen silently later. OWNER DECISION (row 33): 24 hours
 * is a proposal, not a decided number.
 */
export const RESUME_MAX_AGE_SECONDS = 24 * 60 * 60;

function resumable(state: SharedState, proposalId: string, now = Math.floor(Date.now() / 1000)): boolean {
  const row = state.executionJournal?.findByProposal?.(proposalId);
  return row?.state === 'requested' && now - row.startedAt <= RESUME_MAX_AGE_SECONDS;
}

/** An interrupted proposal the resume below would run: young enough, and its kept copy is there or cannot be read yet. */
function willResume(state: SharedState, proposalId: string): boolean {
  if (!resumable(state, proposalId)) return false;
  if (!state.approvedArgs || !state.approvedArgs.ready()) return true;
  const hash = state.proposalSubmissions.get(proposalId)?.toolArgsHash;
  return !!hash && !!state.approvedArgs.get(proposalId, hash);
}

/** The journal detail of a `requested` row closed as not run because the gateway stopped before running it. */
export const STOPPED_BEFORE_RUN = 'stopped-before-run';

/**
 * The gateway stopped between the ticket and the run and does not resume it: too old to run (RESUME_MAX_AGE_SECONDS), or no
 * readable kept copy of the approved arguments exists (#406); a later check of a row closed so says the same. One sentence for
 * both, true for both. Approved 2026-12-30 (text round addendum 2, E5 B); it replaces item 29.1's "too old" sentence. 2027-01-01:
 * the issued ticket stays counted and a new attempt counts again (the Authority Server never gives a count back), said too.
 * Exported for its test.
 */
export function stoppedBeforeRunningText(proposalId: string): string {
  return `Proposal ${proposalId} was approved and its ticket was issued, but this gateway stopped before running it — nothing ran. ` +
    'That ticket still counts against the mandate\'s limits. A new attempt needs a new request and approval, and counts again.';
}

/**
 * The gateway stopped between the ticket and the run, and the Authority Server does not hand the issued ticket back (row 33,
 * 2026-12-28). Its words are the same as stoppedBeforeRunningText's (E5, owner-approved), kept identical on purpose.
 */
function notHandedBackText(proposalId: string): string {
  return `Proposal ${proposalId} was approved and its ticket was issued, but this gateway stopped before running it — nothing ran. ` +
    'That ticket still counts against the mandate\'s limits. A new attempt needs a new request and approval, and counts again.';
}

/** What the poll sweep remembers in one process: proposals it is done with, and how often it tried the others. */
export interface RecoveryMemo { done: Set<string>; tries: Map<string, { n: number; at: number }> }
export const newRecoveryMemo = (): RecoveryMemo => ({ done: new Set(), tries: new Map() });
/** A proposal whose resumption keeps failing (the Authority Server will not replay, a connector stays down) is left after this many tries per process. */
const RESUME_TRIES = 5;
/** Between two tries: a connector that is still starting (a first install, credentials arriving) gets minutes, not seconds. */
export const RESUME_TRY_EVERY_MS = 60_000;

/**
 * Row 33, the poll tick: proposals this gateway asked a ticket for and never started (a `requested` row, younger than
 * RESUME_MAX_AGE_SECONDS) whose Authority Server status is now `executed` are run through `run` (the one executor).
 * A proposal still `committed` is the normal loop's; one that is refused, rejected, expired or gone is left alone. One
 * that is still `requested` after a try (not reachable, connector not up, no replay) is tried again once a minute, at
 * most RESUME_TRIES times in this process.
 */
export async function recoverInterruptedProposals(
  state: SharedState,
  run: (proposal: SPProposal) => Promise<ExecutionResult>,
  memo: RecoveryMemo,
  log: (line: string) => void = (l) => console.error(l),
  now: () => number = Date.now,
): Promise<void> {
  const journal = state.executionJournal;
  if (!journal?.getAll) return;
  const ids = new Set<string>();
  for (const row of journal.getAll()) {
    if (row.state === 'requested' && row.proposalId) ids.add(row.proposalId);
  }
  for (const id of ids) {
    if (memo.done.has(id)) continue;
    // Too old to run by itself: closed as not run (re-check R2 F2), so every later check and the Tickets page say
    // nothing ran. Only once the Authority Server says the ticket was issued (`executed`): a proposal still
    // `committed` (the first ticket request never arrived) is the normal loop's and keeps its row; one not reachable
    // now is asked again on the next tick (review of #410, F1).
    // The close itself goes through `run` (the one executor; executeCommitted closes a too-old row): a resume of the same
    // proposal that started before the row turned 24 h old finishes first, and its row is then no longer `requested`
    // (review of #410, low 3).
    if (!resumable(state, id)) {
      let old: SPProposal | null;
      try { old = await state.spClient.getProposalById(id); } catch { continue; }
      if (old?.status === 'committed') continue;
      if (old?.status !== 'executed') { memo.done.add(id); continue; }
      let closed: ExecutionResult | undefined;
      try { closed = await run(old); } catch { /* the row stays as it is; logged below */ }
      // held back because the Authority Server's protocol versions are not confirmed: asked again on a later tick
      if (closed?.skipped && state.asVersionRefusal) continue;
      memo.done.add(id);
      const row = journal.findByProposal?.(id);
      log(`[Suveren MCP] Proposal ${id}: its ticket was issued too long ago to run it now; ${row?.state === 'failed' && row.outcome === 'not_run' ? 'closed as not run' : `left as ${row?.state ?? 'no record'}`}.`);
      continue;
    }
    const tried = memo.tries.get(id);
    if (tried && now() - tried.at < RESUME_TRY_EVERY_MS) continue;
    let proposal: SPProposal | null;
    try {
      proposal = await state.spClient.getProposalById(id);
    } catch {
      continue; // not reachable now: the next tick asks again
    }
    if (proposal?.status === 'committed') continue;
    if (proposal?.status !== 'executed') { memo.done.add(id); continue; }
    log(`[Suveren MCP] Proposal ${id}: its ticket was issued but this gateway stopped before running it; resuming.`);
    let result: ExecutionResult | undefined;
    try {
      result = await run(proposal);
    } catch (err) {
      log(`[Suveren MCP] Proposal ${id}: resuming failed (${err instanceof Error ? err.name : 'error'})`);
    }
    // B1: held back because the Authority Server's protocol versions are not confirmed. Nothing was asked and nothing ran;
    // like an unreachable server this spends no try, so the proposal still runs once the versions are confirmed. The time
    // is kept, so it is still tried at most once a minute.
    if (result?.skipped && state.asVersionRefusal) { memo.tries.set(id, { n: tried?.n ?? 0, at: now() }); continue; }
    // Waiting for the vault key (the kept copy cannot be read yet): no try spent, so it runs once the key is there.
    if (state.approvedArgs && !state.approvedArgs.ready()) { memo.tries.set(id, { n: tried?.n ?? 0, at: now() }); continue; }
    // A fixed label only, from the journal (the result's text can carry what the connector answered).
    const after = journal.findByProposal?.(id)?.state;
    if (after !== 'requested') {
      memo.done.add(id);
      log(`[Suveren MCP] Proposal ${id}: resumed — ${after === 'done' ? 'ran' : `not run (${after ?? 'no record'})`}`);
      continue;
    }
    const tries = (tried?.n ?? 0) + 1;
    memo.tries.set(id, { n: tries, at: now() });
    if (tries >= RESUME_TRIES) {
      memo.done.add(id);
      log(`[Suveren MCP] Proposal ${id}: not resumed after ${tries} tries; a check by id still says it did not run.`);
    }
  }
}

/**
 * What really happened to a proposal the AS reports as executed. The AS marks
 * "executed" when it issues the ticket — before the action runs — so the
 * gateway's own execution journal decides what to say. Null when this
 * gateway holds no failed / unfinished record (then the AS status stands).
 */
function localOutcomeOfExecuted(proposal: SPProposal, state: SharedState): { text: string; isError: boolean } | null {
  const entry = state.executionJournal?.findByProposal?.(proposal.id);
  // v0.8: `requested` = the ticket was asked for and nothing started — no
  // local outcome to report; the AS status stands.
  if (!entry || entry.state === 'requested') return null;
  const integration = proposal.tool.split('__')[0];
  if (entry.state === 'done') {
    // 2026-10-13 fix: this used to return null here unconditionally, so a
    // LATER check-pending-commitments(proposal_id) call fell through to the
    // AS's own (always-null) `executionResult` field and said "the gateway
    // did not retain its output" — on a SUCCESSFUL execution, not just a
    // failed one. The execution result store (execution-result-store.ts) is
    // the gateway's own retained copy of what the tool actually returned;
    // null here only when this row predates that store, or the vault is
    // still locked — in which case the AS-field fallback below stands.
    const stored = state.executionResults?.get(proposal.id);
    if (!stored || !stored.ok) return null;
    return {
      text: `Proposal ${proposal.id} was approved and executed.\nResult: ${stored.text}`,
      isError: false,
    };
  }
  if (entry.state === 'failed') {
    // The execution journal is the only place that stores WHY (row.detail) —
    // the connector's own refusal text, or why AU4 called it stale. Without
    // it, a LATER check-pending-commitments(proposal_id) call (this
    // function) said only THAT it was refused/changed, dropping the reason
    // the FIRST call's own response showed — someone reading only this later
    // check never learns it. Prefer the execution result store's full text
    // (up to 16 KB) over the journal's own short, capped `detail` when both
    // exist — same reason the store exists at all.
    const stored = state.executionResults?.get(proposal.id);
    const detail = (stored && !stored.ok ? stored.text : undefined) ?? entry.detail;
    const reasonSuffix = detail ? `\nReason: ${detail}` : '';
    return {
      text: entry.outcome === 'as_refused'
        // 2026-10-12 fix — the AS itself refused this proposal's ticket (a
        // bound exceeded after approval), not the connector: never say
        // EXECUTED for it. Only reached via this LOCAL journal row when an
        // older/not-yet-fixed AS still reports `status: 'executed'` here —
        // see checkPendingCommitmentsHandler's `refused` branch below for
        // the normal (fixed-AS) path, which reads the AS's own status/
        // refusal fields directly.
        ? `Proposal ${proposal.id} was approved, but the Authority Server refused its ticket — nothing ran. ` +
          `Do not retry the same values; ask the person (e.g. for a higher limit).${reasonSuffix}`
        // this gateway's own last guard refused to use a ticket the Authority Server issued: nothing ran, and it is closed
        // the gateway stopped between the ticket and the run, and did not resume it (no kept copy, or too old)
        : entry.outcome === 'not_run' && entry.detail === STOPPED_BEFORE_RUN
        ? stoppedBeforeRunningText(proposal.id)
        : entry.outcome === 'not_run'
        ? `Proposal ${proposal.id} was approved, but this gateway did not run it — nothing ran in ${integration}. ` +
          `A new attempt needs a new request and approval. ${NOT_RUN_TELL}` // approved 2026-12-23
        : entry.outcome === 'refused'
        ? `Proposal ${proposal.id} was approved, but ${integration} answered with an error. Whether the action ran is unknown. ` +
          `Before asking again, check with a read in ${integration} whether it happened. A new attempt needs a new request and a new approval.${reasonSuffix}`
        // 'changed' covers a changed record AND a changed attachment/inserted
        // value (AU4 + documents by reference); the Reason line says which.
        // Wording A, signed off by maintainer 2026-11-05 (A14 found the old line
        // blaming the email connector for a changed ERP PDF).
        : entry.outcome === 'changed'
        ? `Proposal ${proposal.id} was approved, but running it was refused — nothing was done. ` +
          `A new attempt needs a new request and approval.${reasonSuffix}`
        : `Proposal ${proposal.id} was approved, but running it failed — whether anything happened in ${integration} is unknown. ` +
          `Check ${integration} before trying again; a new attempt needs a new request and approval.${reasonSuffix}`,
      isError: true,
    };
  }
  return {
    // Approved 2026-12-30 (text round addendum 2, E2 A).
    text: `Proposal ${proposal.id} was approved and started, but this gateway stopped before it learned the result, so it is not known whether it happened. ` +
      `Do not call the tool again. Check with a read in ${integration} whether it happened, then tell the person.`,
    isError: false,
  };
}

/** Upper bound for `wait_seconds` — below the tool-call time limit of common AI apps. */
export const MAX_WAIT_SECONDS = 50;
const WAIT_POLL_MS = 2000;

/**
 * Look a proposal up and, when asked to, WAIT (at most MAX_WAIT_SECONDS) while
 * it is still pending — so an AI can stay "on the line" until the person
 * decides instead of ending its turn and needing a "carry on" (maintainer,
 * 2026-10-19). Returns as soon as the status is anything but pending; never
 * decides anything itself.
 */
export async function getProposalWaiting(
  get: (id: string) => Promise<SPProposal | null>,
  id: string,
  waitSeconds: number | undefined,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => number = Date.now,
): Promise<SPProposal | null> {
  const waitMs = Math.min(Math.max(Number(waitSeconds) || 0, 0), MAX_WAIT_SECONDS) * 1000;
  const deadline = now() + waitMs;
  let match = await get(id);
  while (match && match.status === 'pending' && now() < deadline) {
    await sleep(Math.min(WAIT_POLL_MS, deadline - now()));
    match = await get(id);
  }
  return match;
}

/**
 * How many different approvers the mandate this proposal runs under needs: its signed `above_cap_approvals`, an integer of at least 1,
 * from the mandate THIS gateway submitted the proposal under (its own submission record, never "the newest") and only from a mandate that
 * stands on its owner's grant (the same gate the decision check uses). The blobs come from the attestation cache; their signature is not
 * checked again here, so this number is used for the words only: nothing runs or is refused on it (the decision check itself counts).
 * Undefined when any of that is not known.
 */
async function signedApprovalsNeeded(state: SharedState, p: { id: string; authorizationId: string }): Promise<number | undefined> {
  try {
    const auth = state.cache?.getAllAuthorizations?.().find(a => a.authorizationId === p.authorizationId);
    const mandateId = state.proposalSubmissions?.get?.(p.id)?.mandateId;
    if (!auth || !mandateId) return undefined;
    let blobs: ReadonlyArray<{ blob: string }> = auth.attestations;
    const g = await makeGrantGate({ sp: state.spClient, cp: controlPlaneDevice })({ authorizationId: p.authorizationId, attestations: auth.attestations });
    if (!g.ok) return undefined;
    if (!g.skipped) blobs = auth.attestations.filter(a => g.granted.some(x => x.blob === a.blob));
    const n = signedMandateFacts(blobs, mandateId)?.aboveCapApprovals;
    return typeof n === 'number' && Number.isInteger(n) && n >= 1 ? n : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the AI is told about a proposal that is still waiting for approval: who is outstanding, in counts (never account ids).
 * One text for a lookup by id and for the listing with no id, so the two never differ. Reads only; it never runs anything.
 */
async function pendingProposalText(state: SharedState, match: SPProposal): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  // pending — say precisely who is still outstanding.
  const waitingOn = (match.pendingApprovers?.length ?? 0) > 0
    ? match.pendingApprovers!.filter(u => !(u in (match.approvedBy ?? {})))
    : match.pendingDomains.filter(d => !(d in match.committedBy));
  const done = (match.pendingApprovers?.length ?? 0) > 0
    ? Object.keys(match.approvedBy ?? {})
    : Object.keys(match.committedBy);
  // Above-cap proposals list their approvers by account id, which the AI never gets: counts only. Several colleagues must
  // approve (the mandate's signed `above_cap_approvals`): say how many are needed and how many more, not a list that reads as
  // "all of them". Only when the mandate is known here.
  if ((match.pendingApprovers?.length ?? 0) > 0) {
    const needed = await signedApprovalsNeeded(state, match);
    const approved = done.length;
    // Who can still decide is the Authority Server's own list (`pendingApprovers`), less those who already did. In a team the
    // Mandate Owner never counts (the signed list may name them); outside a team they may be the one approver. Same rule as the
    // text when the proposal is filed (tool-proxy.ts), so the two never disagree.
    const teamAuth = state.cache?.getAllAuthorizations?.().find(a => a.authorizationId === match.authorizationId);
    const inTeam = teamAuth ? state.cache?.isTeamGroup?.(teamAuth.groupId) === true : false;
    const stillOpen = eligibleReviewers(waitingOn, inTeam ? [match.createdBy] : []);
    const w = `${stillOpen.length} colleague${stillOpen.length === 1 ? '' : 's'}`;
    const rest = Math.max(0, (needed ?? 0) - approved);
    // Approved 2026-12-23 (owner, option B): the counts and who cannot, no account ids.
    // never "any of 0 colleagues"
    const more = stillOpen.length === 0
      ? 'Nobody who may approve this is on the team\'s member list any more, so it cannot be approved. Tell the person; they decide who approves it now.' // approved 2026-12-23
      : needed !== undefined && needed > 1
        ? `${approved} of ${needed} approvals done. ${rest === 1 ? 'One more colleague' : `${rest} more colleagues`} must approve; any of ${w} can. The person who asked cannot.`
        : needed === 1
          ? `1 approval is needed; any of ${w} can give it. The person who asked cannot.`
          : `Still waiting on ${w}`;
    // A `review` mandate above the team's cap (protocol 0.8, Group roles, rule 7): the colleagues AND the person decide.
    // A fact line in the form of "Approved by:" (text round 2027-01-01).
    const ownerOpen = (match.pendingDomains ?? []).some(d => !(d in (match.committedBy ?? {})));
    const owner = ownerOpen ? 'Still needed: the person\'s own approval.\n' : '';
    // The colleagues' part is done and only the person's decision is open: say that, not "nobody can approve".
    if (ownerOpen && approved > 0 && (needed === undefined || approved >= needed)) {
      return {
        content: [{
          type: 'text' as const,
          text: `Proposal ${match.id} is PENDING — awaiting approval, nothing has run.\n` +
            `Approved by: ${approved} colleague${approved === 1 ? '' : 's'}\n` + owner +
            `Wait for the human to approve; do not re-submit the tool call.`,
        }],
      };
    }
    return {
      content: [{
        type: 'text' as const,
        text: `Proposal ${match.id} is PENDING — awaiting approval, nothing has run.\n` +
          `Approved by: ${approved === 0 ? 'nobody yet' : `${approved} colleague${approved === 1 ? '' : 's'}`}\n` +
          `${more}\n` + owner +
          `Wait for the human to approve; do not re-submit the tool call.`,
      }],
    };
  }
  return {
    content: [{
      type: 'text' as const,
      text: `Proposal ${match.id} is PENDING — awaiting approval, nothing has run.\n` +
        `Approved by: [${done.join(', ') || 'nobody yet'}]\n` +
        `Still waiting on: [${waitingOn.join(', ')}]\n` +
        `Wait for the human to approve; do not re-submit the tool call.`,
    }],
  };
}

export function checkPendingCommitmentsHandler(
  state: SharedState,
  integrationManager?: IntegrationManager,
) {
  return async (args: { proposal_id?: string; wait_seconds?: number }) => {
    if (!state.spClient.isUnlocked()) {
      return { content: [{ type: 'text' as const, text: await lockedNoticeNow('check commitments', state.spClient.getLockReason() ?? 'restart', state.spClient.url) }] };
    }
    try {
      if (args.proposal_id) {
        // Look the proposal up BY ID, not through the committed list. The old
        // path searched only `status=committed`, so pending, executed,
        // rejected, expired and a mistyped id all produced the same "still
        // pending or not found" — four states, one answer, useful for at most
        // one of them. An agent reads this and decides whether to wait, retry,
        // or stop; the ambiguity invited retrying work that had already run.
        const match = await getProposalWaiting(
          (id) => state.spClient.getProposalById(id),
          args.proposal_id,
          args.wait_seconds,
        );

        if (!match) {
          return {
            content: [{
              type: 'text' as const,
              text: `No proposal with id ${args.proposal_id} — check the id. ` +
                `Do NOT retry the original tool call: if a proposal was created, it still exists ` +
                `under its own id, and calling the tool again would create a second one.`,
            }],
          };
        }

        // Ready to run — this call is what executes it.
        if (match.status === 'committed') {
          const { text, isError } = await runCommitted(match, state, integrationManager);
          return {
            content: [{ type: 'text' as const, text }],
            ...(isError ? { isError: true } : {}),
          };
        }

        if (match.status === 'executed') {
          // Row 33: this gateway asked for the ticket and stopped before anything started. It runs now, under the
          // original ticket the Authority Server gives back (see executeCommitted).
          // Or it is running in this process right now: its real result, never "the gateway stopped" (review of #425, H1).
          if (runningHere.has(match.id) || installedExecutor?.pending.includes(match.id) || interruptedBeforeStart(state, match.id)) {
            const { text, isError } = await runCommitted(match, state, integrationManager);
            return {
              content: [{ type: 'text' as const, text }],
              ...(isError ? { isError: true } : {}),
            };
          }
          const local = localOutcomeOfExecuted(match, state);
          if (local) {
            return {
              content: [{ type: 'text' as const, text: local.text }],
              ...(local.isError ? { isError: true } : {}),
            };
          }
          const result = match.executionResult
            ? `\nResult: ${JSON.stringify(match.executionResult, null, 2)}`
            : ' The action ran; the gateway did not retain its output.';
          return {
            content: [{
              type: 'text' as const,
              text: `Proposal ${match.id} was approved and has already been EXECUTED — ` +
                `it is finished, do not call the tool again.${result}`,
            }],
          };
        }

        // 2026-10-12 fix — the Authority Server refused this proposal's
        // ticket AFTER it was approved (a bound exceeded; see
        // docs/architecture.md §3.4 on the AS). Distinct from `rejected`
        // (a human decision before commit) and `executed` (the AS's own
        // status, is never wrong about this once fixed): read straight off
        // the AS's own `refusal` field — backend truth, no local lookup
        // needed for a fixed AS. Never EXECUTED for it.
        if (match.status === 'refused') {
          // The mandate died while the proposal waited: it was never approved, so "was approved" would be false.
          const ended = endedFromRefusal(match.refusal?.code);
          if (ended) {
            return { content: [{ type: 'text' as const, text: mandateEndedProposalText(match.id, ended) }], isError: true };
          }
          // Closed because too few people who may approve it are left (AS 0.6.1: also a request that was still WAITING, so never
          // "was approved"), or an approval came from someone who left the team: the Authority Server's reason and the one next step.
          const closed = approvalClosedText(match.id, match.refusal);
          if (closed) return { content: [{ type: 'text' as const, text: closed }], isError: true };
          const detail = match.refusal ? match.refusal.message : 'a bound was exceeded';
          return {
            content: [{
              type: 'text' as const,
              text: `Proposal ${match.id} was approved, but the Authority Server refused its ticket — ${detail} ` +
                `Nothing ran. Do not retry the same values; ask the person (e.g. for a higher limit).`,
            }],
            isError: true,
          };
        }

        if (match.status === 'rejected') {
          // RJ3 — three outcomes under one status (decisions 1-2 of the
          // 2026-10-11 "Reject or ask for a change" brief). A row with no
          // `outcome` at all predates this feature and reads as 'rejected',
          // same as the AS stores it.
          const by = match.approverRejectedBy ?? match.rejectedBy;
          const outcome = by?.outcome ?? 'rejected';
          const legacyReason = match.approverRejectedBy?.reason;
          const who = by
            ? await resolveWhoLabel(
                state.receiptArchive,
                'domain' in by ? by.domain : by.userId,
                by.userId,
              )
            : 'a person';

          if (outcome === 'change_needed') {
            // PE1 G5 — the note is sealed for the submitter + owner; decrypt
            // it for the AI line (legacy plaintext rows pass through).
            const note = await decryptRejectionNote(by);
            return {
              content: [{
                type: 'text' as const,
                // [Suveren gateway]: the gateway's own line, so a connector cannot pass the same sentence off as it (text round item 40 A).
                text: `[Suveren gateway] Proposal ${match.id} was SENT BACK FOR A CHANGE by ${who}: "${note ?? ''}". ` +
                  `The action did not run. You may adjust it and propose again — a new proposal the ` +
                  `person approves again. Do not resend the same values.`,
              }],
            };
          }

          if (outcome === 'replaced') {
            // An AI-proposed mandate or change closed because the person GAVE it (on the card or on their phone): it is this
            // proposal that is in force, not a version of their own. Only the gateway knows (the Authority Server has one word).
            if (match.tool === 'setup__create_mandate' || match.tool === 'setup__change_mandate') {
              const g = await controlPlaneProposalGive(match.id);
              if (g.given || g.waiting) return { content: [{ type: 'text' as const, text: proposalGivenText(match.id, match.tool === 'setup__change_mandate', g) }] };
              // Closed as `replaced` while this gateway knows no give (a restart, given on this computer without a recorded method, an edited version, a phone give not
              // yet in): a mandate may be in force. Never say they signed their own version, that nothing was created, or where.
              return { content: [{ type: 'text' as const, text: closedByPersonText(match.id) }] };
            }
            return {
              content: [{
                type: 'text' as const,
                text: `Proposal ${match.id} was REPLACED: the person signed their own version of this ` +
                  `mandate on the mandate screen. Nothing was created from this proposal. Use the ` +
                  `person's mandate — check list-authorizations.`,
              }],
            };
          }

          const reasonSuffix = legacyReason ? `: "${legacyReason}".` : '.';
          return {
            content: [{
              type: 'text' as const,
              text: `Proposal ${match.id} was REJECTED by ${who}${reasonSuffix} The action did not run ` +
                `and must not be retried. Ask the person before proposing anything similar.`,
            }],
          };
        }

        if (match.status === 'expired') {
          return {
            content: [{
              type: 'text' as const,
              text: `Proposal ${match.id} EXPIRED before it was approved, so the action never ran. ` +
                `Re-submit the tool call if it is still wanted.`,
            }],
          };
        }

        // Pending, but the mandate is dead: it can never be approved. Drop the cached
        // mandate too, so list-authorizations stops offering it.
        if (match.mandateEnded) {
          state.cache.invalidate(match.authorizationId, match.mandateEnded === 'revoked' ? 'MANDATE_REVOKED' : 'MANDATE_EXPIRED');
          return {
            content: [{ type: 'text' as const, text: mandateEndedProposalText(match.id, match.mandateEnded) }],
            isError: true,
          };
        }

        return pendingProposalText(state, match);
      }

      // List all committed proposals (ready for execution or already executed)
      const committed = await state.spClient.getCommittedProposals();
      // Proposals THIS gateway filed that still wait for someone else's approval (a colleague above a team cap, a domain owner). They are
      // not "committed" yet, so the committed list never shows them: without this, an AI that asks with no id is told there is nothing
      // pending while its own request waits. Each is read from the Authority Server by id and told the same way as a lookup by id.
      const committedIds = new Set(committed.map(p => p.id));
      const waiting: string[] = [];
      const submitted = [...new Set((state.proposalSubmissions?.list?.() ?? []).map(x => x.proposalId))].slice(-20);
      const nowSec = Math.floor(Date.now() / 1000);
      for (const id of submitted) {
        if (committedIds.has(id)) continue;
        let p: SPProposal | null = null;
        try { p = await state.spClient.getProposalById(id); } catch { continue; }
        // A request the Authority Server closed because of who may approve it (too few left, or an approval from someone who left): told
        // as closed (the AI was told it waits, or it waited to run), for a day after the close and never past the time it would have waited.
        const closed = p && p.status === 'refused' ? approvalClosedText(p.id, p.refusal) : undefined;
        if (p && closed) {
          const closedAt = typeof p.refusal?.at === 'number' ? p.refusal.at : nowSec;
          if (!(p.expiresAt > 0 && p.expiresAt <= nowSec) && nowSec - closedAt < CLOSED_LISTED_FOR_S) waiting.push(closed);
          continue;
        }
        // one read each; other finished ones (executed, refused, rejected, expired) are skipped, and nothing here runs a proposal
        if (!p || p.status !== 'pending') continue;
        if (p.mandateEnded) continue;
        const t = (await pendingProposalText(state, p)).content[0]?.text;
        if (t) waiting.push(t);
      }
      if (committed.length === 0) {
        if (waiting.length > 0) {
          return { content: [{ type: 'text' as const, text: waiting.join('\n\n') }] };
        }
        return {
          content: [{
            type: 'text' as const,
            text: 'No pending commitments. All proposals are either still awaiting domain owner review, expired, or already executed.',
          }],
        };
      }

      // A committed proposal with no local submission record will not be
      // executed here (see executeCommitted's skip path) — visible in the
      // list so an approved-but-nothing-happened proposal is never a silent
      // mystery to whoever is watching for it.
      const lines = committed.map(p => {
        const base = `${p.id}: tool=${p.tool}, status=${p.status}, committed=[${Object.keys(p.committedBy).join(',')}]`;
        if (p.status === 'committed' && !state.proposalSubmissions.get(p.id)) {
          return `${base} — SKIPPED HERE: ${buildSkippedProposalNote(p.id)}`;
        }
        return base;
      });

      return {
        content: [{
          type: 'text' as const,
          text: `Proposals with commitments:\n${lines.join('\n')}` + (waiting.length > 0 ? `\n\n${waiting.join('\n\n')}` : ''),
        }],
      };
    } catch (err) {
      return {
        content: [{
          type: 'text' as const,
          text: `Failed to check commitments: ${aiErrorMessage(err)}`,
        }],
        isError: true,
      };
    }
  };
}

/** The AI's line for its mandate (or change) proposal that the person gave (Touch ID, Windows Hello, their unlock password or their phone). */
export function proposalGivenText(id: string, isChange: boolean, g: { given?: { authorizationId: string; via?: GiveVia }; waiting?: boolean }): string {
  const what = isChange ? 'the change you proposed' : 'the mandate you proposed';
  return g.given
    ? `Proposal ${id} was GIVEN: the person gave ${what}${givenWithPhrase(g.given.via)}, exactly as proposed. It is in force now as ${g.given.authorizationId}. Check list-authorizations before you use it.`
    : `Proposal ${id} was GIVEN on the person's phone: ${what} comes into force in a moment. Check list-authorizations shortly before you use it.`;
}
