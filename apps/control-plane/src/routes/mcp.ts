/**
 * MCP routes — proxy integration management to the MCP server.
 */

import { Router, type Request, type Response } from 'express';
import {
  getIntegrations,
  activateIntegration,
  getManifests,
  removeIntegration,
  getMcpHealth,
  MCP_BASE,
  getAgentContact,
} from '../lib/mcp-bridge';
import { eventBus } from '../lib/event-bus';
import { mcpPublicPort } from '../lib/mcp-public-port';
import { buildExtension, findBridge, EXTENSION_FILENAME } from '../lib/claude-desktop-extension';
import { InternalPeerUnproven } from '../lib/internal-auth';
import { inferPortHeld, mcpPortHeldBy, setMcpPortHeld } from '../lib/mcp-port-state';

/**
 * The manifests answer as the MCP server gave it. `policyFileNotice` (additive) is the MCP server's own statement that IT's policy
 * file did not count and held a connector key it did not use. The control plane never reads the policy for this: the page shows
 * what the MCP server, which loads the connectors, actually did. A notice that is not of the expected shape is dropped; when the
 * MCP server's answer is unavailable the route answers 502 and there is no notice.
 */
export function withPolicyFileNotice(data: unknown): unknown {
  if (typeof data !== 'object' || data === null || !('policyFileNotice' in data)) return data;
  const { policyFileNotice: n, ...rest } = data as Record<string, unknown>;
  const ok = typeof n === 'object' && n !== null
    && typeof (n as { reason?: unknown }).reason === 'string'
    && typeof (n as { path?: unknown }).path === 'string'
    && Array.isArray((n as { ignoredKeys?: unknown }).ignoredKeys) && (n as { ignoredKeys: unknown[] }).ignoredKeys.every((k) => typeof k === 'string');
  return ok ? data : rest;
}

export function createMCPRouter(opts: { version?: () => string; bridgePath?: () => string | null } = {}): Router {
  const router = Router();

  /**
   * GET /mcp/claude-desktop-extension — "Suveren for Claude Desktop", the
   * .mcpb file built for this gateway's MCP port (lib/claude-desktop-extension.ts).
   */
  router.get('/claude-desktop-extension', (_req: Request, res: Response) => {
    const port = mcpPublicPort();
    const bridge = (opts.bridgePath ?? findBridge)();
    if (port === null || bridge === null) {
      res.status(503).json({ error: port === null ? 'The MCP port is not known.' : 'This gateway build has no Claude Desktop extension.' });
      return;
    }
    const file = buildExtension({
      mcpPort: port,
      version: opts.version?.() ?? '0.0.0',
      tokenRequired: Boolean(process.env.SUVEREN_MCP_TOKEN?.trim()),
    }, bridge);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${EXTENSION_FILENAME}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(file);
  });

  router.get('/health', async (_req: Request, res: Response) => {
    try {
      const data = await getMcpHealth();
      setMcpPortHeld(null); // the real MCP server answered: the port is ours
      res.json(data);
    } catch (err) {
      // Another program answers on the MCP port (lib/internal-auth.ts: its answer carries no proof), or the supervisor
      // said so (lib/mcp-port-state.ts; also when only [::1] is held and nothing answers here): the page says so.
      if (err instanceof InternalPeerUnproven) inferPortHeld(Number(new URL(MCP_BASE).port) || null);
      const held = mcpPortHeldBy();
      if (held !== null) {
        res.status(502).json({ error: 'MCP server unreachable', code: 'mcp_port_other_program', port: held });
        return;
      }
      res.status(502).json({ error: 'MCP server unreachable' });
    }
  });

  router.get('/agent-contact', async (_req: Request, res: Response) => {
    try {
      res.json(await getAgentContact());
    } catch {
      res.status(502).json({ error: 'MCP server unreachable' });
    }
  });

  router.get('/integrations', async (_req: Request, res: Response) => {
    try {
      const data = await getIntegrations();
      res.json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to fetch integrations' });
    }
  });

  // There is deliberately no POST /integrations. It used to forward any
  // {command, args} from the request to the MCP server, which spawned it: an
  // API key was enough to run an arbitrary program on this machine (security
  // review 2026-11, finding A4). Nothing called it — the UI and every harness
  // start a connector with POST /integrations/:id/activate, which takes the
  // command from the shipped manifest and nothing from the request.
  router.post('/integrations', (_req: Request, res: Response) => {
    res.status(405).json({
      error: 'Connectors are started from their manifest: POST /mcp/integrations/<id>/activate',
    });
  });

  /**
   * GET /mcp/integrations/manifests — return all integration manifests for UI rendering.
   */
  router.get('/integrations/manifests', async (_req: Request, res: Response) => {
    try {
      const data = await getManifests();
      res.json(withPolicyFileNotice(data));
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to fetch manifests' });
    }
  });

  /**
   * POST /mcp/integrations/:id/activate — activate an integration from its manifest.
   */
  router.post('/integrations/:id/activate', async (req: Request, res: Response) => {
    try {
      // Fetch manifests to find the one requested
      const manifestsData = await getManifests() as { manifests: Array<{ id: string; name: string; mcp: { command: string; args: string[] }; credentials: { envMapping: Record<string, string> }; profile: string; toolGating?: unknown }> };
      const manifest = manifestsData.manifests.find((m: { id: string }) => m.id === req.params.id);
      if (!manifest) {
        res.status(404).json({ error: `No manifest found for integration "${req.params.id}"` });
        return;
      }
      const data = await activateIntegration(manifest as Parameters<typeof activateIntegration>[0]);
      eventBus.emit('integration-changed');
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to activate integration' });
    }
  });

  router.delete('/integrations/:id', async (req: Request, res: Response) => {
    try {
      const data = await removeIntegration(req.params.id as string);
      eventBus.emit('integration-changed');
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to remove integration' });
    }
  });

  return router;
}
