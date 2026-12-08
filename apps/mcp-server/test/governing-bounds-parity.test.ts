/**
 * Parity: the gateway and the Authority Server agree on which bounds govern an
 * action type.
 *
 * The Authority Server refuses a ticket for an action type that nothing in the
 * profile governs (suveren-as apps/as/src/lib/ticket-governance.ts,
 * `isUngovernedActionType`). The gateway refuses earlier, per mandate
 * (tool-proxy.ts `ungovernedActionType`). The two rules must name the same
 * governing bounds, or a profile the Authority Server accepts is refused here
 * with a wrong text (or the reverse).
 *
 * `asIsUngovernedActionType` and `asSelectBound` below are copied VERBATIM
 * (types loosened) from the Authority Server:
 *   - apps/as/src/lib/ticket-governance.ts  isUngovernedActionType
 *   - apps/as/src/lib/bound-selection.ts    selectBound
 * When either changes there, copy it again here; a red case then shows the
 * gateway rule to change.
 *
 * Mapping between the two rules, for one mandate that sets every bound:
 *   - cumulative count/sum, per-transaction with `requiredFor`: both read the
 *     profile the same way;
 *   - capability switch (enum): the Authority Server reads it off the profile,
 *     the gateway off the tool's `boundField`, which manifests declare for every
 *     switch tool. Here the switch is passed as declared whenever the profile
 *     names one for the action type.
 *   - a profile with no `actionTypes` registry: the Authority Server refuses
 *     nothing for it; the gateway still refuses an ungoverned type (stricter,
 *     fail closed). Those profiles are skipped below.
 *
 * Two halves: a table of made-up profiles (fixed cases), and a sweep of every
 * real profile the gateway loads (hap-profiles, as in CI). No profile, field or
 * action-type name is written into the sweep.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { join } from 'node:path';
import { registerProfile, clearProfiles, getProfile, listProfiles, type AgentProfile } from '@hap/core';
import { ungovernedActionType } from '../src/lib/tool-proxy';
import { loadProfiles } from '../src/lib/profile-loader';

// ── Copied verbatim from suveren-as (see header) ─────────────────────────────

interface BoundSelectionField {
  boundType?: { kind?: string };
  appliesTo?: string[];
}

function isKnown(actionType: string | undefined): actionType is string {
  return !!actionType && actionType !== 'unknown';
}

function asSelectBound(fieldName: string, fieldDef: BoundSelectionField, actionType: string | undefined): { applies: boolean } {
  if (fieldDef.appliesTo) {
    if (!isKnown(actionType)) return { applies: true };
    return { applies: fieldDef.appliesTo.includes(actionType) };
  }
  if (fieldDef.boundType?.kind !== 'cumulative_count' || !isKnown(actionType)) {
    return { applies: true };
  }
  const prefix = fieldName.replace(/_(?:daily|monthly|weekly)_max$/, '');
  const namedForAnAction = prefix !== fieldName;
  const matches = prefix === actionType || prefix.startsWith('transaction');
  if (namedForAnAction && !matches) return { applies: false };
  return { applies: true };
}

type Field = { boundType?: { kind: string; requiredFor?: string[] }; appliesTo?: string[] };

function asIsUngovernedActionType(profile: AgentProfile, actionType: string): boolean {
  const schema = profile.boundsSchema as { actionTypes?: unknown; fields?: Record<string, Field> } | undefined;
  if (!Array.isArray(schema?.actionTypes) || schema.actionTypes.length === 0) return false;
  for (const [name, def] of Object.entries(schema.fields ?? {})) {
    if (name === 'profile' || name === 'path') continue;
    const bt = def.boundType;
    if (!bt) continue;
    switch (bt.kind) {
      case 'cumulative_count':
      case 'cumulative_sum':
        if (asSelectBound(name, def, actionType).applies) return false;
        break;
      case 'per_transaction':
        if (bt.requiredFor?.includes(actionType)) return false;
        break;
      case 'enum':
        if (def.appliesTo?.includes(actionType) || name.startsWith(`${actionType}_`)) return false;
        break;
    }
  }
  return true;
}

// ── The gateway side, for a mandate that sets every bound ────────────────────

/** The capability switch a manifest declares for the action type's tool, if the profile has one. */
function hasSwitch(profile: AgentProfile, actionType: string): boolean {
  return Object.entries((profile.boundsSchema?.fields ?? {}) as Record<string, Field>)
    .some(([name, def]) => def.boundType?.kind === 'enum' && (def.appliesTo?.includes(actionType) || name.startsWith(`${actionType}_`)));
}

/** Every bound set, and the call carries every value a bound reads (so a sum without appliesTo counts, as at the AS). */
function gatewayGoverns(profileId: string, actionType: string): boolean {
  const profile = getProfile(profileId)!;
  const fields = (profile.boundsSchema?.fields ?? {}) as Record<string, Field & { boundType?: { of?: string } }>;
  const bounds = Object.fromEntries(Object.keys(fields).filter(n => n !== 'profile').map(n => [n, 1]));
  const execution: Record<string, string | number> = { action_type: actionType };
  for (const def of Object.values(fields)) if (typeof def.boundType?.of === 'string') execution[def.boundType.of] = 1;
  return ungovernedActionType(profileId, bounds, actionType, hasSwitch(profile, actionType), execution) === null;
}

