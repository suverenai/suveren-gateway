import { describe, it, expect } from 'vitest';
import { verifyExecutionContext } from './verified-context';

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
    expect(r).toEqual({ status: 'verified', executionContext: { amount: 5000, action_type: 'charge' } });
  });

  it('a value that cannot be rebuilt is left out, never shown as checked', () => {
    const r = verifyExecutionContext({ amount: 5000, daily_total: 1 }, { amount: 5000 }, context);
    expect(r).toEqual({ status: 'verified', executionContext: { amount: 5000 } });
  });

  it('completed arguments and the sealed clock are used, as on the phone', () => {
    const r = verifyExecutionContext({ amount: 7 }, {}, { ...context, completed_args: { amount: 7 } });
    expect(r.status).toBe('verified');
  });

  it('no card context: unverifiable (the server values stay, a stated limit)', () => {
    expect(verifyExecutionContext({ amount: 50 }, { amount: 5000 }, undefined)).toEqual({ status: 'unverifiable' });
  });
});
