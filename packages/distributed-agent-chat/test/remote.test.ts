import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { claudeDriver } from '../src/remote/drivers/claude';
import { codexDriver } from '../src/remote/drivers/codex';
import { mockDriver } from '../src/remote/drivers/mock';
import { piDriver } from '../src/remote/drivers/pi';
import type { TurnContext } from '../src/remote/drivers/types';
import { api, ApiError, runMachine } from '../src/remote/machine';
import { serverOrigin, type ApprovalRequest, type Decision, type EnvironmentInfo, type MachineEvent } from '../src/remote/protocol';
import { createRemoteServer } from '../src/remote/server';

const owner = 'owner-token-for-tests-0123456789abcdef';

async function until<T>(check: () => Promise<T | undefined | false>, label: string, ms = 8000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await delay(20)) { const value = await check(); if (value) return value; }
  throw Error(`Timed out waiting for ${label}`);
}

async function harness(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dac-remote-'));
  const app = createRemoteServer({ ownerToken: owner, dataDir: join(root, 'server'), publicUrl: 'http://127.0.0.1', pollMs: 300, offlineMs: 1500 });
  await new Promise<void>(done => app.server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(app.server.address() as any).port}`;
  const machines: { stop(): Promise<void> }[] = [];
  t.after(async () => { for (const m of machines) await m.stop(); await app.close(); await rm(root, { recursive: true, force: true }); });

  async function request(path: string, body?: unknown, headers: Record<string, string> = { Authorization: `Bearer ${owner}` }, method?: string) {
    const response = await fetch(origin + path, { method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() as any, cookie: response.headers.get('set-cookie') ?? '' };
  }
  const state = async () => (await request('/api/state')).data;
  const session = async (id: string) => (await state()).sessions.find((s: any) => s.id === id);
  const events = async (id: string): Promise<any[]> => (await request(`/api/sessions/${id}/events`)).data.events;
  const reply = async (id: string) => (await events(id)).filter(e => e.kind === 'text').map(e => e.data.text).join('');
  /** Waits for the turn started by the n-th message of the session to end. */
  const finished = (id: string, turns = 1) => until(async () => {
    const list = await events(id);
    return list.filter(e => e.kind === 'status' && ['idle', 'error'].includes(e.data.status)).length >= turns && list;
  }, `turn ${turns} of ${id}`);
  const asked = (id: string, n = 1) => until(async () => (await events(id)).filter(e => e.kind === 'approval')[n - 1]?.data, `approval ${n}`);

  async function pair() {
    const start = await api(origin, '', '/api/pair/start', { name: 'tester', platform: 'test' });
    assert.equal((await api(origin, '', '/api/pair/poll', { secret: start.secret })).status, 'pending');
    assert.equal((await request(`/api/pairs/${start.code}/approve`, {})).status, 200);
    const done = await api(origin, '', '/api/pair/poll', { secret: start.secret });
    assert.equal(done.status, 'approved');
    return { start, ...done } as { start: any; token: string; machine: string };
  }
  async function machine(token: string, overrides: Partial<EnvironmentInfo> = {}) {
    const dir = overrides.dir ?? join(root, 'work');
    await mkdir(join(dir, 'alpha'), { recursive: true });
    const info: EnvironmentInfo = { name: 'tester', dir, projects: ['alpha'], agents: ['mock'], spawn: 'same-dir', git: false, capacity: 2, mode: 'default', ...overrides };
    const stop = new AbortController();
    let ready!: (environment: string) => void;
    const registered = new Promise<string>(done => { ready = done; });
    const done = runMachine({ server: origin, token, info, dataDir: join(root, 'machine'), drivers: () => mockDriver(1), retryMs: 30, pollTimeoutMs: 5000, onReady: ready }, stop.signal);
    done.catch(() => {});
    const handle = { env: await Promise.race([registered, done.then(() => '')]), dir, done, stop: async () => { stop.abort(); await done.catch(() => {}); } };
    machines.push(handle);
    return handle;
  }
  const create = async (env: string, text: string, extra: Record<string, unknown> = {}) => {
    const response = await request('/api/sessions', { env, text, ...extra });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data.id as string;
  };
  const send = async (id: string, text: string) => assert.equal((await request(`/api/sessions/${id}/prompt`, { text })).status, 200);
  return { root, origin, request, state, session, events, reply, finished, asked, pair, machine, create, send };
}

test('remote: sign-in, one-time links, origin checks and pairing', async t => {
  const h = await harness(t);
  assert.equal((await h.request('/api/state', undefined, {})).status, 401);
  assert.equal((await h.request('/api/login', { token: 'wrong' }, {})).status, 401);
  const login = await h.request('/api/login', { token: owner }, {});
  assert.equal(login.status, 200);
  assert.match(login.cookie, /dac_session=dacw_.*HttpOnly; SameSite=Strict/);
  const cookie = login.cookie.split(';')[0];
  assert.equal((await h.request('/api/state', undefined, { Cookie: cookie })).status, 200);
  assert.equal((await h.request('/api/login-codes', {}, { Cookie: cookie, Origin: 'https://elsewhere.example' })).status, 403);
  const link = await h.request('/api/login-codes', {}, { Cookie: cookie });
  const code = new URL(link.data.url).hash.replace('#login=', '');
  assert.equal((await h.request('/api/login', { code }, {})).status, 200);
  assert.equal((await h.request('/api/login', { code }, {})).status, 401, 'a link works once');
  await h.request('/api/logout', {}, { Cookie: cookie });
  assert.equal((await h.request('/api/state', undefined, { Cookie: cookie })).status, 401);

  const paired = await h.pair();
  await assert.rejects(api(h.origin, '', '/api/pair/poll', { secret: paired.start.secret }), (e: ApiError) => e.status === 404, 'the token is handed out once');
  assert.equal((await h.request('/api/state', undefined, { Authorization: `Bearer ${paired.token}` })).status, 401, 'a machine is not the owner');
  await assert.rejects(api(h.origin, owner, '/api/machine/environments', { instance: 'x', info: {} }), (e: ApiError) => e.status === 401);
  const refused = await api(h.origin, '', '/api/pair/start', { name: 'stranger', platform: 'test' });
  await h.request(`/api/pairs/${refused.code}/deny`, {});
  assert.equal((await api(h.origin, '', '/api/pair/poll', { secret: refused.secret })).status, 'denied');
  const page = await fetch(h.origin + '/');
  assert.match(page.headers.get('content-security-policy')!, /default-src 'self'/);
  const markup = await page.text();
  assert.match(markup, /<script src="\/app.js"/);
  // Everything the page loads is served from here: the deployed coordinator has no internet access.
  assert.doesNotMatch(markup, /(src|href)="https?:/);
  const font = await fetch(h.origin + '/fonts/geist-latin.woff2');
  assert.deepEqual([font.status, font.headers.get('content-type'), font.headers.get('cache-control')], [200, 'font/woff2', 'public, max-age=31536000, immutable']);
  assert.equal((await fetch(h.origin + '/icons.js')).status, 200);
  assert.throws(() => serverOrigin('http://agents.example.com'), /HTTPS/);
});

test('remote: a session streams a reply and the next message resumes the same agent session', async t => {
  const h = await harness(t), m = await h.machine((await h.pair()).token);
  const id = await h.create(m.env, 'first message here');
  await h.finished(id);
  assert.match(await h.reply(id), /^Echo \(new, default\) in .*work: first message here$/);
  const before = await h.session(id);
  assert.equal(before.title, 'first message here');
  assert.match(before.providerSession, /^mock-/);
  await h.send(id, 'again');
  await h.finished(id, 2);
  assert.match(await h.reply(id), /Echo \(resumed, default\).*again$/);
  assert.deepEqual((await h.events(id)).filter(e => e.kind === 'user').map(e => e.data.text), ['first message here', 'again']);
  const project = await h.create(m.env, 'in project', { project: 'alpha', mode: 'plan' });
  await h.finished(project);
  assert.match(await h.reply(project), /new, plan\) in .*alpha: in project/);
  for (const bad of [{ project: '../up' }, { project: 'beta' }, { agent: 'claude' }, { mode: 'bypassPermissions' }]) {
    assert.equal((await h.request('/api/sessions', { env: m.env, ...bad })).status, 400, JSON.stringify(bad));
  }
});

test('remote: approvals can be allowed, denied or remembered, and questions answered', async t => {
  const h = await harness(t), m = await h.machine((await h.pair()).token);
  const id = await h.create(m.env, '[approve] please');
  const first: ApprovalRequest = await h.asked(id);
  assert.equal(first.title, 'touch approved.txt');
  assert.equal((await h.session(id)).status, 'waiting');
  assert.deepEqual((await h.state()).asks.map((a: any) => [a.session, a.id, a.title]), [[id, first.id, 'touch approved.txt']], 'answerable from the first screen');
  assert.equal((await h.request(`/api/approvals/${first.id}`, { decision: 'deny' })).status, 200);
  assert.equal((await h.request(`/api/approvals/${first.id}`, { decision: 'allow' })).status, 409, 'answered once');
  await h.finished(id);
  assert.match(await h.reply(id), /Denied, so nothing ran/);
  await h.send(id, '[approve] again');
  await h.request(`/api/approvals/${(await h.asked(id, 2)).id}`, { decision: 'allow_session' });
  await h.finished(id, 2);
  await h.send(id, '[approve] third');
  const list = await h.finished(id, 3);
  assert.equal(list.filter(e => e.kind === 'approval').length, 2, 'remembered for the session');
  const question = await h.create(m.env, '[question]');
  const ask: ApprovalRequest = await h.asked(question);
  assert.equal(ask.type, 'question');
  await h.request(`/api/approvals/${ask.id}`, { decision: 'allow', answers: { [ask.questions![0].id]: 'Blue' } });
  await h.finished(question);
  assert.match(await h.reply(question), /You picked Blue/);
});

test('remote: stop cancels a waiting approval, follow-ups queue, failures are reported', async t => {
  const h = await harness(t), m = await h.machine((await h.pair()).token);
  const id = await h.create(m.env, '[approve] then stop');
  const ask = await h.asked(id);
  await h.request(`/api/sessions/${id}/interrupt`, {});
  const stopped = await h.finished(id);
  assert.ok(stopped.some(e => e.kind === 'resolved' && e.data.id === ask.id && e.data.decision === 'cancelled'));
  assert.ok(stopped.some(e => e.kind === 'note' && e.data.text === 'Stopped'));
  assert.equal((await h.session(id)).approvals, 0, 'nothing left waiting');

  const slow = await h.create(m.env, '[slow]');
  await until(async () => (await h.session(slow)).status === 'working', 'slow turn');
  await h.send(slow, 'after the slow one');
  await h.request(`/api/sessions/${slow}/interrupt`, {});
  await h.finished(slow);
  assert.equal((await h.session(slow)).status, 'idle', 'stop also drops what was queued');

  const queued = await h.create(m.env, 'one');
  await h.send(queued, 'two');
  await h.finished(queued, 2);
  assert.match(await h.reply(queued), /one.*two/s);

  const failing = await h.create(m.env, '[fail]');
  await h.finished(failing);
  const after = await h.session(failing);
  assert.equal(after.status, 'error');
  assert.equal(after.error, 'Mock agent failure');
});

test('remote: worktree sessions get their own checkout', async t => {
  const h = await harness(t), dir = join(h.root, 'repo');
  await mkdir(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' }).toString();
  git('init', '-q', '-b', 'main'); await writeFile(join(dir, 'a.txt'), 'a');
  git('add', 'a.txt'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'a');
  const m = await h.machine((await h.pair()).token, { dir, git: true, projects: [] });
  const id = await h.create(m.env, 'in a worktree', { spawn: 'worktree' });
  await h.finished(id);
  const s = await h.session(id);
  assert.match(s.cwd, /worktrees/);
  assert.equal(s.branch, `dac/${id.slice(0, 8)}`);
  assert.match(git('branch', '--list', 'dac/*'), new RegExp(s.branch));
});

test('remote: presence, restart of dac rc, and revocation', async t => {
  const h = await harness(t), paired = await h.pair(), m = await h.machine(paired.token);
  const id = await h.create(m.env, '[slow]');
  await until(async () => (await h.session(id)).status === 'working', 'running turn');
  await m.stop();
  assert.equal((await h.state()).environments[0].online, false);
  await until(async () => (await h.session(id)).status === 'idle', 'turn closed on disconnect');
  assert.ok((await h.events(id)).some(e => e.kind === 'note' && /disconnected/.test(e.data.text)));
  assert.equal((await h.request(`/api/sessions/${id}/prompt`, { text: 'anyone?' })).status, 409);

  const again = await h.machine(paired.token);
  assert.equal(again.env, m.env, 'the same folder keeps its identity');
  await h.send(id, 'back');
  await h.finished(id, 2);
  assert.match(await h.reply(id), /Echo \(resumed/);
  assert.equal((await h.request(`/api/machines/${paired.machine}`, undefined, undefined, 'DELETE')).status, 200);
  await assert.rejects(again.done, (e: ApiError) => e.status === 401 && /revoked/.test(e.message));
  assert.equal((await h.state()).sessions.length, 0);
});

function collect(answer: Decision, extra: Partial<TurnContext> = {}) {
  const events: MachineEvent[] = [], asks: Omit<ApprovalRequest, 'id'>[] = [];
  const context: TurnContext = { text: 'go', cwd: resolve('.'), mode: 'default', providerSession: '', signal: new AbortController().signal,
    emit: e => events.push(e), ask: async r => { asks.push(r); return answer; }, ...extra };
  const text = () => events.flatMap(e => e.kind === 'text' ? [e.data.text] : []).join('');
  return { context, events, asks, text };
}

test('remote: HEAD matches GET, https sends HSTS, and /readyz is unauthenticated', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dac-remote-'));
  // publicUrl is https, so responses carry Strict-Transport-Security.
  const app = createRemoteServer({ ownerToken: owner, dataDir: join(root, 'server'), publicUrl: 'https://coordinator.example.test', pollMs: 300, offlineMs: 1500 });
  await new Promise<void>(done => app.server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(app.server.address() as any).port}`;
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });

  // HEAD answers like GET but without a body.
  const get = await fetch(origin + '/app.js');
  const head = await fetch(origin + '/app.js', { method: 'HEAD' });
  assert.equal(get.status, 200); assert.equal(head.status, 200);
  assert.equal(await head.text(), '', 'HEAD has no body');
  assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
  assert.equal(head.headers.get('content-length'), String((await get.arrayBuffer()).byteLength));
  assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(origin + '/icons.js', { method: 'HEAD' })).status, 200);

  // https deployments pin the scheme.
  for (const path of ['/', '/app.css', '/healthz']) {
    const response = await fetch(origin + path);
    assert.equal(response.headers.get('strict-transport-security'), 'max-age=31536000', path);
  }

  // Readiness needs no credentials and reports a broken store as 503.
  const ready = await fetch(origin + '/readyz');
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { ok: true });
  const realGet = (app.store as any).get.bind(app.store);
  (app.store as any).get = () => { throw Error('store down'); };
  try {
    const down = await fetch(origin + '/readyz');
    assert.equal(down.status, 503);
  } finally { (app.store as any).get = realGet; }
});

