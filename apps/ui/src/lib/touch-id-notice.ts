/**
 * A Mac (Apple silicon) whose Touch ID program is missing or damaged. The gateway then sets the computer up without
 * Touch ID, and without a check key it cannot give mandates. Before, nothing on the page said so. The gateway reports
 * why at `/auth/platform/capabilities` (`available: false`, `reason`); this decides whether the page shows a notice.
 *
 * Only these three reasons mean "the program that came with the gateway is not usable": an Intel Mac
 * (`unsupported_arch`), another system (`unsupported_platform`) or a Mac without a Touch ID sensor
 * (`no_secure_hardware`) is not a damaged install, and reinstalling would not help.
 */
import type { PlatformCapabilities } from './device-client';

export const BROKEN_HELPER_REASONS: ReadonlySet<string> = new Set(['helper_not_installed', 'helper_modified', 'helper_failed']);

export const TOUCH_ID_HELPER_MISSING =
  'Touch ID is not available: the Suveren Touch ID program is missing or damaged. Reinstall the Suveren Gateway to use it.'; // approved 2026-11-30

/**
 * Is this page on a Mac? The gateway page is served on this computer's loopback only, so the browser runs on the same
 * computer as the gateway. The helper reasons above occur only on an Apple silicon Mac or on Windows; the Windows
 * texts are not this notice.
 */
export function isMacBrowser(nav: { platform?: string; userAgent?: string } | undefined = typeof navigator === 'undefined' ? undefined : navigator): boolean {
  if (!nav) return false;
  return /^Mac/i.test(nav.platform ?? '') || /Macintosh/i.test(nav.userAgent ?? '');
}

/** The notice to show, or null. `caps` is the capabilities answer (null when the gateway did not answer). */
export function touchIdNoticeOf(caps: Pick<PlatformCapabilities, 'available' | 'reason'> | null, mac: boolean): string | null {
  if (!mac || !caps || caps.available === true) return null;
  return caps.reason && BROKEN_HELPER_REASONS.has(caps.reason) ? TOUCH_ID_HELPER_MISSING : null;
}
