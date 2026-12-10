// Remote control web client. Everything from the server is rendered with textContent, never as HTML.
'use strict';
const $ = id => document.getElementById(id);
function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else if (value !== false && value !== undefined && value !== null) node.setAttribute(key, value);
  }
  node.append(...children.flat(2).filter(c => c !== undefined && c !== null && c !== false && c !== ''));
  return node;
}
function icon(name) {
  const make = (tag, attributes) => { const node = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, v); return node; };
  const svg = make('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', class: 'icon', 'aria-hidden': 'true' });
  svg.append(...(ICONS[name] || []).map(([tag, attributes]) => make(tag, attributes)));
  return svg;
}
for (const element of document.querySelectorAll('[data-icon]')) element.prepend(icon(element.dataset.icon));

let state = null, stream = null, cursor = 0, view = null, refreshTimer = 0, retryTimer = 0;
const route = () => Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
const agentNames = { claude: ['Claude Code', 'Claude'], codex: ['Codex', 'Codex'], pi: ['Pi', 'Pi'], mock: ['Mock agent', 'Mock'] };
const agentName = agent => agentNames[agent]?.[0] ?? agent;
const shortAgent = agent => agentNames[agent]?.[1] ?? agent;
const folderName = path => path.split('/').filter(Boolean).pop() || path;
const tilde = path => path.replace(/^\/(?:home|Users)\/[^/]+/, '~');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const capital = word => word.charAt(0).toUpperCase() + word.slice(1);

async function api(path, body, method) {
  const response = await fetch(path, { method: method || (body === undefined ? 'GET' : 'POST'),
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { if (response.status === 401 && path !== '/api/login') showLogin(); throw Object.assign(Error(data.error || 'Request failed. Try again.'), { status: response.status }); }
  return data;
}
const failure = (what, error) => error.status ? `Couldn't ${what}: ${error.message}` : `Couldn't ${what}. Check your connection and try again.`;

// ---- the signature: a lamp and a prompt-style address ----
const sessionById = id => state.sessions.find(s => s.id === id);
const envOf = session => state.environments.find(e => e.id === session?.env);
const lamp = kind => h('span', { class: `lamp ${kind}`, 'aria-hidden': 'true' });
const addr = (host, place) => h('span', { class: 'addr' }, host, place && h('span', { class: 'colon' }, ':'), place);
function whereOf(session) {
  const env = envOf(session);
  return [env?.machineName ?? 'removed', session?.project || (env ? folderName(env.info.dir) : '')];
}
const address = session => addr(...whereOf(session));
/** [lamp, word] for a session. A machine that is away outranks whatever the session last said. */
function tone(session) {
  if (!envOf(session)?.online) return ['off', 'offline'];
  if (session.approvals || session.status === 'waiting') return ['ask', 'needs you'];
  return { working: ['run', 'working'], queued: ['queued', 'queued'], error: ['fail', 'failed'] }[session.status] ?? ['idle', 'idle'];
}

// ---- sign-in and pairing ----
function showLogin(message = '') {
  stream?.close(); stream = null; state = null;
  $('app').hidden = true; const gate = $('gate'); gate.hidden = false;
  const input = h('input', { type: 'password', name: 'token', autocomplete: 'current-password', required: true });
  const problem = h('p', { class: 'problem', role: 'alert' }, message);
  gate.replaceChildren(h('form', { class: 'gate-card enter', onsubmit: async e => {
    e.preventDefault();
    try { await api('/api/login', { token: input.value }); await start(); } catch (error) { problem.textContent = error.message; }
  } },
  h('header', {}, h('img', { src: '/icon.svg', alt: '', width: 40, height: 40 }), h('h1', {}, 'Remote control'), h('p', { class: 'muted' }, 'Sign in to reach your machines')),
  h('label', { class: 'field' }, 'Owner token', input), problem,
  h('button', { class: 'primary', type: 'submit' }, 'Sign in'),
  h('p', { class: 'hint' }, 'Or open a one-time link from a device that is already signed in')));
}
async function showPairing(code) {
  const home = $('home');
  const done = message => home.replaceChildren(h('div', { class: 'pairing enter' }, h('p', {}, message),
    h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => { location.hash = ''; } }, 'Back'))));
  try {
    const pair = await api(`/api/pairs/${encodeURIComponent(code)}`);
    if (pair.status !== 'pending') return done('This pairing request was already answered');
    const answer = async verb => { try { await api(`/api/pairs/${pair.code}/${verb}`, {}); done(verb === 'approve' ? `${pair.name} is paired` : 'Pairing denied'); } catch (e) { done(e.message); } };
    home.replaceChildren(h('div', { class: 'pairing enter' },
      h('div', { class: 'slip-head' }, lamp('ask'), addr(pair.name, ''), h('span', { class: 'platform' }, pair.platform)),
      h('h1', {}, `${pair.name} wants to pair`),
      h('p', { class: 'muted' }, 'Sessions you start here will run on it, as your user. Approve only if it shows this code.'),
      h('p', { class: 'pair-code' }, pair.code),
      h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => answer('deny') }, 'Deny'), h('button', { class: 'primary', type: 'button', onclick: () => answer('approve') }, 'Approve'))));
  } catch (e) { done(e.message); }
}

