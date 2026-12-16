// The machine side of remote control (`dac rc`): registers one folder, long-polls the coordinator for work,
// runs agents locally and reports back. All connections are outbound; code and credentials never leave this machine.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { clip, isProjectName, isProviderSession, limits, oneOf, permissionModes,
  type ApprovalRequest, type Command, type Decision, type EnvironmentInfo, type MachineEvent, type PromptData } from './protocol';
import type { Driver, DriverFactory } from './drivers/types';

const exec = promisify(execFile);
const git = async (directory: string, ...args: string[]) => (await exec('git', ['-C', directory, ...args], { timeout: 60_000 })).stdout.trim();

export class ApiError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export async function api(server: string, token: string, path: string, body?: unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<any> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
  const response = await fetch(server + path, {
    method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data: any = await response.json().catch(() => ({}));
  // HTTP/2 replies carry no status text, and a proxy's error page is not JSON.
  if (!response.ok) throw new ApiError(response.status, data.error || response.statusText || `HTTP ${response.status}`);
  return data;
}

// Whether a path, with links resolved, stays inside the served folder.
async function within(root: string, path: string) {
  const [top, target] = await Promise.all([realpath(root), realpath(path).catch(() => '')]);
  return target === top || target.startsWith(top.endsWith(sep) ? top : top + sep);
}
export async function listProjects(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || !isProjectName(entry.name)) continue;
    if (entry.isDirectory() || entry.isSymbolicLink() && await within(directory, join(directory, entry.name)) && (await stat(join(directory, entry.name))).isDirectory()) found.push(entry.name);
  }
  return found.sort().slice(0, 500);
}
export const isGitFolder = (directory: string) => git(directory, 'rev-parse', '--is-inside-work-tree').then(out => out === 'true', () => false);

export interface MachineOptions {
  server: string; token: string; info: EnvironmentInfo; dataDir: string; drivers: DriverFactory;
  /** Recomputes `info` while running, so new project folders show up. */
  refresh?: () => Promise<EnvironmentInfo>;
  log?: (line: string) => void; onReady?: (environment: string) => void;
  retryMs?: number; pollTimeoutMs?: number; idleMs?: number; refreshMs?: number; stopGraceMs?: number;
}
interface Live {
  /** `machine:project`, the same address the browser shows, for log lines. */
  label: string;
  queue: PromptData[]; running: boolean; closed: boolean; providerSession: string;
  asks: Map<string, (decision: Decision) => void>;
  driver?: Driver; turn?: AbortController; idle?: NodeJS.Timeout; work?: Promise<void>;
}

/** Rejects `ms` after `signal` aborts: an agent that ignores "stop" gets torn down instead of lingering. */
function deadline(signal: AbortSignal, ms: number) {
  let timer: NodeJS.Timeout | undefined, listener = () => {};
  const expired = new Promise<never>((_, reject) => {
    listener = () => { timer = setTimeout(() => reject(Error('The agent did not stop in time')), ms); };
    if (signal.aborted) listener(); else signal.addEventListener('abort', listener, { once: true });
  });
  return { expired, clear() { clearTimeout(timer); signal.removeEventListener('abort', listener); } };
}

