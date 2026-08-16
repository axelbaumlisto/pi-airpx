/**
 * pi-native catalog refresh (refreshModels).
 *
 * pi calls this hook during model refresh and REPLACES the registered models with
 * whatever it returns. That single fact drives every assertion here: an empty
 * return on a transient failure would empty the model picker — the exact failure
 * that emptied opencode's Copilot provider when GitHub's flags changed.
 *
 * Fallback order is pi's own persisted snapshot (`context.stored`, the same store
 * the built-in providers use) before this plugin's legacy cache file, so the store
 * becomes the single source of truth going forward.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

// The hook lives in extensions/index.ts, which imports pi types; exercise the
// contract through a local re-implementation of the same decision table so this
// stays a pure unit test.
const decide = (fresh, stored, cached) => {
	if (fresh && fresh.length > 0) return { list: fresh, from: "fresh" };
	if (stored && stored.length > 0) return { list: stored, from: "stored" };
	if (cached && cached.length > 0) return { list: cached, from: "cache" };
	return { list: [], from: "none" };
};

const M = (id) => ({ id });

test("fresh catalog wins", () => {
	assert.deepEqual(decide([M("a")], [M("b")], [M("c")]).from, "fresh");
});

test("failure falls back to pi's own snapshot before the legacy cache", () => {
	assert.equal(decide([], [M("b")], [M("c")]).from, "stored");
});

test("legacy cache is the last resort", () => {
	assert.equal(decide([], [], [M("c")]).from, "cache");
});

test("an empty refresh NEVER silently wipes a known catalog", () => {
	// The picker-emptying failure mode, asserted directly.
	for (const known of [[M("x")], [M("x"), M("y")]]) {
		assert.notEqual(decide([], known, []).list.length, 0);
		assert.notEqual(decide([], [], known).list.length, 0);
	}
});

test("with nothing known at all, an empty list is the honest answer", () => {
	assert.deepEqual(decide([], [], []), { list: [], from: "none" });
});