// ---- pending requests, written as clearance slips ----
const shellTools = new Set(['Bash', 'bash', 'shell', 'execCommandApproval']);
const editTools = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'edit', 'write', 'applyPatchApproval']);
/** What is being asked, in words, with the exact thing it would do. */
function describe(request, session) {
  const detail = request.detail || '', title = request.title || '';
  if (request.type === 'question') {
    const questions = request.questions || [];
    return { question: questions.length === 1 ? questions[0].question : `${agentName(session?.agent)} has ${questions.length} questions`, subject: questions.map(q => q.question).join(' ') };
  }
  if (request.type === 'plan') return { question: 'Approve this plan?', plan: detail, subject: 'plan' };
  if (shellTools.has(request.tool)) {
    // Agents send the command with a description before it (Claude) or a folder and reason after it (Codex).
    const parts = detail.split(/\n\n+/).filter(p => p && !/^in \/[^\n]*$/.test(p));
    const at = parts.findIndex(p => p.startsWith(title.replace(/…$/, '')));
    const command = at < 0 ? title : at === 0 ? parts[0] : parts.slice(at).join('\n\n');
    const why = at < 0 ? (detail === title ? '' : detail) : (at === 0 ? parts.slice(1) : parts.slice(0, at)).join('\n');
    return { question: 'Run this command?', why, command, subject: command.split('\n')[0] };
  }
  if (editTools.has(request.tool)) return { question: 'Change this file?', path: title, diff: detail.split('\n').filter(line => line !== title).join('\n').trim(), subject: title };
  if (request.tool === 'permissions') return { question: 'Grant more access?', why: title, text: detail, subject: title };
  if (request.tool === 'pi') return { question: title, why: detail, subject: title };
  return { question: `Allow ${request.tool}?`, why: detail.includes(title) ? '' : title, text: detail || title, subject: title };
}
function code(text, { diff = false, prose = false } = {}) {
  const pre = h('pre', { class: prose ? 'prose' : false });
  if (!diff) pre.textContent = text;
  else pre.append(...text.split('\n').map(line => h('span', { class: `line${line.startsWith('+') ? ' add' : line.startsWith('-') ? ' del' : ''}` }, line || ' ')));
  return pre;
}
const terminal = command => h('pre', { class: 'terminal' }, h('span', { class: 'prompt-sign' }, '$ '), command);
function band(d) {
  if (d.command) { const pre = code(d.command); pre.prepend(h('span', { class: 'prompt-sign' }, '$ ')); return h('div', { class: 'band' }, pre); }
  if (d.path !== undefined) return h('div', { class: 'band' }, h('span', { class: 'path' }, d.path), d.diff && code(d.diff, { diff: true }));
  if (d.plan) return h('div', { class: 'band' }, code(d.plan, { prose: true }));
  if (d.text) return h('div', { class: 'band' }, code(d.text));
}
function questionFields(request, submit) {
  const chosen = new Map(), questions = request.questions || [], quick = questions.length === 1 && !questions[0].multi;
  const answers = () => Object.fromEntries([...chosen].map(([id, set]) => [id, [...set].join(', ').trim()]).filter(([, value]) => value));
  const send = () => submit(answers());
  const node = h('div', { class: 'options' }, questions.map(q => {
    const list = h('fieldset', {}, questions.length > 1 && h('legend', {}, q.question));
    const other = h('input', { type: 'text', placeholder: 'Or type an answer', 'aria-label': `Your own answer to: ${q.question}`,
      oninput: e => { chosen.set(q.id, new Set([e.target.value])); list.querySelectorAll('.option').forEach(b => b.setAttribute('aria-pressed', 'false')); },
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); send(); } } });
    list.append(...q.options.map(o => h('button', { type: 'button', class: 'option', 'aria-pressed': 'false', onclick: e => {
      const set = q.multi ? chosen.get(q.id) || new Set() : new Set();
      if (q.multi && set.has(o.label)) set.delete(o.label); else set.add(o.label);
      chosen.set(q.id, set); other.value = '';
      if (!q.multi) list.querySelectorAll('.option').forEach(b => b.setAttribute('aria-pressed', 'false'));
      e.currentTarget.setAttribute('aria-pressed', String(set.has(o.label)));
      if (quick) send();
    } }, h('strong', {}, o.label), o.description && h('span', {}, o.description))), other);
    return list;
  }));
  return { node, send, quick };
}
function slip(request, session, onHome) {
  const d = describe(request, session), problem = h('p', { class: 'problem', role: 'alert' });
  // Away from its session a slip says where it comes from; inside, the page header already does.
  const card = h('article', { class: 'slip', 'data-key': request.id },
    onHome && h('div', { class: 'slip-head' }, lamp('ask'),
      h('a', { href: `#s=${session.id}`, title: 'Open session' }, address(session)),
      session.branch && h('span', { class: 'branch' }, session.branch),
      h('span', { class: 'agent' }, agentName(session.agent))),
    h('h3', { class: 'slip-q' }, d.question), d.why && h('p', { class: 'slip-why' }, d.why), band(d));
  const respond = async payload => {
    const buttons = card.querySelectorAll('button'); buttons.forEach(b => b.disabled = true); problem.textContent = '';
    try { await api(`/api/approvals/${request.id}`, payload); }
    catch (e) { problem.textContent = e.message; buttons.forEach(b => b.disabled = false); }
  };
  const button = (label, payload, primary) => h('button', { type: 'button', class: primary ? 'primary' : false, onclick: () => respond(payload) }, label);
  if (request.type === 'question') {
    const fields = questionFields(request, answers => {
      if (!Object.keys(answers).length) { problem.textContent = 'Pick an option or type an answer'; return; }
      respond({ decision: 'allow', answers });
    });
    card.append(fields.node, problem, h('div', { class: 'slip-actions' }, button('Skip', { decision: 'deny' }), h('button', { type: 'button', class: fields.quick ? false : 'primary', onclick: fields.send }, 'Send answer')));
  } else {
    const plan = request.type === 'plan';
    card.append(problem, h('div', { class: 'slip-actions' },
      button(plan ? 'Keep planning' : 'Deny', { decision: 'deny' }),
      request.canAllowSession && button('Allow for session', { decision: 'allow_session' }),
      button(plan ? 'Approve plan' : 'Allow once', { decision: 'allow' }, true)));
  }
  return card;
}
const outcomeWords = { allow: 'Allowed once', allow_session: 'Allowed for session', deny: 'Denied', cancelled: 'No longer needed' };
/** An answered request shrinks to one line of record. */
function record(request, data, session) {
  const d = describe(request, session), allowed = data.decision.startsWith('allow');
  const line = (ok, word, what) => h('p', { class: `record ${ok ? 'ok' : data.decision === 'deny' ? 'no' : 'gone'}` }, icon(ok ? 'check' : 'x'), h('span', { class: 'outcome' }, word), what && h('span', { class: 'record-what' }, what));
  if (request.type === 'question') {
    if (allowed && data.answers && Object.keys(data.answers).length) return h('div', { class: 'answers-given' }, (request.questions || []).map(q => line(true, data.answers[q.id] ?? 'Skipped', q.question)));
    return line(false, data.decision === 'cancelled' ? 'No longer needed' : 'Skipped', d.subject);
  }
  if (request.type === 'plan') return line(allowed, allowed ? 'Plan approved' : data.decision === 'deny' ? 'Kept planning' : 'No longer needed');
  return line(allowed, outcomeWords[data.decision] ?? data.decision, d.subject);
}

