/**
 * lib/supervisor-watch.ts (re-check R1 F2). The real path, kill -9 of bundle/server.js with both halves running, is
 * scripts/supervisor-death-smoke.mjs (bundle-smoke.yml, every OS); this checks the decision on a stand-in process.
 */
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { watchSupervisor } from '../lib/supervisor-watch';

function standIn(withChannel: boolean) {
  const p = new EventEmitter() as EventEmitter & { channel?: { unref: () => void }; send?: () => void; exit: (c?: number) => void };
  if (withChannel) { p.channel = { unref: vi.fn() }; p.send = () => {}; }
  p.exit = vi.fn();
  return p;
}

describe('watchSupervisor', () => {
  it('without a supervisor channel there is nothing to watch', () => {
    const p = standIn(false);
    expect(watchSupervisor('[t]', p as unknown as NodeJS.Process)).toBe(false);
  });

  it('the channel closing stops the process through its own SIGTERM handlers', () => {
    const p = standIn(true);
    const onTerm = vi.fn();
    p.on('SIGTERM', onTerm);
    expect(watchSupervisor('[t]', p as unknown as NodeJS.Process)).toBe(true);
    expect(p.channel!.unref).toHaveBeenCalled();
    p.emit('disconnect');
    expect(onTerm).toHaveBeenCalledTimes(1);
    expect(p.exit).not.toHaveBeenCalled();
  });

  it('without SIGTERM handlers it exits at once', () => {
    const p = standIn(true);
    watchSupervisor('[t]', p as unknown as NodeJS.Process);
    p.emit('disconnect');
    expect(p.exit).toHaveBeenCalledWith(0);
  });

  it('the two copies are identical', () => {
    const cp = readFileSync(join(__dirname, '../lib/supervisor-watch.ts'), 'utf8');
    const mcp = readFileSync(join(__dirname, '../../../mcp-server/src/lib/supervisor-watch.ts'), 'utf8');
    expect(mcp).toBe(cp);
  });

  it('bundle/server.js gives each half the channel', () => {
    const server = readFileSync(join(__dirname, '../../../../bundle/server.js'), 'utf8');
    expect(server).toMatch(/stdio: \['inherit', 'inherit', 'inherit', 'pipe', 'ipc'\]/);
  });
});
