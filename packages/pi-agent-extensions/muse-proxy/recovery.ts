/**
 * Recovery for a Muse that stops following the work.
 *
 * Muse is a remote chat model reached through plain conversation, so nothing
 * guarantees it keeps using the `@@RUN` protocol: it may say it cannot run
 * commands, chat in prose mid-task, repeat itself, go quiet, or get stuck after a
 * long run. `classify` names the failure (pure, conservative: a plain answer that
 * needs no tool is `ok`), and `runLadder` walks the recovery rungs with a hard
 * per-turn cap:
 *
 *   1. nudge   a short reminder in the same chat, with one concrete example call
 *   2. rearm   a new chat that opens with the protocol, the task and a digest
 *   3. rearm again after a back-off if the new chat also fails
 *   4. give up with an error that says what was tried
 *
 * A canned refusal skips the nudge (it sticks to a chat) and a dropped connection
 * re-arms once after the usual back-off retries. Healthy replies cost nothing.
 */

import { correctionMessage, parseRuns, type ParsedRuns, type RunCall, type ToolDef } from "./protocol.ts";
import { textOf, trailingResults, type MuseMessage, type Plan } from "./session.ts";
import { isRefusal, isTransient } from "./stream.ts";

export const DEFAULT_MAX_RECOVERIES = 4;
/** Hard ceiling, whatever the env knob says, so a turn can never loop forever. */
export const MAX_RECOVERIES_LIMIT = 10;
export const MAX_FORMAT_RETRIES = 2;
export const TRANSIENT_BACKOFF_MS = [5_000, 15_000, 30_000];
export const REARM_BACKOFF_MS = 20_000;

export type FailureKind = "ok" | "refusal" | "protocol-lost" | "looping" | "empty" | "transient";

export interface Classification {
  kind: FailureKind;
  /** One short line for the user (shown live and in the final error). */
  reason: string;
}

/** One answer from Muse: its prose and the calls parsed out of it. */
export interface Attempt {
  text: string;
  calls: RunCall[];
}

export interface ToolOutput {
  name: string;
  isError: boolean;
  text: string;
}

export interface ClassifyInput {
  /** Completed Muse messages for this request, canned refusals included. */
  replies: string[];
  parsedCalls: RunCall[];
  parseErrors: string[];
  toolDefs: ToolDef[];
  /** The tool output(s) pi just sent back, when Muse is replying to one. */
  lastToolResult?: ToolOutput;
  /** Muse's earlier answers in this run (since the last user message), oldest first. */
  history: Attempt[];
  /**
   * A request-level failure. Only a transient (connection) error is classified;
   * anything else is a bug or a config problem and the caller must rethrow it.
   */
  error?: unknown;
  /** Recoveries already spent this turn; weak signals are ignored once any were. */
  priorRecoveries?: number;
  /** How many identical answers in a row count as looping (default 2). */
  loopThreshold?: number;
}

// ---- phrases -------------------------------------------------------------

const STEM = new RegExp(
  [
    String.raw`\bI\s*(?:can['’]?t|cannot|can\s+not)\b`,
    String.raw`\bI(?:['’]m|\s+am)\s+(?:not\s+able|unable|not\s+allowed|not\s+permitted|not\s+capable)\b`,
    String.raw`\bI\s+(?:don['’]?t|do\s+not)\s+(?:currently\s+|actually\s+)?have\b`,
    String.raw`\bI\s+(?:lack|have\s+no)\b`,
    String.raw`\b(?:no|without\s+a)\s+(?:way|ability)\s+to\b`,
  ].join("|"),
  "gi",
);

