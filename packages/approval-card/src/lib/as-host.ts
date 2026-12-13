/**
 * The name of the Authority Server in the sentences the person reads.
 *
 * The texts are written with "suveren.ai", the hosted server. A company that runs its own Authority Server sees that server's
 * host instead: the app says which one it uses once (`setAsHost`, from the address it was built with or the gateway reports),
 * and every text is read through `liveTexts` / `hostText`, so the sentence always names the server actually in use.
 *
 * On a company's own server "support" is also the wrong place to send the person: Suveren's support does not run that
 * server. There "tell support" / "Contact support" reads "contact your administrator" / "Contact your administrator", in the
 * same rewrite, so no text needs a branch of its own.
 *
 * The hosted server is "suveren.ai" however it is written (`www.suveren.ai` too): its texts are never rewritten. A rewrite
 * touches only the word "suveren.ai" standing alone in a text's own wording, so it can be applied twice with the same result
 * (a host such as `staging.suveren.ai` is not rewritten again), and never an argument passed into a text (a name, an email).
 *
 * Pure: no React, no network.
 */

export const DEFAULT_AS_HOST = 'suveren.ai';

let host = DEFAULT_AS_HOST;

/** The host of an Authority Server address (`https://as.example.com` -> `as.example.com`); the hosted server's for none, for `www.suveren.ai` or when it does not parse. */
export function asHostOf(url: string | undefined | null): string {
  if (!url) return DEFAULT_AS_HOST;
  try {
    const h = new URL(url).host.toLowerCase();
    if (!h || h === DEFAULT_AS_HOST || h === `www.${DEFAULT_AS_HOST}`) return DEFAULT_AS_HOST;
    return h;
  } catch {
    return DEFAULT_AS_HOST;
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
    return origin === `https://${DEFAULT_AS_HOST}` || origin === `https://www.${DEFAULT_AS_HOST}`;
  } catch {
    return false;
  }
}

/** Say which Authority Server this app uses. Without an address (an older gateway) the hosted server's name stays. */
export function setAsHost(url: string | undefined | null): void {
  host = asHostOf(url);
}

export function asHost(): string {
  return host;
}

/** "suveren.ai" as a word of its own: not the end of another host (`staging.suveren.ai`), not an email's domain, not the start of one (`suveren.ai.example.com`). */
const HOSTED_NAME = /(?<![\w.@-])suveren\.ai(?![\w-]|\.\w)/g;

/** "tell support" / "Contact support": where the hosted server sends the person when something repeats. */
const SUPPORT = /\b(tell|contact) support\b/gi;
const ADMINISTRATOR = 'ontact your administrator';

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

/** One sentence, naming the server in use; on a company's own server it sends the person to their administrator, not to support. */
export function hostText(text: string): string {
  if (host === DEFAULT_AS_HOST) return text;
  let out = text;
  for (const [hosted, own] of OWN_SERVER_WORDS) out = out.split(hosted).join(own);
  return out
    .replace(HOSTED_NAME, () => host)
    .replace(SUPPORT, (_m, verb: string) => (verb[0] === verb[0].toUpperCase() ? 'C' : 'c') + ADMINISTRATOR);
}

/** An argument passed into a text keeps its own "suveren.ai" and "support" (an email, a name): hidden while the text is rewritten. */
const HIDDEN_HOST = 'suveren\u0000ai';
const HIDDEN_SUPPORT = 'supp\u0000ort';
const hide = (a: unknown): unknown => (typeof a === 'string' ? a.split(DEFAULT_AS_HOST).join(HIDDEN_HOST).split('support').join(HIDDEN_SUPPORT) : a);
const unhide = (s: string): string => s.split(HIDDEN_HOST).join(DEFAULT_AS_HOST).split(HIDDEN_SUPPORT).join('support');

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
