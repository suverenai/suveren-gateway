/**
 * How the person unlocks the gateway, in the words every notice uses (approved copy 2026-11-30, term `[unlock]`).
 *
 * Chosen by the OS the gateway runs on: Touch ID exists only on a Mac. Windows Hello is not offered (off until S1).
 * One place for the AI's notices (mcp-server), the desktop notifications (control plane) and the CLI (bundle/bin), so
 * they never disagree. Only for gateways with device keys on; an API-key gateway keeps its own texts.
 *
 * Plain ESM with a .d.mts, like the other bundle/lib modules: the CLI runs it as is, the TypeScript apps bundle it.
 */

/** `[unlock]`: "your unlock password, or Touch ID if you turned it on" on macOS; "your unlock password" elsewhere. */
export function unlockWith(platform = process.platform) {
  return platform === 'darwin' ? 'your unlock password, or Touch ID if you turned it on' : 'your unlock password';
}
