import { giveErrorText } from '@suveren/approval-card/mandate-screens';
import { PASSWORD_CHECK_CODES, passwordCheckText } from './device-texts';
import type { MandateSignError, PasswordRefusal } from './sp-client';

/** Is this one of the three refusals of a check by password? */
export function isPasswordRefusal(code: string | undefined): code is PasswordRefusal {
  return code !== undefined && PASSWORD_CHECK_CODES.includes(code);
}

/** A password refusal of a give, change or renewal (matched on the code, not the HTTP status): the placeholder sentence, or null for any other code. */
export function passwordRefusalText(code: string | undefined, retryAfterSeconds?: number): string | null {
  return code && PASSWORD_CHECK_CODES.includes(code) ? passwordCheckText(code, retryAfterSeconds) : null;
}

/** A refused team-list call (join, remove, replace, re-sign, hand over): the password refusals first, then the join texts. */
export function teamRefusalText(r: { code: string; retryAfterSeconds?: number }, other: (code: string) => string): string {
  return passwordRefusalText(r.code, r.retryAfterSeconds) ?? other(r.code);
}

/** The words for a refused give: the password refusals first, then the shared give texts. */
export function giveRefusalText(e: Pick<MandateSignError, 'code' | 'reason' | 'retryAfterSeconds'>, approverNames?: string[]): string {
  return passwordRefusalText(e.code, e.retryAfterSeconds) ?? giveErrorText({ code: e.code, reason: e.reason, approverNames });
}
