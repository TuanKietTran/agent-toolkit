// Loaded into Pi by `dac rc`: tool calls that change something wait for approval from the browser or phone.
// Pi loads this file itself, so it imports nothing.
const readOnly = new Set(['read', 'grep', 'find', 'ls']);
const editing = new Set(['edit', 'write']);

export default function dacApproval(pi: any) {
  const mode = process.env.DAC_PI_MODE || 'default';
  const allowed = new Set<string>();
  pi.on('tool_call', async (event: any, ctx: any) => {
    const name = String(event.toolName);
    if (readOnly.has(name) || (mode === 'acceptEdits' && editing.has(name))) return;
    const input = event.input ?? {};
    const detail = typeof input.command === 'string' ? input.command : JSON.stringify(input, null, 2);
    const key = name === 'bash' ? `bash:${input.command}` : editing.has(name) ? 'edits' : name;
    if (allowed.has(key)) return;
    if (!ctx.hasUI) return { block: true, reason: 'Nobody is available to approve this' };
    const choice = await ctx.ui.select(`dac-approval ${name}\n${detail.slice(0, 15_000)}`, ['Allow', 'Allow for this session', 'Deny']);
    if (choice === 'Allow') return;
    if (choice === 'Allow for this session') { allowed.add(key); return; }
    return { block: true, reason: 'Denied from remote control' };
  });
}
