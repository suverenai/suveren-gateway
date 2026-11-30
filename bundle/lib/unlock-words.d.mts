/** Types for unlock-words.mjs (see config.d.mts for why the .mjs modules ship declarations). */

/** `[unlock]`: "your unlock password, or Touch ID if you turned it on" on macOS; "your unlock password" elsewhere. */
export declare function unlockWith(platform?: string): string;
