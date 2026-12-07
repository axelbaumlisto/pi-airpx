export const SMALL_CONTEXT_THRESHOLD = 400_000;

export interface FileOperationsLike {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export interface CompactionPreparationLike {
	messagesToSummarize: readonly unknown[];
	turnPrefixMessages: readonly unknown[];
	isSplitTurn: boolean;
	fileOps: FileOperationsLike;
	previousSummary?: string;
}

export function shouldResetCompactionFileOps(contextWindow: number | undefined): boolean {
	return typeof contextWindow === "number" && contextWindow > 0 && contextWindow < SMALL_CONTEXT_THRESHOLD;
}

function addFileOp(toolName: unknown, args: unknown, target: FileOperationsLike): void {
	if (typeof args !== "object" || args === null) return;
	const path = (args as { path?: unknown }).path;
	if (typeof path !== "string" || path.length === 0) return;
	if (toolName === "read") target.read.add(path);
	else if (toolName === "write") target.written.add(path);
	else if (toolName === "edit") target.edited.add(path);
}

function extractFileOpsFromMessage(message: unknown, target: FileOperationsLike): void {
	if (typeof message !== "object" || message === null) return;
	const msg = message as {
		role?: unknown;
		content?: unknown;
		nestedCalls?: { calls?: ReadonlyArray<{ name?: unknown; arguments?: unknown }> };
	};
	if (msg.role === "toolResult") {
		for (const call of msg.nestedCalls?.calls ?? []) {
			addFileOp(call.name, call.arguments, target);
		}
		return;
	}
	if (msg.role !== "assistant" || !Array.isArray(msg.content)) return;
	for (const block of msg.content) {
		if (typeof block !== "object" || block === null) continue;
		const b = block as { type?: unknown; name?: unknown; arguments?: unknown };
		if (b.type !== "toolCall") continue;
		addFileOp(b.name, b.arguments, target);
	}
}

export function extractCurrentSegmentFileOps(
	messagesToSummarize: readonly unknown[],
	turnPrefixMessages: readonly unknown[],
	isSplitTurn: boolean,
): FileOperationsLike {
	const fileOps: FileOperationsLike = {
		read: new Set<string>(),
		written: new Set<string>(),
		edited: new Set<string>(),
	};
	for (const msg of messagesToSummarize) extractFileOpsFromMessage(msg, fileOps);
	if (isSplitTurn) {
		for (const msg of turnPrefixMessages) extractFileOpsFromMessage(msg, fileOps);
	}
	return fileOps;
}

const FILE_LIST_BLOCKS: readonly { open: string; close: string }[] = [
	{ open: "<read-files>", close: "</read-files>" },
	{ open: "<modified-files>", close: "</modified-files>" },
];

export function stripCompactionFileLists(summary: string): string {
	let out = summary;
	for (const { open, close } of FILE_LIST_BLOCKS) {
		const start = out.indexOf(open);
		if (start === -1) continue;
		const end = out.indexOf(close, start + open.length);
		if (end === -1) continue;
		out = out.slice(0, start) + out.slice(end + close.length);
	}
	return out.replace(/\n{3,}/g, "\n\n").trimEnd();
}

export function resetAccumulatedFileOps(
	preparation: CompactionPreparationLike,
	contextWindow: number | undefined,
): boolean {
	if (!shouldResetCompactionFileOps(contextWindow)) return false;
	preparation.fileOps = extractCurrentSegmentFileOps(
		preparation.messagesToSummarize,
		preparation.turnPrefixMessages,
		preparation.isSplitTurn,
	);
	if (typeof preparation.previousSummary === "string") {
		preparation.previousSummary = stripCompactionFileLists(preparation.previousSummary);
	}
	return true;
}
