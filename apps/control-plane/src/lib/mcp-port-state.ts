/**
 * Whether another program holds the MCP server's port (re-check R1 F3, review M1/M2), for the page.
 *
 * Two sources, one state:
 *  - the supervisor (bundle/server.js), which knows it for sure (the MCP server exited with code 78, also when only [::1]
 *    is held), tells this process over the IPC channel (lib/mcp-port-held.mjs);
 *  - without a supervisor (a test stack), the program on the port answers but cannot prove it is the MCP server
 *    (lib/internal-auth.ts InternalPeerUnproven): routes/mcp.ts records that.
 * A successful answer of the real MCP server clears it.
 *
 * Read by the unauthenticated GET /health (`mcpPortHeld`, only the state and the port number) so the sign-in screen can
 * say why signing in cannot finish, and by GET /mcp/health.
 */
import { MCP_PORT_STATE_QUERY, portStateFrom } from '../../../../bundle/lib/mcp-port-held.mjs';

let heldPort: number | null = null;
/** True once a supervisor is listened to: then only its word sets "held" (it knows; a guess could contradict it). */
let supervised = false;

export function mcpPortHeldBy(): number | null {
  return heldPort;
}

export function setMcpPortHeld(port: number | null): void {
  heldPort = port;
}

/**
 * Without a supervisor only: a program on the port that cannot prove it is the MCP server means the port is held. With
 * one, its word stands: a guess from an older failed call (the 60 s start-up loop) could otherwise mark the port held
 * again just after the supervisor said it is free, and the banner would stay wrongly (review of d69653e4, low 1).
 */
export function inferPortHeld(port: number | null): void {
  if (!supervised && port !== null) heldPort = port;
}

/** The additive /health field: absent while the port is ours, so every other answer stays exactly as before. */
export function mcpPortHealth(): { mcpPortHeld?: { state: 'other_program'; port: number } } {
  return heldPort === null ? {} : { mcpPortHeld: { state: 'other_program', port: heldPort } };
}

/** Listen to the supervisor's messages about the port and ask for the current state. False without a supervisor. */
export function listenForPortState(proc: NodeJS.Process = process): boolean {
  if (!proc.channel || typeof proc.send !== 'function') return false;
  supervised = true;
  proc.on('message', (m: unknown) => {
    const st = portStateFrom(m);
    if (st) setMcpPortHeld(st.held ? st.port : null);
  });
  try { proc.send({ type: MCP_PORT_STATE_QUERY }); } catch { /* the supervisor is gone: supervisor-watch stops this process */ }
  return true;
}
