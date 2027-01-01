/**
 * Types for the plain-ESM autostart templates.
 *
 * The module is .mjs because the CLI (plain JS, no build step) imports it
 * directly. TypeScript consumers — the tests — need declarations, and without
 * them a typecheck fails with TS7016 rather than checking anything.
 */
export declare function escapeXml(value: unknown): string;
export declare function shellQuote(value: unknown): string;
export declare function systemdQuote(value: unknown, opts?: { exec?: boolean }): string;
export declare function systemdPathValue(value: unknown): string;
export declare function systemdUnquote(word: string): string;

export declare function buildLaunchAgentPlist(opts: {
  launcherPath: string;
  label: string;
  logFile: string;
  dataDir?: string;
  path?: string;
}): string;

export declare function buildMacLauncher(opts: {
  nodePath: string;
  serverEntry: string;
}): string;

export declare function buildSystemdUnit(opts: {
  nodePath: string;
  serverEntry: string;
  logFile: string;
  dataDir?: string;
  path?: string;
}): string;

export declare function buildWindowsTaskXml(opts: {
  nodePath: string;
  serverEntry: string;
  author: string;
  dataDir?: string;
  /** `DOMAIN\\user`. Omitting it registers an any-user task, which needs admin. */
  userId?: string;
  /** Overrides the default node.exe-on-server.js action — the managed
   *  Windows installer passes its launcher here so the scheduled task's env
   *  stays scoped to the launcher's own child process, not HKCU\Environment
   *  (account-wide). Omitted everywhere else — byte-identical XML. */
  command?: string;
  args?: string;
}): string;
export declare function declaredDataDir(definitionText: string): string | null;
export declare function serviceOwnsInstall(opts: {
  definitionText: string | null;
  dataDir: string;
  envDataDir: string | undefined;
  same: (a: string, b: string) => boolean;
}): boolean;

export declare const WINDOWS_LEGACY_TASK_NAME: 'Suveren';
export declare function parseWhoamiSid(text: string): string | null;
export declare function windowsTaskName(sid: string): string;
