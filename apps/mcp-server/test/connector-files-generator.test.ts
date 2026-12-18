/**
 * The shipped file list is made from the lock's tarballs, unpacked the way npm unpacks them (scripts/connector-locks.mjs).
 */
import { describe, it, expect } from 'vitest';
// @ts-expect-error plain ESM script
import { regularFilesOfTar } from '../../../scripts/connector-locks.mjs';

function entry(name: string, type: string, body = '', extra: { prefix?: string } = {}): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 'utf8');
  h.write(body.length.toString(8).padStart(11, '0'), 124, 'ascii');
  h.write(type, 156, 'ascii');
  if (extra.prefix) { h.write('ustar', 257, 'latin1'); h.write(extra.prefix, 345, 'utf8'); }
  const data = Buffer.from(body);
  const pad = Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length);
  return Buffer.concat([h, data, pad]);
}
const tar = (...e: Buffer[]) => Buffer.concat([...e, Buffer.alloc(1024)]);

describe('regularFilesOfTar', () => {
  it('drops the first component, whatever it is called', () => {
    const f = regularFilesOfTar(tar(entry('whatever-1.0/index.js', '0', 'a'), entry('whatever-1.0/lib/x.js', '0', 'b')));
    expect([...f.keys()].sort()).toEqual(['index.js', 'lib/x.js']);
  });
  it('skips directories, symbolic links and hard links, as npm does', () => {
    const f = regularFilesOfTar(tar(entry('package/', '5'), entry('package/a', '0', '1'), entry('package/ln', '2'), entry('package/hard', '1')));
    expect([...f.keys()]).toEqual(['a']);
  });
  it('the last entry of a path wins', () => {
    const f = regularFilesOfTar(tar(entry('package/a', '0', 'first'), entry('package/a', '0', 'second')));
    expect(f.get('a').toString()).toBe('second');
  });
  it('skips a path that climbs out with ..', () => {
    const f = regularFilesOfTar(tar(entry('package/../evil', '0', 'x'), entry('package/ok', '0', 'y')));
    expect([...f.keys()]).toEqual(['ok']);
  });
  it('reads a path split over the ustar prefix, and a pax path', () => {
    const f = regularFilesOfTar(tar(entry('x.js', '0', 'p', { prefix: 'package/deep' }), entry('ignored', 'x', '30 path=package/long/name.js\n'), entry('shortname', '0', 'q')));
    expect([...f.keys()].sort()).toEqual(['deep/x.js', 'long/name.js']);
  });
});
