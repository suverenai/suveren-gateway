export const HANDOFF_DIR: string;
export function handoffUrl(dataDir: string, target: string, ttlMs: number, now?: number): string | null;
export function removeHandoffs(dataDir: string): void;
