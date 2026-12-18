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
  getAgentContact,
} from '../lib/mcp-bridge';
import { eventBus } from '../lib/event-bus';
import { readPolicy } from '../lib/policy';
import { mcpPublicPort } from '../lib/mcp-public-port';
import { buildExtension, findBridge, EXTENSION_FILENAME } from '../lib/claude-desktop-extension';

/**
 * Adds `policyFileNotice` to the manifests answer (additive; nothing else in the answer changes): present only when IT's
 * machine-wide policy file is not protected like IT's own AND held ConnectorsDir or ConnectorFingerprints, which the gateway
 * therefore did not use. `reason` is the reader's own text, shown on the connectors page for IT.
 */
export function withPolicyFileNotice(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) return data;
  let resolved: ReturnType<typeof readPolicy>;
  try { resolved = readPolicy(); } catch { return data; }
  if (!resolved.policyFileUntrusted || !resolved.policyFileIgnoredKeys?.length || !resolved.policyFileUntrustedPath) return data;
  return { ...data, policyFileNotice: { reason: resolved.policyFileUntrusted, ignoredKeys: resolved.policyFileIgnoredKeys, path: resolved.policyFileUntrustedPath } };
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
      res.json(data);
    } catch {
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
