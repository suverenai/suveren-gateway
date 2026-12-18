import { describe, it, expect } from 'vitest';
import { signedProfileIdFor } from '../signed-profile';

const held = (...ids: string[]) => async () => ({ authorizations: ids.map(authorizationId => ({ authorizationId })) });
const ok = (profileId: string) => async () => ({ old: { profileId } });

describe('the profile the prompt names', () => {
  it('is the signed mandate\'s, for a mandate this gateway holds', async () => {
    expect(await signedProfileIdFor('a1', { held: held('a1'), signed: ok('email@0.9') })).toBe('email@0.9');
  });
  it('is null only when this gateway holds no mandate with that id', async () => {
    expect(await signedProfileIdFor('zz', { held: held('a1'), signed: ok('x@1') })).toBeNull();
  });
  it('a held mandate that cannot be read or verified gives no prompt, not a fallback', async () => {
    await expect(signedProfileIdFor('a1', { held: held('a1'), signed: async () => ({ refusal: 'copy differs', code: 'MANDATE_COPY_MISMATCH' }) })).rejects.toThrow('MANDATE_COPY_MISMATCH');
    await expect(signedProfileIdFor('a1', { held: held('a1'), signed: async () => ({ refusal: 'incomplete', code: 'MANDATE_NOT_ACTIVE' }) })).rejects.toThrow();
  });
  it('an unreadable list of mandates gives no prompt', async () => {
    await expect(signedProfileIdFor('a1', { held: async () => ({}), signed: ok('x@1') })).rejects.toThrow();
    await expect(signedProfileIdFor('a1', { held: async () => { throw new Error('down'); }, signed: ok('x@1') })).rejects.toThrow();
  });
});