// ── Fixed cases ──────────────────────────────────────────────────────────────

const made = (id: string, fields: Record<string, unknown>, actionTypes: string[] = ['book', 'remove', 'hold']): AgentProfile => ({
  id, version: '1', description: 'made-up',
  boundsSchema: { keyOrder: ['profile', ...Object.keys(fields)], actionTypes, fields: { profile: { type: 'string', required: true }, ...fields } },
  executionContextSchema: { fields: {} }, requiredGates: [], ttl: { default: 1, max: 1 }, retention_minimum: 1,
} as unknown as AgentProfile);

const n = (boundType: Record<string, unknown>, appliesTo?: string[]) => ({ type: 'number', required: false, boundType, ...(appliesTo ? { appliesTo } : {}) });

/** [profile id, fields, action type, governed?] — the expected verdict is the Authority Server's. */
const CASES: Array<[string, Record<string, unknown>, string, boolean]> = [
  // The Authority Server's own C0 case (security-batch-c.test.ts, BASE_PROFILE).
  ['as-c0', {
    book_daily_max: n({ kind: 'cumulative_count', window: 'daily' }, ['book']),
    spend_daily_max: n({ kind: 'cumulative_sum', window: 'daily', of: 'spend' }, ['book']),
    span_max: n({ kind: 'per_transaction', of: 'span' }),
    hold_access: { type: 'string', required: true, boundType: { kind: 'enum', values: ['allowed', 'none'] } },
  }, 'remove', false],
  ['as-c0', {}, 'book', true],
  ['as-c0', {}, 'hold', true],
  // Per-transaction with requiredFor: governs exactly the listed types.
  ['pt-req', { value_max: n({ kind: 'per_transaction', of: 'value', requiredFor: ['book'] }) }, 'book', true],
  ['pt-req', {}, 'remove', false],
  ['pt-none', { value_max: n({ kind: 'per_transaction', of: 'value' }) }, 'book', false],
  // Count bounds: appliesTo, the name prefix, transaction_*, and no prefix at all.
  ['count-applies', { x_daily_max: n({ kind: 'cumulative_count', window: 'daily' }, ['remove']) }, 'remove', true],
  ['count-applies', {}, 'book', false],
  ['count-prefix', { remove_daily_max: n({ kind: 'cumulative_count', window: 'daily' }) }, 'remove', true],
  ['count-prefix', {}, 'book', false],
  ['count-transaction', { transaction_count_daily_max: n({ kind: 'cumulative_count', window: 'daily' }) }, 'book', true],
  ['count-plain', { calls_max: n({ kind: 'cumulative_count', window: 'daily' }) }, 'book', true],
  // Sum bounds: appliesTo, or every type when absent.
  ['sum-applies', { spend_daily_max: n({ kind: 'cumulative_sum', window: 'daily', of: 'spend' }, ['book']) }, 'book', true],
  ['sum-applies', {}, 'remove', false],
  ['sum-all', { spend_daily_max: n({ kind: 'cumulative_sum', window: 'daily', of: 'spend' }) }, 'remove', true],
  // Capability switches: by appliesTo or by name.
  ['switch-applies', { gate: { type: 'string', required: true, boundType: { kind: 'enum', values: ['allowed', 'none'] }, appliesTo: ['remove'] } }, 'remove', true],
  ['switch-applies', {}, 'book', false],
];

describe('governing bounds: gateway and Authority Server agree (fixed cases)', () => {
  beforeAll(() => {
    clearProfiles();
    const byId = new Map<string, Record<string, unknown>>();
    for (const [id, fields] of CASES) if (Object.keys(fields).length > 0) byId.set(id, fields);
    for (const [id, fields] of byId) registerProfile(id, made(id, fields));
  });
  afterAll(() => clearProfiles());

  it.each(CASES.map(([id, , type, governed]) => [id, type, governed] as const))('%s / %s → governed %s', (id, type, governed) => {
    expect(asIsUngovernedActionType(getProfile(id)!, type)).toBe(!governed);
    expect(gatewayGoverns(id, type)).toBe(governed);
  });
});

describe('governing bounds: gateway and Authority Server agree (every real profile)', () => {
  const dir = process.env.SUVEREN_PROFILES_DIR ?? join(import.meta.dirname, '..', '..', '..', '..', 'hap-profiles');
  beforeAll(() => { clearProfiles(); loadProfiles(dir); });
  afterAll(() => clearProfiles());

  it('every action type of every registered profile version', () => {
    const ids = listProfiles().filter(k => k.includes('@'));
    expect(ids.length, `no profiles loaded from ${dir}`).toBeGreaterThan(0);
    const mismatches: string[] = [];
    let checked = 0;
    for (const id of ids) {
      const profile = getProfile(id)!;
      const types = (profile.boundsSchema as { actionTypes?: unknown }).actionTypes;
      if (!Array.isArray(types)) continue; // no registry: the Authority Server refuses nothing (see header)
      for (const type of types as string[]) {
        checked++;
        const asGoverned = !asIsUngovernedActionType(profile, type);
        if (gatewayGoverns(id, type) !== asGoverned) mismatches.push(`${id} / ${type}: Authority Server says governed=${asGoverned}`);
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(mismatches).toEqual([]);
  });
});
