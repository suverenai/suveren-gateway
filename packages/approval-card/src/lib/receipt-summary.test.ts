/**
 * Receipt summaries — readable without becoming untrue.
 *
 * The trap this pins: Gmail's `send_message` and `create_draft` BOTH carry
 * `action_type: "send"`. Any label derived from the action type would report a
 * saved draft as a sent email — trading an ugly card for a lying one. The label
 * therefore comes from the connector manifest, and an undeclared tool falls
 * back to something flat and true.
 *
 * A second trap, pinned since AU1: "allowed"/"used" must come from the
 * profile's own schema (`scopeSchema.fields[key].displayName`,
 * `boundsSchema.fields[key].boundType`) — never from a presumed field-name
 * convention (`allowed_` prefix, `_daily_max` suffix). `charge`'s scope fields
 * (`currency`, `action_type`) and a bound literally named `weekly_cap` with
 * `window: "daily"` are the counter-examples that would silently break under
 * the old name-pattern logic.
 */
import { describe, it, expect } from 'vitest';
import type { AgentProfile } from '@hap/core';
import { actionLabel, scopeSummary, wasReviewed, profileVersionLabel, splitAction, usageSummary, allowedSummary, limitChecks } from './receipt-summary';
import type { ExecutionReceipt, IntegrationManifest } from '../types';

/** Minimal profile fixture — only the schema shapes these functions read. */
function profile(over: {
  scopeFields?: Record<string, unknown>;
  boundsFields?: Record<string, unknown>;
  actionTypes?: string[];
} = {}): AgentProfile {
  return {
    id: 'test/profile@1', version: '1', description: '',
    executionContextSchema: { fields: {} },
    requiredGates: [], ttl: { default: 0, max: 0 }, retention_minimum: 0,
    scopeSchema: { keyOrder: [], fields: over.scopeFields ?? {} },
    boundsSchema: { keyOrder: [], fields: over.boundsFields ?? {}, ...(over.actionTypes ? { actionTypes: over.actionTypes } : {}) },
  } as unknown as AgentProfile;
}

const GMAIL = {
  id: 'gmail',
  toolGating: {
    overrides: {
      send_message: { actionLabel: 'Email sent' },
      create_draft: { actionLabel: 'Email drafted' },
      trash_message: null,
    },
  },
} as unknown as IntegrationManifest;

const receipt = (over: Partial<ExecutionReceipt> = {}): ExecutionReceipt => ({
  id: 'fe879f56-224c-4535-a258-2ce66fdf4fda',
  groupId: 'g', userId: 'u',
  attestationHash: 'sha256:abc',
  profileId: 'github.com/humanagencyprotocol/hap-profiles/email@0.5',
  path: 'email@0.5',
  action: 'gmail__send_message',
  executionContext: { action_type: 'send' },
  cumulativeState: { daily: { amount: 0, count: 1 }, monthly: { amount: 0, count: 1 } },
  timestamp: 0, signature: 's',
  ...over,
});

describe('actionLabel — declared, never inferred', () => {
  it('distinguishes a send from a draft, though both are action_type "send"', () => {
    const sent = receipt({ action: 'gmail__send_message' });
    const drafted = receipt({ action: 'gmail__create_draft' });
    expect(sent.executionContext.action_type).toBe(drafted.executionContext.action_type);
    expect(actionLabel(sent, [GMAIL])).toBe('Email sent');
    expect(actionLabel(drafted, [GMAIL])).toBe('Email drafted');
  });

  it('falls back to flat-but-true when a tool declares no label', () => {
    expect(actionLabel(receipt({ action: 'gmail__trash_message' }), [GMAIL]))
      .toBe('Email · send');
  });

  it('falls back when the manifest is missing entirely', () => {
    expect(actionLabel(receipt(), [])).toBe('Email · send');
  });

  it('never claims an action it cannot name', () => {
    const label = actionLabel(
      receipt({ action: 'unknown__mystery', executionContext: {} }),
      [],
    );
    expect(label).toContain('mystery');
    expect(label).not.toMatch(/sent|created|published/i);
  });
});

