export const MCP_PORT_HELD_EXIT: 78;
export const PORT_RETRY_MS: number[];
export const MCP_LISTENING_MSG: 'suveren:mcp-listening';
export const MCP_PORT_STATE_MSG: 'suveren:mcp-port-state';
export const MCP_PORT_STATE_QUERY: 'suveren:mcp-port-state?';
export function portHeldRetryMs(s: { code: number | null; stopping: boolean; controlPlaneAlive: boolean; mcpEverListened: boolean; retries: number }): number | null;
export function portStateFrom(m: unknown): { held: boolean; port: number } | null;
