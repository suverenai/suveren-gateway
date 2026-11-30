/** GET /internal/give-way: how this computer gives a mandate, for the button the AI names on the Sign step (approved copy A4). */
import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { createInternalDeviceRouter } from '../routes/internal-device';

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

type ChainState = 'none' | 'present' | 'unreadable';

async function ask(chain: ChainState, giveWay: (() => Promise<{ touch: boolean; phone: boolean }>) | undefined, secret: string | null = 's3cret') {
  const app = express();
  const store = { state: () => chain } as never;
  app.use('/internal', createInternalDeviceRouter(() => 's3cret', store, {} as never, undefined, undefined, giveWay));
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server!.once('listening', r));
  const { port } = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${port}/internal/give-way`, { headers: secret ? { 'X-Internal-Secret': secret } : {} });
  return { status: res.status, body: await res.json() };
}

describe('GET /internal/give-way', () => {
  it('no device chain: says so (the page shows the old "Sign mandate")', async () => {
    expect(await ask('none', async () => ({ touch: true, phone: true }))).toEqual({ status: 200, body: { chain: false } });
  });
  it('a chain: Touch ID here and/or a phone, as the give page decides it', async () => {
    expect(await ask('present', async () => ({ touch: true, phone: false }))).toEqual({ status: 200, body: { chain: true, touch: true, phone: false, password: false } });
    expect(await ask('present', async () => ({ touch: false, phone: false }))).toEqual({ status: 200, body: { chain: true, touch: false, phone: false, password: false } });
    // a computer without Touch ID gives with its password check key (the unlock password typed on the page)
    expect(await ask('present', async () => ({ touch: false, phone: false, password: true }))).toEqual({ status: 200, body: { chain: true, touch: false, phone: false, password: true } });
  });
  it('cannot be known now (not signed in, unreachable, unreadable chain): 503, never a guess', async () => {
    expect((await ask('present', async () => { throw new Error('not_signed_in'); })).status).toBe(503);
    expect((await ask('unreadable', async () => ({ touch: true, phone: true }))).status).toBe(503);
    expect((await ask('present', undefined)).status).toBe(503);
  });
  it('is refused without the internal secret', async () => {
    expect((await ask('present', async () => ({ touch: true, phone: true }), null)).status).toBe(401);
    expect((await ask('present', async () => ({ touch: true, phone: true }), 'wrong')).status).toBe(401);
  });
});
