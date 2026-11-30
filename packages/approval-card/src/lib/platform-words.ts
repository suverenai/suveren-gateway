/**
 * Which name the page gives this computer's own way to confirm: "Touch ID" (macOS) or "Windows Hello" (Windows). Chosen by the
 * platform the GATEWAY reports (`/auth/platform/status` and `/auth/platform/capabilities`: `platform`), never by the browser's user
 * agent: the page may be opened from another device, and only the gateway's computer shows the prompt.
 *
 * The text tables stay as they are; {@link onWindows} lays the Windows sentences over them at the moment a text is read (as
 * `liveTexts` does for the Authority Server's name), so a screen re-rendered after the platform is known shows the right words.
 *
 * Pure: no React, no network.
 */

export type HelperPlatform = 'macos' | 'windows';

let platform: HelperPlatform | null = null;

/** Say which platform the gateway runs on (anything but `macos` / `windows` leaves it as it is). Returns true when it changed. */
export function setHelperPlatform(p: unknown): boolean {
  const next = p === 'windows' || p === 'macos' ? p : null;
  if (!next || next === platform) return false;
  platform = next;
  return true;
}

export function helperPlatform(): HelperPlatform | null {
  return platform;
}

export function isWindowsHelper(): boolean {
  return platform === 'windows';
}

/** Tests only. */
export function resetHelperPlatform(): void {
  platform = null;
}

/**
 * A texts object whose entries named in `windows` read as those on a Windows gateway. Every other entry, and every entry on a Mac or
 * before the platform is known, is the base text.
 */
export function onWindows<T extends object>(base: T, windows: Partial<T>): T {
  return new Proxy(base, {
    get(target, key, receiver) {
      if (platform === 'windows' && Object.prototype.hasOwnProperty.call(windows, key)) return Reflect.get(windows, key);
      return Reflect.get(target, key, receiver);
    },
  });
}
