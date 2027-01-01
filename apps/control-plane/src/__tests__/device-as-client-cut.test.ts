/** An answer cut off half-way (the computer fell asleep, the network went) is an outage: tried again, told as "reconnecting". */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DeviceAsClient, AsUnreachableError } from '../lib/device-as-client';

let server: http.Server | undefined;
afterEach(() => { server?.closeAllConnections(); server?.close(); });
async function clientOf(answer: (res: http.ServerResponse) => void): Promise<DeviceAsClient> {
  server = http.createServer((_q, res) => answer(res));
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  return new DeviceAsClient({ asUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, pinning: () => ({ enforce: false }) });
}

describe('DeviceAsClient', () => {
  it('the connection ends in the middle of the body: unreachable, not an answer that does not read', async () => {
    const c = await clientOf(res => { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' }); res.write('{"token":"ab'); setTimeout(() => res.destroy(), 20); });
    await expect(c.call('POST', '/api/devices/session', { body: {} })).rejects.toBeInstanceOf(AsUnreachableError);
  });

  it('a whole answer that is not JSON, or an empty one, still reads as no body', async () => {
    const c = await clientOf(res => { res.writeHead(403); res.end('<html>'); });
    expect(await c.call('GET', '/x')).toEqual({ status: 403, body: null });
  });
});
