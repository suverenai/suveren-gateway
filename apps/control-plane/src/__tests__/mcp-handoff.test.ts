/** The sign-in handoff to the MCP server: retried on a closed connection, never reported as success when it failed. */
import { describe, it, expect } from 'vitest';
import { handOffToMcp } from '../lib/mcp-handoff';

const closed = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
const noSleep = async () => {};

describe('handOffToMcp', () => {
  it('succeeds first time without retrying', async () => {
    let calls = 0;
    expect(await handOffToMcp(async () => { calls += 1; }, 'c', 'k', { sleep: noSleep })).toEqual({ ok: true });
    expect(calls).toBe(1);
  });

  it('retries a closed connection and reports success once the MCP server has the session', async () => {
    const seen: Array<[string, string | undefined]> = [];
    const r = await handOffToMcp(async (c, k) => { seen.push([c, k]); if (seen.length < 3) throw closed(); }, 'cookie', 'key', { sleep: noSleep });
    expect(r).toEqual({ ok: true });
    expect(seen).toEqual([['cookie', 'key'], ['cookie', 'key'], ['cookie', 'key']]);
  });

  it('reports failure (never success) when the connection keeps failing, after a bounded number of tries', async () => {
    let calls = 0;
    const r = await handOffToMcp(async () => { calls += 1; throw closed(); }, 'c', 'k', { delaysMs: [1, 1], sleep: noSleep });
    expect(r.ok).toBe(false);
    expect(calls).toBe(3);
  });

  it('does not retry an answer from the MCP server (refused)', async () => {
    let calls = 0;
    const r = await handOffToMcp(async () => { calls += 1; throw new Error('MCP configure failed: unauthorized'); }, 'c', 'k', { sleep: noSleep });
    expect(r.ok).toBe(false);
    expect(calls).toBe(1);
  });
});
