/**
 * The line that names the Authority Server this gateway uses, on every start: `start` and `restart` in the terminal, and
 * the first lines of the log (server.js), so a person or IT sees which server it is before anyone signs in. A gateway
 * whose data folder or installer changed would otherwise use another server, or none, without saying so.
 *
 * DRAFT wording (not approved yet): the owner chooses the final words. Only the address is shown, never a key.
 *
 * Plain ESM with a .d.mts, like the other bundle/lib modules.
 */

/** DRAFT. Where the address came from, in the words of the line (`resolveAsUrlWithSource` in config.mjs). */
const FROM = {
  policy: 'set by IT',
  env: 'from SUVEREN_AS_URL',
  saved: 'saved on this computer',
  install: 'set by the installer',
};

/** DRAFT. The line for an address in use; null when none is set (that case has its own approved hint). */
export function asInUseLine(url, source) {
  if (!url) return null;
  const from = FROM[source];
  return from ? `Authority Server: ${url} (${from})` : `Authority Server: ${url}`;
}
