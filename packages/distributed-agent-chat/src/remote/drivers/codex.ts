// Codex through `codex app-server` (JSON-RPC over stdio), the interface its own remote clients use.
// Shapes follow `codex app-server generate-ts` from codex-cli 0.174.
import { clip, limits, type PermissionMode, type Question, type ToolEvent } from '../protocol';
import { agentEnvironment, JsonProcess, type Driver, type TurnContext } from './types';

const policies: Record<PermissionMode, { approvalPolicy: string; sandbox: string }> = {
  full: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
  default: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
  acceptEdits: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  plan: { approvalPolicy: 'on-request', sandbox: 'read-only' },
};
const decisions = { allow: 'accept', allow_session: 'acceptForSession', deny: 'decline' } as const;

function describeItem(item: any): Omit<ToolEvent, 'status'> | undefined {
  if (item?.type === 'commandExecution') return { id: item.id, name: 'shell', title: item.command, detail: item.aggregatedOutput || item.command };
  if (item?.type === 'fileChange') return { id: item.id, name: 'edit', title: (item.changes ?? []).map((c: any) => c.path).join(', '), detail: (item.changes ?? []).map((c: any) => `${c.path}\n${c.diff}`).join('\n\n') };
  if (item?.type === 'mcpToolCall') return { id: item.id, name: `${item.server}.${item.tool}`, title: item.tool, detail: JSON.stringify(item.arguments ?? {}, null, 2) };
  if (item?.type === 'webSearch') return { id: item.id, name: 'web search', title: item.query ?? '', detail: '' };
}

