// Loaded into Pi by `dac rc`: tool calls that change something wait for approval from the browser or phone.
// Pi loads this file itself, so it imports only Node built-ins.
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
const readOnly = new Set(['read', 'grep', 'find', 'ls']);
const editing = new Set(['edit', 'write']);

// Accept-edits mode covers the project folder only; anything unclear counts as outside it.
function insideProject(path: unknown) {
  if (typeof path !== 'string') return false;
  const value = path.startsWith('@') ? path.slice(1) : path;
  if (!value || value.startsWith('~')) return false;
  try {
    let existing = resolve(value); const rest: string[] = [];
    while (!lstatSync(existing, { throwIfNoEntry: false })) { rest.unshift(basename(existing)); existing = dirname(existing); }
    return join(realpathSync(existing), ...rest).startsWith(realpathSync(process.cwd()) + sep);
  } catch { return false; }
}

export default function dacApproval(pi: any) {
  const mode = process.env.DAC_PI_MODE || 'default';
  const allowed = new Set<string>();
  pi.on('tool_call', async (event: any, ctx: any) => {
    if (mode === 'full') return;
    const name = String(event.toolName);
    const inside = editing.has(name) && insideProject(event.input?.path);
    if (readOnly.has(name) || (mode === 'acceptEdits' && inside)) return;
    const input = event.input ?? {};
    const detail = typeof input.command === 'string' ? input.command : JSON.stringify(input, null, 2);
    const key = name === 'bash' ? `bash:${input.command}` : editing.has(name) ? (inside ? 'edits' : `outside:${input.path}`) : name;
    if (allowed.has(key)) return;
    if (!ctx.hasUI) return { block: true, reason: 'Nobody is available to approve this' };
    const choice = await ctx.ui.select(`dac-approval ${name}\n${detail.slice(0, 15_000)}`, ['Allow', 'Allow for this session', 'Deny']);
    if (choice === 'Allow') return;
    if (choice === 'Allow for this session') { allowed.add(key); return; }
    return { block: true, reason: 'Denied from remote control' };
  });
}
