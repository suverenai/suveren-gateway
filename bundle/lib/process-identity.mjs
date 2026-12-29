/**
 * Is the process behind gateway.pid still the gateway this CLI started?
 *
 * A PID file outlives its process: after a crash, a reboot or a kill -9 the number stays in the file, and the system
 * later gives it to another program. `stop` then signalled that program. So the PID file now also records the
 * process's start time, as the system reports it (in gateway.pid-start, beside it), and `stop` signals only a process
 * whose start time still matches.
 *
 *   - Linux: /proc/<pid>/stat field 22 (start time in clock ticks since boot), exact.
 *   - macOS (and other POSIX systems without /proc): `ps -o lstart=` in UTC and the C locale, to the second. Pids are
 *     handed out in rising order there, so the same pid twice in one second does not happen in practice.
 *   - Windows: Win32_Process.CreationDate in UTC, to 100 ns.
 *
 * A PID file from an older CLI has no start time. For it, the command line decides: the gateway runs
 * `<node> <...>/server.js`, so a process whose command line has no `server.js` argument is not it.
 *
 * Never refuse to stop a real gateway: when the system cannot answer (no ps, no PowerShell, no access), the process
 * counts as the gateway, as before this check existed. Only a definite answer ("another start time", "another
 * program") leaves a process alone.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { platform } from 'node:os';

/**
 * The start-time record, kept in its own file beside gateway.pid (PID_START_FILE in the CLI): gateway.pid stays a bare
 * number, because other tools read it with Number() (Rehearsal) or parseInt (postinstall.js, older CLIs). The record
 * names its pid, so a record left over from an earlier start never applies to a later pid.
 */
export function startRecordText(pid, startTime) {
  return `${pid} ${startTime}\n`;
}

/** The recorded start time for `pid`, or null when the record is missing, unreadable or for another pid. */
export function parseStartRecord(raw, pid) {
  const text = String(raw ?? '').trim();
  const space = text.indexOf(' ');
  if (space <= 0) return null;
  if (parseInt(text.slice(0, space), 10) !== pid) return null;
  const startTime = text.slice(space + 1).trim();
  return startTime || null;
}

export function isPidAlive(pid) {
  if (!pid) return false;
  try {
    // Signal 0 doesn't kill, just probes existence + permissions.
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but we can't signal it; ESRCH means gone.
    return err.code === 'EPERM';
  }
}

const winCache = new Map();
/** Windows: start time and command line in one PowerShell call (each call costs about a second). */
function windowsInfo(pid) {
  if (winCache.has(pid)) return winCache.get(pid);
  const script =
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; ` +
    `if ($p) { $p.CreationDate.ToUniversalTime().ToString('o'); [string]$p.CommandLine }`;
  const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 20_000,
  });
  let info = { startTime: null, commandLine: null };
  if (res.status === 0 && typeof res.stdout === 'string') {
    const lines = res.stdout.split(/\r?\n/);
    const start = (lines[0] ?? '').trim();
    const cmd = (lines[1] ?? '').trim();
    info = { startTime: start ? `win:${start}` : null, commandLine: cmd || null };
  }
  winCache.set(pid, info);
  return info;
}

function ps(args) {
  const res = spawnSync('ps', args, {
    encoding: 'utf8', timeout: 10_000, env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
  });
  if (res.status !== 0 || typeof res.stdout !== 'string') return null;
  const out = res.stdout.trim();
  return out || null;
}

/** The system's start time of `pid` as an opaque string, or null when the system does not say. */
export function processStartTime(pid) {
  if (!pid) return null;
  try {
    if (platform() === 'win32') return windowsInfo(pid).startTime;
    if (existsSync(`/proc/${pid}/stat`)) {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // Field 2 (the name) is in parentheses and may contain spaces; field 3 starts after the LAST ')'.
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ticks = rest[22 - 3];
      return ticks && /^\d+$/.test(ticks) ? `proc:${ticks}` : null;
    }
    const lstart = ps(['-o', 'lstart=', '-p', String(pid)]);
    return lstart ? `ps:${lstart.replace(/\s+/g, ' ')}` : null;
  } catch {
    return null;
  }
}

/** The command line of `pid` as one string, or null when the system does not say. */
export function processCommandLine(pid) {
  if (!pid) return null;
  try {
    if (platform() === 'win32') return windowsInfo(pid).commandLine;
    if (existsSync(`/proc/${pid}/cmdline`)) {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
      return cmd || null;
    }
    return ps(['-ww', '-o', 'command=', '-p', String(pid)]);
  } catch {
    return null;
  }
}

/** True when a command line runs a file named server.js (the gateway's entry, wherever it is installed). */
export function looksLikeGatewayCommand(commandLine) {
  return /(^|[\s"'\\/])server\.js(?=["'\s]|$)/.test(commandLine);
}

/**
 * 'gone' (no such process), 'ours' (the gateway, or the system cannot tell) or 'other' (definitely another program:
 * its start time differs from the recorded one, or, with no recorded time, its command line is not the gateway's).
 */
export function judgePid(pid, recordedStartTime) {
  if (!isPidAlive(pid)) return 'gone';
  if (recordedStartTime) {
    const now = processStartTime(pid);
    if (now) return now === recordedStartTime ? 'ours' : 'other';
  }
  const cmd = processCommandLine(pid);
  if (cmd === null) return 'ours';
  return looksLikeGatewayCommand(cmd) ? 'ours' : 'other';
}
