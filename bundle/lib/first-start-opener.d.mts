export const OPENER_DIR: string;
export const TOUCH_OPENER_DIR: string;
export const OPENER_TTL_MS: number;
export function writeOpener(dataDir: string, ttlMs?: number, now?: number, folder?: string): string;
export function consumeOpener(dataDir: string, token: unknown, now?: number, folder?: string): boolean;
export function removeOpeners(dataDir: string, folder?: string): void;
export function openerValid(dataDir: string, token: unknown, now?: number, folder?: string): boolean;
