/**
 * `publishSnapshot` — the contract for pi's persistence callback.
 *
 * pi implements the callback as
 *
 *   publish: publication => this.publishProviderModels(id, generation, signal, publication)
 *   publishProviderModels(...) { ...; return raceWithAbortSignal(queued, signal) }
 *
 * so it returns a promise that REJECTS with an AbortError whenever a newer
 * refresh supersedes this one. That is routine (two refreshes racing), not a
 * failure. Up to 0.7.2 the plugin called it fire-and-forget inside a try/catch —
 * and a try/catch only catches a synchronous throw — so the rejection escaped,
 * Node reported an unhandled rejection and killed the whole pi process with
 * exit(1). The stack pointed into pi-core because that is where the reason is
 * created, which is why it first read as a core bug.
 *
 * These tests drive the real `publishSnapshot` from src/catalog.ts, plus one
 * child-process counterfactual proving the raw shape really does kill a host.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, test } from "node:test";
import { publishSnapshot } from "../src/catalog.ts";

const unhandled = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));

const abortError = () =>
	Object.assign(new Error("This operation was aborted"), { name: "AbortError" });

const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run one handling shape in a FRESH node process and report how it exited. */
function runStandalone(handling) {
	const program = `
		const publish = () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
		${handling}
		setTimeout(() => process.exit(0), 50);
	`;
	try {
		execFileSync(process.execPath, ["-e", program], { stdio: "pipe" });
		return { code: 0, stderr: "" };
	} catch (err) {
		return { code: err.status, stderr: String(err.stderr ?? "") };
	}
}

test("the pre-0.7.2 shape really does kill the host process", () => {
	const result = runStandalone("try { publish(); } catch {}");
	assert.equal(result.code, 1, "Node exits 1 on an unhandled rejection");
	assert.match(result.stderr, /AbortError|aborted/, "blamed on the AbortError pi raised");
});

test("a superseded publish never reaches the host", async () => {
	publishSnapshot(() => Promise.reject(abortError()), { persist: { models: [] } });
	await settle();
	assert.deepEqual(unhandled, []);
});

test("a synchronous throw is contained as well", async () => {
	assert.doesNotThrow(() =>
		publishSnapshot(() => {
			throw new Error("store exploded");
		}, { persist: {} }),
	);
	await settle();
	assert.deepEqual(unhandled, []);
});

test("persistence is never awaited — the caller returns immediately", async () => {
	let settled = false;
	const slow = () =>
		new Promise((_, reject) =>
			setTimeout(() => {
				settled = true;
				reject(abortError());
			}, 50),
		);
	publishSnapshot(slow, { persist: {} });
	assert.equal(settled, false, "the fresh catalog must not wait on the store");
	await settle(80);
	assert.deepEqual(unhandled, [], "a late rejection stays contained too");
});

test("the snapshot is handed to pi verbatim, once", () => {
	const seen = [];
	const update = { persist: { models: [{ id: "a" }], checkedAt: 1, etag: "W/\"x\"" } };
	publishSnapshot((u) => void seen.push(u), update);
	assert.deepEqual(seen, [update]);
});

test("a provider without a publish callback is a no-op", async () => {
	assert.doesNotThrow(() => publishSnapshot(undefined, { persist: {} }));
	await settle();
	assert.deepEqual(unhandled, []);
});

after(() => {
	assert.deepEqual(unhandled, [], "no stray rejections may survive the suite");
});
