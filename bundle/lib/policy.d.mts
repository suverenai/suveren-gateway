/**
 * Types for the plain-ESM managed-settings policy module.
 *
 * The module is .mjs because the CLI (plain JS, no build step) imports it
 * directly. TypeScript consumers — the tests — need declarations, and
 * without them a typecheck fails with TS7016 rather than checking anything
 * (see config.d.mts for the established precedent).
 */

export type PolicyKey =
  | 'asUrl' | 'caFile' | 'pinTls' | 'proxy' | 'noProxy' | 'simulation' | 'installMethod'
  | 'port' | 'mcpPort' | 'dataDir' | 'team' | 'appOrigin' | 'connectorsDir';

export interface GatewayPolicy {
  asUrl?: string;
  caFile?: string;
  pinTls?: boolean;
  proxy?: string;
  noProxy?: string;
  simulation?: boolean;
  installMethod?: 'managed';
  port?: number;
  mcpPort?: number;
  dataDir?: string;
  connectorsDir?: string;
  /** The team id this gateway is locked to (WS4) — an id, never a name. */
  team?: string;
  /** Where people open the phone app for this company's Authority Server (a bare origin). */
  appOrigin?: string;
}

export interface ResolvedPolicy {
  policy: GatewayPolicy;
  /** Keys present in policy — these are LOCKED: the employee cannot
   *  override them locally. */
  locked: Set<PolicyKey>;
}

export declare function parseRegQueryOutput(stdout: string): Record<string, string | number>;
export declare function registryKeyPath(hive: 'HKLM' | 'HKCU'): string;
export declare function policyFilePath(): string;
export declare function readPolicy(): ResolvedPolicy;
export declare function isPolicyLocked(key: PolicyKey): boolean;
export declare function _resetPolicyCacheForTests(): void;
export declare function systemPolicyFilePath(): string;
export declare function _setSystemPolicyLocationsForTests(locations: { file?: string; registryBaseKey?: string; systemRoot?: string } | null): void;
export declare function windowsSystemRoot(): string;
export declare function windowsSystemDrive(): string;
export declare function windowsRegExe(): string;
export declare function parsePowerShellRegistryOutput(stdout: string): { present: boolean; values: Record<string, string | number> };
export declare function readRegistryKeyWithPowerShell(path: string): { present: boolean; values: Record<string, string | number> };
export declare function readRegistryKeySure(path: string): { present: boolean; values: Record<string, string | number> };
export declare function powerShellEnv(root: string, key: string): Record<string, string>;
export declare function writeAttemptRefused(err: unknown): boolean;
export declare function _setPolicyFileTrustForTests(check: ((path: string) => string | null) | null, opts?: { anyPlatform?: boolean }): void;
export declare function sddlLetsOthersWrite(sddl: string): boolean;
export declare function judgePolicyFileByAccessList(on: boolean): void;
export declare function policyLocationOf(err: unknown): string;
export declare class PolicyUnreadableError extends Error { location: string; constructor(cause: unknown); }
export declare function policyUnreadableLine(err: PolicyUnreadableError): string;
export declare function redactUserinfo(text: string): string;
export declare function shortPolicyReason(message: string, location: string): string;
