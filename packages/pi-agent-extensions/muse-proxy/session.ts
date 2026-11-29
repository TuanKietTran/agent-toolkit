/**
 * Pure helpers for the muse-proxy provider: Muse keeps the conversation
 * server-side per `session_id` and the proxy forwards only the LAST user
 * message, so each turn sends just the messages Muse has not seen yet.
 */

import { createHash, randomBytes } from "node:crypto";
import { renderTools, type ToolDef } from "./protocol.ts";

export interface MuseBlock {
  type: string;
  text?: string;
  name?: string;
  arguments?: unknown;
  /** Tool call id (assistant `toolCall` blocks); pairs a call with its result. */
  id?: string;
}

export interface MuseMessage {
  role: string;
  content: string | MuseBlock[];
  toolName?: string;
  isError?: boolean;
  toolCallId?: string;
}

export interface PlanLimits {
  /** Start a fresh Muse chat after this many requests or characters sent (long chats get refused). */
  rotateTurns?: number;
  rotateChars?: number;
  /** Hard cap for the whole message (the proxy default is 16000). */
  maxChars: number;
  /** Share of the cap pi's system prompt may take on a fresh session. */
  systemChars: number;
}

export const DEFAULT_LIMITS: PlanLimits = { maxChars: 15000, systemChars: 3600, rotateTurns: 14, rotateChars: 45000 };

export const NO_TOOLS_NOTE =
  "Note: this chat is connected to a coding harness that cannot run host tools through this connection. Answer in plain text; do not emit tool calls.";

export function toolPreamble(tools: ToolDef[]): string {
  return [
    "I'm working on my own laptop and I want you to be the brain while I act as your hands. I can run these tools on my laptop:",
    renderTools(tools),
    "Whenever you need me to run one, reply with a line in exactly this format, then stop and wait (several lines run several tools, in order):",
    '@@RUN {"name":"<tool>","arguments":{...}}',
    'Use the exact tool and argument names listed above, with the JSON on one line. I will run it and paste the result back starting with "OUTPUT". When you have enough information, answer normally in plain text. Thinking out loud before a request is fine.',
  ].join("\n");
}

export const CONTINUE_NOTE =
  "Continue the task. Request more tools with @@RUN lines, or give the final answer in plain text.";

