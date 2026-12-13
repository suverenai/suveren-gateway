/**
 * The name of the Authority Server in the gateway's own texts outside the page: the AI's notices and answers, the reports,
 * the CLI. The page and the phone app do the same in packages/approval-card/src/lib/as-host.ts.
 *
 * The texts are written for the hosted server, suveren.ai. On a company's own server `asHostText` names that server's host
 * instead, and the few phrases that assume Suveren runs the server read as below. On suveren.ai every text stays exactly as
 * written.
 *
 * Plain ESM with a .d.mts, like the other bundle/lib modules: the CLI runs it as is, the TypeScript apps bundle it.
 */

export const HOSTED_AS_HOST = 'suveren.ai';

/** The host of an Authority Server address; `suveren.ai` for none, for `www.suveren.ai` or when it does not parse. */
export function asHostOf(url) {
  if (!url) return HOSTED_AS_HOST;
  try {
    const h = new URL(url).host.toLowerCase();
    return !h || h === HOSTED_AS_HOST || h === `www.${HOSTED_AS_HOST}` ? HOSTED_AS_HOST : h;
  } catch {
    return HOSTED_AS_HOST;
  }
}

/** Phrases that assume Suveren runs the server, and how they read on a company's own server (before the host is named). */
const OWN_SERVER_WORDS = [
  ['enter your Suveren API key to unlock', 'enter the API key of your account on suveren.ai to unlock'],
  ['enter your Suveren API key once', 'enter your API key from suveren.ai once'],
  ['its public record on suveren.ai', 'its record on suveren.ai'],
];

/** "suveren.ai" as a word of its own (not part of another host or an email). */
const HOSTED_NAME = /(?<![\w.@-])suveren\.ai(?![\w-]|\.\w)/g;

/** One text, for the server whose host is `host` (from `asHostOf`). */
export function asHostText(text, host) {
  if (host === HOSTED_AS_HOST) return text;
  let out = text;
  for (const [hosted, own] of OWN_SERVER_WORDS) out = out.split(hosted).join(own);
  return out.replace(HOSTED_NAME, () => host);
}
