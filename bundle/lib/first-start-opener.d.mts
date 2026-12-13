export const OPENER_DIR: string;
export const OPENER_TTL_MS: number;
export function writeOpener(dataDir: string, ttlMs?: number, now?: number): string;
export function consumeOpener(dataDir: string, token: unknown, now?: number): boolean;
export function removeOpeners(dataDir: string): void;
