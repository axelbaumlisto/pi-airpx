/**
 * Per-model thinking ladder (src/map.ts → toThinkingLevelMap).
 *
 * Background: this plugin used to emit NO thinkingLevelMap at all, on the grounds
 * that "inventing levels the upstream does not advertise would silently send
 * unsupported effort values" (the old comment at src/map.ts:51). That was correct,
 * but it also meant a model like grok-4.6 — which really does expose an `xhigh`
 * tier — could never surface it in pi's picker.
 *
 * The proxy now declares the ladder per model, so declared levels are no longer
 * invented. These tests pin the two directions that matter:
 *   1. a DECLARED ladder is surfaced (the feature), and
 *   2. everything else keeps emitting nothing (the compatibility guarantee).
 *
 * The stakes are real, not theoretical: probing grok-4.6 live showed
 * minimal/low/medium/high/xhigh all return 200 while `max` returns
 * 400 "Invalid reasoning effort".
 *
 * Run: npm test
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { toPiModel, toThinkingLevelMap, PI_THINKING_LEVELS } = await import(
	"../src/map.ts"
);

const GROK46 = {
	id: "grok-4.6",
	reasoning: true,
	context_window: 500000,
	max_output_tokens: 16384,
	reasoning_levels: ["minimal", "low", "medium", "high", "xhigh"],
	reasoning_levels_declared: true,
};

// ── the feature ──────────────────────────────────────────────────────────────

test("declared ladder surfaces xhigh and hides the level the model rejects", () => {
	const map = toThinkingLevelMap(GROK46);
	assert.equal(map.xhigh, "xhigh", "xhigh must be selectable");
	// grok-4.6 answers 400 'Invalid reasoning effort' for max — it must be hidden,
	// which in pi's tristate means an explicit null, not an omission.
	assert.equal(map.max, null, "max must be explicitly unsupported");
	assert.equal(map.high, "high");
	assert.equal(map.minimal, "minimal");
});

test("map is tristate and covers every pi level exactly once", () => {
	const map = toThinkingLevelMap(GROK46);
	assert.deepEqual(Object.keys(map).sort(), [...PI_THINKING_LEVELS].sort());
	for (const [k, v] of Object.entries(map)) {
		assert.ok(v === null || v === k, `${k} must be its own value or null`);
	}
});

test("'off' is never a key — pi treats it as always implicit", () => {
	assert.ok(!("off" in toThinkingLevelMap(GROK46)));
});

test("toPiModel attaches the map for a declared model", () => {
	const m = toPiModel(GROK46);
	assert.equal(m.thinkingLevelMap.xhigh, "xhigh");
	assert.equal(m.thinkingLevelMap.max, null);
});

// ── the compatibility guarantee ──────────────────────────────────────────────

test("undeclared model emits NO map (the ~169 un-annotated models)", () => {
	const m = {
		id: "m",
		reasoning: true,
		reasoning_levels: ["low", "medium", "high"],
		reasoning_levels_declared: false,
	};
	assert.equal(toThinkingLevelMap(m), undefined);
	assert.equal(toPiModel(m).thinkingLevelMap, undefined);
});

test("older backend (fields absent) emits NO map", () => {
	const m = { id: "m", reasoning: true, context_window: 1000 };
	assert.equal(toThinkingLevelMap(m), undefined);
	assert.equal(toPiModel(m).thinkingLevelMap, undefined);
});

test("non-reasoning model never gets a map even if levels leak in", () => {
	const m = {
		id: "m",
		reasoning: false,
		reasoning_levels: ["high", "xhigh"],
		reasoning_levels_declared: true,
	};
	assert.equal(toThinkingLevelMap(m), undefined);
});

test("a ladder identical to pi's default is not emitted", () => {
	// Redundant maps are noise that can only drift out of sync.
	const m = {
		id: "m",
		reasoning: true,
		reasoning_levels: ["minimal", "low", "medium", "high"],
		reasoning_levels_declared: true,
	};
	assert.equal(toThinkingLevelMap(m), undefined);
});

test("declared-but-empty degrades to no map rather than hiding every level", () => {
	// Emitting all-null would leave a reasoning model with no usable level at all.
	for (const levels of [[], undefined]) {
		const m = {
			id: "m",
			reasoning: true,
			reasoning_levels: levels,
			reasoning_levels_declared: true,
		};
		assert.equal(toThinkingLevelMap(m), undefined);
	}
});

// ── robustness ───────────────────────────────────────────────────────────────

test("a narrowed ladder hides the standard levels it omits", () => {
	const m = {
		id: "m",
		reasoning: true,
		reasoning_levels: ["high", "max"],
		reasoning_levels_declared: true,
	};
	const map = toThinkingLevelMap(m);
	assert.equal(map.high, "high");
	assert.equal(map.max, "max");
	assert.equal(map.low, null);
	assert.equal(map.minimal, null);
	assert.equal(map.xhigh, null, "a hole between high and max is allowed");
});

test("casing and whitespace from the server are tolerated", () => {
	const m = {
		id: "m",
		reasoning: true,
		reasoning_levels: [" XHigh ", "HIGH"],
		reasoning_levels_declared: true,
	};
	const map = toThinkingLevelMap(m);
	assert.equal(map.xhigh, "xhigh");
	assert.equal(map.high, "high");
});

test("unknown level names cannot reach pi as selectable", () => {
	const m = {
		id: "m",
		reasoning: true,
		reasoning_levels: ["high", "xhigh", "ultra", "bogus"],
		reasoning_levels_declared: true,
	};
	const map = toThinkingLevelMap(m);
	assert.ok(!("ultra" in map));
	assert.ok(!("bogus" in map));
	assert.deepEqual(Object.keys(map).sort(), [...PI_THINKING_LEVELS].sort());
});
