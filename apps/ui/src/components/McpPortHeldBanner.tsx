import { useEffect, useState } from 'react';

/**
 * Re-check R1 F3: another program on this computer holds the port the AI connects to, so the gateway's AI connection
 * (the MCP server) cannot start. Above every page, the sign-in and unlock screens included: while the port is held,
 * signing in cannot finish either, and the person must learn why there, not only on the Connectors page (review M1).
 *
 * Backend truth: driven only by `/health`'s `mcpPortHeld` (the supervisor's word, lib/mcp-port-state.ts in the control
 * plane): its state and the port number. Nothing from a gateway that does not report it. Looked at again every 10 s
 * while it shows (the gateway starts the connection by itself; the banner then goes), every 30 s otherwise.
 */
// approved 2026-12-30 (text round addendum 2, item R1a B)
export const MCP_PORT_HELD_BANNER = (port: number): string =>
  `Your AI cannot reach the gateway: another program on this computer uses its port (${port}). Close that program, or ask IT to give the gateway another port. The gateway then starts the connection by itself within a few minutes.`;

/** The port another program holds, from a `/health` answer, or null. */
export function mcpPortHeldFromHealth(body: unknown): number | null {
  const h = (body as { mcpPortHeld?: { state?: unknown; port?: unknown } } | null)?.mcpPortHeld;
  if (!h || h.state !== 'other_program' || typeof h.port !== 'number' || !Number.isInteger(h.port)) return null;
  return h.port;
}

export function useMcpPortHeld(): number | null {
  const [port, setPort] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      fetch('/health')
        .then((r) => r.json())
        .then((d: unknown) => {
          if (cancelled) return;
          const next = mcpPortHeldFromHealth(d);
          setPort(next);
          timer = setTimeout(check, next === null ? 30_000 : 10_000);
        })
        .catch(() => { if (!cancelled) timer = setTimeout(check, 30_000); });
    };
    check();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, []);
  return port;
}

export function McpPortHeldBanner() {
  const port = useMcpPortHeld();
  if (port === null) return null;
  return (
    <div className="alert alert-error mcp-port-held-banner" role="alert">
      <span>{MCP_PORT_HELD_BANNER(port)}</span>
    </div>
  );
}
