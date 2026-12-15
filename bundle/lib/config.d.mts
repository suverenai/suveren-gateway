/**
 * Types for the plain-ESM saved-config module.
 *
 * The module is .mjs because the CLI (plain JS, no build step) imports it
 * directly. TypeScript consumers — the tests — need declarations, and without
 * them a typecheck fails with TS7016 rather than checking anything (see
 * autostart-templates.d.mts for the established precedent).
 */

export declare function isTestServerAsUrl(url: string | undefined | null): boolean;
export declare const TEST_SERVER_START_NOTE: string;
export declare function testServerStartNote(url: string | undefined | null): string | null;
export declare function describeAsUrl(url: string): string;

export interface SavedConfig {
  asUrl?: string;
  caFile?: string;
  /** Where people open the phone app (`config set app-origin`). */
  appOrigin?: string;
  pinTls?: boolean;
  pinTlsExpectedFingerprint?: string;
  simulation?: boolean;
  proxyUrl?: string;
  /** 'on' once a new gateway started with device keys on (see resolveDeviceKeys). */
  deviceKeys?: 'on';
}

export declare function readConfig(dataDir: string): SavedConfig;
export declare function writeConfig(dataDir: string, patch: SavedConfig): SavedConfig;

export interface AsUrlValidation {
  ok: boolean;
  url?: string;
  error?: string;
}

export declare function validateAsUrl(candidate: string): AsUrlValidation;

export interface CaFileValidation {
  ok: boolean;
  path?: string;
  error?: string;
}

export declare function validateCaFile(candidate: string): CaFileValidation;

export interface AppOriginValidation {
  ok: boolean;
  origin?: string;
  error?: string;
}

export declare function validateAppOrigin(candidate: string): AppOriginValidation;

export interface ProxyUrlValidation {
  ok: boolean;
  url?: string;
  error?: string;
}

export declare function validateProxyUrl(candidate: string): ProxyUrlValidation;

/** Undefined when nothing is set: there is no default Authority Server. */
export declare function resolveAsUrl(dataDir: string, installAsUrl?: string): string | undefined;
export type AsUrlSource = 'policy' | 'env' | 'saved' | 'install' | 'none';
export declare function resolveAsUrlWithSource(dataDir: string, installAsUrl?: string): { url: string | undefined; source: AsUrlSource };
export declare function resolveCaFile(dataDir: string): string | undefined;
export declare function resolveProxyUrl(dataDir: string): string | undefined;
export declare function resolveSimulation(dataDir: string): boolean;
export declare function resolveDeviceKeys(dataDir: string, env?: Record<string, string | undefined>): 'on' | 'off' | undefined;
export declare function resolveDeviceKeysWithReason(dataDir: string, env?: Record<string, string | undefined>): { value: 'on' | 'off' | undefined; fresh: boolean };
export declare function saveFreshDeviceKeys(dataDir: string): boolean;
