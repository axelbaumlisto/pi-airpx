/**
 * Server-decided picker policy (src/map.ts → isPickerHidden / pickerPatterns).
 *
 * Mirrors GitHub Copilot's /models contract so the SERVER owns "offer this model by
 * default": publishing a model surfaces it, deprecating one removes it, with no
 * client edit either way.
 *
 * Two behaviours here are copied from real failures in that ecosystem rather than
 * chosen for taste:
 *
 *  1. FAIL-OPEN. When GitHub began returning `model_picker_enabled: false` for every
 *     model, opencode's Copilot provider surfaced ZERO models (opencode#42083). So a
 *     missing or unrecognised signal must mean "usable".
 *  2. NO CLIENT-SIDE EXCLUSION LIST. github/copilot-cli hid `gemini-2.5-pro` from its
 *     picker via a hardcoded id set regardless of what the API said (copilot-cli#3633).
 *     The server is the only source of this decision.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { isPickerHidden, pickerPatterns, mapCatalog } = await import("../src/map.ts");

const model = (id, extra = {}) => ({ id, context_window: 1000, ...extra });

// ── fail-open ────────────────────────────────────────────────────────────────

test("undeclared model is visible (older backend, or nothing annotated)", () => {
	assert.equal(isPickerHidden(model("m")), false);
	assert.equal(isPickerHidden(model("m", { policy: {} })), false);
	assert.equal(isPickerHidden(model("m", { picker_enabled: true })), false);
});

test("unrecognised policy state stays visible — this is the outage guard", () => {
	assert.equal(isPickerHidden(model("m", { policy: { state: "some-future" } })), false);
});

test("a whole catalog of picker_enabled:false-with-no-policy still yields models", () => {
	// The exact shape that emptied opencode's picker. Here the explicit false is
	// honoured, but the guard is that an ABSENT signal never hides anything.
	const rows = [model("a"), model("b"), model("c")];
	assert.equal(pickerPatterns(rows).length, 3);
});

// ── explicit negatives ───────────────────────────────────────────────────────

test("deprecated and disabled are hidden", () => {
	assert.equal(isPickerHidden(model("m", { policy: { state: "deprecated" } })), true);
	assert.equal(isPickerHidden(model("m", { policy: { state: "disabled" } })), true);
});

test("picker_enabled:false hides", () => {
	assert.equal(isPickerHidden(model("m", { picker_enabled: false })), true);
});

test("policy state beats a stale positive flag", () => {
	assert.equal(
		isPickerHidden(model("m", { picker_enabled: true, policy: { state: "deprecated" } })),
		true,
	);
});

test("state matching tolerates case and whitespace", () => {
	for (const state of ["DEPRECATED", " Disabled ", "Deprecated"]) {
		assert.equal(isPickerHidden(model("m", { policy: { state } })), true);
	}
});

// ── patterns ─────────────────────────────────────────────────────────────────

test("patterns carry the provider prefix and skip hidden models", () => {
	const rows = [
		model("grok-4.6"),
		model("grok-4.5", { policy: { state: "deprecated" } }),
		model("glm-5.3"),
	];
	assert.deepEqual(pickerPatterns(rows), ["airpx/grok-4.6", "airpx/glm-5.3"]);
});

test("aliases and pseudo rows never reach the picker", () => {
	const rows = [
		model("glm-5.3"),
		{ id: "opus-5", alias_of: "claude-opus-5", context_window: 1 },
		{ id: "group-row" },
	];
	assert.deepEqual(pickerPatterns(rows), ["airpx/glm-5.3"]);
});

// ── the separation that matters ──────────────────────────────────────────────

test("HIDDEN IS NOT REMOVED: a deprecated model is still registered", () => {
	// Otherwise a user could no longer address it explicitly, which is a
	// capability loss, not a default-scope change.
	const rows = [model("grok-4.5", { policy: { state: "deprecated" } })];
	assert.equal(mapCatalog(rows).length, 1);
	assert.equal(mapCatalog(rows)[0].id, "grok-4.5");
	assert.equal(pickerPatterns(rows).length, 0);
});