describe('scopeSummary — scope only, because receipts carry no content', () => {
  const emailProfile = profile({ scopeFields: { allowed_recipients: { displayName: 'Allowed recipients' } } });
  const deployProfile = profile({ scopeFields: { allowed_environments: { displayName: 'Environments' } } });

  it('reads the scope fields the profile declares', () => {
    expect(scopeSummary(receipt({
      executionContext: {
        action_type: 'send',
        recipient_count: 2,
        allowed_recipients: 'owner@example.com,second@x.com',
      },
    }), emailProfile)).toBe('owner@example.com, second@x.com');
  });

  it('works the same for a different profile with different fields', () => {
    expect(scopeSummary(receipt({
      executionContext: { action_type: 'release', allowed_environments: 'production' },
    }), deployProfile)).toBe('production');
  });

  it('says nothing rather than filler when a profile has no scope', () => {
    expect(scopeSummary(receipt({ executionContext: { action_type: 'write' } }), profile({ scopeFields: {} }))).toBe('');
  });

  it('without a profile shows nothing — never guesses scope from a key prefix', () => {
    expect(scopeSummary(receipt({
      executionContext: { action_type: 'send', allowed_recipients: 'a@x.com' },
    }))).toBe('');
  });

  it('omits counts and action_type — they are not scope', () => {
    const out = scopeSummary(receipt({
      executionContext: { action_type: 'send', recipient_count: 2, allowed_recipients: 'a@x.com' },
    }), emailProfile);
    expect(out).toBe('a@x.com');
    expect(out).not.toMatch(/send|2/);
  });

  it('with a profile, reads scope fields by their declared key — not an allowed_ prefix', () => {
    // charge's real scope fields are "currency" and "action_type", neither
    // prefixed — the allowed_* heuristic would find nothing here.
    const chargeProfile = profile({ scopeFields: { currency: { displayName: 'Currency' } } });
    const out = scopeSummary(receipt({
      executionContext: { action_type: 'charge', currency: 'EUR', amount: 10 },
    }), chargeProfile);
    expect(out).toBe('EUR');
  });
});

describe('supporting bits', () => {
  it('review mode is signalled by the proposal a human approved', () => {
    expect(wasReviewed(receipt({ proposalId: 'b0ce75dbdcdb' }))).toBe(true);
    expect(wasReviewed(receipt())).toBe(false);
  });

  it('keeps the profile version — after 0.5 it says whether recipients are bound', () => {
    expect(profileVersionLabel('github.com/humanagencyprotocol/hap-profiles/email@0.5'))
      .toBe('Email@0.5');
  });

  it('splits a namespaced tool name', () => {
    expect(splitAction('gmail__send_message')).toEqual({ integrationId: 'gmail', toolName: 'send_message' });
    expect(splitAction('bare')).toEqual({ integrationId: '', toolName: 'bare' });
  });
});

