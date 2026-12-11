/**
 * The words of the first screen when no Authority Server is set (components/device/NoAuthorityServer.tsx).
 * Every text DRAFT: the maintainer approves the wording before release.
 */

export const NO_AS = {
  title: 'Set the Authority Server first', // DRAFT
  lead: 'This gateway does not know which Authority Server to use yet. It needs one to sign you in and to ask for your approvals.', // DRAFT
  how: 'Set its address on this computer, in a terminal:', // DRAFT
  command: 'suveren-gateway config set as-url <address>', // DRAFT
  then: 'Then restart the gateway and open this page again:', // DRAFT
  restart: 'suveren-gateway restart', // DRAFT
  it: 'At work, your IT can set the address for you. Ask them for it if you do not have it.', // DRAFT
} as const;
