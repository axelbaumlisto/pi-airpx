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
 * Cache semantics: the on-disk cache (~/.pi/agent/airpx-catalog.json) is a
 * LAST-GOOD SNAPSHOT, not a union. A successful fetch REPLACES the cache with
 * exactly the fresh response (so removed/re-priced upstream models don't
 * linger, and AIRPX_ALL_MODELS never permanently pollutes the default list).
 * The cache is read for registration ONLY when a fetch fails, so pi still
 * boots with the last-good list.
 *
 * `/login` additionally validates the entered key with an explicit KEYED probe
 * before saving credentials — a bad/mistyped key is rejected, not silently
 * saved.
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

/** Persist the cache (replacing any previous snapshot). Never throws. */
function saveCache(models: PiModel[]): void {
	try {
		mkdirSync(dirname(CACHE_PATH), { recursive: true });
		writeFileSync(CACHE_PATH, JSON.stringify({ models }, null, 2));
	} catch {
		// best-effort; a failed cache write must not break boot
	}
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

/**
 * Explicit KEYED validation probe used by `/login`: `GET /models` WITH the key
 * (unlike the default anon catalog fetch, which never surfaces auth errors).
 *
 * - 401/403 → throw KeyRejectedError (caller rejects the login; nothing saved).
 * - Non-auth failure (network/timeout/5xx) → resolve without throwing so we do
 *   NOT block login; the caller degrades to the last-good cache.
 */
async function validateKey(k: string): Promise<void> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	let res: Response;
	try {
		// NOTE: GET /v1/models is ANONYMOUS (that's how we fetch the main list),
		// so it does NOT validate the key. Use POST /v1/messages/count_tokens —
		// it requires a valid sk-proxy key (401 on bad key) and is FREE (token
		// counting, no upstream inference / no spend).
		res = await fetch(`${baseUrl()}/messages/count_tokens`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${k}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: "claude-opus-4-8",
				messages: [{ role: "user", content: "hi" }],
			}),
			signal: controller.signal,
		});
	} catch (err) {
		// Network/timeout: don't block login (graceful degradation).
		console.error(
			`[pi-airpx] could not verify key (network); saving anyway: ${(err as Error).message}`,
		);
		return;
	} finally {
		clearTimeout(timer);
	}
	if (res.status === 401 || res.status === 403) {
		throw new KeyRejectedError(`key rejected (HTTP ${res.status})`);
	}
	if (!res.ok) {
		// Server-side hiccup (5xx etc.): don't block login either.
		console.error(`[pi-airpx] could not verify key (HTTP ${res.status}); saving anyway`);
	}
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
				// Validate the key with an explicit KEYED probe BEFORE saving —
				// otherwise a bogus key would be saved silently (the default
				// catalog fetch is anonymous and never surfaces auth errors).
				try {
					await validateKey(k);
				} catch (err) {
					if (err instanceof KeyRejectedError) {
						// Surface a clear error and DO NOT save credentials.
						throw new Error(
							"airpx key rejected — check your sk-proxy key and try again.",
						);
					}
					throw err;
				}
				// Key is valid: register the DEFAULT catalog (anon main list unless
				// AIRPX_ALL_MODELS=1). We validated WITH the key, but the registered
				// model set stays the anon main list by default — we do NOT register
				// the full keyed catalog just because validation used the key. Live
				// re-register applies immediately (no /reload). Never throws.
				await loadAndRegister(pi, k);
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

/**
 * Shared "fetch default catalog → replace cache → register" flow used by BOTH
 * the startup factory and `/login`.
 *
 * Cache contract:
 *   - SUCCESS ⇒ the fresh response REPLACES the cache (last-good snapshot);
 *     register exactly the fresh list.
 *   - FAILURE with a cache present ⇒ register the last-good cache so pi boots.
 *   - FAILURE with no cache ⇒ register an empty list (pi still boots; /login
 *     stays available).
 *
 * NEVER throws — the factory must not throw and login must not fail on a
 * transient catalog error after the key was already validated.
 */
async function loadAndRegister(pi: ExtensionAPI, key: string | undefined): Promise<void> {
	let models: PiModel[];
	try {
		// Main list is anonymous; only the AIRPX_ALL_MODELS=1 path uses the key.
		const fresh = await fetchCatalog(key);
		// Success: fresh REPLACES the cache (no merge/union — last-good snapshot).
		saveCache(fresh);
		models = fresh;
	} catch (err) {
		// Any failure: fall back to the last-good cache so pi still boots.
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

	// First-run onboarding hint: with no key configured the models are loaded but
	// pi keeps them UNAVAILABLE in /model until auth is set (documented pi
	// behavior). Tell the user exactly what to do instead of showing an empty
	// picker with no explanation.
	if (!key) {
		console.error(
			`[pi-airpx] no API key configured — run "/login airpx" and paste your ` +
				`sk-proxy key to enable ${models.length || "the"} model(s). ` +
				`Get a key at https://airpx.cc`,
		);
	}
}

// ── async factory (must NEVER throw) ─────────────────────────────────────────

export default async function (pi: ExtensionAPI): Promise<void> {
	await loadAndRegister(pi, resolveKey());
}
