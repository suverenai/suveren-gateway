/**
 * No debugger on SIGUSR1, for a process that was started without `--disable-sigusr1`.
 *
 * On SIGUSR1 Node opens its debugger on 127.0.0.1:9229, and any program running as the same user may send that signal.
 * Whoever then connects runs code in the process. A listener of our own replaces Node's: with one in place the signal
 * opens nothing. `bundle/server.js` (the supervisor, which holds the internal secret) is started by the CLI, launchd,
 * systemd, Task Scheduler and Docker without the flag, so it loads this module first; the control plane and the MCP
 * server load it too, for a Node 22 older than 22.14, which does not know the flag (lib/child-node-flags.mjs).
 *
 * Imported for its effect, before every other module. Not covered: the moment before this module runs, and on Windows,
 * which has no SIGUSR1, a debugger attached through `process._debugProcess`.
 */
if (process.platform !== 'win32') process.on('SIGUSR1', () => {});
