// Pi through `pi --mode rpc`. Pi has no permission prompts of its own, so pi-approval.ts adds them as an extension.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { clip, limits, type PermissionMode } from '../protocol';
import { agentEnvironment, JsonProcess, type Driver, type DriverEnv, type TurnContext } from './types';

const approvalMarker = 'dac-approval ';
const toolTitle = (name: string, args: any) => String(args?.command ?? args?.path ?? args?.file_path ?? args?.pattern ?? name);

export function piDriver(binary: string, extension: string, env: DriverEnv, baseArgs: string[] = []): Driver {
  let rpc: JsonProcess | undefined;
  let mode: PermissionMode | undefined, sessionId = '', counter = 0, failure = '', streamed = false;
  let context: TurnContext | undefined;
  let totals = { input: 0, output: 0, cached: 0, cost: 0 };
  let settle: { resolve(): void; reject(error: Error): void } | undefined;
  const calls = new Map<string, { resolve(value: any): void; reject(error: Error): void }>();
  const titles = new Map<string, string>();

  function call(type: string, body: Record<string, unknown> = {}): Promise<any> {
    const id = `dac-${++counter}`;
    return new Promise((resolve, reject) => {
      if (!rpc) return reject(Error('Pi is not running'));
      calls.set(id, { resolve, reject }); rpc.write({ id, type, ...body });
    });
  }
  async function dialog(request: any) {
    const ctx = context!, reply = (body: Record<string, unknown>) => rpc?.write({ type: 'extension_ui_response', id: request.id, ...body });
    if (request.method === 'select' && String(request.title).startsWith(approvalMarker)) {
      const [first, ...rest] = String(request.title).slice(approvalMarker.length).split('\n');
      const detail = rest.join('\n');
      const d = await ctx.ask({ type: 'tool', tool: first, title: detail.split('\n')[0] || first, detail, canAllowSession: true });
      reply({ value: d.decision === 'allow' ? 'Allow' : d.decision === 'allow_session' ? 'Allow for this session' : 'Deny' });
    } else if (request.method === 'select') {
      const question = String(request.title);
      const d = await ctx.ask({ type: 'question', tool: 'pi', title: question, detail: '', canAllowSession: false, questions: [{ id: question, header: '', question, multi: false, options: (request.options ?? []).map((label: string) => ({ label })) }] });
      reply(d.decision === 'deny' || d.answers?.[question] === undefined ? { cancelled: true } : { value: d.answers[question] });
    } else if (request.method === 'confirm') {
      const d = await ctx.ask({ type: 'tool', tool: 'pi', title: String(request.title), detail: String(request.message ?? ''), canAllowSession: false });
      reply({ confirmed: d.decision !== 'deny' });
    } else if (request.method === 'input' || request.method === 'editor') {
      ctx.emit({ kind: 'note', data: { text: `Pi asked for typed input (“${request.title}”), which remote control does not support yet.` } });
      reply({ cancelled: true });
    } else if (request.method === 'notify') ctx.emit({ kind: 'note', data: { text: String(request.message ?? '') } });
  }
  function receive(m: any) {
    if (m.type === 'response') {
      const pending = calls.get(m.id); if (!pending) return;
      calls.delete(m.id);
      if (m.success === false) pending.reject(Error(m.error || 'Pi rejected the command')); else pending.resolve(m.data ?? {});
      return;
    }
    const ctx = context; if (!ctx) return;
    if (m.type === 'extension_ui_request') void dialog(m);
    else if (m.type === 'message_update' && m.assistantMessageEvent?.type === 'text_delta') { streamed = true; ctx.emit({ kind: 'text', data: { text: m.assistantMessageEvent.delta } }); }
    else if (m.type === 'message_end' && m.message?.role === 'assistant') {
      failure = m.message.stopReason === 'error' ? m.message.errorMessage || 'The model request failed' : '';
      // Some providers (custom proxies, for one) deliver the text only here, without any deltas.
      const whole = (Array.isArray(m.message.content) ? m.message.content : []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('');
      if (!streamed && whole) ctx.emit({ kind: 'text', data: { text: whole } });
      streamed = false;
      const u = m.message.usage;
      if (u) totals = { input: totals.input + (u.input ?? 0), output: totals.output + (u.output ?? 0), cached: totals.cached + (u.cacheRead ?? 0), cost: totals.cost + (u.cost?.total ?? 0) };
      ctx.emit({ kind: 'message', data: {} });
    } else if (m.type === 'tool_execution_start') {
      const title = toolTitle(m.toolName, m.args); titles.set(m.toolCallId, title);
      ctx.emit({ kind: 'tool', data: { id: m.toolCallId, name: m.toolName, title: clip(title, limits.title), status: 'running', detail: clip(JSON.stringify(m.args ?? {}, null, 2), limits.detail) } });
    } else if (m.type === 'tool_execution_end') {
      const text = (m.result?.content ?? []).map((c: any) => c.type === 'text' ? c.text : `[${c.type}]`).join('\n');
      ctx.emit({ kind: 'tool', data: { id: m.toolCallId, name: m.toolName, title: clip(titles.get(m.toolCallId) ?? m.toolName, limits.title), status: m.isError ? 'error' : 'ok', detail: clip(text, limits.detail) } });
    } else if (m.type === 'agent_settled') {
      if (totals.input || totals.output) ctx.emit({ kind: 'usage', data: totals });
      if (failure && !ctx.signal.aborted) settle?.reject(Error(failure)); else settle?.resolve();
    }
  }
  async function stop() { const running = rpc; rpc = undefined; await running?.close(); }
  function lost(reason: string) {
    rpc = undefined;
    const error = Error(`Pi ${reason}`);
    for (const pending of calls.values()) pending.reject(error);
    calls.clear(); settle?.reject(error);
  }

  return {
    async turn(ctx) {
      context = ctx; failure = ''; streamed = false; totals = { input: 0, output: 0, cached: 0, cost: 0 };
      if (rpc && mode !== ctx.mode) await stop();
      if (!rpc) {
        const directory = join(env.dataDir, 'pi'); mkdirSync(directory, { recursive: true });
        const file = join(directory, `${env.sessionId}.jsonl`);
        // Our own file resumes our own sessions; an id attaches a conversation started elsewhere.
        const session = existsSync(file) || !ctx.providerSession ? file : ctx.providerSession;
        const args = [...baseArgs, '--mode', 'rpc', '--session', session, '--extension', extension, ...(ctx.mode === 'plan' ? ['--tools', 'read,grep,find,ls'] : [])];
        const started: JsonProcess = new JsonProcess(binary, args, ctx.cwd, agentEnvironment({ DAC_PI_MODE: ctx.mode }), receive, reason => { if (rpc === started) lost(reason); });
        rpc = started; mode = ctx.mode;
        sessionId = (await call('get_state')).sessionId ?? '';
      }
      if (sessionId) ctx.emit({ kind: 'meta', data: { providerSession: sessionId } });
      const finished = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
      finished.catch(() => {});
      let force: NodeJS.Timeout | undefined;
      const interrupt = () => { rpc?.write({ type: 'abort' }); force = setTimeout(() => { settle?.resolve(); void stop(); }, 5000); };
      try {
        const accepted = await call('prompt', { message: ctx.text });
        if (ctx.signal.aborted) interrupt(); else ctx.signal.addEventListener('abort', interrupt, { once: true });
        if (accepted.disposition !== 'handled') await finished; // slash commands handled by Pi start no run
      } finally { ctx.signal.removeEventListener('abort', interrupt); clearTimeout(force); settle = undefined; }
    },
    close: stop,
  };
}
