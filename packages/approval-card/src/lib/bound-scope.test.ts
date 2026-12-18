import { describe, it, expect } from 'vitest';
import type { AgentProfile, ProfileBoundsField } from '@hap/core';
import { governedActionTypes, ticketCountsWholeBound } from './bound-scope';

const profile = (actionTypes?: string[]) => ({ boundsSchema: { keyOrder: [], fields: {}, ...(actionTypes ? { actionTypes } : {}) } }) as unknown as AgentProfile;
const field = (over: Partial<ProfileBoundsField> = {}) => ({ type: 'number', boundType: { kind: 'cumulative_count', window: 'daily' }, ...over }) as ProfileBoundsField;

describe('governedActionTypes: appliesTo, else every action type of the profile', () => {
  it('appliesTo wins', () => {
    expect(governedActionTypes(field({ appliesTo: ['write'] }), profile(['write', 'delete']))).toEqual(['write']);
  });
  it('no appliesTo: the registry; the bound name is never read', () => {
    expect(governedActionTypes(field(), profile(['write', 'delete']))).toEqual(['write', 'delete']);
  });
  it('unknown without either', () => {
    expect(governedActionTypes(field(), profile())).toBeUndefined();
    expect(governedActionTypes(field(), null)).toBeUndefined();
  });
});

describe('ticketCountsWholeBound: only a bound over one action type', () => {
  it.each([
    ['one in appliesTo', field({ appliesTo: ['send'] }), profile(['send', 'write']), true],
    ['two in appliesTo', field({ appliesTo: ['send', 'write'] }), profile(), false],
    ['no appliesTo, one registered', field(), profile(['send']), true],
    ['no appliesTo, two registered', field(), profile(['send', 'write']), false],
    ['no appliesTo, no registry', field(), profile(), false],
    ['no profile', field(), null, false],
  ])('%s', (_n, f, p, expected) => {
    expect(ticketCountsWholeBound(f, p)).toBe(expected);
  });
});
