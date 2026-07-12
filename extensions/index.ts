/**
 * pi-airpx — login to the airpx LLM proxy and auto-import its model catalog.
 *
 * The auto-loaded catalog is the proxy's MAIN LIST — the anonymous
 * `GET https://airpx.cc/v1/models` response (= `proxy_public_models`, ~33
 * canonical models after we skip alias/pseudo rows), WITH pricing and any
 * global discount already applied.
 *
 * IMPORTANT: we fetch the list ANONYMOUSLY (no Authorization header) because a
 * key's role is derived from the OWNER's user role — a normal user key may
 * return ALL ~348 models. The main list is only obtainable anonymously.
 *
 * Escape hatch: set AIRPX_ALL_MODELS=1 to fetch the FULL catalog WITH the key
 * (still skipping alias/pseudo rows).
 *
 * Auth is an `sk-proxy-...` key entered via `/login airpx` (stored in
 * ~/.pi/agent/auth.json), or the AIRPX_API_KEY env var.
 *
 * Usage:
 *   pi -e ./extensions/index.ts        # then: /login airpx  → paste sk-proxy-...
 *   AIRPX_API_KEY=sk-proxy-... pi -e ./extensions/index.ts
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
	Api,
	Model,
	OAuthCredentials,
	OAuthLoginCallbacks,
} from "@earendil-works/pi-ai";
import { type PiModel, type ProxyModel, mapCatalog } from "../src/map.ts";

const PROVIDER = "airpx";
const DEFAULT_BASE_URL = "https://airpx.cc/v1";
const FETCH_TIMEOUT_MS = 15_000;
const CACHE_PATH = join(homedir(), ".pi", "agent", "airpx-catalog.json");

function baseUrl(): string {
	return process.env.AIRPX_BASE_URL?.replace(/\/$/, "") || DEFAULT_BASE_URL;
}

function useAllModels(): boolean {
	return process.env.AIRPX_ALL_MODELS === "1";
}

// ── credential resolution ───────────────────────────────────────────────────

/** Read a stored key for the airpx provider from auth.json (api_key or oauth). */
function keyFromAuthFile(): string | undefined {
	try {
		const raw = readFileSync(join(homedir(), ".pi", "agent", "auth.json"), "utf8");
		const auth = JSON.parse(raw) as Record<
			string,
			{ type?: string; key?: string; access?: string }
		>;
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

// ── last-good on-disk cache ─────────────────────────────────────────────────

/** Load the last-good cached model list (raw pi models). Never throws. */
function loadCache(): PiModel[] {
	try {
		const raw = readFileSync(CACHE_PATH, "utf8");
		const parsed = JSON.parse(raw) as { models?: PiModel[] };
		return Array.isArray(parsed.models) ? parsed.models : [];
	} catch {
		return [];
	}
}

/** Persist the cache. Never throws. */
function saveCache(models: PiModel[]): void {
	try {
		mkdirSync(dirname(CACHE_PATH), { recursive: true });
		writeFileSync(CACHE_PATH, JSON.stringify({ models }, null, 2));
	} catch {
		// best-effort; a failed cache write must not break boot
	}
}

/**
 * Merge freshly fetched models with cached ones by id: add new, update
 * existing, NEVER delete. This means a transient smaller response never loses
 * previously-seen models.
 */
function mergeById(cached: PiModel[], fresh: PiModel[]): PiModel[] {
	const byId = new Map<string, PiModel>();
	for (const m of cached) byId.set(m.id, m);
	for (const m of fresh) byId.set(m.id, m); // fresh wins on conflict
	return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// ── fetch ───────────────────────────────────────────────────────────────────

class KeyRejectedError extends Error {}

/**
 * Fetch the model catalog and map it.
 *
 * Default (main list): anonymous request, no Authorization header.
 * AIRPX_ALL_MODELS=1: full catalog using the key.
 *
 * Throws KeyRejectedError on 401/403 (only reachable in the keyed path).
 */
async function fetchCatalog(key?: string): Promise<PiModel[]> {
	const withKey = useAllModels() && Boolean(key);
	const headers: Record<string, string> = withKey
		? { Authorization: `Bearer ${key}` }
		: {};

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	let res: Response;
	try {
		res = await fetch(`${baseUrl()}/models`, { headers, signal: controller.signal });
	} finally {
		clearTimeout(timer);
	}

	if (res.status === 401 || res.status === 403) {
		throw new KeyRejectedError(`key rejected (HTTP ${res.status})`);
	}
	if (!res.ok) {
		throw new Error(
			`airpx /v1/models -> HTTP ${res.status} ${await res.text().catch(() => "")}`.trim(),
		);
	}
	const payload = (await res.json()) as { data?: ProxyModel[] };
	return mapCatalog(payload.data ?? []);
}

// ── provider registration ────────────────────────────────────────────────────

/** Register (or replace) the provider with a given (possibly empty) model list. */
function register(pi: ExtensionAPI, key: string | undefined, models: PiModel[]): void {
	pi.registerProvider(PROVIDER, {
		name: "airpx (LLM proxy)",
		baseUrl: baseUrl(),
		api: "openai-completions" as Api,
		// Provider-level compat: claude-* models stream empty without this
		// because the proxy does not understand the OpenAI `developer` role.
		compat: { supportsDeveloperRole: false },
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
				// Fetch the catalog and (re)register the provider live — pi's
				// registerProvider replaces the existing provider (no duplicate),
				// and post-load calls apply immediately (no /reload).
				try {
					const fresh = await fetchCatalog(k);
					const merged = mergeById(loadCache(), fresh);
					saveCache(merged);
					register(pi, undefined, merged);
				} catch (err) {
					if (err instanceof KeyRejectedError) {
						// Surface a clear error and DO NOT save credentials.
						throw new Error(
							"airpx key rejected — check your sk-proxy key and try again.",
						);
					}
					// Non-auth failure (network/timeout): keep the key but register
					// from cache so the user is still logged in.
					const cached = loadCache();
					register(pi, undefined, cached);
					if (cached.length === 0) {
						throw new Error(
							`Catalog fetch failed and no cache available: ${(err as Error).message}`,
						);
					}
				}
				return {
					refresh: k,
					access: k,
					expires: Date.now() + 100 * 365 * 24 * 3600 * 1000,
				};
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

// ── async factory (must NEVER throw) ─────────────────────────────────────────

export default async function (pi: ExtensionAPI): Promise<void> {
	const key = resolveKey();
	let models: PiModel[] = [];
	try {
		// Main list is anonymous; only the AIRPX_ALL_MODELS=1 path uses the key.
		const fresh = await fetchCatalog(key);
		models = mergeById(loadCache(), fresh);
		saveCache(models);
	} catch (err) {
		// Any failure: fall back to last-good cache so pi still boots with
		// whatever models we've previously seen.
		models = loadCache();
		if (err instanceof KeyRejectedError) {
			console.error("[pi-airpx] key rejected; using cached catalog (stale)");
		} else if (models.length > 0) {
			console.error("[pi-airpx] catalog fetch failed; using cached catalog (stale)");
		} else {
			console.error(
				`[pi-airpx] catalog fetch failed and no cache; registering empty: ${(err as Error).message}`,
			);
		}
	}
	// Register regardless — even an empty list keeps /login airpx working.
	register(pi, key, models);
}
