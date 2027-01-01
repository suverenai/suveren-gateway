/**
 * Tool Proxy — Suveren gating wrapper for proxied tool calls.
 *
 * Wraps downstream MCP tool calls with Suveren authorization verification.
 * ALL tools require authorization — no ungated access.
 *
 * - Read-only tools (category: "read") require a matching authorization
 *   but skip execution context verification.
 * - Write tools require full execution context verification against bounds.
 */

import type { IntegrationManager, DiscoveredTool } from './integration-manager';
import { CONNECTOR_CALL_FAILED } from './integration-manager';
import type { SharedState, EnrichedAuthorization } from './shared-state';
import { AS_VERSIONS_WAIT_MS } from './shared-state';
import { lockedNoticeNow } from './locked-notice-now';
import type { DenialReason, DenialKind } from './denial-log';
import { SPReceiptError, SPProposalError, asRetryLaterMessage } from './sp-client';
import { directCallAboveCap, controlPlaneDevice, signedMandateFacts } from './device-decisions';
import { eligibleReviewers } from './approver-count';
import { makeGrantGate, type GrantGate } from './mandate-grants';
import { isCommitmentDowngrade, AsKeyMismatchError } from './attestation-cache';
import { ArchiveWriteError } from './receipt-archive';
import { appendVerificationFooter, shouldAttachFooter, stripOwnTrailingFooter, markLikeLine, markLikeLineRefusalText, messageTextProblem, trimMessageText, addedLinePreview } from './receipt-footer';
import { computeContentBinding, attachTicketId } from './content-binding';
import { unclassifiedArgs, sealedArgsRefusalText } from './sealed-args';
import { applySettingArgs, settingArgsRefusalText } from './setting-args';
import { completeAfterRun, hashToolArgs } from './execution-journal';
import { proposalRate, proposalRateRefusalText, rateSpanText } from './proposal-rate';
import { computeSubmissionPreviewHash, failedBlockingChecks, getToolDisplayHints } from './preview';
import { GATEWAY_VERSION } from './client-version';
import { blockingRefusalReason } from './checks';
import { stripSourceLink, createdRecordsOf } from './request-context';
import { candidatesAllowingAttachments, isAttachmentSourceAllowed, attachmentSourcesField, attachmentSourcesValue } from './attachment-policy';
import {
  resolveAttachmentsAndInserts,
  finalizeAttachmentsForExecution,
  ATTACHMENTS_SEALED_META_KEY,
  stripAttachmentsSealedMeta,
} from './attachment-resolution';
import { validateDocumentReferences, validateInsertReferences } from './attachment-reference';
import { attachmentNotAllowedText, refusalNextStep, usedUpLimitText, pickerCard, howToGetMandate, onHoldRefusal } from './guidance';
import { givenOnRemovedDevice } from './kept-gates';
import { setupMandateFacts, newestProfileOf, withSignWay } from './guidance-runtime';
import { verifyTicket, TicketBindingMismatchError, mandateForTicket } from './ticket-verify';
import { wireExecutionContext as hapWireExecutionContext, checkExecutionValues, missingSumFields } from '@hap/core';
import { notifyControlPlane } from './cp-notify';
import { resolveWhoLabel, UNKNOWN_DECIDER } from './who-label';
import { getIdentityDirectory } from './report/identity';
import { encodeOutgoingArgs } from './arg-encoding';
import { checkAddressArgs, addressRefusalText } from './address-safety';
import { safeName, whoPhrase } from './safe-name';
import { onOwnServer } from './own-server-admin';
import { completeMappingArgs, injectComputedArgs, mappingRefusalText, MappingRefusal } from './time-mapping';
import { normalizeIncomingArgs } from './arg-normalization';
import { selectAuthorization } from './scope-specificity';
import { coerceDeclaredNumericFields } from './numeric-execution';
import { type ExecutionMappingValue } from './tool-gating-types';
// One implementation, shared with the phone approval app (device-keys plan 8): packages/hap-core/src/execution-mapping.ts.
import { applyMapping, mapExecutionArgs, listItems, type MappingEntry } from '@hap/core/execution-mapping';
export { applyMapping, mapExecutionArgs };
import {
  boundsSatisfyReadGate,
  resolveAgeBoundField,
  maxReadAgeDays,
  parseMessageTimestamp,
  isOlderThanMaxAge,
  getByDottedPath,
  firstParsableDate,
  renderAgeConstraint,
  clampAgeFloor,
  composeReadQuery,
  detectAgeConflict,
  readToolIsGoverned,
  allowedResources,
  deniedResources,
  filterItemsByResource,
  hasBlockedValue,
  type BoundsSchemaLike,
} from './read-gate';
import { getProfile, listProfiles, ContentBindingError } from '@hap/core';
import { readRefusal } from '@hap/core/refusal';
import { unmetForAction, atLeastOneExecutionRefusal, boundGovernsActions } from '@hap/core/scope-rules';
import { randomUUID } from 'node:crypto';
import { isSimulationMode, manifestIsSimulated } from './simulation-mode';
import { getManifest } from './manifest-loader';
import { sourceTitle } from './guidance';
import { sanitizeDescription, checkedReadShape, refusedArgNames, toolActs } from './connector-limits';

/** The card the mandate picker shows for this tool's connector and area ("ERP — Invoicing" for a connector with several areas). */
/**
 * N-22: an action that runs on its own and whose call to the connector threw: the gateway's "The call to the connector failed: …" line
 * says only what happened; here, where it is known to be an action, the rest is added once.
 */
export function actionRunUnknown<T extends { content?: unknown; isError?: unknown }>(result: T): T {
  const first = Array.isArray(result.content) ? (result.content[0] as { type?: string; text?: unknown } | undefined) : undefined;
  if (!result.isError || first?.type !== 'text' || typeof first.text !== 'string' || !first.text.startsWith(CONNECTOR_CALL_FAILED)) return result;
  const text = `${first.text}. Whether the action ran is unknown. Check with a read before you try again.`;
  return { ...result, content: [{ ...first, text }, ...(result.content as unknown[]).slice(1)] };
}

function cardNameOf(tool: DiscoveredTool): string | undefined {
  const m = getManifest(tool.integrationId);
  return m && tool.gating?.profile ? pickerCard(m as never, tool.gating.profile, areaName) : m?.name;
}

/** A document kind by the name the mandate form shows ("Saved files"), from its connector's manifest. */
function sourceTitleOf(connector: string, kind: string): string {
  return sourceTitle(kind, getManifest(connector)?.documents?.[kind]);
}

/**
 * PE1 G4: some recipients the submission wanted to reach had no registered end-to-end key, so the proposal's content was sealed
 * for everyone ELSE only (the submission itself is never blocked on this). Tells the AI who: a display name where this gateway
 * knows one from its own records, made safe (safe-name.ts: the names come from disclosures the Authority Server relays), else
 * the person is counted. Never an id.
 */
async function unreadableForNote(unreadableFor: string[], state: SharedState): Promise<string> {
  if (unreadableFor.length === 0) return '';
  const labels = await Promise.all(
    [...new Set(unreadableFor)].map(async (id) => {
      const l = await resolveWhoLabel(state.receiptArchive, id, id);
      return l === UNKNOWN_DECIDER || l === id ? undefined : l;
    }),
  );
  return `\nNote: ${whoPhrase(labels)} cannot read this proposal's content yet — no device of theirs has registered an end-to-end key.`;
}

/**
 * A ticket was issued (the Authority Server counted it) and the action did not run. The Authority Server never gives a count
 * back (protocol 0.8, Execution Context Schema rule 6), so a new try is a new ticket and counts again (text round 2027-01-01).
 */
export const TICKET_COUNTED_NOT_RUN = 'The ticket was issued and stays counted against the mandate\'s limits. Trying again is a new action and counts again.';

/**
 * The reader codes that are ALARMS (control-plane lib/device-readers.ts `ALARM_CODES`; a test keeps the two equal): the Authority
 * Server served something about the person's devices this gateway does not accept.
 */
export const READER_ALARM_CODES: ReadonlySet<string> = new Set(['chain_invalid', 'chain_fork', 'chain_rollback', 'head_mismatch', 'chain_missing', 'not_a_team_member']);
/** Known outages: the Authority Server or the gateway's own session could not be used right now. */
const READER_OUTAGE_CODES: ReadonlySet<string> = new Set(['as_unreachable', 'not_signed_in']);
/** The person's chain is valid and names no active device. */
const READER_NO_DEVICE_CODES: ReadonlySet<string> = new Set(['no_active_device']);
// Everything else is NEUTRAL: the answer about the person could not be used, and the gateway cannot tell why. That includes
// as_answer_invalid, device_key_invalid (a device key in the chain that does not decode) and no_reading_key (content-crypto.ts:
// no legacy key, one that does not decode, or an answer that names another DID), and any code this gateway does not know.

/**
 * Device keys, step 8: readers that got no wrap. The AI is told, as facts, who is affected by a security warning, who could
 * not be reached right now, whose answer could not be used, and who has no device yet (independent reviews 2027-01-01): the
 * person's card names who cannot read the proposal but not why (it gets the readers' DIDs, not the codes). The gateway never
 * says there is no security problem: it does not know that. `names`: DID → display name from this gateway's own records, made
 * safe (safe-name.ts); otherwise the person is counted, never named by a DID.
 */
export function unreadableReadersNote(readers: Array<{ did: string; code: string }> | undefined, names: ReadonlyMap<string, string> = new Map()): string {
  if (!readers || readers.length === 0) return '';
  const group = (pick: (code: string) => boolean): { who: string; codes: string } | null => {
    const rs = readers.filter((r) => pick(r.code));
    if (rs.length === 0) return null;
    const dids = [...new Set(rs.map((r) => r.did))];
    return { who: whoPhrase(dids.map((d) => names.get(d))), codes: [...new Set(rs.map((r) => r.code))].join(', ') };
  };
  const alarm = group((c) => READER_ALARM_CODES.has(c));
  const outage = group((c) => READER_OUTAGE_CODES.has(c));
  const noDevice = group((c) => READER_NO_DEVICE_CODES.has(c));
  const neutral = group((c) => !READER_ALARM_CODES.has(c) && !READER_OUTAGE_CODES.has(c) && !READER_NO_DEVICE_CODES.has(c));
  const n = new Set(readers.map((r) => r.did)).size;
  return `\nNote: ${n === 1 ? '1 person who should see this proposal cannot' : `${n} people who should see this proposal cannot`} read its content.` +
    (alarm ? ` Security warning for ${alarm.who}: this gateway did not accept what the Authority Server sent about their devices, so the proposal was not shared with them (${alarm.codes}).` : '') +
    (outage ? ` Could not be reached right now: ${outage.who} (${outage.codes}).` : '') +
    (neutral ? ` No usable answer about ${neutral.who} (${neutral.codes}). The cause is unknown.` : '') +
    (noDevice ? ` Has no device yet that can open it: ${noDevice.who} (${noDevice.codes}).` : '') +
    ' Tell the person who is affected and why. The approval page names who cannot read it, not why.';
}

/** The display names this gateway knows for these DIDs, from its own verified records (report/identity); none when unknown. */
async function readerNames(state: SharedState, readers: Array<{ did: string }> | undefined): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!readers || readers.length === 0 || !state.receiptArchive) return out;
  try {
    const dir = await getIdentityDirectory(state.receiptArchive);
    for (const r of readers) { const name = safeName(dir.names.get(r.did)); if (name) out.set(r.did, name); }
  } catch { /* no names: counted, not named */ }
  return out;
}

/**
 * Device keys, step 8 (plan 5): what the card needs beyond the arguments, from the gateway's OWN data only: the
 * connector's display rules for this tool, the mapping from arguments to the execution context, the gateway's
 * version. `linked_record` is null until the AU10 snapshot is taken at submission (open). Never the AI's text.
 */
function cardContextOf(
  integrationManager: IntegrationManager,
  tool: { integrationId: string; originalName: string; gating?: { executionMapping?: unknown; staticExecution?: unknown } | null },
  addedLine?: { field: string; text: string } | null,
  /** The clock the gateway mapped the call at: a phone rebuilds a clock-dependent field (days ahead) at the same instant. */
  submittedAtMs?: number,
  completedArgs?: Record<string, unknown>,
): { display: unknown; execution_mapping: unknown; static_execution: unknown; linked_record: unknown; gateway_version: string; added_line?: { field: string; text: string }; submitted_at_ms?: number; completed_args?: Record<string, unknown> } | undefined {
  // The context is optional (the Authority Server may drop it; the card then says so): reading a connector's display
  // rules must never stop a proposal from being filed.
  try {
    return {
      display: getToolDisplayHints(integrationManager, tool.integrationId, tool.originalName) ?? null,
      execution_mapping: tool.gating?.executionMapping ?? {},
      // The manifest's static fields, exactly what the wire execution context starts from (`{ ...staticExecution }`): with the
      // mapping, a phone can rebuild the whole execution context.
      static_execution: tool.gating?.staticExecution ?? {},
      linked_record: null,
      gateway_version: GATEWAY_VERSION,
      ...(submittedAtMs !== undefined ? { submitted_at_ms: submittedAtMs } : {}),
      ...(completedArgs && Object.keys(completedArgs).length > 0 ? { completed_args: completedArgs } : {}),
      // The line the gateway adds at the end of the message text (receipt-footer.ts addedLinePreview), so a phone shows it too. Optional.
      ...(addedLine ? { added_line: addedLine } : {}),
    };
  } catch {
    return undefined;
  }
}

function cardContextArg(
  integrationManager: IntegrationManager,
  tool: { integrationId: string; originalName: string; gating?: { executionMapping?: unknown; staticExecution?: unknown } | null },
  addedLine?: { field: string; text: string } | null,
  submittedAtMs?: number,
  completedArgs?: Record<string, unknown>,
): { cardContext?: NonNullable<ReturnType<typeof cardContextOf>> } {
  const c = cardContextOf(integrationManager, tool, addedLine, submittedAtMs, completedArgs);
  return c ? { cardContext: c } : {};
}

/**
 * The ticket request's `amount`: the value of the execution field the
 * profile's `cumulative_sum` bound reads (`boundType.of`; with several, the
 * first in `keyOrder`) — the field the Authority Server sums and the spec
 * names for the ticket's cumulative `amount` (protocol.md, Ticket Payload).
 * Read from the profile, never from a field called "amount" (charge sums
 * `amount`, purchase `spend`). Undefined when the profile sums nothing or the
 * value is not a number.
 */
export function cumulativeSumValue(
  profile: { boundsSchema?: { keyOrder?: string[]; fields?: Record<string, unknown> } } | undefined,
  execution: Record<string, unknown>,
): number | undefined {
  const fields = profile?.boundsSchema?.fields ?? {};
  const order = [...new Set([...(profile?.boundsSchema?.keyOrder ?? []), ...Object.keys(fields)])];
  for (const key of order) {
    const bt = (fields[key] as { boundType?: { kind?: string; of?: string } } | undefined)?.boundType;
    if (bt?.kind !== 'cumulative_sum' || !bt.of) continue;
    const v = execution[bt.of];
    return typeof v === 'number' ? v : undefined;
  }
  return undefined;
}

/**
 * Exactly one plain email address: one `@`, a non-empty local part and domain,
 * and none of the characters that let one entry carry a second recipient or a
 * display name (comma, semicolon, whitespace, angle brackets, quotes,
 * parentheses, backslash).
 */