describe('usageSummary — consumption paired with its limit, read from boundType', () => {
  it('pairs the count with the bound declared for THIS action type via appliesTo', () => {
    const r = receipt({
      actionType: 'release',
      cumulativeState: { daily: { amount: 0, count: 2 }, monthly: { amount: 0, count: 9 } },
    });
    const bounds = { release_daily_max: 5, release_monthly_max: 30, write_daily_max: 99 };
    const p = profile({
      boundsFields: {
        release_daily_max: { boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['release'] },
        release_monthly_max: { boundType: { kind: 'cumulative_count', window: 'monthly' }, appliesTo: ['release'] },
        write_daily_max: { boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['write'] },
      },
    });
    expect(usageSummary(r, bounds, p)).toBe('2 of 5 today · 9 of 30 this month');
  });

  it('a bound governs by window, never by its name — "weekly_cap" with window "daily" is a daily bound', () => {
    const r = receipt({
      actionType: 'release',
      cumulativeState: { daily: { amount: 0, count: 3 } } as ExecutionReceipt['cumulativeState'],
    });
    const bounds = { weekly_cap: 10 };
    const p = profile({
      boundsFields: {
        weekly_cap: { boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['release'] },
      },
    });
    expect(usageSummary(r, bounds, p)).toBe('3 of 10 today');
  });

  it('uses the summed amount for cumulative_sum bounds, not the call count', () => {
    const r = receipt({
      actionType: 'charge',
      cumulativeState: { daily: { amount: 45, count: 3 }, monthly: { amount: 45, count: 3 } },
    });
    const p = profile({
      actionTypes: ['charge'],
      boundsFields: {
        amount_daily_max: { boundType: { kind: 'cumulative_sum', of: 'amount', window: 'daily' } },
      },
    });
    expect(usageSummary(r, { amount_daily_max: 100 }, p)).toContain('45 of 100 today');
  });

  // The Authority Server counts a bound over every action type it governs (appliesTo, else all). A ticket's
  // cumulativeState is only its own action type's bucket, so "N of LIMIT" would understate what is used.
  it('a bound over several action types: the ticket says its own calls, never "N of LIMIT"', () => {
    const r = receipt({
      actionType: 'send',
      cumulativeState: { daily: { amount: 0, count: 2 }, monthly: { amount: 0, count: 2 } },
    });
    const field = { boundType: { kind: 'cumulative_count', window: 'daily' } };
    // No appliesTo, two action types registered: counts both.
    expect(usageSummary(r, { ops_daily_max: 5 }, profile({ actionTypes: ['send', 'write'], boundsFields: { ops_daily_max: field } })))
      .toBe('2 calls today · 2 calls this month');
    // appliesTo naming two.
    expect(usageSummary(r, { ops_daily_max: 5 }, profile({ boundsFields: { ops_daily_max: { ...field, appliesTo: ['send', 'write'] } } })))
      .toBe('2 calls today · 2 calls this month');
    // The name says "send" but nothing says so in the profile: all action types, not just send.
    expect(usageSummary(r, { send_daily_max: 5 }, profile({ actionTypes: ['send', 'write'], boundsFields: { send_daily_max: field } })))
      .toBe('2 calls today · 2 calls this month');
  });

  it('a bound with no registry and no appliesTo is not provably one action type: own calls only', () => {
    const r = receipt({ actionType: 'send', cumulativeState: { daily: { amount: 0, count: 2 }, monthly: { amount: 0, count: 2 } } });
    expect(usageSummary(r, { ops_daily_max: 5 }, profile({ boundsFields: { ops_daily_max: { boundType: { kind: 'cumulative_count', window: 'daily' } } } })))
      .toBe('2 calls today · 2 calls this month');
  });

  it('a bound over exactly one action type keeps "N of LIMIT" (appliesTo, or a one-type registry)', () => {
    const r = receipt({ actionType: 'send', cumulativeState: { daily: { amount: 0, count: 2 }, monthly: { amount: 0, count: 2 } } });
    const field = { boundType: { kind: 'cumulative_count', window: 'daily' } };
    expect(usageSummary(r, { ops_daily_max: 5 }, profile({ boundsFields: { ops_daily_max: { ...field, appliesTo: ['send'] } } }))).toContain('2 of 5 today');
    expect(usageSummary(r, { ops_daily_max: 5 }, profile({ actionTypes: ['send'], boundsFields: { ops_daily_max: field } }))).toContain('2 of 5 today');
  });

  it('never invents a denominator when no bound applies to this action type', () => {
    const r = receipt({
      actionType: 'release',
      cumulativeState: { daily: { amount: 0, count: 2 }, monthly: { amount: 0, count: 2 } },
    });
    const p = profile({
      boundsFields: {
        write_daily_max: { boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['write'] },
        post_daily_max: { boundType: { kind: 'cumulative_count', window: 'daily' }, appliesTo: ['post'] },
      },
    });
    const out = usageSummary(r, { write_daily_max: 5, post_daily_max: 7 }, p);
    expect(out).toContain('2 calls today');
    expect(out).not.toContain('of 5');
    expect(out).not.toContain('of 7');
  });

  it('falls back to a bare count when bounds are unknown (off-device grant)', () => {
    const r = receipt({ cumulativeState: { daily: { amount: 0, count: 1 }, monthly: { amount: 0, count: 4 } } });
    expect(usageSummary(r, undefined)).toBe('1 call today · 4 calls this month');
  });

  it('without a profile, never guesses a bound from the key — bare count only', () => {
    // Pre-AU1, this exact dict would have paired via a `_daily_max` suffix
    // match. With no profile there is no boundType to read, so no bound can
    // be identified — even though a bound happens to exist with this name.
    const r = receipt({
      actionType: 'release',
      cumulativeState: { daily: { amount: 0, count: 2 }, monthly: { amount: 0, count: 0 } },
    });
    const out = usageSummary(r, { release_daily_max: 5 });
    expect(out).toContain('2 calls today');
    expect(out).not.toContain('of 5');
  });
});

