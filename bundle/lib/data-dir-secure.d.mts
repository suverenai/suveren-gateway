export class DataDirRefused extends Error {}
export function secureDataDir(dataDir: string, opts?: { platform?: NodeJS.Platform; uid?: number; container?: boolean }): string | null;
export function isLink(path: string): boolean;