export async function runMachine(options: MachineOptions, signal: AbortSignal): Promise<void> {
  const instance = randomUUID(), log = options.log ?? (() => {}), retryMs = options.retryMs ?? 1000;
  let info = options.info, environment = '';
  const fatal = new AbortController();
  const live = AbortSignal.any([signal, fatal.signal]); // aborted: take no more work
  const reporting = new AbortController();              // stays open while winding down
  const sessions = new Map<string, Live>();
  const call = (path: string, body?: unknown, extra?: { signal?: AbortSignal; timeoutMs?: number }) => api(options.server, options.token, path, body, extra);

  async function register(abort: AbortSignal) { environment = (await call('/api/machine/environments', { instance, info }, { signal: abort })).env; }
  async function retrying<T>(what: string, abort: AbortSignal, work: () => Promise<T>): Promise<T> {
    for (let wait = retryMs, warned = false; ; wait = Math.min(wait * 2, 30_000)) {
      try { const result = await work(); if (warned) log('Reconnected'); return result; }
      catch (e) {
        if (abort.aborted) throw e;
        if (e instanceof ApiError && [400, 401, 409].includes(e.status)) {
          fatal.abort(new ApiError(e.status, e.status === 401 ? 'This machine is unknown to the server or was revoked. Run `dac pair` again.' : e.message));
          reporting.abort(); throw e;
        }
        if (e instanceof ApiError && e.status === 404) await register(abort).catch(() => {}); // the folder was removed in the browser
        if (!warned) { log(`${what} failed (${(e as Error).message}), retrying`); warned = true; }
        await delay(wait, undefined, { signal: abort });
      }
    }
  }

  // ---- reporting: ordered, batched, resent until acknowledged ----
  const outbox: { n: number; session: string; kind: string; data: any; sent?: boolean }[] = [];
  let counter = 0, draining = false, wakeSender = () => {};
  function emit(session: string, event: MachineEvent) {
    const last = outbox[outbox.length - 1];
    if (event.kind === 'text' && last && !last.sent && last.kind === 'text' && last.session === session && last.data.text.length + event.data.text.length <= 16_000) last.data = { text: last.data.text + event.data.text };
    else if (event.kind === 'text' && event.data.text.length > 32_000) for (let i = 0; i < event.data.text.length; i += 32_000) outbox.push({ n: ++counter, session, kind: 'text', data: { text: event.data.text.slice(i, i + 32_000) } });
    else outbox.push({ n: ++counter, session, kind: event.kind, data: event.data });
    wakeSender();
  }
  async function sender() {
    while (!reporting.signal.aborted) {
      if (!outbox.length) {
        if (draining) return;
        await new Promise<void>(resolve => { wakeSender = resolve; });
        continue;
      }
      await delay(50);
      const batch: typeof outbox = []; let size = 0;
      for (const e of outbox) {
        size += JSON.stringify(e.data).length + 100;
        if (batch.length && (batch.length >= limits.batch || size > limits.body / 2)) break;
        e.sent = true; batch.push(e);
      }
      try {
        await retrying('Sending output', reporting.signal, () => call(`/api/machine/environments/${environment}/events`,
          { instance, events: batch.map(({ n, session, kind, data }) => ({ n, session, kind, data })) }, { signal: reporting.signal }));
      } catch { return; }
      outbox.splice(0, batch.length);
    }
  }

  // ---- turns ----
  let active = 0;
  const waiting: (() => void)[] = [];
  const acquire = () => active < info.capacity ? (active++, Promise.resolve()) : new Promise<void>(resolve => waiting.push(resolve));
  const release = () => { const next = waiting.shift(); if (next) next(); else active--; };
  async function discard(s: Live) { const driver = s.driver; s.driver = undefined; await driver?.close().catch(() => {}); }

  // The coordinator's choices are re-checked here: this machine decides what may run on it.
  async function workspace(session: string, p: PromptData): Promise<{ cwd: string; branch?: string }> {
    if (!info.agents.includes(p.agent) || !oneOf(permissionModes, p.mode)) throw Error('That agent or permission mode is not offered here');
    if (!isProjectName(p.project) || p.project && !info.projects.includes(p.project) || !/^[A-Za-z0-9-]{1,64}$/.test(session)) throw Error('Unknown project folder. Choose a project from the list.');
    const base = p.project ? join(info.dir, p.project) : info.dir;
    if (!(await stat(base)).isDirectory()) throw Error('That folder no longer exists. Choose another folder.');
    if (p.project && !await within(info.dir, base)) throw Error('That folder is outside the served folder. Choose another folder.');
    if (p.spawn !== 'worktree') return { cwd: base };
    const top = await git(base, 'rev-parse', '--show-toplevel').catch(() => { throw Error('A worktree needs a git repository; start the session with same-dir'); });
    const tree = join(options.dataDir, 'worktrees', session), branch = `dac/${session.slice(0, 8)}`;
    if (!existsSync(tree)) {
      await mkdir(join(options.dataDir, 'worktrees'), { recursive: true });
      await git(top, 'worktree', 'add', '-b', branch, tree, 'HEAD').catch(() => git(top, 'worktree', 'add', tree, branch));
    }
    return { cwd: join(tree, relative(await realpath(top), await realpath(base))), branch };
  }
  function ask(session: string, s: Live, abort: AbortSignal, request: Omit<ApprovalRequest, 'id'>): Promise<Decision> {
    const id = randomUUID();
    return new Promise(resolve => {
      if (abort.aborted) return resolve({ decision: 'deny', message: 'Stopped' });
      const settle = (decision: Decision) => {
        if (!s.asks.delete(id)) return;
        abort.removeEventListener('abort', stopped); resolve(decision);
        if (!abort.aborted && !s.asks.size) emit(session, { kind: 'status', data: { status: 'working' } });
      };
      const stopped = () => { emit(session, { kind: 'resolved', data: { id, decision: 'cancelled' } }); settle({ decision: 'deny', message: 'Stopped' }); };
      s.asks.set(id, settle); abort.addEventListener('abort', stopped, { once: true });
      emit(session, { kind: 'approval', data: { ...request, id, title: clip(request.title, limits.title), detail: clip(request.detail, limits.detail) } });
      log(`${s.label}  needs you: ${clip(request.title.replace(/\s+/g, ' '), 80)}`);
    });
  }
  async function runTurn(session: string, s: Live, p: PromptData) {
    const controller = new AbortController(), stop = () => controller.abort();
    s.turn = controller;
    if (live.aborted) stop(); else live.addEventListener('abort', stop, { once: true });
    const limit = deadline(controller.signal, options.stopGraceMs ?? 10_000);
    const finishStopped = () => {
      emit(session, { kind: 'note', data: { text: live.aborted ? 'The machine disconnected, so the turn was stopped.' : 'Stopped' } });
      emit(session, { kind: 'status', data: { status: 'idle' } });
      log(`${s.label}  stopped`);
    };
    s.label = `${info.name}:${p.project || basename(info.dir)}`;
    emit(session, { kind: 'status', data: { status: 'working' } });
    log(`${s.label}  ${p.agent}  ${clip(p.text.replace(/\s+/g, ' '), 60)}`);
    try {
      const place = await workspace(session, p);
      emit(session, { kind: 'meta', data: { cwd: place.cwd, branch: place.branch ?? '' } });
      s.driver ??= options.drivers(p.agent, { sessionId: session, dataDir: options.dataDir });
      const turn = s.driver.turn({
        text: p.text, cwd: place.cwd, mode: p.mode, providerSession: s.providerSession || (isProviderSession(p.providerSession) ? p.providerSession : ''), signal: controller.signal,
        emit: event => { if (event.kind === 'meta' && event.data.providerSession) s.providerSession = event.data.providerSession; emit(session, event); },
        ask: request => ask(session, s, controller.signal, request),
      });
      await Promise.race([turn, limit.expired]);
      if (controller.signal.aborted) finishStopped();
      else { emit(session, { kind: 'status', data: { status: 'idle' } }); log(`${s.label}  done`); }
    } catch (e) {
      if (controller.signal.aborted) finishStopped();
      else { emit(session, { kind: 'status', data: { status: 'error', error: clip((e as Error).message, 1500) } }); log(`${s.label}  failed: ${clip((e as Error).message, 200)}`); }
      await discard(s); // the next message starts a fresh process and resumes the conversation
    } finally {
      limit.clear(); live.removeEventListener('abort', stop); s.turn = undefined;
      for (const settle of [...s.asks.values()]) settle({ decision: 'deny', message: 'The turn ended' });
    }
  }
  function pump(session: string, s: Live) {
    if (s.running) return;
    s.running = true; clearTimeout(s.idle);
    s.work = (async () => {
      while (s.queue.length && !s.closed) {
        await acquire();
        try { const next = s.queue.shift(); if (next && !s.closed) await runTurn(session, s, next); }
        finally { release(); }
      }
    })().finally(() => {
      s.running = false;
      if (s.closed) return;
      if (s.queue.length) pump(session, s); // arrived while the last turn was wrapping up
      else s.idle = setTimeout(() => void discard(s), options.idleMs ?? 30 * 60_000).unref();
    });
  }
  function dispatch(command: Command) {
    let s = sessions.get(command.session);
    if (command.type === 'prompt') {
      if (!s) sessions.set(command.session, s = { label: '', queue: [], running: false, closed: false, providerSession: '', asks: new Map() });
      s.queue.push(command.data); pump(command.session, s);
    } else if (command.type === 'decision') {
      const decision = command.data.decision === 'allow' || command.data.decision === 'allow_session' ? command.data.decision : 'deny';
      s?.asks.get(command.data.approval)?.({ ...command.data, decision });
    }
    else if (command.type === 'interrupt') {
      if (s) s.queue.length = 0;
      if (s?.turn) s.turn.abort(); else emit(command.session, { kind: 'status', data: { status: 'idle' } });
    } else if (command.type === 'close' && s) {
      const closing = s; closing.closed = true; closing.queue.length = 0; closing.turn?.abort(); clearTimeout(closing.idle);
      sessions.delete(command.session);
      void Promise.resolve(closing.work).finally(() => discard(closing));
    }
  }

  let sent: Promise<void> | undefined, refresher: NodeJS.Timeout | undefined;
  try {
    await retrying('Registering', live, () => register(live));
    sent = sender();
    options.onReady?.(environment);
    if (options.refresh) refresher = setInterval(async () => {
      try {
        const next = await options.refresh!();
        if (JSON.stringify(next) !== JSON.stringify(info)) { info = next; await register(live); }
      } catch { /* the next tick tries again */ }
    }, options.refreshMs ?? 60_000).unref();
    for (let after = 0; !live.aborted;) {
      const { commands } = await retrying('Contacting the server', live, () => call(
        `/api/machine/environments/${environment}/commands?instance=${instance}&after=${after}`, undefined, { signal: live, timeoutMs: options.pollTimeoutMs ?? 40_000 }));
      for (const command of commands as Command[]) { after = command.id; dispatch(command); }
    }
  } catch (e) {
    if (!live.aborted) throw e;
  } finally {
    clearInterval(refresher);
    const all = [...sessions.values()];
    for (const [id, s] of sessions) {
      clearTimeout(s.idle);
      if (s.queue.length && !s.turn) emit(id, { kind: 'status', data: { status: 'idle' } });
      s.closed = true; s.queue.length = 0; s.turn?.abort();
    }
    await Promise.allSettled(all.map(s => s.work));
    await Promise.allSettled(all.map(discard));
    draining = true; wakeSender();
    if (!fatal.signal.aborted && environment) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([sent, new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); })]);
      clearTimeout(timer);
      await call(`/api/machine/environments/${environment}/offline`, { instance }, { timeoutMs: 3000 }).catch(() => {});
    }
    reporting.abort(); wakeSender();
    if (fatal.signal.aborted) throw fatal.signal.reason;
  }
}
