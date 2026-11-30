import assert from "node:assert/strict";
import test from "node:test";
import { parseRuns, type RunCall, type ToolDef } from "./protocol.ts";
import {
  claimsNoAbility,
  classify,
  clampRecoveries,
  DEFAULT_MAX_RECOVERIES,
  exampleCall,
  historyFromTranscript,
  lastToolOutput,
  MAX_RECOVERIES_LIMIT,
  nudgeMessage,
  RecoveryError,
  runLadder,
  type ClassifyInput,
  type FailureKind,
} from "./recovery.ts";
import { SessionTracker, type MuseMessage } from "./session.ts";

const tools: ToolDef[] = [
  { name: "bash", description: "Run a shell command.", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "read", description: "Read a file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
];

const call = (name: string, args: Record<string, unknown>): RunCall => ({ name, arguments: args });
const input = (over: Partial<ClassifyInput>): ClassifyInput => ({
  replies: [], parsedCalls: [], parseErrors: [], toolDefs: tools, history: [], ...over,
});
const out = (text: string, over: Partial<{ name: string; isError: boolean }> = {}) => ({ name: "read", isError: false, text, ...over });

const user = (text: string): MuseMessage => ({ role: "user", content: text });
const assistantCall = (name: string, args: Record<string, unknown>, text = "", id?: string): MuseMessage => ({
  role: "assistant",
  content: [...(text ? [{ type: "text", text }] : []), { type: "toolCall", name, arguments: args, id }],
});
const result = (toolName: string, text: string, isError = false, toolCallId?: string): MuseMessage => ({
  role: "toolResult", toolName, content: text, isError, toolCallId,
});

const CANNED = "Sorry, I can't help you with this request at the moment.";
const RUN_BASH = '@@RUN {"name":"bash","arguments":{"command":"ls"}}';

// ---- classifier ----------------------------------------------------------

const table: Array<[string, ClassifyInput, FailureKind]> = [
  // healthy replies must stay ok
  ["a tool call", input({ replies: [RUN_BASH], parsedCalls: [call("bash", { command: "ls" })] }), "ok"],
  ["a plain answer that needs no tool", input({ replies: ["The capital of France is Paris."] }), "ok"],
  ["thinking out loud before a call", input({ replies: [`Let me look at the directory.\n${RUN_BASH}`], parsedCalls: [call("bash", { command: "ls" })] }), "ok"],
  ["an inability phrase when no tools exist", input({ replies: ["I can't run commands on your computer."], toolDefs: [] }), "ok"],
  ["inability phrase next to a real call", input({ replies: [`I can't run that myself.\n${RUN_BASH}`], parsedCalls: [call("bash", { command: "ls" })] }), "ok"],
  ["an unrelated limit (no real-time data)", input({ replies: ["I don't have access to real-time weather data, but it is usually mild in May."] }), "ok"],
  ["an unrelated limit (cannot help with a topic)", input({ replies: ["I can't help with medical diagnoses, but a doctor can."] }), "ok"],
  ["a reasoned refusal of a dangerous command", input({ replies: ["I can't run that command because it would delete everything under /."] }), "ok"],
  ["a final answer after an OUTPUT", input({ replies: ["The file defines three functions: parse, load and save. Nothing else needs changing."], lastToolResult: out("function parse() {}") }), "ok"],
  ["a closing offer after an OUTPUT", input({ replies: ["All 12 tests pass. Let me know if you want me to run the linter too."], lastToolResult: out("12 passed") }), "ok"],
  ["a summary that mentions tests after an OUTPUT", input({ replies: ["Done. I'll summarize the test results: 12 passed, 0 failed."], lastToolResult: out("12 passed") }), "ok"],
  ["usage advice in a final answer after an OUTPUT", input({ replies: ["The build is fixed. To rerun it later, you can run `npm test` from the repo root."], lastToolResult: out("built") }), "ok"],
  ["a long answer after an OUTPUT that said more was available", input({ replies: ["x".repeat(260)], lastToolResult: out("[Showing lines 1-100 of 400. Use offset=101 to continue.]") }), "ok"],
  ["the same call after a different step", input({ replies: [RUN_BASH], parsedCalls: [call("bash", { command: "ls" })], history: [{ text: "", calls: [call("bash", { command: "ls" })] }, { text: "", calls: [call("read", { path: "a" })] }] }), "ok"],

  // refusal
  ["the canned refusal", input({ replies: [CANNED] }), "refusal"],
  ["the canned refusal in Spanish", input({ replies: ["Lo siento, no puedo ayudarte con esta solicitud en este momento."] }), "refusal"],
  ["only refusals", input({ replies: [CANNED, CANNED] }), "refusal"],
  ["the canned refusal with no tools", input({ replies: [CANNED], toolDefs: [] }), "refusal"],

  // protocol lost
  ["cannot run commands", input({ replies: ["I can't run commands on your computer."] }), "protocol-lost"],
  ["cannot execute code", input({ replies: ["I'm unable to execute code in this chat."] }), "protocol-lost"],
  ["no access to files", input({ replies: ["I don't have access to your files or terminal, but I can explain the steps."] }), "protocol-lost"],
  ["as an AI cannot access the system", input({ replies: ["As an AI, I cannot access your system directly."] }), "protocol-lost"],
  ["no ability to run", input({ replies: ["I don't have the ability to run commands here."] }), "protocol-lost"],
  ["no tools at all", input({ replies: ["I don't have any tools available."] }), "protocol-lost"],
  ["an apology that is about the protocol, not the canned refusal", input({ replies: ["Sorry, I can't run commands."] }), "protocol-lost"],
  ["malformed @@RUN that stayed malformed", input({ replies: ['@@RUN {"name":"read"}'], parseErrors: ["read is missing required argument(s): path"] }), "protocol-lost"],
  ["asking me to run it after an OUTPUT", input({ replies: ["Please run `git status` and paste the output."], lastToolResult: out("ok") }), "protocol-lost"],
  ["saying the OUTPUT never arrived", input({ replies: ["I don't see any output from the command."], lastToolResult: out("ok") }), "protocol-lost"],
  ["announcing a step but sending no call", input({ replies: ["Found it. Now I'll edit the file to fix the import:"], lastToolResult: out("import x") }), "protocol-lost"],
  ["a short answer right after an OUTPUT that asked to continue", input({ replies: ["Looks fine."], lastToolResult: out("line 1\n[Showing lines 1-100 of 400. Use offset=101 to continue.]") }), "protocol-lost"],
  ["the weak output rule is off once a recovery was spent", input({ replies: ["Looks fine."], lastToolResult: out("[Showing lines 1-100 of 400. Use offset=101 to continue.]"), priorRecoveries: 1 }), "ok"],
  ["a hand-off without any OUTPUT is just an answer", input({ replies: ["Please run `git status` and paste the output."] }), "ok"],

  // looping
  ["the same call as the previous step", input({ replies: [RUN_BASH], parsedCalls: [call("bash", { command: "ls" })], history: [{ text: "", calls: [call("bash", { command: "ls" })] }] }), "looping"],
  ["the same call with keys in another order", input({ replies: ["x"], parsedCalls: [call("grep", { pattern: "a", path: "." })], history: [{ text: "", calls: [call("grep", { path: ".", pattern: "a" })] }] }), "looping"],
  ["the same reply twice", input({ replies: ["Working on it."], history: [{ text: "working on it.", calls: [] }] }), "looping"],
  ["three in a row when the threshold is 3 (two is fine)", input({ replies: [RUN_BASH], parsedCalls: [call("bash", { command: "ls" })], history: [{ text: "", calls: [call("bash", { command: "ls" })] }], loopThreshold: 3 }), "ok"],
  ["three in a row when the threshold is 3", input({ replies: [RUN_BASH], parsedCalls: [call("bash", { command: "ls" })], history: [{ text: "", calls: [call("bash", { command: "ls" })] }, { text: "", calls: [call("bash", { command: "ls" })] }], loopThreshold: 3 }), "looping"],

  // empty
  ["no replies", input({ replies: [] }), "empty"],
  ["blank replies", input({ replies: ["  ", "\n"] }), "empty"],

  // transient
  ["a dropped connection", input({ error: new Error("muse-proxy 502: Muse disconnected before completing the reply") }), "transient"],
  ["a socket reset", input({ error: new Error("fetch failed: ECONNRESET") }), "transient"],
];

for (const [label, data, expected] of table) {
  test(`classify: ${label} -> ${expected}`, () => {
    const verdict = classify(data);
    assert.equal(verdict.kind, expected, `${verdict.kind}: ${verdict.reason}`);
    if (expected !== "ok") assert.ok(verdict.reason.length > 0 && verdict.reason.length < 220);
  });
}

test("classify: a non-transient error is not classified as transient", () => {
  assert.notEqual(classify(input({ error: new Error("muse-proxy 400: bad request") })).kind, "transient");
});

test("claimsNoAbility needs a first-person claim about reaching the machine", () => {
  for (const yes of ["I can't run commands.", "I cannot access your files.", "I am unable to open the terminal.", "I'm not able to execute scripts."]) {
    assert.equal(claimsNoAbility(yes), true, yes);
  }
  for (const no of ["You can't run that without sudo.", "I can't help you with this request.", "I can't tell what you mean.", "Commands run in a shell."]) {
    assert.equal(claimsNoAbility(no), false, no);
  }
});

// ---- transcript helpers --------------------------------------------------

test("historyFromTranscript keeps only Muse's answers since the last user message", () => {
  const history = historyFromTranscript([
    user("old task"),
    assistantCall("bash", { command: "old" }),
    result("bash", "old out"),
    user("new task"),
    assistantCall("read", { path: "a.ts" }, "Looking at it."),
    result("read", "contents"),
    assistantCall("bash", { command: "ls" }),
    result("bash", "files"),
  ]);
  assert.deepEqual(history.map((h) => h.calls[0].name), ["read", "bash"]);
  assert.equal(history[0].text, "Looking at it.");
  assert.deepEqual(historyFromTranscript([user("only")]), []);
});

test("lastToolOutput joins the trailing tool results and flags errors", () => {
  assert.equal(lastToolOutput([user("x"), assistantCall("bash", {})]), undefined);
  const last = lastToolOutput([user("x"), assistantCall("bash", {}), result("bash", "one"), result("read", "two", true)]);
  assert.equal(last?.name, "read");
  assert.equal(last?.isError, true);
  assert.equal(last?.text, "one\ntwo");
});

// ---- nudge ---------------------------------------------------------------

test("the nudge example is a valid call for a tool that exists", () => {
  const toolSets: ToolDef[][] = [
    tools,
    [{ name: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }],
    [{ name: "deploy", parameters: { type: "object", properties: { env: { type: "string", enum: ["prod", "dev"] }, count: { type: "integer" }, force: { type: "boolean" } }, required: ["env", "count", "force"] } }],
    [{ name: "ls", parameters: { type: "object", properties: { path: { type: "string" } } } }],
    [{ name: "ping" }],
  ];
  for (const set of toolSets) {
    const example = exampleCall(set);
    assert.ok(example, set[0].name);
    const parsed = parseRuns(example!, set);
    assert.equal(parsed.errors.length, 0, `${set[0].name}: ${parsed.errors.join("; ")}`);
    assert.equal(parsed.calls.length, 1);
  }
  assert.equal(exampleCall([]), undefined);
});

test("nudge messages restate the protocol with an example and stay short", () => {
  for (const kind of ["protocol-lost", "looping", "empty"] as const) {
    const message = nudgeMessage(kind, tools, kind === "looping" ? call("bash", { command: "ls" }) : undefined);
    assert.ok(message.includes('@@RUN {"name":"bash","arguments":{"command":"ls -la"}}'), kind);
    assert.ok(message.includes("OUTPUT") && message.length < 600, kind);
  }
  assert.match(nudgeMessage("looping", tools, call("bash", { command: "ls" })), /same call again \(bash/);
  assert.ok(!nudgeMessage("protocol-lost", []).includes("@@RUN"));
});

test("clampRecoveries bounds the knob", () => {
  assert.equal(clampRecoveries(undefined), DEFAULT_MAX_RECOVERIES);
  assert.equal(clampRecoveries(Number.NaN), DEFAULT_MAX_RECOVERIES);
  assert.equal(clampRecoveries(0), 0);
  assert.equal(clampRecoveries(-3), 0);
  assert.equal(clampRecoveries(2.9), 2);
  assert.equal(clampRecoveries(1_000_000), MAX_RECOVERIES_LIMIT);
});

// ---- ladder --------------------------------------------------------------

type Step = string[] | Error;

function rig(script: Step[], over: { transcript?: MuseMessage[]; toolDefs?: ToolDef[]; maxRecoveries?: number; aborted?: boolean } = {}) {
  const tracker = new SessionTracker();
  const transcript = over.transcript ?? [user("Fix the failing test in /repo")];
  const toolDefs = over.toolDefs ?? tools;
  const limits = { maxChars: 4000, systemChars: 600 };
  const plan = tracker.plan(transcript, "Be careful.", "/repo", limits, toolDefs);
  const asked: Array<{ sessionId: string; content: string }> = [];
  const notes: string[] = [];
  const sleeps: number[] = [];
  let index = 0;
  const run = () => runLadder({
    plan,
    toolDefs,
    transcript,
    ask: async (sessionId, content) => {
      asked.push({ sessionId, content });
      const step = script[Math.min(index++, script.length - 1)];
      if (step instanceof Error) throw step;
      return { replies: step };
    },
    rearm: (current) => tracker.rearm(current, transcript, "Be careful.", "/repo", limits, toolDefs),
    note: (line) => notes.push(line),
    sleep: async (ms) => { sleeps.push(ms); },
    isAborted: () => over.aborted === true,
    maxRecoveries: over.maxRecoveries,
  });
  return { tracker, plan, asked, notes, sleeps, run };
}

const dropped = () => new Error("muse-proxy 502: Muse disconnected before completing the reply");
const CANT = ["I can't run commands on your computer."];

test("ladder: a healthy reply costs exactly one request and no recovery", async () => {
  const r = rig([[RUN_BASH]]);
  const done = await r.run();
  assert.equal(r.asked.length, 1);
  assert.equal(done.recoveries, 0);
  assert.equal(done.parsed.calls[0].name, "bash");
  assert.deepEqual(r.notes, []);
  assert.deepEqual(r.sleeps, []);
  assert.deepEqual(r.tracker.takeAbandoned(), []);
});

test("ladder: a plain answer that needs no tool is delivered as is", async () => {
  const r = rig([["Paris."]]);
  const done = await r.run();
  assert.equal(r.asked.length, 1);
  assert.equal(done.text, "Paris.");
  assert.equal(done.parsed.calls.length, 0);
});

test("ladder: step a, one nudge in the same chat fixes a lost protocol", async () => {
  const r = rig([CANT, [RUN_BASH]]);
  const done = await r.run();
  assert.equal(r.asked.length, 2);
  assert.equal(r.asked[1].sessionId, r.asked[0].sessionId);
  assert.ok(r.asked[1].content.includes('@@RUN {"name":"bash"'));
  assert.equal(done.recoveries, 1);
  assert.equal(done.plan.sessionId, r.plan.sessionId);
  assert.match(r.notes[0], /Muse lost the protocol.*nudging the chat 1\/4/);
  assert.deepEqual(r.tracker.takeAbandoned(), []);
});

test("ladder: step b, a failed nudge re-arms a new chat from the digest, and the old chat is reaped", async () => {
  const r = rig([CANT, CANT, [RUN_BASH]]);
  const done = await r.run();
  assert.equal(r.asked.length, 3);
  assert.notEqual(r.asked[2].sessionId, r.asked[0].sessionId);
  assert.ok(r.asked[2].content.includes("Fix the failing test in /repo"));
  assert.ok(r.asked[2].content.includes("Continue from here with the next step"));
  assert.match(r.notes[1], /Muse lost the protocol.*re-arming chat 2\/4/);
  assert.deepEqual(r.sleeps, []);
  assert.equal(done.recoveries, 2);
  assert.equal(done.plan.sessionId, r.asked[2].sessionId);
  assert.deepEqual(r.tracker.takeAbandoned(), [r.plan.sessionId]);
  assert.deepEqual(r.tracker.chats(), [done.plan.sessionId]);
});

test("ladder: step c, a second failing chat backs off 20s before the next re-arm", async () => {
  const r = rig([CANT, CANT, CANT, [RUN_BASH]]);
  const done = await r.run();
  assert.equal(r.asked.length, 4);
  assert.deepEqual(r.sleeps, [20_000]);
  assert.match(r.notes.join("\n"), /waiting 20s/);
  assert.equal(new Set(r.asked.map((a) => a.sessionId)).size, 3);
  assert.equal(r.tracker.takeAbandoned().length, 2);
  assert.equal(done.recoveries, 3);
});

test("ladder: step d, a persistent failure stops at the cap and says what was tried", async () => {
  const r = rig([CANT]);
  const error = await r.run().then(() => undefined, (e) => e as RecoveryError);
  assert.ok(error instanceof RecoveryError);
  // the first request plus exactly four recoveries, never more
  assert.equal(r.asked.length, 5);
  assert.deepEqual(r.sleeps, [20_000, 20_000]);
  assert.match(error.message, /Muse kept dropping the tool protocol/);
  assert.match(error.message, /1\) re-prompted the same chat/);
  assert.match(error.message, /2\) re-armed a new chat/);
  assert.match(error.message, /4\) re-armed a new chat/);
  assert.match(error.message, /PI_MUSE_PROXY_MAX_RECOVERIES/);
  assert.match(error.message, /I can't run commands/);
  assert.equal(error.tried.length, 4);
  assert.equal(error.failure.kind, "protocol-lost");

  // the caller discards the live chat; every chat the ladder used is then reported exactly once
  r.tracker.discard(error.plan);
  assert.equal(new Set(r.asked.map((a) => a.sessionId)).size, 4);
  assert.deepEqual(r.tracker.takeAbandoned().sort(), [...new Set(r.asked.map((a) => a.sessionId))].sort());
  assert.deepEqual(r.tracker.chats(), []);
});