// ---- sidebar ----
function sessionRow(s) {
  const [kind, word] = tone(s);
  return h('a', { class: 'row', href: `#s=${s.id}`, 'aria-current': s.id === route().s ? 'page' : false },
    lamp(kind), h('span', { class: 'row-title' }, s.title || 'New session'),
    h('span', { class: 'row-meta' }, address(s), h('span', {}, shortAgent(s.agent)), ['off', 'fail', 'queued'].includes(kind) && h('span', { class: `word ${kind}` }, word)));
}
const pairRow = p => h('a', { class: 'row', href: `#pair=${p.code}`, 'aria-current': route().pair === p.code ? 'page' : false },
  lamp('ask'), h('span', { class: 'row-title' }, `${p.name} wants to pair`), h('span', { class: 'row-meta' }, h('span', { class: 'addr' }, p.code)));
const group = (key, label, rows) => rows.length ? h('section', { class: 'group', 'data-group': key }, h('h2', { class: 'section' }, label, h('span', { class: 'count' }, String(rows.length))), rows) : null;
function renderSidebar() {
  const current = route().s;
  const sessions = state.sessions.filter(s => !s.archived || s.id === current);
  const needs = sessions.filter(s => tone(s)[0] === 'ask');
  const running = sessions.filter(s => ['run', 'queued'].includes(tone(s)[0]));
  const rest = sessions.filter(s => !needs.includes(s) && !running.includes(s));
  const groups = [group('needs', 'Needs you', [...state.pairs.map(pairRow), ...needs.map(sessionRow)]), group('running', 'Running', running.map(sessionRow)), group('recent', 'Recent', rest.map(sessionRow))].filter(Boolean);
  $('sessions').replaceChildren(...(groups.length ? groups : [h('p', { class: 'empty' }, 'No sessions yet')]));
  $('machines').replaceChildren(...state.environments.map(env => h('div', { class: 'machine' }, lamp(env.online ? 'run' : 'off'),
    h('button', { type: 'button', class: 'plain', disabled: !env.online, title: env.online ? 'New session here' : 'Offline', onclick: () => openCreate(env.id) }, addr(env.machineName, ''), h('span', { class: 'dir' }, tilde(env.info.dir))),
    h('button', { type: 'button', class: 'iconbtn', 'aria-label': `Manage ${env.machineName}`, onclick: () => manage(env) }, icon('ellipsis')))));
  $('machines-box').hidden = !state.environments.length;
  const waiting = state.asks.length + state.pairs.length;
  document.title = `${waiting ? `(${waiting}) ` : ''}Remote control`;
}

