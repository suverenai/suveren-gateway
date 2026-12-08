/**
 * Sign-in refusals that carry their own words, the same as the page shows
 * (apps/ui/src/lib/device-texts.ts), for callers that read `message`.
 * Approved 2026-12-08. No imports: the UI's tests read this file directly.
 */
export const ACCOUNT_MISMATCH = 'This gateway belongs to another account. Sign in with that account\'s key.';
export const PASSWORD_CHANGED = 'The unlock password of this gateway changed while you were signing in. Please sign in again.';