export function textOf(content: MuseMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => (block.type === "text" ? (block.text ?? "") : block.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

const SKILL_DESC_CHARS = 200;

/**
 * Shrink pi's system prompt so it fits the small system budget without losing the parts Muse needs:
 * every skill stays visible as one line (name, short description, path) instead of long XML that
 * pushes the later skills out of the clip window, and the harness-docs block shrinks to its first
 * pointer line.
 */
export function compactSystemPrompt(text: string): string {
  const unescape = (s: string) =>
    s.replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const skill = /<skill>\s*<name>([\s\S]*?)<\/name>\s*<description>([\s\S]*?)<\/description>\s*<location>([\s\S]*?)<\/location>\s*<\/skill>/g;
  let out = text.replace(/<available_skills>([\s\S]*?)<\/available_skills>/g, (_all, body: string) => {
    const lines = [...body.matchAll(skill)].map(([, name, desc, loc]) => {
      const flat = unescape(desc).replace(/\s+/g, " ").trim();
      const short = flat.length > SKILL_DESC_CHARS ? `${flat.slice(0, SKILL_DESC_CHARS - 1).trimEnd()}…` : flat;
      return `- ${name.trim()}: ${short} [${loc.trim()}]`;
    });
    return lines.length > 0 ? `<available_skills>\n${lines.join("\n")}\n</available_skills>` : _all;
  });
  // Muse treats skills as optional reading and improvises with guesses; make the read mandatory.
  out = out.replace(
    /Use the read tool to load a skill's file when the task matches its description\./g,
    "If the task matches a skill below, your FIRST tool call must be `read` on that skill's file, before running any other command. Do not guess commands the skill covers.",
  );
  out = out.replace(/<docs>([\s\S]*?)<\/docs>/g, (_all, body: string) => {
    const main = body.match(/^- Main documentation: (.+)$/m)?.[1];
    return main ? `<docs>Pi harness docs, only if asked about pi itself: ${main.trim()}</docs>` : _all;
  });
  return out;
}

/** Keep the head and tail of an oversized text so both ends survive. */
export function clip(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const marker = "\n[… clipped …]\n";
  if (max <= marker.length + 8) return text.slice(0, max);
  const keep = max - marker.length;
  const head = Math.ceil(keep * 0.6);
  return text.slice(0, head) + marker + text.slice(text.length - (keep - head));
}

/** One line-block per message Muse should see; assistant turns are Muse's own. */
export function formatMessage(message: MuseMessage, includeAssistant: boolean): string | undefined {
  if (message.role === "assistant") {
    if (!includeAssistant) return undefined;
    const lines: string[] = [];
    const text = textOf(message.content).trim();
    if (text) lines.push(text);
    if (typeof message.content !== "string") {
      for (const block of message.content) {
        if (block.type === "toolCall" && block.name) {
          lines.push(`@@RUN ${JSON.stringify({ name: block.name, arguments: block.arguments ?? {} })}`);
        }
      }
    }
    return lines.length > 0 ? `Assistant: ${lines.join("\n")}` : undefined;
  }
  if (message.role === "toolResult") {
    const text = textOf(message.content).trim();
    return `OUTPUT (${message.toolName ?? "tool"}, ${message.isError ? "error" : "ok"}):\n${text}`;
  }
  if (message.role === "system") return undefined;
  const text = textOf(message.content).trim();
  return text || undefined;
}

export function conversationKey(messages: MuseMessage[], salt = ""): string {
  const first = messages.find((message) => message.role === "user");
  const text = first ? textOf(first.content).slice(0, 2000) : "";
  return createHash("sha1").update(salt).update("\u0000").update(text).digest("hex");
}

export function newSessionId(): string {
  // The proxy accepts 1-64 ASCII letters, digits or hyphens.
  return `pi-${randomBytes(6).toString("hex")}`;
}

/** One tool call from the transcript with what came back. */
export interface Step {
  name: string;
  args: unknown;
  /** False when the tool reported an error. */
  ok: boolean;
  result: string;
  /** False while no result has been paired with the call. */
  answered: boolean;
}

/** Every tool call in the transcript, oldest first, paired with its result (by id, else by order). */
export function extractSteps(messages: MuseMessage[]): Step[] {
  const steps: Step[] = [];
  const byId = new Map<string, Step>();
  for (const message of messages) {
    if (message.role === "assistant" && typeof message.content !== "string") {
      for (const block of message.content) {
        if (block.type !== "toolCall" || !block.name) continue;
        const step: Step = { name: block.name, args: block.arguments ?? {}, ok: true, result: "", answered: false };
        steps.push(step);
        if (block.id) byId.set(block.id, step);
      }
    } else if (message.role === "toolResult") {
      const step = (message.toolCallId ? byId.get(message.toolCallId) : undefined) ?? steps.find((s) => !s.answered);
      if (!step) continue;
      step.ok = !message.isError;
      step.result = textOf(message.content).trim();
      step.answered = true;
    }
  }
  return steps;
}

/** The tool results at the very end of the transcript (what Muse was just sent), oldest first. */
export function trailingResults(messages: MuseMessage[]): MuseMessage[] {
  let start = messages.length;
  while (start > 0 && messages[start - 1].role === "toolResult") start--;
  return messages.slice(start);
}

/** Size limits for the rearm digest: results stay one short line each, never raw output. */
export const REARM_RESULT_CHARS = 300;
export const REARM_ARGS_CHARS = 160;
/** The newest OUTPUT is what the next step depends on, so it gets more room than the digest lines. */
export const REARM_LATEST_OUTPUT_CHARS = 1200;
export const REARM_MAX_STEPS = 8;

export const REARM_INTRO =
  "My last chat with you broke down partway through this task, so I opened this fresh one. Here is where we stand; carry on from it.";
export const REARM_TAIL =
  "Continue from here with the next step: reply with one @@RUN line for the tool you need next, or answer in plain text if the work is already done. Do not start over or repeat the steps above.";
export const REARM_TAIL_PLAIN = "Continue from here with the next step, in plain text.";

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…` : flat;
}

const PATH_KEYS = ["path", "file_path", "filePath", "file", "filename", "target", "directory", "dir", "cwd"];
const CHANGING_TOOL = /write|edit|patch|create|append|replace|delete|remove|move|rename|mkdir/i;

function touchedFiles(steps: Step[]): { looked: string[]; changed: string[] } {
  const looked = new Set<string>();
  const changed = new Set<string>();
  for (const step of steps) {
    if (!step.answered || !step.args || typeof step.args !== "object") continue;
    for (const key of PATH_KEYS) {
      const value = (step.args as Record<string, unknown>)[key];
      if (typeof value !== "string" || !value.trim()) continue;
      const target = CHANGING_TOOL.test(step.name) && step.ok ? changed : looked;
      // Re-adding moves a path to the end, so the newest stay last.
      target.delete(value);
      target.add(value);
    }
  }
  for (const file of changed) looked.delete(file);
  return { looked: [...looked].slice(-6), changed: [...changed].slice(-6) };
}

function stepLine(step: Step, index: number): string {
  const args = oneLine(JSON.stringify(step.args ?? {}), REARM_ARGS_CHARS);
  const verdict = !step.answered ? "no result" : step.ok ? "OK" : "ERR";
  const detail = step.answered && step.result ? `: ${oneLine(step.result, REARM_RESULT_CHARS)}` : "";
  return `${index}. ${step.name} ${args} -> ${verdict}${detail}`;
}

function progressSection(steps: Step[], cwd: string | undefined, budget: number, maxSteps: number): string {
  const files = touchedFiles(steps);
  const state = [
    cwd ? `Working directory: ${cwd}` : "",
    files.changed.length > 0 ? `Files changed: ${files.changed.join(", ")}` : "",
    files.looked.length > 0 ? `Files looked at: ${files.looked.join(", ")}` : "",
    "Remaining: whatever part of my request is not covered by these steps yet.",
  ].filter(Boolean);
  const shown = steps.slice(-maxSteps);
  const firstIndex = steps.length - shown.length + 1;
  const lines = shown.map((step, i) => stepLine(step, firstIndex + i));
  const build = (from: number): string => {
    const hidden = steps.length - (lines.length - from);
    const header = steps.length === 0
      ? "Progress so far: nothing has been run yet."
      : `Progress so far (${steps.length} step${steps.length === 1 ? "" : "s"} done${hidden > 0 ? `, ${hidden} older not shown` : ""}), oldest first:`;
    return [header, ...lines.slice(from), ...state].join("\n");
  };
  let from = 0;
  while (from < lines.length && build(from).length > budget) from++;
  return clip(build(from), budget);
}

export interface RearmOptions {
  messages: MuseMessage[];
  systemPrompt?: string;
  cwd?: string;
  limits: PlanLimits;
  tools: ToolDef[];
  maxSteps?: number;
}

/**
 * The first message of a replacement chat after Muse failed to follow the work:
 * the protocol preamble, my original task (and my latest message if it differs,
 * e.g. a bare "continue"), a compact digest of the last steps with one clipped
 * line of result each, and "continue from here". Never longer than maxChars; the
 * closing instruction is always kept whole.
 */
export function buildRearmContent(options: RearmOptions): string {
  const { limits, tools } = options;
  const sep = "\n\n";
  const max = limits.maxChars;
  const convo = options.messages.filter((message) => message.role !== "system");
  const users = convo.filter((m) => m.role === "user").map((m) => textOf(m.content).trim()).filter(Boolean);
  const original = users[0] ?? "";
  const latest = users.length > 1 ? users[users.length - 1] : "";
  const steps = extractSteps(convo);
  const outputs = trailingResults(convo);

  const head = tools.length > 0 ? toolPreamble(tools) : NO_TOOLS_NOTE;
  const tail = tools.length > 0 ? REARM_TAIL : REARM_TAIL_PLAIN;
  // Up to four middle sections (task, background, progress, latest output) each add one separator.
  const room = max - (head.length + REARM_INTRO.length + tail.length) - sep.length * 7;
  if (room < 200) return `${clip(head, Math.max(0, max - tail.length - sep.length))}${sep}${tail}`;

  const taskBudget = Math.min(original.length + latest.length + 80, Math.floor(room * 0.35));
  let task = "";
  if (original) {
    if (latest) {
      const latestShare = Math.min(latest.length, Math.floor(taskBudget / 3));
      const originalShare = Math.max(0, taskBudget - 60 - latestShare);
      task = `My original request:\n${clip(original, originalShare)}${sep}My latest message:\n${clip(latest, latestShare)}`;
    } else {
      task = `My request:\n${clip(original, Math.max(0, taskBudget - 20))}`;
    }
  }

  let background = "";
  if (options.systemPrompt?.trim()) {
    const budget = Math.min(limits.systemChars, Math.floor(room * 0.2));
    background = `Background on how I like the work done:\n${clip(compactSystemPrompt(options.systemPrompt.trim()), budget)}`;
  }

  let latestOutput = "";
  if (outputs.length > 0) {
    const names = outputs.map((m) => m.toolName ?? "tool").join(", ");
    const failed = outputs.some((m) => m.isError);
    const budget = Math.min(REARM_LATEST_OUTPUT_CHARS, Math.floor(room * 0.3));
    latestOutput = `Latest OUTPUT (${names}, ${failed ? "error" : "ok"}), the result you have not acted on yet:\n${clip(outputs.map((m) => textOf(m.content).trim()).join("\n---\n"), budget)}`;
  }

  const progressBudget = Math.max(80, room - task.length - background.length - latestOutput.length);
  const progress = progressSection(steps, options.cwd, progressBudget, options.maxSteps ?? REARM_MAX_STEPS);

  const body = [head, REARM_INTRO, background, task, progress, latestOutput].filter(Boolean).join(sep);
  // By construction this fits; if a pathological input slips through, cut the middle, never the tail.
  return body.length + sep.length + tail.length <= max
    ? `${body}${sep}${tail}`
    : `${clip(body, max - tail.length - sep.length)}${sep}${tail}`;
}

export interface Plan {
  key: string;
  sessionId: string;
  content: string;
  /** True when Muse has not seen this conversation (first turn, rewind, restart). */
  fresh: boolean;
  /** Message count to record once the request succeeds. */
  sentAfter: number;
}

interface State {
  sessionId: string;
  sent: number;
  turns: number;
  chars: number;
}

export class SessionTracker {
  private readonly states = new Map<string, State>();
  /** Every Muse chat this tracker started and has not retired yet. */
  private readonly owned = new Set<string>();
  /** Chats dropped along the way (rewind, wear, refusal), waiting for takeAbandoned(). */
  private abandoned: string[] = [];
  private readonly limits: PlanLimits;

  constructor(limits: PlanLimits = DEFAULT_LIMITS) {
    this.limits = limits;
  }

  plan(
    messages: MuseMessage[],
    systemPrompt: string | undefined,
    salt = "",
    limits: PlanLimits = this.limits,
    tools: ToolDef[] = [],
  ): Plan {
    const convo = messages.filter((message) => message.role !== "system");
    if (convo.length === 0) throw new Error("muse-proxy received an empty context");

    const key = conversationKey(convo, salt);
    const state = this.states.get(key);
    const worn = !!state && (
      state.turns >= (limits.rotateTurns ?? Infinity) || state.chars >= (limits.rotateChars ?? Infinity)
    );
    const fresh = !state || convo.length < state.sent || worn;
    if (fresh && state) this.abandon(state.sessionId);
    const sessionId = fresh ? newSessionId() : state!.sessionId;
    this.owned.add(sessionId);

    const content = fresh
      ? this.freshContent(convo, systemPrompt, limits, tools)
      : this.deltaContent(convo, state!.sent, limits, tools.length > 0);

    return { key, sessionId, content, fresh, sentAfter: convo.length };
  }

  commit(plan: Plan): void {
    const previous = this.states.get(plan.key);
    const sameChat = !plan.fresh && previous?.sessionId === plan.sessionId;
    this.states.set(plan.key, {
      sessionId: plan.sessionId,
      sent: plan.sentAfter,
      turns: (sameChat ? previous!.turns : 0) + 1,
      chars: (sameChat ? previous!.chars : 0) + plan.content.length,
    });
  }

  /** Forget a conversation so the next plan starts a brand-new Muse chat. */
  reset(key: string): void {
    const state = this.states.get(key);
    if (state) this.abandon(state.sessionId);
    this.states.delete(key);
  }

  /**
   * Open a replacement chat for a conversation Muse stopped following: the chat
   * behind `previous` (even one never committed) and the conversation's recorded
   * chat are both abandoned, and the new chat starts from a chained-context
   * message (preamble, task, progress digest) instead of the clipped transcript.
   */
  rearm(
    previous: Plan,
    messages: MuseMessage[],
    systemPrompt: string | undefined,
    salt = "",
    limits: PlanLimits = this.limits,
    tools: ToolDef[] = [],
  ): Plan {
    const convo = messages.filter((message) => message.role !== "system");
    if (convo.length === 0) throw new Error("muse-proxy received an empty context");
    const key = conversationKey(convo, salt);
    const state = this.states.get(key);
    if (state) this.abandon(state.sessionId);
    this.states.delete(key);
    this.abandon(previous.sessionId);
    const sessionId = newSessionId();
    this.owned.add(sessionId);
    // index.ts passes the working directory as the salt, so it doubles as the digest's "Working directory".
    const content = buildRearmContent({ messages: convo, systemPrompt, cwd: salt || undefined, limits, tools });
    return { key, sessionId, content, fresh: true, sentAfter: convo.length };
  }

  /** Give up on a plan that never got committed (the turn failed); a chat already recorded for the conversation is kept. */
  discard(plan: Plan): void {
    if (this.states.get(plan.key)?.sessionId !== plan.sessionId) this.abandon(plan.sessionId);
  }

  /** Muse chats started here and still in use. */
  chats(): string[] {
    return [...this.owned];
  }

  /**
   * Retire every chat except `keep`: forget them and any conversation that was
   * using them, so the next plan opens a new chat. Returns the retired ids.
   * (Muse offers no call to delete a side chat, so this only ends our use of it.)
   */
  retire(keep: Iterable<string> = []): string[] {
    const spare = new Set(keep);
    const gone = [...this.owned].filter((id) => !spare.has(id));
    const goneSet = new Set(gone);
    for (const id of gone) this.owned.delete(id);
    for (const [key, state] of this.states) if (goneSet.has(state.sessionId)) this.states.delete(key);
    return gone;
  }

  /** Chats dropped by rewinds, wear and resets since the last call. */
  takeAbandoned(): string[] {
    const ids = this.abandoned;
    this.abandoned = [];
    return ids;
  }

  private abandon(sessionId: string): void {
    if (this.owned.delete(sessionId)) this.abandoned.push(sessionId);
  }

  private deltaContent(convo: MuseMessage[], sent: number, limits: PlanLimits, withTools: boolean): string {
    const fresh = convo.slice(sent).map((m) => formatMessage(m, false)).filter((x): x is string => !!x);
    // Nothing new apart from assistant turns: resend the latest user text rather than nothing.
    const parts = fresh.length > 0 ? fresh : [formatMessage(convo[convo.length - 1], true) ?? ""].filter(Boolean);
    const hasOutput = convo.slice(sent).some((m) => m.role === "toolResult");
    const tail = withTools && hasOutput ? [CONTINUE_NOTE] : [];
    // Every new block matters (parallel tool results), so share the budget
    // evenly instead of dropping older ones.
    const sep = "\n\n";
    const overhead = tail.join(sep).length + sep.length * (parts.length + tail.length);
    const share = Math.max(500, Math.floor((limits.maxChars - overhead) / Math.max(parts.length, 1)));
    const body = parts.map((part) => clip(part, share));
    return clip([...body, ...tail].join(sep), limits.maxChars);
  }

  private freshContent(
    convo: MuseMessage[],
    systemPrompt: string | undefined,
    limits: PlanLimits,
    tools: ToolDef[],
  ): string {
    const head: string[] = [tools.length > 0 ? toolPreamble(tools) : NO_TOOLS_NOTE];
    if (systemPrompt?.trim()) {
      const label = tools.length > 0
        ? "Background on how I like the work done (my coding assistant's guidelines):"
        : "Background:";
      head.push(`${label}\n${clip(compactSystemPrompt(systemPrompt.trim()), limits.systemChars)}`);
    }
    const blocks = convo.map((m) => formatMessage(m, true)).filter((x): x is string => !!x);
    const last = convo[convo.length - 1];
    const tail = tools.length > 0 && last.role === "toolResult" ? [CONTINUE_NOTE] : [];
    return this.fit(head, blocks, limits, tail);
  }

  /** Newest blocks win; the last block is always kept, clipped if it must be. */
  private fit(head: string[], blocks: string[], limits: PlanLimits, tail: string[] = []): string {
    const sep = "\n\n";
    const max = limits.maxChars;
    const headText = head.join(sep);
    const tailText = tail.join(sep);
    const last = blocks[blocks.length - 1] ?? "";
    const reserve = headText.length + (headText ? sep.length : 0) + tailText.length + (tailText ? sep.length : 0);
    const lastBudget = Math.max(max - reserve, Math.floor(max / 2));
    const keptLast = clip(last, lastBudget);

    const history: string[] = [];
    let used = reserve + keptLast.length;
    let dropped = false;
    for (let i = blocks.length - 2; i >= 0; i--) {
      const cost = blocks[i].length + sep.length;
      if (used + cost > max) { dropped = true; break; }
      history.unshift(blocks[i]);
      used += cost;
    }
    const marker = dropped ? ["[earlier messages omitted]"] : [];
    const parts = [headText, ...marker, ...history, keptLast, tailText].filter(Boolean);
    return clip(parts.join(sep), max);
  }
}
