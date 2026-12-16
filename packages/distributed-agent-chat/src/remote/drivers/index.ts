// Which agents are installed here, and how to drive each one.
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentKind } from '../protocol';
import { claudeDriver } from './claude';
import { codexDriver } from './codex';
import { mockDriver } from './mock';
import { piDriver } from './pi';
import type { DriverFactory } from './types';

export function which(name: string, path = process.env.PATH || ''): string | undefined {
  for (const directory of path.split(delimiter).filter(Boolean)) {
    const candidate = join(directory, process.platform === 'win32' ? `${name}.exe` : name);
    try { accessSync(candidate, constants.X_OK); if (statSync(candidate).isFile()) return candidate; } catch { /* keep looking */ }
  }
}
export function installedAgents(): Partial<Record<AgentKind, string>> {
  return Object.fromEntries((['claude', 'codex', 'pi'] as const).map(name => [name, which(name)]).filter(([, path]) => path));
}
// The extension sits next to this file both in the source tree and in the built bundle.
const piExtension = () => fileURLToPath(new URL('./pi-approval.ts', import.meta.url));

export function driverFactory(binaries: Partial<Record<AgentKind, string>>): DriverFactory {
  return (agent, env) => {
    if (agent === 'mock') return mockDriver();
    const binary = binaries[agent];
    if (!binary) throw Error(`${agent} is not installed on this machine`);
    if (agent === 'claude') return claudeDriver(binary);
    if (agent === 'codex') return codexDriver(binary);
    return piDriver(binary, piExtension(), env);
  };
}
