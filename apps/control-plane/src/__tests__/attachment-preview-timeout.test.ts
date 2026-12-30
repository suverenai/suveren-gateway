/**
 * The approval card's attachment preview waits as long as the MCP server may take to read the file.
 *
 * The MCP server gives a connector up to DOCUMENT_READ_TIMEOUT_MS (60 s) to hand over one document: an
 * 18 MB file is about 24 MB of base64 over stdio, which takes seconds. The control plane's call for the
 * preview (getAttachmentPreview) used to give up after 12 s, so on a busy computer the card said
 * "MCP server unavailable: This operation was aborted" while the read was still allowed to run.
 * suveren-e2e files-connector "the largest case" failed this way on CI (runs 49833686112, 52192148117).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SealedAttachmentRef } from '../lib/attachment-preview-types';
import express from 'express';
import { internalAuth, peerChallengeHandler, sealedBodyParser, PEER_CHALLENGE_PATH } from '../lib/internal-auth';

// Read from the MCP server's source (another app: outside this package's rootDir, so not imported).
const LIMITS_SRC = readFileSync(join(__dirname, '../../../mcp-server/src/lib/attachment-limits.ts'), 'utf-8');
const DOCUMENT_READ_TIMEOUT_MS = Number(/export const DOCUMENT_READ_TIMEOUT_MS = ([\d_]+);/.exec(LIMITS_SRC)?.[1].replace(/_/g, ''));

const SHA = 'a'.repeat(64);
const REF: SealedAttachmentRef = { connector: 'files', kind: 'file', id: 'doc-1', sha256: SHA };

// The MCP stand-in answers after 13 s, one second past the old limit. Real timers, a real HTTP server.
// It is started, and the URL set, before mcp-bridge is first imported: mcp-bridge reads the URL once, at import.
const ANSWER_AFTER_MS = 13_000;
const SECRET = 'attachment-preview-secret';
let srv: Server;
let bridge: typeof import('../lib/mcp-bridge');

beforeAll(async () => {
  // Speaks the signed calls as bin/http.ts does (lib/internal-auth.ts): the bridge refuses an unsigned answer.
  const app = express();
  app.use(sealedBodyParser, internalAuth(() => SECRET, 'mcp'));
  app.post(PEER_CHALLENGE_PATH, peerChallengeHandler(() => SECRET));
  app.use((_req, res) => {
    setTimeout(() => {
      res.json({ status: 'ok', filename: 'largest.pdf', contentType: 'application/pdf', contentBase64: 'AA==', sha256: SHA, bytes: 1 });
    }, ANSWER_AFTER_MS);
  });
  srv = createServer(app);
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  process.env.SUVEREN_MCP_INTERNAL_URL = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  bridge = await import('../lib/mcp-bridge');
  bridge.setInternalSecret(SECRET);
  expect(bridge.MCP_BASE).toBe(process.env.SUVEREN_MCP_INTERNAL_URL);
});

afterAll(() => {
  delete process.env.SUVEREN_MCP_INTERNAL_URL;
  srv.closeAllConnections();
  srv.close();
});

describe('getAttachmentPreview', () => {
  it('waits longer than the MCP server may take to read one document', () => {
    expect(DOCUMENT_READ_TIMEOUT_MS, 'DOCUMENT_READ_TIMEOUT_MS found in attachment-limits.ts').toBeGreaterThan(0);
    expect(bridge.ATTACHMENT_PREVIEW_TIMEOUT_MS).toBeGreaterThan(DOCUMENT_READ_TIMEOUT_MS);
  });

  it('returns the preview when the MCP server answers after 13 s', { timeout: 30_000 }, async () => {
    const result = await bridge.getAttachmentPreview(REF);
    expect(result.status).toBe('ok');
  });
});
