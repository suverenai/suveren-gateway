/**
 * Suveren gives no support (owner decision 2027-01-01): the AI never sends the person to "support" or to "the Authority Server
 * operator" (on suveren.ai that is Suveren). On a company's own Authority Server its administrator runs it and can help: only
 * there a text adds one sentence naming them. Pure, from the address set at startup.
 */
import { asBaseUrl } from './receipt-footer';

/** Whether the Authority Server in use is a company's own (known, and not suveren.ai). */
export function isOwnServer(url: string | undefined = asBaseUrl()): boolean {
  if (!url) return false;
  try {
    const h = new URL(url).host.toLowerCase();
    return h !== '' && h !== 'suveren.ai' && h !== 'www.suveren.ai';
  } catch { return false; }
}

/** " {sentence}" on an own server, '' elsewhere. */
export function onOwnServer(sentence: string, url?: string): string {
  return isOwnServer(url) ? ` ${sentence}` : '';
}

/** " {sentence}" everywhere except on an own server (suveren.ai, or no server known). */
export function offOwnServer(sentence: string, url?: string): string {
  return isOwnServer(url) ? '' : ` ${sentence}`;
}
