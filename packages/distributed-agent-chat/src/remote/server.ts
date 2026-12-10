// Remote control coordinator: the owner drives coding-agent sessions on paired machines from a browser or phone.
//
//   DAC_OWNER_TOKEN  required, 32+ characters; signs the owner in (or use a one-time `login-link`).
//   DAC_PUBLIC_URL   the address people open, used in links and the origin check.
//   DAC_DATA_DIR, HOST, PORT
//
// The coordinator executes nothing. It stores transcripts and relays prompts, approvals and output.
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderSVG, renderUnicodeCompact } from 'uqr';
import { agentKinds, clip, isId, isProjectName, isProviderSession, limits, oneOf, permissionModes, sessionStatuses, spawnModes,
  type EnvironmentInfo, type SessionStatus } from './protocol';
import { hash, secret, Store } from './store';

export interface ServerOptions { ownerToken: string; dataDir: string; publicUrl: string; uiDir?: string; pollMs?: number; offlineMs?: number }

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }
function demand(ok: unknown, status: number, message: string): asserts ok { if (!ok) throw new HttpError(status, message); }

const webSessionMs = 30 * 24 * 3600_000;
const assets: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/icons.js': ['icons.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  ...Object.fromEntries(['geist', 'geist-mono'].flatMap(family => ['latin', 'latin-ext', 'vietnamese']
    .map(subset => [`/fonts/${family}-${subset}.woff2`, [`fonts/${family}-${subset}.woff2`, 'font/woff2']]))),
};
const securityHeaders = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
};

function sameSecret(a: string, b: string) {
  return timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
}
function cookie(req: IncomingMessage, name: string) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return '';
}
const bearer = (req: IncomingMessage) => /^Bearer ([A-Za-z0-9_\-.~+/=]{8,512})$/.exec(req.headers.authorization || '')?.[1] || '';

async function readBody(req: IncomingMessage): Promise<any> {
  demand((req.headers['content-type'] || '').startsWith('application/json'), 415, 'Content-Type must be application/json');
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) { size += (chunk as Buffer).length; demand(size <= limits.body, 413, 'Body too large'); chunks.push(chunk as Buffer); }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new HttpError(400, 'Invalid JSON'); }
  demand(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 400, 'Invalid body');
  return parsed;
}
/** Fixed-window counter. Everything arrives through one proxy address, so limits are server-wide. */
function limiter(max: number, windowMs: number) {
  let start = 0, used = 0;
  const roll = () => { if (Date.now() - start > windowMs) { start = Date.now(); used = 0; } };
  return { check() { roll(); demand(used < max, 429, 'Too many attempts; try again later'); }, hit() { roll(); used++; } };
}

function environmentInfo(raw: any): EnvironmentInfo {
  demand(raw && typeof raw === 'object', 400, 'Invalid environment');
  const { name, dir, projects, agents, spawn, git, capacity, mode } = raw;
  demand(typeof name === 'string' && name && name.length <= 100 && typeof dir === 'string' && dir && dir.length <= 1000, 400, 'Invalid name or folder');
  demand(Array.isArray(projects) && projects.length <= 500 && projects.every(p => isProjectName(p) && p), 400, 'Invalid projects');
  demand(Array.isArray(agents) && agents.length && agents.every(a => oneOf(agentKinds, a)), 400, 'Invalid agents');
  demand(oneOf(spawnModes, spawn) && oneOf(permissionModes, mode) && typeof git === 'boolean', 400, 'Invalid options');
  demand(Number.isInteger(capacity) && capacity >= 1 && capacity <= 64, 400, 'Invalid capacity');
  return { name, dir, projects, agents: [...new Set(agents)] as EnvironmentInfo['agents'], spawn, git, capacity, mode };
}

