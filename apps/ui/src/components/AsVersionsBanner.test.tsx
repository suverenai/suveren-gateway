// @vitest-environment jsdom
/**
 * B1: the banner follows only what /health says about the Authority Server's versions.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { AsVersionsBanner, AS_VERSIONS_BANNER } from './AsVersionsBanner';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function health(body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => body })));
}

describe('AsVersionsBanner', () => {
  it.each([['unreachable'], ['incompatible']] as const)('%s: says so above the page', async (state) => {
    health({ status: 'ok', asVersions: { state } });
    render(<AsVersionsBanner />);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(AS_VERSIONS_BANNER[state]));
  });

  it.each([['compatible'], ['checking']])('%s: nothing', async (state) => {
    health({ status: 'ok', asVersions: { state } });
    render(<AsVersionsBanner />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a gateway that does not report it (no server set, older control plane): nothing', async () => {
    health({ status: 'ok' });
    render(<AsVersionsBanner />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
