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
// We deliberately emit no thinkingLevelMap: pi's default off..high ladder is
// correct for every catalog model, and inventing levels the upstream does not
// advertise would silently send unsupported effort values.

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
}

// ── overrides ───────────────────────────────────────────────────────────────
//
// Split by INTENT (SRP): renaming a model, choosing its API surface, and
// relabelling it are three unrelated decisions with different risk. Keep each
// table one-purpose so a cosmetic tweak can never silently change identity or
// routing. Every table is expected to shrink as the proxy exposes more metadata.

/**
 * Canonical proxy id → shorter Pi id. Identity change, so it is the riskiest
 * override: the renamed id MUST still resolve upstream (airpx keeps `opus-5` as
 * an alias of `claude-opus-5`).
 */
export const ID_OVERRIDES: Record<string, string> = {
	"claude-opus-5": "opus-5",
};

/** Cosmetic labels for rows whose upstream display_name is raw or missing. */
export const DISPLAY_NAME_OVERRIDES: Record<string, string> = {
	"claude-opus-5": "Claude Opus 5",
	"kimi-for-coding": "Kimi K2.6 Coding",
};

/**
 * Last-resort API pinning for models the proxy does not yet describe.
 * Empty on purpose: `/v1/models` now ships `recommended_api`, so client-side
 * model-name policy would just be a second source of truth.
 */
export const API_OVERRIDES: Record<string, string> = {};

/**
 * Map proxy catalog hints to Pi API names.
 *
 * Hint-driven only — the proxy owns this policy, because it knows which upstream
 * surface preserves signed/encrypted reasoning. `undefined` means "use the
 * provider default" (openai-completions).
 */
export function apiFromCatalog(model: ProxyModel): string | undefined {
	const hinted = model.recommended_api || model.api_format || API_OVERRIDES[model.id];
	if (hinted === "openai-responses" || hinted === "openai-codex-responses") return "openai-responses";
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
	const api = apiFromCatalog(m);
	if (api) model.api = api;
	return model;
}

/**
 * Map a full catalog: skip alias rows (this also covers profile rows such as
 * `opus-5(400k)`, which always carry `alias_of`), skip pseudo provider-group
 * rows, map the rest, then apply overrides.
 *
 * Pure and stateless: the result is exactly the input catalog, so a model
 * removed upstream disappears instead of lingering.
 */
export function mapCatalog(rows: ProxyModel[]): PiModel[] {
	const out: PiModel[] = [];
	for (const row of rows) {
		if (!row || typeof row.id !== "string" || row.id.length === 0) continue;
		if (isAlias(row)) continue;
		if (isPseudoRow(row)) continue;
		const mapped = toPiModel(row);
		const name = DISPLAY_NAME_OVERRIDES[row.id];
		if (name) mapped.name = name;
		const id = ID_OVERRIDES[row.id];
		if (id) mapped.id = id;
		out.push(mapped);
	}
	return out;
}
