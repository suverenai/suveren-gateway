import { describe, it, expect } from 'vitest';
import { giveErrorText } from './give-view';
import { S13 } from './texts';

describe('refusals of a give', () => {
  it('no check key says so and what to do, not "did not accept"', () => {
    const t = giveErrorText({ code: 'no_check_key' });
    expect(t).toBe(S13.giveErrNoCheckKey);
    expect(t).not.toBe(S13.giveErrNotAccepted);
    expect(t).toContain('Nothing changed');
  });
  it('an approver without a device chain is named when the page knows who', () => {
    expect(giveErrorText({ code: 'approver_has_no_chain', approverNames: ['Lisa'] })).toBe(S13.giveErrNoChainNamed(['Lisa']));
    expect(giveErrorText({ code: 'approver_has_no_chain', approverNames: [] })).toBe(S13.giveErrNoChain);
    expect(giveErrorText({ code: 'approver_has_no_chain' })).toBe(S13.giveErrNoChain);
  });
});
