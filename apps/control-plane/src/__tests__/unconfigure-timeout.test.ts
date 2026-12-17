/** unconfigureSession must give up on an MCP server that accepts the call and never answers. */
import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';

describe('unconfigureSession', () => {
  it('rejects within about 5 s when the MCP server never answers', { timeout: 15_000 }, async () => {
    const srv = createServer(() => { /* never answers */ });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    process.env.SUVEREN_MCP_INTERNAL_URL = `http://127.0.0.1:${port}`;
    try {
      const { unconfigureSession } = await import('../lib/mcp-bridge');
      const t0 = Date.now();
      await expect(unconfigureSession('locked')).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(8_000);
    } finally {
      delete process.env.SUVEREN_MCP_INTERNAL_URL;
      srv.closeAllConnections();
      srv.close();
    }
  });
});
