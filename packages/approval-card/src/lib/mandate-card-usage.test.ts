import { describe, it, expect } from 'vitest';
import type { AgentProfile } from '@hap/core';
import type { ExecutionReceipt } from '../types';
import { coversToday, ticketsUnder, usedToday, usedTodayNumbers, usedTodayForBound } from './mandate-card-usage';

const NOW = new Date('2026-10-23T12:00:00').getTime();
const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

const PROFILE = {
  boundsSchema: {
    keyOrder: [],
    actionTypes: ['quote'],
    fields: {
      quotes_daily_max: { type: 'number', boundType: { kind: 'cumulative_count', window: 'daily' } },
      max_value: { type: 'number', boundType: { kind: 'per_transaction', of: 'amount' } },
    },
  },
} as unknown as AgentProfile;

const BOUNDS = { quotes_daily_max: 5, max_value: 3000 };

const ticket = (over: Partial<ExecutionReceipt>): ExecutionReceipt => ({
  id: 't', authorizationId: 'a1', profileId: 'sales@0.4', action: 'erp__create_quote',
  timestamp: sec('2026-10-23T09:00:00'), cumulativeState: { daily: { count: 2, amount: 0 } },
  ...over,
} as unknown as ExecutionReceipt);

describe('coversToday', () => {
  it('is true when the page is not full', () => {
    expect(coversToday([ticket({})], NOW, 200)).toBe(true);
  });
  it('is false when a full page is entirely today', () => {
    expect(coversToday([ticket({ id: 'a' }), ticket({ id: 'b' })], NOW, 2)).toBe(false);
  });
  it('is true when a full page reaches back before today', () => {
    expect(coversToday([ticket({}), ticket({ timestamp: sec('2026-10-20T09:00:00') })], NOW, 2)).toBe(true);
  });
});

describe('ticketsUnder', () => {
  it('keeps only this mandate, newest first', () => {
    const out = ticketsUnder([
      ticket({ id: 'old', timestamp: 10 }), ticket({ id: 'other', authorizationId: 'a2' }), ticket({ id: 'new', timestamp: 20 }),
    ], 'a1');
    expect(out.map(r => r.id)).toEqual(['new', 'old']);
  });
});

describe('usedToday', () => {
  it('reads the running figure from the newest ticket today, on the bound that governs it', () => {
    const out = usedToday({ receipts: [ticket({})], coversToday: true, authorizationId: 'a1', bounds: BOUNDS, profile: PROFILE, nowMs: NOW });
    expect(out).toEqual({ quotes_daily_max: '2 used today' });
  });
  it('says 0 used only when no ticket today AND the read covers today', () => {
    const none = { receipts: [], authorizationId: 'a1', bounds: BOUNDS, profile: PROFILE, nowMs: NOW };
    expect(usedToday({ ...none, coversToday: true })).toEqual({ quotes_daily_max: '0 used today' });
    expect(usedToday({ ...none, coversToday: false })).toEqual({});
  });
  it('shows nothing without bounds', () => {
    expect(usedToday({ receipts: [], coversToday: true, authorizationId: 'a1', bounds: undefined, profile: PROFILE, nowMs: NOW })).toEqual({});
  });
});

describe('usedTodayNumbers / usedTodayForBound', () => {
  it('gives the number behind "N used today"', () => {
    const r = [ticket({ cumulativeState: { daily: { count: 3, amount: 0 }, monthly: { count: 3, amount: 0 } } })];
    expect(usedTodayNumbers({ receipts: r, coversToday: true, authorizationId: 'a1', bounds: BOUNDS, profile: PROFILE, nowMs: NOW })).toEqual({ quotes_daily_max: 3 });
  });
  it('counts across mandates of the profile for a mandate not yet made', () => {
    const r = [ticket({ authorizationId: 'other', cumulativeState: { daily: { count: 4, amount: 0 }, monthly: { count: 4, amount: 0 } } })];
    expect(usedTodayForBound({ receipts: r, coversToday: true, profileId: 'github.com/x/sales@0.5', key: 'quotes_daily_max', profile: PROFILE, nowMs: NOW })).toBe(4);
  });
  it('is 0 with a complete read and nothing today, and unknown without proof', () => {
    expect(usedTodayForBound({ receipts: [], coversToday: true, profileId: 'sales@0.5', key: 'quotes_daily_max', profile: PROFILE, nowMs: NOW })).toBe(0);
    expect(usedTodayForBound({ receipts: [], coversToday: false, profileId: 'sales@0.5', key: 'quotes_daily_max', profile: PROFILE, nowMs: NOW })).toBeUndefined();
  });
  it('ignores another profile and a bound that is not a daily cumulative one', () => {
    const r = [ticket({ profileId: 'email@0.5' })];
    expect(usedTodayForBound({ receipts: r, coversToday: true, profileId: 'sales@0.5', key: 'quotes_daily_max', profile: PROFILE, nowMs: NOW })).toBe(0);
    expect(usedTodayForBound({ receipts: r, coversToday: true, profileId: 'sales@0.5', key: 'max_value', profile: PROFILE, nowMs: NOW })).toBeUndefined();
  });
});

describe('a bound over several action types: a ticket is one action type\'s bucket, not the bound', () => {
  const MANY = {
    boundsSchema: {
      keyOrder: [],
      actionTypes: ['quote', 'send'],
      fields: {
        // No appliesTo: governs both action types, whatever its name says.
        quote_daily_max: { type: 'number', boundType: { kind: 'cumulative_count', window: 'daily' } },
        send_daily_max: { type: 'number', appliesTo: ['send'], boundType: { kind: 'cumulative_count', window: 'daily' } },
        pair_daily_max: { type: 'number', appliesTo: ['quote', 'send'], boundType: { kind: 'cumulative_count', window: 'daily' } },
      },
    },
  } as unknown as AgentProfile;
  const bounds = { quote_daily_max: 5, send_daily_max: 5, pair_daily_max: 5 };
  const r = [ticket({ actionType: 'send', cumulativeState: { daily: { count: 2, amount: 0 }, monthly: { count: 2, amount: 0 } } })];

  it('gives a figure only for the bound that governs the ticket\'s one action type', () => {
    expect(usedTodayNumbers({ receipts: r, coversToday: true, authorizationId: 'a1', bounds, profile: MANY, nowMs: NOW }))
      .toEqual({ send_daily_max: 2 });
  });

  it('a form bound over several action types has no figure from tickets, one over a single action type does', () => {
    const args = { receipts: r, coversToday: true, profileId: 'sales@0.5', profile: MANY, nowMs: NOW };
    expect(usedTodayForBound({ ...args, key: 'quote_daily_max' })).toBeUndefined();
    expect(usedTodayForBound({ ...args, key: 'pair_daily_max' })).toBeUndefined();
    expect(usedTodayForBound({ ...args, key: 'send_daily_max' })).toBe(2);
  });

  it('still says 0 when the complete read shows no ticket today', () => {
    expect(usedTodayForBound({ receipts: [], coversToday: true, profileId: 'sales@0.5', key: 'quote_daily_max', profile: MANY, nowMs: NOW })).toBe(0);
  });
});
