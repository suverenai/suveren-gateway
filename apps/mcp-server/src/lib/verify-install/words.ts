/**
 * Every line `suveren-gateway verify-install` prints, in one place.
 *
 * DRAFT: every string in this file is the owner's text and is still to be decided in the wording round. Nothing here is
 * final. No other file may hold a sentence a person reads; they call these functions. Values that come from a server,
 * the IT policy or a path are cleaned once, in items.ts (`item()`), before they are printed or saved.
 */

// DRAFT
export const STATUS_WORDS = { passed: 'passed', failed: 'FAILED', 'not-checked': 'not checked', note: 'note' } as const;

// DRAFT
export const HEADER_LINES = [
  "verify-install checks this computer's Suveren setup, one item at a time. It does not prove that your AI cannot reach your systems without going through Suveren.",
  'Passed means: checked once, now, from this computer.',
];

// DRAFT
export const LAST_LINE = 'Not proven: that your AI cannot reach your systems without Suveren.';

// DRAFT
export const summaryLine = (p: number, f: number, n: number, file: string) =>
  `Result: ${p} passed, ${f} failed, ${n} not checked. Saved to ${file}.`;

// DRAFT
export const HELP = `Usage: suveren-gateway verify-install [--read-only] [--hosted]

Checks this computer's Suveren setup, one item at a time, and saves the result in your data folder.

  --read-only   run only the part that changes nothing (the signed items are listed as not checked)
  --hosted      allow a run against Suveren's own hosted server (Suveren's own tests only)

Exit code: 0 everything passed, 1 something failed, 2 it could not run, 3 nothing failed but something was not checked.`;

// DRAFT
export const REFUSE_ADMIN = 'verify-install must run as you, not as an administrator or root. Open a normal terminal and run it again.';
// DRAFT
export const unknownArgument = (a: string) => `Unknown option: ${a}`;
// DRAFT
export const cannotSave = (why: string) => `The result could not be saved: ${why}`;
// DRAFT
export const cannotRun = (why: string) => `verify-install could not run: ${why}`;

// DRAFT — the signed part is not built in this version
export const SIGNED_IDS = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9'] as const;
// DRAFT
export const SIGNED_LABELS: Record<(typeof SIGNED_IDS)[number], string> = {
  S1: 'No other Records mandate is active',
  S2: 'The test mandate is given',
  S3: 'The test mandate is read back',
  S4: 'A read runs without a ticket',
  S5: 'A rejected request does not run',
  S6: 'An approved request runs with a ticket the server signed',
  S7: 'A second write is refused for the daily limit',
  S8: 'A delete is refused',
  S9: 'Clean-up instructions',
};
// DRAFT
export const signedNotRun = (label: string, readOnly: boolean) =>
  `${label}. ${readOnly ? 'Not run: --read-only was given.' : 'The signed part is not in this version of the command yet.'}`;

