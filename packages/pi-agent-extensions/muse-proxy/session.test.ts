import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  REARM_ARGS_CHARS,
  REARM_LATEST_OUTPUT_CHARS,
  REARM_RESULT_CHARS,
  REARM_TAIL,
  REARM_TAIL_PLAIN,
  SessionTracker,
  buildRearmContent,
  clip,
  compactSystemPrompt,
  conversationKey,
  extractSteps,
  newSessionId,
  NO_TOOLS_NOTE,
  type MuseMessage,
} from "./session.ts";
import type { ToolDef } from "./protocol.ts";
import { errorMessageFromBody, loadConfig } from "./config.ts";

const user = (text: string): MuseMessage => ({ role: "user", content: text });
const assistant = (text: string): MuseMessage => ({ role: "assistant", content: [{ type: "text", text }] });

test("fresh session sends system note, system prompt and the message", () => {
  const t = new SessionTracker();
  const plan = t.plan([user("hello")], "You are a coding agent.");
  assert.equal(plan.fresh, true);
  assert.match(plan.sessionId, /^pi-[0-9a-f]{12}$/);
  assert.ok(plan.content.includes(NO_TOOLS_NOTE));
  assert.ok(plan.content.includes("You are a coding agent."));
  assert.ok(plan.content.endsWith("hello"));
});

test("later turns send only the new user message, same session id", () => {
  const t = new SessionTracker();
  const first = t.plan([user("one")], "sys");
  t.commit(first);
  const second = t.plan([user("one"), assistant("reply one"), user("two")], "sys");
  assert.equal(second.fresh, false);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.content, "two");
  assert.ok(!second.content.includes("reply one"));
});

test("an uncommitted (failed) turn is planned fresh again", () => {
  const t = new SessionTracker();
  const first = t.plan([user("one")], undefined);
  const retry = t.plan([user("one")], undefined);
  assert.equal(retry.fresh, true);
  assert.notEqual(retry.sessionId, first.sessionId);
});

test("a rewound conversation starts a new Muse session and resends history", () => {
  const t = new SessionTracker();
  const long = [user("a"), assistant("b"), user("c"), assistant("d"), user("e")];
  t.commit(t.plan(long, undefined));
  const rewound = t.plan([user("a"), assistant("b"), user("c2")], undefined);
  assert.equal(rewound.fresh, true);
  assert.ok(rewound.content.includes("Assistant: b"));
  assert.ok(rewound.content.endsWith("c2"));
});

test("different first messages are different conversations", () => {
  assert.notEqual(conversationKey([user("x")]), conversationKey([user("y")]));
  assert.notEqual(conversationKey([user("x")], "/a"), conversationKey([user("x")], "/b"));
});

test("content never exceeds maxChars and keeps the newest message", () => {
  const t = new SessionTracker({ maxChars: 2000, systemChars: 300 });
  const big = "x".repeat(5000);
  const plan = t.plan([user("first " + big), assistant(big), user("LATEST " + big)], "S".repeat(9000));
  assert.ok(plan.content.length <= 2000);
  assert.ok(plan.content.includes("LATEST"));
});

test("oldest history is dropped first and marked", () => {
  const t = new SessionTracker({ maxChars: 600, systemChars: 100 });
  const msgs: MuseMessage[] = [];
  for (let i = 0; i < 10; i++) { msgs.push(user(`question ${i} ${"q".repeat(120)}`)); msgs.push(assistant(`answer ${i} ${"a".repeat(120)}`)); }
  msgs.push(user("final"));
  const plan = t.plan(msgs, undefined);
  assert.ok(plan.content.length <= 600);
  assert.ok(plan.content.includes("[earlier messages omitted]"));
  assert.ok(plan.content.endsWith("final"));
  assert.ok(!plan.content.includes("question 0"));
});

test("clip keeps head and tail", () => {
  const out = clip("A".repeat(100) + "Z".repeat(100), 60);
  assert.equal(out.length, 60);
  assert.ok(out.startsWith("A") && out.endsWith("Z"));
});

test("tool results are labelled", () => {
  const t = new SessionTracker();
  const first = t.plan([user("go")], undefined);
  t.commit(first);
  const next = t.plan([user("go"), assistant("calling"), { role: "toolResult", toolName: "read", content: "file text" }], undefined);
  assert.equal(next.content, "OUTPUT (read, ok):\nfile text");
});

