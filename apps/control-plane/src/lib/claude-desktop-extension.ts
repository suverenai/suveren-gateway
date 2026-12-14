/**
 * "Suveren for Claude Desktop": a Claude Desktop extension (.mcpb) built for
 * THIS gateway, so the person double-clicks one file instead of editing
 * Claude Desktop's settings file.
 *
 * An .mcpb is a zip with a manifest.json and the program Claude Desktop runs
 * (spec: github.com/modelcontextprotocol/mcpb, MANIFEST.md, manifest 0.3).
 * The program is the gateway's own go-between, apps/mcp-server/bin/stdio-bridge.ts,
 * built into one file at release time; Claude Desktop runs it with its own
 * Node.js. The manifest carries this gateway's MCP address (loopback only)
 * and, when the gateway requires a token, asks for it at install time —
 * the token itself is never written into the file.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXTENSION_FILENAME = 'suveren-for-claude-desktop.mcpb';
const BRIDGE_NAME = 'stdio-bridge.mjs';

/** Where the built go-between lives: in the release bundle, or in a source checkout after `pnpm build`. */
export function bridgeCandidates(here = dirname(fileURLToPath(import.meta.url))): string[] {
  return [
    // bundle/dist/dist/control-plane/index.js → bundle/dist/dist/mcp-server/claude-desktop/
    join(here, '..', 'mcp-server', 'claude-desktop', BRIDGE_NAME),
    // apps/control-plane/src/lib/ (tsx) → apps/mcp-server/dist/claude-desktop/
    join(here, '..', '..', '..', 'mcp-server', 'dist', 'claude-desktop', BRIDGE_NAME),
    // apps/control-plane/dist/ (tsup) → apps/mcp-server/dist/claude-desktop/
    join(here, '..', '..', 'mcp-server', 'dist', 'claude-desktop', BRIDGE_NAME),
  ];
}

export function findBridge(candidates = bridgeCandidates()): string | null {
  return candidates.find((p) => existsSync(p)) ?? null;
}

export interface ExtensionOptions {
  mcpPort: number;
  version: string;
  tokenRequired: boolean;
}

export function extensionManifest({ mcpPort, version, tokenRequired }: ExtensionOptions): Record<string, unknown> {
  // 127.0.0.1, not localhost: the gateway binds 127.0.0.1 only, and localhost
  // may resolve to ::1, where another program could listen (review 2026-12-08).
  const env: Record<string, string> = { SUVEREN_MCP_URL: `http://127.0.0.1:${mcpPort}/mcp` };
  if (tokenRequired) env.SUVEREN_MCP_TOKEN = '${user_config.gateway_token}';
  return {
    manifest_version: '0.3',
    name: 'suveren',
    display_name: 'Suveren',
    // Manifest versions must be semver; a dev build reports "dev".
    version: /^\d+\.\d+\.\d+/.test(version) ? version : '0.0.0',
    // Approved wording (2026-12-08, option A).
    description: 'Lets Claude work for you within the limits you set in Suveren.',
    author: { name: 'Suveren', url: 'https://www.suveren.ai' },
    homepage: 'https://www.suveren.ai',
    license: 'Apache-2.0',
    server: {
      type: 'node',
      entry_point: `server/${BRIDGE_NAME}`,
      mcp_config: {
        command: 'node',
        args: [`\${__dirname}/server/${BRIDGE_NAME}`],
        env,
      },
    },
    ...(tokenRequired
      ? {
          user_config: {
            gateway_token: {
              type: 'string',
              title: 'Gateway token',
              description: 'The SUVEREN_MCP_TOKEN this gateway was started with.',
              sensitive: true,
              required: true,
            },
          },
        }
      : {}),
    compatibility: { platforms: ['darwin', 'win32', 'linux'], runtimes: { node: '>=18.0.0' } },
  };
}

// ── A minimal zip writer (stored entries, no compression) ─────────────────
// Two small files; a dependency for this is not worth it.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zipStored(files: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  // Fixed timestamp (1980-01-01): the same input gives the same file.
  const DOS_TIME = 0;
  const DOS_DATE = (0 << 9) | (1 << 5) | 1;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // made by
    central.writeUInt16LE(20, 6); // needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

export function buildExtension(opts: ExtensionOptions, bridgePath: string): Buffer {
  return zipStored([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(extensionManifest(opts), null, 2) + '\n') },
    { name: `server/${BRIDGE_NAME}`, data: readFileSync(bridgePath) },
  ]);
}