test('remote: codex driver relays approvals and interrupts', async () => {
  const driver = codexDriver(process.execPath, [resolve('test/fixtures/remote-codex.mjs')]);
  try {
    const allowed = collect({ decision: 'allow_session' });
    await driver.turn(allowed.context);
    assert.equal(allowed.asks[0].title, 'ls');
    assert.equal(allowed.text(), 'decision=acceptForSession');
    assert.deepEqual(allowed.events.find(e => e.kind === 'meta'), { kind: 'meta', data: { providerSession: 'thread-1' } });
    assert.ok(allowed.events.some(e => e.kind === 'tool' && e.data.status === 'ok'));
    const denied = collect({ decision: 'deny' });
    await driver.turn(denied.context);
    assert.equal(denied.text(), 'decision=decline');
    const stop = new AbortController(), hung = collect({ decision: 'allow' }, { text: 'hang', signal: stop.signal });
    const running = driver.turn(hung.context);
    setTimeout(() => stop.abort(), 100);
    await running;
    // Stop tears the process down; the next message must continue the same thread in a new one.
    const resumed = collect({ decision: 'allow' });
    await driver.turn(resumed.context);
    assert.equal(resumed.text(), 'decision=accept');
    assert.deepEqual(resumed.events.find(e => e.kind === 'meta'), { kind: 'meta', data: { providerSession: 'thread-1' } });
  } finally { await driver.close(); }
});

