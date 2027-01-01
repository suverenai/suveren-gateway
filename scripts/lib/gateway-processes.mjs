/**
 * The processes of a gateway a smoke script started, and the removal of its throwaway data folder.
 *
 * Windows cannot remove a folder a running process has as its current folder (EBUSY), and a connector install (npm) runs in
 * integrations/trees/<tree>. Ending a process there returns before it is gone. rmSync's maxRetries does not help: Node 22
 * throws EBUSY on a folder at once (lib/internal/fs/rimraf.js, _rmdirSync). So: wait until the processes are gone, then remove.
 */
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';

const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** pid, parent pid and command line of every process. An unreadable list throws: it must not read as "all gone". */
export function processTable() {
  const table = readProcessTable();
  if (!table.some((row) => row.pid === process.pid)) throw new Error('the process list could not be read');
  return table;
}

/** Output of a list command that ran to its end; a cut-off or failed one throws. */
function listed(r) {
  if (r.error || r.status !== 0) throw new Error(`the process list could not be read: ${r.error?.message ?? `exit ${r.status}`}`);
  return r.stdout ?? '';
}

function readProcessTable() {
  if (WIN) {
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CommandLine)" }'],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    return listed(r).split(/\r?\n/).filter(Boolean).map((l) => { const [pid, ppid, ...c] = l.split('\t'); return { pid: Number(pid), ppid: Number(ppid), cmd: c.join('\t') }; });
  }
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return listed(r).split('\n').filter((l) => l.trim()).map((l) => { const m = l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/); return m ? { pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] } : null; }).filter(Boolean);
}

/** The pids below `root` (not `root` itself). */
export function descendants(root, table = processTable()) {
  const out = [];
  const queue = [root];
  while (queue.length) {
    const p = queue.shift();
    for (const row of table) if (row.ppid === p && row.pid !== root && !out.includes(row.pid)) { out.push(row.pid); queue.push(row.pid); }
  }
  return out;
}

/** Wait (bounded) until none of `pids`, nor anything below them or below `root`, runs any more; what is left. */
export async function waitGone(pids, root, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const table = processTable();
    const watch = new Set([...pids, ...descendants(root, table)]);
    for (const pid of [...watch]) for (const d of descendants(pid, table)) watch.add(d);
    const left = table.filter((row) => watch.has(row.pid));
    if (!left.length || Date.now() > end) return left;
    await sleep(500);
  }
}

/**
 * Wait (bounded) until every process of the stopped gateway is gone, then remove its data folder. `pids`: the processes
 * below the supervisor, taken before the stop; `root`: the supervisor. Returns the processes that outlived `ms`, for the
 * caller to fail on (nothing of a gateway may outlive its stop); they are ended here, so they disturb no later step.
 */
export async function removeDataDirOnceStopped(dir, pids, root, ms = 20_000) {
  const left = await waitGone([root, ...pids], root, ms);
  if (left.length) {
    for (const p of left) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } }
    await waitGone(left.map((p) => p.pid), root, 5_000);
  }
  // Windows can hold a handle for a moment after the process is gone.
  for (const end = Date.now() + 10_000; ;) {
    try { rmSync(dir, { recursive: true, force: true }); break; } catch (err) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(err.code) || Date.now() > end) throw err;
      await sleep(250);
    }
  }
  return left.map((p) => `${p.pid} ${p.cmd}`);
}

/**
 * True when all that is left is a connector install: `npm-cli.js ci --ignore-scripts …` and the console window Windows gives it.
 * Any other npm command, a gateway half or a connector is not this case.
 */
export function onlyConnectorInstall(left) {
  const install = (p) => /[\\/]npm-cli\.js"?\s+ci\s+--ignore-scripts(\s|$)/.test(p);
  return left.some(install) && left.every((p) => install(p) || /[\\/]conhost\.exe"?(\s|$)/i.test(p));
}
