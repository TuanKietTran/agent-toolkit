// Claude Code through the Agent SDK: the installed `claude` binary and its sign-in, with permission prompts sent to `ask`.
import { query, type CanUseTool, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { clip, limits, type Question } from '../protocol';
import { agentEnvironment, type Driver, type TurnContext } from './types';

const editTools = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

export function describeTool(tool: string, input: Record<string, any>): { title: string; detail: string } {
  const text = (key: string) => typeof input[key] === 'string' ? input[key] as string : '';
  const diff = (before: string, after: string) => [...before.split('\n').map(l => `- ${l}`), ...after.split('\n').map(l => `+ ${l}`)].join('\n');
  if (tool === 'Bash') return { title: text('command'), detail: [text('description'), text('command')].filter(Boolean).join('\n\n') };
  if (tool === 'Edit') return { title: text('file_path'), detail: diff(text('old_string'), text('new_string')) };
  if (tool === 'MultiEdit' && Array.isArray(input.edits)) return { title: text('file_path'), detail: input.edits.map((e: any) => diff(String(e.old_string ?? ''), String(e.new_string ?? ''))).join('\n\n') };
  if (tool === 'Write') return { title: text('file_path'), detail: text('content') };
  if (tool === 'ExitPlanMode') return { title: 'Review the plan', detail: text('plan') };
  const title = text('file_path') || text('pattern') || text('url') || text('query') || text('description') || tool;
  return { title, detail: JSON.stringify(input, null, 2) };
}

// "Allow for this session" stays narrow: one exact command, or file edits as a group.
const allowKey = (tool: string, input: Record<string, any>) => tool === 'Bash' ? `Bash:${input.command}` : editTools.has(tool) ? 'edits' : tool;

function resultText(content: unknown) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((c: any) => c?.type === 'text' ? c.text : `[${c?.type}]`).join('\n') : '';
}

export function claudeDriver(executable: string, run: typeof query = query): Driver {
  const allowed = new Set<string>();
  return {
    async turn(ctx: TurnContext) {
      const abort = new AbortController();
      const onAbort = () => abort.abort();
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      const canUseTool: CanUseTool = async (tool, input: Record<string, any>) => {
        if (tool === 'AskUserQuestion' && Array.isArray(input.questions)) {
          const questions: Question[] = input.questions.map((q: any) => ({ id: String(q.question), header: String(q.header ?? ''), question: String(q.question), multi: !!q.multiSelect, options: q.options ?? [] }));
          const answer = await ctx.ask({ type: 'question', tool, title: 'Claude has a question', detail: '', questions, canAllowSession: false });
          if (answer.decision === 'deny') return { behavior: 'deny', message: answer.message || 'The user declined to answer.' };
          return { behavior: 'allow', updatedInput: { ...input, answers: answer.answers ?? {} } };
        }
        if (ctx.mode === 'full') return { behavior: 'allow', updatedInput: input };
        const plan = tool === 'ExitPlanMode', key = allowKey(tool, input);
        if (!plan && allowed.has(key)) return { behavior: 'allow', updatedInput: input };
        const { title, detail } = describeTool(tool, input);
        const answer = await ctx.ask({ type: plan ? 'plan' : 'tool', tool, title, detail, canAllowSession: !plan });
        if (answer.decision === 'deny') return { behavior: 'deny', message: answer.message || 'Denied from remote control.' };
        if (answer.decision === 'allow_session') allowed.add(key);
        return { behavior: 'allow', updatedInput: input };
      };

      // Permission callbacks need streaming input, which stays open until the result arrives.
      let finish!: () => void;
      const finished = new Promise<void>(resolve => { finish = resolve; });
      async function* input(): AsyncGenerator<SDKUserMessage> {
        yield { type: 'user', message: { role: 'user', content: ctx.text }, parent_tool_use_id: null } as SDKUserMessage;
        await finished;
      }
      const tools = new Map<string, { name: string; title: string }>();
      let sawResult = false, streamed = false, failure = '';
      try {
        const messages = run({ prompt: input(), options: {
          cwd: ctx.cwd, pathToClaudeCodeExecutable: executable, abortController: abort, canUseTool, includePartialMessages: true,
          permissionMode: ctx.mode === 'full' ? 'default' : ctx.mode, systemPrompt: { type: 'preset', preset: 'claude_code' }, env: agentEnvironment(),
          ...(ctx.providerSession ? { resume: ctx.providerSession } : {}),
        } }) as AsyncIterable<any>;
        for await (const m of messages) {
          if (m.type === 'system' && m.subtype === 'init') ctx.emit({ kind: 'meta', data: { providerSession: m.session_id } });
          if (m.parent_tool_use_id) continue; // subagent chatter; its parent tool call is already shown
          if (m.type === 'stream_event') {
            if (m.event?.type === 'content_block_delta' && m.event.delta?.type === 'text_delta') { streamed = true; ctx.emit({ kind: 'text', data: { text: m.event.delta.text } }); }
            if (m.event?.type === 'message_stop') ctx.emit({ kind: 'message', data: {} });
          } else if (m.type === 'assistant') {
            // Questions and plans already appear as their own cards.
            for (const block of m.message?.content ?? []) if (block.type === 'tool_use' && !['AskUserQuestion', 'ExitPlanMode'].includes(block.name)) {
              const { title, detail } = describeTool(block.name, block.input ?? {});
              tools.set(block.id, { name: block.name, title });
              ctx.emit({ kind: 'tool', data: { id: block.id, name: block.name, title: clip(title, limits.title), status: 'running', detail: clip(detail, limits.detail) } });
            }
          } else if (m.type === 'user' && Array.isArray(m.message?.content)) {
            for (const block of m.message.content) if (block.type === 'tool_result') {
              const known = tools.get(block.tool_use_id);
              if (known) ctx.emit({ kind: 'tool', data: { id: block.tool_use_id, ...known, title: clip(known.title, limits.title), status: block.is_error ? 'error' : 'ok', detail: clip(resultText(block.content), limits.detail) } });
            }
          } else if (m.type === 'result') {
            sawResult = true;
            if (m.is_error || m.subtype !== 'success') failure = m.result || (m.errors ?? []).join('; ') || `Claude stopped: ${m.subtype}`;
            else if (!streamed && m.result) ctx.emit({ kind: 'text', data: { text: m.result } });
            ctx.emit({ kind: 'usage', data: { input: m.usage?.input_tokens, output: m.usage?.output_tokens, cached: m.usage?.cache_read_input_tokens, cost: m.total_cost_usd, ms: m.duration_ms } });
            finish();
          }
        }
      } finally { finish(); ctx.signal.removeEventListener('abort', onAbort); }
      if (ctx.signal.aborted) return;
      if (failure) throw Error(failure);
      if (!sawResult) throw Error('Claude ended without a result');
    },
    async close() {},
  };
}
