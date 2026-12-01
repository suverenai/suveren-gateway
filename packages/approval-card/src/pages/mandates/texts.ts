/**
 * The words the shared Mandates page adds for a host that cannot serve a part (the phone). Everything else on the page is the
 * gateway's existing text, unchanged.
 */
import { MANDATE_INTENT_NOT_ON_PHONE } from '../../lib/use-proposal-intent';

export const MANDATES_TEXT = {
  /** Where the intent would be, when the sealed body is missing or does not match what was signed. */
  intentNotHere: MANDATE_INTENT_NOT_ON_PHONE, // DRAFT — wording needs the owner's ok
  /** Where the scope would be, when the host has no gate content (the phone). */
  detailsOnComputer: 'The details are on the computer that did this.', // DRAFT — wording needs the owner's ok
  /** The intent is being opened on the phone. */
  intentLoading: 'Opening the intent...', // DRAFT — wording needs the owner's ok
  /** The list could not be read from the Authority Server (the phone). */
  loadFailed: 'Your mandates could not be loaded. Try again shortly.', // DRAFT — wording needs the owner's ok
} as const;
