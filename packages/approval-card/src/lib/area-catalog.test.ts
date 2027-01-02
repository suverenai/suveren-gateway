// @vitest-environment jsdom
/** A list of areas that could not be read is asked for again: the page can be open before the gateway's MCP server answers. */
import { afterEach, expect, it, vi } from 'vitest';

const list = vi.fn();
vi.mock('../host', () => ({ hostData: () => ({ listProfiles: list, getIntegrationManifests: async () => ({ manifests: [] }), getProfile: async (id: string) => ({ id }) }) }));
const { loadAreaCatalog, readUntilOk, resetAreaCatalogForTests, retryPause } = await import('./area-catalog');
const { loadProfile } = await import('./profile-cache');
afterEach(() => { resetAreaCatalogForTests(); list.mockReset(); });

it('a failure is not kept, a success is', async () => {
  list.mockRejectedValueOnce(new Error('starting')).mockResolvedValue([{ id: 'garden@0.1', name: 'Garden' }]);
  expect(await loadAreaCatalog()).toEqual([]);
  expect(await loadAreaCatalog()).toHaveLength(1);
  expect(await loadAreaCatalog()).toHaveLength(1);
  expect(list).toHaveBeenCalledTimes(2);
});
it('a profile looked up by its short name during the failure is found afterwards', async () => {
  list.mockRejectedValueOnce(new Error('starting')).mockResolvedValue([{ id: 'garden@0.1' }]);
  expect(await loadProfile('garden')).toBeNull();
  expect(await loadProfile('garden')).toEqual({ id: 'garden@0.1' });
});

it('a mounted reader asks again with a growing pause until it works, and not after it is gone', async () => {
  vi.useFakeTimers();
  try {
    expect([0, 1, 2, 3, 4, 5, 50].map(retryPause)).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    const read = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('x')).mockResolvedValue('areas');
    const done = vi.fn();
    readUntilOk(read, done);
    await vi.advanceTimersByTimeAsync(1_999); expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_999); expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); expect(done.mock.calls).toEqual([['areas']]);
    await vi.advanceTimersByTimeAsync(120_000); expect(read).toHaveBeenCalledTimes(3);
    const gone = vi.fn().mockRejectedValue(new Error('x'));
    readUntilOk(gone, done)();
    await vi.advanceTimersByTimeAsync(120_000); expect(gone).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});
