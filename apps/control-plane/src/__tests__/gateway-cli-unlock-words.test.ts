/**
 * `[unlock]` (bundle/lib/unlock-words.mjs): how the person unlocks, in the words every notice uses, chosen by the OS. And the CLI's
 * `service` help, which says it with device keys on and keeps the API-key text with them off (approved copy C3).
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unlockWith } from '../../../../bundle/lib/unlock-words.mjs';

const CLI = join(import.meta.dirname, '..', '..', '..', '..', 'bundle', 'bin', 'suveren-gateway.js');

describe('unlockWith', () => {
  it('names Touch ID on a Mac only', () => {
    expect(unlockWith('darwin')).toBe('your unlock password, or Touch ID if you turned it on');
    expect(unlockWith('win32')).toBe('your unlock password');
    expect(unlockWith('linux')).toBe('your unlock password');
  });
});

describe('suveren-gateway service help', () => {
  const help = (deviceKeys: 'on' | 'off', asUrl?: string) => {
    const env: NodeJS.ProcessEnv = { ...process.env, SUVEREN_DATA_DIR: mkdtempSync(join(tmpdir(), 'cli-help-')), SUVEREN_DEVICE_KEYS: deviceKeys };
    delete env.SUVEREN_AS_URL;
    if (asUrl) env.SUVEREN_AS_URL = asUrl;
    const r = spawnSync(process.execPath, [CLI, 'service', 'help'], { env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.replace(/\s+/g, ' ');
  };
  it('device keys on: the unlock password (or Touch ID on a Mac), never the API key', () => {
    const out = help('on');
    expect(out).toContain('After a restart the gateway is locked until you unlock it with your unlock password (or Touch ID on a Mac, if you turned it on). Autostart only starts the gateway again; it cannot unlock it for you.');
    expect(out).not.toContain('API key');
  });
  it('device keys off: the API-key text, unchanged', () => {
    expect(help('off', 'https://suveren.ai')).toContain('The gateway boots LOCKED after a reboot: you enter your Suveren API key once to unlock it, and the key is never stored.');
    expect(help('off', 'https://www.suveren.ai')).toContain('The gateway boots LOCKED after a reboot: you enter your Suveren API key once to unlock it, and the key is never stored.');
  });
  it('device keys off, no Authority Server set (there is no default): no server\'s name', () => {
    const out = help('off');
    expect(out).toContain('you enter your API key from your Authority Server once to unlock it');
    expect(out).not.toContain('suveren.ai');
  });
  it('device keys off, a company\'s own Authority Server: the API key from that server', () => {
    const out = help('off', 'https://as.example-company.com');
    expect(out).toContain('The gateway boots LOCKED after a reboot: you enter your API key from as.example-company.com once to unlock it, and the key is never stored.');
    expect(out).not.toContain('Suveren API key');
  });
});
