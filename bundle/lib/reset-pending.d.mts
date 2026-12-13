export const RESET_MARKER: string;
export const SETTINGS_FILE: string;
export function writeResetMarker(dataDir: string, now?: () => Date): void;
export function applyPendingReset(
  dataDir: string,
  opts?: { rename?: (from: string, to: string) => void; now?: () => Date; log?: (m: string) => void },
): { moved: true; to: string } | { moved: false } | { failed: string };
export function keepSettingsAfterMove(
  movedDir: string,
  dataDir: string,
  opts?: { copy?: (from: string, to: string, mode?: number) => void },
): boolean;
