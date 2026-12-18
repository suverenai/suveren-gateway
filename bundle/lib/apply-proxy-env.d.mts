/** Types for the plain-ESM apply-proxy-env module (see config.d.mts for why these exist). */
export declare function applyProxyEnv(
  env: Record<string, string | undefined>,
  settings: { proxyUrl?: string; proxyLocked: boolean; policyNoProxy?: string },
): void;
