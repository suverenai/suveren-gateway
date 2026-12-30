import { describe, it, expect, beforeAll, vi } from 'vitest';

// The page module pulls in the theme toggle, which reads localStorage when imported.
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
let differentAccountText: (n: number, passwordSet: boolean) => string;
beforeAll(async () => { ({ differentAccountText } = await import('./LoginPage')); });

describe('the sign-in dialog when the gateway holds another account\'s data (approved wording)', () => {
  it('with an unlock password: points to the reset button', () => {
    expect(differentAccountText(3, true)).toBe('This gateway already holds data for another account (3 stored logins). To use it for someone else, choose “Start over for someone else” below.');
  });
  it('without an unlock password: the data may be locked with the person\'s own renewed key (text round item 18 C); singular for 1', () => {
    expect(differentAccountText(1, false)).toBe('This gateway\'s data is locked with another API key (1 stored login). It may be another account\'s, or your own key from before it was renewed. To start over with this key, run `suveren-gateway reset-data` in a terminal on this computer. That deletes the stored logins.');
    expect(differentAccountText(3, false)).toContain('(3 stored logins)');
  });
  it('never shows the internal code', () => {
    expect(differentAccountText(2, true)).not.toContain('different_account');
    expect(differentAccountText(2, false)).not.toContain('different_account');
  });
});
