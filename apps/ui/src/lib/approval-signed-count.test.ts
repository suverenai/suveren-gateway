import { describe, it, expect } from 'vitest';
import { signedApprovalsFrom } from './approval-team-info';

const blob = (payload: Record<string, unknown>) => Buffer.from(JSON.stringify({ payload, signature: 's' })).toString('base64url');

describe('the count shown to an approver is the one the owner signed', () => {
  it('reads above_cap_approvals from the newest mandate that carries one', () => {
    expect(signedApprovalsFrom([{ blob: blob({ issued_at: 1, above_cap_approvals: 1 }) }, { blob: blob({ issued_at: 5, above_cap_approvals: 2 }) }])).toBe(2);
  });
  it('with a mandateId only that mandate counts, not the newest; a count that is not an integer of at least 1 is ignored', () => {
    const list = [{ blob: blob({ mandate_id: 'm-old', issued_at: 1, above_cap_approvals: 3 }) }, { blob: blob({ mandate_id: 'm-new', issued_at: 9, above_cap_approvals: 2 }) }];
    expect(signedApprovalsFrom(list, 'm-old')).toBe(3);
    expect(signedApprovalsFrom(list)).toBe(2);
    expect(signedApprovalsFrom([{ blob: blob({ issued_at: 1, above_cap_approvals: 0 }) }, { blob: blob({ issued_at: 2, above_cap_approvals: 1.5 }) }, { blob: blob({ issued_at: 3, above_cap_approvals: '2' }) }])).toBeUndefined();
  });
  it('says nothing for a mandate without one, for garbage and for no list (the team setting is shown then)', () => {
    expect(signedApprovalsFrom([{ blob: blob({ issued_at: 1 }) }, { blob: 'garbage' }, { blob: 7 }])).toBeUndefined();
    expect(signedApprovalsFrom(null)).toBeUndefined();
  });
});
