/**
 * The first-start code reaches a terminal, never a log file; the gateway's log is owner-only.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault } from '../lib/vault';
import { FirstStart } from '../lib/first-start';
import { openLogForAppend, tightenLogFile } from '../../../../bundle/lib/log-file.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'first-start-log-'));
function firstStart(d: string, terminal: boolean) {
  return new FirstStart({ vault: new Vault(d, { deviceKeys: true }), client: {} as never, checkAs: async () => ({ ok: true }) as never, terminal: () => terminal });
}

describe('the first-start code is said on a terminal only', () => {
  const prev = process.env.SUVEREN_FIRST_START_CLAIM;
  delete process.env.SUVEREN_FIRST_START_CLAIM;
  it('stderr that is not a terminal (a log file) gets the line without the code; the owner-only file has it', () => {
    const d = dir();
    const lines: string[] = [];
    firstStart(d, false).announceClaim(l => lines.push(l));
    const code = readFileSync(join(d, 'first-start-claim'), 'utf8');
    expect(code).toMatch(/^[0-9A-F]{5}-[0-9A-F]{5}$/);
    expect(lines.join('\n')).not.toContain(code);
    expect(lines.join('\n')).toContain('suveren-gateway open');
    if (process.platform !== 'win32') expect(statSync(join(d, 'first-start-claim')).mode & 0o777).toBe(0o600);
  });
  it('a terminal gets the code', () => {
    const d = dir();
    const lines: string[] = [];
    firstStart(d, true).announceClaim(l => lines.push(l));
    expect(lines.join('\n')).toContain(readFileSync(join(d, 'first-start-claim'), 'utf8'));
  });
  if (prev !== undefined) process.env.SUVEREN_FIRST_START_CLAIM = prev;
});

describe.skipIf(process.platform === 'win32')('gateway.log is owner-only', () => {
  it('a new log is made 0600, and an existing 0644 one is tightened (as launchd or systemd leave it)', () => {
    const d = dir();
    openLogForAppend(d);
    expect(statSync(join(d, 'gateway.log')).mode & 0o777).toBe(0o600);
    const d2 = dir();
    writeFileSync(join(d2, 'gateway.log'), 'x', { mode: 0o644 });
    tightenLogFile(d2);
    expect(statSync(join(d2, 'gateway.log')).mode & 0o777).toBe(0o600);
  });
});
