/**
 * The ids of the gateway's own tool groups (see builtins/index.ts BUILTIN_FACTORIES). A connector, shipped or a
 * company's, must never take one of these ids: add an id here when a group is added there.
 */
export const BUILTIN_IDS: readonly string[] = ['setup', 'report'];
