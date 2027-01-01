/**
 * The name of the Authority Server in the sentences the person reads.
 *
 * The texts are written with "suveren.ai", the hosted server. A company that runs its own Authority Server sees that server's
 * host instead: the app says which one it uses once (`setAsHost`, from the address it was built with or the gateway reports),
 * and every text is read through `liveTexts` / `hostText`, so the sentence always names the server actually in use. There
 * is no default server: while no address is known (a gateway with none set) the texts say "your Authority Server".
 *
 * Suveren gives no support, so no text sends the person to it. A text that may need someone else ends with `TELL_ADMIN`
 * (tell-admin.ts); `hostText` turns it into the ending for the reader: on a company's own server "Contact your administrator.",
 * otherwise by who reads (alone: nothing; team member: "Tell {name}, your team admin."; not known yet: "In a company, tell
 * your administrator."). No text needs a branch of its own.
 *
 * The hosted server is "suveren.ai" however it is written (`www.suveren.ai` too): its texts are never rewritten when it is
 * the server in use. A rewrite
 * touches only the word "suveren.ai" standing alone in a text's own wording, so it can be applied twice with the same result
 * (a host such as `staging.suveren.ai` is not rewritten again), and never an argument passed into a text (a name, an email).
 *
 * Pure: no React, no network.
 */

import { resolveTellAdmin } from './tell-admin';

/** The name the texts are written with: the hosted server. Shown as it is only when that server is the one in use. */
export const HOSTED_AS_HOST = 'suveren.ai';

/** The words for the server when no address is known (none set yet; approved, 2026-12-11). Never a server's name. */
export const NEUTRAL_AS_NAME = 'Authority Server';

/**
 * The host in use. `undefined`: the app has not said yet (module load) — texts stay as written, so a sentence copied
 * from another texts object while modules load keeps the word "suveren.ai" that the reading object rewrites later.
 * `null`: the app said it knows no address (none set) — neutral words. The gateway page says it before it shows any
 * text (components/device/NoAuthorityServer.tsx); the phone app at start (src/lib/config.ts).
 */
let host: string | null | undefined = undefined;

/**
 * The host of an Authority Server address (`https://as.example.com` -> `as.example.com`; `www.suveren.ai` -> `suveren.ai`).
 * Null for no address or one that does not parse: there is no default server.
 */
export function asHostOf(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    const h = new URL(url).host.toLowerCase();
    if (!h) return null;
    return h === `www.${HOSTED_AS_HOST}` ? HOSTED_AS_HOST : h;
  } catch {
    return null;
  }
}

/**
 * Whether an address is the hosted server, Suveren's test server: compared by origin, so only `https://suveren.ai` or
 * `https://www.suveren.ai` (any path) count. False for none, for one that does not parse, and for any other server
 * (`http://`, another port, `staging.suveren.ai`, a company's own).
 */
export function isHostedAs(url: string | undefined | null): boolean {
  if (!url) return false;
  try {
    const origin = new URL(url).origin;
    return origin === `https://${HOSTED_AS_HOST}` || origin === `https://www.${HOSTED_AS_HOST}`;
  } catch {
    return false;
  }
}

/** Say which Authority Server this app uses. Without an address the texts use neutral words (`NEUTRAL_AS_NAME`). */
export function setAsHost(url: string | undefined | null): void {
  host = asHostOf(url);
}

/** The host in use, or the neutral words while none is known. */
export function asHost(): string {
  return host ?? `your ${NEUTRAL_AS_NAME}`;
}

/** "suveren.ai" as a word of its own: not the end of another host (`staging.suveren.ai`), not an email's domain, not the start of one (`suveren.ai.example.com`). */
const HOSTED_NAME = /(?<![\w.@-])suveren\.ai(?![\w-]|\.\w)/g;

/** Words before the name that already say which server ("the", "another", ...): the neutral name follows them bare. */
const DETERMINER_BEFORE = /\b(?:the|another|your|same|this|that)\s+$/i;
/** The name opens a sentence: start of the text, or after an end mark. */
const SENTENCE_START_BEFORE = /(?:^|[.!?:]\s+|\n\s*)$/;

/** The neutral words in place of "suveren.ai", fitted to the words before it. */
function neutralFor(before: string): string {
  if (DETERMINER_BEFORE.test(before)) return NEUTRAL_AS_NAME;
  return SENTENCE_START_BEFORE.test(before) ? `Your ${NEUTRAL_AS_NAME}` : `your ${NEUTRAL_AS_NAME}`;
}

/**
 * Phrases that assume Suveren runs the server, and how they read on a company's own server (before the host is named). The
 * same list on the server side: bundle/lib/as-host-words.mjs.
 */
const OWN_SERVER_WORDS: ReadonlyArray<readonly [string, string]> = [
  ['another suveren.ai than this app uses', 'another server, not suveren.ai'],
  ['From your Suveren account.', 'From your account on suveren.ai.'],
  ['Create an account on Suveren, then come back to sign in.', 'Ask your administrator for an account.'],
  ['Create an account at Suveren', 'Get an account from your administrator'],
];

/**
 * One sentence, naming the server in use, with its ending resolved (`TELL_ADMIN`): always, whether or not a server is known.
 * While no server is known: the neutral words in place of the name.
 */
export function hostText(text: string): string {
  return resolveTellAdmin(nameServer(text), host !== undefined && host !== null && host !== HOSTED_AS_HOST);
}

function nameServer(text: string): string {
  if (host === undefined || host === HOSTED_AS_HOST) return text;
  if (host === null) return text.replace(HOSTED_NAME, (_m: string, offset: number, whole: string) => neutralFor(whole.slice(0, offset)));
  const h = host;
  let out = text;
  for (const [hosted, own] of OWN_SERVER_WORDS) out = out.split(hosted).join(own);
  return out.replace(HOSTED_NAME, () => h);
}

/** An argument passed into a text keeps its own "suveren.ai" (an email, a name) and is never read as the ending's marker: hidden while the text is rewritten. */
const HIDDEN_HOST = 'suveren\u0000ai';
// Any "{{" in an argument is hidden, so no argument can become a marker (tell-admin, own-server-admin, or one added later).
const HIDDEN_BRACES = '{\u0000{';
const hide = (a: unknown): unknown => (typeof a === 'string' ? a.split(HOSTED_AS_HOST).join(HIDDEN_HOST).split('{{').join(HIDDEN_BRACES) : a);
const unhide = (s: string): string => s.split(HIDDEN_HOST).join(HOSTED_AS_HOST).split(HIDDEN_BRACES).join('{{');

/**
 * A texts object whose strings (and the strings its functions return) name the server in use at the moment they are read,
 * not at the moment the module loaded: the gateway page learns its server's address after it has loaded.
 */
export function liveTexts<T extends object>(texts: T): T {
  return new Proxy(texts, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value === 'string') return hostText(value);
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          const out = (value as (...a: unknown[]) => unknown).apply(target, args.map(hide));
          return typeof out === 'string' ? unhide(hostText(out)) : out;
        };
      }
      return value;
    },
  });
}
