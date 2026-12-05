// A scripted agent for tests and for trying the flow without spending model quota (`dac rc --agents mock`).
import { setTimeout as delay } from 'node:timers/promises';
import type { Driver } from './types';

export function mockDriver(chunkMs = 5): Driver {
  let allowed = false;
  return {
    async turn(ctx) {
      ctx.emit({ kind: 'meta', data: { providerSession: ctx.providerSession || `mock-${Math.random().toString(36).slice(2, 10)}` } });
      const say = async (text: string) => {
        for (const part of text.match(/[\s\S]{1,8}/g) ?? []) { await delay(chunkMs, undefined, { signal: ctx.signal }); ctx.emit({ kind: 'text', data: { text: part } }); }
        ctx.emit({ kind: 'message', data: {} });
      };
      if (ctx.text.includes('[fail]')) throw Error('Mock agent failure');
      if (ctx.text.includes('[slow]')) { await say('Working on something slow. '); await delay(120_000, undefined, { signal: ctx.signal }); }
      if (ctx.text.includes('[approve]')) {
        const command = 'touch approved.txt';
        if (!allowed) {
          const d = await ctx.ask({ type: 'tool', tool: 'Bash', title: command, detail: command, canAllowSession: true });
          if (d.decision === 'deny') { ctx.emit({ kind: 'tool', data: { id: 'mock-1', name: 'Bash', title: command, status: 'error', detail: 'denied' } }); return say('Denied, so nothing ran.'); }
          allowed = d.decision === 'allow_session';
        }
        ctx.emit({ kind: 'tool', data: { id: 'mock-1', name: 'Bash', title: command, status: 'ok', detail: 'done' } });
        return say('Approved and finished.');
      }
      if (ctx.text.includes('[question]')) {
        const question = 'Which colour?';
        const d = await ctx.ask({ type: 'question', tool: 'AskUserQuestion', title: 'Mock has a question', detail: '', canAllowSession: false,
          questions: [{ id: question, header: 'Colour', question, multi: false, options: [{ label: 'Green' }, { label: 'Blue', description: 'The calm one' }] }] });
        return say(`You picked ${d.answers?.[question] ?? 'nothing'}.`);
      }
      return say(`Echo (${ctx.providerSession ? 'resumed' : 'new'}, ${ctx.mode}) in ${ctx.cwd}: ${ctx.text}`);
    },
    async close() {},
  };
}