export function createRemoteServer(options: ServerOptions) {
  demand(options.ownerToken && options.ownerToken.length >= 32, 500, 'DAC_OWNER_TOKEN must be at least 32 characters');
  const publicUrl = options.publicUrl.replace(/\/$/, ''), publicOrigin = new URL(publicUrl).origin;
  const secureCookie = publicOrigin.startsWith('https:');
  // Browsers must upgrade to https for a year once we serve over it.
  const security = secureCookie ? { ...securityHeaders, 'Strict-Transport-Security': 'max-age=31536000' } : securityHeaders;
  const send = (res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) => {
    if (res.headersSent) return;
    res.writeHead(status, { ...security, 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(data));
  };
  const pollMs = options.pollMs ?? 25_000, offlineMs = options.offlineMs ?? 45_000;
  const uiDir = options.uiDir ?? fileURLToPath(new URL('./ui/', import.meta.url));
  const files = new Map(Object.entries(assets).map(([path, [file, type]]) => [path, { body: readFileSync(`${uiDir.replace(/[/\\]$/, '')}/${file}`), type }]));
  const store = new Store(options.dataDir);
  const waiters = new Map<string, Set<() => void>>();
  const streams = new Set<ServerResponse>();
  const loginFailures = limiter(20, 10 * 60_000), pairStarts = limiter(30, 10 * 60_000);

  // ---- live updates ----
  // Event frames carry their sequence as the SSE id, so a reconnecting browser resumes where it stopped.
  const frame = (message: any) => `${message.type === 'event' ? `id: ${message.seq}\n` : ''}data: ${JSON.stringify(message)}\n\n`;
  function publish(message: unknown) {
    const text = frame(message);
    for (const res of streams) res.write(text);
  }
  let stateTimer: NodeJS.Timeout | undefined;
  const changed = () => { stateTimer ||= setTimeout(() => { stateTimer = undefined; publish({ type: 'state' }); }, 80); };
  const pending: unknown[] = [];
  // Writes happen inside transactions; subscribers hear about them only after the commit.
  const commit = <T>(fn: () => T): T => {
    const mark = pending.length;
    let result: T;
    try { result = store.tx(fn); } catch (e) { pending.length = mark; throw e; }
    for (const message of pending.splice(mark)) publish(message);
    changed();
    return result;
  };
  function addEvent(session: string, kind: string, data: unknown) {
    const at = Date.now();
    const seq = Number(store.run('INSERT INTO events(session,kind,data,at) VALUES(?,?,?,?)', session, kind, JSON.stringify(data), at).lastInsertRowid);
    store.run('UPDATE sessions SET updated=? WHERE id=?', at, session);
    pending.push({ type: 'event', seq, session, kind, data, at });
  }
  const setStatus = (session: string, status: SessionStatus, error = '') =>
    store.run('UPDATE sessions SET status=?, error=?, updated=? WHERE id=?', status, error, Date.now(), session);
  function cancelApprovals(session: string) {
    for (const a of store.all("SELECT id FROM approvals WHERE session=? AND status='pending'", session)) {
      store.run("UPDATE approvals SET status='cancelled' WHERE id=?", a.id);
      addEvent(session, 'resolved', { id: a.id, decision: 'cancelled' });
    }
  }
  function enqueue(env: string, session: string, type: string, data: unknown) {
    store.run('INSERT INTO commands(env,session,type,data) VALUES(?,?,?,?)', env, session, type, JSON.stringify(data));
    queueMicrotask(() => wake(env));
  }
  const wake = (env: string) => { for (const done of waiters.get(env) ?? []) done(); };
  const online = (env: { seen: number }) => Date.now() - env.seen < offlineMs;

  // ---- lookups ----
  function sessionAndEnv(id: string) {
    const session = store.get('SELECT * FROM sessions WHERE id=?', id);
    demand(session, 404, 'Session not found');
    const env = store.get('SELECT * FROM envs WHERE id=?', session.env)!;
    return { session, env };
  }
  function requireOnline(env: any) { demand(online(env), 409, 'The machine is offline. Start `dac rc` there and try again.'); }

  function state() {
    const environments = store.all('SELECT e.*, m.name AS machine_name, m.platform FROM envs e JOIN machines m ON m.id=e.machine ORDER BY m.name, e.dir')
      .map(e => ({ id: e.id, machine: e.machine, machineName: e.machine_name, platform: e.platform, info: JSON.parse(e.info), online: online(e), seen: e.seen }));
    return {
      now: Date.now(),
      machines: store.all('SELECT id,name,platform,created FROM machines ORDER BY name'),
      environments,
      sessions: store.all(`SELECT s.*, (SELECT COUNT(*) FROM approvals a WHERE a.session=s.id AND a.status='pending') AS approvals
        FROM sessions s ORDER BY s.updated DESC LIMIT 300`)
        .map(s => ({ id: s.id, env: s.env, agent: s.agent, title: s.title, status: s.status, error: s.error, project: s.project, spawn: s.spawn,
          mode: s.mode, providerSession: s.provider_session, cwd: s.cwd, branch: s.branch, archived: !!s.archived, updated: s.updated, approvals: s.approvals })),
      // Pending requests travel with the state so they can be answered from the first screen.
      asks: store.all("SELECT session, request FROM approvals WHERE status='pending' ORDER BY created, rowid LIMIT 50")
        .map(a => ({ session: a.session, ...JSON.parse(a.request) })),
      pairs: store.all("SELECT code,name,platform,expires FROM pairs WHERE status='pending' AND expires>?", Date.now()),
      seq: store.get('SELECT COALESCE(MAX(seq),0) AS n FROM events')!.n,
    };
  }

  // ---- owner API ----
  function requireOwner(req: IncomingMessage) {
    const token = bearer(req);
    if (token) { demand(sameSecret(token, options.ownerToken), 401, 'Unauthorized'); return; }
    const session = cookie(req, 'dac_session');
    demand(session && store.get('SELECT 1 AS ok FROM web_sessions WHERE hash=? AND expires>?', hash(session), Date.now()), 401, 'Sign in required');
    if (req.method !== 'GET') requireSameOrigin(req);
  }
  function requireSameOrigin(req: IncomingMessage) {
    const origin = req.headers.origin;
    if (!origin) return;
    let host = ''; try { host = new URL(origin).host; } catch { /* rejected below */ }
    demand(origin === publicOrigin || (host && host === req.headers.host), 403, 'Cross-origin request refused');
  }
  function sessionCookie(value: string, maxAge: number) {
    return `dac_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookie ? '; Secure' : ''}`;
  }

  function createSession(b: any) {
    demand(isId(b.env), 400, 'Choose a machine folder');
    const env = store.get('SELECT * FROM envs WHERE id=?', b.env);
    demand(env, 404, 'Folder not found');
    requireOnline(env);
    const info: EnvironmentInfo = JSON.parse(env.info);
    const agent = b.agent ?? info.agents[0], project = b.project ?? '', spawn = b.spawn ?? info.spawn, mode = b.mode ?? info.mode;
    demand(oneOf(info.agents, agent), 400, 'That agent is not available there');
    demand(project === '' || info.projects.includes(project), 400, 'Unknown project folder');
    demand(oneOf(spawnModes, spawn) && oneOf(permissionModes, mode), 400, 'Invalid session options');
    const id = randomUUID();
    store.run(`INSERT INTO sessions(id,env,agent,status,project,spawn,mode,created,updated) VALUES(?,?,?,'idle',?,?,?,?,?)`,
      id, env.id, agent, project, spawn, mode, Date.now(), Date.now());
    return id;
  }
  function prompt(id: string, text: unknown) {
    demand(typeof text === 'string' && text.trim() && text.length <= limits.prompt, 400, 'Write a message first');
    const { session, env } = sessionAndEnv(id);
    requireOnline(env);
    if (!session.title) store.run('UPDATE sessions SET title=? WHERE id=?', clip(text.trim().replace(/\s+/g, ' '), 80), id);
    if (session.status === 'idle' || session.status === 'error') setStatus(id, 'queued');
    addEvent(id, 'user', { text });
    enqueue(env.id, id, 'prompt', { agent: session.agent, text, project: session.project, spawn: session.spawn, mode: session.mode, providerSession: session.provider_session });
  }
  function decide(id: string, b: any) {
    const approval = store.get('SELECT * FROM approvals WHERE id=?', id);
    demand(approval, 404, 'Request not found');
    demand(approval.status === 'pending', 409, 'Already answered or no longer waiting');
    const { env } = sessionAndEnv(approval.session);
    requireOnline(env);
    const request = JSON.parse(approval.request);
    demand(oneOf(['allow', 'allow_session', 'deny'] as const, b.decision), 400, 'Invalid decision');
    const decision = b.decision === 'allow_session' && !request.canAllowSession ? 'allow' : b.decision;
    let answers: Record<string, string> | undefined;
    if (b.answers !== undefined) {
      demand(b.answers && typeof b.answers === 'object' && !Array.isArray(b.answers) && Object.keys(b.answers).length <= 20, 400, 'Invalid answers');
      answers = Object.fromEntries(Object.entries(b.answers).map(([k, v]) => [clip(k, 2000), clip(v, 4000)]));
    }
    const message = b.message === undefined ? undefined : clip(b.message, 2000);
    store.run('UPDATE approvals SET status=? WHERE id=?', decision, id);
    addEvent(approval.session, 'resolved', { id, decision, answers });
    if (!store.get("SELECT 1 AS ok FROM approvals WHERE session=? AND status='pending'", approval.session)) setStatus(approval.session, 'working');
    enqueue(env.id, approval.session, 'decision', { approval: id, decision, answers, message });
  }

  // ---- machine API ----
  function requireMachine(req: IncomingMessage) {
    const token = bearer(req);
    const machine = token ? store.get('SELECT * FROM machines WHERE token=?', hash(token)) : undefined;
    demand(machine, 401, 'Unknown or revoked machine');
    return machine;
  }
  function machineEnv(req: IncomingMessage, id: string, instance: unknown) {
    const machine = requireMachine(req);
    const env = store.get('SELECT * FROM envs WHERE id=? AND machine=?', id, machine.id);
    demand(env, 404, 'Folder not registered');
    demand(env.instance === instance, 409, 'Another `dac rc` took over this folder');
    return env;
  }
  function register(req: IncomingMessage, b: any) {
    const machine = requireMachine(req);
    demand(isId(b.instance), 400, 'Invalid instance');
    const info = environmentInfo(b.info);
    const known = store.get('SELECT * FROM envs WHERE machine=? AND dir=?', machine.id, info.dir);
    const id: string = known?.id ?? randomUUID();
    if (!known) store.run('INSERT INTO envs(id,machine,dir,info,instance,seen) VALUES(?,?,?,?,?,?)', id, machine.id, info.dir, JSON.stringify(info), b.instance, Date.now());
    else {
      if (known.instance !== b.instance) {
        // A new process cannot resume a turn its predecessor was running.
        for (const s of store.all("SELECT id FROM sessions WHERE env=? AND status IN ('working','waiting')", id)) {
          cancelApprovals(s.id); setStatus(s.id, 'idle');
          addEvent(s.id, 'note', { text: 'The machine restarted; the running turn was lost. Send a message to continue.' });
        }
        for (const s of store.all("SELECT id FROM sessions WHERE env=? AND status='queued' AND id NOT IN (SELECT session FROM commands WHERE env=? AND type='prompt')", id, id)) setStatus(s.id, 'idle');
        store.run("DELETE FROM commands WHERE env=? AND type<>'prompt'", id);
      }
      store.run('UPDATE envs SET info=?, instance=?, seen=?, last_n=CASE WHEN instance=? THEN last_n ELSE 0 END WHERE id=?', JSON.stringify(info), b.instance, Date.now(), b.instance, id);
      queueMicrotask(() => wake(id));
    }
    return { env: id };
  }
  function apply(session: string, kind: string, data: any) {
    demand(data && typeof data === 'object' && !Array.isArray(data), 400, 'Invalid event data');
    if (kind === 'status') {
      demand(oneOf(sessionStatuses, data.status), 400, 'Invalid status');
      const error = clip(data.error, 2000);
      if (data.status === 'idle' || data.status === 'error') cancelApprovals(session);
      setStatus(session, data.status, error);
      addEvent(session, kind, { status: data.status, error });
    } else if (kind === 'text') addEvent(session, kind, { text: clip(data.text, limits.text) });
    else if (kind === 'message') addEvent(session, kind, {});
    else if (kind === 'note') addEvent(session, kind, { text: clip(data.text, 2000) });
    else if (kind === 'tool') {
      demand(typeof data.id === 'string' && oneOf(['running', 'ok', 'error'] as const, data.status), 400, 'Invalid tool event');
      addEvent(session, kind, { id: clip(data.id, 200), name: clip(data.name, 100), title: clip(data.title, limits.title), status: data.status, detail: clip(data.detail, limits.detail) });
    } else if (kind === 'approval') {
      demand(isId(data.id) && oneOf(['tool', 'question', 'plan'] as const, data.type), 400, 'Invalid approval request');
      const questions = Array.isArray(data.questions) ? data.questions.slice(0, 10).map((q: any) => ({
        id: clip(q?.id, 2000), header: clip(q?.header, 100), question: clip(q?.question, 2000), multi: !!q?.multi,
        options: (Array.isArray(q?.options) ? q.options.slice(0, 20) : []).map((o: any) => ({ label: clip(o?.label, 500), description: clip(o?.description, 2000) })),
      })) : undefined;
      const request = { id: data.id, type: data.type, tool: clip(data.tool, 100), title: clip(data.title, limits.title), detail: clip(data.detail, limits.detail), questions, canAllowSession: !!data.canAllowSession };
      if (store.get('SELECT 1 AS ok FROM approvals WHERE id=?', data.id)) return;
      store.run("INSERT INTO approvals(id,session,status,request,created) VALUES(?,?,'pending',?,?)", data.id, session, JSON.stringify(request), Date.now());
      setStatus(session, 'waiting');
      addEvent(session, kind, request);
    } else if (kind === 'resolved') {
      const done = store.run("UPDATE approvals SET status='cancelled' WHERE id=? AND session=? AND status='pending'", clip(data.id, 64), session);
      if (done.changes) addEvent(session, kind, { id: data.id, decision: 'cancelled' });
    } else if (kind === 'meta') {
      if (isProviderSession(data.providerSession)) store.run('UPDATE sessions SET provider_session=? WHERE id=?', data.providerSession, session);
      if (typeof data.cwd === 'string') store.run('UPDATE sessions SET cwd=? WHERE id=?', clip(data.cwd, 1000), session);
      if (typeof data.branch === 'string') store.run('UPDATE sessions SET branch=? WHERE id=?', clip(data.branch, 200), session);
    } else if (kind === 'usage') {
      const usage = Object.fromEntries(['input', 'output', 'cached', 'cost', 'ms'].filter(k => Number.isFinite(data[k]) && data[k] >= 0).map(k => [k, data[k]]));
      addEvent(session, kind, usage);
    } else throw new HttpError(400, 'Unknown event kind');
  }
  function ingest(env: any, events: unknown) {
    demand(Array.isArray(events) && events.length <= limits.batch, 400, 'Invalid event batch');
    commit(() => {
      let last: number = env.last_n;
      for (const e of events as any[]) {
        demand(e && Number.isSafeInteger(e.n) && typeof e.kind === 'string', 400, 'Invalid event');
        if (e.n <= last) continue; // retried after a lost response
        last = e.n;
        // The session may have been deleted in the browser while the machine was still reporting on it.
        if (!isId(e.session) || !store.get('SELECT 1 AS ok FROM sessions WHERE id=? AND env=?', e.session, env.id)) continue;
        // A malformed event is dropped, not rejected: refusing the batch would make the machine resend it forever.
        try { apply(e.session, e.kind, e.data); }
        catch (error) { if (!(error instanceof HttpError)) throw error; console.error(`Dropped ${clip(e.kind, 20)} event: ${error.message}`); }
      }
      store.run('UPDATE envs SET last_n=?, seen=? WHERE id=?', last, Date.now(), env.id);
    });
  }
  async function commands(req: IncomingMessage, res: ServerResponse, id: string, query: URLSearchParams) {
    const instance = query.get('instance');
    const env = machineEnv(req, id, instance);
    const after = Number(query.get('after') || 0);
    demand(Number.isSafeInteger(after) && after >= 0, 400, 'Invalid cursor');
    const wasOffline = !online(env);
    store.run('DELETE FROM commands WHERE env=? AND id<=?', id, after);
    store.run('UPDATE envs SET seen=? WHERE id=?', Date.now(), id);
    if (wasOffline) changed();
    const read = () => store.all('SELECT * FROM commands WHERE env=? AND id>? ORDER BY id LIMIT 50', id, after);
    if (!read().length) await new Promise<void>(resolve => {
      const set = waiters.get(id) ?? new Set(); waiters.set(id, set);
      const done = () => { clearTimeout(timer); set.delete(done); res.off('close', done); resolve(); };
      const timer = setTimeout(done, pollMs);
      set.add(done); res.on('close', done);
    });
    if (res.destroyed) return;
    const current = store.get('SELECT instance FROM envs WHERE id=?', id);
    demand(current, 401, 'Unknown or revoked machine');
    demand(current.instance === instance, 409, 'Another `dac rc` took over this folder');
    store.run('UPDATE envs SET seen=? WHERE id=?', Date.now(), id);
    send(res, 200, { commands: read().map(c => ({ id: c.id, session: c.session, type: c.type, data: JSON.parse(c.data) })) });
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url || '/', 'http://coordinator');
    const path = url.pathname, method = req.method || 'GET';
    const asset = (method === 'GET' || method === 'HEAD') && files.get(path);
    if (asset) {
      // Fonts never change under the same name; everything else is revalidated so a new build shows up at once.
      const cache = asset.type === 'font/woff2' ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : {};
      res.writeHead(200, { ...security, 'Content-Type': asset.type, 'Content-Length': asset.body.length, ...cache });
      // HEAD answers with the same status and headers as GET, but no body.
      res.end(method === 'HEAD' ? undefined : asset.body); return;
    }
    if (path === '/healthz' && method === 'GET') return send(res, 200, { ok: true });
    // Readiness probes hit this unauthenticated; a broken store means the coordinator cannot do its job.
    if (path === '/readyz' && method === 'GET') {
      try { store.get('SELECT 1 AS ok'); return send(res, 200, { ok: true }); }
      catch { return send(res, 503, { ok: false, error: 'Store unavailable' }); }
    }
    let m: RegExpExecArray | null;

    // Unauthenticated: sign-in and pairing.
    if (path === '/api/login' && method === 'POST') {
      requireSameOrigin(req); loginFailures.check();
      const b = await readBody(req);
      let ok = typeof b.token === 'string' && sameSecret(b.token.trim(), options.ownerToken);
      if (!ok && typeof b.code === 'string') ok = store.run('DELETE FROM login_codes WHERE hash=? AND expires>?', hash(b.code), Date.now()).changes === 1;
      if (!ok) { loginFailures.hit(); throw new HttpError(401, 'That token or link is not valid'); }
      const value = secret('dacw_');
      store.run('DELETE FROM web_sessions WHERE expires<?', Date.now());
      store.run('INSERT INTO web_sessions(hash,expires) VALUES(?,?)', hash(value), Date.now() + webSessionMs);
      return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(value, webSessionMs / 1000) });
    }
    if (path === '/api/pair/start' && method === 'POST') {
      const b = await readBody(req); pairStarts.check(); pairStarts.hit();
      const name = clip(b.name, 100).replace(/[\u0000-\u001f]/g, ''), platform = clip(b.platform, 40);
      demand(name, 400, 'Machine name required');
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('').replace(/^(.{4})/, '$1-');
      const value = secret('dacp_');
      commit(() => {
        store.run('DELETE FROM pairs WHERE expires<?', Date.now());
        demand(store.get("SELECT COUNT(*) AS n FROM pairs WHERE status='pending'")!.n < 10, 429, 'Too many pending pairing requests');
        store.run("INSERT INTO pairs(code,secret,name,platform,status,expires) VALUES(?,?,?,?,'pending',?)", code, hash(value), name, platform, Date.now() + 10 * 60_000);
      });
      return send(res, 201, { code, secret: value, url: `${publicUrl}/#pair=${code}`, expiresIn: 600 });
    }
    if (path === '/api/pair/poll' && method === 'POST') {
      const b = await readBody(req);
      const result = commit(() => {
        const pair = typeof b.secret === 'string' ? store.get('SELECT * FROM pairs WHERE secret=?', hash(b.secret)) : undefined;
        demand(pair, 404, 'Pairing request not found');
        if (pair.expires < Date.now()) return { status: 'expired' };
        if (pair.status !== 'approved') return { status: pair.status };
        const token = secret('dacm_'), machine = randomUUID();
        store.run('INSERT INTO machines(id,name,platform,token,created) VALUES(?,?,?,?,?)', machine, pair.name, pair.platform, hash(token), Date.now());
        store.run('DELETE FROM pairs WHERE code=?', pair.code); // the token is handed out exactly once
        return { status: 'approved', token, machine };
      });
      return send(res, 200, result);
    }

    // Machine API.
    if (path.startsWith('/api/machine/')) {
      if (path === '/api/machine/environments' && method === 'POST') {
        requireMachine(req); const b = await readBody(req);
        return send(res, 200, commit(() => register(req, b)));
      }
      if ((m = /^\/api\/machine\/environments\/([A-Za-z0-9-]{1,64})\/commands$/.exec(path)) && method === 'GET') return commands(req, res, m[1], url.searchParams);
      if ((m = /^\/api\/machine\/environments\/([A-Za-z0-9-]{1,64})\/(events|offline)$/.exec(path)) && method === 'POST') {
        requireMachine(req); const b = await readBody(req);
        const env = machineEnv(req, m[1], b.instance);
        if (m[2] === 'events') ingest(env, b.events);
        else commit(() => { store.run('UPDATE envs SET seen=0 WHERE id=?', env.id); });
        return send(res, 200, { ok: true });
      }
      throw new HttpError(404, 'Not found');
    }

    // Owner API.
    requireOwner(req);
    if (method === 'GET') {
      if (path === '/api/state') return send(res, 200, state());
      if ((m = /^\/api\/sessions\/([A-Za-z0-9-]{1,64})\/events$/.exec(path))) {
        sessionAndEnv(m[1]);
        const after = Number(url.searchParams.get('after') || 0) || 0;
        const rows = store.all('SELECT * FROM (SELECT seq,kind,data,at FROM events WHERE session=? AND seq>? ORDER BY seq DESC LIMIT 5000) ORDER BY seq', m[1], after);
        return send(res, 200, { events: rows.map(e => ({ seq: e.seq, kind: e.kind, data: JSON.parse(e.data), at: e.at })) });
      }
      if ((m = /^\/api\/pairs\/([A-Z0-9-]{9})$/.exec(path))) {
        const pair = store.get('SELECT code,name,platform,status,expires FROM pairs WHERE code=?', m[1]);
        demand(pair && pair.expires > Date.now(), 404, 'This pairing code has expired');
        return send(res, 200, pair);
      }
      if (path === '/api/stream') {
        const after = Number(req.headers['last-event-id'] || url.searchParams.get('after') || 0) || 0;
        res.writeHead(200, { ...security, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
        res.write('retry: 2000\n\n');
        for (const e of store.all('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT 2000', after)) res.write(frame({ type: 'event', seq: e.seq, session: e.session, kind: e.kind, data: JSON.parse(e.data), at: e.at }));
        res.write(frame({ type: 'state' }));
        streams.add(res);
        res.on('close', () => streams.delete(res));
        return;
      }
      throw new HttpError(404, 'Not found');
    }
    if (method === 'DELETE') {
      requireSameOrigin(req);
      if ((m = /^\/api\/sessions\/([A-Za-z0-9-]{1,64})$/.exec(path))) {
        commit(() => { const { session, env } = sessionAndEnv(m![1]); if (online(env)) enqueue(env.id, session.id, 'close', {}); store.run('DELETE FROM sessions WHERE id=?', session.id); });
        return send(res, 200, { ok: true });
      }
      if ((m = /^\/api\/machines\/([A-Za-z0-9-]{1,64})$/.exec(path))) {
        const envs = store.all('SELECT id FROM envs WHERE machine=?', m[1]);
        commit(() => { demand(store.run('DELETE FROM machines WHERE id=?', m![1]).changes, 404, 'Machine not found'); });
        for (const e of envs) wake(e.id);
        return send(res, 200, { ok: true });
      }
      if ((m = /^\/api\/environments\/([A-Za-z0-9-]{1,64})$/.exec(path))) {
        commit(() => {
          const env = store.get('SELECT * FROM envs WHERE id=?', m![1]);
          demand(env, 404, 'Folder not found'); demand(!online(env), 409, 'Stop `dac rc` on the machine first');
          store.run('DELETE FROM envs WHERE id=?', env.id);
        });
        return send(res, 200, { ok: true });
      }
      throw new HttpError(404, 'Not found');
    }
    demand(method === 'POST', 405, 'Method not allowed');
    const b = await readBody(req);
    if (path === '/api/logout') {
      store.run('DELETE FROM web_sessions WHERE hash=?', hash(cookie(req, 'dac_session')));
      return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
    }
    if (path === '/api/login-codes') {
      const link = `${publicUrl}/#login=${store.loginCode()}`;
      return send(res, 201, { url: link, svg: renderSVG(link, { border: 2 }), expiresIn: 600 });
    }
    if (path === '/api/sessions') {
      const id = commit(() => { const created = createSession(b); if (b.text !== undefined && b.text !== '') prompt(created, b.text); return created; });
      return send(res, 201, { id });
    }
    if ((m = /^\/api\/sessions\/([A-Za-z0-9-]{1,64})\/(prompt|interrupt|rename|archive)$/.exec(path))) {
      const [, id, action] = m;
      commit(() => {
        if (action === 'prompt') return prompt(id, b.text);
        const { session, env } = sessionAndEnv(id);
        if (action === 'interrupt') { requireOnline(env); enqueue(env.id, id, 'interrupt', {}); }
        else if (action === 'rename') { demand(typeof b.title === 'string' && b.title.trim(), 400, 'Title required'); store.run('UPDATE sessions SET title=? WHERE id=?', clip(b.title.trim(), 80), session.id); }
        else store.run('UPDATE sessions SET archived=? WHERE id=?', b.archived === false ? 0 : 1, session.id);
      });
      return send(res, 200, { ok: true });
    }
    if ((m = /^\/api\/approvals\/([A-Za-z0-9_-]{1,64})$/.exec(path))) { commit(() => decide(m![1], b)); return send(res, 200, { ok: true }); }
    if ((m = /^\/api\/pairs\/([A-Z0-9-]{9})\/(approve|deny)$/.exec(path))) {
      commit(() => {
        const done = store.run("UPDATE pairs SET status=? WHERE code=? AND status='pending' AND expires>?", m![2] === 'approve' ? 'approved' : 'denied', m![1], Date.now());
        demand(done.changes, 404, 'This pairing code has expired or was already answered');
      });
      return send(res, 200, { ok: true });
    }
    throw new HttpError(404, 'Not found');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(e => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(`${req.method} ${(req.url || '').split('?')[0]} failed: ${(e as Error).stack}`);
      send(res, status, { error: status === 500 ? 'Internal error' : (e as Error).message });
    });
  });
  // Presence is time-based, so tell open pages when a machine goes quiet.
  let presence = '';
  const sweep = setInterval(() => {
    const now = store.all('SELECT id,seen FROM envs').map(e => `${e.id}:${online(e)}`).join();
    if (now !== presence) { presence = now; changed(); }
    for (const res of streams) res.write(': keep-alive\n\n');
  }, Math.min(15_000, Math.max(250, offlineMs / 3)));
  let closing: Promise<void> | undefined;
  const close = () => closing ||= new Promise<void>(done => {
    clearInterval(sweep); clearTimeout(stateTimer);
    for (const res of streams) res.end();
    streams.clear();
    for (const set of waiters.values()) for (const wakeOne of [...set]) wakeOne();
    server.close(() => { store.close(); done(); });
    setTimeout(() => server.closeAllConnections(), 500).unref();
  });
  return { server, store, close };
}

function isEntryPoint() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}
if (isEntryPoint()) {
  const port = Number(process.env.PORT || 8080), host = process.env.HOST || '127.0.0.1';
  const dataDir = process.env.DAC_DATA_DIR || '.dac-server';
  const publicUrl = (process.env.DAC_PUBLIC_URL || `http://127.0.0.1:${port}`).replace(/\/$/, '');
  if (process.argv[2] === 'login-link') {
    const store = new Store(dataDir), link = `${publicUrl}/#login=${store.loginCode()}`;
    store.close();
    console.log(`${renderUnicodeCompact(link, { border: 2 })}\n${link}\nWorks once, for 10 minutes`);
  } else {
    try {
      const app = createRemoteServer({ ownerToken: process.env.DAC_OWNER_TOKEN || '', dataDir, publicUrl });
      app.server.listen(port, host, () => console.log(`remote control listening on ${host}:${port} for ${publicUrl}`));
      const stop = () => { app.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
    } catch (e) { console.error(`Startup failed: ${(e as Error).message}`); process.exitCode = 1; }
  }
}
