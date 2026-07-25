/**
 * pi-airpx — catalog and credential POLICY.
 *
 * Like src/map.ts this module is I/O-free: every side effect (network, disk) is
 * injected, so the cache contract and credential precedence are unit-testable
 * offline. extensions/index.ts supplies the real implementations.
 */

import type { PiModel } from "./map.ts";

/** Thrown when the proxy rejects the credential (HTTP 401/403). */
export class KeyRejectedError extends Error {}

/** Injected side effects. */
export interface CatalogDeps {
	/** Fetch + map the upstream catalog. May throw (incl. KeyRejectedError). */
	fetchModels: () => Promise<PiModel[]>;
	/** Last-good snapshot, or null/[] when absent. May throw. */
	readCache: () => PiModel[] | null;
	/** Persist the snapshot. Best-effort: may throw and is then ignored. */
	writeCache: (models: PiModel[]) => void;
	/** User-visible diagnostic sink. */
	log: (message: string) => void;
}

export interface CatalogResult {
	models: PiModel[];
	/** Where the list came from — useful for diagnostics and tests. */
	source: "fresh" | "cache" | "empty";
}

/**
 * Resolve the catalog to register.
 *
 * Contract:
 *   SUCCESS            ⇒ the fresh response REPLACES the cache (last-good
 *                        snapshot, never a union), so upstream removals and
 *                        re-pricing take effect immediately.
 *   FAILURE + cache    ⇒ register the last-good cache and keep it intact.
 *   FAILURE + no cache ⇒ register an empty list so pi still boots.
 *
 * NEVER throws: the extension factory must not fail, and login must not fail on
 * a transient catalog error after the key was already validated.
 */
export async function resolveCatalog(deps: CatalogDeps): Promise<CatalogResult> {
	try {
		const fresh = await deps.fetchModels();
		// Best-effort cache write: losing the cache is recoverable, losing the
		// freshly fetched list is not.
		try {
			deps.writeCache(fresh);
		} catch {
			// ignore
		}
		return { models: fresh, source: "fresh" };
	} catch (err) {
		let cached: PiModel[] = [];
		try {
			cached = deps.readCache() ?? [];
		} catch {
			cached = [];
		}
		if (err instanceof KeyRejectedError) {
			deps.log("key rejected; using cached catalog (stale)");
		} else if (cached.length > 0) {
			deps.log("catalog fetch failed; using cached catalog (stale)");
		} else {
			deps.log(`catalog fetch failed and no cache; registering empty: ${(err as Error).message}`);
		}
		return cached.length > 0
			? { models: cached, source: "cache" }
			: { models: [], source: "empty" };
	}
}

/** Parse a cache file body into models. Never throws; junk degrades to []. */
export function parseCachedModels(raw: string): PiModel[] {
	try {
		const parsed = JSON.parse(raw) as { models?: PiModel[] };
		return Array.isArray(parsed?.models) ? parsed.models : [];
	} catch {
		return [];
	}
}

const PROVIDER = "airpx";

/**
 * Resolve the credential: stored auth entry first (api_key `key` or oauth
 * `access`), then AIRPX_API_KEY. Never throws on a corrupt auth file.
 */
export function resolveKey(
	authFileBody: string | undefined,
	env: Record<string, string | undefined>,
): string | undefined {
	const stored = storedKey(authFileBody);
	return stored ?? nonBlank(env.AIRPX_API_KEY);
}

function storedKey(authFileBody: string | undefined): string | undefined {
	if (!authFileBody) return undefined;
	try {
		const auth = JSON.parse(authFileBody) as Record<
			string,
			{ type?: string; key?: string; access?: string } | undefined
		>;
		const entry = auth?.[PROVIDER];
		if (!entry) return undefined;
		return nonBlank(entry.key) ?? nonBlank(entry.access);
	} catch {
		return undefined;
	}
}

function nonBlank(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}
