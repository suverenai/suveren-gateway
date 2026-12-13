import { describe, it, expect, vi } from 'vitest';
import { readClaimFromAddress, carriedClaim, hasOpener, takeOpener } from './start-claim';

describe('first-start code in the address fragment', () => {
  it('reads #claim=CODE, keeps it in memory and removes it from the address bar', () => {
    const replaceState = vi.fn();
    readClaimFromAddress({ hash: '#claim=7C615-02A42', pathname: '/', search: '?x=1' }, { replaceState, state: null });
    expect(carriedClaim()).toBe('7C615-02A42');
    expect(replaceState).toHaveBeenCalledWith(null, '', '/?x=1');
  });
  it('ignores a fragment without a code', () => {
    const replaceState = vi.fn();
    readClaimFromAddress({ hash: '#other', pathname: '/', search: '' }, { replaceState, state: null });
    expect(replaceState).not.toHaveBeenCalled();
  });
  it('reads #open=TOKEN (the single-use opener), removes it from the address bar, and hands it out once', () => {
    const replaceState = vi.fn();
    readClaimFromAddress({ hash: '#open=AbCdEfGhIjKlMnOpQrStUvWx', pathname: '/', search: '' }, { replaceState, state: null });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/');
    expect(hasOpener()).toBe(true);
    expect(takeOpener()).toBe('AbCdEfGhIjKlMnOpQrStUvWx');
    expect(takeOpener()).toBeNull();
    expect(hasOpener()).toBe(false);
  });
});
