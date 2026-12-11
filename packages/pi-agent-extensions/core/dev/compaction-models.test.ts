import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const loaderPath = "./pi-root.mjs";
const { createLoader } = await import(loaderPath);
const loader = await createLoader(import.meta.url);
const {
  compactionCandidates,
  autoThresholdPercent,
  autoCompactBackoffBlocked,
  compactionModels,
  recordCompactionFailure,
  resetCompactionFailures,
}: typeof import("../guards/context-optimize.ts") = await loader.import("../guards/context-optimize.ts");

interface FakeModel {
  provider: string;
  id: string;
  contextWindow?: number;
  maxTokens?: number;
}

const model = (provider: string, id: string, extra: Partial<FakeModel> = {}): FakeModel => ({
  provider,
  id,
  contextWindow: 200000,
  maxTokens: 8192,
  ...extra,
});

type Options = Parameters<typeof compactionModels>[1];
type AuthCheck = (model: FakeModel) => boolean;

interface CtxOptions {
  auth?: AuthCheck;
  session?: FakeModel | null;
}

const ctxFor = (available: FakeModel[], options: CtxOptions = {}): ExtensionContext => ({
  model: options.session ?? undefined,
  modelRegistry: {
    getAvailable: () => available,
    ...(options.auth ? { hasConfiguredAuth: options.auth } : {}),
  },
} as unknown as ExtensionContext);

const keys = (models: readonly { provider: string; id: string }[]): string[] =>
  models.map((entry) => `${entry.provider}/${entry.id}`);

test("a token threshold respects the model-relative safety threshold", () => {
  assert.equal(autoThresholdPercent({ thresholdTokens: 500000 }, 1000000), 50);
  assert.equal(autoThresholdPercent({ thresholdTokens: 500000 }, 65536), 80);
  assert.equal(autoThresholdPercent({ thresholdTokens: 500000 }, undefined), 80);
});

const select = (available: FakeModel[], options: Options = {}, ctxOptions: CtxOptions = {}): string[] =>
  keys(compactionModels(ctxFor(available, ctxOptions), { settings: {}, ...options }));
const candidates = (available: FakeModel[], options: Options = {}, ctxOptions: CtxOptions = {}) =>
  compactionCandidates(ctxFor(available, ctxOptions), { settings: {}, ...options });

test("the session model summarises by default; other available models are failover", () => {
  resetCompactionFailures();
  const session = model("p-sess", "s");
  const available = [model("p-a", "a"), session, model("p-b", "b")];
  assert.deepEqual(select(available, {}, { session }), ["p-sess/s", "p-a/a", "p-b/b"]);
});

test("no session model and no available models selects nothing", () => {
  resetCompactionFailures();
  assert.deepEqual(select([]), []);
  assert.deepEqual(candidates([]), []);
});

test("a candidate without configured auth falls through to the next one", () => {
  resetCompactionFailures();
  const available = [model("noauth", "n"), model("authed", "a")];
  const auth: AuthCheck = (entry) => entry.provider !== "noauth";
  assert.deepEqual(select(available, {}, { auth }), ["authed/a"]);
  const rejected = candidates(available, {}, { auth }).find((candidate) => candidate.model.provider === "noauth");
  assert.match(rejected?.reason ?? "", /no configured auth/);
});

test("a model that recently failed compaction is skipped until the cooldown expires", () => {
  resetCompactionFailures();
  const failed = model("fail", "f");
  const next = model("next", "n");
  recordCompactionFailure(failed, "429 quota", 1000);
  assert.deepEqual(select([next, failed], { now: 2000 }), ["next/n"]);
  assert.deepEqual(select([next, failed], { now: 1000 + 300001 }), ["next/n", "fail/f"]);
  resetCompactionFailures();
});

test("a model whose context window cannot fit the transcript plus headroom is rejected", () => {
  resetCompactionFailures();
  const small = model("small", "s", { contextWindow: 52000 });
  const big = model("big", "b");
  assert.deepEqual(select([small, big], { inputTokens: 50000 }), ["big/b"]);
  const rejected = candidates([small, big], { inputTokens: 50000 }).find((candidate) => candidate.model.provider === "small");
  assert.match(rejected?.reason ?? "", /insufficient headroom/);
});

test("settings compaction.model pins the preferred summarizer with failover behind it", () => {
  resetCompactionFailures();
  const session = model("p-sess", "s");
  const available = [model("p-pin", "p"), session, model("p-other", "o")];
  assert.deepEqual(select(available, { settings: { model: "p-pin/p" } }, { session }), ["p-pin/p", "p-sess/s", "p-other/o"]);
  assert.deepEqual(select(available, { settings: { model: "p" } }, { session }), ["p-pin/p", "p-sess/s", "p-other/o"]);
  // A pin that is not available falls back to the session model.
  assert.deepEqual(select(available, { settings: { model: "missing/m" } }, { session }), ["p-sess/s", "p-pin/p", "p-other/o"]);
});

test("duplicate registry entries are deduplicated", () => {
  resetCompactionFailures();
  const dup = model("dup", "d");
  assert.deepEqual(select([dup, dup]), ["dup/d"]);
  const ranked = candidates([dup, dup]);
  assert.equal(ranked.length, 2);
  assert.match(ranked[1]?.reason ?? "", /duplicate/);
});

test("auto-compact backs off while a compaction fails to shrink the context", () => {
  const last = { at: 1000, tokensBefore: 40000 };
  assert.equal(autoCompactBackoffBlocked(last, 39000, 2000), true);
  assert.equal(autoCompactBackoffBlocked(last, 20000, 2000), false);
  assert.equal(autoCompactBackoffBlocked(last, 39000, 1000 + 600001), false);
  assert.equal(autoCompactBackoffBlocked(undefined, 39000, 2000), false);
  assert.equal(autoCompactBackoffBlocked(last, null, 2000), false);
});
