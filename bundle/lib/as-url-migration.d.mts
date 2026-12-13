/** Types for the plain-ESM one-time Authority Server step (see as-url-migration.mjs). */

export declare const PREVIOUS_DEFAULT_AS_URL: string;

export type KeepResult =
  | { kept: string; from: 'as-pairing' | 'mcp-as-pairing' | 'vault' }
  | { skipped: 'policy' | 'env' | 'install' | 'saved' | 'config-unreadable' | 'fresh' };

export declare function keepUsedAuthorityServer(
  dataDir: string,
  opts?: { env?: Record<string, string | undefined>; installAsUrl?: string },
): KeepResult;

export declare function keptAuthorityServerLine(url: string): string;
