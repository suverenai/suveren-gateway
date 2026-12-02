import { describe, it, expect } from 'vitest';
import { computeScopeHash, type AgentProfile } from '@hap/core';
import { verifiedScope } from './mandate-scope';

const PROFILE = { id: 'p@1', scopeSchema: { keyOrder: ['currency'], fields: { currency: { type: 'string' } } } } as unknown as AgentProfile;
const NO_SCOPE = { id: 'q@1' } as unknown as AgentProfile;
const signed = computeScopeHash({ currency: 'EUR' } as never, PROFILE);

describe('the scope the phone shows', () => {
  it('is the sealed scope only when it hashes to the signed scope_hash', () => {
    expect(verifiedScope({ currency: 'EUR' }, PROFILE, signed)).toEqual({ currency: 'EUR' });
    expect(verifiedScope({ currency: 'USD' }, PROFILE, signed)).toBeNull();
  });
  it('refuses a key the area does not define, a non-primitive value, no area, no signed hash, no scope', () => {
    expect(verifiedScope({ currency: 'EUR', extra: 'x' }, PROFILE, signed)).toBeNull();
    expect(verifiedScope({ currency: ['EUR'] }, PROFILE, signed)).toBeNull();
    expect(verifiedScope({ currency: 'EUR' }, null, signed)).toBeNull();
    expect(verifiedScope({ currency: 'EUR' }, PROFILE, undefined)).toBeNull();
    expect(verifiedScope(null, PROFILE, signed)).toBeNull();
    expect(verifiedScope([], PROFILE, signed)).toBeNull();
  });
  it('an area without scope fields: the empty scope verifies (shown as nothing), anything else does not', () => {
    const empty = computeScopeHash({} as never, NO_SCOPE);
    expect(verifiedScope({}, NO_SCOPE, empty)).toEqual({});
    expect(verifiedScope({ hidden: 'x' }, NO_SCOPE, empty)).toBeNull();
  });
});