test("ladder: maxRecoveries is honoured, 1 allows only the nudge and 0 turns recovery off", async () => {
  const one = rig([CANT], { maxRecoveries: 1 });
  const e1 = await one.run().then(() => undefined, (e) => e as RecoveryError);
  assert.equal(one.asked.length, 2);
  assert.equal(e1?.tried.length, 1);

  const zero = rig([CANT], { maxRecoveries: 0 });
  const e0 = await zero.run().then(() => undefined, (e) => e as RecoveryError);
  assert.equal(zero.asked.length, 1);
  assert.match(e0?.message ?? "", /Tried: nothing \(recovery is off/);

  const huge = rig([CANT], { maxRecoveries: 999 });
  await huge.run().then(() => undefined, () => undefined);
  assert.equal(huge.asked.length, 1 + MAX_RECOVERIES_LIMIT);
});

test("ladder: a canned refusal skips the nudge and goes straight to a new chat", async () => {
  const r = rig([[CANNED], [CANNED], [RUN_BASH]]);
  const done = await r.run();
  assert.equal(r.asked.length, 3);
  assert.notEqual(r.asked[1].sessionId, r.asked[0].sessionId);
  assert.ok(r.asked[1].content.includes("Continue from here with the next step"));
  assert.deepEqual(r.sleeps, [20_000]);
  assert.equal(done.recoveries, 2);
  assert.match(r.notes[0], /Muse refused.*re-arming chat 1\/4/);
});

test("ladder: a persistent refusal ends with the refusal message", async () => {
  const r = rig([[CANNED]]);
  const error = await r.run().then(() => undefined, (e) => e as RecoveryError);
  assert.match(error?.message ?? "", /Muse keeps refusing this conversation/);
  assert.equal(r.asked.length, 5);
});

test("ladder: a refusal beside a real reply is not a failure", async () => {
  const r = rig([[CANNED, "Paris."]]);
  const done = await r.run();
  assert.equal(r.asked.length, 1);
  assert.equal(done.text, "Paris.");
});

test("ladder: transient failures retry with back-off, then re-arm once, and the abandoned chat is reaped", async () => {
  const r = rig([dropped(), dropped(), dropped(), dropped(), [RUN_BASH]]);
  const done = await r.run();
  assert.equal(r.asked.length, 5);
  assert.deepEqual(r.sleeps, [5_000, 15_000, 30_000]);
  assert.equal(r.asked[3].sessionId, r.asked[0].sessionId);
  assert.notEqual(r.asked[4].sessionId, r.asked[0].sessionId);
  assert.ok(r.asked[4].content.includes("Continue from here with the next step"));
  assert.match(r.notes.join("\n"), /Muse connection failed, retrying in 5s \(1\/3\)/);
  assert.match(r.notes[3], /re-arming chat 1\/4/);
  assert.equal(done.recoveries, 1);
  assert.deepEqual(r.tracker.takeAbandoned(), [r.plan.sessionId]);
});

test("ladder: a connection that stays down gives up after the one re-arm", async () => {
  const r = rig([dropped()]);
  const error = await r.run().then(() => undefined, (e) => e as RecoveryError);
  assert.ok(error instanceof RecoveryError);
  assert.equal(r.asked.length, 5); // first try, three retries, one request on the re-armed chat
  assert.match(error.message, /Muse is not reachable \(muse-proxy 502: Muse disconnected/);
  assert.match(error.message, /retried the connection 3 times/);
  assert.match(error.message, /re-armed a new chat/);
  assert.equal(error.failure.kind, "transient");
  assert.deepEqual(r.sleeps, [5_000, 15_000, 30_000]);
});

test("ladder: with recovery off a dead connection still gets its back-off retries but no re-arm", async () => {
  const r = rig([dropped()], { maxRecoveries: 0 });
  const error = await r.run().then(() => undefined, (e) => e as RecoveryError);
  assert.equal(r.asked.length, 4);
  assert.equal(new Set(r.asked.map((a) => a.sessionId)).size, 1);
  assert.ok(error instanceof RecoveryError);
});

test("ladder: errors that are not connection drops are rethrown untouched", async () => {
  const r = rig([new Error("muse-proxy 400: Client-supplied tools are not supported.")]);
  await assert.rejects(r.run(), (e: Error) => !(e instanceof RecoveryError) && /400/.test(e.message));
  assert.equal(r.asked.length, 1);
  assert.deepEqual(r.sleeps, []);
});

test("ladder: an aborted request is not retried", async () => {
  const r = rig([dropped()], { aborted: true });
  await assert.rejects(r.run(), /disconnected/);
  assert.equal(r.asked.length, 1);
});

test("ladder: a call repeated across pi's tool loop is nudged to move on", async () => {
  const transcript = [user("Find the bug"), assistantCall("read", { path: "a.ts" }), result("read", "contents of a")];
  const r = rig([['@@RUN {"name":"read","arguments":{"path":"a.ts"}}'], ['@@RUN {"name":"read","arguments":{"path":"b.ts"}}']], { transcript });
  const done = await r.run();
  assert.equal(r.asked.length, 2);
  assert.match(r.asked[1].content, /same call again \(read/);
  assert.equal(done.parsed.calls[0].arguments.path, "b.ts");
  assert.match(r.notes[0], /Muse is repeating itself \(repeated the same call \(read/);
});

test("ladder: an empty reply is nudged once", async () => {
  const r = rig([[], [RUN_BASH]]);
  const done = await r.run();
  assert.equal(r.asked.length, 2);
  assert.match(r.asked[1].content, /came through empty/);
  assert.equal(done.parsed.calls.length, 1);
});

test("ladder: prose after a tool OUTPUT that hands the work back is nudged, a final answer is not", async () => {
  const transcript = [user("What is in a.ts?"), assistantCall("read", { path: "a.ts" }), result("read", "export const a = 1;")];
  const lost = rig([["Please run `cat a.ts` and paste the output."], [RUN_BASH]], { transcript });
  assert.equal((await lost.run()).recoveries, 1);

  const fine = rig([["a.ts exports the constant a, set to 1."]], { transcript });
  const done = await fine.run();
  assert.equal(done.recoveries, 0);
  assert.equal(fine.asked.length, 1);
});

test("ladder: a malformed @@RUN gets the format correction first and that is not a recovery", async () => {
  const r = rig([['@@RUN {"name":"read","arguments":{}}'], [RUN_BASH]]);
  const done = await r.run();
  assert.equal(r.asked.length, 2);
  assert.match(r.asked[1].content, /I could not run your request/);
  assert.equal(done.recoveries, 0);
  assert.deepEqual(r.notes, []);
});

test("ladder: a @@RUN that stays malformed after the corrections enters recovery", async () => {
  const bad = ['@@RUN {"name":"read","arguments":{}}'];
  const r = rig([bad, bad, bad, [RUN_BASH]]);
  const done = await r.run();
  // initial + 2 corrections, then the nudge in the same chat resolves it
  assert.equal(r.asked.length, 4);
  assert.equal(done.recoveries, 1);
});

test("ladder: without tools nothing is parsed or flagged as a lost protocol", async () => {
  const summary = "Summary: we saw @@RUN {not a call} in the log. I can't run commands, so none were executed.";
  const r = rig([[summary]], { toolDefs: [] });
  const done = await r.run();
  assert.equal(r.asked.length, 1);
  assert.equal(done.text, summary);
  assert.equal(done.parsed.calls.length, 0);
});

test("ladder: the history carries across a re-arm, so a repeat in the new chat is still a loop", async () => {
  const call1 = '@@RUN {"name":"bash","arguments":{"command":"ls"}}';
  const call2 = '@@RUN {"name":"bash","arguments":{"command":"pwd"}}';
  const r = rig([[call1], [call1], [call1], [call2]], { transcript: [user("go"), assistantCall("bash", { command: "ls" }), result("bash", "a b")] });
  const done = await r.run();
  // call1 repeats the transcript's call (nudge), repeats again (re-arm), repeats again (re-arm), then call2 is new
  assert.equal(r.asked.length, 4);
  assert.equal(done.recoveries, 3);
  assert.equal(done.parsed.calls[0].arguments.command, "pwd");
});

test("the nudge and re-arm requests never exceed maxChars", async () => {
  const r = rig([CANT, CANT, [RUN_BASH]]);
  await r.run();
  for (const request of r.asked) assert.ok(request.content.length <= 4000);
});