export function codexDriver(binary: string, baseArgs: string[] = ['app-server']): Driver {
  let rpc: JsonProcess | undefined;
  let thread = '', turnId = '', mode: PermissionMode | undefined, nextId = 0;
  let context: TurnContext | undefined;
  let usage: any;
  let settle: { resolve(): void; reject(error: Error): void } | undefined;
  const calls = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  const items = new Map<string, any>();

  function call(method: string, params: unknown): Promise<any> {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      if (!rpc) return reject(Error('Codex is not running'));
      calls.set(id, { resolve, reject }); rpc.write({ id, method, params });
    });
  }
  function lost(reason: string) {
    rpc = undefined;
    const error = Error(`Codex app-server ${reason}`);
    for (const pending of calls.values()) pending.reject(error);
    calls.clear(); settle?.reject(error);
  }
  async function answer(method: string, params: any): Promise<unknown> {
    const ctx = context!;
    if (method === 'item/commandExecution/requestApproval') {
      const detail = [params.command, params.cwd && `in ${params.cwd}`, params.reason, params.networkApprovalContext && `network: ${JSON.stringify(params.networkApprovalContext)}`].filter(Boolean).join('\n\n');
      const d = await ctx.ask({ type: 'tool', tool: 'shell', title: params.command || params.reason || 'Run a command', detail, canAllowSession: true });
      return { decision: decisions[d.decision] };
    }
    if (method === 'item/fileChange/requestApproval') {
      const item = describeItem(items.get(params.itemId));
      const d = await ctx.ask({ type: 'tool', tool: 'edit', title: item?.title || 'Edit files', detail: [params.reason, item?.detail].filter(Boolean).join('\n\n'), canAllowSession: true });
      return { decision: decisions[d.decision] };
    }
    if (method === 'item/tool/requestUserInput') {
      const questions: Question[] = (params.questions ?? []).map((q: any) => ({ id: q.id, header: q.header ?? '', question: q.question, multi: false, options: q.options ?? [] }));
      const d = await ctx.ask({ type: 'question', tool: 'codex', title: 'Codex has a question', detail: '', questions, canAllowSession: false });
      return { answers: d.decision === 'deny' ? {} : Object.fromEntries(Object.entries(d.answers ?? {}).map(([id, value]) => [id, { answers: [value] }])) };
    }
    if (method === 'item/permissions/requestApproval') {
      const d = await ctx.ask({ type: 'tool', tool: 'permissions', title: params.reason || 'Grant more access', detail: JSON.stringify(params.permissions, null, 2), canAllowSession: true });
      return { permissions: d.decision === 'deny' ? {} : params.permissions, scope: d.decision === 'allow_session' ? 'session' : 'turn' };
    }
    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      const d = await ctx.ask({ type: 'tool', tool: 'codex', title: Array.isArray(params.command) ? params.command.join(' ') : 'Apply a patch', detail: JSON.stringify(params, null, 2), canAllowSession: true });
      return { decision: d.decision === 'deny' ? { denied: { rejection: d.message || 'Denied from remote control' } } : d.decision === 'allow_session' ? 'approved_for_session' : 'approved' };
    }
    if (method === 'mcpServer/elicitation/request') return { action: 'decline', content: null, _meta: null };
    throw Error('Not supported by remote control');
  }
  function receive(message: any) {
    if (message.method && message.id !== undefined) {
      const target = rpc;
      answer(message.method, message.params).then(result => target?.write({ id: message.id, result }),
        error => target?.write({ id: message.id, error: { code: -32601, message: (error as Error).message } }));
      return;
    }
    if (!message.method) {
      const pending = calls.get(message.id); if (!pending) return;
      calls.delete(message.id);
      if (message.error) pending.reject(Error(message.error.message || 'Codex request failed')); else pending.resolve(message.result);
      return;
    }
    const ctx = context, p = message.params ?? {};
    if (!ctx || (p.threadId && thread && p.threadId !== thread)) return; // subagent threads report on their own ids
    if (message.method === 'turn/started') turnId = p.turn?.id ?? turnId;
    else if (message.method === 'item/agentMessage/delta') ctx.emit({ kind: 'text', data: { text: p.delta } });
    else if (message.method === 'item/started' || message.method === 'item/completed') {
      const completed = message.method === 'item/completed';
      if (p.item?.type === 'agentMessage') { if (completed) ctx.emit({ kind: 'message', data: {} }); return; }
      items.set(p.item?.id, p.item);
      const tool = describeItem(p.item); if (!tool) return;
      const failed = completed && (['failed', 'declined'].includes(p.item.status) || (typeof p.item.exitCode === 'number' && p.item.exitCode !== 0));
      ctx.emit({ kind: 'tool', data: { ...tool, title: clip(tool.title, limits.title), detail: clip(tool.detail, limits.detail), status: !completed ? 'running' : failed ? 'error' : 'ok' } });
    } else if (message.method === 'thread/tokenUsage/updated') usage = p.tokenUsage?.last;
    else if (message.method === 'error' && !p.willRetry) ctx.emit({ kind: 'note', data: { text: p.error?.message ?? 'Codex reported an error' } });
    else if (message.method === 'turn/completed') {
      if (usage) ctx.emit({ kind: 'usage', data: { input: usage.inputTokens, output: usage.outputTokens, cached: usage.cachedInputTokens, ms: p.turn?.durationMs ?? undefined } });
      if (p.turn?.status === 'failed') settle?.reject(Error(p.turn.error?.message || 'Codex turn failed')); else settle?.resolve();
    }
  }
  async function stop() { const running = rpc; rpc = undefined; await running?.close(); }

  return {
    async turn(ctx) {
      context = ctx; usage = undefined; turnId = '';
      if (rpc && mode !== ctx.mode) await stop();
      if (!rpc) {
        const started: JsonProcess = new JsonProcess(binary, baseArgs, ctx.cwd, agentEnvironment(), receive, reason => { if (rpc === started) lost(reason); });
        rpc = started; mode = ctx.mode;
        await call('initialize', { clientInfo: { name: 'dac_remote', title: 'DAC remote control', version: '0.1.0' }, capabilities: null });
        rpc!.write({ method: 'initialized' });
        const settings = { cwd: ctx.cwd, ...policies[ctx.mode] };
        const resume = thread || ctx.providerSession;
        const opened = resume ? await call('thread/resume', { threadId: resume, ...settings }) : await call('thread/start', settings);
        thread = opened.thread.id;
      }
      ctx.emit({ kind: 'meta', data: { providerSession: thread } });
      const finished = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
      finished.catch(() => {});
      let force: NodeJS.Timeout | undefined;
      const interrupt = () => {
        if (turnId) call('turn/interrupt', { threadId: thread, turnId }).catch(() => {});
        force = setTimeout(() => { settle?.resolve(); void stop(); }, 5000);
      };
      try {
        const opened = await call('turn/start', { threadId: thread, input: [{ type: 'text', text: ctx.text, text_elements: [] }] });
        turnId ||= opened.turn.id;
        if (ctx.signal.aborted) interrupt(); else ctx.signal.addEventListener('abort', interrupt, { once: true });
        await finished;
      } finally {
        ctx.signal.removeEventListener('abort', interrupt); clearTimeout(force); settle = undefined; items.clear();
        // Interrupting a turn leaves Codex's background terminals running. Stop means stop, so the process goes
        // with them; the next message starts a new one and resumes the thread.
        if (ctx.signal.aborted) await stop();
      }
    },
    close: stop,
  };
}
