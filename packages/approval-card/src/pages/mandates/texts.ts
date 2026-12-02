/**
 * The words the shared Mandates page adds for a host that cannot serve a part (the phone). Everything else on the page is the
 * gateway's existing text, unchanged.
 */
import { MANDATE_INTENT_NOT_ON_PHONE } from '../../lib/use-proposal-intent';

export const MANDATES_TEXT = {
  /** The card's state word for a mandate only the Authority Server says is revoked (no revoke checked on the phone). */
  endReported: 'Reported as revoked', // approved 2026-12-02
  /** Where the intent would be, when the sealed body is missing or does not match what was signed. */
  intentNotHere: MANDATE_INTENT_NOT_ON_PHONE, // approved 2026-12-01
  /** Where the limits would be, when a host could not check them against what was signed (the phone). */
  limitsNotChecked: 'The limits could not be checked on this phone.', // DRAFT 2026-12-02. Alternatives: (B) 'This phone could not check the limits against what you signed.' (C) 'Limits not shown: they could not be confirmed here.'
  /** The intent is being opened on the phone. */
  intentLoading: 'Loading the intent…', // approved 2026-12-01
  /** The list could not be read from the Authority Server (the phone). */
  loadFailed: 'Your mandates could not be loaded. Try again shortly.', // approved 2026-12-01
  /** The page's subtitle on the phone, which has no Archive (archiving is a flag kept on the computer): the phone's four tabs. */
  phoneSubtitle: 'Active, pending, expired and revoked agent mandates.', // approved 2026-12-02
} as const;