test('remote: pi driver turns the approval extension dialog into an approval', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dac-pi-'));
  process.env.DAC_OWNER_TOKEN = 'must-not-reach-agents';
  const driver = piDriver(process.execPath, 'unused-extension.ts', { sessionId: 's1', dataDir: dir }, [resolve('test/fixtures/remote-pi.mjs')]);
  t.after(async () => { delete process.env.DAC_OWNER_TOKEN; await driver.close(); await rm(dir, { recursive: true, force: true }); });
  const run = collect({ decision: 'deny' });
  await driver.turn(run.context);
  assert.equal(run.asks[0].tool, 'bash');
  assert.equal(run.asks[0].title, 'rm -r build');
  assert.equal(run.text(), 'choice=Deny mode=default token=hidden (final)', 'streamed text once, unstreamed text too');
  assert.ok(run.events.some(e => e.kind === 'usage' && e.data.output === 7));
});

test('remote: claude driver asks before tools, remembers narrowly, and answers questions', async () => {
  const seen: any[] = [];
  const fake = ((input: any) => (async function* () {
    const { canUseTool } = input.options;
    const first = await input.prompt[Symbol.asyncIterator]().next();
    seen.push({ prompt: first.value.message.content, resume: input.options.resume, mode: input.options.permissionMode });
    yield { type: 'system', subtype: 'init', session_id: 'sess-1' };
    for (const command of ['make test', 'make test', 'make clean']) seen.push((await canUseTool('Bash', { command }, {})).behavior);
    seen.push(await canUseTool('AskUserQuestion', { questions: [{ question: 'Pick?', header: 'h', options: [{ label: 'x' }] }] }, {}));
    yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'done' } } };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 1, output_tokens: 1 } };
  })()) as any;
  const driver = claudeDriver('/usr/bin/claude', fake);
  const run = collect({ decision: 'allow_session', answers: { 'Pick?': 'x' } }, { providerSession: 'earlier' });
  await driver.turn(run.context);
  assert.deepEqual(seen[0], { prompt: 'go', resume: 'earlier', mode: 'default' });
  assert.deepEqual(seen.slice(1, 4), ['allow', 'allow', 'allow']);
  assert.deepEqual(run.asks.map(a => a.title), ['make test', 'make clean', 'Claude has a question'], 'only the identical command is remembered');
  assert.deepEqual(seen[4].updatedInput.answers, { 'Pick?': 'x' });
  assert.equal(run.text(), 'done');
});
