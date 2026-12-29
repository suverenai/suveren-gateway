/**
 * The CLI's own copy of the AS-URL resolver (bundle/lib/config.mjs — plain
 * JS, see its header comment for why it can't import the TS version).
 * Imported directly across the package boundary, same convention as
 * autostart-templates.test.ts, which tests the CLI's autostart string
 * builders the same way.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readConfig,
  writeConfig,
  validateAsUrl,
  validateCaFile,
  validateProxyUrl,
  resolveAsUrl,
  resolveCaFile,
  resolveProxyUrl,
  resolveSimulation,
  resolveDeviceKeys,
  resolveDeviceKeysWithReason,
  saveFreshDeviceKeys,
} from '../../../../bundle/lib/config.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'cli-config-'));
const dirs: string[] = [];

afterEach(() => {
  delete process.env.SUVEREN_AS_URL;
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('bundle/lib/config.mjs — validateAsUrl', () => {
  it('accepts https, rejects non-local http, allows localhost/127.0.0.1 http', () => {
    expect(validateAsUrl('https://as.example.com').ok).toBe(true);
    expect(validateAsUrl('http://as.example.com').ok).toBe(false);
    expect(validateAsUrl('http://localhost:4100').ok).toBe(true);
    expect(validateAsUrl('http://127.0.0.1:4100').ok).toBe(true);
  });

  it('strips a trailing slash', () => {
    expect(validateAsUrl('https://as.example.com/').url).toBe('https://as.example.com');
  });

  it('rejects garbage', () => {
    expect(validateAsUrl('nope').ok).toBe(false);
    expect(validateAsUrl('').ok).toBe(false);
  });
});

describe('bundle/lib/config.mjs — validateCaFile', () => {
  it('rejects a path that does not exist', () => {
    expect(validateCaFile('/no/such/file.pem').ok).toBe(false);
  });

  it('accepts an existing file', () => {
    const dir = tmp(); dirs.push(dir);
    const path = join(dir, 'ca.pem');
    writeConfig(dir, {}); // just to create the dir via the same helper
    writeFileSync(path, '-----BEGIN CERTIFICATE-----\n...');
    expect(validateCaFile(path)).toEqual({ ok: true, path });
  });
});

describe('bundle/lib/config.mjs — resolveAsUrl / resolveCaFile precedence', () => {
  it('none (no default), then saved, then env', () => {
    const dir = tmp(); dirs.push(dir);
    expect(resolveAsUrl(dir)).toBeUndefined();

    writeConfig(dir, { asUrl: 'https://saved.example.com' });
    expect(resolveAsUrl(dir)).toBe('https://saved.example.com');

    process.env.SUVEREN_AS_URL = 'https://env.example.com';
    expect(resolveAsUrl(dir)).toBe('https://env.example.com');
  });

  it('throws on an invalid env value', () => {
    const dir = tmp(); dirs.push(dir);
    process.env.SUVEREN_AS_URL = 'ftp://nope';
    expect(() => resolveAsUrl(dir)).toThrow(/Invalid SUVEREN_AS_URL/);
  });

  it('REFUSAL: throws on an invalid saved as-url — never falls back to the public default', () => {
    const dir = tmp(); dirs.push(dir);
    writeConfig(dir, { asUrl: 'not-a-url' });
    expect(() => resolveAsUrl(dir)).toThrow(/Invalid saved as-url/);
  });

  it('REFUSAL: throws on a config.json that is not valid JSON', () => {
    const dir = tmp(); dirs.push(dir);
    writeConfig(dir, {}); // create the dir
    writeFileSync(join(dir, 'config.json'), '{ not json', 'utf-8');
    expect(() => resolveAsUrl(dir)).toThrow(/Could not parse/);
  });

  it('round-trips a saved ca-file', () => {
    const dir = tmp(); dirs.push(dir);
    writeConfig(dir, { caFile: '/etc/ssl/company-ca.pem' });
    expect(resolveCaFile(dir)).toBe('/etc/ssl/company-ca.pem');
    expect(readConfig(dir)).toEqual({ caFile: '/etc/ssl/company-ca.pem' });
  });
});

describe('bundle/lib/config.mjs — validateProxyUrl / resolveProxyUrl', () => {
  it('accepts http:// and https://, rejects other schemes and garbage', () => {
    expect(validateProxyUrl('http://proxy.corp.example:8080').ok).toBe(true);
    expect(validateProxyUrl('https://proxy.corp.example:8443').ok).toBe(true);
    expect(validateProxyUrl('socks5://proxy.corp.example:1080').ok).toBe(false);
    expect(validateProxyUrl('not-a-url').ok).toBe(false);
    expect(validateProxyUrl('').ok).toBe(false);
  });

  it('accepts a proxy URL carrying basic-auth credentials', () => {
    expect(validateProxyUrl('http://user:pass@proxy.corp.example:8080').ok).toBe(true);
  });

  it('round-trips a saved proxy URL', () => {
    const dir = tmp(); dirs.push(dir);
    expect(resolveProxyUrl(dir)).toBeUndefined();
    writeConfig(dir, { proxyUrl: 'http://proxy.corp.example:8080' });
    expect(resolveProxyUrl(dir)).toBe('http://proxy.corp.example:8080');
    expect(readConfig(dir)).toEqual({ proxyUrl: 'http://proxy.corp.example:8080' });
  });
});

describe('bundle/lib/config.mjs — resolveSimulation', () => {
  it('defaults to false — a normal install is unaffected', () => {
    const dir = tmp(); dirs.push(dir);
    expect(resolveSimulation(dir)).toBe(false);
  });

  it('round-trips true and false', () => {
    const dir = tmp(); dirs.push(dir);
    writeConfig(dir, { simulation: true });
    expect(resolveSimulation(dir)).toBe(true);
    writeConfig(dir, { simulation: false });
    expect(resolveSimulation(dir)).toBe(false);
  });

  it('a corrupt config.json degrades to false rather than throwing (readConfig, not readConfigStrict)', () => {
    const dir = tmp(); dirs.push(dir);
    writeConfig(dir, {});
    writeFileSync(join(dir, 'config.json'), '{ not json', 'utf-8');
    expect(resolveSimulation(dir)).toBe(false);
  });
});

describe('bundle/lib/config.mjs — resolveDeviceKeys (the switch survives a dropped env var)', () => {
  const withVault = (body: unknown) => { const dir = tmp(); dirs.push(dir); writeFileSync(join(dir, 'vault.enc.json'), typeof body === 'string' ? body : JSON.stringify(body)); return dir; };

  it('a vault with an unlock-password header means ON, with no env var at all', () => {
    expect(resolveDeviceKeys(withVault({ v: 1, password: { salt: 'x' } }), {})).toBe('on');
  });
  it('a NEW gateway on this computer (no vault yet) starts ON, and says to save that', () => {
    const empty = tmp(); dirs.push(empty);
    expect(resolveDeviceKeys(empty, {})).toBe('on');
    expect(resolveDeviceKeysWithReason(empty, {})).toEqual({ value: 'on', fresh: true });
    expect(resolveDeviceKeysWithReason(empty, { SUVEREN_BIND_HOST: '127.0.0.1' }).value).toBe('on');
  });
  it('the saved choice holds once the vault file exists, before the password header is written', () => {
    const dir = withVault({ v: 1, entries: {} });
    writeConfig(dir, { deviceKeys: 'on' });
    expect(resolveDeviceKeysWithReason(dir, {})).toEqual({ value: 'on', fresh: false });
  });
  it('an existing gateway set up with the API key stays as it was: a vault without the header, nothing saved', () => {
    expect(resolveDeviceKeys(withVault({ v: 1, entries: {} }), {})).toBeUndefined();
  });
  it('a container or a gateway bound beyond this computer is never switched on (device keys refuse to run there)', () => {
    const a = tmp(); dirs.push(a);
    expect(resolveDeviceKeys(a, { SUVEREN_CONTAINER: '1' })).toBeUndefined();
    expect(resolveDeviceKeys(a, { SUVEREN_BIND_HOST: '0.0.0.0' })).toBeUndefined();
  });
  it('a saved "on" counts only on this computer: not in a container, not bound beyond loopback (with or without a vault file)', () => {
    const fresh = tmp(); dirs.push(fresh);
    writeConfig(fresh, { deviceKeys: 'on' });
    expect(resolveDeviceKeys(fresh, {})).toBe('on');
    expect(resolveDeviceKeys(fresh, { SUVEREN_CONTAINER: '1' })).toBeUndefined();
    expect(resolveDeviceKeys(fresh, { SUVEREN_BIND_HOST: '0.0.0.0' })).toBeUndefined();
    const withFile = withVault({ v: 1, entries: {} });
    writeConfig(withFile, { deviceKeys: 'on' });
    expect(resolveDeviceKeys(withFile, {})).toBe('on');
    expect(resolveDeviceKeys(withFile, { SUVEREN_CONTAINER: '1' })).toBeUndefined();
    expect(resolveDeviceKeys(withFile, { SUVEREN_BIND_HOST: '0.0.0.0' })).toBeUndefined();
  });
  it('a password header still means ON anywhere (a dropped env var must not lock the owner out)', () => {
    expect(resolveDeviceKeys(withVault({ v: 1, password: { salt: 'x' } }), { SUVEREN_BIND_HOST: '0.0.0.0' })).toBe('on');
  });
  it('an unparsable vault file stays off, even with a saved "on"', () => {
    const dir = withVault('{ not json');
    writeConfig(dir, { deviceKeys: 'on' });
    expect(resolveDeviceKeysWithReason(dir, {})).toEqual({ value: undefined, fresh: false });
  });
  it('an unreadable vault file switches nothing on', () => {
    expect(resolveDeviceKeys(withVault('{ not json'), {})).toBeUndefined();
  });
  it('an explicit on or off in the environment stands, even against the vault', () => {
    const dir = withVault({ password: {} });
    expect(resolveDeviceKeys(dir, { SUVEREN_DEVICE_KEYS: 'off' })).toBe('off');
    expect(resolveDeviceKeys(dir, { SUVEREN_DEVICE_KEYS: 'on' })).toBe('on');
    const empty = tmp(); dirs.push(empty);
    expect(resolveDeviceKeys(empty, { SUVEREN_DEVICE_KEYS: 'on' })).toBe('on');
  });
  it('any other value is ignored, as the apps ignore it', () => {
    expect(resolveDeviceKeys(withVault({ password: {} }), { SUVEREN_DEVICE_KEYS: '1' })).toBe('on');
  });
});

describe('bundle/lib/config.mjs — saving the new gateway\'s device keys (bundle/server.js)', () => {
  const dir = () => { const d = tmp(); dirs.push(d); return d; };
  it('no config.json: saves deviceKeys "on", and the next start reads it back', () => {
    const d = dir();
    expect(saveFreshDeviceKeys(d)).toBe(true);
    expect(JSON.parse(readFileSync(join(d, 'config.json'), 'utf8'))).toEqual({ version: 1, deviceKeys: 'on' }); // V10: the format stamp
    expect(resolveDeviceKeysWithReason(d, {})).toEqual({ value: 'on', fresh: false });
  });
  it('a good config.json: adds deviceKeys and keeps every other field', () => {
    const d = dir();
    writeFileSync(join(d, 'config.json'), JSON.stringify({ asUrl: 'https://as.example.com', somethingNew: 1 }));
    expect(saveFreshDeviceKeys(d)).toBe(true);
    expect(JSON.parse(readFileSync(join(d, 'config.json'), 'utf8'))).toEqual({ version: 1, asUrl: 'https://as.example.com', somethingNew: 1, deviceKeys: 'on' }); // V10: the format stamp
  });
  it('a hand-broken config.json is left exactly as it is (the start refuses it as before)', () => {
    for (const broken of ['{ "asUrl": ', '[1,2]', 'null']) {
      const d = dir();
      writeFileSync(join(d, 'config.json'), broken);
      expect(saveFreshDeviceKeys(d)).toBe(false);
      expect(readFileSync(join(d, 'config.json'), 'utf8')).toBe(broken);
    }
  });
  it('writeConfig keeps fields it does not know', () => {
    const d = dir();
    writeFileSync(join(d, 'config.json'), JSON.stringify({ somethingNew: 1, simulation: true }));
    writeConfig(d, { asUrl: 'https://as.example.com' });
    expect(JSON.parse(readFileSync(join(d, 'config.json'), 'utf8'))).toEqual({ version: 1, somethingNew: 1, simulation: true, asUrl: 'https://as.example.com' }); // V10: the format stamp
  });
});

describe('bundle/server.js — the new gateway\'s choice is saved through saveFreshDeviceKeys', () => {
  it('saves only when resolveDeviceKeysWithReason says fresh, never by writing config.json directly', () => {
    const src = readFileSync(join(import.meta.dirname, '..', '..', '..', '..', 'bundle', 'server.js'), 'utf8');
    expect(src).toMatch(/const r = resolveDeviceKeysWithReason\(DATA_DIR\);\s*if \(r\.fresh\) \{[\s\S]{0,300}saveFreshDeviceKeys\(DATA_DIR\)/);
    expect(src).not.toMatch(/writeConfig\(DATA_DIR, \{ deviceKeys/);
  });
});
