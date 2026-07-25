/**
 * Unit tests for the pure catalog mapper (src/map.ts).
 *
 * These are plain, offline unit tests against a frozen fixture — NOT a
 * cross-language parity test and NOT a network test. The fixture uses
 * UNDISCOUNTED `pricing` only (no live `effective_pricing`) so it never rots.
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
const {
	API_OVERRIDES,
	DISPLAY_NAME_OVERRIDES,
	ID_OVERRIDES,
	apiFromCatalog,
	isAlias,
	isPseudoRow,
	mapCatalog,
	toPiModel,
} = await import("../src/map.ts");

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

// ── row filtering ────────────────────────────────────────────────────────────

test("mapCatalog excludes alias and pseudo rows but keeps real models", () => {
	const { byId } = mapped();
	assert.equal(byId.has("claude-opus-4.6"), false, "alias row must be excluded");
	assert.equal(byId.has("anthropic"), false, "pseudo provider-group row must be excluded");
	for (const id of ["opus-5", "gpt-5.5", "kimi-for-coding", "gpt-5.3-codex", "chat-basic", "airpx-embed-free"]) {
		assert.ok(byId.has(id), `expected real model ${id} to be mapped`);
	}
});

test("profile rows are excluded by alias_of, not by an id-shape guess", () => {
	// Regression: profile rows like opus-5(400k) always carry alias_of, so
	// isAlias() alone must exclude them. A parenthesis-shape regex was redundant
	// and would also have dropped legitimate ids such as qwen(instruct).
	const profile = row("opus-5(400k)");
	assert.equal(profile.alias_of, "claude-opus-5", "fixture must mirror prod: profile rows have alias_of");
	assert.ok(profile.pricing, "fixture profile row is fully populated like prod");
	assert.equal(isAlias(profile), true, "alias_of is the exclusion signal");
	assert.equal(isPseudoRow(profile), false, "profile rows are NOT pseudo rows");

	const { byId } = mapped();
	assert.equal(byId.has("opus-5(400k)"), false, "profile alias must not reach pi");

	// A parenthesised id that is NOT an alias must survive.
	const kept = mapCatalog([
		{ id: "qwen3-72b(instruct)", pricing: { input: 1 }, supported_parameters: ["messages"] },
	]);
	assert.deepEqual(kept.map((m) => m.id), ["qwen3-72b(instruct)"], "non-alias parens must be kept");
});

test("alias/pseudo detection is not context-window based", () => {
	assert.equal(isAlias(row("claude-opus-4.6")), true, "alias row → isAlias true");
	assert.equal(isPseudoRow(row("anthropic")), true, "provider-group row → isPseudoRow true");

	// The legacy ctx:0 row must NOT be treated as pseudo, proving detection is
	// not ctx-based. It has pricing so it is a real model.
	const legacy = row("legacy-model");
	assert.equal(legacy.context_window, 0);
	assert.equal(isPseudoRow(legacy), false, "ctx:0 real model must not be pseudo");
	const { byId } = mapped();
	assert.ok(byId.has("legacy-model"), "legacy ctx:0 row must be INCLUDED");
});

test("mapCatalog skips malformed rows", () => {
	const out = mapCatalog([
		null,
		{},
		{ id: "" },
		{ id: "ok", pricing: { input: 1 }, supported_parameters: ["messages"] },
	]);
	assert.deepEqual(out.map((m) => m.id), ["ok"]);
});

// ── field mapping ────────────────────────────────────────────────────────────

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

	assert.deepEqual(byId.get("gpt-5.5").cost, {
		input: 1.25,
		output: 10,
		cacheRead: 0.125,
		cacheWrite: 1.5,
	});

	// cache_read/cache_write mapped to cacheRead/cacheWrite.
	assert.deepEqual(byId.get("chat-basic").cost, {
		input: 0.3,
		output: 0.9,
		cacheRead: 0.03,
		cacheWrite: 0.4,
	});

	// no cache fields → default to 0.
	assert.deepEqual(byId.get("kimi-for-coding").cost, {
		input: 0.6,
		output: 2.5,
		cacheRead: 0,
		cacheWrite: 0,
	});

	// only cache_read present → cacheWrite defaults to 0.
	assert.deepEqual(byId.get("gpt-5.3-codex").cost, {
		input: 2,
		output: 8,
		cacheRead: 0.5,
		cacheWrite: 0,
	});
});

test("effective_pricing (discounted) wins over list pricing", () => {
	const m = toPiModel({
		id: "x",
		pricing: { input: 10, output: 20 },
		effective_pricing: { input: 6, output: 12 },
	});
	assert.equal(m.cost.input, 6, "discounted price must win");
	assert.equal(m.cost.output, 12);
});

test("toPiModel maps a single row with correct name fallback and reasoning flag", () => {
	const m = toPiModel(row("chat-basic"));
	assert.equal(m.id, "chat-basic");
	assert.equal(m.name, "Chat Basic");
	assert.equal(m.reasoning, false);
	// display_name absent → name falls back to id
	assert.equal(toPiModel({ id: "x", pricing: { input: 1 } }).name, "x");
});

test("mapper emits no thinkingLevelMap (pi uses its default ladder)", () => {
	const { list } = mapped();
	for (const m of list) {
		assert.equal("thinkingLevelMap" in m, false, `${m.id} must not carry an invented ladder`);
	}
});

// ── API surface selection ────────────────────────────────────────────────────

test("apiFromCatalog honors explicit proxy hints", () => {
	assert.equal(apiFromCatalog({ id: "gpt-5.6-sol", recommended_api: "openai-responses" }), "openai-responses");
	assert.equal(apiFromCatalog({ id: "m", api_format: "openai-codex-responses" }), "openai-responses");
	assert.equal(apiFromCatalog({ id: "gpt-5.6-sol", api_format: "openai-completions" }), undefined);
	assert.equal(apiFromCatalog({ id: "m", recommended_api: "chat-completions" }), undefined);
	assert.equal(apiFromCatalog({ id: "kimi-k3" }), undefined, "no hint → provider default");
});

test("recommended_api wins over api_format", () => {
	assert.equal(
		apiFromCatalog({ id: "m", recommended_api: "openai-responses", api_format: "openai-completions" }),
		"openai-responses",
	);
});

test("unhinted models use the provider default, including gpt-5 ids", () => {
	// The proxy now ships recommended_api for every GPT-5.x row, so the plugin
	// must NOT carry a hardcoded model-name policy of its own.
	assert.equal(apiFromCatalog({ id: "gpt-5.5" }), undefined, "no client-side model-name policy");
	assert.equal(apiFromCatalog({ id: "gpt-5" }), undefined);
});

// ── overrides ────────────────────────────────────────────────────────────────

test("override tables are split by intent and stay minimal", () => {
	// SRP: identity, API surface, and cosmetics are three different decisions.
	assert.deepEqual(Object.keys(ID_OVERRIDES), ["claude-opus-5"]);
	assert.deepEqual(ID_OVERRIDES, { "claude-opus-5": "opus-5" });
	assert.deepEqual(DISPLAY_NAME_OVERRIDES, {
		"claude-opus-5": "Claude Opus 5",
		"kimi-for-coding": "Kimi K2.6 Coding",
	});
	assert.deepEqual(API_OVERRIDES, {}, "server hints replaced every API override");
});

test("overrides are applied to the mapped entry", () => {
	const { byId } = mapped();
	assert.equal(byId.has("claude-opus-5"), false, "canonical id is renamed");
	assert.equal(byId.get("opus-5").name, "Claude Opus 5", "renamed row keeps a clean display name");
	assert.equal(byId.get("kimi-for-coding").name, "Kimi K2.6 Coding", "display-name override");
	// The renamed row keeps its real capabilities.
	assert.equal(byId.get("opus-5").contextWindow, 1000000);
	assert.equal(byId.get("opus-5").reasoning, true);
});

test("server hints drive the API surface end to end", () => {
	const [m] = mapCatalog([
		{
			id: "some-future-model",
			recommended_api: "openai-responses",
			pricing: { input: 1 },
			supported_parameters: ["messages"],
		},
	]);
	assert.equal(m.api, "openai-responses");
});

// ── catalog update semantics ─────────────────────────────────────────────────

test("mapCatalog is a pure replace, so upstream removals disappear", () => {
	const real = (id) => ({ id, pricing: { input: 1 }, supported_parameters: ["messages"] });
	assert.deepEqual(mapCatalog([real("a"), real("b")]).map((m) => m.id), ["a", "b"]);
	assert.deepEqual(mapCatalog([real("a")]).map((m) => m.id), ["a"], "removed model must not linger");
	assert.deepEqual(mapCatalog([]).map((m) => m.id), [], "empty catalog maps to empty list");
});
