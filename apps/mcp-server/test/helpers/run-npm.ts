/**
 * Run `npm` without blocking the test worker. A synchronous spawn of an install that takes tens of seconds keeps the worker's
 * event loop busy, so vitest's own messages to the main process time out ("Timeout calling onTaskUpdate", which fails the run).
 *
 * On Windows `npm` is `npm.cmd`, which only a shell can start (`spawn npm ENOENT` otherwise). The arguments here never contain
 * a space or a shell character, so the shell does not change them.
 */
import { execFile } from 'node:child_process';

export function runNpm(args: string[], cwd: string, timeoutMs = 120_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile('npm', args, { cwd, timeout: timeoutMs, shell: process.platform === 'win32', windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}
