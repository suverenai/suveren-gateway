/**
 * The stdio transport for a shipped connector started through the loader (connector-runner.ts): the MCP SDK's
 * StdioClientTransport, plus a pipe on file descriptor 3 that carries the connector's credentials once and is then closed.
 *
 * The SDK transport spawns with stdio 0-2 only and offers no way to add a descriptor, so this is its start/send/close with
 * that one difference; message framing is the SDK's own (ReadBuffer, serializeMessage). No shell, no search path: the
 * command is the absolute path of the Node running the gateway.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { PassThrough, type Stream } from 'node:stream';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { SECRETS_FD, SECRETS_FD_VAR } from './connector-runner';

export interface PipedStdioParams {
  command: string;
  args: string[];
  /** The environment: no credentials in it. */
  env: Record<string, string>;
  /** The credentials, written to fd 3 as one JSON object. */
  secrets: Record<string, string>;
  maxBufferSize?: number;
}

/** What integration-manager.ts needs of either transport. */
export type ConnectorTransport = Transport & { readonly stderr: Stream | null };

export class PipedStdioTransport implements Transport {
  private process?: ChildProcess;
  private readonly readBuffer: ReadBuffer;
  private readonly stderrStream = new PassThrough();
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(private readonly params: PipedStdioParams) {
    this.readBuffer = new ReadBuffer({ maxBufferSize: params.maxBufferSize });
  }

  get stderr(): Stream { return this.stderrStream; }
  get pid(): number | null { return this.process?.pid ?? null; }

  async start(): Promise<void> {
    if (this.process) throw new Error('PipedStdioTransport already started');
    return new Promise((resolve, reject) => {
      const child = spawn(this.params.command, this.params.args, {
        env: { ...this.params.env, [SECRETS_FD_VAR]: String(SECRETS_FD) },
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      this.process = child;
      child.on('error', (error) => { reject(error); this.onerror?.(error); });
      child.on('spawn', () => {
        const pipe = child.stdio[SECRETS_FD] as NodeJS.WritableStream | null;
        if (pipe) {
          (pipe as unknown as { on: (e: string, f: () => void) => void }).on('error', () => {}); // died before reading: its exit says so
          pipe.end(JSON.stringify(this.params.secrets));
        }
        resolve();
      });
      child.on('close', () => { this.process = undefined; this.onclose?.(); });
      child.stdin?.on('error', (error) => this.onerror?.(error));
      child.stdout?.on('data', (chunk: Buffer) => {
        try { this.readBuffer.append(chunk); this.processReadBuffer(); } catch (error) {
          this.onerror?.(error as Error);
          this.close().catch(() => {});
        }
      });
      child.stdout?.on('error', (error) => this.onerror?.(error));
      child.stderr?.pipe(this.stderrStream);
    });
  }

  private processReadBuffer(): void {
    for (;;) {
      try {
        const message = this.readBuffer.readMessage();
        if (message === null) break;
        this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(error as Error);
      }
    }
  }

  async close(): Promise<void> {
    const proc = this.process;
    if (proc) {
      this.process = undefined;
      const closed = new Promise<void>((r) => proc.once('close', () => r()));
      const wait = () => Promise.race([closed, new Promise<void>((r) => setTimeout(r, 2000).unref())]);
      try { proc.stdin?.end(); } catch { /* ignore */ }
      await wait();
      if (proc.exitCode === null) { try { proc.kill('SIGTERM'); } catch { /* ignore */ } await wait(); }
      if (proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
    }
    this.readBuffer.clear();
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve) => {
      if (!this.process?.stdin) throw new Error('Not connected');
      if (this.process.stdin.write(serializeMessage(message))) resolve();
      else this.process.stdin.once('drain', () => resolve());
    });
  }
}
