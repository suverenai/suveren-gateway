/**
 * B1 — the version check's state machine (`@hap/core/as-versions`), shared by the MCP server and the control plane.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { AsVersionsCheck, judgeAsCompat, compatNotServed, COMPAT_NOT_SERVED } from '@hap/core/as-versions';

afterEach(() => { vi.useRealTimers(); });

describe('judgeAsCompat', () => {
  it('needs ONE version in common; a missing or malformed list is incompatible, not a crash', () => {
    expect(judgeAsCompat({ supportedVersions: ['0.8', '0.7'] }, ['0.8', '0.7'])).toMatchObject({ compatible: true, common: ['0.8', '0.7'] });
    expect(judgeAsCompat({ supportedVersions: ['0.7'] }, ['0.8', '0.7'])).toMatchObject({ compatible: true, common: ['0.7'] });
    expect(judgeAsCompat({ supportedVersions: ['0.6'] }, ['0.8', '0.7'])).toMatchObject({ compatible: false, listed: true, supported: ['0.6'] });
    expect(judgeAsCompat({ protocolVersion: '0.6' }, ['0.7'])).toMatchObject({ compatible: false, listed: false, answered: '0.6' });
    expect(judgeAsCompat({ supportedVersions: [7, null] }, ['0.7'])).toMatchObject({ compatible: false, listed: false });
    expect(judgeAsCompat(null, ['0.7'])).toMatchObject({ compatible: false });
    expect(judgeAsCompat(['0.7'], ['0.7'])).toMatchObject({ compatible: false });
  });
});

describe('AsVersionsCheck', () => {
  it('starts in `checking`, which is not compatible', () => {
    const c = new AsVersionsCheck({ fetchCompat: () => new Promise(() => {}), ours: ['0.7'] });
    expect(c.state).toBe('checking');
    expect(c.compatible).toBe(false);
  });

  it('retries with a doubling delay capped at the maximum, and stops at the first answer', async () => {
    vi.useFakeTimers();
    const at: number[] = [];
    let answer = false;
    const c = new AsVersionsCheck({
      fetchCompat: async () => { at.push(Date.now()); if (!answer) throw new Error('down'); return { supportedVersions: ['0.7'] }; },
      ours: ['0.7'], firstRetryMs: 1_000, maxRetryMs: 4_000,
    });
    const t0 = Date.now();
    c.start();
    await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000 + 4_000);
    expect(at.map((t) => t - t0)).toEqual([0, 1_000, 3_000, 7_000, 11_000]);
    expect(c.state).toBe('unreachable');
    answer = true;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(c.state).toBe('compatible');
    const n = at.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at.length).toBe(n);
  });

  it('one check at a time: calls while one runs share it', async () => {
    let release!: (v: unknown) => void;
    const fetchCompat = vi.fn(() => new Promise((r) => { release = r; }));
    const c = new AsVersionsCheck({ fetchCompat, ours: ['0.7'] });
    const a = c.check(); const b = c.check();
    release({ supportedVersions: ['0.7'] });
    await Promise.all([a, b]);
    expect(fetchCompat).toHaveBeenCalledTimes(1);
    expect(c.state).toBe('compatible');
  });

  it('ensure() waits at most its limit for a server that does not answer, and the state stays refusing', async () => {
    vi.useFakeTimers();
    const c = new AsVersionsCheck({ fetchCompat: () => new Promise(() => {}), ours: ['0.7'] });
    let done = false;
    void c.ensure(5_000).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(c.state).toBe('checking');
  });

  it('a throwing listener does not break the check', async () => {
    const c = new AsVersionsCheck({ fetchCompat: async () => ({ supportedVersions: ['0.7'] }), ours: ['0.7'], onChange: () => { throw new Error('x'); } });
    await c.check();
    expect(c.state).toBe('compatible');
  });

  it('incompatible is asked again every 10 minutes: an updated server is picked up without a restart', async () => {
    vi.useFakeTimers();
    let supported = ['0.6'];
    let down = false;
    const fetchCompat = vi.fn(async () => { if (down) throw new Error('down'); return { supportedVersions: supported }; });
    const c = new AsVersionsCheck({ fetchCompat, ours: ['0.7'] });
    c.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state).toBe('incompatible');
    // a request never adds a check
    await c.ensure(1_000);
    expect(fetchCompat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(fetchCompat).toHaveBeenCalledTimes(1);
    // no answer at the re-check: stays incompatible (it refuses either way), asked again 10 minutes later
    down = true;
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchCompat).toHaveBeenCalledTimes(2);
    expect(c.state).toBe('incompatible');
    // the server was updated
    down = false; supported = ['0.7'];
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchCompat).toHaveBeenCalledTimes(3);
    expect(c.state).toBe('compatible');
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fetchCompat, 'compatible is final').toHaveBeenCalledTimes(3);
  });

  it('a 404 from /api/as/compat is an answer: incompatible (too old), with the same 10-minute re-check', async () => {
    vi.useFakeTimers();
    let gone = true;
    const fetchCompat = vi.fn(async () => { if (gone) throw compatNotServed(404); return { supportedVersions: ['0.7'] }; });
    const c = new AsVersionsCheck({ fetchCompat, ours: ['0.7'] });
    c.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.state).toBe('incompatible');
    expect(c.verdict).toMatchObject({ compatible: false, answered: COMPAT_NOT_SERVED });
    expect(fetchCompat, 'no fast retries for a 404').toHaveBeenCalledTimes(1);
    gone = false;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(c.state).toBe('compatible');
  });

  it('stop() also stops the 10-minute re-check', async () => {
    vi.useFakeTimers();
    const fetchCompat = vi.fn(async () => ({ supportedVersions: ['0.6'] }));
    const c = new AsVersionsCheck({ fetchCompat, ours: ['0.7'] });
    await c.check();
    c.stop();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(fetchCompat).toHaveBeenCalledTimes(1);
  });
});
