/**
 * Security review 2026-12, A3-3: crash recovery could run an approved action twice after a
 * power loss. The journal wrote `intent` with write + rename and no flush, so after an OS crash
 * the disk could still say `requested`, which the 0.59 recovery treats as "the action cannot
 * have started" and runs again.
 *
 * Simulated power loss: a disk that keeps only what was flushed. File data is durable after an
 * fsync of the file; a new name or a rename is durable after an fsync of the directory; the OS
 * may write back everything at any time (flushAll). A crash drops everything else. The test
 * crashes the disk at every single disk operation of a full run and reads the journal back.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { dirname } from 'node:path';
import { ExecutionJournal, completeAfterRun, type JournalDisk } from '../src/lib/execution-journal';

class Crash extends Error {}

interface Inode { live: string; durable: string }

class SimulatedDisk implements JournalDisk {
  private inodes: Inode[] = [];
  private dirLive = new Map<string, number>();
  private dirDurable = new Map<string, number>();
  private fds = new Map<number, { inode?: number; dir?: string; name?: string }>();
  /** NTFS model (Windows): flushing a file also makes its current name durable. */
  constructor(private readonly windows = false) {}
  /** An error the next fsync throws, once. */
  failNextFsync?: string;
  private nextFd = 3;
  ops = 0;
  crashAt = Infinity;

  private tick(): void {
    if (++this.ops >= this.crashAt) throw new Crash(`crash at op ${this.ops}`);
  }

  /** The OS wrote back its cache (it may do so at any moment). */
  flushAll(): void {
    for (const i of this.inodes) i.durable = i.live;
    this.dirDurable = new Map(this.dirLive);
  }

  /** Power loss: what was not flushed is gone. */
  crashed(): SimulatedDisk {
    const d = new SimulatedDisk(this.windows);
    d.inodes = this.inodes.map(i => ({ live: i.durable, durable: i.durable }));
    d.dirLive = new Map(this.dirDurable);
    d.dirDurable = new Map(this.dirDurable);
    return d;
  }

  existsSync(path: string): boolean { return this.dirLive.has(path); }
  readFileSync(path: string): string {
    const id = this.dirLive.get(path);
    if (id === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return this.inodes[id].live;
  }
  mkdirSync(): unknown { return undefined; }
  openSync(path: string, flags: 'w' | 'r' | 'r+'): number {
    this.tick();
    const fd = this.nextFd++;
    if (flags === 'r+') {
      const id = this.dirLive.get(path);
      if (id === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      this.fds.set(fd, { inode: id, name: path });
      return fd;
    }
    if (flags === 'r') {
      if (this.windows) throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
      // Only a directory is opened for reading here (to flush it).
      this.fds.set(fd, { dir: path });
      return fd;
    }
    const id = this.inodes.push({ live: '', durable: '' }) - 1;
    this.dirLive.set(path, id);
    this.fds.set(fd, { inode: id });
    return fd;
  }
  writeFileSync(fd: number, data: string): void {
    this.tick();
    this.inodes[this.fds.get(fd)!.inode!].live = data;
  }
  fsyncSync(fd: number): void {
    this.tick();
    if (this.failNextFsync) {
      const code = this.failNextFsync;
      this.failNextFsync = undefined;
      throw Object.assign(new Error(code), { code });
    }
    const f = this.fds.get(fd)!;
    if (f.inode !== undefined) this.inodes[f.inode].durable = this.inodes[f.inode].live;
    if (f.inode !== undefined && this.windows && f.name) this.dirDurable.set(f.name, f.inode);
    else for (const [name, id] of this.dirLive) if (dirname(name) === f.dir) this.dirDurable.set(name, id);
    if (f.dir !== undefined) for (const name of [...this.dirDurable.keys()]) {
      if (dirname(name) === f.dir && !this.dirLive.has(name)) this.dirDurable.delete(name);
    }
  }
  closeSync(fd: number): void { this.fds.delete(fd); }
  renameSync(from: string, to: string): void {
    this.tick();
    const id = this.dirLive.get(from);
    if (id === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    this.dirLive.delete(from);
    this.dirLive.set(to, id);
  }
}

const DIR = '/sim/data';
const ROW = { ticketId: 'tk_1', requestKey: 'prop_1', proposalId: 'prop_1', tool: 'zeta__note_send', argsHash: 'sha256:x' };

/**
 * The review-path run: `requested` (and the OS writes it back, as it will within seconds), the
 * ticket arrives, `intent` before the tool call, `done` after. Returns how far it got.
 */
function run(disk: SimulatedDisk): { begun: boolean; completed: boolean } {
  const j = new ExecutionJournal(DIR, { disk });
  const out = { begun: false, completed: false };
  try {
    j.requested({ requestKey: ROW.requestKey, tool: ROW.tool, argsHash: ROW.argsHash, proposalId: ROW.proposalId });
    disk.flushAll();
    if (j.begin(ROW).ok) out.begun = true; // after this the tool is called
    j.complete(ROW.ticketId, 'done');
    out.completed = true;
  } catch (err) {
    if (!(err instanceof Crash)) throw err;
  }
  return out;
}

const realPlatform = process.platform;
afterEach(() => { Object.defineProperty(process, 'platform', { value: realPlatform }); });

for (const platform of ['darwin', 'win32'] as const) describe(`A3-3 (${platform}): the execution journal survives a power loss at any point`, () => {
  const windows = platform === 'win32';
  const setPlatform = () => Object.defineProperty(process, 'platform', { value: platform });
  it('once begin() has returned, a crash leaves the row at "intent" (never back at "requested"), so recovery does not run it again', () => {
    setPlatform();
    const disk = new SimulatedDisk(windows);
    const j = new ExecutionJournal(DIR, { disk });
    j.requested({ requestKey: 'prop_1', tool: ROW.tool, argsHash: ROW.argsHash, proposalId: 'prop_1' });
    disk.flushAll();
    expect(j.begin(ROW).ok).toBe(true);
    // The tool runs now; then the power goes.
    const after = new ExecutionJournal(DIR, { disk: disk.crashed() });
    expect(after.getByRequest('prop_1')?.state).toBe('intent');
  });

  it('a crash at every disk operation of a full run: the journal is always readable, and never behind what the caller was told', () => {
    setPlatform();
    const total = (() => { const d = new SimulatedDisk(windows); run(d); return d.ops; })();
    expect(total).toBeGreaterThan(4);
    for (let n = 1; n <= total + 1; n++) {
      const disk = new SimulatedDisk(windows);
      disk.crashAt = n;
      const got = run(disk);
      const after = new ExecutionJournal(DIR, { disk: disk.crashed() });
      let row;
      expect(() => { row = after.getByRequest('prop_1'); }, `crash at op ${n}: journal unreadable`).not.toThrow();
      const state = (row as { state?: string } | undefined)?.state;
      if (got.completed) expect(state, `crash at op ${n}`).toBe('done');
      else if (got.begun) expect(['intent', 'done'], `crash at op ${n}`).toContain(state);
      else expect(['requested', 'intent', undefined], `crash at op ${n}`).toContain(state);
    }
  });
});

describe('A3-3: what a failed flush does', () => {
  it('a file system that cannot flush at all (EINVAL, ENOTSUP) is accepted', () => {
    for (const code of ['EINVAL', 'ENOTSUP']) {
      const disk = new SimulatedDisk();
      const j = new ExecutionJournal(DIR, { disk });
      disk.failNextFsync = code;
      expect(() => j.requested({ requestKey: 'prop_1', tool: ROW.tool, argsHash: ROW.argsHash })).not.toThrow();
      expect(j.getByRequest('prop_1')?.state).toBe('requested');
    }
  });

  it('an I/O error while flushing "intent" throws, so the tool is not called, and nothing was renamed', () => {
    const disk = new SimulatedDisk();
    const j = new ExecutionJournal(DIR, { disk });
    j.requested({ requestKey: 'prop_1', tool: ROW.tool, argsHash: ROW.argsHash, proposalId: 'prop_1' });
    disk.failNextFsync = 'EIO';
    expect(() => j.begin(ROW)).toThrow('EIO');
    expect(j.getByRequest('prop_1')?.state).toBe('requested');
  });

  it('after the tool ran, a failed write leaves the row "started" and does not throw (what ran is reported as run)', () => {
    const disk = new SimulatedDisk();
    const j = new ExecutionJournal(DIR, { disk });
    expect(j.begin(ROW).ok).toBe(true);
    disk.failNextFsync = 'ENOSPC';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => completeAfterRun(j, ROW.ticketId)).not.toThrow();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
    expect(j.get(ROW.ticketId)?.state).toBe('intent');
    expect(j.begin(ROW).ok).toBe(false);
  });
});