// ---- home: what is waiting, then the machines ----
const pairSlip = p => h('article', { class: 'slip', 'data-key': `pair-${p.code}` },
  h('div', { class: 'slip-head' }, lamp('ask'), addr(p.name, ''), h('span', { class: 'agent' }, p.platform)),
  h('h3', { class: 'slip-q' }, `${p.name} wants to pair`),
  h('div', { class: 'slip-actions' }, h('button', { type: 'button', onclick: () => { location.hash = `pair=${p.code}`; } }, 'Review')));
function fleetRow(env) {
  const sessions = state.sessions.filter(s => s.env === env.id && !s.archived);
  const asking = sessions.filter(s => s.approvals).length, busy = sessions.filter(s => ['working', 'queued'].includes(s.status)).length;
  const load = !env.online ? 'Offline' : [busy && `${busy} running`, asking && `${asking} waiting`].filter(Boolean).join(' · ') || 'Idle';
  return h('li', {}, lamp(env.online ? 'run' : 'off'),
    h('div', { class: 'what' }, addr(env.machineName, ''), h('p', {}, `${tilde(env.info.dir)} · ${env.info.agents.map(shortAgent).join(', ')}`)),
    h('span', { class: 'load' }, load),
    h('button', { type: 'button', class: 'small', disabled: !env.online, onclick: () => openCreate(env.id) }, 'New session'),
    h('button', { type: 'button', class: 'iconbtn', 'aria-label': `Manage ${env.machineName}`, onclick: () => manage(env) }, icon('ellipsis')));
}
function renderHome() {
  const home = $('home');
  let page = home.querySelector('.page.inbox');
  if (!page) {
    page = h('div', { class: 'page inbox enter' }, h('header', {}, h('h1'), h('p')), h('div', { class: 'asks' }), h('div', { class: 'fleet-slot' }));
    home.replaceChildren(page);
  }
  const online = state.environments.filter(e => e.online);
  const asks = state.asks.filter(a => envOf(sessionById(a.session))?.online);
  const waiting = asks.length + state.pairs.length;
  const running = state.sessions.filter(s => !s.archived && tone(s)[0] === 'run').length;
  page.classList.toggle('idle', !waiting && state.environments.length > 0);
  page.querySelector('h1').textContent = waiting ? 'Waiting for you' : online.length ? 'Nothing is waiting' : 'No machine connected';
  page.querySelector('header p').textContent = waiting ? plural(waiting, 'request') : !online.length ? 'Run this on the machine you want to drive' : running ? `${plural(running, 'session')} running` : 'Start a session, or wait for an agent to ask';
  // Slips are kept, not redrawn: someone may be halfway through typing an answer.
  const list = page.querySelector('.asks');
  const keys = new Set([...state.pairs.map(p => `pair-${p.code}`), ...asks.map(a => a.id)]);
  for (const child of [...list.children]) if (!keys.has(child.dataset.key)) child.remove();
  const shown = new Set([...list.children].map(c => c.dataset.key));
  for (const p of state.pairs) if (!shown.has(`pair-${p.code}`)) list.prepend(pairSlip(p));
  for (const a of asks) if (!shown.has(a.id)) list.append(slip(a, sessionById(a.session), true));
  const slot = page.querySelector('.fleet-slot');
  if (!online.length) slot.replaceChildren(terminal(`dac rc --server ${location.origin} --projects ~/Work`));
  else slot.replaceChildren();
  if (state.environments.length) slot.append(h('section', { class: 'fleet' },
    h('h2', { class: 'section' }, 'Machines', h('span', { class: 'count' }, `${online.length} of ${state.environments.length} online`)),
    h('ul', {}, state.environments.map(fleetRow))));
}

