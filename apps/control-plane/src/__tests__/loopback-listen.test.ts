/**
 * A7-1: the gateway holds both loopback addresses, and does not start when another program holds the other one.
 * The real-process check (CLI, server.js, a second OS user on Linux) is scripts/loopback-squat-smoke.mjs in bundle-smoke.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { holdOtherLoopback, LoopbackTaken, mainListenHost, otherLoopback, requestLocalAddress } from '../lib/loopback-listen';

const open: Server[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined))))); });

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host, ...(host === '::1' ? { ipv6Only: true } : {}) }, () => resolve());
  });
}

async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port;
  await new Promise((r) => s.close(r));
  return port;
}

const hasIpv6 = await new Promise<boolean>((resolve) => {
  const s = createNetServer();
  s.once('error', () => resolve(false));
  s.listen({ port: 0, host: '::1', ipv6Only: true }, () => s.close(() => resolve(true)));
});

describe('otherLoopback', () => {
  it('pairs the two loopback addresses and nothing else', () => {
    expect(otherLoopback('127.0.0.1')).toBe('::1');
    expect(otherLoopback('localhost')).toBe('::1');
    expect(otherLoopback('::1')).toBe('127.0.0.1');
    expect(otherLoopback('[::1]')).toBe('127.0.0.1');
    expect(otherLoopback('0.0.0.0')).toBeNull();
    expect(otherLoopback('192.168.1.5')).toBeNull();
  });
});

describe('the two copies and the bind name', () => {
  it('the MCP server has the same file', () => {
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    expect(read('../../../mcp-server/src/lib/loopback-listen.ts')).toBe(read('../lib/loopback-listen.ts'));
  });
  it('localhost is bound as 127.0.0.1 (Node would pick [::1], the held companion)', () => {
    expect(mainListenHost('localhost')).toBe('127.0.0.1');
    expect(mainListenHost('127.0.0.1')).toBe('127.0.0.1');
    expect(mainListenHost('0.0.0.0')).toBe('0.0.0.0');
  });
});

describe.skipIf(!hasIpv6)('holdOtherLoopback', () => {
  it('a request on the held [::1] counts as 127.0.0.1 for Connect; one on a plain [::1] listener does not', async () => {
    const port = await freePort();
    const seen: Array<string | undefined> = [];
    const held = await holdOtherLoopback((q, s) => { seen.push(requestLocalAddress(q)); s.end(); }, port, '127.0.0.1');
    open.push(held!);
    await fetch(`http://[::1]:${port}/`);
    const plain = createServer((q, s) => { seen.push(requestLocalAddress(q)); s.end(); });
    open.push(plain);
    const p2 = await freePort();
    await listen(plain, p2, '::1');
    await fetch(`http://[::1]:${p2}/`);
    expect(seen).toEqual(['127.0.0.1', '::1']);
  });

  it('refuses when another program listens on [::1] with the page port', async () => {
    const port = await freePort();
    const squatter = createServer((_q, s) => s.end('NOT THE GATEWAY'));
    open.push(squatter);
    await listen(squatter, port, '::1');
    await expect(holdOtherLoopback((_q, s) => s.end('gateway'), port, '127.0.0.1')).rejects.toBeInstanceOf(LoopbackTaken);
  });

  it('holds [::1]: the gateway answers there and nobody else can listen there', async () => {
    const port = await freePort();
    const held = await holdOtherLoopback((_q, s) => s.end('gateway'), port, '127.0.0.1');
    expect(held).not.toBeNull();
    open.push(held!);
    expect(await (await fetch(`http://[::1]:${port}/`)).text()).toBe('gateway');
    const late = createServer();
    await expect(listen(late, port, '::1')).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it('holds nothing for a bind that is not loopback (the Docker image binds 0.0.0.0)', async () => {
    expect(await holdOtherLoopback((_q, s) => s.end(), await freePort(), '0.0.0.0')).toBeNull();
  });
});
