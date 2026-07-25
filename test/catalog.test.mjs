/**
 * Unit tests for the catalog/credential policy (src/catalog.ts).
 *
 * These cover the parts that used to be "validated live only": the cache
 * contract, auth-error handling, and credential precedence. I/O is injected, so
 * these stay offline and deterministic — no network, no real filesystem.
 *
 * Run: node --experimental-strip-types --test
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { KeyRejectedError, resolveCatalog, resolveKey, parseCachedModels } =
	await import("../src/catalog.ts");

const MODEL = (id) => ({ id, name: id, reasoning: false, input: ["text"], contextWindow: 1, maxTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });

/** Build injectable deps with an in-memory cache and a scripted fetch. */
function deps({ fetchModels, cache = null }) {
	const state = { cache, writes: 0, logs: [] };
	return {
		state,
		deps: {
			fetchModels,
			readCache: () => state.cache,
			writeCache: (models) => {
				state.writes += 1;
				state.cache = models;
			},
			log: (msg) => state.logs.push(msg),
		},
	};
}

// ── cache contract ───────────────────────────────────────────────────────────

test("success REPLACES the cache and registers exactly the fresh list", async () => {
	const { state, deps: d } = deps({
		cache: [MODEL("stale-a"), MODEL("stale-b")],
		fetchModels: async () => [MODEL("fresh-only")],
	});
	const res = await resolveCatalog(d);
	assert.equal(res.source, "fresh");
	assert.deepEqual(res.models.map((m) => m.id), ["fresh-only"]);
	assert.deepEqual(state.cache.map((m) => m.id), ["fresh-only"], "cache replaced, not merged");
	assert.equal(state.writes, 1);
});

test("upstream removal disappears instead of lingering from cache", async () => {
	const { state, deps: d } = deps({
		cache: [MODEL("keep"), MODEL("removed-upstream")],
		fetchModels: async () => [MODEL("keep")],
	});
	const res = await resolveCatalog(d);
	assert.deepEqual(res.models.map((m) => m.id), ["keep"]);
	assert.equal(state.cache.some((m) => m.id === "removed-upstream"), false);
});

test("an empty successful catalog still replaces the cache", async () => {
	const { state, deps: d } = deps({ cache: [MODEL("old")], fetchModels: async () => [] });
	const res = await resolveCatalog(d);
	assert.equal(res.source, "fresh");
	assert.deepEqual(res.models, []);
	assert.deepEqual(state.cache, [], "an intentional empty catalog is authoritative");
});

test("fetch failure falls back to the last-good cache and never writes", async () => {
	const { state, deps: d } = deps({
		cache: [MODEL("last-good")],
		fetchModels: async () => {
			throw new Error("network down");
		},
	});
	const res = await resolveCatalog(d);
	assert.equal(res.source, "cache");
	assert.deepEqual(res.models.map((m) => m.id), ["last-good"]);
	assert.equal(state.writes, 0, "a failed fetch must not clobber the cache");
	assert.match(state.logs.join(" "), /cached catalog/i);
});

test("fetch failure with no cache resolves to an empty list, not a throw", async () => {
	const { state, deps: d } = deps({
		cache: null,
		fetchModels: async () => {
			throw new Error("boom");
		},
	});
	const res = await resolveCatalog(d);
	assert.equal(res.source, "empty");
	assert.deepEqual(res.models, []);
	assert.equal(state.writes, 0);
	assert.match(state.logs.join(" "), /boom/, "root cause must be surfaced to the user");
});

test("a rejected key degrades to cache and is reported distinctly", async () => {
	const { deps: d, state } = deps({
		cache: [MODEL("last-good")],
		fetchModels: async () => {
			throw new KeyRejectedError("key rejected (HTTP 401)");
		},
	});
	const res = await resolveCatalog(d);
	assert.equal(res.source, "cache");
	assert.deepEqual(res.models.map((m) => m.id), ["last-good"]);
	assert.match(state.logs.join(" "), /key rejected/i);
	assert.equal(state.writes, 0);
});

test("resolveCatalog never throws, even when the cache reader throws", async () => {
	const res = await resolveCatalog({
		fetchModels: async () => {
			throw new Error("fetch failed");
		},
		readCache: () => {
			throw new Error("unreadable cache");
		},
		writeCache: () => {},
		log: () => {},
	});
	assert.equal(res.source, "empty");
	assert.deepEqual(res.models, []);
});

test("resolveCatalog never throws when the cache writer throws", async () => {
	const res = await resolveCatalog({
		fetchModels: async () => [MODEL("fresh")],
		readCache: () => null,
		writeCache: () => {
			throw new Error("disk full");
		},
		log: () => {},
	});
	assert.equal(res.source, "fresh", "a best-effort cache write must not lose the fresh list");
	assert.deepEqual(res.models.map((m) => m.id), ["fresh"]);
});

// ── cache parsing ────────────────────────────────────────────────────────────

test("parseCachedModels accepts a valid snapshot and rejects junk", () => {
	assert.deepEqual(parseCachedModels('{"models":[{"id":"a"}]}'), [{ id: "a" }]);
	for (const bad of ["", "not json", "{}", '{"models":null}', '{"models":{}}', "[]"]) {
		assert.deepEqual(parseCachedModels(bad), [], `junk cache must degrade to []: ${bad}`);
	}
});

// ── credential precedence ────────────────────────────────────────────────────

test("resolveKey prefers the auth file over the environment", () => {
	const auth = JSON.stringify({ airpx: { type: "api_key", key: "sk-proxy-file" } });
	assert.equal(resolveKey(auth, { AIRPX_API_KEY: "sk-proxy-env" }), "sk-proxy-file");
});

test("resolveKey accepts an oauth entry via access", () => {
	const auth = JSON.stringify({ airpx: { type: "oauth", access: "sk-proxy-oauth" } });
	assert.equal(resolveKey(auth, {}), "sk-proxy-oauth");
});

test("resolveKey falls back to the environment and then to undefined", () => {
	assert.equal(resolveKey(undefined, { AIRPX_API_KEY: "sk-proxy-env" }), "sk-proxy-env");
	assert.equal(resolveKey("{}", {}), undefined);
	assert.equal(resolveKey("not json", {}), undefined, "a corrupt auth file must not throw");
	assert.equal(resolveKey(JSON.stringify({ airpx: {} }), {}), undefined);
	assert.equal(resolveKey(JSON.stringify({ other: { key: "x" } }), {}), undefined);
});

test("resolveKey ignores blank credentials", () => {
	assert.equal(resolveKey(JSON.stringify({ airpx: { key: "" } }), { AIRPX_API_KEY: "sk-env" }), "sk-env");
	assert.equal(resolveKey(JSON.stringify({ airpx: { key: "   " } }), {}), undefined);
});
