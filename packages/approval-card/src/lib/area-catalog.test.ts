// @vitest-environment jsdom
/** A list of areas that could not be read is asked for again: the page can be open before the gateway's MCP server answers. */
import { afterEach, expect, it, vi } from 'vitest';

const list = vi.fn();
vi.mock('../host', () => ({ hostData: () => ({ listProfiles: list, getIntegrationManifests: async () => ({ manifests: [] }), getProfile: async (id: string) => ({ id }) }) }));
const { loadAreaCatalog, resetAreaCatalogForTests } = await import('./area-catalog');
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
