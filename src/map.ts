/**
 * pi-airpx — pure catalog mapping logic.
 *
 * This module is intentionally I/O-free and pi-import-free (plain TS only) so it
 * can be unit-tested in isolation. All fetching, caching, and provider
 * registration lives in extensions/index.ts.
 *
 * It maps rows from the proxy's `GET /v1/models` response into pi
 * ProviderModelConfig entries, skipping alias rows and pseudo (provider-group)
 * rows.
 */

// ── proxy /v1/models row shape (only the fields we consume) ─────────────────
export interface ProxyPricing {
	input?: number;
	output?: number;
	cache_read?: number;
	cache_write?: number;
}

export interface ProxyModel {
	id: string;
	display_name?: string;
	reasoning?: boolean;
	supports_vision?: boolean;
	context_window?: number;
	max_output_tokens?: number;
	supported_parameters?: string[];
	/** Preferred Pi API surface exposed by the proxy, e.g. openai-responses. */
	recommended_api?: string;
	/** Back-compat/source field; mapped through apiFromCatalog(). */
	api_format?: string;
	is_free?: boolean;
	/** Present ONLY on alias rows — those are never loaded. */
	alias_of?: string;
	pricing?: ProxyPricing;
	effective_pricing?: ProxyPricing;
}

// ── pi ProviderModelConfig (subset we emit) ─────────────────────────────────
export type ThinkingLevelMap = Partial<
	Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", string | null>
>;

export interface PiModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	/** Per-model API override (e.g. openai-responses). */
	api?: string;
	thinkingLevelMap?: ThinkingLevelMap;
}

/**
 * Per-model overrides applied on top of the mapped entry.
 * TODO: replace this hand-maintained table once the proxy exposes an
 * `api_format` field per model on `/v1/models`.
 */
export const _OVERRIDES: Record<string, Partial<PiModel>> = {
	"claude-opus-5": { id: "opus-5", name: "Claude Opus 5" },
	"gpt-5.3-codex": { api: "openai-responses" },
	"kimi-for-coding": { name: "Kimi K2.6 Coding" },
};

/** Profile aliases like opus-5(400k) are convenient in raw proxy catalogs but
 * clutter Pi's model picker. Keep the plugin catalog canonical and small. */
export function isProfileAlias(row: ProxyModel): boolean {
	return /\([^)]*\)/.test(row.id);
}

/** Map proxy catalog hints to Pi API names. */
export function apiFromCatalog(model: ProxyModel): string | undefined {
	const hinted = model.recommended_api || model.api_format;
	if (hinted === "openai-responses" || hinted === "openai-codex-responses") return "openai-responses";
	if (hinted === "openai-completions" || hinted === "chat-completions" || hinted === "openai") return undefined;
	// Transitional fallback until airpx exposes recommended_api for GPT 5.x:
	// GPT reasoning models render full Responses reasoning modules only on the
	// Responses surface; Chat Completions flattens them to reasoning_content.
	if (/^gpt-5(?:[.-]|$)/.test(model.id)) return "openai-responses";
	return undefined;
}

/**
 * Provider-group pseudo ids that the proxy sometimes lists (they represent a
 * whole upstream provider, not an addressable model). These are never real
 * models. This is a belt-and-suspenders signal in addition to the
 * "no pricing AND no supported_parameters" heuristic.
 */
const _PROVIDER_GROUPS = new Set<string>([
	"openrouter",
	"openrouter_free",
	"anthropic",
	"openai",
	"google",
	"gemini",
	"xai",
	"deepseek",
	"alibaba",
	"fireworks",
	"nvidia_nim",
	"cerebras",
	"groq",
	"mistral",
	"cohere",
	"together",
	"venice",
	"deepinfra",
	"moonshot",
	"kimi_coding",
	"zhipu",
	"bigmodel",
	"minimax",
	"siliconflow",
	"bedrock",
	"volcengine",
]);

/** True when the row is an alias (never loaded — only canonical ids). */
export function isAlias(row: ProxyModel): boolean {
	return typeof row.alias_of === "string" && row.alias_of.length > 0;
}

/**
 * True when the row is a pseudo provider-group row rather than a real model.
 * Signal = id is a known provider-group name, OR the row carries neither
 * pricing nor supported_parameters. We deliberately DO NOT use context_window
 * === 0 as a signal (the server may default it for real models).
 */
export function isPseudoRow(row: ProxyModel): boolean {
	if (_PROVIDER_GROUPS.has(row.id)) return true;
	const hasPricing = Boolean(row.pricing || row.effective_pricing);
	const hasParams = Array.isArray(row.supported_parameters) && row.supported_parameters.length > 0;
	return !hasPricing && !hasParams;
}

/**
 * Derive a thinkingLevelMap for a model, or undefined to let pi use its
 * default off..high ladder. Kept minimal and pure — we do not invent
 * xhigh/max levels unless the catalog data indicates them.
 */
export function deriveThinking(model: ProxyModel): ThinkingLevelMap | undefined {
	if (model.reasoning !== true) return undefined; // non-reasoning: no map
	const params = model.supported_parameters ?? [];
	if (params.includes("reasoning_effort")) return undefined; // pi default off..high
	// Reasoning model without an explicit effort parameter: still let pi use its
	// default ladder for now (no invented levels).
	return undefined;
}

/** Map one proxy model row → pi model config (pure; no override applied). */
export function toPiModel(m: ProxyModel): PiModel {
	const price = m.effective_pricing || m.pricing || {};
	const model: PiModel = {
		id: m.id,
		name: m.display_name || m.id,
		reasoning: Boolean(m.reasoning),
		input: m.supports_vision ? ["text", "image"] : ["text"],
		// 0/undefined means "unknown" (server may default) — fall back.
		contextWindow: m.context_window || 128000,
		maxTokens: m.max_output_tokens || 16384,
		cost: {
			input: price.input ?? 0,
			output: price.output ?? 0,
			cacheRead: price.cache_read ?? 0,
			cacheWrite: price.cache_write ?? 0,
		},
	};
	const tl = deriveThinking(m);
	if (tl) model.thinkingLevelMap = tl;
	const api = apiFromCatalog(m);
	if (api) model.api = api;
	return model;
}

/**
 * Map a full catalog: skip alias rows, skip pseudo provider-group rows, map the
 * rest, then apply per-model overrides on top.
 */
export function mapCatalog(rows: ProxyModel[]): PiModel[] {
	const out: PiModel[] = [];
	for (const row of rows) {
		if (!row || typeof row.id !== "string" || row.id.length === 0) continue;
		if (isAlias(row)) continue;
		if (isProfileAlias(row)) continue;
		if (isPseudoRow(row)) continue;
		const mapped = toPiModel(row);
		const override = _OVERRIDES[row.id];
		out.push(override ? { ...mapped, ...override } : mapped);
	}
	return out;
}
