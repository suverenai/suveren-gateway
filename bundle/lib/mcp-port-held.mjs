/**
 * Another program holds the MCP server's port (re-check R1 F3). Shared by bundle/server.js (the supervisor), the MCP
 * server and the control plane, so the three agree on the exit code and the messages.
 *
 * The MCP server exits with MCP_PORT_HELD_EXIT when it cannot take its port (127.0.0.1 or [::1]). The supervisor then
 * keeps the control plane open, tells it over the IPC channel (stdio fd 4, see lib/supervisor-watch.ts), and tries the
 * MCP server again later. Only the supervisor knows the reason for sure: with only [::1] held nothing answers on
 * 127.0.0.1, so the control plane alone would guess wrong (review M2).
 */
export const MCP_PORT_HELD_EXIT = 78;

/** Waits before each new try: 15 s, 30 s, 60 s, 2 min, then every 5 min. */
export const PORT_RETRY_MS = [15_000, 30_000, 60_000, 120_000, 300_000];

/** MCP server → supervisor: the server listens on its port. */
export const MCP_LISTENING_MSG = 'suveren:mcp-listening';
/** Supervisor → control plane: `{ type, held: boolean, port: number }`. */
export const MCP_PORT_STATE_MSG = 'suveren:mcp-port-state';
/** Control plane → supervisor: send the current state (a message sent before the control plane listened is lost). */
export const MCP_PORT_STATE_QUERY = 'suveren:mcp-port-state?';

/**
 * What the supervisor does when the MCP server exits: wait this many ms and try again, or null (stop both halves, as
 * for every other exit). Only before the MCP server ever listened: a server that ran and then ends with 78 is not
 * "the port is held at start" and must not keep the gateway half-alive.
 *
 * @param {{ code: number | null, stopping: boolean, controlPlaneAlive: boolean, mcpEverListened: boolean, retries: number }} s
 * @returns {number | null}
 */
export function portHeldRetryMs(s) {
  if (s.stopping || !s.controlPlaneAlive || s.mcpEverListened || s.code !== MCP_PORT_HELD_EXIT) return null;
  return PORT_RETRY_MS[Math.min(s.retries, PORT_RETRY_MS.length - 1)];
}

/** A supervisor message about the port, or null. @param {unknown} m @returns {{ held: boolean, port: number } | null} */
export function portStateFrom(m) {
  if (!m || typeof m !== 'object' || m.type !== MCP_PORT_STATE_MSG) return null;
  if (typeof m.held !== 'boolean' || !Number.isInteger(m.port) || m.port < 1 || m.port > 65_535) return null;
  return { held: m.held, port: m.port };
}