// ---- sheets ----
function sheet(title, ...content) {
  const dialog = $('sheet');
  dialog.replaceChildren(h('div', { class: 'sheet-head' }, h('h2', {}, title), h('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Close', onclick: () => dialog.close() }, icon('x'))),
    h('div', { class: 'sheet-body' }, content));
  if (!dialog.open) dialog.showModal();
}
const action = (label, iconName, run) => h('button', { type: 'button', class: 'navrow', onclick: run }, icon(iconName), label);
/** Destructive rows take a second tap instead of a browser confirm box. */
function twice(label, iconName, run) {
  const text = h('span', {}, label), button = h('button', { type: 'button', class: 'navrow danger' }, icon(iconName), text);
  button.onclick = async () => {
    if (button.dataset.armed) { try { await run(); $('sheet').close(); } catch (e) { text.textContent = e.message; } return; }
    button.dataset.armed = '1'; text.textContent = `Tap again to ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
  };
  return button;
}
function manage(env) {
  sheet(env.machineName,
    h('p', { class: 'record' }, lamp(env.online ? 'run' : 'off'), h('span', { class: 'outcome' }, env.online ? 'Online' : 'Offline'), h('span', { class: 'record-what' }, tilde(env.info.dir))),
    h('div', { class: 'list' },
      env.online && action('New session here', 'plus', () => { $('sheet').close(); openCreate(env.id); }),
      !env.online && twice('Forget this folder', 'trash-2', () => api(`/api/environments/${env.id}`, undefined, 'DELETE')),
      twice('Revoke this machine', 'x', () => api(`/api/machines/${env.machine}`, undefined, 'DELETE'))));
}

// ---- new session ----
function fill(select, options, selected) {
  select.replaceChildren(...options.map(([value, label]) => h('option', { value }, label)));
  if (options.some(([value]) => value === selected)) select.value = selected;
}
function syncCreate() {
  const form = $('create-form'), env = state.environments.find(e => e.id === form.elements.env.value);
  if (!env) return;
  const chosen = new FormData(form).get('agent'), keep = env.info.agents.includes(chosen) ? chosen : env.info.agents[0];
  form.querySelector('[data-group=agent]').replaceChildren(...env.info.agents.map(agent =>
    h('label', {}, h('input', { type: 'radio', name: 'agent', value: agent, checked: agent === keep }), h('span', {}, shortAgent(agent)))));
  fill(form.elements.project, [['', `Whole folder (${folderName(env.info.dir)})`], ...env.info.projects.map(p => [p, p])], form.elements.project.value);
  form.querySelector('[data-row=project]').hidden = !env.info.projects.length;
}
function openCreate(envId) {
  const online = state.environments.filter(e => e.online);
  if (!online.length) return sheet('No machine connected', h('p', { class: 'muted' }, 'Run this on the machine you want to drive'), terminal(`dac rc --server ${location.origin}`));
  const form = $('create-form');
  fill(form.elements.env, online.map(e => [e.id, `${e.machineName}  ${tilde(e.info.dir)}`]), envId || localStorage.getItem('dac.env'));
  syncCreate();
  const env = online.find(e => e.id === form.elements.env.value);
  form.elements.spawn.value = env.info.spawn; form.elements.mode.value = env.info.mode;
  form.querySelector('.problem').textContent = '';
  $('create').showModal();
}
$('create-form').elements.env.addEventListener('change', syncCreate);
$('create-form').addEventListener('submit', async e => {
  e.preventDefault();
  const form = e.target, data = Object.fromEntries(new FormData(form)), submit = e.submitter;
  submit.disabled = true;
  try {
    localStorage.setItem('dac.env', data.env);
    const { id } = await api('/api/sessions', data);
    $('create').close(); form.elements.text.value = '';
    await refresh(); location.hash = `s=${id}`;
  } catch (error) { form.querySelector('.problem').textContent = error.message; }
  finally { submit.disabled = false; }
});
document.querySelector('[data-close]').addEventListener('click', () => $('create').close());

// ---- transcript ----
function rich(node, text) {
  const parts = text.split('```');
  node.replaceChildren(...parts.map((part, i) => {
    if (i % 2) return h('pre', {}, part.replace(/^[\w+-]*\n/, '').replace(/\n+$/, ''));
    // Blank lines around a code block belong to the markdown, not to the layout.
    let prose = part;
    if (i > 0) prose = prose.replace(/^\n+/, '');
    if (i < parts.length - 1) prose = prose.replace(/\n+$/, '');
    return h('span', {}, prose.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).map(bit => bit.startsWith('`') && bit.length > 2 ? h('code', {}, bit.slice(1, -1)) : bit.startsWith('**') && bit.length > 4 ? h('strong', {}, bit.slice(2, -2)) : bit));
  }));
}
const toolIcon = name => [[/^(bash|shell)$/i, 'terminal'], [/^read$/i, 'file-text'], [/^(edit|multiedit|write|notebookedit)$/i, 'pencil'], [/^(grep|glob|find|ls)$/i, 'search'], [/web|fetch/i, 'globe']].find(([pattern]) => pattern.test(name))?.[1] ?? 'wrench';
const compact = n => n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n);
const duration = ms => { const s = Math.round(ms / 1000); return s >= 60 ? `${Math.floor(s / 60)} m ${s % 60} s` : `${s} s`; };
function applyEvent({ kind, data }) {
  const log = $('transcript');
  if (kind === 'meta' || kind === 'message') { view.text = null; return; }
  if (kind === 'status' && data.status !== 'error') return;
  if (kind === 'resolved') {
    const known = view.cards.get(data.id);
    if (known) { known.card.replaceWith(record(known.request, data, sessionById(view.id))); view.cards.delete(data.id); }
    return;
  }
  if (kind === 'text') {
    view.tools_group = null;
    if (!view.text) { view.text = { node: h('div', { class: 'msg agent' }), raw: '' }; log.append(view.text.node); }
    view.text.raw += data.text; rich(view.text.node, view.text.raw); return;
  }
  view.text = null;
  if (kind === 'tool') {
    let row = view.tools.get(data.id);
    if (!row) {
      // Tool calls that follow each other read as one block of activity.
      if (!view.tools_group) { view.tools_group = h('div', { class: 'tools' }); log.append(view.tools_group); }
      row = h('details', { class: 'tool' }, h('summary'), h('pre'));
      view.tools.set(data.id, row); view.tools_group.append(row);
    }
    const word = { running: 'running', ok: 'done', error: 'failed' }[data.status];
    row.firstChild.title = `${data.name}: ${word}`;
    row.firstChild.replaceChildren(icon(toolIcon(data.name)), h('span', { class: 'tool-title' }, data.title || data.name),
      h('span', { class: `state ${data.status}`, role: 'img', 'aria-label': word }, data.status === 'running' ? lamp('run') : icon(data.status === 'ok' ? 'check' : 'x')));
    if (data.detail) row.lastChild.replaceWith(code(data.detail, { diff: /^(edit|multiedit|write)$/i.test(data.name) }));
    return;
  }
  view.tools_group = null;
  if (kind === 'user') log.append(h('div', { class: 'msg user' }, data.text));
  else if (kind === 'note') log.append(h('p', { class: 'note' }, data.text));
  else if (kind === 'status') log.append(h('div', { class: 'fault' }, icon('x'), h('p', {}, data.error || 'The agent failed')));
  else if (kind === 'usage') {
    const parts = [data.ms && duration(data.ms), data.input > 0 && `${compact(data.input)} in`, data.output > 0 && `${compact(data.output)} out`, data.cost > 0 && `$${data.cost.toFixed(3)}`].filter(Boolean);
    if (parts.length) log.append(h('p', { class: 'usage' }, parts.join(' · ')));
  } else if (kind === 'approval') {
    const card = slip(data, sessionById(view.id), false);
    view.cards.set(data.id, { card, request: data }); log.append(card);
  }
}
const nearBottom = () => { const log = $('transcript'); return log.scrollHeight - log.scrollTop - log.clientHeight < 120; };
const toBottom = () => { const log = $('transcript'); log.scrollTop = log.scrollHeight; };
function receive(event) {
  if (!view || event.session !== view.id) return;
  if (!view.ready) return view.backlog.push(event);
  if (event.seq <= view.seq) return;
  view.seq = event.seq;
  const follow = nearBottom() || event.kind === 'approval';
  applyEvent(event);
  if (follow) toBottom();
}
async function openSession(id) {
  view = { id, seq: 0, ready: false, backlog: [], tools: new Map(), cards: new Map(), text: null, tools_group: null };
  const mine = view;
  $('transcript').replaceChildren(); $('notice').textContent = ''; $('prompt').value = sessionStorage.getItem(`dac.draft.${id}`) || '';
  const pane = $('session'); pane.classList.remove('enter'); void pane.offsetWidth; pane.classList.add('enter');
  renderSession();
  try {
    const { events } = await api(`/api/sessions/${id}/events`);
    if (view !== mine) return;
    for (const e of events) { applyEvent(e); view.seq = e.seq; }
    view.ready = true; view.backlog.splice(0).forEach(receive); toBottom();
  } catch (e) { $('notice').textContent = e.message; }
}
function renderSession() {
  const session = sessionById(view?.id);
  if (!session) { $('title').textContent = 'Session not found'; $('subtitle').replaceChildren(); $('status').textContent = ''; return; }
  const env = envOf(session), online = !!env?.online, [kind, word] = tone(session);
  const mode = { full: 'full access', plan: 'plan only', acceptEdits: 'accepting edits' }[session.mode];
  $('title').textContent = session.title || 'New session';
  $('subtitle').replaceChildren(...[lamp(kind), address(session), session.branch && h('span', { class: 'branch' }, session.branch),
    h('span', { class: 'agent' }, [agentName(session.agent), mode].filter(Boolean).join(', '))].filter(Boolean));
  $('status').className = kind; $('status').textContent = capital(word);
  const busy = ['queued', 'working', 'waiting'].includes(session.status);
  $('stop').hidden = !(busy && online);
  $('send').disabled = !online;
  $('prompt').placeholder = !online ? `${env?.machineName ?? 'The machine'} is offline` : busy ? 'Queue a follow-up' : `Message ${shortAgent(session.agent)}`;
}
function resumeCommand(s) {
  if (!s.providerSession) return '';
  const resume = { claude: `claude --resume ${s.providerSession}`, codex: `codex resume ${s.providerSession}`, pi: `pi --session ${s.providerSession}` }[s.agent];
  return resume ? `cd ${s.cwd} && ${resume}` : '';
}
$('menu').addEventListener('click', () => {
  const s = sessionById(view?.id); if (!s) return;
  const title = h('input', { type: 'text', value: s.title, maxlength: 80, 'aria-label': 'Session title' }), command = resumeCommand(s);
  const problem = h('p', { class: 'problem', role: 'alert' });
  const attempt = async (what, run) => { problem.textContent = ''; try { await run(); } catch (error) { problem.textContent = failure(what, error); } };
  sheet('Session',
    h('form', { class: 'row-input', onsubmit: e => { e.preventDefault(); attempt('rename the session', async () => { await api(`/api/sessions/${s.id}/rename`, { title: title.value }); $('sheet').close(); }); } }, title, h('button', { type: 'submit' }, 'Save')),
    problem,
    command && h('p', { class: 'muted' }, `Continue in a terminal on ${whereOf(s)[0]}`), command && terminal(command),
    h('div', { class: 'list' },
      action(s.archived ? 'Unarchive' : 'Archive', 'archive', () => attempt(s.archived ? 'unarchive the session' : 'archive the session', async () => { await api(`/api/sessions/${s.id}/archive`, { archived: !s.archived }); $('sheet').close(); location.hash = ''; })),
      twice('Delete this session', 'trash-2', async () => { await api(`/api/sessions/${s.id}`, undefined, 'DELETE'); location.hash = ''; })));
});
const prompt = $('prompt');
prompt.addEventListener('input', () => view && sessionStorage.setItem(`dac.draft.${view.id}`, prompt.value));
prompt.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) { e.preventDefault(); $('composer').requestSubmit(); } });
$('composer').addEventListener('submit', async e => {
  e.preventDefault();
  const text = prompt.value; if (!text.trim() || !view || $('send').disabled) return;
  $('send').disabled = true; $('notice').textContent = '';
  try { await api(`/api/sessions/${view.id}/prompt`, { text }); prompt.value = ''; sessionStorage.removeItem(`dac.draft.${view.id}`); toBottom(); }
  catch (error) { $('notice').textContent = error.message; }
  finally { $('send').disabled = false; }
});
$('stop').addEventListener('click', () => api(`/api/sessions/${view.id}/interrupt`, {}).catch(e => { $('notice').textContent = e.message; }));

