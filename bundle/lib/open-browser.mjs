/**
 * How `suveren-gateway open` hands the gateway's address to the default browser (the Windows Start-menu shortcut and the
 * installer's "launch after install" run it too, through launcher.cmd's `open-ui`). Pure, so every platform's command can
 * be checked on any computer (apps/control-plane/src/__tests__/open-browser.test.ts).
 *
 * `fragment` is `#open=TOKEN` (a single-use opener) or ''. The opener never goes on a command line where another OS user
 * can read it (`ps` on macOS, /proc on Linux) and use it first:
 * - macOS: the address goes to AppleScript on stdin (`open location`), nothing on argv.
 * - Windows: a hand-off page in the owner-only data folder carries it; only the page's `file://` path is passed on
 *   (`handoff(target)`, lib/handoff.mjs). If no page can be written, the plain address, without the opener.
 * - Linux: on xdg-open's argv, as before (snap and Flatpak browsers cannot read a hidden folder; the first-start opener
 *   is short-lived).
 *
 * Returns { cmd, args, stdin?, options }.
 */
export function browserLaunch({ os, base, fragment, handoff }) {
  if (os === 'darwin' && fragment) {
    return {
      cmd: 'osascript', args: ['-'], stdin: `open location ${JSON.stringify(base + '/' + fragment)}\n`,
      options: { detached: true, stdio: ['pipe', 'ignore', 'ignore'] },
    };
  }
  const url = !fragment ? base : os === 'win32' ? (handoff(base + '/' + fragment) || base) : base + fragment;
  if (os === 'win32') {
    // `start ""` — the empty title is required before a quoted target.
    // Verbatim, or Node escapes those quotes into something cmd misreads.
    return {
      cmd: 'cmd.exe', args: ['/d', '/s', '/c', `start "" "${url}"`],
      options: { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true },
    };
  }
  return { cmd: os === 'darwin' ? 'open' : 'xdg-open', args: [url], options: { detached: true, stdio: 'ignore' } };
}
