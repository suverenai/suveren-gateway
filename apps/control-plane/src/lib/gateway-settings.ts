/**
 * Local gateway preferences — `~/.suveren/settings.json`.
 *
 * Deliberately tiny and unencrypted: these are display preferences, not
 * credentials. Nothing here may ever hold a secret; the vault exists for that.
 *
 * Reads are forgiving (a missing or corrupt file yields defaults, because a
 * malformed preferences file must never stop the gateway serving); writes are
 * strict (unknown keys are dropped rather than persisted).
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { checkDataFormat, isDataFileFormatError } from '../../../../bundle/lib/data-format.mjs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export interface GatewaySettings {
  /** Native OS notification when something is waiting for review. */
  desktopNotifications: boolean;
  /**
   * An approval waiting for this person slides in by itself (UI: the approval
   * panel). One operator per vault, so this IS the per-user setting. Stored
   * here — never in the browser — so every browser and device shows the same.
   */
  openApprovalsAutomatically: boolean;
}

export const DEFAULT_SETTINGS: GatewaySettings = {
  desktopNotifications: true,
  openApprovalsAutomatically: true,
};

function settingsPath(dataDir?: string): string {
  const dir = dataDir ?? process.env.SUVEREN_DATA_DIR ?? join(homedir(), '.suveren');
  return join(dir, 'settings.json');
}

export function readSettings(dataDir?: string): GatewaySettings {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dataDir), 'utf8')) as Record<string, unknown>;
    checkDataFormat(settingsPath(dataDir), raw);
    return {
      desktopNotifications:
        typeof raw.desktopNotifications === 'boolean'
          ? raw.desktopNotifications
          : DEFAULT_SETTINGS.desktopNotifications,
      openApprovalsAutomatically:
        typeof raw.openApprovalsAutomatically === 'boolean'
          ? raw.openApprovalsAutomatically
          : DEFAULT_SETTINGS.openApprovalsAutomatically,
    };
  } catch (err) {
    // A newer gateway's file is refused (the next write would replace it with this version's two settings).
    if (isDataFileFormatError(err)) throw err;
    // Missing, unreadable, or malformed — defaults, silently. A preferences
    // file is not worth failing a startup over.
    return { ...DEFAULT_SETTINGS };
  }
}

/** Merge a partial update over the current values. Unknown keys are ignored. */
export function writeSettings(patch: Partial<GatewaySettings>, dataDir?: string): GatewaySettings {
  const next: GatewaySettings = {
    ...readSettings(dataDir),
    ...(typeof patch.desktopNotifications === 'boolean'
      ? { desktopNotifications: patch.desktopNotifications }
      : {}),
    ...(typeof patch.openApprovalsAutomatically === 'boolean'
      ? { openApprovalsAutomatically: patch.openApprovalsAutomatically }
      : {}),
  };
  const path = settingsPath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, ...next }, null, 2) + '\n', 'utf8');
  return next;
}