// DRAFT
export const W = {
  r1: {
    ok: (v: string) => `The gateway answers on this computer (version ${v}).`,
    cpDown: (port: number) => `The gateway does not answer on port ${port}. Start it with: suveren-gateway start`,
    mcpDown: (port: number, why: string) => `The gateway page answers, but the AI side does not answer on port ${port}: ${why}`,
    badAnswer: (port: number) => `Something answers on port ${port}, but not like the Suveren gateway.`,
  },
  r2: {
    note: (method: string, path: string) => `Installed as ${method}, from ${path}.`,
    unknown: 'The install method could not be read, because the gateway does not answer.',
    methods: { npm: 'npm package', msi: 'Windows installer', docker: 'Docker image', dev: 'development copy', managed: 'managed install' } as Record<string, string>,
  },
  r3: 'Where this copy of the gateway came from. There is no signature this command can check.',
  r4: {
    some: (source: string, keys: string) => `IT policy read from ${source}. Set by IT: ${keys}.`,
    none: 'There is no IT policy on this computer.',
    bad: (why: string) => `The IT policy cannot be read: ${why}`,
  },
  r5: {
    ok: (url: string, by: 'it' | 'you') => `The gateway uses the Authority Server at ${url} (set by ${by === 'it' ? 'IT policy' : 'your settings'}).`,
    none: 'No Authority Server is set.',
    fromSettings: (url: string) => `The settings name the Authority Server ${url}, but the gateway does not answer, so what it really uses was not checked.`,
  },
  r6: {
    hosted: (url: string) => `${url} is Suveren's hosted server. This command is for your company's own server. Use --hosted only for Suveren's own tests.`,
    ok: (url: string) => `${url} is not Suveren's hosted server.`,
    hostedAllowed: (url: string) => `${url} is Suveren's hosted server; --hosted was given.`,
    skipped: 'Not contacted: no Authority Server address to check.',
    skippedHosted: 'Not contacted: the server is Suveren\'s hosted server and --hosted was not given.',
  },
  r7: {
    ok: (v: string) => `The Authority Server answers and reports that its database, signing key and settings are fine (server version ${v}).`,
    unhealthy: (what: string) => `The Authority Server answers, but ${what}.`,
    dbDown: 'its database cannot be reached',
    noKey: 'it has no signing key',
    badConfig: 'its settings are not valid',
    notHealthy: 'it reports that it is not healthy',
    notAs: (url: string) => `The server at ${url} answers, but not like a Suveren Authority Server.`,
    down: (url: string, why: string) => `The Authority Server at ${url} does not answer: ${why}`,
    certificate: (url: string) => `The Authority Server at ${url} could not be checked: its certificate was refused. See the certificate item.`,
  },
  r8: {
    insecure: 'Certificate checking is switched off in this terminal (NODE_TLS_REJECT_UNAUTHORIZED=0). A passed certificate check would mean nothing. This command checked with it switched on, but it cannot say how the gateway itself runs.',
    settings: (why: string) => `The trust settings cannot be read, so no call was made: ${why}`,
    settingsUnread: 'Not contacted: the trust settings (company certificate, pin) cannot be read.',
    caUnreadableWhy: 'the company certificate file cannot be read',
    ok: (ca: string | null, pinned: boolean) => `The server's certificate is trusted${ca ? ` (company certificate from ${ca})` : ''}${pinned ? ' and matches the pinned fingerprint' : ''}.`,
    bad: (why: string) => `The server's certificate is not trusted: ${why}.`,
    caUnreadable: (path: string) => `The company certificate file cannot be read: ${path}`,
    pinDiffers: (enforced: boolean) => `A pinned fingerprint is on file and this server's certificate does not match it${enforced ? '' : '; pin-tls is off, so it is not enforced'}.`,
    plain: 'The server address is not https, so there is no certificate to check.',
    unreached: 'The server did not answer, so its certificate could not be checked.',
  },
  r9: {
    ok: (server: string, mine: string) => `The server speaks HAP ${server}; this gateway speaks ${mine}.`,
    noCommon: (server: string, mine: string) => `The server speaks HAP ${server || 'no version it names'}; this gateway speaks ${mine}. They share no version.`,
    tooOld: (min: string, v: string) => `The server needs gateway ${min} or newer; this one is ${v}.`,
    minUnknown: (min: string, v: string) => `The server needs gateway ${min} or newer, and this gateway's version (${v}) cannot be compared.`,
    unreached: 'The server did not answer, so its protocol versions could not be read.',
    bad: 'The server answered, but its protocol versions are not readable.',
  },
  r10: {
    ok: (fp: string) => `The server's signing key is the one this gateway paired with (${fp}).`,
    bad: "The server's signing key is not the one this gateway paired with. Stop using the gateway until IT has checked the server.",
    otherUrl: (paired: string) => `This gateway paired with another address (${paired}), not the one it uses now. Stop using the gateway until IT has checked it.`,
    noPairing: 'This gateway has not paired with a server yet, so there is no key to compare. Connect on the gateway page, then run this again.',
    unreached: 'The server did not answer, so its signing key could not be read.',
    badKey: 'The server answered, but gave no signing key.',
  },
  r11: {
    ok: (team: string | null) => `The gateway says it is signed in to the Authority Server${team ? `, and in the team IT set (${team})` : ''}.`,
    cannotTell: 'The gateway is unlocked, but this version of the gateway does not say whether it is signed in to the server. Not checked.',
    noSession: 'The gateway is unlocked, but it is not signed in to the Authority Server. Sign in on the gateway page, then run this again.',
    notConnected: 'The gateway is not connected to an account. Connect on the gateway page, then run this again.',
    wrongTeam: 'The account is not in the team IT set.',
    unreached: 'The gateway does not answer, so the account could not be read.',
  },
  r12: {
    ok: 'The gateway is unlocked.',
    locked: 'The gateway is locked. Unlock it on the gateway page; the signed part needs it.',
    unreached: 'The gateway does not answer, so its lock could not be read.',
  },
  r13: { note: (on: boolean) => `Device keys are ${on ? 'on' : 'off'}.`, unreached: 'The gateway does not answer, so device keys could not be read.' },
  r14: { on: 'Simulation is on: real systems are blocked.', off: 'Simulation is off.', unreached: 'The gateway does not answer, so simulation could not be read.' },
  r15: {
    ok: (id: string) => `Company connector ${id} loads.`,
    refused: (id: string, why: string) => `Company connector ${id} is refused: ${why}`,
    folder: (dir: string, why: string) => `The company connector folder ${dir} is refused: ${why}`,
    none: 'No company connectors are set by IT.',
    policyUnread: 'The IT policy could not be read, so whether IT set company connectors is not known.',
    empty: (dir: string) => `The company connector folder ${dir} has no connector folders.`,
    failed: (why: string) => `The company connectors could not be checked: ${why}`,
    fingerprints: "Company connector fingerprints. They are not checked by this version of the command.",
  },
  r16: {
    ok: (url: string) => `Your AI can reach the gateway at ${url}.`,
    down: (url: string, why: string) => `Your AI cannot reach the gateway at ${url}: ${why}`,
    needsToken: (url: string) => `The gateway at ${url} asks for a token. Set SUVEREN_MCP_TOKEN for this command and run it again.`,
    wrongToken: (url: string) => `The gateway at ${url} refused the token this command has (SUVEREN_MCP_TOKEN).`,
    exposed: (host: string) => `This command's settings let other computers connect as your AI (listen address ${host}, no token).`,
    listenNote: 'This command cannot read the listen address the running gateway uses.',
    tokenNote: 'The gateway asks for a token before an AI can connect; this command used the one in SUVEREN_MCP_TOKEN.',
  },
  r17: 'The shipped connector files against the file list built into this gateway. They are not checked by this version of the command.',
};
