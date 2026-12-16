/** Restore a usable output-token floor on provider requests. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { limits } from "../md.ts";

import { PI_EVENT } from "../events.ts";

// --- Constants: every local literal lives here. ---

const CONTEXTS_FILE = "contexts.md";
const LIMITS_NAME = "answer-floor";
const cfg = limits<{ floor_tokens: number }>(CONTEXTS_FILE, LIMITS_NAME);

/** Enough to finish a reasoning block and the answer that follows it. */
const FLOOR_TOKENS = cfg.floor_tokens;

const CAP_FIELDS = ["max_tokens", "max_completion_tokens", "maxOutputTokens"] as const;

interface ModelShape {
	contextWindow?: number;
	maxTokens?: number;
}

export default function (pi: ExtensionAPI) {
	pi.on(PI_EVENT.BEFORE_PROVIDER_REQUEST, (event, ctx) => {
		const payload = event.payload as Record<string, unknown> | undefined;
		if (!payload) return;

		// Never ask for more than the model is declared to produce.
		const ceiling = (ctx.model as ModelShape | undefined)?.maxTokens;
		const floor = ceiling && ceiling > 0 ? Math.min(FLOOR_TOKENS, ceiling) : FLOOR_TOKENS;

		let patched: Record<string, unknown> | undefined;
		for (const field of CAP_FIELDS) {
			const current = payload[field];
			if (typeof current !== "number" || current >= floor) continue;
			patched ??= { ...payload };
			patched[field] = floor;
		}
		return patched;
	});

}
