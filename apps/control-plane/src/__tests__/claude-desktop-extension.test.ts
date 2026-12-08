/**
 * "Suveren for Claude Desktop" (.mcpb): the file the gateway page hands out.
 * Reads the real zip back (entries, sizes, CRCs) and checks the manifest
 * against what Claude Desktop needs. The schema itself was checked by hand
 * with the official `mcpb validate` (@anthropic-ai/mcpb 2.1.2) on 2026-12-08;
 * bundle-smoke checks that the release bundle carries the program and that
 * it reaches the started gateway.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildExtension, crc32, extensionManifest, findBridge, zipStored } from '../lib/claude-desktop-extension';

function readZip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBeGreaterThan(0);
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    expect(buf.readUInt32LE(local)).toBe(0x04034b50);
    const localNameLen = buf.readUInt16LE(local + 26);
    const data = buf.subarray(local + 30 + localNameLen, local + 30 + localNameLen + size);
    expect(crc32(data)).toBe(crc);
    out.set(name, data);
    p += 46 + nameLen;
  }
  return out;
}

describe('crc32', () => {
  it('matches the standard check value', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });
});

describe('extensionManifest', () => {
  it('points at this gateway on this computer', () => {
    const m = extensionManifest({ mcpPort: 3430, version: '0.53.0', tokenRequired: false }) as any;
    expect(m.manifest_version).toBe('0.3');
    expect(m.version).toBe('0.53.0');
    expect(m.server.type).toBe('node');
    expect(m.server.entry_point).toBe('server/stdio-bridge.mjs');
    expect(m.server.mcp_config.command).toBe('node');
    expect(m.server.mcp_config.args).toEqual(['${__dirname}/server/stdio-bridge.mjs']);
    expect(m.server.mcp_config.env).toEqual({ SUVEREN_MCP_URL: 'http://127.0.0.1:3430/mcp' });
    expect(m.user_config).toBeUndefined();
  });

  it('asks for the token at install time and never carries it', () => {
    const m = extensionManifest({ mcpPort: 7430, version: '0.53.0', tokenRequired: true }) as any;
    expect(m.server.mcp_config.env.SUVEREN_MCP_TOKEN).toBe('${user_config.gateway_token}');
    expect(m.user_config.gateway_token).toMatchObject({ type: 'string', sensitive: true, required: true });
  });

  it('uses a semver version even on a dev build', () => {
    expect((extensionManifest({ mcpPort: 3431, version: 'dev', tokenRequired: false }) as any).version).toBe('0.0.0');
  });
});

describe('buildExtension', () => {
  it('is a valid zip with the manifest and the program', () => {
    const dir = mkdtempSync(join(tmpdir(), 'suveren-mcpb-'));
    try {
      const bridge = join(dir, 'stdio-bridge.mjs');
      writeFileSync(bridge, 'console.log("bridge")\n');
      const files = readZip(buildExtension({ mcpPort: 3430, version: '1.2.3', tokenRequired: true }, bridge));
      expect([...files.keys()]).toEqual(['manifest.json', 'server/stdio-bridge.mjs']);
      expect(files.get('server/stdio-bridge.mjs')!.toString()).toBe('console.log("bridge")\n');
      const manifest = JSON.parse(files.get('manifest.json')!.toString());
      expect(manifest.server.mcp_config.env.SUVEREN_MCP_URL).toBe('http://127.0.0.1:3430/mcp');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives the same bytes for the same input', () => {
    const a = zipStored([{ name: 'a.txt', data: Buffer.from('x') }]);
    const b = zipStored([{ name: 'a.txt', data: Buffer.from('x') }]);
    expect(a.equals(b)).toBe(true);
  });
});

describe('findBridge', () => {
  it('returns the first file that exists, or null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'suveren-bridge-'));
    try {
      const real = join(dir, 'b.mjs');
      writeFileSync(real, '');
      expect(findBridge([join(dir, 'missing.mjs'), real])).toBe(real);
      expect(findBridge([join(dir, 'missing.mjs')])).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
