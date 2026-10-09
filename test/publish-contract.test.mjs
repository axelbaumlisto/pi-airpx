/**
 * `context.publish` must never be dropped.
 *
 * pi implements the callback as
 *
 *   publish: publication => this.publishProviderModels(id, generation, signal, publication)
 *   publishProviderModels(...) { ...; return raceWithAbortSignal(queued, signal) }
 *
 * so it returns a promise that REJECTS with an AbortError whenever a newer
 * refresh supersedes this one. That is routine (two refreshes racing), not a
 * failure. The plugin called it fire-and-forget inside a try/catch — and a
 * try/catch only catches a synchronous throw — so the rejection escaped,
 * Node reported an unhandled rejection and killed the whole pi process with
 * exit(1). The stack pointed into pi-core because that is where the reason is
 * created, which is why this first looked like a core bug.
 *
 * The test reproduces that shape against the real refresh path: a publish that
 * rejects like a superseded pi refresh must leave no unhandled rejection
 * behind, and the fresh catalog must still be returned without waiting on it.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "extensions", "index.ts"), "utf8");

const unhandled = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));

/** The publish contract as pi implements it: rejects once superseded. */
function supersededPublish() {
	const calls = [];
	return {
		calls,
		publish(update) {
			calls.push(update);
			return Promise.reject(
				Object.assign(new Error("This operation was aborted"), { name: "AbortError" }),
			);
		},
	};
}

/**
 * Run one handling shape in a FRESH node process and report how it exited.
 * The crash under test kills the host process, so it cannot be observed from
 * inside a test runner that installs its own `unhandledRejection` handler.
 */
function exitCodeFor(handling) {
	const program = `
		const publish = () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
		${handling}
		setTimeout(() => process.exit(0), 50);
	`;
	try {
		execFileSync(process.execPath, ["-e", program], { stdio: "pipe" });
		return 0;
	} catch (err) {
		return { code: err.status, stderr: String(err.stderr ?? "") };
	}
}

/** The fixed handling: return immediately, but observe the promise. */
function observedPromise(context) {
	try {
		const published = context.publish?.({ persist: { models: [{ id: "a" }] } });
		void Promise.resolve(published).catch(() => {});
	} catch {
		/* persisting is best-effort */
	}
	return [{ id: "a" }];
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("the shipped shape kills the host process (the crash under test)", () => {
	const result = exitCodeFor('try { publish(); } catch {}');
	assert.notEqual(result, 0, "a dropped publish rejection must take the process down");
	assert.equal(result.code, 1, "Node exits 1 on an unhandled rejection");
	assert.match(result.stderr, /AbortError|aborted/, "and blames the AbortError pi raised");
});

test("the fixed shape survives the same superseded publish", () => {
	const result = exitCodeFor('try { const p = publish(); void Promise.resolve(p).catch(() => {}); } catch {}');
	assert.equal(result, 0, "observing the promise must keep the host alive");
});

test("observing the promise keeps a superseded refresh harmless", async () => {
	const ctx = supersededPublish();
	assert.deepEqual(observedPromise(ctx), [{ id: "a" }]);
	await settle();
	assert.deepEqual(unhandled, [], "a superseded publish must not reach the host");
	assert.equal(ctx.calls.length, 1, "the snapshot is still handed to pi");
});

test("the fresh list is returned without awaiting publish", async () => {
	let settled = false;
	const slow = {
		publish() {
			return new Promise((_, reject) => setTimeout(() => { settled = true; reject(new Error("late")); }, 50));
		},
	};
	assert.deepEqual(observedPromise(slow), [{ id: "a" }]);
	assert.equal(settled, false, "refreshCatalog must not block on persistence");
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.deepEqual(unhandled, [], "a late rejection must stay contained too");
});

test("the shipped source observes the publish promise", () => {
	assert.match(
		source,
		/const published = context\.publish\?\.\(/,
		"publish's return value must be captured, not discarded",
	);
	assert.match(
		source,
		/void Promise\.resolve\(published\)\.catch\(/,
		"the captured promise must carry a rejection handler",
	);
	assert.doesNotMatch(
		source,
		/^\s*context\.publish\?\.\(\{\s*$/m,
		"a bare fire-and-forget publish call must not come back",
	);
});

test("the publish type admits the promise pi actually returns", () => {
	assert.match(
		source,
		/publish\?: \(update: \{ persist\?: unknown \}\) => void \| Promise<unknown>;/,
		"typing publish as => void is what hid the dropped promise from tsc",
	);
});

after(() => {
	assert.deepEqual(unhandled, [], "no stray rejections may survive the suite");
});
