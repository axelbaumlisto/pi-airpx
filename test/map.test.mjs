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
	for (const id of ["claude-opus-5", "gpt-5.5", "kimi-for-coding", "gpt-5.3-codex", "chat-basic", "airpx-embed-free"]) {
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

test("pseudo detection is data-driven, not a hardcoded provider-name list", () => {
	assert.equal(isAlias(row("claude-opus-4.6")), true, "alias row → isAlias true");

	// Group rows mirror prod: they DO carry supported_parameters, so the old
	// "no pricing AND no params" fallback never fired and the hardcoded name list
	// did all the work. Detection must come from the absent metadata instead.
	const group = row("anthropic");
	assert.ok(group.supported_parameters.length > 0, "fixture mirrors prod: groups have params");
	assert.equal(isPseudoRow(group), true, "provider-group row → isPseudoRow true");

	// Regression: `github_copilot` is a LIVE group that the removed hardcoded
	// _PROVIDER_GROUPS set did not list, so it leaked into pi as a model.
	const missed = row("github_copilot");
	assert.equal(isPseudoRow(missed), true, "group absent from the old hardcoded list");
	const { byId } = mapped();
	assert.equal(byId.has("github_copilot"), false, "unlisted group must not reach pi");

	// ctx:0 alone must never mark a row pseudo: a priced+labelled legacy model
	// survives, which is what keeps the 5-signal predicate safe.
	const legacy = row("legacy-model");
	assert.equal(legacy.context_window, 0);
	assert.equal(isPseudoRow(legacy), false, "ctx:0 real model must not be pseudo");
	assert.ok(byId.has("legacy-model"), "legacy ctx:0 row must be INCLUDED");

	// Each signal on its own is enough to prove a row is a real model.
	assert.equal(isPseudoRow({ id: "a", pricing: { input: 1 } }), false, "pricing → real");
	assert.equal(isPseudoRow({ id: "a", display_name: "A" }), false, "label → real");
	assert.equal(isPseudoRow({ id: "a", providers: ["xai"] }), false, "providers → real");
	assert.equal(isPseudoRow({ id: "a", owned_by: "xai" }), false, "owner → real");
	assert.equal(isPseudoRow({ id: "a", context_window: 1000 }), false, "context → real");
	assert.equal(isPseudoRow({ id: "a", owned_by: "", providers: [] }), true, "empty metadata → group");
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

test("vision → input includes image; non-vision → text only", () => {
	const { byId } = mapped();
	assert.deepEqual(byId.get("gpt-5.5").input, ["text", "image"], "vision model");
	assert.deepEqual(byId.get("chat-basic").input, ["text"], "non-vision model");
});

// ── field mapping ────────────────────────────────────────────────────────────

test("legacy ctx:0 / max_output_tokens:0 falls back to defaults", () => {
	const { byId } = mapped();
	const legacy = byId.get("legacy-model");
	assert.equal(legacy.contextWindow, 128000, "ctx 0 → 128000 fallback");
	assert.equal(legacy.maxTokens, 16384, "max_output_tokens 0 → 16384 fallback");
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

test("the only override table left is empty", () => {
	// DRY: ids and labels come from the proxy verbatim. Client-side renaming
	// (claude-opus-5 → opus-5) duplicated an alias the server already ships, and
	// the display-name table duplicated upstream display_name values.
	assert.deepEqual(API_OVERRIDES, {}, "server hints replaced every API override");
});

test("ids and labels are the server's, matching the airpx landing page", () => {
	const { byId } = mapped();
	assert.ok(byId.has("claude-opus-5"), "canonical id is NOT renamed");
	assert.equal(byId.has("opus-5"), false, "the upstream `opus-5` alias row stays excluded");
	assert.equal(byId.get("claude-opus-5").name, "Claude Opus 5", "upstream display_name is used as-is");
	assert.equal(byId.get("claude-opus-5").contextWindow, 1000000);
	assert.equal(byId.get("claude-opus-5").reasoning, true);
	// Previously overridden to "Kimi K2.6 Coding"; the raw upstream label wins now.
	assert.equal(byId.get("kimi-for-coding").name, "Kimi (raw catalog name)");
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

test("anonymous rows (providers/owned_by redacted) still classify correctly", () => {
	// The proxy strips providers/top_provider/owned_by for non-admin callers, so
	// the DEFAULT plugin fetch never sees them. Detection must not depend on them.
	const anonGroup = {
		id: "anthropic",
		context_window: 0,
		max_output_tokens: 0,
		supported_parameters: ["messages", "tools"],
	};
	assert.equal(isPseudoRow(anonGroup), true, "redacted group row is still a group");

	const anonModel = {
		id: "grok-4.5",
		display_name: "xAI: Grok 4.5",
		context_window: 500000,
		pricing: { input: 2, output: 6 },
	};
	assert.equal(isPseudoRow(anonModel), false, "redacted real model is still a model");
	assert.deepEqual(mapCatalog([anonGroup, anonModel]).map((m) => m.id), ["grok-4.5"]);
});

// ── is_primary: the proxy owns "show each model once" ────────────────────────

test("is_primary from the server decides which row loads", () => {
	const rows = [
		{ id: "claude-opus-5", is_primary: true, display_name: "Claude Opus 5", context_window: 1000, pricing: { input: 1 } },
		{ id: "opus-5", alias_of: "claude-opus-5", is_primary: false, display_name: "Claude Opus 5", context_window: 1000, pricing: { input: 1 } },
	];
	assert.deepEqual(mapCatalog(rows).map((m) => m.id), ["claude-opus-5"]);
});

test("an ORPHAN alias still loads when the server elects it primary", () => {
	// Regression: the canonical row is filtered out of the response by the public
	// set / per-key allowlist. Dropping every alias_of row lost the model here,
	// while the airpx landing page still showed it. Trust the server's election.
	const rows = [
		{ id: "xai/grok-9", alias_of: "grok-9", is_primary: true, display_name: "Grok 9", context_window: 1000, pricing: { input: 1 } },
		{ id: "or/grok-9", alias_of: "grok-9", is_primary: false, display_name: "Grok 9", context_window: 1000, pricing: { input: 1 } },
	];
	assert.equal(isAlias(rows[0]), false, "primary orphan alias is loadable");
	assert.equal(isAlias(rows[1]), true, "non-primary sibling is not");
	assert.deepEqual(mapCatalog(rows).map((m) => m.id), ["xai/grok-9"]);
});

test("without is_primary the legacy alias_of rule still applies", () => {
	// Backend-version skew: an older proxy sends no flag at all.
	assert.equal(isAlias({ id: "opus-5", alias_of: "claude-opus-5" }), true);
	assert.equal(isAlias({ id: "claude-opus-5" }), false);
	const rows = [
		{ id: "claude-opus-5", display_name: "Claude Opus 5", context_window: 1000, pricing: { input: 1 } },
		{ id: "opus-5", alias_of: "claude-opus-5", display_name: "Claude Opus 5", context_window: 1000, pricing: { input: 1 } },
	];
	assert.deepEqual(mapCatalog(rows).map((m) => m.id), ["claude-opus-5"]);
});
