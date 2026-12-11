/**
 * The name of the Authority Server in the sentences the person reads.
 *
 * The texts are written with "suveren.ai", the hosted server. A company that runs its own Authority Server sees that server's
 * host instead: the app says which one it uses once (`setAsHost`, from the address it was built with or the gateway reports),
 * and every text is read through `liveTexts` / `hostText`, so the sentence always names the server actually in use. There
 * is no default server: while no address is known (a gateway with none set) the texts say "your Authority Server".
 *
 * The hosted server is "suveren.ai" however it is written (`www.suveren.ai` too): its texts are never rewritten when it is
 * the server in use. A rewrite
 * touches only the word "suveren.ai" standing alone in a text's own wording, so it can be applied twice with the same result
 * (a host such as `staging.suveren.ai` is not rewritten again), and never an argument passed into a text (a name, an email).
 *
 * Pure: no React, no network.
 */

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

/** One sentence, naming the server in use (or the neutral words while none is known). */
export function hostText(text: string): string {
  if (host === undefined || host === HOSTED_AS_HOST) return text;
  if (host !== null) { const h = host; return text.replace(HOSTED_NAME, () => h); }
  return text.replace(HOSTED_NAME, (_m: string, offset: number, whole: string) => neutralFor(whole.slice(0, offset)));
}

/** An argument passed into a text keeps its own "suveren.ai" (an email, a name): hidden while the text is rewritten. */
const HIDDEN = 'suveren\u0000ai';
const hide = (a: unknown): unknown => (typeof a === 'string' ? a.split(HOSTED_AS_HOST).join(HIDDEN) : a);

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
          return typeof out === 'string' ? hostText(out).split(HIDDEN).join(HOSTED_AS_HOST) : out;
        };
      }
      return value;
    },
  });
}
