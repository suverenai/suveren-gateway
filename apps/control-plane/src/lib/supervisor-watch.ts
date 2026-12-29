/**
 * Stop when the supervisor is gone (security re-check R1, F2).
 *
 * The installed gateway runs both halves under one supervisor (bundle/server.js). When a half dies, the supervisor
 * stops the other one. But nothing stopped the halves when the supervisor itself died: after `kill -9` of the
 * supervisor both kept serving with no parent, and a later crash of the MCP server left the control plane open alone.
 *
 * The supervisor gives each half an IPC channel (stdio fd 4). The operating system closes it when the supervisor
 * dies, on every platform, and Node reports that as `disconnect`. On that event this half stops the way a SIGTERM
 * stops it (its own handlers run: connectors are shut down), and exits after a few seconds at the latest.
 *
 * A half started without a supervisor (test stacks, plain `tsx`) has no channel: nothing to watch. Under `tsx --watch`
 * (the dev scripts) tsx holds the channel, so a half also stops when tsx is killed.
 *
 * Kept identical in apps/control-plane/src/lib and apps/mcp-server/src/lib.
 */
const HARD_EXIT_MS = 10_000;

export function watchSupervisor(label: string, proc: NodeJS.Process = process): boolean {
  if (!proc.channel || typeof proc.send !== 'function') return false;
  // The channel must not keep this process alive by itself (a clean shutdown ends the event loop).
  proc.channel.unref();
  proc.once('disconnect', () => {
    console.error(`${label} The process that started this one is gone; stopping.`);
    setTimeout(() => proc.exit(1), HARD_EXIT_MS).unref();
    if (proc.listenerCount('SIGTERM') > 0) proc.emit('SIGTERM', 'SIGTERM');
    else proc.exit(0);
  });
  return true;
}
