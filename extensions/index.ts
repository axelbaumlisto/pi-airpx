/**
 * pi-airpx — login to the airpx LLM proxy and auto-import its model catalog.
 *
 * The proxy's `GET /v1/models` already returns, per API key:
 *   pricing / effective_pricing, context_window, max_output_tokens, reasoning,
 *   supports_vision, supports_tools, supported_parameters, display_name, ...
 * and the list is already filtered to the models the key is allowed to use.
 *
 * This extension maps that catalog into pi model configs and registers a
 * provider `airpx`. Auth is a `sk-proxy-...` key entered via `/login airpx`
 * (stored in ~/.pi/agent/auth.json), or the AIRPX_API_KEY env var.
 *
 * Usage:
 *   pi -e ./extensions/index.ts        # then: /login airpx  → paste sk-proxy-...
 *   AIRPX_API_KEY=sk-proxy-... pi -e ./extensions/index.ts
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
	Api,
	Model,
	OAuthCredentials,
	OAuthLoginCallbacks,
} from "@earendil-works/pi-ai";

const PROVIDER = "airpx";
const DEFAULT_BASE_URL = "https://airpx.cc/v1";

// ── proxy /v1/models entry shape (only the fields we consume) ───────────────
interface ProxyModel {
	id: string;
	display_name?: string;
	reasoning?: boolean;
	supports_vision?: boolean;
	context_window?: number;
	max_output_tokens?: number;
	supported_parameters?: string[];
	pricing?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
	effective_pricing?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
}

// pi ProviderModelConfig (subset we emit)
interface PiModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

function baseUrl(): string {
	return process.env.AIRPX_BASE_URL?.replace(/\/$/, "") || DEFAULT_BASE_URL;
}

/** Read a stored key for the airpx provider from auth.json (api_key or oauth). */
function keyFromAuthFile(): string | undefined {
	try {
		const raw = readFileSync(join(homedir(), ".pi", "agent", "auth.json"), "utf8");
		const auth = JSON.parse(raw) as Record<string, { type?: string; key?: string; access?: string }>;
		const entry = auth[PROVIDER];
		if (!entry) return undefined;
		return entry.key || entry.access || undefined;
	} catch {
		return undefined;
	}
}

function resolveKey(): string | undefined {
	return keyFromAuthFile() || process.env.AIRPX_API_KEY || undefined;
}

/** Map one proxy model entry → pi model config. */
function toPiModel(m: ProxyModel): PiModel {
	const price = m.effective_pricing || m.pricing || {};
	return {
		id: m.id,
		name: m.display_name || m.id,
		reasoning: Boolean(m.reasoning),
		input: m.supports_vision ? ["text", "image"] : ["text"],
		// 0 in the catalog means "unknown" (archived/no-metadata model) — fall back.
		contextWindow: m.context_window || 128000,
		maxTokens: m.max_output_tokens || 16384,
		cost: {
			input: price.input ?? 0,
			output: price.output ?? 0,
			cacheRead: price.cache_read ?? 0,
			cacheWrite: price.cache_write ?? 0,
		},
	};
}

/** Fetch the allowed catalog for a key and map it to pi models. */
async function fetchCatalog(key: string): Promise<PiModel[]> {
	const res = await fetch(`${baseUrl()}/models`, {
		headers: { Authorization: `Bearer ${key}` },
	});
	if (!res.ok) {
		throw new Error(`airpx /v1/models -> HTTP ${res.status} ${await res.text().catch(() => "")}`.trim());
	}
	const payload = (await res.json()) as { data?: ProxyModel[] };
	const models = (payload.data ?? []).map(toPiModel);
	models.sort((a, b) => a.id.localeCompare(b.id));
	return models;
}

/** Register the provider with a given (possibly empty) model list. */
function register(pi: ExtensionAPI, key: string | undefined, models: PiModel[]): void {
	pi.registerProvider(PROVIDER, {
		name: "airpx (LLM proxy)",
		baseUrl: baseUrl(),
		api: "openai-completions" as Api,
		// apiKey is used when logging in via env/auth-file api_key; oauth.getApiKey
		// takes over when the credential is an oauth entry from /login.
		...(key ? { apiKey: key } : {}),
		models: models as unknown as Model<Api>[] as never,
		oauth: {
			name: "airpx (paste sk-proxy key)",
			async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
				const entered = await callbacks.onPrompt({
					message: "Paste your airpx API key (sk-proxy-...):",
				});
				const k = entered.trim();
				if (!k) throw new Error("No key entered");
				// Fetch the catalog for this key immediately and (re)register the
				// provider live — no /reload needed (post-load calls apply at once).
				try {
					const fresh = await fetchCatalog(k);
					register(pi, undefined, fresh);
				} catch (err) {
					throw new Error(`Key rejected or catalog fetch failed: ${(err as Error).message}`);
				}
				return { refresh: k, access: k, expires: Date.now() + 100 * 365 * 24 * 3600 * 1000 };
			},
			async refreshToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
				return credentials; // sk-proxy keys don't expire
			},
			getApiKey(credentials: OAuthCredentials): string {
				return credentials.access;
			},
		},
	} as never);
}

export default async function (pi: ExtensionAPI): Promise<void> {
	const key = resolveKey();
	let models: PiModel[] = [];
	if (key) {
		try {
			models = await fetchCatalog(key);
		} catch {
			// Leave models empty; provider still registers so /login airpx works
			// and the user can re-authenticate.
			models = [];
		}
	}
	register(pi, key, models);
}
