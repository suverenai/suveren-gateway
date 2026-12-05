export const RESET_MARKER: string;
export function writeResetMarker(dataDir: string, now?: () => Date): void;
export function applyPendingReset(
  dataDir: string,
  opts?: { rename?: (from: string, to: string) => void; now?: () => Date; log?: (m: string) => void },
): { moved: true; to: string } | { moved: false } | { failed: string };
