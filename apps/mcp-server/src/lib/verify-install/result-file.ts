/**
 * The result file of one verify-install run: `<dataDir>/verify-install/verify-<UTC>.json`.
 * It holds the items' words and the exit code. It never holds a secret, a token, a key or a record's contents:
 * the only inputs are the item list (already cleaned text), the gateway version and the server address.
 * Nothing reads this file back, so no "unknown version" rule applies; the format carries a version anyway.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clean, plainUrl, type ItemResult } from './items';

export interface ResultFileContent {
  format: 'suveren-verify-install';
  formatVersion: 1;
  gatewayVersion: string;
  asUrl: string;
  startedAt: string;
  finishedAt: string;
  items: ItemResult[];
  exitCode: number;
}

export { plainUrl };

export function buildResult(args: { gatewayVersion: string; asUrl: string; startedAt: Date; finishedAt: Date; items: ItemResult[]; exitCode: number }): ResultFileContent {
  return {
    format: 'suveren-verify-install',
    formatVersion: 1,
    gatewayVersion: clean(args.gatewayVersion),
    asUrl: plainUrl(args.asUrl),
    startedAt: args.startedAt.toISOString(),
    finishedAt: args.finishedAt.toISOString(),
    items: args.items.map((i) => ({ id: i.id, status: i.status, text: i.text })),
    exitCode: args.exitCode,
  };
}

/** `verify-2026-12-17T10-20-30Z.json`: UTC, no colons (Windows). */
export function resultFileName(at: Date): string {
  return `verify-${at.toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-')}.json`;
}

/** Writes the file (owner only) and returns its path. A second run in the same second gets a number. Throws when it cannot be written. */
export function writeResultFile(dataDir: string, content: ResultFileContent, at: Date): string {
  const dir = join(dataDir, 'verify-install');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = resultFileName(at).replace(/\.json$/, '');
  for (let n = 1; ; n++) {
    const path = join(dir, n === 1 ? `${base}.json` : `${base}-${n}.json`);
    try {
      writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 50) throw e;
    }
  }
}