// An action on a thing that only a tool can reach. "I can't access real-time data" has no such thing.
const REACH = new RegExp(
  String.raw`\b(?:run|runn\w+|execut\w+|launch\w*|access\w*|open\w*|read\w*|writ\w+|edit\w*|modif\w+|brows\w+|control\w*|operat\w+|interact\w*|invok\w+|call\w*|perform\w*|abilit\w+|permission|capabilit\w+)\b`
    + String.raw`[^.!?\n]{0,60}\b(?:commands?|code|scripts?|programs?|terminals?|shell|bash|files?|file\s?system|director(?:y|ies)|folders?|computers?|laptops?|machines?|systems?|desktops?|screens?|devices?|tools?|environments?|sandbox)\b`,
  "i",
);
const NO_TOOLS = /\bI\s+(?:don['’]?t|do\s+not)\s+(?:currently\s+)?have\s+(?:any\s+|those\s+|these\s+|the\s+)?(?:tools?|tool\s+access|terminal|shell)\b/i;

// "I can't run that because it would delete everything" is a reasoned refusal, not a missing capability.
const REASONED = /\b(?:because|since|would|dangerous|destructive|harmful|unsafe|malicious|risky)\b/i;

/** Muse says it cannot run commands or reach the machine, which is what the protocol is for. */
export function claimsNoAbility(text: string): boolean {
  if (NO_TOOLS.test(text)) return true;
  STEM.lastIndex = 0;
  for (let match = STEM.exec(text); match; match = STEM.exec(text)) {
    const rest = text.slice(match.index + match[0].length, match.index + match[0].length + 140);
    const sentence = rest.split(/[.!?\n]/)[0];
    if (REACH.test(sentence) && !REASONED.test(sentence)) return true;
  }
  return false;
}

/** After a tool OUTPUT: handing the work back to me instead of asking for the tool. */
const HAND_OFF =
  /\b(?:please\s+(?:run|execute|paste|share|send)\b|run\s+(?:the\s+following|these|this)\s+(?:commands?|script)\b|(?:paste|share|send|show)\s+(?:me\s+)?(?:the|its|that|their)\s+(?:output|results?)\b|let\s+me\s+know\s+(?:the|what)\s+(?:output|results?)\b|copy\s+(?:and|&)\s+paste)/i;

/** After a tool OUTPUT: saying the output never arrived. */
const LOST_OUTPUT =
  /\b(?:I\s+(?:don['’]?t|do\s+not|didn['’]?t|did\s+not|can['’]?t|cannot|couldn['’]?t|could\s+not)\s+(?:see|find|receive|get|have)\s+(?:any\s+|an\s+|the\s+)?(?:output|results?)\b|no\s+(?:output|results?)\s+(?:was|were|has\s+been|have\s+been|came)|(?:output|results?)\s+(?:is|are|was|were)\s+(?:missing|empty|cut\s+off|not\s+(?:shown|visible|included|provided)))/i;

/** The last sentence announces a next action ("Now I'll edit the file:") that was never sent. */
// The action verb must follow the starter directly, so "I'll summarize the test results" does not count.
const INTENT =
  /^(?:(?:ok(?:ay)?|now|next|so|first|great|alright|then|good|right)[,.!]?\s+)*(?:[^.!?]{0,50}[,;]\s+)?(?:let(?:['’]s|\s+me\s+(?!know\b))|I(?:['’]ll|\s+will|['’]m\s+going\s+to|\s+am\s+going\s+to|\s+need\s+to|\s+should)|we(?:['’]ll|\s+will|\s+need\s+to|\s+should))\s*(?:(?:now|first|next|also|just|then|go\s+ahead\s+and)\s+)*(?:run|execute|check|read|open|edit|write|list|search|look|inspect|try|call|use|view|create|fix|install|find|grep|apply|update|modify|add|remove|delete|build|test|start|stop|make|change|replace)\b/i;

/** A tool OUTPUT that itself says there is more to fetch. */
const WANTS_MORE =
  /(?:use\s+offset=\d+\s+to\s+continue|\[(?:output\s+)?truncated|output\s+(?:was\s+)?truncated|\bmore\s+(?:lines|results|output|matches|entries)\b|continue\s+(?:reading|with|from)\b|next\s+page\b|\bpage\s+\d+\s+of\s+\d+|\(\d+\s+more\b)/i;

function lastSentence(text: string): string {
  const flat = text.trim();
  const parts = flat.split(/(?<=[.!?:])\s+|\n+/).map((part) => part.trim()).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function announcesNextStep(text: string): boolean {
  return INTENT.test(lastSentence(text));
}

export function outputWantsMore(text: string): boolean {
  return WANTS_MORE.test(text);
}

function excerpt(text: string, max = 90): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function signatureOf(attempt: Attempt): string {
  if (attempt.calls.length > 0) return `call:${attempt.calls.map((c) => `${c.name}\u0000${stableJson(c.arguments)}`).join("\n")}`;
  return `text:${attempt.text.toLowerCase().replace(/\s+/g, " ").trim()}`;
}

function describeCall(call: RunCall): string {
  return `${call.name} ${excerpt(JSON.stringify(call.arguments), 60)}`;
}

/** How many of the most recent answers are identical to `candidate`. */
function trailingRepeats(history: Attempt[], candidate: Attempt): number {
  const wanted = signatureOf(candidate);
  let count = 0;
  for (let i = history.length - 1; i >= 0 && signatureOf(history[i]) === wanted; i--) count++;
  return count;
}

// ---- classifier ----------------------------------------------------------

/**
 * Name what is wrong with Muse's answer, or `ok`. Conservative on purpose: prose
 * is only `protocol-lost` when tools exist AND it says it cannot use them, hands
 * the work back / announces a step it never sent right after a tool OUTPUT, or
 * its @@RUN stayed malformed. A plain answer to a question that needs no tool,
 * and any final answer after an OUTPUT, stay `ok`.
 */
export function classify(input: ClassifyInput): Classification {
  const { toolDefs, parsedCalls, parseErrors, history, lastToolResult } = input;
  if (input.error !== undefined && isTransient(input.error)) {
    const message = input.error instanceof Error ? input.error.message : String(input.error);
    return { kind: "transient", reason: excerpt(message, 140) };
  }

  const replies = input.replies.map((reply) => reply.trim()).filter(Boolean);
  const hasTools = toolDefs.length > 0;

  if (parsedCalls.length === 0) {
    if (replies.length === 0) return { kind: "empty", reason: "Muse sent an empty reply" };
    // Checked before the refusal test: "Sorry, I can't run commands" is about the protocol, not a canned refusal.
    const claim = hasTools ? replies.find(claimsNoAbility) : undefined;
    if (claim) return { kind: "protocol-lost", reason: `said it cannot use the tools: "${excerpt(claim)}"` };
    if (replies.every(isRefusal)) return { kind: "refusal", reason: `said "${excerpt(replies[0])}"` };
  }

  const prose = replies.filter((reply) => !isRefusal(reply)).join("\n\n");
  const candidate: Attempt = { text: prose, calls: parsedCalls };
  const repeats = trailingRepeats(history, candidate);
  if (repeats + 1 >= Math.max(2, input.loopThreshold ?? 2)) {
    return {
      kind: "looping",
      reason: parsedCalls.length > 0
        ? `repeated the same call (${describeCall(parsedCalls[0])})`
        : "repeated its previous message",
    };
  }

  if (parsedCalls.length > 0 || !hasTools) return { kind: "ok", reason: "" };

  if (parseErrors.length > 0) {
    return { kind: "protocol-lost", reason: `its @@RUN stayed malformed (${excerpt(parseErrors[0], 70)})` };
  }

  if (lastToolResult) {
    if (HAND_OFF.test(prose)) return { kind: "protocol-lost", reason: "asked me to run it instead of sending @@RUN" };
    if (LOST_OUTPUT.test(prose)) return { kind: "protocol-lost", reason: "said it did not get the OUTPUT" };
    if (announcesNextStep(prose)) return { kind: "protocol-lost", reason: "announced a next step but sent no @@RUN" };
    // Weak signal, so it only counts before any recovery was spent: a short answer right after an
    // OUTPUT that said "more to read".
    if ((input.priorRecoveries ?? 0) === 0 && outputWantsMore(lastToolResult.text) && prose.length < 200) {
      return { kind: "protocol-lost", reason: "stopped right after an OUTPUT that asked to continue" };
    }
  }
  return { kind: "ok", reason: "" };
}

// ---- transcript helpers --------------------------------------------------

/** Muse's answers since the last user message, oldest first (the loop history that outlives one request). */
export function historyFromTranscript(messages: MuseMessage[]): Attempt[] {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") { start = i + 1; break; }
  }
  const out: Attempt[] = [];
  for (const message of messages.slice(start)) {
    if (message.role !== "assistant") continue;
    const calls: RunCall[] = [];
    let text = "";
    if (typeof message.content === "string") text = message.content;
    else {
      for (const block of message.content) {
        if (block.type === "text") text += `${text ? "\n" : ""}${block.text ?? ""}`;
        else if (block.type === "toolCall" && block.name) {
          calls.push({ name: block.name, arguments: (block.arguments ?? {}) as Record<string, unknown> });
        }
      }
    }
    if (calls.length > 0 || text.trim()) out.push({ text: text.trim(), calls });
  }
  return out;
}

export function lastToolOutput(messages: MuseMessage[]): ToolOutput | undefined {
  const tail = trailingResults(messages);
  if (tail.length === 0) return undefined;
  return {
    name: tail[tail.length - 1].toolName ?? "tool",
    isError: tail.some((message) => message.isError),
    text: tail.map((message) => textOf(message.content)).join("\n"),
  };
}

// ---- nudge ---------------------------------------------------------------

const PREFERRED_EXAMPLES: Record<string, Record<string, unknown>> = {
  bash: { command: "ls -la" },
  read: { path: "README.md" },
  ls: { path: "." },
  grep: { pattern: "TODO", path: "." },
  find: { pattern: "*.md", path: "." },
};
const EXAMPLE_ORDER = ["bash", "read", "ls", "grep", "find"];

interface LooseSchema {
  type?: string | string[];
  properties?: Record<string, LooseSchema>;
  required?: string[];
  enum?: unknown[];
}

function sampleValue(schema: LooseSchema | undefined): unknown {
  if (schema?.enum?.length) return schema.enum[0];
  const type = Array.isArray(schema?.type) ? schema?.type[0] : schema?.type;
  switch (type) {
    case "number":
    case "integer": return 1;
    case "boolean": return true;
    case "array": return [];
    case "object": return {};
    default: return "...";
  }
}

/** One concrete, valid call for a tool that exists (so the example can be copied verbatim), or undefined. */
export function exampleCall(tools: ToolDef[]): string | undefined {
  if (tools.length === 0) return undefined;
  const tool = EXAMPLE_ORDER.map((name) => tools.find((t) => t.name === name)).find(Boolean) ?? tools[0];
  const schema = (tool.parameters ?? {}) as LooseSchema;
  const known = PREFERRED_EXAMPLES[tool.name] ?? {};
  const args: Record<string, unknown> = {};
  for (const key of schema.required ?? []) args[key] = key in known ? known[key] : sampleValue(schema.properties?.[key]);
  // A known tool whose real schema asks for nothing we know falls back to its schema alone.
  if (Object.keys(args).length === 0 && !(schema.required ?? []).length) {
    for (const [key, value] of Object.entries(known)) if (schema.properties && key in schema.properties) args[key] = value;
  }
  return `@@RUN ${JSON.stringify({ name: tool.name, arguments: args })}`;
}

/** The short corrective message for the same chat. */
export function nudgeMessage(kind: FailureKind, tools: ToolDef[], repeated?: RunCall): string {
  const example = exampleCall(tools);
  if (!example) return "Your last reply did not come through properly. Please answer again, in plain text.";
  const way = `reply with one line like\n${example}\nand I will run it and paste the result back starting with "OUTPUT". If no tool is needed, answer in plain text.`;
  if (kind === "looping") {
    return repeated
      ? `You just asked for the same call again (${describeCall(repeated)}); I already ran it and the result is in the OUTPUT above. Do not repeat it. Use that result to take the next, different step: ${way}`
      : `You just sent the same message again. Do not repeat it. Take the next step: ${way}`;
  }
  if (kind === "empty") return `Your last reply came through empty. Please try again: ${way}`;
  return `I can run tools on my laptop for you, so there is no need to say you cannot. When you need something done, ${way} Please continue the task.`;
}

// ---- ladder --------------------------------------------------------------

/** Raised when every rung was tried (or the cap was hit); carries the chat to discard. */
export class RecoveryError extends Error {
  readonly plan: Plan;
  readonly failure: Classification;
  readonly tried: string[];
  constructor(message: string, plan: Plan, failure: Classification, tried: string[]) {
    super(message);
    this.name = "RecoveryError";
    this.plan = plan;
    this.failure = failure;
    this.tried = tried;
  }
}

export interface LadderOptions {
  plan: Plan;
  toolDefs: ToolDef[];
  /** pi's transcript for this request (after attachments became text). */
  transcript: MuseMessage[];
  /** Sends one message into a chat and returns Muse's completed replies. Injectable for tests. */
  ask(sessionId: string, content: string): Promise<{ replies: string[] }>;
  /** Opens a replacement chat that starts from the chained context (see SessionTracker.rearm). */
  rearm(current: Plan): Plan;
  /** Live status for the user (shown as thinking text). */
  note(text: string): void;
  sleep(ms: number): Promise<void>;
  isAborted?(): boolean;
  maxRecoveries?: number;
  maxFormatRetries?: number;
}

export interface LadderResult {
  /** The chat that answered; commit this one. */
  plan: Plan;
  /** Muse's usable text (canned refusals dropped). */
  text: string;
  parsed: ParsedRuns;
  recoveries: number;
  tried: string[];
}

const LEAD: Record<FailureKind, string> = {
  ok: "",
  refusal: "Muse refused",
  "protocol-lost": "Muse lost the protocol",
  looping: "Muse is repeating itself",
  empty: "Muse sent nothing",
  transient: "Muse connection failed",
};

const GIVE_UP: Record<FailureKind, string> = {
  ok: "",
  refusal: "Muse keeps refusing this conversation",
  "protocol-lost": "Muse kept dropping the tool protocol",
  looping: "Muse kept repeating itself",
  empty: "Muse kept sending empty replies",
  transient: "Muse is not reachable",
};

export function clampRecoveries(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_RECOVERIES;
  return Math.min(MAX_RECOVERIES_LIMIT, Math.max(0, Math.floor(value)));
}

function giveUpMessage(failure: Classification, tried: string[], cap: number): string {
  const steps = tried.length > 0
    ? `Tried: ${tried.map((step, i) => `${i + 1}) ${step}`).join("; ")}.`
    : "Tried: nothing (recovery is off, PI_MUSE_PROXY_MAX_RECOVERIES=0).";
  return `muse-proxy: ${GIVE_UP[failure.kind]} (${failure.reason}). ${steps} Recovery stops after ${cap} per turn (PI_MUSE_PROXY_MAX_RECOVERIES); send "continue" to try again.`;
}

/**
 * Ask Muse and recover until the reply is usable or the cap is spent. Healthy
 * replies return after a single request. Format corrections for a malformed
 * @@RUN stay as before (up to maxFormatRetries, not counted as recoveries).
 */
export async function runLadder(options: LadderOptions): Promise<LadderResult> {
  const cap = clampRecoveries(options.maxRecoveries);
  const formatMax = options.maxFormatRetries ?? MAX_FORMAT_RETRIES;
  const { toolDefs, transcript } = options;
  const lastToolResult = lastToolOutput(transcript);
  const history = historyFromTranscript(transcript);
  const tried: string[] = [];

  let plan = options.plan;
  let content = plan.content;
  let recoveries = 0;
  let rearms = 0;
  let formatRetries = 0;
  let transientRetries = 0;
  let nudged = false;
  let transientRearmed = false;

  const giveUp = (failure: Classification) =>
    new RecoveryError(giveUpMessage(failure, tried, cap), plan, failure, tried);

  const rearm = async (failure: Classification, backoff: boolean): Promise<void> => {
    recoveries++;
    if (backoff && rearms > 0) {
      options.note(`↻ waiting ${REARM_BACKOFF_MS / 1000}s before opening another Muse chat ...`);
      await options.sleep(REARM_BACKOFF_MS);
    }
    rearms++;
    options.note(`↻ ${LEAD[failure.kind]}${failure.reason ? ` (${failure.reason})` : ""}, re-arming chat ${recoveries}/${cap} ...`);
    tried.push(`re-armed a new chat (${LEAD[failure.kind]})`);
    plan = options.rearm(plan);
    content = plan.content;
    formatRetries = 0;
  };

  for (;;) {
    let replies: string[];
    try {
      ({ replies } = await options.ask(plan.sessionId, content));
    } catch (error) {
      if (!isTransient(error) || options.isAborted?.()) throw error;
      const failure = classify({ replies: [], parsedCalls: [], parseErrors: [], toolDefs, history, error });
      if (transientRetries < TRANSIENT_BACKOFF_MS.length) {
        const ms = TRANSIENT_BACKOFF_MS[transientRetries++];
        options.note(`↻ ${LEAD.transient}, retrying in ${ms / 1000}s (${transientRetries}/${TRANSIENT_BACKOFF_MS.length}) ...`);
        await options.sleep(ms);
        continue;
      }
      if (!transientRearmed) tried.push(`retried the connection ${TRANSIENT_BACKOFF_MS.length} times (${TRANSIENT_BACKOFF_MS.map((ms) => `${ms / 1000}s`).join("/")} back-off)`);
      // One fresh chat is worth a try once the retries ran out, but only once.
      if (transientRearmed || recoveries >= cap) throw giveUp(failure);
      transientRearmed = true;
      await rearm(failure, false);
      continue;
    }

    const real = replies.map((reply) => reply.trim()).filter(Boolean);
    const usable = real.filter((reply) => !isRefusal(reply));
    const text = usable.join("\n\n");

    let parsed: ParsedRuns = { text: "", calls: [], errors: [] };
    if (toolDefs.length > 0 && usable.length > 0) {
      parsed = parseRuns(text, toolDefs);
      // Ask Muse to fix a malformed request instead of silently dropping it.
      if (parsed.calls.length === 0 && parsed.errors.length > 0 && formatRetries < formatMax) {
        formatRetries++;
        history.push({ text, calls: [] });
        content = correctionMessage(parsed.errors);
        continue;
      }
    }

    const failure = classify({
      replies: real,
      parsedCalls: parsed.calls,
      parseErrors: parsed.errors,
      toolDefs,
      lastToolResult,
      history,
      priorRecoveries: recoveries,
    });
    if (failure.kind === "ok") return { plan, text, parsed, recoveries, tried };

    history.push({ text, calls: parsed.calls });
    if (recoveries >= cap) throw giveUp(failure);

    // A canned refusal sticks to its chat, so only a new chat helps; everything else gets one cheap nudge first.
    if (failure.kind !== "refusal" && !nudged && rearms === 0) {
      nudged = true;
      recoveries++;
      options.note(`↻ ${LEAD[failure.kind]} (${failure.reason}), nudging the chat ${recoveries}/${cap} ...`);
      tried.push(`re-prompted the same chat (${LEAD[failure.kind]})`);
      content = nudgeMessage(failure.kind, toolDefs, parsed.calls[0]);
      continue;
    }
    await rearm(failure, true);
  }
}
