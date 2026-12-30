/**
 * Did the touch not even START? Touch ID / Windows Hello is asked for by the gateway's helper process. When that process could not
 * be used at all, no prompt was ever shown: the person must be told so (owner decision 2026-12-30, "never fail silently"), in words that
 * differ from "it did not work this time" (a prompt that was shown and failed).
 *
 * The codes are the gateway's own (apps/control-plane/src/lib/platform-helper.ts `HelperUnavailable`), as they reach the page:
 *  - the unlock route answers `helper_unavailable` (any reason), or `helper_failed` with `helperCode: 'helper_failed'`
 *    (the helper process did not start or answer its first call);
 *  - a give answers `check_failed` with `reason` = the helper's code; an approval check answers `check_unavailable` with `helperCode`.
 * `helper_failed` as a helper code only ever comes from a start that failed: no running helper sends it (packages/unlock-helper
 * protocol.ts ErrorCode has no such code).
 *
 * Pure: no React, no network.
 */

/** The helper codes that mean no prompt was shown because the helper could not be used. */
export const TOUCH_NOT_STARTED_CODES: ReadonlySet<string> = new Set([
  'helper_failed',          // it did not start or answer its first call
  'helper_missing',         // the program could not be started
  'no_helper',              // the vault has no helper to ask (lib/platform-checks.ts presenceFailure passes the vault's code on)
  'caller_refused',         // the helper refused this gateway process (the 0.59 release blocker)
  'helper_not_installed',   // this install carries no helper
  'helper_modified',        // a file of the helper is not the one this gateway was built with
  'unsupported_platform',
  'unsupported_arch',
  'no_secure_hardware',     // the helper started but has nothing to ask with
]);

/** Is this helper code (or the unlock route's `helper_unavailable`) a touch that never started? */
export function touchNotStarted(code: string | undefined | null): boolean {
  return code === 'helper_unavailable' || (typeof code === 'string' && TOUCH_NOT_STARTED_CODES.has(code));
}
