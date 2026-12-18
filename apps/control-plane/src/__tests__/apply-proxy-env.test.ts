/** bundle/lib/apply-proxy-env.mjs: the gateway's proxy road, applied to the environment of `verify-install`. */
import { describe, expect, it } from 'vitest';
import { applyProxyEnv } from '../../../../bundle/lib/apply-proxy-env.mjs';

describe('applyProxyEnv', () => {
  it('nothing set: nothing changes', () => {
    const env: Record<string, string | undefined> = { HTTPS_PROXY: 'http://mine:1' };
    applyProxyEnv(env, { proxyLocked: false });
    expect(env).toEqual({ HTTPS_PROXY: 'http://mine:1' });
  });
  it('a saved proxy fills what is unset and never overrides the terminal', () => {
    const env: Record<string, string | undefined> = { HTTPS_PROXY: 'http://mine:1' };
    applyProxyEnv(env, { proxyUrl: 'http://saved:2', proxyLocked: false });
    expect(env.HTTPS_PROXY).toBe('http://mine:1');
    expect(env.HTTP_PROXY).toBe('http://saved:2');
  });
  it('a proxy locked by IT overrides the terminal, lower-case names included, and drops its NO_PROXY', () => {
    const env: Record<string, string | undefined> = { https_proxy: 'http://mine:1', HTTPS_PROXY: 'http://mine:1', NO_PROXY: '*' };
    applyProxyEnv(env, { proxyUrl: 'http://it:3', proxyLocked: true });
    expect(env.https_proxy).toBeUndefined();
    expect(env.HTTPS_PROXY).toBe('http://it:3');
    expect(env.HTTP_PROXY).toBe('http://it:3');
    expect(env.NO_PROXY).toBeUndefined();
  });
  it("IT's NoProxy replaces the terminal's", () => {
    const env: Record<string, string | undefined> = { no_proxy: 'a', NO_PROXY: 'b' };
    applyProxyEnv(env, { proxyLocked: false, policyNoProxy: 'corp.test' });
    expect(env.no_proxy).toBeUndefined();
    expect(env.NO_PROXY).toBe('corp.test');
  });
});
