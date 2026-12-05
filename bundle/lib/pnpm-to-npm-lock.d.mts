export interface BundleLockResult {
  lock: { name: string; version: string; lockfileVersion: number; requires: boolean; packages: Record<string, { version?: string; integrity?: string; [k: string]: unknown }> };
  dependencies: Record<string, string>;
}
export function parsePnpmLock(text: string): unknown;
export function bundleLock(pnpmText: string, meta: { name: string; version: string }): BundleLockResult;
export function readPnpmLock(path: string): string;
export function lockTextMatches(committed: string, generated: string): boolean;
