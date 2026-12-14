/**
 * The line that names the Authority Server this gateway uses, on the pages before sign-in (the account-key sign-in and
 * the unlock page). components/AuthorityServerInUse.tsx draws it.
 *
 * Approved wording (2026-12-13).
 */

export const AS_IN_USE = {
  /** `host` is the server's host as every other text names it (`suveren.ai`, `as.example.com:8443`). */
  line: (host: string): string => `This gateway uses ${host}`,
} as const;