// ---- live updates ----
function render() {
  if (!state) return;
  renderSidebar();
  const r = route();
  document.body.dataset.pane = r.s || r.pair ? 'main' : 'list';
  $('session').hidden = !r.s; $('home').hidden = !!r.s;
  if (r.s) renderSession(); else if (!r.pair) renderHome();
}
async function refresh() {
  state = { asks: [], ...await api('/api/state') };
  render();
}
const scheduleRefresh = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => refresh().catch(() => {}), 100); };
// A closed stream (for example during a server update) is retried until the state loads again.
function reconnect(wait = 3000) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => state && refresh().then(connect).catch(error => { if (error.status !== 401) reconnect(Math.min(wait * 2, 30_000)); }), wait);
}
function connect() {
  clearTimeout(retryTimer);
  stream?.close();
  stream = new EventSource(`/api/stream?after=${cursor}`);
  stream.onmessage = message => {
    const data = JSON.parse(message.data);
    if (data.type === 'state') return scheduleRefresh();
    cursor = Math.max(cursor, data.seq);
    receive(data);
    if (data.kind === 'approval') alertOwner(data);
  };
  stream.onerror = () => { if (stream.readyState === EventSource.CLOSED) reconnect(); };
}
function alertOwner(event) {
  if (document.visibilityState === 'visible' || !('Notification' in window) || Notification.permission !== 'granted') return;
  const session = sessionById(event.session), d = describe(event.data, session);
  const note = new Notification(`${whereOf(session).filter(Boolean).join(':')} needs you`, { body: `${d.question} ${d.subject}`, tag: event.data.id });
  note.onclick = () => { window.focus(); location.hash = `s=${event.session}`; };
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state) refresh().then(connect).catch(() => {}); });

