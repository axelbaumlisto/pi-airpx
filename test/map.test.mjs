/**
 * Unit tests for the pure catalog mapper (src/map.ts).
 *
 * These are plain, offline unit tests against a frozen fixture — NOT a
 * cross-language parity test and NOT a network test. The fixture uses
 * UNDISCOUNTED `pricing` only (no live `effective_pricing`) so it never rots.
 *
 * NOTE: the on-disk cache semantics in extensions/index.ts (success ⇒ REPLACE
 * with the fresh response; failure ⇒ fall back to last-good; no cache +
 * failure ⇒ register empty) are I/O-bound and are validated LIVE, not here —
 * we deliberately keep these tests network-free and non-flaky.
 *
 * Run: node --experimental-strip-types --test
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Dynamic import so --experimental-strip-types can strip the .ts on load.
const { toPiModel, deriveThinking, apiFromCatalog, _OVERRIDES, isAlias, isProfileAlias, isPseudoRow, mapCatalog } =
	await import("../src/map.ts");

const fixture = JSON.parse(
	readFileSync(join(__dirname, "fixtures", "v1_models.sample.json"), "utf8"),
);

/** Find a raw fixture row by id. */
function row(id) {
	const r = fixture.data.find((m) => m.id === id);
	assert.ok(r, `fixture missing row ${id}`);
	return r;
}

/** Map the full fixture catalog once, index the pi entries by id. */
function mapped() {
	const list = mapCatalog(fixture.data);
	const byId = new Map(list.map((m) => [m.id, m]));
	return { list, byId };
}

test("mapCatalog excludes alias and pseudo rows but keeps real models", () => {
	const { byId } = mapped();
	assert.equal(byId.has("claude-opus-4.6"), false, "alias row must be excluded");
	assert.equal(byId.has("anthropic"), false, "pseudo provider-group row must be excluded");
	assert.equal(byId.has("opus-5(400k)"), false, "profile aliases must be excluded");
	// Real models present:
	for (const id of ["opus-5", "gpt-5.5", "kimi-for-coding", "gpt-5.3-codex", "chat-basic", "airpx-embed-free"]) {
		assert.ok(byId.has(id), `expected real model ${id} to be mapped`);
	}
});

test("alias/profile/pseudo detection is not context-window based", () => {
	assert.equal(isAlias(row("claude-opus-4.6")), true, "alias row → isAlias true");
	assert.equal(isPseudoRow(row("anthropic")), true, "provider-group row → isPseudoRow true");
	assert.equal(isProfileAlias(row("opus-5(400k)")), true, "profile alias → isProfileAlias true");

	// The legacy ctx:0 row must NOT be treated as pseudo, proving detection is
	// not ctx-based. It has pricing so it is a real model.
	const legacy = row("legacy-model");
	assert.equal(legacy.context_window, 0);
	assert.equal(isPseudoRow(legacy), false, "ctx:0 real model must not be pseudo");
	const { byId } = mapped();
	assert.ok(byId.has("legacy-model"), "legacy ctx:0 row must be INCLUDED");
});

test("legacy ctx:0 / max_output_tokens:0 falls back to defaults", () => {
	const { byId } = mapped();
	const legacy = byId.get("legacy-model");
	assert.equal(legacy.contextWindow, 128000, "ctx 0 → 128000 fallback");
	assert.equal(legacy.maxTokens, 16384, "max_output_tokens 0 → 16384 fallback");
});

test("vision → input includes image; non-vision → text only", () => {
	const { byId } = mapped();
	assert.deepEqual(byId.get("gpt-5.5").input, ["text", "image"], "vision model");
	assert.deepEqual(byId.get("chat-basic").input, ["text"], "non-vision model");
	assert.deepEqual(byId.get("kimi-for-coding").input, ["text"], "non-vision model");
});

test("cost mapping pulls pricing fields, defaulting to 0 when absent", () => {
	const { byId } = mapped();

	// Full set of price fields present.
	assert.deepEqual(byId.get("gpt-5.5").cost, {
		input: 1.25,
		output: 10,
		cacheRead: 0.125,
		cacheWrite: 1.5,
	});

	// chat-basic: cache_read/cache_write mapped to cacheRead/cacheWrite.
	assert.deepEqual(byId.get("chat-basic").cost, {
		input: 0.3,
		output: 0.9,
		cacheRead: 0.03,
		cacheWrite: 0.4,
	});

	// kimi-for-coding: no cache fields → default to 0.
	assert.deepEqual(byId.get("kimi-for-coding").cost, {
		input: 0.6,
		output: 2.5,
		cacheRead: 0,
		cacheWrite: 0,
	});

	// gpt-5.3-codex: only cache_read present → cacheWrite defaults to 0.
	assert.deepEqual(byId.get("gpt-5.3-codex").cost, {
		input: 2,
		output: 8,
		cacheRead: 0.5,
		cacheWrite: 0,
	});
});

test("per-model overrides and GPT responses defaults are applied", () => {
	const { byId } = mapped();
	assert.equal(byId.get("opus-5").name, "Claude Opus 5", "Opus 5 short alias");
	assert.equal(byId.has("claude-opus-5"), false, "canonical Opus 5 row is renamed to opus-5");
	assert.equal(byId.get("gpt-5.3-codex").api, "openai-responses", "api override");
	assert.equal(byId.get("gpt-5.5").api, "openai-responses", "GPT-5.x defaults to Responses");
	assert.equal(byId.get("kimi-for-coding").name, "Kimi K2.6 Coding", "name override");
});

test("apiFromCatalog honors explicit proxy hints before transitional GPT fallback", () => {
	assert.equal(apiFromCatalog({ id: "gpt-5.6-sol", recommended_api: "openai-responses" }), "openai-responses");
	assert.equal(apiFromCatalog({ id: "gpt-5.6-sol", api_format: "openai-completions" }), undefined);
	assert.equal(apiFromCatalog({ id: "gpt-5.6-sol" }), "openai-responses");
	assert.equal(apiFromCatalog({ id: "kimi-k3" }), undefined);
});

test("deriveThinking returns undefined for non-reasoning and for reasoning_effort models", () => {
	// Non-reasoning model → undefined.
	assert.equal(deriveThinking(row("chat-basic")), undefined, "non-reasoning → undefined");
	// Reasoning model that lists reasoning_effort → undefined (pi default ladder).
	assert.equal(deriveThinking(row("gpt-5.5")), undefined, "reasoning_effort → undefined");
	assert.equal(deriveThinking(row("gpt-5.3-codex")), undefined, "reasoning_effort → undefined");
	// mapped entries therefore carry no thinkingLevelMap
	const { byId } = mapped();
	assert.equal("thinkingLevelMap" in byId.get("gpt-5.5"), false);
});

test("toPiModel maps a single row with correct name fallback and reasoning flag", () => {
	const m = toPiModel(row("chat-basic"));
	assert.equal(m.id, "chat-basic");
	assert.equal(m.name, "Chat Basic");
	assert.equal(m.reasoning, false);
	// display_name absent → name falls back to id
	const legacyNoName = toPiModel({ id: "x", pricing: { input: 1 } });
	assert.equal(legacyNoName.name, "x");
});

test("_OVERRIDES contains the two documented keys", () => {
	assert.deepEqual(
		Object.keys(_OVERRIDES).sort(),
		["claude-opus-5", "gpt-5.3-codex", "kimi-for-coding"],
	);
	assert.equal(_OVERRIDES["gpt-5.3-codex"].api, "openai-responses");
	assert.equal(_OVERRIDES["kimi-for-coding"].name, "Kimi K2.6 Coding");
});
