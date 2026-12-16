/**
 * npm runs the connector install with the connector allowlist plus its own settings, and never with the gateway's secrets.
 * (Found when a registry set through the environment was ignored by the install, so a company registry or proxy setting for
 * npm silently stopped applying.)
 */
import { describe, it, expect } from 'vitest';
import { npmInstallEnv } from '../src/lib/connector-env';

describe('npmInstallEnv', () => {
  const parent = {
    PATH: '/usr/bin', HOME: '/home/x',
    npm_config_registry: 'http://registry.example/', NPM_CONFIG_CAFILE: '/etc/ca.pem',
    npm_config_ignore_scripts: 'false', NPM_CONFIG_IGNORE_SCRIPTS: 'false', 'npm_config_ignore-scripts': 'false',
    SUVEREN_INTERNAL_SECRET: 'secret', SUVEREN_AS_API_KEY: 'key', SOME_TOKEN: 't',
  };

  it("npm's own settings pass, in either case", () => {
    const env = npmInstallEnv(parent);
    expect(env.npm_config_registry).toBe('http://registry.example/');
    expect(env.NPM_CONFIG_CAFILE).toBe('/etc/ca.pem');
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/x');
  });

  it('nothing else of the gateway environment passes', () => {
    const env = npmInstallEnv(parent);
    expect(env.SUVEREN_INTERNAL_SECRET).toBeUndefined();
    expect(env.SUVEREN_AS_API_KEY).toBeUndefined();
    expect(env.SOME_TOKEN).toBeUndefined();
  });

  it('install scripts stay off whatever the environment says', () => {
    const env = npmInstallEnv(parent);
    expect(env.npm_config_ignore_scripts).toBe('true');
    expect(env.NPM_CONFIG_IGNORE_SCRIPTS).toBeUndefined();
    expect(env['npm_config_ignore-scripts']).toBeUndefined();
  });

  describe('where IT has locked Proxy and CaFile', () => {
    const it_ = {
      policy: { proxy: 'http://proxy.corp.example:8080', caFile: '/it/ca.pem' },
      locked: new Set(['proxy', 'caFile'] as const),
    };
    const own = {
      PATH: '/usr/bin',
      npm_config_proxy: 'http://mine:1', NPM_CONFIG_HTTPS_PROXY: 'http://mine:1', npm_config_noproxy: '*',
      'npm_config_strict-ssl': 'false', npm_config_cafile: '/mine.pem', NPM_CONFIG_CA: 'pem', npm_config_registry: 'http://registry.example/',
    };

    it("npm uses IT's proxy and CA file, never the user's, and keeps certificate checks on", () => {
      const env = npmInstallEnv(own, it_ as never);
      expect(env.npm_config_proxy).toBe('http://proxy.corp.example:8080');
      expect(env.npm_config_https_proxy).toBe('http://proxy.corp.example:8080');
      expect(env.NPM_CONFIG_HTTPS_PROXY).toBeUndefined();
      expect(env.npm_config_noproxy).toBeUndefined();
      expect(env['npm_config_strict-ssl']).toBeUndefined();
      expect(env.npm_config_cafile).toBeUndefined(); // npm's own cafile would REPLACE its trust list
      expect(env.NODE_EXTRA_CA_CERTS).toBe('/it/ca.pem'); // added to it instead
      expect(env.NPM_CONFIG_CA).toBeUndefined();
      // Not an IT setting; the lockfile's integrity hashes pin what is installed.
      expect(env.npm_config_registry).toBe('http://registry.example/');
    });

    it("IT's NoProxy passes to npm", () => {
      const env = npmInstallEnv(own, { ...it_, policy: { ...it_.policy, noProxy: 'corp.internal' } } as never);
      expect(env.npm_config_noproxy).toBe('corp.internal');
    });
  });
});