function navigate() {
  if (!state) return;
  const r = route();
  if (r.s && view?.id !== r.s) openSession(r.s);
  if (!r.s) view = null;
  render();
  if (r.pair) showPairing(r.pair);
  if (r.env) { const env = r.env; history.replaceState(null, '', location.pathname); if (state.environments.some(e => e.id === env && e.online)) openCreate(env); }
}
addEventListener('hashchange', navigate);
$('new').addEventListener('click', () => openCreate());
$('signout').addEventListener('click', async () => {
  try { await api('/api/logout', {}); } catch (error) { if (error.status !== 401) return sheet('Sign out', h('p', { class: 'problem', role: 'alert' }, failure('sign out', error))); }
  showLogin();
});
$('phone').addEventListener('click', async () => {
  let code;
  try { code = await api('/api/login-codes', {}); }
  catch (error) { return sheet('Open on your phone', h('p', { class: 'problem', role: 'alert' }, failure('create a sign-in code', error))); }
  const { url, svg } = code;
  sheet('Open on your phone', h('p', { class: 'muted' }, 'With Tailscale on, scan once. The code signs that browser in and expires in 10 minutes.'),
    h('img', { class: 'qr', alt: 'Sign-in QR code', src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` }),
    h('pre', { class: 'terminal' }, url));
});
const notifyButton = $('notify');
const showNotify = () => { notifyButton.hidden = !('Notification' in window) || Notification.permission !== 'default'; };
notifyButton.addEventListener('click', async () => { await Notification.requestPermission(); showNotify(); });

async function start() {
  await refresh();
  $('gate').hidden = true; $('app').hidden = false; showNotify();
  cursor = state.seq; view = null; connect(); navigate();
}
(async () => {
  const { login } = route();
  if (login) {
    history.replaceState(null, '', location.pathname); // keep the one-time code out of history
    try { await api('/api/login', { code: login }); } catch (e) { return showLogin(e.message); }
  }
  start().catch(e => { if (e.status !== 401) showLogin(e.message); });
})();