describe('allowedSummary — what the grant permits', () => {
  it('is empty when no local context is held, rather than inventing scope', () => {
    expect(allowedSummary(undefined)).toBe('');
  });

  it('without a profile, falls back to the plain key — never a guessed label', () => {
    const out = allowedSummary({
      action_type: 'release',
      allowed_repos: 'org/repo',
      allowed_environments: 'production',
    });
    expect(out).toBe('allowed_repos org/repo · allowed_environments production');
    expect(out).not.toContain('action_type');
  });

  it('with a profile, labels come from the scope schema\'s displayName — not a stripped prefix', () => {
    const p = profile({
      scopeFields: {
        allowed_repos: { displayName: 'Repositories' },
        allowed_environments: { displayName: 'Environments' },
      },
    });
    const out = allowedSummary({ allowed_repos: 'org/repo', allowed_environments: 'production' }, p);
    expect(out).toBe('Repositories org/repo · Environments production');
  });

  it('charge-style scope fields (no allowed_ prefix) resolve correctly with a profile', () => {
    const p = profile({ scopeFields: { currency: { displayName: 'Currency' } } });
    expect(allowedSummary({ currency: 'EUR' }, p)).toBe('Currency EUR');
  });
});

describe('limitChecks — "Within your limits" on a pending proposal (AU5)', () => {
  const salesProfile = profile({
    boundsFields: {
      value_max: {
        displayName: 'Value', unit: 'currency:EUR',
        boundType: { kind: 'per_transaction', of: 'value' },
      },
      discount_pct_max: {
        displayName: 'Discount', unit: 'percent',
        boundType: { kind: 'per_transaction', of: 'discount_pct' },
      },
      quotes_daily_max: {
        // Cumulative — must never appear: no usage figure for a proposal.
        boundType: { kind: 'cumulative_count', window: 'daily' },
        appliesTo: ['send'],
      },
    },
  });

  it('checks every per_transaction bound the call and the mandate both carry', () => {
    const out = limitChecks(
      { value: 480, discount_pct: 0, action_type: 'send' },
      { value_max: 1000, discount_pct_max: 5 },
      salesProfile,
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ key: 'value_max', label: 'Value', ok: true, valueText: '€480', limitText: '€1,000' });
    expect(out[1]).toMatchObject({ key: 'discount_pct_max', label: 'Discount', ok: true, valueText: '0 %', limitText: '5 %' });
  });

  it('marks a check failed when the value exceeds the mandate bound', () => {
    const out = limitChecks({ value: 1440 }, { value_max: 1000 }, salesProfile);
    expect(out).toEqual([
      expect.objectContaining({ key: 'value_max', ok: false, valueText: '€1,440', limitText: '€1,000' }),
    ]);
  });

  it('never shows a cumulative bound — no usage figure exists for a pending proposal', () => {
    const out = limitChecks(
      { value: 480, discount_pct: 0, action_type: 'send' },
      { value_max: 1000, discount_pct_max: 5, quotes_daily_max: 10 },
      salesProfile,
    );
    expect(out.map((c) => c.key)).not.toContain('quotes_daily_max');
  });

  it('skips a bound field whose execution-context value is absent from this call', () => {
    const out = limitChecks({ value: 480 }, { value_max: 1000, discount_pct_max: 5 }, salesProfile);
    expect(out.map((c) => c.key)).toEqual(['value_max']);
  });

  it('skips a bound the mandate does not carry', () => {
    const out = limitChecks({ value: 480, discount_pct: 0 }, { value_max: 1000 }, salesProfile);
    expect(out.map((c) => c.key)).toEqual(['value_max']);
  });

  it('falls back to a humanized field name without a profile displayName', () => {
    const p = profile({
      boundsFields: { amount_max: { boundType: { kind: 'per_transaction', of: 'amount' } } },
    });
    const out = limitChecks({ amount: 10 }, { amount_max: 50 }, p);
    expect(out[0].label).toBe('Amount');
  });

  it('is empty without a profile, without a mandate, or without execution context — never a guess', () => {
    expect(limitChecks({ value: 480 }, { value_max: 1000 }, undefined)).toEqual([]);
    expect(limitChecks({ value: 480 }, undefined, salesProfile)).toEqual([]);
    expect(limitChecks(undefined, { value_max: 1000 }, salesProfile)).toEqual([]);
  });
});
