// `dac`: pair this machine and serve folders for remote control.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { renderUnicodeCompact } from 'uqr';
import { driverFactory, installedAgents } from './drivers/index';
import { api, ApiError, isGitFolder, listProjects, runMachine } from './machine';
import { agentKinds, oneOf, permissionModes, serverOrigin, spawnModes, type AgentKind, type EnvironmentInfo } from './protocol';

const help = `dac - drive Claude Code, Codex and Pi on this machine from your browser or phone

  dac rc [folder]          serve a folder for remote control (pairs first if needed)
      --projects             let new sessions pick any sub-folder as the project
      --spawn <mode>         same-dir (default) or worktree
      --permission-mode <m>  full (default), default (ask), acceptEdits, or plan
      --capacity <n>         turns running at once (default 4)
      --agents <list>        offer only these, e.g. claude,codex
      --name <name>          how this machine appears
      --no-qr
  dac pair                 pair this machine with the server
  dac status               show the pairing and the installed agents
  dac unpair               forget the pairing on this machine
  dac service install [folder] [rc options]    keep \`dac rc\` running (systemd or launchd)
  dac service uninstall

  --server <url>           coordinator address; saved when pairing (or DAC_SERVER)
`;

interface Config { server: string; token: string; machine: string; name: string }
const configPath = () => process.env.DAC_CONFIG || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'dac', 'machine.json');
const dataDir = () => process.env.DAC_DATA_DIR || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'dac');
const loadConfig = (): Config | undefined => existsSync(configPath()) ? JSON.parse(readFileSync(configPath(), 'utf8')) : undefined;
function saveConfig(config: Config) {
  mkdirSync(dirname(configPath()), { recursive: true, mode: 0o700 });
  writeFileSync(configPath(), JSON.stringify(config, null, 2), { mode: 0o600 });
}

const options = {
  server: { type: 'string' }, name: { type: 'string' }, projects: { type: 'boolean' }, spawn: { type: 'string' },
  'permission-mode': { type: 'string' }, capacity: { type: 'string' }, agents: { type: 'string' }, 'no-qr': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;
type Flags = { [K in keyof typeof options]?: (typeof options)[K]['type'] extends 'boolean' ? boolean : string };

function targetServer(flags: Flags, config?: Config) {
  const value = flags.server || process.env.DAC_SERVER || config?.server;
  if (!value) throw Error('Pass --server https://your-coordinator the first time.');
  return serverOrigin(value);
}
const qr = (url: string, flags: Flags) => { if (!flags['no-qr'] && process.stdout.isTTY) console.log(renderUnicodeCompact(url, { border: 2 })); };

async function pair(flags: Flags): Promise<Config> {
  const server = targetServer(flags, loadConfig()), name = flags.name || hostname();
  const request = await api(server, '', '/api/pair/start', { name, platform: `${process.platform} ${process.arch}` });
  console.log(`\nPair "${name}" with ${server}\n`);
  qr(request.url, flags);
  console.log(`  1. Open ${request.url}\n  2. Check that the code is ${request.code}, then press Approve.\n\nWaiting for approval...`);
  const end = Date.now() + request.expiresIn * 1000;
  while (Date.now() < end) {
    await delay(2000);
    const result = await api(server, '', '/api/pair/poll', { secret: request.secret }).catch(e => { if (e instanceof ApiError) throw e; return { status: 'pending' }; });
    if (result.status === 'approved') {
      const config = { server, token: result.token, machine: result.machine, name };
      saveConfig(config); console.log(`Paired, saved to ${configPath()}`); return config;
    }
    if (result.status !== 'pending') throw Error(`Pairing ${result.status}. Run \`dac pair\` again.`);
  }
  throw Error('Pairing expired. Run `dac pair` again.');
}

function rcSettings(flags: Flags) {
  const spawn = flags.spawn ?? 'same-dir', mode = flags['permission-mode'] ?? 'full', capacity = Number(flags.capacity ?? 4);
  if (!oneOf(spawnModes, spawn)) throw Error('--spawn is same-dir or worktree');
  if (!oneOf(permissionModes, mode)) throw Error('--permission-mode is full, default, acceptEdits or plan');
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64) throw Error('--capacity is 1 to 64');
  const installed = installedAgents();
  const agents = (flags.agents?.split(',').map(a => a.trim()) ?? Object.keys(installed)) as AgentKind[];
  for (const agent of agents) {
    if (!oneOf(agentKinds, agent)) throw Error(`Unknown agent "${agent}". Choose claude, codex, or pi.`);
    if (agent !== 'mock' && !installed[agent]) throw Error(`${agent} was not found on PATH. Install it or remove it from --agents.`);
  }
  if (!agents.length) throw Error('No agent found on PATH. Install claude, codex, or pi, then try again.');
  return { spawn, mode, capacity, agents, installed };
}

