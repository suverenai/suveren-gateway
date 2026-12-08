/** Types for the plain-ESM child-env module (see config.d.mts for why these exist). */
export declare function childEnv(
  base: Record<string, string | undefined>,
  overrides: Record<string, string | undefined>,
  platform?: NodeJS.Platform,
): Record<string, string>;
