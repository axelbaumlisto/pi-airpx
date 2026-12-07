import assert from "node:assert/strict";
import { test } from "node:test";

const {
	SMALL_CONTEXT_THRESHOLD,
	extractCurrentSegmentFileOps,
	resetAccumulatedFileOps,
	shouldResetCompactionFileOps,
	stripCompactionFileLists,
} = await import("../src/compaction.ts");

function assistantToolCall(name, path) {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: "c1", name, arguments: { path } }],
	};
}

function makePreparation(overrides = {}) {
	return {
		messagesToSummarize: [
			assistantToolCall("read", "src/current-read.ts"),
			assistantToolCall("edit", "src/current-edit.ts"),
		],
		turnPrefixMessages: [assistantToolCall("write", "src/split-turn.ts")],
		isSplitTurn: false,
		fileOps: {
			read: new Set(["old/1.ts", "old/2.ts", "src/current-read.ts"]),
			written: new Set(["old/w.ts"]),
			edited: new Set(["old/e.ts", "src/current-edit.ts"]),
		},
		previousSummary: [
			"## Goal",
			"ship feature",
			"",
			"<read-files>",
			"old/1.ts",
			"old/2.ts",
			"</read-files>",
			"",
			"<modified-files>",
			"old/w.ts",
			"old/e.ts",
			"</modified-files>",
		].join("\n"),
		...overrides,
	};
}

test("threshold applies strictly below 400k context window", () => {
	assert.equal(SMALL_CONTEXT_THRESHOLD, 400_000);
	assert.equal(shouldResetCompactionFileOps(200_000), true);
	assert.equal(shouldResetCompactionFileOps(262_144), true);
	assert.equal(shouldResetCompactionFileOps(399_999), true);
	assert.equal(shouldResetCompactionFileOps(400_000), false);
	assert.equal(shouldResetCompactionFileOps(1_000_000), false);
	assert.equal(shouldResetCompactionFileOps(0), false);
	assert.equal(shouldResetCompactionFileOps(undefined), false);
});

test("small-context model resets fileOps to current segment and strips previousSummary file lists", () => {
	const prep = makePreparation();
	const changed = resetAccumulatedFileOps(prep, 200_000);

	assert.equal(changed, true);
	assert.deepEqual([...prep.fileOps.read], ["src/current-read.ts"]);
	assert.deepEqual([...prep.fileOps.edited], ["src/current-edit.ts"]);
	assert.deepEqual([...prep.fileOps.written], []);
	assert.equal(prep.previousSummary, "## Goal\nship feature");
});

test("split-turn compaction keeps turnPrefixMessages file ops too", () => {
	const prep = makePreparation({ isSplitTurn: true });
	resetAccumulatedFileOps(prep, 200_000);

	assert.deepEqual([...prep.fileOps.read], ["src/current-read.ts"]);
	assert.deepEqual([...prep.fileOps.edited], ["src/current-edit.ts"]);
	assert.deepEqual([...prep.fileOps.written], ["src/split-turn.ts"]);
});

test("codemode nestedCalls on toolResult are preserved", () => {
	const ops = extractCurrentSegmentFileOps(
		[
			{
				role: "toolResult",
				nestedCalls: {
					calls: [
						{ name: "read", arguments: { path: "src/from-codemode.ts" } },
						{ name: "write", arguments: { path: "src/out.ts" } },
					],
				},
			},
		],
		[],
		false,
	);
	assert.deepEqual([...ops.read], ["src/from-codemode.ts"]);
	assert.deepEqual([...ops.written], ["src/out.ts"]);
});

test("models with >= 400k context keep accumulated fileOps untouched", () => {
	const prep = makePreparation();
	const beforeSummary = prep.previousSummary;
	const changed = resetAccumulatedFileOps(prep, 400_000);

	assert.equal(changed, false);
	assert.equal(prep.fileOps.read.has("old/1.ts"), true);
	assert.equal(prep.fileOps.edited.has("old/e.ts"), true);
	assert.equal(prep.previousSummary, beforeSummary);
});

test("stripCompactionFileLists leaves prose intact and is idempotent", () => {
	const s = "## Goal\nkeep\n\n<read-files>\na\n</read-files>\n\n<modified-files>\nb\n</modified-files>";
	const once = stripCompactionFileLists(s);
	assert.equal(once, "## Goal\nkeep");
	assert.equal(stripCompactionFileLists(once), once);
});

test("stripCompactionFileLists leaves unclosed blocks untouched", () => {
	const truncated = "## Goal\nkeep\n\n<read-files>\na\nb";
	assert.equal(stripCompactionFileLists(truncated), truncated);
});
