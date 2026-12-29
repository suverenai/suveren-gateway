/**
 * Node flags for the gateway's own Node children (the control plane, the MCP server, and the server.js re-exec).
 *
 * `--disable-sigusr1`: on SIGUSR1 Node opens its debugger on 127.0.0.1:9229, and any program running as the same user
 * may send that signal. Whoever then connects runs code inside the process: in the control plane that is the unlocked
 * vault, in the MCP server every connector login. Node knows the flag from 22.14 (and 23.7); an older Node 22 starts
 * the children without it and says so once, as the connectors do (apps/mcp-server/src/lib/connector-runner.ts).
 */
export function childNodeFlags(log = (line) => console.error(line)) {
  if (process.allowedNodeEnvironmentFlags.has('--disable-sigusr1')) return ['--disable-sigusr1'];
  if (!childNodeFlags.warned) {
    childNodeFlags.warned = true;
    log(`[suveren-gateway] this Node (${process.version}) does not know --disable-sigusr1: the gateway's processes start with their debugger signal on. Update Node to 22.14 or newer.`);
  }
  return [];
}
