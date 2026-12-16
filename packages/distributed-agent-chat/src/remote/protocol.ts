// Remote control wire protocol, shared by the coordinator (server.ts) and machines (machine.ts).
// Machines only connect outbound; the coordinator never opens a connection to a machine.

export const agentKinds = ['claude', 'codex', 'pi', 'mock'] as const;
export type AgentKind = (typeof agentKinds)[number];
// Bypass-style modes are deliberately absent: nothing selectable from a browser skips approvals altogether.
export const permissionModes = ['full', 'default', 'acceptEdits', 'plan'] as const;
export type PermissionMode = (typeof permissionModes)[number];
export const spawnModes = ['same-dir', 'worktree'] as const;
export type SpawnMode = (typeof spawnModes)[number];
export const sessionStatuses = ['idle', 'queued', 'working', 'waiting', 'error'] as const;
export type SessionStatus = (typeof sessionStatuses)[number];

export interface EnvironmentInfo {
  name: string; dir: string; projects: string[]; agents: AgentKind[];
  spawn: SpawnMode; git: boolean; capacity: number; mode: PermissionMode;
}
export interface Question { id: string; header: string; question: string; multi: boolean; options: { label: string; description?: string }[] }
export interface ApprovalRequest {
  id: string; type: 'tool' | 'question' | 'plan'; tool: string; title: string; detail: string;
  questions?: Question[]; canAllowSession: boolean;
}
export interface Decision { decision: 'allow' | 'allow_session' | 'deny'; answers?: Record<string, string>; message?: string }
export interface ToolEvent { id: string; name: string; title: string; status: 'running' | 'ok' | 'error'; detail?: string }
export interface Usage { input?: number; output?: number; cached?: number; cost?: number; ms?: number }

export type MachineEvent =
  | { kind: 'status'; data: { status: SessionStatus; error?: string } }
  | { kind: 'text'; data: { text: string } }
  | { kind: 'message'; data: Record<string, never> }
  | { kind: 'tool'; data: ToolEvent }
  | { kind: 'approval'; data: ApprovalRequest }
  | { kind: 'resolved'; data: { id: string; decision: 'cancelled' } }
  | { kind: 'meta'; data: { providerSession?: string; cwd?: string; branch?: string } }
  | { kind: 'usage'; data: Usage }
  | { kind: 'note'; data: { text: string } };

export interface PromptData { agent: AgentKind; text: string; project: string; spawn: SpawnMode; mode: PermissionMode; providerSession: string }
export type Command =
  | { id: number; session: string; type: 'prompt'; data: PromptData }
  | { id: number; session: string; type: 'interrupt' | 'close'; data: Record<string, never> }
  | { id: number; session: string; type: 'decision'; data: Decision & { approval: string } };

export const limits = { prompt: 100_000, text: 64_000, detail: 20_000, title: 200, body: 1_000_000, batch: 100 } as const;

export function clip(value: unknown, max: number): string {
  const s = typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value) ?? '';
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
export const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);
export const isProviderSession = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
export const isId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
// '' means "the served folder itself"; anything else must be a single child folder name.
export const isProjectName = (v: unknown): v is string => typeof v === 'string' && v.length <= 200 && !/[/\\\0]/.test(v) && v !== '.' && v !== '..';

// A coordinator that is not on loopback must be reached over TLS: tokens and prompts cross this link.
export function serverOrigin(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || !['http:', 'https:'].includes(url.protocol)) throw Error('Server must be an origin like https://agents.example.com');
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('A remote server requires HTTPS');
  return url.origin;
}
