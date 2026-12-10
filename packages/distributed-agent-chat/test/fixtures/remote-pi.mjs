// Stand-in for `pi --mode rpc`, with the approval extension's dialog played back.
import { createInterface } from 'node:readline';
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.type === 'get_state') return send({ id: m.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'pi-session-1' } });
  if (m.type === 'prompt') {
    send({ id: m.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
    send({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'rm -r build' } });
    return send({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'dac-approval bash\nrm -r build', options: ['Allow', 'Allow for this session', 'Deny'] });
  }
  if (m.type === 'extension_ui_response') {
    send({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', result: { content: [{ type: 'text', text: m.value }] }, isError: m.value === 'Deny' });
    const text = `choice=${m.value} mode=${process.env.DAC_PI_MODE} token=${process.env.DAC_OWNER_TOKEN ?? 'hidden'}`;
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
    send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }], usage: { input: 5, output: 7 } } });
    // A provider that does not stream: the text is only on the finished message.
    send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: ' (final)' }] } });
    return send({ type: 'agent_settled' });
  }
});
