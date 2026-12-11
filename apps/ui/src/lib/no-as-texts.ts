/**
 * The words of the first screen when no Authority Server is set (components/device/NoAuthorityServer.tsx).
 * Approved wording (2026-12-11).
 */

export const NO_AS = {
  title: 'Set the Authority Server first',
  lead: 'This gateway does not know which Authority Server to use yet. It needs one to sign you in and to ask for your approvals.',
  how: 'Set its address on this computer, in a terminal:',
  command: 'suveren-gateway config set as-url <address>',
  then: 'Then restart the gateway and open this page again:',
  restart: 'suveren-gateway restart',
  it: 'At work, your IT can set the address for you. Ask them for it if you do not have it.',
} as const;
