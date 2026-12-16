// What an agent adapter must provide for remote control: stream a turn, and block on `ask` before acting.
import { spawn, type ChildProcess } from 'node:child_process';
import { JsonLines } from '../../agent/adapters';
import type { AgentKind, ApprovalRequest, Decision, MachineEvent, PermissionMode } from '../protocol';

export interface TurnContext {
  text: string; cwd: string; mode: PermissionMode;
  /** The agent's own session or thread id from an earlier turn; '' for a new conversation. */
  providerSession: string;
  /** Aborted to mean "stop now" (Stop button, disconnect). */
  signal: AbortSignal;
  emit(event: MachineEvent): void;
  ask(request: Omit<ApprovalRequest, 'id'>): Promise<Decision>;
}
/** One per remote session. `turn` resolves once the agent has finished. */
export interface Driver { turn(context: TurnContext): Promise<void>; close(): Promise<void> }
export interface DriverEnv { sessionId: string; dataDir: string }
export type DriverFactory = (agent: AgentKind, env: DriverEnv) => Driver;

/** Agents run with the same environment as your terminal, minus this tool's own settings and tokens. */
export function agentEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('DAC_'))), ...extra };
}

/** A child process that speaks one JSON object per line, killed with its whole process group. */
export class JsonProcess {
  private child: ChildProcess;
  private done = false;
  readonly closed: Promise<void>;
  constructor(binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, onMessage: (message: any) => void, onExit: (reason: string) => void) {
    this.child = spawn(binary, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', shell: false });
    let stderr = '';
    const parser = new JsonLines(onMessage);
    this.child.stdout!.on('data', chunk => { try { parser.push(chunk); } catch { this.kill(); } });
    this.child.stderr!.on('data', chunk => { stderr = (stderr + chunk).slice(-600); });
    this.child.stdin!.on('error', () => {});
    this.closed = new Promise(resolve => {
      const finish = (reason: string) => { if (this.done) return; this.done = true; onExit(reason); resolve(); };
      this.child.once('error', error => finish(`could not start: ${error.message}`));
      this.child.once('close', code => finish(`exited with code ${code}${stderr.trim() ? `: ${stderr.trim().split('\n').pop()}` : ''}`));
    });
  }
  write(message: unknown) { if (!this.done) this.child.stdin!.write(JSON.stringify(message) + '\n'); }
  private kill(signal: NodeJS.Signals = 'SIGTERM') {
    if (this.done || !this.child.pid) return;
    try { if (process.platform === 'win32') this.child.kill(signal); else process.kill(-this.child.pid, signal); } catch { /* already gone */ }
  }
  async close() {
    if (this.done) return;
    this.child.stdin!.end(); this.kill();
    const force = setTimeout(() => this.kill('SIGKILL'), 3000);
    await this.closed; clearTimeout(force);
  }
}
