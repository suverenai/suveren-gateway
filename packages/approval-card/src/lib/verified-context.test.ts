import { describe, it, expect } from 'vitest';
import { verifyExecutionContext, shownExecutionContext, perTransactionFields } from './verified-context';

const context = {
  display: null, linked_record: null, gateway_version: 'x',
  execution_mapping: { amount: 'amount', to: { field: 'recipient' } },
  static_execution: { action_type: 'charge' },
};

describe('A3-2: the page card shows only values verified against the sealed content', () => {
  it('re-run: a compromised server carries amount 50 beside sealed content with 5000: mismatch, nothing approved', () => {
    const r = verifyExecutionContext({ amount: 50, action_type: 'charge' }, { amount: 5000, to: 'a@b.c' }, context);
    expect(r).toEqual({ status: 'mismatch', field: 'amount' });
  });

  it('matching values are shown, numbers compared as numbers', () => {
    const r = verifyExecutionContext({ amount: '5000', action_type: 'charge' }, { amount: 5000 }, context);
    expect(r.status === 'verified' && r.executionContext).toEqual({ amount: 5000, action_type: 'charge' });
  });

  it('a value that cannot be rebuilt is left out, never shown as checked', () => {
    const r = verifyExecutionContext({ amount: 5000, daily_total: 1 }, { amount: 5000 }, context);
    expect(r.status === 'verified' && r.executionContext).toEqual({ amount: 5000 });
  });

  it('completed arguments and the sealed clock are used, as on the phone', () => {
    const r = verifyExecutionContext({ amount: 7 }, {}, { ...context, completed_args: { amount: 7 } });
    expect(r.status).toBe('verified');
  });

  it('no card context: unverifiable (the server values stay, a stated limit)', () => {
    expect(verifyExecutionContext({ amount: 50 }, { amount: 5000 }, undefined)).toEqual({ status: 'unverifiable' });
  });
});

describe('A3-2, review: the server cannot switch the check off', () => {
  const profile = { boundsSchema: { fields: { amount_max: { boundType: { kind: 'per_transaction', of: 'amount' } } } } };
  const localMapping = { amount: 'amount' };

  it('a dropped or broken card context: the gateway\'s own mapping decides, a false amount is never shown', () => {
    const shown = shownExecutionContext({ verified: null, carried: { amount: 50 }, args: { amount: 5000 }, localMapping, boundFields: perTransactionFields(profile) });
    expect(shown).toEqual({ amount: 5000 });
  });

  it('no mapping at all: nothing from the server is shown', () => {
    expect(shownExecutionContext({ verified: null, carried: { amount: 50 }, args: { amount: 5000 }, localMapping: undefined, boundFields: ['amount'] })).toEqual({});
  });

  it('a bound value the server left out is taken from the rebuilt context, so it is still checked', () => {
    const v = verifyExecutionContext({}, { amount: 5000 }, context);
    expect(v.status).toBe('verified');
    if (v.status !== 'verified') return;
    expect(shownExecutionContext({ verified: v, carried: {}, args: { amount: 5000 }, localMapping, boundFields: perTransactionFields(profile) })).toEqual({ amount: 5000 });
  });
});
