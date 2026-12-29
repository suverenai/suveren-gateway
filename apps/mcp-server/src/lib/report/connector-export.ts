/**
 * Runs a report system's own `export` CLI and returns its parsed JSON. Which
 * command that is comes from the connector's manifest: the system's
 * `report.system` names it, `mcp.command` is the bin (systems.ts).
 *
 * Deliberately NOT a database read: the gateway has no SQLite client and must
 * not grow one just to read a report (work-plan "evidence-backed reports",
 * progress note 2026-10-05: "the gateway opens no SQLite itself — no native
 * modules"). `erp-mcp`/`crm-mcp`/`email-mcp` each ship a local operator
 * command — `<bin> export` — that is NOT an MCP tool (so the agent under
 * test can never reach it) and prints the connector's own authoritative
 * export as JSON on stdout (hap-erp-mcp/hap-crm-mcp/hap-email-mcp
 * `src/cli.ts`, read 2026-10-05). This module shells out to exactly that,
 * the same way `integration-manager.ts` spawns these same connectors as MCP
 * servers: same `SUVEREN_INTEGRATIONS_DIR/node_modules/.bin` on PATH, same
 * `HAP_DATA_DIR` the connector's `db.ts` reads its SQLite path from.
 *
 * `erp-mcp`/`crm-mcp`/`email-mcp` only run their CLI branch when invoked with
 * extra argv (`index.ts`: "argv.length > 2" -> runCli, else start the MCP
 * server) — passing exactly `['export']` here is what selects that branch.
 */
import { execFile } from 'node:child_process';
import { inheritedConnectorEnv } from '../connector-env';
import { delimiter, dirname } from 'node:path';
import type { ExportSystem, RunConnectorExport } from './types';
import { reportSystem } from './systems';
import { checkShippedProgramForStart } from '../shipped-files';
import { connectorRunnerCommand } from '../connector-runner';

export interface ConnectorExportConfig {
  /** `SUVEREN_INTEGRATIONS_DIR/node_modules/.bin` — where the connector's
   *  installed bin shim lives (see integration-manager.ts `INTEGRATIONS_BIN`). */
  integrationsBinDir: string | (() => string);
  /** `HAP_DATA_DIR` — the gateway's `SUVEREN_DATA_DIR`, the same value
   *  integration-manager.ts injects when it spawns these connectors as MCP
   *  servers, so `<bin> export` reads the SAME SQLite file the live
   *  connector writes to. */
  dataDir: string;
  /** Override a system's bin name — tests only; production uses the bin
   *  its connector's manifest declares (`mcp.command`). */
  binNames?: Partial<Record<ExportSystem, string>>;
  timeoutMs?: number;
}

export class ConnectorExportError extends Error {
  constructor(message: string, public readonly system: ExportSystem, public readonly cause?: unknown) {
    super(message);
    this.name = 'ConnectorExportError';
  }
}

function execFileAsync(
  command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; shell: boolean },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

/**
 * Builds the real `RunConnectorExport` the report verifier is given in
 * production. Kept separate from `verifyReport` itself (which only takes the
 * already-built function via `ReportSources.runExport`) so every other path
 * — all unit tests, and the gateway's actual report tool once it exists — can
 * supply whatever implementation fits without this module caring which.
 */
export function createConnectorExportRunner(config: ConnectorExportConfig): RunConnectorExport {
  return async (system: ExportSystem): Promise<unknown> => {
    const bin = config.binNames?.[system] ?? reportSystem(system)?.command;
    if (!bin) {
      throw new ConnectorExportError(`no connector declares the report system "${system}"`, system);
    }
    // Read once: the folder that is checked, put on PATH and run from is the same one.
    const binDir = typeof config.integrationsBinDir === 'function' ? config.integrationsBinDir() : config.integrationsBinDir;
    // The same allowlist a running connector gets (connector-env.ts): never the gateway's own secrets or tokens.
    const env: NodeJS.ProcessEnv = {
      ...inheritedConnectorEnv(process.env),
      PATH: [binDir, process.env.PATH ?? ''].join(delimiter),
      HAP_DATA_DIR: config.dataDir,
    };

    // The same file check as before a connector starts (shipped-files.ts): <root>/node_modules/.bin -> <root>.
    const shipped = await checkShippedProgramForStart({ binName: bin }, dirname(dirname(binDir)));
    if (shipped.reason) throw new ConnectorExportError(`${bin} export was not run: ${shipped.reason}`, system);

    let stdout: string;
    try {
      // `shell: true` only on Windows, where the installed shim is a `.cmd`
      // file node's `execFile` cannot exec directly. Safe here specifically
      // because `bin` comes from a loaded manifest's `mcp.command` — the same
      // command integration-manager.ts spawns as the MCP server — (or a fixed
      // test override), looked up by a DECLARED system only, and the only argument is the
      // literal string "export" — neither is ever user- or AI-controlled, so
      // there is nothing for shell interpolation to exploit (contrast
      // integration-manager.ts's CVE-2024-27980 note, which is about NOT
      // using a shell when arguments ARE externally influenced).
      // A shipped connector runs by the full path of the file that was checked (never a name found in the current folder or on
      // PATH). On Windows that is quoted for the shell; the path comes from the tree's own folder, not from outside.
      // A checked shipped connector runs its own file through the same loader as an MCP start (connector-runner.ts; no
      // credentials, so no pipe): by the Node running the gateway, no shell, no shim.
      const run = shipped.entry ? connectorRunnerCommand(shipped.entry, ['export']) : null;
      const command = run ? run.command : shipped.command ? (process.platform === 'win32' ? `"${shipped.command}"` : shipped.command) : bin;
      const result = await execFileAsync(command, run ? run.args : ['export'], {
        env,
        timeout: config.timeoutMs ?? 15_000,
        maxBuffer: 64 * 1024 * 1024,
        shell: !run && process.platform === 'win32',
      });
      stdout = result.stdout;
    } catch (err) {
      throw new ConnectorExportError(
        `${bin} export failed: ${err instanceof Error ? err.message : String(err)}`,
        system,
        err,
      );
    }

    try {
      return JSON.parse(stdout);
    } catch (err) {
      throw new ConnectorExportError(
        `${bin} export did not print valid JSON on stdout`,
        system,
        err,
      );
    }
  };
}
