import { useEffect, useState } from 'react';

/**
 * The MCP address AI assistants connect to, from the control plane's
 * `/health` (`mcpPort`), always as 127.0.0.1. Null until it answers — the setup snippet is not
 * shown on a guess: the port is configurable (`config set mcp-port`, the
 * Windows installer's MCP_PORT), so the UI's own port says nothing about it.
 */
export function useMcpEndpoint(): string | null {
  const [endpoint, setEndpoint] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/health')
      .then(r => r.json())
      .then((data: { mcpPort?: number | null }) => {
        if (!cancelled && typeof data.mcpPort === 'number') {
          // 127.0.0.1, not localhost: the MCP server binds 127.0.0.1 only, and an
          // AI app resolving localhost to ::1 could reach another program listening
          // there on the same port (security review 2026-12-08).
          setEndpoint(`http://127.0.0.1:${data.mcpPort}`);
        }
      })
      .catch(() => { /* unreachable — keep the snippet hidden */ });
    return () => { cancelled = true; };
  }, []);

  return endpoint;
}
