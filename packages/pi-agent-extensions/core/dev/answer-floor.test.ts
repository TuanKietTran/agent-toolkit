import assert from "node:assert/strict";
import test from "node:test";
import answerFloor from "../guards/answer-floor.ts";

test("restores the output budget without registering automatic continuation", () => {
	const handlers: Record<string, Function> = {};
	answerFloor({ on: (name: string, fn: Function) => { handlers[name] = fn; } } as any);
	const ctx = { model: { maxTokens: 4096 } };
	assert.deepEqual(handlers.before_provider_request({ payload: { max_tokens: 100 } }, ctx), { max_tokens: 2048 });
	assert.equal(handlers.message_end, undefined);
	assert.equal(handlers.before_agent_start, undefined);
});
