import { describe, it, expect, beforeAll, vi } from 'vitest';

// The page module pulls in the theme toggle, which reads localStorage when imported.
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
let differentAccountText: (n: number, passwordSet: boolean) => string;
beforeAll(async () => { ({ differentAccountText } = await import('./LoginPage')); });

describe('the sign-in dialog when the gateway holds another account\'s data (approved wording)', () => {
  it('with an unlock password: points to the reset button', () => {
    expect(differentAccountText(3, true)).toBe('This gateway already holds data for another account (3 stored logins). To use it for someone else, choose “Start over for someone else” below.');
  });
  it('without an unlock password: points to the terminal command; singular for 1', () => {
    expect(differentAccountText(1, false)).toBe('This gateway already holds data for another account (1 stored login). To use it for someone else, start over in a terminal on this computer: `suveren-gateway reset-data`.');
  });
  it('never shows the internal code', () => {
    expect(differentAccountText(2, true)).not.toContain('different_account');
    expect(differentAccountText(2, false)).not.toContain('different_account');
  });
});