test("newSessionId matches the proxy's allowed alphabet", () => {
  for (let i = 0; i < 50; i++) assert.match(newSessionId(), /^[A-Za-z0-9-]{1,64}$/);
});

test("loadConfig: env beats file, key required, trailing slash trimmed", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-cfg-"));
  try {
    const file = join(dir, "c.json");
    writeFileSync(file, JSON.stringify({ baseUrl: "http://file:1/v1/", apiKey: "filekey" }));
    assert.deepEqual(loadConfig({}, file), { baseUrl: "http://file:1/v1", apiKey: "filekey", maxChars: 15000, rotateTurns: 14, minGapMs: 1500, maxRecoveries: 4 });
    assert.equal(loadConfig({ PI_MUSE_PROXY_KEY: "envkey", PI_MUSE_PROXY_URL: "http://env:2/v1" }, file).apiKey, "envkey");
    assert.equal(loadConfig({ PI_MUSE_PROXY_MAX_CHARS: "50000" }, file).maxChars, 50000);
    assert.throws(() => loadConfig({}, join(dir, "missing.json")), /no API key/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("errorMessageFromBody surfaces the proxy's message", () => {
  assert.equal(
    errorMessageFromBody(400, '{"message":"Client-supplied tools are not supported.","type":"invalid_request_error"}'),
    "muse-proxy 400: Client-supplied tools are not supported.",
  );
  assert.match(errorMessageFromBody(502, "<html>bad</html>"), /^muse-proxy 502: <html>/);
});

test("the tracker owns every chat it plans and retires them all", () => {
  const t = new SessionTracker();
  const a = t.plan([user("task a")], undefined);
  t.commit(a);
  const b = t.plan([user("task b")], undefined);
  t.commit(b);
  assert.deepEqual(t.chats().sort(), [a.sessionId, b.sessionId].sort());

  const gone = t.retire();
  assert.deepEqual(gone.sort(), [a.sessionId, b.sessionId].sort());
  assert.deepEqual(t.chats(), []);

  // After /new or a restart the same opening message gets a brand-new chat.
  const again = t.plan([user("task a")], undefined);
  assert.equal(again.fresh, true);
  assert.ok(![a.sessionId, b.sessionId].includes(again.sessionId));
});

test("retire can spare the chats that existed before a failed compaction", () => {
  const t = new SessionTracker();
  const main = t.plan([user("main task")], undefined);
  t.commit(main);
  const before = t.chats();
  const summary = t.plan([user("summarize everything")], undefined);
  t.commit(summary);

  assert.deepEqual(t.retire(before), [summary.sessionId]);
  assert.deepEqual(t.chats(), [main.sessionId]);
  const next = t.plan([user("main task"), assistant("ok"), user("more")], undefined);
  assert.equal(next.fresh, false);
  assert.equal(next.sessionId, main.sessionId);
});

test("a compaction folds the old chat and the summary chat into one new chat", () => {
  const t = new SessionTracker();
  const main = t.plan([user("build it")], undefined);
  t.commit(main);
  const summary = t.plan([user("summarize: build it ...")], undefined);
  t.commit(summary);
  assert.equal(t.chats().length, 2);

  assert.equal(t.retire().length, 2);
  const after = t.plan([user("The conversation was compacted into this summary: ..."), user("continue")], undefined);
  t.commit(after);
  assert.deepEqual(t.chats(), [after.sessionId]);
  assert.ok(after.content.includes("compacted into this summary"));
});

test("chats dropped by a rewind or a reset are reported once as abandoned", () => {
  const t = new SessionTracker();
  const first = t.plan([user("one"), assistant("a"), user("two")], undefined);
  t.commit(first);
  // Rewind: fewer messages than were sent opens a new chat.
  const second = t.plan([user("one")], undefined);
  assert.notEqual(second.sessionId, first.sessionId);
  assert.deepEqual(t.takeAbandoned(), [first.sessionId]);
  assert.deepEqual(t.takeAbandoned(), []);
  assert.deepEqual(t.chats(), [second.sessionId]);

  t.commit(second);
  t.reset(second.key);
  assert.deepEqual(t.takeAbandoned(), [second.sessionId]);
  assert.deepEqual(t.chats(), []);
});

test("compactSystemPrompt keeps every skill as one short line and shrinks the docs block", () => {
  const long = "Operate the desktop. ".repeat(40);
  const prompt = [
    "<docs>",
    "Pi documentation (read only when asked):",
    "- Main documentation: /opt/pi/README.md",
    "- Additional docs: /opt/pi/docs",
    "</docs>",
    "<skills>",
    "Use the read tool to load a skill's file when the task matches its description.",
    "<available_skills>",
    `  <skill>\n    <name>one</name>\n    <description>${long} &quot;quoted&quot;</description>\n    <location>/s/one/SKILL.md</location>\n  </skill>`,
    "  <skill>\n    <name>computer-use</name>\n    <description>Drive the screen.</description>\n    <location>/s/computer-use/SKILL.md</location>\n  </skill>",
    "</available_skills>",
    "</skills>",
  ].join("\n");
  const out = compactSystemPrompt(prompt);
  assert.match(out, /^- one: Operate the desktop\./m);
  assert.match(out, /^- computer-use: Drive the screen\. \[\/s\/computer-use\/SKILL\.md\]$/m);
  assert.ok(!out.includes("<name>") && !out.includes("&quot;"));
  assert.ok(out.includes("your FIRST tool call must be `read` on that skill's file"));
  assert.ok(!out.includes("Use the read tool to load a skill's file"));
  assert.ok(out.includes("/opt/pi/README.md") && !out.includes("Additional docs"));
  assert.ok(out.length < prompt.length / 2);
  assert.equal(compactSystemPrompt("plain prompt"), "plain prompt");
});

test("loadConfig: PI_MUSE_PROXY_MAX_RECOVERIES defaults to 4, accepts 0, clamps high values, ignores junk", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-cfg-"));
  try {
    const file = join(dir, "c.json");
    writeFileSync(file, JSON.stringify({ apiKey: "k" }));
    const recoveries = (value?: string) => loadConfig(value === undefined ? {} : { PI_MUSE_PROXY_MAX_RECOVERIES: value }, file).maxRecoveries;
    assert.equal(recoveries(), 4);
    assert.equal(recoveries("2"), 2);
    assert.equal(recoveries("0"), 0);
    assert.equal(recoveries("500"), 10);
    assert.equal(recoveries("-1"), 4);
    assert.equal(recoveries("lots"), 4);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- rearm: chained-context digest ---------------------------------------

const tools: ToolDef[] = [
  { name: "bash", description: "Run a shell command.", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "read", description: "Read a file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "edit", description: "Edit a file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
];

const callMsg = (name: string, args: Record<string, unknown>, id?: string): MuseMessage => ({
  role: "assistant",
  content: [{ type: "toolCall", name, arguments: args, id }],
});
const resultMsg = (toolName: string, text: string, isError = false, toolCallId?: string): MuseMessage => ({
  role: "toolResult", toolName, content: text, isError, toolCallId,
});

/** A long run: `n` read steps with 5000-character outputs, then one failing bash step. */
function longRun(n: number, task = "Refactor the parser in /repo/src/parse.ts so it streams, keep the tests green."): MuseMessage[] {
  const messages: MuseMessage[] = [user(task)];
  for (let i = 1; i <= n; i++) {
    messages.push(callMsg("read", { path: `/repo/src/file${i}.ts` }), resultMsg("read", `OUT${i} ` + "x".repeat(5000)));
  }
  messages.push(callMsg("edit", { path: "/repo/src/parse.ts" }), resultMsg("edit", "edited"));
  messages.push(callMsg("bash", { command: "npm test" }), resultMsg("bash", "FAIL parse.test.ts\n" + "e".repeat(4000), true));
  return messages;
}

const limits = (maxChars: number) => ({ maxChars, systemChars: Math.floor(maxChars / 4) });

test("extractSteps pairs calls with results by id, else by order", () => {
  const byId = extractSteps([
    user("go"),
    { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "a" }, id: "1" }, { type: "toolCall", name: "bash", arguments: { command: "x" }, id: "2" }] },
    resultMsg("bash", "second", false, "2"),
    resultMsg("read", "first", true, "1"),
  ]);
  assert.deepEqual(byId.map((s) => [s.name, s.ok, s.result]), [["read", false, "first"], ["bash", true, "second"]]);

  const byOrder = extractSteps([user("go"), callMsg("read", { path: "a" }), resultMsg("read", "A"), callMsg("bash", { command: "b" })]);
  assert.deepEqual(byOrder.map((s) => [s.answered, s.result]), [[true, "A"], [false, ""]]);
});

test("rearm digest: keeps the task and the last steps, one clipped line each, never raw output", () => {
  const content = buildRearmContent({ messages: longRun(20), systemPrompt: "Be careful.", cwd: "/repo", limits: limits(6000), tools });
  assert.ok(content.length <= 6000);
  assert.ok(content.includes("@@RUN"), "protocol preamble");
  assert.ok(content.includes("My request:\nRefactor the parser in /repo/src/parse.ts"));
  assert.ok(content.includes("Be careful."));
  assert.ok(content.endsWith(REARM_TAIL));
  assert.ok(content.includes("Continue from here with the next step"));
  assert.ok(content.includes("Working directory: /repo"));

  const lines = content.split("\n").filter((line) => /^\d+\. /.test(line));
  assert.ok(lines.length >= 2 && lines.length <= 8, `${lines.length} step lines`);
  assert.ok(lines.at(-1)!.startsWith("22. bash") && lines.at(-1)!.includes("-> ERR: FAIL parse.test.ts"));
  assert.ok(lines.at(-2)!.startsWith("21. edit") && lines.at(-2)!.includes("-> OK: edited"));
  for (const line of lines) assert.ok(line.length <= 40 + REARM_ARGS_CHARS + REARM_RESULT_CHARS, `${line.length}: ${line.slice(0, 60)}`);
  // older steps are summarised as a count, not replayed
  assert.match(content, /Progress so far \(22 steps done, \d+ older not shown\)/);
  assert.ok(!content.includes("OUT1 "));
  // a 5000 char output never appears whole; the newest OUTPUT is the only one with extra room
  assert.ok(!content.includes("x".repeat(400)));
  const latest = content.slice(content.indexOf("Latest OUTPUT"));
  assert.ok(latest.includes("FAIL parse.test.ts") && latest.length < REARM_LATEST_OUTPUT_CHARS + 400 + REARM_TAIL.length);
  assert.ok(content.includes("Files changed: /repo/src/parse.ts"));
  assert.match(content, /Files looked at: .*\/repo\/src\/file20\.ts/);
});

test("rearm digest: stays under maxChars at every size and always ends with the next-step instruction", () => {
  for (const max of [700, 1000, 2000, 6000, 15000]) {
    const content = buildRearmContent({ messages: longRun(30, "T".repeat(9000)), systemPrompt: "S".repeat(9000), cwd: "/repo", limits: limits(max), tools });
    assert.ok(content.length <= max, `max ${max} got ${content.length}`);
    assert.ok(content.endsWith(REARM_TAIL), `tail at ${max}`);
  }
});

test("rearm digest: a bare follow-up like 'continue' still carries the original task", () => {
  const messages = [...longRun(2), user("continue")];
  const content = buildRearmContent({ messages, limits: limits(6000), tools });
  assert.ok(content.includes("My original request:\nRefactor the parser"));
  assert.ok(content.includes("My latest message:\ncontinue"));
  // the progress from before the follow-up is still in the digest
  assert.ok(content.includes("4. bash"));
  assert.ok(!content.includes("Latest OUTPUT"), "the last message is a user message, not an OUTPUT");
});

test("rearm digest: a fresh task with no steps says so", () => {
  const content = buildRearmContent({ messages: [user("hello there")], limits: limits(4000), tools });
  assert.ok(content.includes("My request:\nhello there"));
  assert.ok(content.includes("Progress so far: nothing has been run yet."));
  assert.ok(content.endsWith(REARM_TAIL));
});

test("rearm digest: without tools it is a plain-text handover", () => {
  const content = buildRearmContent({ messages: [user("summarize the notes")], limits: limits(4000), tools: [] });
  assert.ok(content.startsWith(NO_TOOLS_NOTE));
  assert.ok(content.endsWith(REARM_TAIL_PLAIN));
  assert.ok(!content.includes("@@RUN"));
});

// ---- rearm / discard on the tracker --------------------------------------

test("tracker.rearm abandons the old chat (committed or not) and opens a fresh one from the digest", () => {
  const t = new SessionTracker(limits(6000));
  const messages = longRun(3);
  const first = t.plan(messages, "sys", "/repo", limits(6000), tools);
  const next = t.rearm(first, messages, "sys", "/repo", limits(6000), tools);

  assert.notEqual(next.sessionId, first.sessionId);
  assert.equal(next.fresh, true);
  assert.equal(next.key, first.key);
  assert.ok(next.content.endsWith(REARM_TAIL));
  // the first plan was never committed, yet its chat is reported as abandoned
  assert.deepEqual(t.takeAbandoned(), [first.sessionId]);
  assert.deepEqual(t.takeAbandoned(), []);
  assert.deepEqual(t.chats(), [next.sessionId]);

  t.commit(next);
  const after = t.plan([...messages, callMsg("read", { path: "z" }), resultMsg("read", "z")], "sys", "/repo", limits(6000), tools);
  assert.equal(after.fresh, false);
  assert.equal(after.sessionId, next.sessionId);
  assert.ok(after.content.startsWith("OUTPUT (read, ok):"));
});

test("tracker.rearm also abandons the conversation's committed chat, and chained re-arms leave one live chat", () => {
  const t = new SessionTracker(limits(6000));
  const messages = longRun(1);
  const committed = t.plan(messages, undefined, "/repo", limits(6000), tools);
  t.commit(committed);
  const a = t.rearm(committed, messages, undefined, "/repo", limits(6000), tools);
  const b = t.rearm(a, messages, undefined, "/repo", limits(6000), tools);
  assert.deepEqual(t.takeAbandoned().sort(), [committed.sessionId, a.sessionId].sort());
  assert.deepEqual(t.chats(), [b.sessionId]);
  assert.throws(() => t.rearm(b, [], undefined, "/repo"), /empty context/);
});

test("tracker.discard drops a failed fresh chat but keeps a chat the conversation already uses", () => {
  const t = new SessionTracker(limits(6000));
  const messages = [user("task")];
  const fresh = t.plan(messages, undefined);
  t.discard(fresh);
  assert.deepEqual(t.takeAbandoned(), [fresh.sessionId]);
  assert.deepEqual(t.chats(), []);

  const kept = t.plan(messages, undefined);
  t.commit(kept);
  const delta = t.plan([...messages, assistant("ok"), user("more")], undefined);
  assert.equal(delta.sessionId, kept.sessionId);
  t.discard(delta); // the turn failed, but this chat has history worth keeping
  assert.deepEqual(t.takeAbandoned(), []);
  assert.deepEqual(t.chats(), [kept.sessionId]);
});

test("rearm digest: seeded random inputs never exceed maxChars or lose the next-step instruction", () => {
  let seed = 20260101;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let run = 0; run < 400; run++) {
    const max = 300 + rnd(16000);
    const toolSet: ToolDef[] = rnd(4) === 0 ? [] : Array.from({ length: 1 + rnd(12) }, (_, i) => ({
      name: `tool${i}`,
      description: "d".repeat(rnd(300)),
      parameters: { type: "object", properties: { arg0: { type: "string" } }, required: ["arg0"] },
    }));
    const messages: MuseMessage[] = [user("T".repeat(rnd(12000)) || "task")];
    for (let i = rnd(40); i > 0; i--) {
      messages.push(callMsg("read", { path: "/p".repeat(rnd(200)) }), resultMsg("read", "o".repeat(rnd(6000)), rnd(3) === 0));
    }
    if (rnd(3) === 0) messages.push(user("continue"));
    const content = buildRearmContent({
      messages,
      systemPrompt: rnd(2) ? "S".repeat(rnd(9000)) : undefined,
      cwd: "/repo",
      limits: { maxChars: max, systemChars: Math.floor(max / 4) },
      tools: toolSet,
    });
    assert.ok(content.length <= max, `run ${run}: ${content.length} > ${max}`);
    assert.ok(content.endsWith(toolSet.length > 0 ? REARM_TAIL : REARM_TAIL_PLAIN), `run ${run}: tail lost`);
  }
});
