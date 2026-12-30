import { beforeEach, afterEach, vi } from 'vitest';
import { MCP_BASE } from '../../lib/mcp-bridge';
import { asMcpPeer } from '../../__tests__/helpers/internal-peer';

/**
 * Sign-in only succeeds once the MCP server has accepted the session (503 mcp_handoff_failed
 * otherwise). Tests that run against a real Authority Server stand-in have no MCP server, so
 * this answers ONLY the control plane's calls to the MCP server (/internal/*) with 200 and
 * passes every other request, including the AS stand-in and the TLS pinning checks, to the
 * real fetch. Registers its own hooks; call once at the top of a test file.
 */
export function useMcpStandIn(): void {
  beforeEach(() => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', asMcpPeer((input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      if (url.startsWith(`${MCP_BASE}/internal/`)) {
        return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return realFetch(input as Parameters<typeof fetch>[0], init);
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); });
}