async function remoteControl(folder: string | undefined, flags: Flags) {
  const settings = rcSettings(flags);
  const directory = realpathSync(resolve(folder ?? '.'));
  if (!statSync(directory).isDirectory()) throw Error(`${directory} is not a folder. Pass a folder to \`dac rc\`.`);
  let config = loadConfig();
  if (!config) {
    if (!process.stdout.isTTY) throw new ApiError(401, 'Not paired yet. Run `dac pair` in a terminal first.');
    config = await pair(flags);
  }
  const server = targetServer(flags, config), name = flags.name || config.name;
  const describe = async (): Promise<EnvironmentInfo> => ({
    name, dir: directory, projects: flags.projects ? await listProjects(directory) : [], agents: settings.agents,
    spawn: settings.spawn, git: await isGitFolder(directory), capacity: settings.capacity, mode: settings.mode,
  });
  const info = await describe();
  if (info.spawn === 'worktree' && !info.git && !flags.projects) throw Error('--spawn worktree needs a git repository.');
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort()); process.once('SIGTERM', () => stop.abort());
  await runMachine({
    server, token: config.token, info, refresh: describe, dataDir: dataDir(), drivers: driverFactory(settings.installed),
    log: line => console.log(`${new Date().toTimeString().slice(0, 8)} ${line}`),
    onReady: environment => {
      const link = `${server}/#env=${environment}`;
      const mode = { full: 'full access', default: 'ask first', acceptEdits: 'accept edits', plan: 'plan only' }[info.mode];
      console.log(`\nRemote control on\n\n  Machine  ${name}\n  Folder   ${directory}${flags.projects ? ` (${info.projects.length} project${info.projects.length === 1 ? '' : 's'})` : ''}\n  Agents   ${info.agents.join(', ')}\n  Mode     ${mode}, ${info.spawn === 'worktree' ? 'new worktree' : 'this folder'}\n  Open     ${link}\n`);
      qr(link, flags);
      console.log('Ctrl-C to disconnect\n');
    },
  }, stop.signal);
}

// ---- keeping it running ----
const unitPath = () => join(homedir(), '.config', 'systemd', 'user', 'dac-rc.service');
const plistPath = () => join(homedir(), 'Library', 'LaunchAgents', 'dev.dac.rc.plist');
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unitWord = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;

function serviceArguments(folder: string | undefined, flags: Flags) {
  rcSettings(flags); // fail now rather than in a service log
  const words = [process.execPath, realpathSync(process.argv[1]), 'rc', realpathSync(resolve(folder ?? '.')), '--no-qr'];
  if (flags.projects) words.push('--projects');
  for (const key of ['server', 'name', 'spawn', 'permission-mode', 'capacity', 'agents'] as const) if (flags[key]) words.push(`--${key}`, flags[key]!);
  return words;
}
function service(action: string | undefined, folder: string | undefined, flags: Flags) {
  const mac = process.platform === 'darwin';
  if (!mac && process.platform !== 'linux') throw Error('Services are supported on Linux and macOS.');
  const run = (command: string, args: string[], optional = false) => { try { execFileSync(command, args, { stdio: optional ? 'ignore' : 'inherit' }); } catch (e) { if (!optional) throw e; } };
  const domain = `gui/${process.getuid?.()}`;
  if (action === 'uninstall') {
    if (mac) { run('launchctl', ['bootout', `${domain}/dev.dac.rc`], true); rmSync(plistPath(), { force: true }); }
    else { run('systemctl', ['--user', 'disable', '--now', 'dac-rc.service'], true); rmSync(unitPath(), { force: true }); run('systemctl', ['--user', 'daemon-reload']); }
    console.log('Service removed'); return;
  }
  if (action !== 'install') throw Error('Use `dac service install [folder]` or `dac service uninstall`.');
  if (!loadConfig()) throw Error('Run `dac pair` first.');
  const words = serviceArguments(folder, flags), path = process.env.PATH || '';
  if (mac) {
    const log = join(homedir(), 'Library', 'Logs', 'dac-rc.log');
    mkdirSync(dirname(plistPath()), { recursive: true });
    writeFileSync(plistPath(), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.dac.rc</string>
  <key>ProgramArguments</key><array>${words.map(w => `<string>${xml(w)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>\n`);
    run('launchctl', ['bootout', `${domain}/dev.dac.rc`], true);
    run('launchctl', ['bootstrap', domain, plistPath()]);
    console.log(`Installed ${plistPath()}\nLogs: ${log}`);
  } else {
    mkdirSync(dirname(unitPath()), { recursive: true });
    writeFileSync(unitPath(), `[Unit]
Description=Remote control for the coding agents on this machine
StartLimitIntervalSec=0

[Service]
ExecStart=${words.map(unitWord).join(' ')}
Environment=${unitWord(`PATH=${path}`).replace(/\$\$/g, '$')}
Restart=on-failure
RestartSec=10
# 78: the pairing was revoked or another dac took this folder; restarting would not help.
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
`);
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', 'dac-rc.service']);
    run('systemctl', ['--user', 'restart', 'dac-rc.service']);
    console.log(`Installed ${unitPath()}\nLogs: journalctl --user -u dac-rc -f\nTo keep it running while logged out: loginctl enable-linger`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({ options, allowPositionals: true });
  const flags = values as Flags;
  const [command, first, second] = positionals;
  if (flags.help || !command || command === 'help') { console.log(help); return; }
  if (command === 'rc' || command === 'remote-control') return remoteControl(first, flags);
  if (command === 'pair') { await pair(flags); return; }
  if (command === 'unpair') { rmSync(configPath(), { force: true }); console.log('Forgotten here. Revoke the machine in the browser to invalidate its token.'); return; }
  if (command === 'service') return service(first, second, flags);
  if (command === 'status') {
    const config = loadConfig();
    console.log(config ? `Paired as "${config.name}" with ${config.server}` : 'Not paired');
    const agents = Object.entries(installedAgents());
    console.log(agents.length ? agents.map(([name, path]) => `  ${name.padEnd(7)} ${path}`).join('\n') : '  No agents on PATH');
    if (config) await api(config.server, config.token, '/api/machine/environments/none/commands').then(() => {}, e => console.log(e instanceof ApiError && e.status === 404 ? 'Server reachable, pairing accepted' : `Server check: ${e.message}`));
    return;
  }
  throw Error(`Unknown command "${command}". Run \`dac help\`.`);
}

main().catch((e: Error) => {
  console.error(`dac: ${e.message}`);
  process.exitCode = e instanceof ApiError && (e.status === 401 || e.status === 409) ? 78 : 1;
});