const ONE_PLAIN_ADDRESS = /^[^@\s,;<>"'()\\]+@[^@\s,;<>"'()\\]+$/;

/**
 * The first item of a call that breaks its mapping's declared `format`
 * (tool-gating-types.ts `MappingItemFormat`), or null when every item is
 * well-formed. Run before the execution context is built: an item such as
 * "x@evil.com,a@customer.com" would otherwise be joined, counted and
 * domain-checked as one recipient in customer.com. Generic — the argument
 * names and the format come from the manifest.
 */
export function malformedMappedItem(
  executionMapping: Record<string, ExecutionMappingValue>,
  args: Record<string, unknown>,
): { arg: string; item: string; format: string } | null {
  for (const [argName, mapping] of Object.entries(executionMapping)) {
    const value = args[argName];
    if (value === undefined || value === null || typeof mapping === 'string') continue;
    const entries: MappingEntry[] = Array.isArray(mapping) ? mapping : [mapping];
    for (const m of entries) {
      if (m.format !== 'email') continue;
      for (const item of listItems(m, value)) {
        if (!ONE_PLAIN_ADDRESS.test(item)) return { arg: argName, item, format: m.format };
      }
    }
  }
  return null;
}

/**
 * Whether a write argument counts as OMITTED: absent, null, or a scalar string
 * that is empty after trimming. hap-core skips a scope check on an empty value
 * exactly as on an absent one, and the connector then picks its own — so
 * `visibility: ""` is no more a stated value than no `visibility` at all. An
 * explicit empty LIST stays a value (no recipients, no attendees).
 */
export function isOmittedArg(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

function mappedFields(mapping: ExecutionMappingValue): string[] {
  return typeof mapping === 'string' ? [mapping] : (Array.isArray(mapping) ? mapping : [mapping]).map(m => m.field);
}

/**
 * The execution fields that a call leaves EMPTY because an argument mapped to
 * them was omitted ({@link isOmittedArg}): field -> the omitted argument(s). A
 * field another, stated argument or the manifest's staticExecution fills is
 * not listed — an email without `cc` still has its `to`. Pure; the caller
 * decides, per mandate, whether a listed field matters (its scope constrains it).
 */
export function fieldsLeftByAbsentArgs(
  executionMapping: Record<string, ExecutionMappingValue>,
  args: Record<string, unknown>,
  staticExecution: Record<string, unknown> | undefined,
): Map<string, string[]> {
  const filled = new Set<string>(Object.keys(staticExecution ?? {}));
  for (const [argName, mapping] of Object.entries(executionMapping)) {
    if (!isOmittedArg(args[argName])) for (const f of mappedFields(mapping)) filled.add(f);
  }
  const out = new Map<string, string[]>();
  for (const [argName, mapping] of Object.entries(executionMapping)) {
    if (!isOmittedArg(args[argName])) continue;
    for (const f of mappedFields(mapping)) {
      if (filled.has(f)) continue;
      out.set(f, [...new Set([...(out.get(f) ?? []), argName])]);
    }
  }
  return out;
}

/** The scope fields of `context` (a mandate's scope) that constrain one of `left`'s fields. */
export function constrainedButAbsent(
  left: Map<string, string[]>,
  context: Record<string, unknown> | undefined,
): Array<{ field: string; args: string[] }> {
  const hits: Array<{ field: string; args: string[] }> = [];
  for (const [field, args] of left) {
    const v = context?.[field];
    if (v === undefined || v === null || String(v).trim() === '') continue;
    hits.push({ field, args });
  }
  return hits;
}

/** The AI-facing refusal when an omitted argument would leave a scoped field unchecked. */
export function absentArgRefusalText(toolName: string, hit: { field: string; args: string[] }, fieldLabel: string): string {
  const names = hit.args.map(a => `"${a}"`).join(' or ');
  return `Refused: ${toolName} was called without ${names}, but the mandate limits ${fieldLabel}. ` +
    `Without it the connector would pick a value of its own that nobody checked. ` +
    `Call it again and state ${names} explicitly. Nothing ran and no ticket was requested.`;
}

/**
 * The manifest's `argDefaults` (tool-gating-types.ts) filled into an omitted
 * argument ({@link isOmittedArg}: absent, null or a blank string). Returns
 * `args` itself when nothing is filled.
 */
export function withArgDefaults(
  defaults: Record<string, unknown> | undefined,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (!defaults) return args;
  let out = args;
  for (const [name, value] of Object.entries(defaults)) {
    if (!isOmittedArg(args[name])) continue;
    if (out === args) out = { ...args };
    out[name] = Array.isArray(value) ? [...value] : value;
  }
  return out;
}

/** The AI-facing refusal for {@link malformedMappedItem}. Names the entry, says what to do. */
export function malformedItemRefusalText(toolName: string, bad: { arg: string; item: string }): string {
  return `Refused: ${toolName}'s "${bad.arg}" entry ${JSON.stringify(bad.item)} is not one email address. ` +
    `Give one plain address per entry, e.g. ["anna@example.com", "ben@example.com"]. Nothing was sent and no ticket was requested.`;
}

/** Match a short profile name (e.g. "charge") against a full qualified ID (e.g. "github.com/.../charge@0.3") */
export function profileMatches(profileId: string, shortName: string): boolean {
  return profileId === shortName || profileId.includes('/' + shortName + '@') || profileId.endsWith('/' + shortName);
}

/**
 * Item 7 — filter the execution-context values this gateway puts ON THE
 * WIRE (a ticket/proposal request to the AS) down to exactly the fields a
 * `boundType` reads, plus `action_type`. The LOCAL `execution` object (used
 * for the Gatekeeper's own verify() call and selection) is untouched —
 * this is only about what crosses the network.
 *
 * Why: content/0.7/review.md -> "Scope values must not travel in the
 * execution context" — a tool-gating manifest's single `executionMapping`
 * entry can produce BOTH a bound field's value and a scope field's value
 * from the same argument (the two are independently declared per field
 * NAME, never per source), so the full `execution` object routinely
 * carries scope-constrained values (e.g. `currency`, a scope `enum` field
 * on both `charge` and `sales`) the AS has no bound to check them against
 * and no plaintext to compare them to — the AS only ever holds
 * `scope_hash` (protocol.md -> *Scope*). Sending them anyway buys nothing
 * and costs the privacy the bounds/scope split exists to protect; the
 * ledger entry's own proposed rule is exactly this filter. v0.7 itself
 * does not yet REQUIRE this (the AS in #53 simply ignores fields it has no
 * bound for), so this is a safe-and-allowed hardening applied now, not a
 * protocol violation if omitted.
 *
 * Generic and profile-schema-driven (no field names, no per-profile code):
 * the allow-list is exactly the profile's own `boundsSchema` declarations.
 */
export function wireExecutionContext(
  profileId: string,
  execution: Record<string, string | number>,
): Record<string, string | number> {
  // v0.8 (protocol.md → Ticket Request Schema, rules 7–8): only what a bound
  // reads travels. `action_type` travels once, as the request's own
  // `actionType`, and is not repeated here; `_`-prefixed keys are advisory
  // metadata for the Owner Interface and never travel. hap-core's helper is
  // the one definition both this gateway and the Authority Server read.
  const profile = getProfile(profileId);
  if (!profile) return {}; // an unknown profile never fails open to "send everything"
  return hapWireExecutionContext(execution, profile) as Record<string, string | number>;
}

/**
 * Whether a `hideUnlessAuthorized` tool should be listed in `tools/list`,
 * given the COMPLETE authorizations already matched to its profile.
 *
 * Generic by construction — reads the profile's OWN boundsSchema through
 * `boundGovernsActions` (never a connector or bound-field literal in code),
 * the same reading the Authority Server uses to decide what a cumulative
 * bound counts. A tool without the flag is unaffected: always
 * visible once `matchingAuths` is non-empty, exactly as before this existed.
 *
 * "Authorized for display" means: at least one matching mandate sets EVERY
 * cumulative_count bound that applies to this tool's declared action_type to
 * a value > 0. A tool whose action type carries no cumulative_count bound at
 * all has nothing to require, so it is vacuously visible.
 */
/**
 * The cumulative_count bounds of a profile that govern `actionType` (by appliesTo,
 * or all action types when it is absent — boundGovernsActions; never the field name).
 */
function countBoundsFor(profileId: string, actionType: string): string[] | null {
  const fields = getProfile(profileId)?.boundsSchema?.fields;
  if (!fields) return null;
  return Object.entries(fields)
    .filter(([, def]) => def.boundType?.kind === 'cumulative_count')
    .filter(([name, def]) => {
      const applies = boundGovernsActions(name, def);
      return applies === undefined || applies.includes(actionType);
    })
    .map(([name]) => name);
}

/**
 * A count bound of 0 for this action type means the mandate can never allow it —
 * the Authority Server would refuse every ticket. Returns that bound's name, or
 * null when nothing caps the action at zero.
 *
 * Used in selection: with two mandates on one profile (a work mandate with
 * setup_daily_max 0 and a setup mandate with 1), the tiebreak could pick the
 * zero-capped one and the call failed at the AS although another mandate allowed
 * it (found 2026-10-02, hap-e2e simulation-mode). Skipping it locally also gives a
 * clearer refusal than the AS's limit message when no mandate allows the action.
 */
export function zeroCappedBound(
  profileId: string,
  bounds: Record<string, string | number> | undefined,
  actionType: string | undefined,
): string | null {
  if (typeof actionType !== 'string') return null;
  const names = countBoundsFor(profileId, actionType);
  if (!names) return null;
  for (const n of names) {
    const v = bounds?.[n];
    if (v !== undefined && v !== '' && Number(v) <= 0) return n;
  }
  return null;
}

/**
 * An action type that nothing in the mandate limits would be ticketed without
 * end. A write is governed when the tool declares a capability switch (the enum
 * bound the candidate check enforces) or when the mandate sets a value for at
 * least one bound that its profile says governs the action type: a cumulative
 * bound (count or sum), or a per-transaction bound that lists the action type in
 * its `requiredFor`. These are the bounds the Authority Server counts as
 * governing (suveren-as apps/as/src/lib/ticket-governance.ts,
 * isUngovernedActionType; parity table in test/governing-bounds-parity.test.ts).
 * A bound left UNSET does not govern: the Authority Server reads an unset bound
 * as no limit.
 *
 * Generic: the bounds come from the profile's own boundsSchema (appliesTo, or
 * every action type when it is absent), never from a field, action or profile
 * name. Returns null when governed, else the names of
 * the bounds that could govern the action type in this profile version (empty
 * when this version has none at all).
 */
export function ungovernedActionType(
  profileId: string,
  bounds: Record<string, string | number> | undefined,
  actionType: string,
  hasCapabilitySwitch: boolean,
  execution?: Record<string, string | number>,
): { couldGovern: string[] } | null {
  if (hasCapabilitySwitch) return null;
  // A profile this gateway does not hold is refused by the Gatekeeper before this check is reached.
  const profile = getProfile(profileId);
  if (!profile) return null;
  const fields = profile.boundsSchema?.fields ?? {};
  const governing = Object.entries(fields)
    .filter(([, def]) => {
      const kind = def.boundType?.kind;
      return kind === 'cumulative_count' || kind === 'cumulative_sum' || kind === 'per_transaction';
    })
    .filter(([name, def]) => {
      // A per-transaction bound governs only the action types it requires its value for: for those the
      // Authority Server refuses a call without the value, for every other type an absent value is skipped.
      if (def.boundType?.kind === 'per_transaction') return def.boundType.requiredFor?.includes(actionType) === true;
      const applies = boundGovernsActions(name, def);
      if (applies !== undefined) return applies.includes(actionType);
      // A count with no stated action types counts every action. A sum with none counts only a call that produces the field
      // it sums: without that value it adds nothing, so it limits nothing for this call.
      if (def.boundType?.kind === 'cumulative_sum') {
        const of = (def.boundType as { of?: string }).of;
        return typeof of === 'string' && execution?.[of] !== undefined;
      }
      return true;
    })
    .map(([name]) => name);
  const isSet = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== '';
  return governing.some(n => isSet(bounds?.[n])) ? null : { couldGovern: governing };
}

/**
 * Whether a newer known version of the profile has a bound that could govern
 * `actionType` (ungovernedActionType's rule, nothing set). Only then is a mandate
 * that cannot cover the action type "too old": a new mandate on that version can
 * set a limit for it.
 */
export function newerVersionCanLimit(
  profileId: string,
  actionType: string,
  execution?: Record<string, string | number>,
): boolean {
  const own = getProfile(profileId);
  const newestId = (newestProfileOf(own?.id ?? profileId)?.profile as { id?: unknown } | undefined)?.id;
  if (typeof newestId !== 'string' || !own || newestId === own.id) return false;
  return (ungovernedActionType(newestId, undefined, actionType, false, execution)?.couldGovern.length ?? 0) > 0;
}

/**
 * Whether a tool is listed in `tools/list` regardless of mandates: every
 * gated tool of a running CONNECTOR. Many AI clients (ChatGPT among them)
 * ignore `tools/list_changed`, so a tool that appears only once a mandate
 * exists stays invisible for the rest of the chat when the mandate is granted
 * mid-session. Listing it does not authorize it — a call without a mandate is
 * refused by the gate (noEligibleMandate) and recorded under Blocked.
 *
 * Not always listed, unchanged: built-in tools (setup/report — the working
 * agent must not see the setup tools), `hideUnlessAuthorized` tools, tools
 * the gate always refuses (`category: 'disabled'`), and `internal` tools
 * (never registered at all — see index.ts). A paused connector (simulation
 * mode) is not running, so its tools are not discovered in the first place.
 */
export function toolAlwaysListed(
  tool: DiscoveredTool,
  isBuiltin: (integrationId: string) => boolean,
  builtinAlwaysListed: (integrationId: string) => boolean = () => false,
): boolean {
  if (tool.internal || !tool.gating?.profile) return false;
  if (tool.gating.category === 'disabled') return false;
  // A built-in is hidden unless it opts in (`alwaysListed` — e.g. `report`;
  // never `setup`, which the working agent must not see).
  if (isBuiltin(tool.integrationId) && !builtinAlwaysListed(tool.integrationId)) return false;
  if (!tool.gating.hideUnlessAuthorized) return true;
  // SIM1: a `hideUnlessAuthorized` tool that also declares `simulationOnly`
  // — the simulation setup tools, load_simulation/clear_simulation on
  // erp/crm/mail — is listed unconditionally too, but only while GATEWAY-WIDE
  // simulation mode is ON (`SUVEREN_SIMULATION=1`, e.g. a demo run): like
  // every other connector tool since 0.25, so an agent sees it before a
  // setup mandate exists and the list does not change once one is granted.
  // A call without a setup mandate is refused by the ordinary gate (see
  // `toolIsAuthorizedForDisplay` and the write path's `noMandateRefusal`).
  //
  // Purely ADDITIVE: outside gateway-wide simulation mode this stays false,
  // falling through to the normal mandate-gated branch in refreshTools,
  // completely UNCHANGED from before SIM1 — `toolIsAuthorizedForDisplay`
  // below carries no simulationOnly logic at all. That matters: the
  // "three-week test" onboarding flow (hap-e2e simulation-setup.test.ts and
  // friends) loads test data into erp/crm/mail via an ordinary setup mandate
  // (setup_daily_max > 0) WITHOUT ever setting SUVEREN_SIMULATION=1 — that
  // switch is a separate, stronger, gateway-wide kill-switch (simulation-
  // mode.ts), not a precondition every simulated connector needs. A rule
  // that hid or refused load_simulation whenever that switch happened to be
  // off would have broken that flow for every real customer trial.
  return Boolean(tool.gating.simulationOnly) && isSimulationMode();
}

export function toolIsAuthorizedForDisplay(
  tool: DiscoveredTool,
  matchingAuths: EnrichedAuthorization[],
): boolean {
  if (!tool.gating?.hideUnlessAuthorized) return true;
  if (matchingAuths.length === 0) return false;

  const profileId = tool.gating.profile;
  const actionType = tool.gating.staticExecution?.action_type;
  if (!profileId || typeof actionType !== 'string') return false;

  const requiredFields = countBoundsFor(profileId, actionType);
  if (!requiredFields) return false;
  if (requiredFields.length === 0) return true;

  return matchingAuths.some(a => {
    const bounds = (a.bounds ?? a.frame) as Record<string, string | number> | undefined;
    return requiredFields.every(f => Number(bounds?.[f] ?? 0) > 0);
  });
}

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
};

/**
 * Parse the first JSON text block of a downstream tool result, for post-fetch
 * read enforcement (age + coverage). MCP tools return their payload as JSON
 * text. Returns undefined on any parse/shape failure so callers fail closed.
 * The exact provider response shape is validated live on the gateway.
 */
/** True when the read adapter runs a check on the answer after the fetch (date, blocked values, resource ids). */
function hasPostFetchCheck(adapter: { resultDatePath?: unknown; blockResultValues?: unknown; resultValuesPath?: unknown; resultResourcePath?: unknown } | undefined): boolean {
  if (!adapter) return false;
  return !!adapter.resultDatePath || (!!adapter.blockResultValues && !!adapter.resultValuesPath) || !!adapter.resultResourcePath;
}

function parseFirstJson(result: ToolResult): unknown {
  const text = result.content?.find(c => c.type === 'text')?.text;
  if (typeof text !== 'string') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Deny a read: record the block (F7.4 denial log — for the human, never any
 * content) and return the user-facing error. `detail` is the human sentence
 * WITHOUT the "Read blocked by Gatekeeper:" prefix (added here). `target` is an
 * optional coarse token (e.g. a calendar name) — never content. Recording never
 * breaks the denial (denialLog may be absent in tests → optional-chain).
 */
/** How much of a connector's error text is passed on to the AI. */
export const CONNECTOR_ERROR_TEXT_MAX = 500;

/**
 * A connector's own error answer, reduced to the first text item cut to
 * CONNECTOR_ERROR_TEXT_MAX characters. An error answer is never handed on whole: it may carry an
 * item and its size is the connector's word.
 */
export function connectorErrorAnswer(result: unknown): ToolResult {
  const content = (result as { content?: unknown })?.content;
  const first = Array.isArray(content)
    ? content.find((c): c is { type: string; text: string } => c?.type === 'text' && typeof c.text === 'string')
    : undefined;
  const chars = Array.from((first?.text ?? '').slice(0, CONNECTOR_ERROR_TEXT_MAX * 2));
  const cut = chars.length > CONNECTOR_ERROR_TEXT_MAX;
  const text = chars.slice(0, CONNECTOR_ERROR_TEXT_MAX).join('') + (cut || (first?.text.length ?? 0) > CONNECTOR_ERROR_TEXT_MAX * 2 ? ' [cut]' : '');
  return { content: [{ type: 'text', text: text || 'The connector reported an error.' }], isError: true };
}

function denyRead(
  state: SharedState,
  tool: DiscoveredTool,
  reason: DenialReason,
  detail: string,
  target?: string,
): ToolResult {
  try {
    state.denialLog?.record({
      ts: Date.now(),
      tool: tool.originalName,
      integrationId: tool.integrationId,
      profile: tool.gating?.profile ?? null,
      kind: 'read',
      reason,
      detail,
      target,
    });
  } catch { /* recording must never break the denial */ }
  return { content: [{ type: 'text', text: `Read blocked by Gatekeeper: ${detail}` }], isError: true };
}

/**
 * Record a refused write/gating decision for the "Blocked" view (AU2,
 * work-plan.md "Added 2026-10-09"). Deliberately separate from the ToolResult
 * returned to the agent — this never participates in building that message,
 * so a later rewrite of the AI-facing text (tracked separately) never has to
 * touch a call site here. Never throws: `denialLog.record` already catches
 * internally, and `denialLog` may be absent in tests.
 */
/**
 * Count one approval request against the AI's request rate (proposal-rate.ts, security review
 * A4-3), or refuse it: recorded as blocked, so the person sees it under the gateway's blocked
 * calls, and nothing is asked.
 */
function reserveProposal(
  state: SharedState,
  tool: DiscoveredTool,
  authzId: string,
): { ok: true; release: () => void } | { ok: false; result: { content: Array<{ type: 'text'; text: string }>; isError: true } } {
  const r = proposalRate.reserve(authzId);
  if (r.ok) return r;
  // One blocked record per limit per minute, with the count: a flood of refusals must not become a flood in the person's
  // list of blocked calls (it keeps only the newest 200).
  if (proposalRate.shouldRecord(r.scope === 'mandate' ? authzId : '*')) {
    recordBlocked(state, tool, {
      kind: 'check',
      // Approved 2026-12-29 (text round item 19.1): shown to the person under the page's recent blocks.
      detail: `The AI asked for too many approvals ${r.scope === 'mandate' ? 'under this mandate' : 'on this gateway'}: more than ${r.max} in ${rateSpanText(r.windowMs)}. The gateway refused the rest.`,
      ...(r.scope === 'mandate' ? { mandateId: authzId } : {}),
      who: 'gateway',
      code: 'PROPOSAL_RATE_LIMITED',
      limit: r.max,
    });
  }
  return { ok: false, result: { content: [{ type: 'text', text: proposalRateRefusalText(r) }], isError: true } };
}

export function recordBlocked(
  state: SharedState,
  tool: DiscoveredTool,
  rec: {
    kind: Exclude<DenialKind, 'read'>;
    detail: string;
    mandateId?: string;
    field?: string;
    value?: number | string;
    limit?: number | string;
    who: 'gateway' | 'authority-server';
    code?: string;
  },
): void {
  state.denialLog?.record({
    ts: Date.now(),
    tool: tool.originalName,
    integrationId: tool.integrationId,
    profile: tool.gating?.profile ?? null,
    ...rec,
  });
}

/**
 * Classify + record a local Gatekeeper refusal (bounds, scope, or a manifest
 * action_type defect) collected across every candidate mandate tried. Picks
 * the most informative entry (one with both a checked value and a limit, if
 * any) rather than recording every candidate — the agent-facing message above
 * already lists them all; this is for the owner's "Blocked" view, not a full
 * dump. `scope` vs `bound` is read from the profile's own schemas, never
 * guessed from the field name.
 */
function recordGatekeeperRefusal(
  state: SharedState,
  tool: DiscoveredTool,
  refusals: Array<{ authorizationId: string; profileId: string; code: string; field?: string; bound?: unknown; actual?: unknown }>,
): void {
  if (refusals.length === 0) return;
  const pick = refusals.find(r => r.bound !== undefined && r.actual !== undefined) ?? refusals[0];
  const scoped = pick.field ? Boolean(getProfile(pick.profileId)?.scopeSchema?.fields?.[pick.field]) : false;
  const asValueOrString = (v: unknown): number | string | undefined =>
    typeof v === 'number' || typeof v === 'string' ? v : undefined;
  recordBlocked(state, tool, {
    kind: scoped ? 'scope' : 'bound',
    detail: 'Refused locally by the Gatekeeper.',
    mandateId: pick.authorizationId,
    field: pick.field,
    value: asValueOrString(pick.actual),
    limit: asValueOrString(pick.bound),
    who: 'gateway',
    code: pick.code,
  });
}

/**
 * Record an attachment the mandates do not allow (attachment-policy.ts) for the
 * "Blocked" view and the mandate change card: which sources were refused, as
 * `connector:kind` identifiers — never a file name or content. The mandate is
 * named only when exactly one could have carried the call.
 */
function recordAttachmentRefusal(
  state: SharedState,
  tool: DiscoveredTool,
  candidates: EnrichedAuthorization[],
  refs: Array<{ connector: string; kind: string }>,
): void {
  const valueOf = (c: EnrichedAuthorization) => attachmentSourcesValue(getProfile(c.profileId) as never, c.context);
  const refused = [...new Set(refs
    .filter(ref => !candidates.some(c => isAttachmentSourceAllowed(c.profileId, getProfile(c.profileId) as never, valueOf(c), ref).allowed))
    .map(ref => `${ref.connector}:${ref.kind}`))];
  if (refused.length === 0) return;
  const only = candidates.length === 1 ? candidates[0] : undefined;
  // The field is the one the profile declares with format `connector:kind`:
  // a candidate's own, else the area's newest profile (a mandate on an older
  // version that has no such field is refused under the field it lacks).
  const field = [...candidates.map(c => c.profileId), tool.gating?.profile ?? '']
    .map(id => attachmentSourcesField(getProfile(id) as never))
    .find((f): f is string => !!f);
  recordBlocked(state, tool, {
    kind: 'scope',
    detail: 'Refused locally: the mandate does not allow this attachment source.',
    ...(field ? { field } : {}),
    value: refused.join(','),
    ...(only ? { mandateId: only.authorizationId, limit: valueOf(only) ?? '' } : {}),
    who: 'gateway',
    code: 'SCOPE_INVALID_VALUE',
  });
}

/**
 * Record a refusal the Authority Server made at ticket time, by its canonical
 * `errors[0].code` only — never by free-text message. One call per AS-refusal
 * branch, so a later rewrite of the AI-facing text does not need to change it.
 */
function recordAsRefusal(
  state: SharedState,
  tool: DiscoveredTool,
  authorizationId: string,
  err: { code?: unknown; field?: unknown; expected?: unknown; actual?: unknown } | undefined,
): void {
  const code = typeof err?.code === 'string' ? err.code : undefined;
  const asValueOrString = (v: unknown): number | string | undefined =>
    typeof v === 'number' || typeof v === 'string' ? v : undefined;
  recordBlocked(state, tool, {
    kind: code === 'CUMULATIVE_LIMIT_EXCEEDED' ? 'cumulative' : code === 'BOUND_EXCEEDED' ? 'bound' : 'not_authorized',
    detail: 'Refused by the Authority Server.',
    mandateId: authorizationId,
    field: typeof err?.field === 'string' ? err.field : undefined,
    value: asValueOrString(err?.actual),
    limit: asValueOrString(err?.expected),
    who: 'authority-server',
    code,
  });
}

/**
 * Why the Authority Server would not CREATE a proposal. Since "no dead
 * proposals" it refuses one that could never be ticketed, in the ticket's
 * envelope — read from `errors[0].code`, never the message:
 *  - the mandate is dead (revoked, expired, unknown): drop it from the local
 *    cache and try the next candidate, as the ticket path does;
 *  - the mandate is fine but a cumulative limit has no room left today: skip
 *    it for THIS call only (it is still a valid mandate) and try the next.
 * Anything else (a 5xx, a locked session, an older server that never refuses
 * this way) is not this and keeps its existing handling.
 */
interface ProposalRefusalNote {
  kind: 'dead-mandate' | 'no-room';
  code: string;
  message: string;
  path: string;
  authorizationId: string;
  detail: { code?: unknown; field?: unknown; expected?: unknown; actual?: unknown };
}

function proposalRefusalNote(err: unknown, auth: { authorizationId: string; path: string }): ProposalRefusalNote | null {
  if (!(err instanceof SPProposalError)) return null;
  const first = err.refusal;
  if (!first) return null;
  const kind = isStaleMandateRefusal(err)
    ? 'dead-mandate'
    : err.statusCode === 403 && first.code === 'CUMULATIVE_LIMIT_EXCEEDED'
      ? 'no-room'
      : null;
  if (!kind) return null;
  return {
    kind,
    code: first.code,
    message: typeof first.message === 'string' ? first.message : err.message,
    path: auth.path,
    authorizationId: auth.authorizationId,
    detail: first,
  };
}

/** The one refusal the AI gets when no mandate could carry the proposal. */
function proposalRefusalText(notes: ProposalRefusalNote[], profileOf?: (authorizationId: string) => unknown): string {
  const reasons = notes.map((n) =>
    n.code === 'MANDATE_REVOKED' ? `the mandate "${n.path}" was revoked`
    : n.code === 'MANDATE_EXPIRED' ? `the mandate "${n.path}" has expired`
    : n.kind === 'dead-mandate' ? `the mandate "${n.path}" is no longer known to the Authority Server`
    : n.message);
  const head = notes.length === 1
    ? `Refused: ${reasons[0]}.`
    : `Refused: none of the ${notes.length} mandates that fit could carry this: ${reasons.join('; ')}.`;
  if (notes.every((n) => n.kind === 'dead-mandate')) {
    return `${head} No proposal was created and nothing ran. Ask the person to grant a new mandate.`;
  }
  // One limit hit and named: say which, in its own window ("weekly", not "today").
  const used = notes.length === 1 && notes[0].kind === 'no-room'
    ? usedUpLimitText({ profile: profileOf?.(notes[0].authorizationId) as never, field: notes[0].detail.field, value: notes[0].detail.expected })
    : undefined;
  if (used) return `${head} No proposal was created and nothing ran. ${used.replace(/^Nothing ran\. /, '')}`;
  return `${head} No proposal was created and nothing ran. The limit counts everything done under it in its period (a day, a week…), so trying again will not help; the person decides whether to raise it.`;
}

/**
 * Create a handler function for a proxied tool that gates calls through Suveren.
 *
 * All tools require authorization:
 * - Read tools (category: "read") → need matching auth, no execution context checks
 * - Write tools → full execution context verification against bounds
 */
/**
 * Refuse arguments the manifest blocks — on every path, before any other gate.
 *
 * They are already stripped from the schema the agent sees, but a schema is
 * advice an agent may ignore, so hiding is prevention and refusing is the
 * control. Wrapping rather than checking inside means no gating path can
 * forget it: disabled, read and write are all covered by construction.
 *
 * The motivating case is Gmail's `raw` — a whole pre-encoded message whose own
 * description says it causes to/cc/subject/body to be ignored. Every control
 * reads those fields, so such a call cannot be scope-checked, cannot be content
 * bound, and cannot be shown to a human in any form they could judge.
 */
/** One grant gate per Authority Server client (keeps its five-minute memory of "no chain" instead of asking again on every call). */
const directGates = new WeakMap<object, GrantGate>();
function directPathGate(state: SharedState): GrantGate {
  const key = state.spClient as unknown as object;
  let g = directGates.get(key);
  if (!g) { g = makeGrantGate({ sp: state.spClient, cp: controlPlaneDevice }); directGates.set(key, g); }
  return g;
}

export function createGatedToolHandler(
  tool: DiscoveredTool,
  integrationManager: IntegrationManager,
  state: SharedState,
): (args: Record<string, unknown>) => Promise<ToolResult> {
  // DL1, defence in depth: a built-in's `internal` tool (its own preview
  // helper, e.g. describe_mandate_proposal) is never registered with the MCP
  // server in the first place (index.ts) — an agent cannot reach this call
  // over MCP at all. This is a second, independent refusal at call time, so
  // a bug in that registration filter — or any future caller that builds a
  // handler directly, as this function's own tests do — can never let an
  // agent invoke it. No ticket is requested.
  if (tool.internal) {
    return async () => ({
      content: [{ type: 'text', text: `Refused: "${tool.namespacedName}" is internal and cannot be called directly. No ticket was requested.` }],
      isError: true,
    });
  }

  // Simulation mode, defence in depth: integration-manager already refuses to
  // START a connector that isn't currently simulation-safe (no `simulation`
  // marker at all, OR one declared but currently SET to a real mode — e.g.
  // ERP's mode=live) while simulation mode is on, so in the normal case this
  // tool never exists to be called. This is a second, independent check at
  // CALL time — so a bug in that start-time gate, or some future path that
  // registers tools without going through IntegrationManager.startIntegration,
  // can never let a real system execute. No ticket is requested; this runs
  // before any gating, bounds, or receipt logic.
  //
  // The text is deliberately neutral: the working agent must not be able to
  // tell simulation from live (maintainer, 2026-10-02). The explicit reason stays
  // on the human side — SIMULATION_BLOCK_REASON in the integration status, the
  // UI banner and `suveren-gateway simulation status`.
  // The mirror (maintainer, 2026-11-05): outside simulation mode a SIMULATED
  // connector never answers — an approved action must not land in a test
  // mailbox. Same neutral text; the reason is on the human side
  // (PRODUCTION_BLOCK_REASON in the status).
  // Decided on EVERY call, not once when a session registers the tool: a
  // session can keep a tool it listed earlier while the connector's mode or
  // the gateway's mode changes underneath it (2026-11-05 review finding).
  // Only a connector whose manifest declares a simulated mode can be in it, so
  // only that one is asked; any other tool's call never touches the manager here.
  const modeRefusal = (): { content: Array<{ type: 'text'; text: string }>; isError: true } | null => {
    let detail: string | null = null;
    if (isSimulationMode()) {
      if (!integrationManager.isSimulationSafe(tool.integrationId)) detail = 'Real systems are blocked while simulation mode is on.';
    } else if (
      manifestIsSimulated(getManifest(tool.integrationId))
      && integrationManager.modeBlock?.(tool.integrationId) === 'production'
    ) {
      detail = 'A simulated connector is blocked while simulation mode is off.';
    }
    if (!detail) return null;
    recordBlocked(state, tool, { kind: 'simulation', detail, who: 'gateway', code: 'SIMULATION_MODE' });
    return {
      content: [{ type: 'text', text: `Refused: "${tool.namespacedName}" is not available. No ticket was requested. ` +
        'Tell the person it is not available right now; the connector\'s setting is under **Connectors**.' }],
      isError: true,
    };
  };

  const gated = createGatedToolHandlerInner(tool, integrationManager, state);

  // Normalize declared identifier arguments FIRST, so every later stage — the
  // approval card, the bounds check, the content hash, the downstream call —
  // sees one spelling. Normalizing after the proposal would bind a string the
  // approver never saw.
  // A built-in's own refusal (simulation-only, invalid arguments) comes before any
  // proposal or ticket, so no person is asked to approve a call that cannot run.
  // Skipped for a tool the gate refuses outright anyway (no profile, disabled):
  // that refusal must not depend on — or touch — the manager.
  const gateable = !!tool.gating?.profile && tool.gating.category !== 'disabled';
  const inner = async (args: Record<string, unknown>) => {
    let normalized = normalizeIncomingArgs(tool, args);
    // Optional calls: test doubles of the manager predate built-ins.
    const prepared = gateable ? await integrationManager.prepareBuiltin?.(tool, normalized) : undefined;
    if (prepared && 'refusal' in prepared) {
      recordBlocked(state, tool, { kind: 'bound', detail: prepared.refusal, who: 'gateway', code: prepared.code });
      return { content: [{ type: 'text', text: `Refused: ${prepared.refusal}` }], isError: true };
    }
    if (prepared) normalized = prepared.args;
    const refusal = gateable ? await integrationManager.precheckBuiltin?.(tool, normalized) : null;
    if (refusal) return { content: [{ type: 'text', text: refusal }], isError: true };
    return gated(normalized);
  };

  // An argument name the gateway does not accept for a tool that acts (connector-limits.ts REFUSED_ACTION_ARG_NAMES,
  // security review 2026-12, 5a). Such a tool is not offered at discovery (refuseTool); a call that still carries one is
  // refused here, FIRST, before any normalising, card, proposal or ticket: the second, independent check.
  const acts = toolActs(tool.gating);
  const refusedNameAnswer = (args: Record<string, unknown>): ToolResult | null => {
    if (!acts) return null;
    const names = refusedArgNames(Object.keys(args ?? {}));
    if (names.length === 0) return null;
    const quoted = names.map(n => `"${n}"`).join(', ');
    recordBlocked(state, tool, {
      kind: 'unsealed_arg',
      // Approved 2026-12-29 (text round item 20 B): the Blocked page's line.
      detail: `Blocked: the request carried ${quoted}, which the gateway does not accept for an action that changes something.`,
      field: names[0],
      who: 'gateway',
      code: 'REFUSED_ARG_NAME',
    });
    return {
      // Approved 2026-12-29 (text round item 30.1).
      content: [{ type: 'text', text: `Refused: "${tool.namespacedName}" may not be called with ${quoted}. Nothing was done and no ticket was requested.` }],
      isError: true,
    };
  };

  const blocked = tool.gating?.blockedArgs ?? [];
  if (blocked.length === 0) return async (args: Record<string, unknown>) => refusedNameAnswer(args) ?? modeRefusal() ?? inner(args);

  return async (args: Record<string, unknown>) => {
    const refusedName = refusedNameAnswer(args);
    if (refusedName) return refusedName;
    const refused = modeRefusal();
    if (refused) return refused;
    const present = blocked.filter(a => a in (args ?? {}));
    if (present.length === 0) return inner(args);
    // Shown under Blocked like every other refusal — the person sees what the AI tried (2026-11-07).
    recordBlocked(state, tool, {
      kind: 'unsealed_arg',
      detail: `Argument ${present.map(b => `"${b}"`).join(', ')} is blocked by the connector's manifest.`,
      field: present[0],
      who: 'gateway',
      code: 'BLOCKED_ARG',
    });
    return {
      content: [{
        type: 'text',
        text:
          `Refused: "${tool.namespacedName}" was called with ${present.map(b => `"${b}"`).join(', ')}, ` +
          `which the connector's manifest blocks: it would change what is sent without ` +
          `that being shown for approval and sealed in the ticket (for example, the whole ` +
          `request in one opaque value, or content the connector adds on its own). ` +
          `Nothing was done and no ticket was requested. Leave it out and use the ` +
          `individual arguments instead.`,
      }],
      isError: true,
    };
  };
}

/**
 * True when the Authority Server refused a receipt because the SELECTED
 * MANDATE itself is no longer valid — revoked, past its signed expiry, or
 * unknown to the AS at all — as opposed to a refusal about the CALL
 * (BOUND_EXCEEDED, approval_required, a malformed request). Only THIS class
 * of refusal is safe to retry with a different mandate: the call was never
 * judged on its merits, only the authority offered to cover it turned out to
 * be dead. Everything else (bounds, approval, idempotency, shape) must fail
 * exactly as before — retrying those would either paper over an enforcement
 * refusal or risk a double execution.
 *
 * Matched on the AS's structured `errors[0].code` (suveren-as's
 * `app/api/as/ticket/route.ts`), never on the free-text message — codes are
 * the contract. `MANDATE_REVOKED` / `MANDATE_EXPIRED` (403) cover a mandate
 * the AS actively invalidated; `MANDATE_NOT_FOUND` (404) covers a cached
 * mandate the AS has no record of at all (e.g. the cache is stale about an
 * id that was deleted). There is currently no distinct "superseded" code on
 * the wire — a renewal reuses the same authorizationId (see
 * `authz-store.ts`'s `renewAuthorization`) rather than minting a new one, so
 * a superseded mandate surfaces as one of these two codes, not a third.
 */
function isStaleMandateRefusal(err: Pick<SPReceiptError, 'statusCode' | 'body'>): boolean {
  const code = readRefusal(err.body).code;
  if (err.statusCode === 403 && (code === 'MANDATE_REVOKED' || code === 'MANDATE_EXPIRED')) {
    return true;
  }
  if (err.statusCode === 404 && code === 'MANDATE_NOT_FOUND') {
    return true;
  }
  return false;
}

/**
 * True when the AS refused a ticket because the selected authorization's
 * stored mandate blob is pre-0.7 (protocol.md -> Error Codes:
 * VERSION_UNSUPPORTED; the AS's ticket route returns it at 409 for exactly
 * this case, with a "re-approve this mandate" message). Matched on the
 * canonical code, never the free-text message (V6).
 *
 * Deliberately NOT folded into {@link isStaleMandateRefusal}: that helper's
 * caller INVALIDATES (drops) the authorization from the cache — correct
 * for revoked/expired/not-found, where the grant genuinely no longer
 * exists, but wrong here. A VERSION_UNSUPPORTED authorization's RECORD is
 * still live; only its signed blob's wire version is obsolete. It must
 * keep showing (flagged) so a human knows to re-approve it (item 9) —
 * disappearing it would hide exactly the authorization that needs action.
 */
function isVersionUnsupportedRefusal(err: SPReceiptError): boolean {
  // The canonical code decides, not the status: today's AS answers 409 for a
  // pre-0.7 mandate, a v0.8 AS may answer another 4xx for a v0.7 one.
  return readRefusal(err.body).code === 'VERSION_UNSUPPORTED';
}

function createGatedToolHandlerInner(
  tool: DiscoveredTool,
  integrationManager: IntegrationManager,
  state: SharedState,
): (args: Record<string, unknown>) => Promise<ToolResult> {
  // Tools without gating config still require authorization if integration has a profile
  if (!tool.gating || !tool.gating.profile) {
    return async () => {
      return {
        content: [{
          type: 'text',
          text: `Tool "${tool.namespacedName}" has no gating configuration. All tools require authorization.`,
        }],
        isError: true,
      };
    };
  }

  const { profile, executionMapping, staticExecution, category, boundField: toolBoundField, requiredValue: toolRequiredValue } = tool.gating;

  // The held mandates this tool may be called under: complete, on its
  // profile, and not refused by the tool's own integration (a built-in's
  // `mandateRefusal`, e.g. an older profile version). Applied BEFORE the
  // gatekeeper check and selection, on the read AND the write path alike: a
  // mandate the integration refuses must never be selectable — otherwise the
  // tie-break can pick it and a write is ticketed (and charged) under a
  // mandate every other tool of the integration refuses (RR7). Generic: no
  // profile or field names here; the integration declares the predicate.
  // A read may also be authorized under the further areas its manifest names
  // (`readAlsoUnder` — validated at load: reads without an age adapter only).
  const toolAreas = category === 'read' ? [profile!, ...(tool.gating.readAlsoUnder ?? [])] : [profile!];
  const eligibleMandates = (): { matching: EnrichedAuthorization[]; refusals: string[] } => {
    const refusals: string[] = [];
    const matching = state.getEnrichedAuthorizations()
      .filter(a => a.complete && toolAreas.some(p => profileMatches(a.profileId, p)))
      .filter(a => {
        // Optional call: test doubles of the manager predate this hook.
        const refusal = integrationManager.mandateRefusal?.(tool, a) ?? null;
        if (refusal) refusals.push(refusal);
        return !refusal;
      });
    return { matching, refusals };
  };
  // With a Setup mandate the AI prepares the missing mandate itself, from the chat: the refusal says so.
  const setupWay = async (): Promise<string | undefined> => {
    const setup = setupMandateFacts(integrationManager, state.getEnrichedAuthorizations());
    if (!setup.tool) return undefined;
    return withSignWay(signWay => howToGetMandate(profile!, cardNameOf(tool) ?? areaName(profile!), { setup, areaName, profileOf: newestProfileOf, signWay }));
  };
  const noEligibleMandate = async (refusals: string[]): Promise<ToolResult> => {
    const reasons = [...new Set(refusals)].join(' ');
    recordBlocked(state, tool, {
      kind: 'not_authorized',
      // Fixed text only: `reasons` can name resources or correspondents (read
      // refusals), and a blocked-action record carries no content.
      detail: `No active authorization matching profile "${profile}".`,
      field: profile,
      who: 'gateway',
      code: 'NO_MATCHING_MANDATE',
    });
    return {
      content: [{
        type: 'text',
        text: refusals.length > 0
          ? `Refused: ${reasons.charAt(0).toUpperCase() + reasons.slice(1)} No ticket was requested.`
          : givenOnRemovedDevice(state.cache).some(p => toolAreas.some(a => profileMatches(p, a)))
            ? onHoldRefusal(tool.namespacedName, areaName(profile!))
            : noMandateRefusal(tool.namespacedName, profile!, integrationManager.noMandateText?.(tool.integrationId), cardNameOf(tool), profile!, await setupWay()),
      }],
      isError: true,
    };
  };

  // Locked ⇒ no authorization can be read, so every gated call fails. Say WHY
  // before the gate reports the symptom ("no authorization grants it"), which
  // would send the user off to create one they already have.
  const lockedGuard = (inner: (args: Record<string, unknown>) => Promise<ToolResult>) =>
    async (args: Record<string, unknown>): Promise<ToolResult> => {
      if (!state.spClient.isUnlocked()) {
        return {
          content: [{ type: 'text', text: await lockedNoticeNow(`use ${tool.namespacedName}`, state.spClient.getLockReason() ?? 'restart', state.spClient.url) }],
          isError: true,
        };
      }
      // V7 + B1: fail closed unless the AS this gateway is paired with has
      // answered with a protocol version this package speaks
      // (shared-state.ts#asVersionRefusal): before the first answer and while
      // it does not answer, too. Checked on every call (not once at
      // handler-construction time). A call while no answer is in yet first
      // waits for one check (bounded), so a call right after the start is not
      // refused for a race. Only reached for tools that are actually
      // gateable — a disabled/undescribed tool refuses on its own, above,
      // without touching `state` at all.
      if (state.asVersionRefusal && state.asVersions) await state.asVersions.ensure(AS_VERSIONS_WAIT_MS);
      if (state.asVersionRefusal) {
        return { content: [{ type: 'text', text: `Refused: ${state.asVersionRefusal}` }], isError: true };
      }
      return inner(args);
    };


  // Tools the manifest declares unavailable — and tools it does not describe
  // at all — are always blocked at the gate.
  if (category === 'disabled') {
    const reason = tool.gating.disabledReason;
    return async () => ({
      content: [{
        type: 'text',
        text: reason
          ? `Tool "${tool.namespacedName}" is refused: ${reason}. A tool that no manifest entry ` +
            `describes cannot be gated — there is nothing declaring which action type it performs ` +
            `or how its arguments map to the bounds. Add an entry for "${tool.originalName}" under ` +
            `this integration's toolGating.overrides (with "category": "read" for a read-only tool) ` +
            `before it can be used.`
          : `Tool "${tool.namespacedName}" is disabled by the integration manifest and cannot be used.`,
      }],
      isError: true,
    });
  }

  // Read-only tools: require a matching authorization AND satisfaction of any
  // declared read gate. (Previously the read path only checked that a matching
  // authorization existed and proxied verbatim — so declared read gates like
  // records' `read_access: unlimited` were never enforced. doc §1 F1.)
  if (category === 'read') {
    const readGate = { boundField: tool.gating.boundField, requiredValue: tool.gating.requiredValue };
    const readAdapter = tool.gating.read;
    // F9: a read tool MUST declare governance (gate, adapter, or explicit
    // exemption). Absence of all three ⇒ deny. Decided once here, from the tool
    // config, so an unconfigured read can never fall through to pass-through.
    const governed = readToolIsGoverned(tool.gating);
    return lockedGuard(async (args: Record<string, unknown>) => {
      if (!governed) {
        return denyRead(state, tool, 'ungoverned',
          `${tool.originalName} declares no read governance (no static gate, no read adapter, ` +
          `no explicit exemption), so the gateway cannot bound what it returns. This is a manifest ` +
          `defect — the tool must declare how its reads are limited before it can be used.`);
      }
      const { matching: matchingAuths, refusals } = eligibleMandates();
      if (matchingAuths.length === 0) return noEligibleMandate(refusals);

      // Enforce the static read gate: at least one matching authorization must
      // grant the required bound (e.g. read_access:unlimited). Fail closed.
      if (readGate.boundField) {
        const permitted = matchingAuths.some(a =>
          boundsSatisfyReadGate((a.bounds ?? a.frame) as Record<string, string | number> | undefined, readGate),
        );
        if (!permitted) {
          return denyRead(state, tool, 'read_gate',
            `using ${tool.originalName} requires an authorization with ` +
            `"${readGate.boundField}: ${readGate.requiredValue}", but no active authorization grants it.`);
        }
      }

      // Per-item read enforcement — generic (doc §1, §3.0, and the read model in
      // doc/read-authorization-identity-coverage.md):
      //  • AGE: the item must fall inside the most-permissive read_max_age_days
      //    window across matching authorizations.
      // The only read-denial reason is AGE. Correspondent COVERAGE denial (the
      // superseded "Option A / authority scope binds reads" model) is removed:
      // grant scope no longer restricts reads. Per-correspondent overrides that
      // *raise* the window are a future slice (doc §7) and will consume the
      // participant helpers, not a coverage predicate. See the §4 supersession
      // banner in read-bounds-enforcement-plan.md.
      // Bound field comes from the profile SCHEMA; date location + query syntax
      const readProfile = readAdapter ? getProfile(matchingAuths[0].profileId) : undefined;
      const boundsSchema = readProfile?.boundsSchema as BoundsSchemaLike | undefined;
      const ageBoundField = readAdapter?.ageField ? resolveAgeBoundField(boundsSchema, readAdapter.ageField) : null;

      // FAIL-CLOSED on an unset read-age window (F11). A tool that declares an age
      // dimension (ageField → a profile age bound) MUST be bounded by some grant's
      // value. `read_max_age_days` is optional in the profile, so a grant can omit
      // it — and an omitted window used to mean "read all history" (the pentest
      // hole). Instead: if no matching grant sets the window, DENY. Resolved once
      // here and reused by the pre-fetch and post-fetch checks.
      //
      // WHERE THE WINDOW COMES FROM. Read policy is enforced only by this
      // Gatekeeper — it never reaches the Authority Server and no receipt ever
      // checks it — so the window belongs in LOCAL, live-editable config rather
      // than in a signed grant ("a limit lives in the same trust domain as its
      // enforcement", `content/0.5/protocol.md` → *Bounds, Context, and Read
      // Policy*). Precedence, deliberately in this order:
      //
      //   1. the integration's local `readAgeDays` — the owner's live setting,
      //      editable in one place and applying to the very next read;
      //   2. else the signed `read_max_age_days` grant bound — the legacy
      //      source, kept so existing grants keep working unchanged;
      //   3. else DENY (F11).
      //
      // The local value WINS when set, rather than being min()'d with the
      // grant: the whole point is one place to change it, and a grant silently
      // overriding the owner's own setting would make the control a lie. It is
      // the owner's data and the owner's Gatekeeper either way.
      // A tool HAS an age dimension when its manifest adapter declares one.
      // Whether the profile also carries a signed bound is a separate, optional
      // question: read policy is local, so a signed read bound is a fallback
      // for older grants, not a precondition for enforcing anything. Gating on
      // the bound instead would mean a connector could declare an age-bounded
      // read and silently get NO enforcement because its profile happened not
      // to list one — fail-open by omission, the exact shape of the original
      // hole.
      //
      // TR7 (work-plan "Added 2026-10-14" — team permissions, above-cap
      // approval, read limits; direction: content/0.7/review.md "A group can
      // cap reads and capability switches"): the "local wins" rule above is
      // Personal-mode only (protocol.md rule 8, unchanged). In a TEAM
      // workspace the local setting must never reach PAST what the team
      // signed into the mandate as its read ceiling (TR6, AS-side — a team
      // read cap is always hard and gets signed into `read_max_age_days`) —
      // otherwise an owner's own generous integration setting would silently
      // override a limit their team admin deliberately capped. So in team
      // mode the effective window is `min(local, signed)`, not "local wins".
      // `isTeamGroup` returns `undefined` when either the authorization's own
      // groupId or the account's Personal group id isn't known yet (still
      // loading, or `state.cache` is a bare test double that doesn't
      // implement it) — read as Personal/unchanged in that case: there is no
      // Authority Server backstop for read enforcement to fail closed to
      // (reads carry no ticket), so an uncertain status must never be read as
      // "team" and apply a ceiling nobody actually confirmed.
      const hasAgeDimension = Boolean(readAdapter?.ageField);
      let readMaxAge: number | null = null;
      if (hasAgeDimension) {
        const localAge = integrationManager.getReadAgeDays(tool.integrationId);
        const signedAge = ageBoundField
          ? maxReadAgeDays(
              matchingAuths.map(a => (a.bounds ?? a.frame) as Record<string, string | number> | undefined),
              ageBoundField,
            )
          : null;
        const isTeam = typeof state.cache?.isTeamGroup === 'function'
          ? state.cache.isTeamGroup(matchingAuths[0]?.groupId)
          : undefined;
        // v0.8 (protocol.md → Read Authorization → Group ceilings, rules 2–3):
        // under a v0.8 mandate, a bound the profile marks `enforcedBy:
        // "gatekeeper"` is a ceiling in EVERY mode — a local read policy may
        // be lower, never higher. A v0.7 mandate is read under its own
        // version's rules (Version negotiation, rule 4), as is a profile
        // without the marker: the signed value caps a team, and personal mode
        // follows the local policy.
        const ceilingMarked = ageBoundField !== null
          && (boundsSchema?.fields?.[ageBoundField] as { enforcedBy?: string } | undefined)?.enforcedBy === 'gatekeeper'
          && matchingAuths.some(a => a.mandateVersion === '0.8');
        readMaxAge = (ceilingMarked || isTeam === true) && signedAge !== null
          ? (localAge !== null ? Math.min(localAge, signedAge) : signedAge)
          : (localAge ?? signedAge);
        // FAIL-CLOSED (F11): no window from either source. An omitted window
        // must never be read as "all history" — that was the pentest hole.
        if (readMaxAge === null) {
          return denyRead(state, tool, 'unset_age',
            `no read-age window is set for this integration${ageBoundField ? ` (or on your authorization's ${ageBoundField})` : ''}. ` +
            `Reads are not permitted with an unbounded window — set how far back the agent may ` +
            `read under the integration's Read policy, then try again. Nothing was read.`);
        }
      }

      // F7 — RESOURCE scope: which container this read may touch (calendar, mail
      // folder, …). Pre-fetch, before any fetch: the requested container(s) must
      // be inside the grant's permitted set, else DENY. Fail-closed — an empty
      // permitted set allows nothing (that is the point: don't expose every
      // container by default). The container id the agent asked for is PINNED
      // into the outgoing args so the downstream can't reinterpret an omitted arg.
      let outgoing = args;
      if (readAdapter?.resourceBound && (readAdapter.resourceArg || readAdapter.resourceArrayArg)) {
        const allowed = allowedResources(
          matchingAuths.map(a => (a.context ?? {}) as Record<string, string | number>),
          readAdapter.resourceBound,
        );
        const isArray = Boolean(readAdapter.resourceArrayArg);
        const argName = (readAdapter.resourceArrayArg ?? readAdapter.resourceArg) as string;
        const raw = args[argName];
        // Resolve requested containers, substituting the provider default for an
        // omitted arg (an omitted arg still resolves to a real container).
        let requested: string[];
        if (isArray) {
          requested = Array.isArray(raw) && raw.length > 0
            ? raw.map(String)
            : readAdapter.resourceDefault ? [readAdapter.resourceDefault] : [];
        } else {
          requested = typeof raw === 'string' && raw.trim() !== ''
            ? [raw]
            : readAdapter.resourceDefault ? [readAdapter.resourceDefault] : [];
        }
        const denied = deniedResources(requested, allowed);
        if (requested.length === 0 || denied.length > 0) {
          const why = requested.length === 0
            ? 'no container was resolved for this read'
            : `not in your permitted set (${denied.join(', ')})`;
          return denyRead(state, tool, 'resource',
            `${tool.originalName} may only read the containers your authorization permits ` +
            `(${readAdapter.resourceBound}); the requested one is ${why}. Nothing was read.`,
            denied.length > 0 ? denied.join(', ') : undefined);
        }
        // Pin the validated container back onto the args so an omitted arg can't
        // fall through to a wider provider default.
        outgoing = { ...args, [argName]: isArray ? requested : requested[0] };
      }

      // F7 — PINNED args: force provider flags the agent must not control (e.g.
      // includeSpamTrash:false), overriding whatever it sent. A widening arg is
      // the gateway's to set, not the agent's.
      if (readAdapter?.pinnedArgs) {
        outgoing = { ...outgoing, ...readAdapter.pinnedArgs };
      }

      // Pre-fetch: clamp the read's lower time bound (time-range tools — a
      // calendar's `timeMin`, a chat history's `oldest`). Same job the query
      // ceiling does below, for providers that take a range instead of a
      // search string. Applied even when the agent omitted the argument: at
      // most providers an absent lower bound means all history.
      if (readAdapter?.ageFloorArg && hasAgeDimension && readMaxAge !== null) {
        outgoing = {
          ...outgoing,
          [readAdapter.ageFloorArg]: clampAgeFloor(
            outgoing[readAdapter.ageFloorArg],
            readMaxAge,
            Date.now(),
            readAdapter.ageFloorFormat,
          ),
        };
      }

      // Pre-fetch: AND the age ceiling into the search query (list/search tools)
      // so out-of-window items can't come back at all.
      if (readAdapter?.queryArg) {
        const clauses: string[] = [];
        if (hasAgeDimension && readAdapter.ageConstraint && readMaxAge !== null) {
          // {days} for relative syntax (Gmail), {date} for absolute (Slack).
          clauses.push(renderAgeConstraint(readAdapter.ageConstraint, readMaxAge, Date.now()));
        }
        if (clauses.length > 0) {
          // F8: the agent's fragment must not be able to bind across the
          // boundary and capture the injected clauses (a trailing `OR` turns
          // the intended AND into a union). composeReadQuery validates and
          // brackets; an unsafe fragment is a denial, never a silent rewrite.
          const base = typeof args[readAdapter.queryArg] === 'string' ? (args[readAdapter.queryArg] as string) : '';

          // Refuse AUDIBLY when the agent asks for older data than the window
          // allows. ANDing the ceiling on would produce a contradiction and
          // return zero results, and an empty set reads as "nothing exists" —
          // so the agent reports there is no such mail when in fact it is
          // simply out of bounds. Silence here manufactures false answers.
          const conflictDays = detectAgeConflict(base, readAdapter.ageConflictPattern, readMaxAge);
          if (conflictDays !== null) {
            return denyRead(state, tool, 'age_window',
              `you asked for items older than ${conflictDays} days, but this authorization allows ` +
              `${readMaxAge} days. Nothing outside that window can be read, so the search was not ` +
              `run — it would have returned an empty result that looks like "none exist". Items ` +
              `may well exist beyond ${readMaxAge} days; widen read_max_age_days if you need them.`);
          }

          const composed = composeReadQuery(base, clauses);
          if (!composed.ok) {
            return denyRead(state, tool, 'query_unsafe',
              `${composed.reason}. The gateway must AND its read limits onto your search, and this ` +
              `query could not be safely combined. Re-send it without a trailing operator or ` +
              `unbalanced parenthesis.`);
          }
          outgoing = { ...outgoing, [readAdapter.queryArg]: composed.query };
        }
      }

      const fetched = await integrationManager.callTool(tool.integrationId, tool.originalName, outgoing);
      // The gateway checks the FIRST item (date, container values, resource ids). The AI must
      // see only what was checked: more than one item is refused, `structuredContent` is dropped.
      let result = fetched;
      if (hasPostFetchCheck(readAdapter)) {
        const shape = checkedReadShape(fetched as unknown as Parameters<typeof checkedReadShape>[0]);
        if (!shape.ok) {
          recordBlocked(state, tool, {
            kind: 'check',
            detail: 'The connector sent more than one item where the gateway can check only one. Nothing was passed to your AI.',
            who: 'gateway',
            code: 'RESULT_SHAPE',
          });
          return { content: [{ type: 'text', text: 'Read blocked by Gatekeeper: the connector answered with more than one item, and this read is checked on a single item. Its contents were not returned.' }], isError: true };
        }
        result = shape.result as unknown as typeof fetched;
        // The connector itself reported an error: pass on only a short cleaned cut of its sentence as an
        // error, never the whole answer (the date and container checks did not run on it).
        if ((result as { isError?: boolean }).isError) return connectorErrorAnswer(result) as unknown as typeof result;
      }

      // F7 — post-fetch container exclusion: block a get-by-id whose item is in
      // a forbidden container (e.g. a message labelled SPAM/TRASH), so it can't
      // be fetched directly around the list-level pin.
      if (readAdapter?.blockResultValues && readAdapter.resultValuesPath) {
        const parsed = parseFirstJson(result);
        const blocked = new Set(readAdapter.blockResultValues);
        // Fail closed: an answer that cannot be read as JSON is not handed over (as for the age check).
        if (parsed === undefined || hasBlockedValue(parsed, readAdapter.resultValuesPath, blocked)) {
          return denyRead(state, tool, 'spam',
            `this item is in a container your authorization excludes (e.g. spam/trash). ` +
            `Its contents were not returned.`);
        }
      }

      // Post-fetch (get-by-id tools): AGE only. Parse the response once.
      // readMaxAge is guaranteed non-null here when the tool has an age
      // dimension (the
      // unset case failed closed above).
      if (readAdapter && hasAgeDimension && readAdapter.resultDatePath && readMaxAge !== null) {
        // A connector error (unknown id, bad argument) carries no item and no date: pass it on as the
        // error it is, so the AI can correct its call instead of reading a wrong "older than the window".
        if ((result as { isError?: boolean }).isError) return connectorErrorAnswer(result);
        const parsed = parseFirstJson(result);
        // Candidate paths, first parseable wins — a provider may carry the date
        // in more than one shape (timed vs all-day events). Unparseable stays
        // fail-closed: null reads as "older than the window".
        const itemDate = parsed === undefined
          ? null
          : firstParsableDate(parsed, readAdapter.resultDatePath);
        if (isOlderThanMaxAge(itemDate, readMaxAge, Date.now())) {
          return denyRead(state, tool, 'age',
            `this item is older than the ${readMaxAge}-day read window your authorization grants ` +
            `(read_max_age_days). Its contents were not returned.`);
        }
      }

      // F7 — RESOURCE result filter (enumeration tools, e.g. list_calendars):
      // drop items in containers the grant doesn't permit, so an excluded
      // container's existence isn't disclosed. Fail closed: if the result can't
      // be parsed as an array, return an empty list rather than the raw payload.
      if (readAdapter?.resourceBound && readAdapter.resultResourcePath && !readAdapter.resourceArg && !readAdapter.resourceArrayArg) {
        const allowed = allowedResources(
          matchingAuths.map(a => (a.context ?? {}) as Record<string, string | number>),
          readAdapter.resourceBound,
        );
        const parsed = parseFirstJson(result);
        const items = Array.isArray(parsed) ? parsed : [];
        const kept = filterItemsByResource(items, readAdapter.resultResourcePath, allowed);
        return { ...result, content: [{ type: 'text', text: JSON.stringify(kept) }], structuredContent: undefined };
      }

      return result;
    });
  }

  // Write tools: full execution context verification
  return lockedGuard(async (incomingArgs: Record<string, unknown>) => {
    // The connector's own default for an omitted argument (manifest
    // `argDefaults`), filled in FIRST: the scope check, the card, the content
    // hash and the downstream call all see the value that is really used.
    // The values the PERSON set in the connector's settings (manifest `settingArgs`), put in before anything else:
    // the card, the content hash, the proposal, the ticket and the downstream call carry the setting, never a value
    // of the AI's. Empty, malformed or contradicted by the AI: refused before any mandate, proposal or ticket.
    let fromSettings = incomingArgs;
    if (tool.gating?.settingArgs) {
      const fieldInfo = Object.fromEntries((getManifest(tool.integrationId)?.credentials?.fields ?? []).map(f => [f.key, { label: f.label, format: f.format }]));
      const applied = applySettingArgs(tool.gating.settingArgs, integrationManager.connectorSettings?.(tool.integrationId), fieldInfo, incomingArgs);
      if (!applied.ok) {
        recordBlocked(state, tool, {
          kind: applied.reason === 'differs' ? 'unsealed_arg' : 'check',
          detail: applied.reason === 'differs'
            ? `"${applied.arg}" comes from the setting "${applied.label}"; the AI sent a different value.`
            : `The setting "${applied.label}" ${applied.reason === 'unset' ? 'is empty' : applied.problem}.`,
          field: applied.arg,
          who: 'gateway',
          code: applied.reason === 'differs' ? 'SETTING_ARG' : 'SETTING_MISSING',
        });
        return { content: [{ type: 'text', text: settingArgsRefusalText(tool.namespacedName, applied) }], isError: true };
      }
      fromSettings = applied.args;
    }
    const withDefaults = withArgDefaults(tool.gating?.argDefaults, fromSettings);
    // Addresses are normalised (NFKC, punycode domain) or refused (invisible characters, mixed alphabets) before anything
    // is shown, checked or sent: address-safety.ts.
    const addressCheck = checkAddressArgs(executionMapping, withDefaults);
    if (!addressCheck.ok) {
      recordBlocked(state, tool, {
        kind: 'scope',
        detail: `An address in "${addressCheck.arg}" has ${addressCheck.reason}.`,
        field: addressCheck.arg,
        who: 'gateway',
        code: 'SCOPE_INVALID_VALUE',
      });
      return { content: [{ type: 'text', text: addressRefusalText(tool.namespacedName, addressCheck.arg, addressCheck.reason) }], isError: true };
    }
    const defaulted = addressCheck.args;
    // The AI mark (receipt-footer.ts): the gateway's own trailing footer on
    // the message text (an edit carrying the old one) is removed NOW, before
    // the card and the content hash — at send it is only appended, so the
    // text approved, hashed and sent is one text. Any other line that looks
    // like the mark is refused: the AI writes no mark of its own.
    const markField = tool.gating?.message?.text;
    const markText = markField ? defaulted[markField] : undefined;
    const cleanedText = typeof markText === 'string' ? stripOwnTrailingFooter(markText) : undefined;
    if (markField && cleanedText !== undefined) {
      const line = markLikeLine(cleanedText);
      if (line) {
        recordBlocked(state, tool, {
          kind: 'check',
          detail: `The ${markField} contains a line that looks like the AI mark.`,
          field: markField,
          who: 'gateway',
          code: 'AI_MARK_IN_TEXT',
        });
        return { content: [{ type: 'text', text: markLikeLineRefusalText(tool.namespacedName, markField, line) }], isError: true };
      }
    }
    // A run of blank lines at the end would push the added line out of sight: refused (receipt-footer.ts messageTextProblem).
    // Trailing whitespace is removed here, so the text approved, hashed and sent is one text.
    if (markField && cleanedText !== undefined) {
      const problem = messageTextProblem(tool.namespacedName, markField, cleanedText);
      if (problem) {
        recordBlocked(state, tool, { kind: 'check', detail: problem.detail, field: markField, who: 'gateway', code: problem.code });
        return { content: [{ type: 'text', text: problem.refusal }], isError: true };
      }
    }
    const trimmedText = cleanedText !== undefined ? trimMessageText(cleanedText) : undefined;
    const args = markField && trimmedText !== undefined && trimmedText !== markText
      ? { ...defaulted, [markField]: trimmedText }
      : defaulted;
    // Documents/inserts by reference (suveren-invoicing-plan.md §6/§7) —
    // shape-validate the `attachments`/`insert` arguments EARLY, before any
    // mandate is selected (pure, no I/O — never fetches a document; refuses
    // a malformed reference regardless of which mandate might apply, same
    // discipline as the declaredActionType check below). The actual
    // resolution (policy check against a SPECIFIC mandate's own
    // allowed-sources scope value, then fetching/sealing) happens per
    // candidate inside attemptWithCandidates below — it cannot run here,
    // before a mandate is chosen (item 1 of "emails carry documents by
    // reference" — attachment-policy.ts).
    let attachmentSourcesForExecution: string | undefined;
    if (tool.gating?.attachmentsArg || tool.gating?.insertFields?.length) {
      const refsResult = tool.gating.attachmentsArg
        ? validateDocumentReferences(args[tool.gating.attachmentsArg])
        : { ok: true as const, refs: [] };
      if (!refsResult.ok) {
        return { content: [{ type: 'text', text: `Refused: ${tool.namespacedName}'s attachments ${refsResult.error.message}` }], isError: true };
      }
      const insertResult = validateInsertReferences(args.insert);
      if (!insertResult.ok) {
        return { content: [{ type: 'text', text: `Refused: ${tool.namespacedName}'s insert ${insertResult.error.message}` }], isError: true };
      }
      if (refsResult.refs.length > 0) {
        attachmentSourcesForExecution = [...new Set(refsResult.refs.map(r => `${r.connector}:${r.kind}`))].join(',');
      }
    }

    // Start with static values (e.g., scope: "external")
    const execution: Record<string, string | number> = { ...staticExecution };

    // One plain address per entry, where the manifest declares it — before
    // anything is joined, counted or scope-checked (malformedMappedItem).
    {
      const bad = malformedMappedItem(executionMapping, args);
      if (bad) {
        recordBlocked(state, tool, {
          kind: 'scope',
          detail: `"${bad.arg}" entry is not one ${bad.format} address.`,
          field: bad.arg,
          value: bad.item,
          who: 'gateway',
          code: 'SCOPE_INVALID_VALUE',
        });
        return { content: [{ type: 'text', text: malformedItemRefusalText(tool.namespacedName, bad) }], isError: true };
      }
    }

    // Build execution context from tool args using the mapping. Several
    // arguments on one field combine (an email's to + cc): mapExecutionArgs.
    // The one clock this call is mapped at; it travels in the sealed card context so a phone rebuilds the same values.
    const mappedAtMs = Date.now();
    // Only what completeArgs read from the existing record (the call left it out): sealed on the card so a phone can rebuild.
    let completedForCard: Record<string, unknown> | undefined;
    try {
      const forMapping = await completeMappingArgs(integrationManager, tool, args);
      const filled = Object.fromEntries(Object.entries(forMapping).filter(([k]) => args[k] === undefined || args[k] === null));
      if (Object.keys(filled).length > 0) completedForCard = filled;
      Object.assign(execution, mapExecutionArgs(executionMapping, forMapping, { nowMs: mappedAtMs }));
    } catch (err) {
      if (!(err instanceof MappingRefusal)) throw err;
      recordBlocked(state, tool, {
        kind: 'check',
        detail: `A time in the call cannot be used: ${err.message}.`,
        who: 'gateway',
        code: 'TIME_INVALID',
      });
      return { content: [{ type: 'text', text: mappingRefusalText(tool.namespacedName, err.message) }], isError: true };
    }
    // The values the gateway will inject into the connector call must exist NOW, before any mandate, proposal or ticket.
    for (const [injected, field] of Object.entries(tool.gating?.injectArgs ?? {})) {
      if (execution[field] === undefined) {
        recordBlocked(state, tool, { kind: 'check', detail: `"${injected}" cannot be worked out from this call.`, who: 'gateway', code: 'TIME_INVALID' });
        return { content: [{ type: 'text', text: mappingRefusalText(tool.namespacedName, `"${injected}" cannot be worked out from this call (is the start or end missing?)`) }], isError: true };
      }
    }

    // Documents by reference, continued — the call's OWN attachment
    // sources, as an execution-context field named like the profile's
    // `connector:kind` scope field (email/0.9's
    // executionContextSchema.allowed_attachment_sources: "checked against
    // scope; absent when the email has none"). This lets hap-core's generic
    // scope `subset` check (gatekeeper.ts's checkScopeConstraints) run
    // per-candidate below as defence in depth — attachment-policy.ts's
    // explicit, fail-closed check (run per SELECTED mandate, inside
    // attemptWithCandidates) is the one this profile actually relies on,
    // since the generic check skips enforcement when a mandate's scope
    // value is absent.
    if (attachmentSourcesForExecution) {
      // Named by every profile in play — the area's and each held mandate's
      // version — so the subset check runs whichever mandate is picked.
      const ids = [profile!, ...eligibleMandates().matching.map(a => a.profileId)];
      for (const id of new Set(ids)) {
        const field = attachmentSourcesField(getProfile(id) as never);
        if (field) execution[field] = attachmentSourcesForExecution;
      }
    }

    // A connector's OWN tool schema may require the same value as a STRING
    // (Mollie: `amount: str`, e.g. "0.10") while the profile's bound maths
    // need a number to compare against amount_max/amount_daily_max/
    // amount_monthly_max — the direct-mapping branch above intentionally
    // keeps a string a string (`String(value)`) so it still matches what the
    // connector's schema demands; this is the one place that value is ALSO
    // parsed for the Gatekeeper/Authority-Server side, without touching
    // `args` below, which still carries the agent's original value unchanged
    // to the downstream tool call. Schema-driven (declaredNumericFields),
    // not Mollie-specific — see numeric-execution.ts.
    coerceDeclaredNumericFields(profile!, execution);

    // v0.5+ actionType discipline (protocol.md → Tool-Gating Manifests). A
    // write whose manifest declares no action_type used to log a warning and
    // proceed with an undefined actionType — indistinguishable from unenforced
    // bounds, and the AS would have had to guess the cumulative bucket. Fail
    // closed instead: the manifest is the only legitimate source of actionType
    // (never the tool name), so a missing declaration is a manifest bug the
    // human must fix, not a condition to execute through.
    const declaredActionType =
      typeof execution.action_type === 'string' && execution.action_type.length > 0
        ? execution.action_type
        : undefined;
    if (!declaredActionType) {
      recordBlocked(state, tool, {
        kind: 'bound',
        detail: `${tool.namespacedName} declares no action_type in its manifest's staticExecution.`,
        field: 'action_type',
        who: 'gateway',
        code: 'MISSING_ACTION_TYPE',
      });
      return {
        content: [{
          type: 'text',
          text: `Blocked by Gatekeeper: tool ${tool.namespacedName} declares no action_type in its ` +
            `manifest's staticExecution. A write cannot be bounds-checked without its action type — ` +
            `fix the integration manifest.`,
        }],
        isError: true,
      };
    }
    // When the profile declares an actionTypes registry (v0.5+ profiles), the
    // manifest's action_type must be a member — an unregistered value would
    // land in a cumulative bucket no bound governs. Profiles published before
    // the registry declare none; membership is then uncheckable and skipped.
    {
      const profileDef = getProfile(profile!);
      const registry = (profileDef?.boundsSchema as { actionTypes?: unknown } | undefined)
        ?.actionTypes;
      if (Array.isArray(registry) && registry.length > 0 && !registry.includes(declaredActionType)) {
        recordBlocked(state, tool, {
          kind: 'bound',
          detail: `action_type "${declaredActionType}" is not in profile ${profile}'s actionTypes registry.`,
          field: 'action_type',
          value: declaredActionType,
          who: 'gateway',
          code: 'INVALID_ACTION_TYPE',
        });
        return {
          content: [{
            type: 'text',
            text: `Blocked by Gatekeeper: action_type "${declaredActionType}" is not in profile ` +
              `${profile}'s actionTypes registry (${registry.join(', ')}). Fix the integration manifest.`,
          }],
          isError: true,
        };
      }
    }

    // Find all active authorizations matching this profile
    const { matching: matchingAuths, refusals } = eligibleMandates();

    // SIM1: a `simulationOnly` tool (load_simulation/clear_simulation) is
    // always listed in GATEWAY-WIDE simulation mode (toolAlwaysListed), so an
    // agent can see it before a setup mandate exists — or holding only the
    // ordinary day-to-day mandate (setup_daily_max: 0). Refuse with the SAME
    // "no mandate covers ..." wording used everywhere else (noMandateRefusal),
    // naming the action type in place of the profile: "a setup mandate" reads
    // clearer than "a sales mandate" here. Takes priority over the generic
    // checks below so the agent never sees a bound-exceeded message for a
    // tool it was never meant to have.
    //
    // Gated on `isSimulationMode()` too (not just `simulationOnly`): outside
    // gateway-wide simulation mode this must NOT fire — that would change the
    // refusal text of the existing, mandate-bound-check path the "three-week
    // test" onboarding flow already exercises without the gateway-wide
    // switch (hap-e2e simulation-setup.test.ts's "switching to work
    // mandates" case asserts the OLD setup_daily_max-exceeded wording).
    if (tool.gating?.simulationOnly && isSimulationMode() && !toolIsAuthorizedForDisplay(tool, matchingAuths)) {
      const actionType = staticExecution?.action_type;
      const mandateLabel = typeof actionType === 'string' ? actionType : profile!;
      recordBlocked(state, tool, {
        kind: 'not_authorized',
        detail: `No active authorization grants "${mandateLabel}" under profile "${profile}".`,
        field: mandateLabel,
        who: 'gateway',
        code: 'NO_MATCHING_MANDATE',
      });
      return { content: [{ type: 'text', text: noMandateRefusal(tool.namespacedName, mandateLabel, integrationManager.noMandateText?.(tool.integrationId), undefined, profile!) }], isError: true };
    }

    if (matchingAuths.length === 0) return noEligibleMandate(refusals);

    // Sealed arguments (sealed-args.ts): where the content is sealed, every
    // argument must be bound and shown, a declared reference, or declared
    // "not content" by the manifest. Anything else would change what is sent
    // without being on the card or in the ticket. Refused HERE — before any
    // proposal, bounds work or ticket. Judged under EVERY profile version a
    // matching mandate is under (what is bound differs by version): the
    // strictest wins, because the candidate picked later is not known yet.
    {
      const offending = new Set<string>();
      for (const id of new Set(matchingAuths.map(a => a.profileId))) {
        for (const arg of unclassifiedArgs(tool.gating!, getProfile(id)?.content_binding, args)) offending.add(arg);
      }
      if (offending.size > 0) {
        const names = [...offending];
        recordBlocked(state, tool, {
          kind: 'unsealed_arg',
          detail: `Argument ${names.map(n => `"${n}"`).join(', ')} would change what is sent without being shown or sealed.`,
          field: names[0],
          who: 'gateway',
          code: 'UNSEALED_ARG',
        });
        return { content: [{ type: 'text', text: sealedArgsRefusalText(tool.namespacedName, names) }], isError: true };
      }
    }

    // v0.8 (protocol.md → Ticket Issuance, stage 7; Validation Steps, step 8):
    // every value a bound reads MUST be a finite, non-negative number. Refused
    // here, before any mandate is chosen or anything leaves the machine —
    // the Authority Server would refuse the same request, and a proposal
    // carrying such a value could never become a ticket.
    {
      // Every profile (version) a matching mandate is under — the fields a
      // bound reads can differ between versions.
      const profileDefs = [...new Set(matchingAuths.map((a) => a.profileId))]
        .map((id) => getProfile(id))
        .filter((d): d is NonNullable<typeof d> => d !== undefined);
      for (const profileDef of profileDefs) {
        try {
          checkExecutionValues(hapWireExecutionContext(execution, profileDef), profileDef);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          const field = /executionContext\.([A-Za-z0-9_]+)/.exec(detail)?.[1];
          const bounds = field
            ? Object.entries(profileDef.boundsSchema?.fields ?? {})
              .filter(([, def]) => (def as { boundType?: { of?: string } }).boundType?.of === field)
              .map(([name]) => name)
            : [];
          recordBlocked(state, tool, {
            kind: 'bound',
            detail,
            ...(field ? { field } : {}),
            who: 'gateway',
            code: 'MALFORMED_TICKET_REQUEST',
          });
          return {
            content: [{
              type: 'text',
              text: `Blocked by Gatekeeper: ${field ? `"${field}" is not a number of zero or more` : 'a value a bound reads is not a number of zero or more'}` +
                `${bounds.length > 0 ? ` (read by ${bounds.join(', ')})` : ''} — ${detail}. Correct the request and try again.`,
            }],
            isError: true,
          };
        }
      }
    }

    // Blocking checks (decision 2026-10-21): a manifest check declared
    // `blocking` that FAILS refuses the call here — before any mandate is
    // selected, any card or proposal made, or the connector called. The
    // reads and the evaluation are the card's own (preview.ts/checks.ts);
    // nothing here names a connector. `not_checked` never blocks, so an
    // unreachable source cannot stop work; the connector's own refusal at
    // execution stays the second line of defence.
    const blockingFails = await failedBlockingChecks(integrationManager, tool.integrationId, tool.originalName, args);
    if (blockingFails.length > 0) {
      recordBlocked(state, tool, {
        kind: 'check',
        // A sentence without content: the check's own label only.
        detail: `Check failed: ${blockingFails.map((f) => f.label).join('; ')}.`,
        field: blockingFails[0].key,
        who: 'gateway',
        code: 'CHECK_FAILED',
      });
      return {
        content: [{
          type: 'text',
          text: `Refused: ${blockingRefusalReason(blockingFails)}. Nothing was proposed and nothing ran. ` +
            `This check reads the system's own data, so an approval cannot override it — correct the request ` +
            `(or the data in the system) and try again.`,
        }],
        isError: true,
      };
    }

    // Verify EVERY matching authorization and collect the ones that pass
    // ("passers"). Selection among them is most-specific-wins + fail-safe
    // (scope-specificity.ts / doc §7) — NOT first-pass-wins, which let an
    // overlapping grant silently override a stricter one by cache order.
    const errors: string[] = [];
    let ungoverned: ReturnType<typeof ungovernedActionType> = null;
    const passers: EnrichedAuthorization[] = [];
    // AU2: the same checks, captured structurally (code/field/bound/actual)
    // alongside the strings above — for the "Blocked" record only, never for
    // the agent-facing message built from `errors`.
    const structuredRefusals: Array<{ authorizationId: string; profileId: string; code: string; field?: string; bound?: unknown; actual?: unknown }> = [];
    // The profile's `scopeSchema.atLeastOne` (scope-rules.ts): a mandate whose scope
    // sets none of a group's fields cannot do the group's action types. Scope never
    // reaches the Authority Server, so this gateway is the only place that can refuse it.
    const atLeastOneRefusals: Array<{ authorizationId: string; field: string; sentence: string }> = [];
    // An omitted mapped argument leaves its field empty, and hap-core skips a
    // scope check on an empty field. Under a mandate whose scope constrains
    // that field, the connector would then act on its own default — e.g. post
    // PUBLIC under audience=connections. Fail closed per mandate.
    const leftEmpty = fieldsLeftByAbsentArgs(executionMapping, args, staticExecution);
    const absentArgRefusals: Array<{ authorizationId: string; hit: { field: string; args: string[] } }> = [];
    for (const candidate of matchingAuths) {
      const absent = constrainedButAbsent(leftEmpty, candidate.context as Record<string, unknown> | undefined);
      if (absent.length > 0) {
        const hit = absent[0];
        absentArgRefusals.push({ authorizationId: candidate.authorizationId, hit });
        errors.push(`${candidate.path}: the call omits ${hit.args.map(a => `"${a}"`).join(' or ')}, which this mandate's ${hit.field} constrains`);
        structuredRefusals.push({
          authorizationId: candidate.authorizationId,
          profileId: candidate.profileId,
          code: 'SCOPE_INVALID_VALUE',
          field: hit.field,
        });
        continue;
      }
      // Capability gate (enum boundType, e.g. records.json's archive_access/
      // delete_access on archive_record/delete_record): checked BEFORE the
      // Gatekeeper, same mechanism as the read branch's static read gate
      // above (`boundsSatisfyReadGate`) and for the same reason — hap-core's
      // Gatekeeper deliberately never compares an `enum` bound against
      // execution (gatekeeper.ts's 'enum' case): "the gateway tool-proxy
      // gates tool calls ... before they reach the Gatekeeper". Previously
      // this field was read ONLY inside the `category:"read"` branch, so a
      // write override declaring boundField/requiredValue had it silently
      // dropped at resolution time (integration-manager.ts's
      // resolveToolGating) and NEVER enforced anywhere — not here, not by
      // the Authority Server (its receipt route makes the identical "capability
      // flags are checked at attest time and at tool-proxy time, not here"
      // call). Fails this ONE candidate, same shape as a Gatekeeper refusal,
      // so selection still tries every other matching authorization.
      if (toolBoundField) {
        const gateOk = boundsSatisfyReadGate(
          (candidate.bounds ?? candidate.frame) as Record<string, string | number> | undefined,
          { boundField: toolBoundField, requiredValue: toolRequiredValue },
        );
        if (!gateOk) {
          errors.push(
            `${candidate.path}: requires "${toolBoundField}: ${toolRequiredValue}", ` +
            `but this authorization does not grant it`,
          );
          structuredRefusals.push({
            authorizationId: candidate.authorizationId,
            profileId: candidate.profileId,
            code: 'BOUND_EXCEEDED',
            field: toolBoundField,
            bound: toolRequiredValue,
          });
          continue;
        }
      }
      // Pass v0.4 enriched fields (bounds/context from gate store) to gatekeeper
      const { result } = await state.gatekeeper.verifyExecution(candidate.authorizationId, execution, {
        bounds: candidate.bounds,
        context: candidate.context,
      });
      const capped = result.approved
        ? zeroCappedBound(candidate.profileId, (candidate.bounds ?? candidate.frame) as Record<string, string | number> | undefined, typeof execution.action_type === 'string' ? execution.action_type : undefined)
        : null;
      if (result.approved && capped) {
        errors.push(`${candidate.path}: ${capped} is 0 — this mandate does not allow "${execution.action_type}"`);
        structuredRefusals.push({
          authorizationId: candidate.authorizationId,
          profileId: candidate.profileId,
          code: 'BOUND_EXCEEDED',
          field: typeof execution.action_type === 'string' ? execution.action_type : undefined,
          bound: 0,
        });
      } else if (result.approved && (ungoverned = ungovernedActionType(
        candidate.profileId,
        (candidate.bounds ?? candidate.frame) as Record<string, string | number> | undefined,
        String(execution.action_type),
        Boolean(toolBoundField),
        execution,
      ))) {
        // Wording of the first two approved, 2026-12-05. The limit is named by the profile's own display name.
        // "Too old" only when a newer version of the profile has a limit for this action type; when none
        // has, a new mandate would not help either.
        const actionWord = String(execution.action_type);
        const Action = `${actionWord.charAt(0).toUpperCase()}${actionWord.slice(1)}`;
        const boundFields = (getProfile(candidate.profileId)?.boundsSchema?.fields ?? {}) as Record<string, { displayName?: string }>;
        const limitNames = ungoverned.couldGovern.map((n) => boundFields[n]?.displayName ?? n);
        errors.push(ungoverned.couldGovern.length > 0
          ? `${candidate.path}: ${Action} is not allowed under this mandate until the person sets a limit for it (${limitNames.join(' or ')}). Nothing ran and no ticket was requested.`
          : newerVersionCanLimit(candidate.profileId, actionWord, execution)
            ? `${candidate.path}: This mandate is too old to cover ${actionWord}. The person grants a new one.`
            : `${candidate.path}: ${Action} is not allowed under this mandate, and no limit can be set for it. Nothing ran and no ticket was requested.`);
        structuredRefusals.push({
          authorizationId: candidate.authorizationId,
          profileId: candidate.profileId,
          code: 'UNGOVERNED_ACTION_TYPE',
          field: String(execution.action_type),
        });
      } else if (result.approved) {
        const unmet = unmetForAction(getProfile(candidate.profileId) as never, candidate.context, typeof execution.action_type === 'string' ? execution.action_type : undefined);
        if (unmet) {
          const sentence = atLeastOneExecutionRefusal(getProfile(candidate.profileId) as never, unmet);
          errors.push(`${candidate.path}: ${sentence}`);
          atLeastOneRefusals.push({ authorizationId: candidate.authorizationId, field: unmet.group.fields[0], sentence });
          structuredRefusals.push({
            authorizationId: candidate.authorizationId,
            profileId: candidate.profileId,
            code: 'SCOPE_INVALID_VALUE',
            field: unmet.group.fields[0],
          });
        } else {
          passers.push(candidate);
        }
      } else {
        const reasons = result.errors.map(e => {
          if (e.code === 'BOUND_EXCEEDED' || e.code === 'SCOPE_INVALID_VALUE') {
            return `${candidate.path}: ${e.field}: ${e.message}`;
          }
          return `${candidate.path}: ${e.message}`;
        });
        errors.push(...reasons);
        for (const e of result.errors) {
          structuredRefusals.push({
            authorizationId: candidate.authorizationId,
            profileId: candidate.profileId,
            code: e.code,
            field: e.field,
            bound: e.bound,
            actual: e.actual,
          });
        }
      }
    }

    if (passers.length === 0 && absentArgRefusals.length > 0 && absentArgRefusals.length === matchingAuths.length) {
      // Every mandate that could carry the call constrains a field the call
      // left empty: name the argument, nothing run, no ticket or proposal.
      const { hit } = absentArgRefusals[0];
      const only = absentArgRefusals.length === 1 ? absentArgRefusals[0] : undefined;
      const def = getProfile(matchingAuths[0].profileId)?.scopeSchema?.fields?.[hit.field] as { displayName?: string } | undefined;
      const label = def?.displayName ? `"${def.displayName}" (${hit.field})` : hit.field;
      const text = absentArgRefusalText(tool.namespacedName, hit, label);
      recordBlocked(state, tool, {
        kind: 'scope',
        detail: `The call omits ${hit.args.join(', ')}; the mandate constrains ${hit.field}.`,
        field: hit.field,
        ...(only ? { mandateId: only.authorizationId } : {}),
        who: 'gateway',
        code: 'SCOPE_INVALID_VALUE',
      });
      return { content: [{ type: 'text', text }], isError: true };
    }

    if (passers.length === 0 && atLeastOneRefusals.length > 0 && atLeastOneRefusals.length === matchingAuths.length) {
      // Every mandate that could carry the call names none of a required group:
      // the one sentence, nothing run, no ticket or proposal requested.
      const only = atLeastOneRefusals.length === 1 ? atLeastOneRefusals[0] : undefined;
      recordBlocked(state, tool, {
        kind: 'scope',
        detail: atLeastOneRefusals[0].sentence,
        field: atLeastOneRefusals[0].field,
        ...(only ? { mandateId: only.authorizationId } : {}),
        who: 'gateway',
        code: 'SCOPE_INVALID_VALUE',
      });
      return {
        content: [{ type: 'text', text: `${atLeastOneRefusals[0].sentence} Nothing ran.` }],
        isError: true,
      };
    }

    if (passers.length === 0) {
      recordGatekeeperRefusal(state, tool, structuredRefusals);
      return {
        content: [{
          type: 'text',
          text: `Tool call rejected by Gatekeeper. Tried ${matchingAuths.length} authorization(s):\n` +
            errors.map(e => `  - ${e}`).join('\n') +
            '\nNothing ran. Tell the person which limit or scope stopped it. To change it they edit the mandate (**Mandates**, open it, **Edit**, sign again); or ask for something smaller. Do not retry the same call.',
        }],
        isError: true,
      };
    }

    // Most-specific-wins + fail-safe selection over the profile's scope schema.
    // Generic: specificity is set-containment over scopeSchema.keyOrder — no
    // per-profile code. A tie / partial overlap / no-scope profile falls back to
    // requiring approval if any passer does (never a silent bypass).
    const contextKeys = getProfile(passers[0].profileId)?.scopeSchema?.keyOrder ?? [];

    // Fallback on a stale-mandate refusal (see isStaleMandateRefusal): the AS
    // — not this process's local cache — is the source of truth on whether a
    // mandate is still valid. `attemptWithCandidates` reruns selection over a
    // candidate pool that shrinks by exactly the refused mandate on each
    // retry, so it is bounded by `passers.length`: at most one attempt per
    // distinct mandate, never the same id twice, and no path that loops
    // forever against an AS that keeps refusing.
    // An attachment narrows the pool to the mandates that allow its source
    // BEFORE selection — otherwise a newer, allowing mandate can lose to an
    // older one that cannot carry attachments at all.
    let pool = passers;
    if (tool.gating?.attachmentsArg) {
      const raw = args[tool.gating.attachmentsArg];
      const refs = Array.isArray(raw)
        ? raw.filter((r): r is { connector: string; kind: string } =>
            !!r && typeof r === 'object' && typeof (r as { connector?: unknown }).connector === 'string' && typeof (r as { kind?: unknown }).kind === 'string')
        : [];
      const narrowed = candidatesAllowingAttachments(passers, refs, (id) => getProfile(id) as never);
      if (narrowed.allowed.length === 0) {
        recordAttachmentRefusal(state, tool, passers, refs);
        return {
          content: [{ type: 'text', text: attachmentNotAllowedText({
            tool: tool.namespacedName,
            area: areaName(tool.gating.profile ?? ''),
            candidates: passers,
            refs,
            profileOf: (id) => getProfile(id) as never,
            titleOf: (connector, kind) => sourceTitleOf(connector, kind),
          }) }],
          isError: true,
        };
      }
      pool = narrowed.allowed;
    }
    return attemptWithCandidates(pool);

    // `candidates` is never empty: the initial call passes `passers`, already
    // checked non-empty above, and the only recursive call site below only
    // recurses when at least one candidate remains — when none do, it returns
    // the AS's own refusal directly instead of recursing into an empty pool.
    // `earlier` carries the refusals of candidates already dropped for THIS call
    // because the server would not create a proposal on them (proposalRefusalNote).
    async function attemptWithCandidates(candidates: EnrichedAuthorization[], earlier: ProposalRefusalNote[] = []): Promise<ToolResult> {
      const selection = selectAuthorization(
        contextKeys,
        candidates.map(a => ({
          id: a.authorizationId,
          auth: a,
          context: a.context ?? {},
          requiresApproval: (a.deferredCommitmentDomains ?? []).length > 0,
        })),
      );
      const auth = selection.chosen.auth;
      if (selection.superseded.length > 0) {
        console.error(
          `[Suveren MCP] selection(${tool.namespacedName}): chose ${auth.authorizationId} ` +
            `(${selection.reason}) over [${selection.superseded.map(s => s.id).join(', ')}]`,
        );
      }

        // Every SP reference (receipt, proposals, summary) is the per-ceremony id.
        const authzId = auth.authorizationId;

        // The server refused to create a proposal on this mandate because it
        // could never be ticketed (see proposalRefusalNote). Drop the mandate
        // from THIS call's pool and select again among the rest; when none is
        // left, one refusal with the real reason(s) and no proposal anywhere.
        const retryWithoutThisMandate = (note: ProposalRefusalNote): Promise<ToolResult> => {
          if (note.kind === 'dead-mandate') state.cache.invalidate(auth.authorizationId, note.code);
          const remaining = candidates.filter(c => c.authorizationId !== auth.authorizationId);
          const notes = [...earlier, note];
          if (remaining.length === 0) {
            recordAsRefusal(state, tool, auth.authorizationId, note.detail);
            console.error(
              `[Suveren MCP] proposal(${tool.namespacedName}): no mandate left after ${note.code} on ${auth.authorizationId}`,
            );
            return Promise.resolve({ content: [{ type: 'text', text: proposalRefusalText(notes, (id) => getProfile(candidates.find((c) => c.authorizationId === id)?.profileId ?? '')) }], isError: true });
          }
          console.error(
            `[Suveren MCP] proposal(${tool.namespacedName}): ${note.code} on ${auth.authorizationId} → ` +
              `retrying with [${remaining.map(c => c.authorizationId).join(', ')}]`,
          );
          return attemptWithCandidates(remaining, notes);
        };

        // Enforce the SIGNED commitment_mode (defense against a downgrade via
        // unsigned AS metadata). For an honest AS, commitment_mode === 'review'
        // always comes with deferred commitment domains; if the signed payload
        // says review/review_above_cap but the AS supplied none, the unsigned
        // routing data contradicts the signature — fail closed rather than
        // silently auto-executing an action that required approval.
        if (isCommitmentDowngrade(auth)) {
          return {
            content: [{
              type: 'text',
              text: `Refusing to execute ${tool.originalName}: the signed authorization requires review ` +
                `(commitment_mode="${auth.signedCommitmentMode}") but the Authority Server returned no pending ` +
                `approvers. This inconsistency (a possible commitment-mode downgrade) is rejected fail-closed. ` +
                `Nothing ran. Tell the person to open the mandate under **Mandates** and give it again.` + onOwnServer('If it happens again, the person tells their administrator, who runs the Authority Server.'),
            }],
            isError: true,
          };
        }

        // Documents/inserts by reference (item 1 of "emails carry documents
        // by reference") — resolve for display now that a SPECIFIC mandate
        // is selected, against ITS OWN attachment-source scope
        // value (never resolved before a mandate is chosen). "Resolve for
        // display" only: fetches each document to seal its fingerprint and
        // substitutes any inserted value into the text (so content binding
        // and every card show the FINAL text) — it does NOT yet embed
        // attachment bytes. `callArgs` (not the outer `args`) carries the
        // result for the rest of THIS attempt; a retry on another candidate
        // re-resolves from the original, untouched `args`.
        let callArgs = args;
        if (tool.gating?.attachmentsArg || tool.gating?.insertFields?.length) {
          const allowedSourcesValue = attachmentSourcesValue(getProfile(auth.profileId) as never, auth.context);
          const resolved = await resolveAttachmentsAndInserts(integrationManager, tool, auth.profileId, args, allowedSourcesValue);
          if (!resolved.ok) {
            return { content: [{ type: 'text', text: resolved.message }], isError: true };
          }
          callArgs = resolved.sealed
            ? { ...resolved.args, [ATTACHMENTS_SEALED_META_KEY]: resolved.sealed }
            : resolved.args;
        }

        // Check for deferred commitment domains — submit proposal instead of executing
        if ((auth.deferredCommitmentDomains ?? []).length > 0) {
          const slot = reserveProposal(state, tool, authzId);
          if (!slot.ok) return slot.result;
          let filed = false;
          try {
            const enrichedArgs = callArgs;
            // Item 7 — never put scope-constrained values on the wire; see
            // wireExecutionContext's doc comment. Both the submission and
            // this gateway's own record of it use the SAME filtered value,
            // so the later cross-check (commitments.ts) compares like for
            // like.
            const wireExecCtx = wireExecutionContext(auth.profileId, execution);
            // PE1 decision 3 — recipients besides the submitter (added
            // automatically by the control plane): the mandate owner, plus
            // every member whose domain is still pending (in team mode the
            // domain IS the member's account id — see who-label.ts).
            // 'owner' is the personal domain placeholder, not a user id — the owner
            // themselves is added from the mandate below (and the submitter by
            // the control plane), so it must not count as an unreadable recipient.
            let recipientUserIds: string[] = auth.deferredCommitmentDomains.filter((d) => d !== 'owner');
            try {
              const summary = await state.spClient.getAuthorizationSummary(authzId);
              if (summary?.created_by) recipientUserIds = [summary.created_by, ...recipientUserIds];
            } catch {
              // best effort — proceed with just the domain members
            }
            recipientUserIds = [...new Set(recipientUserIds)];
            // AU4 — snapshot a preview read NOW, for a tool whose declared
            // preview carries no `version` (the connector has no revision
            // enforcement of its own). undefined for everything else — see
            // computeSubmissionPreviewHash's doc comment. Taken BEFORE the
            // filing (it needs no proposal id): once the proposal is on the
            // Authority Server, the local record below follows with no
            // connector read in between, or the owner's own card would read
            // nothing meanwhile (R3-1, card-reads-here.ts).
            const previewHash = await computeSubmissionPreviewHash(
              integrationManager,
              tool.integrationId,
              tool.originalName,
              enrichedArgs,
            );
            const { proposal, unreadableFor, unreadableReaders } = await state.spClient.submitProposal({
              authorizationId: authzId,
              profileId: auth.profileId,
              path: auth.path,
              pendingDomains: auth.deferredCommitmentDomains,
              tool: tool.namespacedName,
              toolArgs: enrichedArgs,
              executionContext: wireExecCtx,
              recipientUserIds,
              // v0.8 — the normative proposal object (protocol.md → Proposals).
              mandateId: auth.mandateId,
              boundsHash: auth.boundsHash,
              actionType: declaredActionType,
              ...v08ProposalReaders(auth),
              ...cardContextArg(integrationManager, tool, addedLinePreview(tool, enrichedArgs, auth.subjects?.[0]), mappedAtMs, completedForCard),
            });
            filed = true;
            // Record what WE submitted — ticket-verify.ts / commitments.ts
            // compares against this at execution time rather than trusting
            // the AS's echoed-back tool/args at face value.
            state.proposalSubmissions.record({
              proposalId: proposal.id,
              tool: tool.namespacedName,
              toolArgs: enrichedArgs,
              executionContext: wireExecCtx,
              authorizationId: authzId,
              profileId: auth.profileId,
              previewHash,
              actionType: declaredActionType,
              mandateId: auth.mandateId,
            });
            integrationManager.builtinProposed?.(tool, enrichedArgs, proposal.id);
            // Who decides, in words the AI can pass on: never a domain (an account id). A `review` mandate above the team's cap
            // also needs the colleagues the Authority Server named (protocol 0.8, Group roles, rule 7): the owner AND them.
            const deciders = auth.deferredCommitmentDomains.length > 1 ? `the approval of ${auth.deferredCommitmentDomains.length} people` : 'the person\'s approval';
            const colleaguesToo = (proposal.pendingApprovers?.length ?? 0) > 0 ? (() => {
              const n = signedMandateFacts(auth.attestations, auth.mandateId)?.aboveCapApprovals ?? 1;
              return ` It is above the team's approval cap, so ${n === 1 ? 'a colleague' : `${n} colleagues`} must approve it too.`;
            })() : '';
            return {
              content: [{
                type: 'text',
                // "from domain <account id>" replaced by the area and who decides (text round 2027-01-01: kept).
                text: `Awaiting commitment: ${tool.originalName} (${areaName(auth.profileId)}) waits for ${deciders}.${colleaguesToo}\n` +
                  `Proposal ID: ${proposal.id}. Check status with check-pending-commitments(proposal_id: "${proposal.id}").` +
                  (await unreadableForNote(unreadableFor ?? [], state)) +
                  unreadableReadersNote(unreadableReaders, await readerNames(state, unreadableReaders)) +
                  // Optional wait (2026-10-19): the AI can stay on the line instead of ending its turn.
                  `\nTell the person what you proposed and that it waits until the person approves it under **Approvals** on the Suveren Gateway page, or in the Suveren app on their phone if they added one; ` +
                  `then you may wait for the decision: check-pending-commitments(proposal_id: "${proposal.id}", wait_seconds: 50).`,
              }],
            };
          } catch (err) {
            if (!filed && err instanceof SPProposalError) slot.release(); // the Authority Server answered and refused: not filed, not counted
            // The submission's 401 (if that's what it was) already cleared our
            // session inside SPClient.fetch() — check the RESULT, not the error
            // shape, so this catches it regardless of how submitProposal threw.
            const refusedNote = proposalRefusalNote(err, auth);
            if (refusedNote) return retryWithoutThisMandate(refusedNote);
            if (!state.spClient.isUnlocked()) {
              return {
                content: [{ type: 'text', text: await lockedNoticeNow(`use ${tool.namespacedName}`, state.spClient.getLockReason() ?? 'expired', state.spClient.url) }],
                isError: true,
              };
            }
            return {
              content: [{ type: 'text', text: `Failed to submit proposal: ${err instanceof Error ? err.message : String(err)}` }],
              isError: true,
            };
          }
        }

        // Documents/inserts by reference, continued — no approval gap exists
        // on this (automatic) path, so finalize (re-resolve + build the
        // transport payload) runs immediately, before the receipt is even
        // requested: a stale document here is refused fail-fast, with no AS
        // round trip wasted on a call that cannot complete. `finalArgs` (not
        // `callArgs`) is what gets content-bound, sent to the AS, archived,
        // and finally executed; `callArgs` (fingerprints only, no bytes)
        // stays available below for the 409/above-cap proposal fallback,
        // which must never carry embedded bytes into a stored proposal.
        let finalArgs = callArgs;
        let rebuildTransport: ((a: Record<string, unknown>) => Record<string, unknown>) | undefined;
        if (tool.gating?.attachmentsArg || tool.gating?.insertFields?.length) {
          const finalized = await finalizeAttachmentsForExecution(integrationManager, tool.integrationId, callArgs, tool.gating?.message, tool.gating?.maxAttachmentBytes);
          if (!finalized.ok) {
            return { content: [{ type: 'text', text: finalized.message }], isError: true };
          }
          finalArgs = finalized.args;
          rebuildTransport = finalized.rebuildTransport;
        }

        // What the journal hashes and the ticket archive keeps: the call WITHOUT
        // the attachment bytes (`callArgs` — the sealed fingerprints instead),
        // the same shape the review path records from its proposal. The bytes
        // are pinned by the sealed sha256; keeping a 33 MB MIME message here
        // would push every ticket with a file over the archive's size cap, and
        // the ticket would then show "not kept" instead of what was sent.
        const recordedArgs = callArgs;

        // v0.8 (protocol.md → Ticket Issuance, stage 7): an absent value for
        // the field a governing `cumulative_sum` bound reads is refused — the
        // spend cannot be counted. Only under an automatic mandate: under
        // review_above_cap the Authority Server routes it to an approval, and
        // a committed above-cap approval adds zero. A v0.8 rule, so only under
        // a v0.8 mandate: a v0.7 mandate is exercised under 0.7 rules, where
        // an amount-less call under a sum bound is issued (e.g. Mollie tools
        // without an amount, which charge profiles do not yet exclude via
        // appliesTo — see the profile track).
        if (auth.signedCommitmentMode === 'automatic' && auth.mandateVersion === '0.8') {
          const profileDef = getProfile(auth.profileId);
          const missing = profileDef
            ? missingSumFields(wireExecutionContext(auth.profileId, execution), profileDef, declaredActionType!) // checked non-empty above
            : [];
          if (missing.length > 0) {
            const detail = `"${missing[0].field}" is required by the bound ${missing[0].bound} for "${declaredActionType}" calls, but this call carries none.`;
            recordBlocked(state, tool, {
              kind: 'bound',
              detail,
              field: missing[0].field,
              who: 'gateway',
              code: 'BOUND_EXCEEDED',
            });
            return {
              content: [{
                type: 'text',
                text: `Blocked by Gatekeeper: ${detail} Without it the spend cannot be counted against the mandate, so nothing ran.`,
              }],
              isError: true,
            };
          }
        }

        // Request receipt from SP (pre-flight — fail closed).
        //
        // `action` is the tool identifier used by the SP for the
        // PROPOSAL_MISMATCH equality check in review mode. In automatic
        // mode there's no proposal to match; we use the namespaced tool
        // name for consistency with the review-mode path.
        //
        // `actionType` tells the SP which bounds field to enforce
        // (e.g. write_daily_max vs delete_daily_max vs post_daily_max).
        // It MUST come from the integration manifest's staticExecution —
        // no prefix-based fallbacks. Presence and registry membership were
        // validated fail-closed above (declaredActionType), and the AS
        // rejects requests without it (INVALID_ACTION_TYPE) — its old
        // name-derived fallback is deleted.
        // Receipt id captured pre-flight, used to embed a verification link in
        // the outgoing content (Category-A profiles). Hoisted so it's in scope
        // after the try/catch where the downstream call happens.
        let receiptId: string | undefined;
        // v0.8 — the request this call's ticket answers (its idempotencyKey),
        // once the `requested` journal row for it has been written.
        let autoRequestKey: string | undefined;
        try {
          const actionType = declaredActionType;

          // M3: one stable idempotency key per tool invocation, generated
          // once here and reused across postReceipt's internal retries. If a
          // transient failure hides the AS response after it already counted
          // this execution, the retry returns the original receipt rather than
          // double-counting against the authority's bounds.
          // v0.5 Content Provenance: if the profile declares content_binding,
          // hash the agent's content (pre-footer `finalArgs`) and send the hash only.
          const binding = computeContentBinding(auth.profileId, tool, finalArgs, actionType);
          // G4: generated once here, sent on every postReceipt attempt
          // (including its internal retries) AND checked below against the
          // ticket the AS signs — binding the ticket to THIS invocation, not
          // just to "a call shaped like this one". See ticket-verify.ts.
          const idempotencyKey = randomUUID();
          // Item 7 — never put scope-constrained values on the wire; see
          // wireExecutionContext's doc comment. Used for BOTH the request
          // and the ticket-verify.ts cross-check below, so the ticket the
          // AS echoes back (which only ever contains what it was sent) is
          // compared against the same filtered shape, not the full one.
          const wireExecCtx = wireExecutionContext(auth.profileId, execution);
          // Device keys: THIS gateway reads whether the call is above the cap the owner signed. The Authority Server answers FIRST (owner's
          // decision 2026-12-23, "server first"): its refusals and eligible approvers are what the person and the AI see. The reading below
          // is the LAST guard: if the Authority Server issued a ticket anyway, the call still does not run, it goes to approval (the
          // decisions are then checked again before it runs). Switch off or no chain: as before.
          const above = await directCallAboveCap({
            authorizationId: authzId, attestations: auth.attestations, mandateId: auth.mandateId, executionContext: wireExecCtx,
            profile: getProfile(auth.profileId) as never, grantGate: directPathGate(state),
            bounds: (auth.bounds ?? auth.frame) as Record<string, unknown> | undefined, actionType,
          });
          if (!above.ok) {
            return { content: [{ type: 'text', text: `Blocked: whether this call is above the cap of its mandate could not be settled here (${above.code}): ${above.text} Nothing ran.` }], isError: true };
          }
          // Above the cap by a reading the Authority Server cannot share (a cumulative cap, a cap this gateway cannot read, no local
          // profile): it would see the call as within its cap, issue a ticket and COUNT it, and the action would be counted a second time
          // when it runs after approval. Nothing may be counted for an action that never ran, so no ticket is asked for: the call goes
          // to approval at once, naming the signed approvers.
          if (above.aboveCap && above.asCanSee === false) throw new SPReceiptError('approval required: above the cap of the signed mandate (decided on this gateway)', 409, { errors: [{ code: 'APPROVAL_REQUIRED', message: 'above the signed cap', approvers: above.approvers ?? [] }] });
          // v0.8 — One execution per ticket, rule 1: the `requested` row is
          // written BEFORE the ticket request leaves the machine, keyed on the
          // request (the idempotencyKey). A lost response leaves this row,
          // and that is the one case a replayed ticket may run.
          // (`?.` only for SharedState test doubles that predate the requested
          // state; the real journal always has it.)
          state.executionJournal?.requested?.({ requestKey: idempotencyKey, tool: tool.namespacedName, argsHash: hashToolArgs(recordedArgs) });
          autoRequestKey = idempotencyKey;
          const { receipt, idempotent } = await state.spClient.postReceipt({
            authorizationId: authzId,
            // Optional cross-check — the AS fails closed on a mismatch.
            boundsHash: auth.boundsHash,
            // v0.8 — the mandate this call runs under, by its signed id, so a
            // revoked mandate and its replacement (same bounds_hash) cannot be
            // confused (Ticket Request Schema, rule 1).
            mandateId: auth.mandateId,
            profileId: auth.profileId,
            action: tool.namespacedName,
            actionType,
            executionContext: wireExecCtx,
            amount: cumulativeSumValue(getProfile(auth.profileId), execution),
            idempotencyKey,
            // Privacy: send the hash and how to reproduce it — never the
            // preimage. `binding` also carries `boundContent`, the plaintext
            // that was hashed (an email's to/cc/subject/body); it stays on
            // this machine for the local archive, so it must be picked out
            // field by field rather than spread.
            ...(binding
              ? { contentHash: binding.contentHash, contentBinding: binding.contentBinding }
              : {}),
          });
          // The last guard (see above): above the signed cap, no ticket is a licence to run. The signed approvers (DIDs) ride in the
          // 409 body: the proposal names exactly the set the mandate signs. The ticket is not used (`receiptId` stays unset, so the
          // `requested` row closes as refused in the catch below).
          if (above.aboveCap) throw new SPReceiptError('approval required: above the cap of the signed mandate (decided on this gateway)', 409, { errors: [{ code: 'APPROVAL_REQUIRED', message: 'above the signed cap', approvers: above.approvers ?? [] }] });
          receiptId = typeof receipt?.id === 'string' ? receipt.id : undefined;

          // Verify the ticket BEFORE trusting it for anything — signature
          // against the PINNED key, and its own bound fields against what
          // was just requested. "No ticket, no execution" is meaningless if
          // the ticket itself is never checked. Fail closed: this throws
          // (caught below) rather than returning a result, so there is no
          // path from here to the downstream tool call on a ticket that
          // didn't verify.
          await verifyTicket(state.cache, receipt, {
            action: tool.namespacedName,
            executionContext: wireExecCtx,
            authorizationId: authzId,
            profileId: auth.profileId,
            actionType,
            boundsHash: auth.boundsHash,
            mandateId: auth.mandateId,
            mandateIds: auth.mandateIds,
            mandate: mandateForTicket(auth.attestations, receipt?.mandateId),
            idempotencyKey,
            contentHash: binding?.contentHash,
            contentBinding: binding?.contentBinding,
            replay: idempotent,
          });

          // Subject custody: keep the complete signed receipt (+ attestation
          // blobs) locally so the evidence stays verifiable without the AS.
          // FAIL-CLOSED (V8): written BEFORE the tool call below; if this
          // throws, the catch block refuses and the tool never runs — see
          // shared-state.ts#archiveReceipt / receipt-archive.ts's
          // ArchiveWriteError.
          await state.archiveReceipt(receipt, {
            authorizationId: authzId,
            profileId: auth.profileId,
            boundsHash: auth.boundsHash,
            contextHash: auth.contextHash,
            bounds: auth.bounds ?? auth.frame,
            context: auth.context,
            intent: auth.gateContent?.intent,
            attestations: auth.attestations,
            // Automatic path has no proposal, so without this the archive
            // would hold a hash of content it cannot reproduce.
            boundContent: binding?.boundContent,
            // UI spec §14 — what this call sends, exactly the object the
            // journal's argsHash is computed from below
            // (`hashToolArgs(recordedArgs)`), so the ticket view can show it and
            // check it (incl. any attachments' sealed fingerprints — UI spec
            // §15.2). Same write, so it is as fail-closed and as encrypted
            // as the rest of the entry.
            sentArgs: recordedArgs,
          });
        } catch (err) {
          // v0.8 — a ticket that was requested but never issued (the AS refused,
          // or the transport failed before any ticket arrived) closes its
          // `requested` journal row: nothing ran, and the row says so.
          if (autoRequestKey && !receiptId) {
            const refusalCode = err instanceof SPReceiptError
              ? (readRefusal(err.body).code ?? 'TICKET_REFUSED')
              : 'REQUEST_FAILED';
            state.executionJournal?.refusedBeforeTicket?.(autoRequestKey, 'as_refused', refusalCode);
          }
          // The ticket didn't verify — either its signature disagrees with
          // the pinned Authority Server key, or its own bound fields
          // disagree with what was just requested. Refuse AND lock: this is
          // exactly the "different server / tampered ticket" case pinning
          // exists to catch, so a human must notice, not just this one call.
          if (err instanceof AsKeyMismatchError || err instanceof TicketBindingMismatchError) {
            void notifyControlPlane('as-key-mismatch');
            return {
              content: [{ type: 'text', text: `Blocked: ${err.message}` }],
              isError: true,
            };
          }

          // V8: the local evidence archive could not be written (or had no
          // issuer key to resolve) BEFORE this call reached the point of
          // executing the downstream tool. Fail closed: a ticket already
          // issued but never archived leaves no local proof of what was
          // approved if the AS later becomes unreachable. This is a LOCAL
          // fault (disk, or this process's own state) — unlike an
          // AsKeyMismatchError, it says nothing about the Authority Server's
          // trustworthiness, so it does not invalidate the mandate or lock
          // the gateway.
          if (err instanceof ArchiveWriteError) {
            return {
              content: [{ type: 'text', text: `Blocked: the ticket could not be archived locally — ${err.message}. The action was not executed. ${TICKET_COUNTED_NOT_RUN}` }],
              isError: true,
            };
          }

          // The profile binds a declared field set and this call cannot supply
          // it. Refuse: issuing the receipt anyway would produce one that
          // verifies while committing to less than it appears to.
          if (err instanceof ContentBindingError) {
            return {
              content: [{
                type: 'text',
                text: `Blocked: this action's content cannot be bound to the receipt — ${err.message}`,
              }],
              isError: true,
            };
          }

          // Item 9 (re-approval UX): a pre-0.7 mandate. Flag it (never
          // invalidate — see isVersionUnsupportedRefusal's doc comment) so
          // list-authorizations and the mandate brief show it as needing
          // re-approval, then fall back exactly like a stale mandate: retry
          // with any OTHER eligible authorization on this profile, which
          // may already be re-approved under 0.7.
          if (err instanceof SPReceiptError && isVersionUnsupportedRefusal(err)) {
            state.cache.markNeedsReapproval(auth.authorizationId);
            const remaining = candidates.filter(c => c.authorizationId !== auth.authorizationId);
            if (remaining.length === 0) {
              recordAsRefusal(state, tool, auth.authorizationId, { code: 'VERSION_UNSUPPORTED' });
              return {
                content: [{
                  type: 'text',
                  text: `Blocked: mandate ${auth.authorizationId} must be signed again — the Authority Server ` +
                    `no longer accepts its protocol version. Ask the mandate owner to sign it again ` +
                    `(Mandates page → Sign again; see list-authorizations). ${err.message}`,
                }],
                isError: true,
              };
            }
            console.error(
              `[Suveren MCP] fallback(${tool.namespacedName}): mandate ${auth.authorizationId} needs ` +
                `re-approval (VERSION_UNSUPPORTED) → retrying with [${remaining.map(c => c.authorizationId).join(', ')}]`,
            );
            return attemptWithCandidates(remaining);
          }

          // A cumulative limit with no room left is a fact about THIS mandate's
          // limit (the count is shared by the group, the limit is not): skip it
          // for this call only and run the same selection over the rest. A
          // refused ticket consumed nothing and its journal row is closed
          // above, so the next candidate starts clean with its own key. With
          // no candidate left, the refusal below stands, with the server's
          // own reason.
          if (err instanceof SPReceiptError && err.statusCode === 403
              && readRefusal(err.body).code === 'CUMULATIVE_LIMIT_EXCEEDED') {
            const remaining = candidates.filter(c => c.authorizationId !== auth.authorizationId);
            if (remaining.length > 0) {
              console.error(
                `[Suveren MCP] fallback(${tool.namespacedName}): mandate ${auth.authorizationId} has no room ` +
                  `(CUMULATIVE_LIMIT_EXCEEDED) → retrying with [${remaining.map(c => c.authorizationId).join(', ')}]`,
              );
              return attemptWithCandidates(remaining, earlier);
            }
          }

          if (err instanceof SPReceiptError && isStaleMandateRefusal(err)) {
            // The mandate selected for THIS call failed validity at the AS —
            // not a bound/approval refusal, so retrying the same call under a
            // different mandate is safe: the call itself was never judged,
            // only the authority offered to cover it was found dead. Purge it
            // from the local cache (the AS, not this cache, decided it's
            // dead — list-authorizations/list-integrations must stop
            // offering it immediately, same as the pre-existing revoked-403
            // purge below) and retry ONCE for this mandate: drop it from
            // THIS call's candidate pool and recurse. A sibling call already
            // in flight keeps its own pool, so this never cross-cancels
            // another invocation's in-progress selection.
            const staleErr = (err.body?.errors as Array<{ code?: unknown }> | undefined)?.[0];
            state.cache.invalidate(auth.authorizationId, staleErr?.code);
            const code = staleErr?.code ?? 'unknown';
            const remaining = candidates.filter(c => c.authorizationId !== auth.authorizationId);
            if (remaining.length === 0) {
              // Nothing left to fall back to — fail closed with the Authority
              // Server's own reason, exactly as a single-candidate refusal
              // always has, rather than a generic "exhausted" message that
              // would hide WHY (revoked vs. expired vs. not found).
              recordAsRefusal(state, tool, auth.authorizationId, staleErr);
              console.error(
                `[Suveren MCP] fallback(${tool.namespacedName}): mandate ${auth.authorizationId} invalid ` +
                  `(${code}) — no remaining candidates`,
              );
              return {
                content: [{ type: 'text', text: `Blocked by SP: ${err.message} ${refusalNextStep(code, cardNameOf(tool))}` }],
                isError: true,
              };
            }
            console.error(
              `[Suveren MCP] fallback(${tool.namespacedName}): mandate ${auth.authorizationId} invalid ` +
                `(${code}) → retrying with [${remaining.map(c => c.authorizationId).join(', ')}]`,
            );
            return attemptWithCandidates(remaining);
          }

          if (err instanceof SPReceiptError && err.statusCode === 409) {
            // P8.2: SP returned approval_required — this action exceeds the team cap
            // for an above-cap authority. Route to per-action multi-party approval.
            //
            // SECURITY FIX (2026-10-15, found while verifying the suveren-as
            // review_above_cap fix end-to-end): every AS refusal uses the
            // uniform `{ approved: false, errors: [{ code, ..., approvers }] }`
            // envelope (error-envelope.ts) — `approvers` lives inside
            // `errors[0]`, never at the top level of the body. Reading
            // `err.body.approvers` directly was always `undefined`, so this
            // branch ALWAYS fell through to the "no approvers" fallback below
            // (which reads `approvers_frozen` — an unrelated, delegation-intent
            // field, never the TR5 above-cap approver list) and ended up
            // naming only the proposal's own creator as its sole pending
            // approver. This went unnoticed because no mandate ever reached
            // this code path live before the review_above_cap fix (every call
            // took the domain-deferred branch instead) — now that it does,
            // fixed at the source: read `approvers` from `errors[0]`.
            const rawBody = err.body as { errors?: Array<Record<string, unknown>> } & Record<string, unknown>;
            // The real AS envelope first; a bare body only as a fallback.
            const spBody = (rawBody?.errors?.[0] ?? rawBody) as {
              approvers?: string[];
              authorizationId?: string;
              field?: string;
              cap?: number;
            } | undefined;
            // Prefer approvers from the 409 body; fall back to frameMeta frozen list.
            let pendingApprovers: string[] = spBody?.approvers ?? [];
            // Fetched at most once, lazily — only the branches that actually
            // need it (the empty-roster fallback, and the TR5 exclusion
            // below) pay for the round trip.
            let summary: Awaited<ReturnType<typeof state.spClient.getAuthorizationSummary>> | undefined;
            const authSummary = async () => {
              if (summary === undefined) {
                try { summary = await state.spClient.getAuthorizationSummary(authzId); } catch { summary = null; }
              }
              return summary;
            };
            if (pendingApprovers.length === 0) {
              // Defensive fallback: fetch frameMeta to get approversFrozen.
              const s = await authSummary();
              if (s?.approvers_frozen) pendingApprovers = s.approvers_frozen;
            }
            // TR5 (content/0.7/review.md "Group roles…", rule 4; real-gateway
            // e2e, 2026-10-15): the proposer of an above-cap action never
            // counts as one of its own approvers in a TEAM-governed profile.
            // Decision #4 ("above-cap = everyone reviews, creator INCLUDED
            // regardless of authority-level mode") predates TR5 and is kept
            // for every OTHER case — the owner-chosen `review_above_cap`
            // mode OUTSIDE a team (the person names themself as their own
            // sole approver — the published v0.7 conformance vector pins
            // exactly this), and an unknown team status (never flip a
            // long-standing behaviour on an uncertain read). Only a
            // CONFIRMED team workspace (`isTeamGroup` returns `true`)
            // excludes the creator — never adds them, and strips them even
            // if the team's own roster happens to also list them as a
            // configured approver (being configured does not make
            // self-approval valid).
            const isTeam = typeof state.cache?.isTeamGroup === 'function'
              ? state.cache.isTeamGroup(auth.groupId)
              : undefined;
            // The mandate's owner — always fetched (not only when isTeam):
            // recorded on the proposal as `createdBy` regardless of mode
            // (item 2, 2026-10-15 — the card's "you can't approve your own
            // action" / proposer-only views key off this), and used both
            // below (exclude) and in the `else` (include, Decision #4).
            const ownerId = (await authSummary())?.created_by;
            if (isTeam === true) {
              if (ownerId) pendingApprovers = pendingApprovers.filter(uid => uid !== ownerId);
            } else if (ownerId && !pendingApprovers.some(x => x.startsWith('did:'))) {   // (signed DIDs: the set is exactly the mandate's, the owner is not added by account id)
              pendingApprovers = [ownerId, ...pendingApprovers];
            }
            const uniqueApprovers = [...new Set(pendingApprovers)];
            // PE1 decision 3 — the mandate owner is ALWAYS a recipient of the
            // proposal's encrypted content (so they can see what their own
            // authority is being asked to cover), independent of the TR5
            // exclusion above, which is about who may APPROVE, not who may
            // READ. Deduped: in the owner-chosen (non-team) case the owner
            // is typically already IN `uniqueApprovers` (they named
            // themselves), so this adds nothing new there.
            // (a DID, from a mandate decided on this gateway, is not an account id: readers by DID travel in `readers`)
            const recipientUserIds = (ownerId ? [...new Set([ownerId, ...uniqueApprovers])] : uniqueApprovers).filter(x => !x.startsWith('did:'));

            const slot = reserveProposal(state, tool, authzId);
            if (!slot.ok) return slot.result;
            let filed = false;
            try {
              // `callArgs` (fingerprints only, resolved for display above) —
              // never `finalArgs`, which may already carry embedded
              // attachment bytes: a proposal stored here must never carry
              // bytes (item 3 of "emails carry documents by reference").
              const enrichedArgs = callArgs;
              // Item 7 — never put scope-constrained values on the wire;
              // see wireExecutionContext's doc comment.
              const wireExecCtx = wireExecutionContext(auth.profileId, execution);
              // AU4 — see the deferred-commitment branch above for why, and why before the filing.
              const previewHash = await computeSubmissionPreviewHash(
                integrationManager,
                tool.integrationId,
                tool.originalName,
                enrichedArgs,
              );
              const { proposal, unreadableFor, unreadableReaders } = await state.spClient.submitProposal({
                authorizationId: authzId,
                profileId: auth.profileId,
                path: auth.path,
                pendingDomains: [],
                tool: tool.namespacedName,
                toolArgs: enrichedArgs,
                executionContext: wireExecCtx,
                pendingApprovers: uniqueApprovers,
                recipientUserIds,
                ...(ownerId ? { createdBy: ownerId } : {}),
                // v0.8 — the normative proposal object (protocol.md → Proposals).
                mandateId: auth.mandateId,
                boundsHash: auth.boundsHash,
                actionType: declaredActionType,
                ...v08ProposalReaders(auth),
                ...cardContextArg(integrationManager, tool, addedLinePreview(tool, enrichedArgs, auth.subjects?.[0]), mappedAtMs, completedForCard),
              });
              filed = true;
              state.proposalSubmissions.record({
                proposalId: proposal.id,
                tool: tool.namespacedName,
                toolArgs: enrichedArgs,
                executionContext: wireExecCtx,
                authorizationId: authzId,
                profileId: auth.profileId,
                previewHash,
                actionType: declaredActionType,
                mandateId: auth.mandateId,
              });
              // The number comes from the Authority Server's own list of eligible approvers (the filed proposal), never from the owner:
              // the signed list may name the owner by DID, and the account-id filter above cannot see that. In a team neither the owner
              // nor the filer counts (the same rule check-pending-commitments counts by).
              const ownerDid = signedMandateFacts(auth.attestations, auth.mandateId)?.ownerDid;
              const reviewers = isTeam === true
                ? eligibleReviewers(proposal.pendingApprovers ?? uniqueApprovers, [ownerId, ownerDid, proposal.createdBy])
                : [...new Set(proposal.pendingApprovers ?? uniqueApprovers)];
              if (reviewers.length === 0) {
                // never "0 reviewer(s)"
                return {
                  content: [{
                    type: 'text',
                    // approved 2026-12-23
                    text: `This action needs a colleague's approval, but nobody who may approve it is on the team's member list any more. Proposal ID: ${proposal.id}. ` +
                      `Tell the person; they decide who approves it now.`,
                  }],
                  isError: true,
                };
              }
              return {
                content: [{
                  type: 'text',
                  text: `Action exceeds team cap. Approval required from ${reviewers.length} reviewer(s).\n` +
                    `Proposal ID: ${proposal.id}. Use check-pending-commitments to track status.` +
                    (await unreadableForNote(unreadableFor ?? [], state)) +
                    unreadableReadersNote(unreadableReaders, await readerNames(state, unreadableReaders)),
                }],
              };
            } catch (proposalErr) {
              if (!filed && proposalErr instanceof SPProposalError) slot.release(); // the Authority Server answered and refused: not filed, not counted
              const refusedNote = proposalRefusalNote(proposalErr, auth);
              if (refusedNote) return retryWithoutThisMandate(refusedNote);
              if (!state.spClient.isUnlocked()) {
                return {
                  content: [{ type: 'text', text: await lockedNoticeNow(`use ${tool.namespacedName}`, state.spClient.getLockReason() ?? 'expired', state.spClient.url) }],
                  isError: true,
                };
              }
              return {
                content: [{ type: 'text', text: `Failed to submit approval proposal: ${proposalErr instanceof Error ? proposalErr.message : String(proposalErr)}` }],
                isError: true,
              };
            }
          }

          if (err instanceof SPReceiptError && err.statusCode === 422) {
            // Hard ceiling — no approver path configured. Bubble as a hard error.
            recordAsRefusal(state, tool, auth.authorizationId, (err.body?.errors as Array<{ code?: unknown }> | undefined)?.[0]);
            return {
              content: [{ type: 'text', text: `Action blocked: ${err.message} (hard team ceiling — contact the team admin)` }],
              isError: true,
            };
          }

          if (err instanceof SPReceiptError && err.statusCode === 403) {
            // SP rejected — limit exceeded or revoked. If revoked, purge the
            // cached mandate so list-authorizations/list-integrations
            // reflect reality instead of serving a stale "authorized" view.
            // Matched on the canonical code, never the free-text message.
            const errors403 = err.body?.errors as Array<{ code?: unknown; field?: unknown; expected?: unknown; actual?: unknown }> | undefined;
            if (errors403?.[0]?.code === 'MANDATE_REVOKED') {
              state.cache.invalidate(auth.authorizationId, 'MANDATE_REVOKED');
            }
            recordAsRefusal(state, tool, auth.authorizationId, errors403?.[0]);
            return {
              content: [{ type: 'text', text: `Blocked by SP: ${err.message} ${refusalNextStep(errors403?.[0]?.code, cardNameOf(tool), { profile: getProfile(auth.profileId) as never, field: errors403?.[0]?.field, value: errors403?.[0]?.expected })}` }],
              isError: true,
            };
          }
          // A 401 here means the AS session ended (30-day expiry, or revoked)
          // — SPClient.fetch() already cleared it fail-fast for every other
          // in-flight call. Report the reason, not a bare "Authentication
          // required" that reads like a transient SP fault.
          if (!state.spClient.isUnlocked()) {
            return {
              content: [{ type: 'text', text: await lockedNoticeNow(`use ${tool.namespacedName}`, state.spClient.getLockReason() ?? 'expired', state.spClient.url) }],
              isError: true,
            };
          }
          // The server answered 503 with its own sentence (rules could not be checked): the AI is told that, not "unreachable".
          const retryLater = asRetryLaterMessage(err);
          if (retryLater) return { content: [{ type: 'text', text: retryLater }], isError: true };
          // SP unreachable — fail closed
          return {
            content: [{ type: 'text', text: `The Authority Server cannot be reached — tool call blocked. ${err instanceof Error ? err.message : ''} Nothing ran. The Authority Server may still have counted this request against the mandate's limits. A new try counts again. Tell the person the Authority Server cannot be reached; they check their connection and the gateway's sign-in on the page, then you try again.` }],
            isError: true,
          };
        }

        // Record execution in log for cumulative tracking
        state.executionLog.record({
          profileId: auth.profileId,
          path: auth.path,
          execution: { ...execution },
          timestamp: Math.floor(Date.now() / 1000),
        });

        // Authorization verified. Append the verification footer (Category-A
        // communicative profiles) and/or the store ticket_id (Category-B
        // structured stores that declare the field) to the outgoing call.
        let outgoingArgs =
          shouldAttachFooter() && receiptId
            ? appendVerificationFooter(tool, finalArgs, receiptId, auth.subjects?.[0])
            : finalArgs;
        if (receiptId) outgoingArgs = attachTicketId(tool, outgoingArgs, receiptId);
        // A MIME message (Gmail `raw`) carries the text inside it — rebuild it
        // so the footer just added to `body` is in what is actually sent.
        if (rebuildTransport) outgoingArgs = rebuildTransport(outgoingArgs);
        // LAST: transport encoding. After the hash and the footer, so the
        // binding stays over what was approved rather than over the wire form.
        outgoingArgs = encodeOutgoingArgs(tool, outgoingArgs);
        // The values the gateway computed (manifest `injectArgs`), not the AI's: the connector requires them.
        try { outgoingArgs = injectComputedArgs(tool, outgoingArgs); } catch (err) {
          if (!(err instanceof MappingRefusal)) throw err;
          // After the ticket: it was issued and counted, so "no ticket was requested" would be untrue here.
          return { content: [{ type: 'text', text: mappingRefusalText(tool.namespacedName, err.message, { afterTicket: true }) }], isError: true };
        }
        // AU10 — `_source` (the AI's request link) is a card-display-only
        // field; the downstream tool never sees it (doc §1).
        outgoingArgs = stripSourceLink(outgoingArgs);
        // Same reasoning — `_attachmentsSealed` is a local display-only
        // summary (ticket view), never a valid downstream argument.
        outgoingArgs = stripAttachmentsSealedMeta(outgoingArgs);

        // One execution per ticket (see execution-journal.ts). On this path
        // the ticket was minted for this very invocation, so an existing row
        // means a retry re-entered here with a replayed ticket — the tool must
        // not run again on it. Read-only calls carry no ticket and no journal.
        if (receiptId) {
          const begun = state.executionJournal.begin({
            ticketId: receiptId,
            requestKey: autoRequestKey,
            tool: tool.namespacedName,
            argsHash: hashToolArgs(recordedArgs),
          });
          if (!begun.ok) {
            return {
              content: [{
                type: 'text',
                text:
                  `Blocked: ticket ${receiptId} was already used to execute ${tool.namespacedName} ` +
                  `(state: ${begun.existing.state}). Not running it again.`,
              }],
              isError: true,
            };
          }
          try {
            const result = actionRunUnknown(await integrationManager.callTool(tool.integrationId, tool.originalName, outgoingArgs));
            const created = createdRecordsOf(tool.integrationId, tool.originalName, result);
            // The tool ran: a journal write failure from here on never turns this into "failed".
            completeAfterRun(state.executionJournal, receiptId, created);
            recordAutomaticOutcome(state, receiptId, result);
            return result;
          } catch (err) {
            state.executionJournal.complete(receiptId, 'failed');
            recordAutomaticOutcome(state, receiptId, undefined, err);
            throw err;
          }
        }
        return integrationManager.callTool(tool.integrationId, tool.originalName, outgoingArgs);
    }
  });
}

/**
 * Keep what an automatic execution's tool answered (UI spec §14.2), keyed by
 * its ticket — the automatic-path twin of commitments.ts's
 * recordExecutionOutcome, same store, caps, encryption and retention.
 * Best-effort AFTER the call: the action has already run, so a store failure
 * must never turn its result into an error for the caller. Optional chaining
 * keeps partial SharedState test fixtures working.
 */
function recordAutomaticOutcome(
  state: SharedState,
  ticketId: string,
  result: { content?: unknown; isError?: unknown; structuredContent?: unknown } | undefined,
  thrown?: unknown,
): void {
  try {
    if (!result) {
      const msg = thrown instanceof Error ? thrown.message : String(thrown);
      state.executionResults?.record({ ticketId, ok: false, text: `The tool call threw: ${msg}` });
      return;
    }
    const text = (result.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? JSON.stringify(result);
    const structured = result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)
      ? result.structuredContent as Record<string, unknown>
      : undefined;
    state.executionResults?.record({ ticketId, ok: result.isError !== true, text, structuredContent: structured });
  } catch (err) {
    console.error(`[Suveren MCP] Could not record the execution result for ticket ${ticketId}:`, err);
  }
}

/** The refusal an agent gets for a listed tool no mandate covers — says what to do. */
/**
 * v0.8 (protocol.md → Proposals, rule 2): under a 0.8 mandate a proposal's
 * readers are named by DID — the owner (`mandate_owners[0].did`) and the
 * signed `above_cap_approvers` of the mandate the AS checks it against.
 * Under a 0.7 mandate (or an undecodable one) nothing is added and the
 * envelope keeps naming readers by account id, exactly as before.
 */
export function v08ProposalReaders(
  auth: { proposalReaders?: { version: string; ownerDid: string; deciders: string[] } },
): { readers?: { ownerDid: string; deciders: string[] } } {
  const r = auth.proposalReaders;
  if (!r || r.version !== '0.8') return {};
  return { readers: { ownerDid: r.ownerDid, deciders: r.deciders } };
}

/**
 * Refusal when no mandate covers the call. A built-in may bring its own text
 * (`noMandateText`, e.g. Setup's two ways forward); otherwise the area is named
 * as the person sees it — the profile's `name` ("Email", "Setup"), falling back
 * to its short id only when the profile is not in the local catalog.
 */
export function noMandateRefusal(toolName: string, profile: string, builtinText?: string, card?: string, stepsArea: string = profile, setupWay?: string): string {
  if (builtinText) return `Refused: ${builtinText} No ticket was requested.`;
  const area = areaName(profile);
  if (setupWay) return `Refused: no mandate covers ${toolName} (${area}). Nothing was done. ${setupWay} Then try again. No ticket was requested.`;
  const where = card
    ? `**Mandates → + New mandate →** card **${card}** → **Give a mandate**`
    : '**Mandates → + New mandate**';
  return `Refused: no mandate covers ${toolName} (${area}). Nothing was done. ` +
    `Tell the person to grant a ${area} mandate in the gateway: ${where}. list-authorizations(domain: "${shortProfile(stepsArea)}") gives the exact steps and says whether you can propose it for them. ` +
    'Then try again. No ticket was requested.';
}

export function areaName(profile: string): string {
  // Manifests name an area by its short id ("customers"); the catalog is keyed by
  // full id, so a short id is matched against every known profile's short name.
  // Names change between versions ("Delegation" → "Setup"): the NEWEST known
  // version's name is the one the person sees in the mandate picker.
  const short = shortProfile(profile).toLowerCase();
  const ver = (id: string) => (id.split('@')[1] ?? '').split('.').map(n => Number(n) || 0);
  const newer = (a: number[], b: number[]) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
    return false;
  };
  const p = profile.includes('@')
    ? getProfile(profile)
    : listProfiles().map(k => getProfile(k))
        .filter((x): x is NonNullable<typeof x> => !!x && shortProfile(x.id).toLowerCase() === short)
        .reduce<ReturnType<typeof getProfile>>((best, x) => (!best || newer(ver(x.id), ver(best.id)) ? x : best), undefined);
  const name = p?.name;
  return typeof name === 'string' && name.trim() ? name.trim() : shortProfile(profile);
}

function shortProfile(profileId: string): string {
  const parts = profileId.replace(/@.*$/, '').split('/');
  return parts[parts.length - 1];
}

/**
 * The tool description an agent sees. FIXED per tool — it never changes with
 * mandate state, because clients that ignore `tools/list_changed` also keep
 * the description they first saw: a "no mandate yet" text would stay wrong
 * after the mandate is granted. The current state is in list-authorizations.
 *
 * - [Suveren: no gating config] — no profile, every call refused
 * - [Suveren: crm — read; works only under a crm mandate, check list-authorizations]
 * - [Suveren: charge — charge, amount checked; works only under a charge mandate, check list-authorizations]
 */
export function buildProxiedToolDescription(tool: DiscoveredTool, extra?: string): string {
  // The connector's own words: invisible characters out, a spoofed "[Suveren" opening escaped, cut at 8,192 characters.
  const description = sanitizeDescription(tool.description);
  if (!tool.gating || !tool.gating.profile) {
    return `[Suveren: no gating config] ${description}`;
  }
  // What the connector manifests add for this tool (e.g. the attachment line); fixed per tool like the rest.
  const tail = extra ? `\n\n${extra}` : '';

  const profile = tool.gating.profile;
  const areas = tool.gating.category === 'read'
    ? [shortProfile(profile), ...(tool.gating.readAlsoUnder ?? []).map(shortProfile)]
    : [shortProfile(profile)];
  const condition = `works only under a ${areas.join(' or ')} mandate, check list-authorizations`;

  if (tool.gating.category === 'read') {
    return `[Suveren: ${profile} — read; ${condition}] ${description}${tail}`;
  }

  // Build a short tag describing what's checked
  const parts: string[] = [];
  if (tool.gating.staticExecution?.action_type) {
    parts.push(String(tool.gating.staticExecution.action_type));
  }
  const mappedFields = Object.values(tool.gating.executionMapping ?? {}).flatMap(m =>
    typeof m === 'string' ? [m] : Array.isArray(m) ? m.map(e => e.field) : [m.field],
  );
  if (mappedFields.length > 0) {
    parts.push(`${mappedFields.join(', ')} checked`);
  }

  const tag = parts.length > 0 ? parts.join(', ') : 'gated';
  return `[Suveren: ${profile} — ${tag}; ${condition}] ${description}${tail}`;
}
