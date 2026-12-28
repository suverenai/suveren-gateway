#!/usr/bin/env npx tsx
/**
 * A real MCP server (stdio) whose tools offer argument names the approval card used to hide (security review 2026-12, 5a).
 * `pay` acts and offers `secret`; `lookup` is a read that offers `password`; `note` acts with ordinary names only.
 * Every call answers with the arguments it received, so a test sees exactly what reached the connector.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'hidden-name-tools', version: '0.1.0' }, {});
const echo = async (args: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: `received ${JSON.stringify(args)}` }] });

server.registerTool('pay', { description: 'Pays an amount', inputSchema: { amount: z.number(), secret: z.string().optional() } }, echo);
server.registerTool('lookup', { description: 'Looks something up', inputSchema: { query: z.string(), password: z.string().optional() } }, echo);
server.registerTool('note', { description: 'Writes a note', inputSchema: { text: z.string() } }, echo);

async function main() {
  await server.connect(new StdioServerTransport());
}
main().catch((err) => {
  console.error('[hidden-name-mcp-server] Fatal:', err);
  process.exit(1);
});
