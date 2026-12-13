/**
 * The name of the Authority Server in the gateway's own texts outside the page: the AI's notices and answers, the reports,
 * the CLI. The page and the phone app do the same in packages/approval-card/src/lib/as-host.ts.
 *
 * The texts are written for the hosted server, suveren.ai. On a company's own server `asHostText` names that server's host
 * instead, and the few phrases that assume Suveren runs the server read as below. On suveren.ai every text stays exactly as
 * written. With no server known (none set: there is no default) the texts say "your Authority Server".
 *
 * Plain ESM with a .d.mts, like the other bundle/lib modules: the CLI runs it as is, the TypeScript apps bundle it.
 */

export const HOSTED_AS_HOST = 'suveren.ai';

/**
 * The host of an Authority Server address (`www.suveren.ai` -> `suveren.ai`). Null for none or one that does not parse:
 * there is no default server, so no server's name stands in for it.
 */
export function asHostOf(url) {
  if (!url) return null;
  try {
    const h = new URL(url).host.toLowerCase();
    if (!h) return null;
    return h === `www.${HOSTED_AS_HOST}` ? HOSTED_AS_HOST : h;
  } catch {
    return null;
  }
}

/** The words for the server when no address is known (approved, 2026-12-11). Never a server's name. */
const NEUTRAL_AS_NAME = 'Authority Server';
const DETERMINER_BEFORE = /\b(?:the|another|your|same|this|that)\s+$/i;
const SENTENCE_START_BEFORE = /(?:^|[.!?:]\s+|\n\s*)$/;
function neutralFor(before) {
  if (DETERMINER_BEFORE.test(before)) return NEUTRAL_AS_NAME;
  return SENTENCE_START_BEFORE.test(before) ? `Your ${NEUTRAL_AS_NAME}` : `your ${NEUTRAL_AS_NAME}`;
}

/** Phrases that assume Suveren runs the server, and how they read on a company's own server (before the host is named). */
const OWN_SERVER_WORDS = [
  ['enter your Suveren API key to unlock', 'enter the API key of your account on suveren.ai to unlock'],
  ['enter your Suveren API key once', 'enter your API key from suveren.ai once'],
  ['its public record on suveren.ai', 'its record on suveren.ai'],
];

/** "suveren.ai" as a word of its own (not part of another host or an email). */
const HOSTED_NAME = /(?<![\w.@-])suveren\.ai(?![\w-]|\.\w)/g;

/** One text, for the server whose host is `host` (from `asHostOf`); null (none known): the neutral words in its place. */
export function asHostText(text, host) {
  if (host === HOSTED_AS_HOST) return text;
  let out = text;
  for (const [hosted, own] of OWN_SERVER_WORDS) out = out.split(hosted).join(own);
  if (!host) return out.replace(HOSTED_NAME, (_m, offset, whole) => neutralFor(whole.slice(0, offset)));
  return out.replace(HOSTED_NAME, () => host);
}
