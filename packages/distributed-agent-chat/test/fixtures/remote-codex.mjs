// Stand-in for `codex app-server`: just enough of the protocol to exercise approvals, resume and interrupt.
import { createInterface } from 'node:readline';
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
let waiting = null, turn = 0, thread = '';
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: {} });
  if (m.method === 'initialized') return;
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    thread = m.params.threadId ?? 'thread-1';
    return send({ id: m.id, result: { thread: { id: thread }, seen: m.params.approvalPolicy } });
  }
  if (m.method === 'turn/start') {
    const id = `turn-${++turn}`, text = m.params.input[0].text;
    send({ id: m.id, result: { turn: { id } } });
    send({ method: 'turn/started', params: { threadId: thread, turn: { id } } });
    if (text === 'hang') return;
    send({ method: 'item/started', params: { threadId: thread, turnId: id, item: { type: 'commandExecution', id: 'item-1', command: 'ls', status: 'inProgress' } } });
    send({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: thread, turnId: id, itemId: 'item-1', command: 'ls', cwd: '/tmp' } });
    waiting = decision => {
      send({ method: 'item/completed', params: { threadId: thread, turnId: id, item: { type: 'commandExecution', id: 'item-1', command: 'ls', status: decision === 'decline' ? 'declined' : 'completed', exitCode: decision === 'decline' ? null : 0, aggregatedOutput: decision } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: thread, turnId: id, itemId: 'm', delta: `decision=${decision}` } });
      send({ method: 'item/completed', params: { threadId: thread, turnId: id, item: { type: 'agentMessage', id: 'm', text: '' } } });
      send({ method: 'thread/tokenUsage/updated', params: { threadId: thread, turnId: id, tokenUsage: { last: { inputTokens: 3, outputTokens: 2, cachedInputTokens: 0 } } } });
      send({ method: 'turn/completed', params: { threadId: thread, turn: { id, status: 'completed' } } });
    };
    return;
  }
  if (m.method === 'turn/interrupt') { send({ id: m.id, result: {} }); return send({ method: 'turn/completed', params: { threadId: thread, turn: { id: m.params.turnId, status: 'interrupted' } } }); }
  if (m.id === 900) waiting?.(m.result.decision);
});
