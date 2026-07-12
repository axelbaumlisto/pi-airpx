# pi-airpx

Log in to the **airpx** LLM proxy with an `sk-proxy-…` key and auto-import its
model catalog (prices, context windows, reasoning/vision flags) into pi —
instead of hand-maintaining hundreds of entries in `models.json`.

By default the plugin loads the proxy's **main list**: the anonymous
`GET https://airpx.cc/v1/models` response (`proxy_public_models`, the ~33
super-current canonical models), with pricing and any global discount already
applied. It skips alias rows and provider-group pseudo rows, and it does **not**
load free/service models beyond what the main list already exposes.

> The list is fetched **anonymously** (no `Authorization` header) on purpose: a
> key's role is derived from its owner's user role, so a normal user key may
> return the full ~348-model catalog. The curated main list is only obtainable
> anonymously.

## Install / run

```bash
# ad-hoc
pi -e ./extensions/index.ts
# then inside pi:
/login airpx        # paste your sk-proxy-... key
```

Or via env var (no `/login` needed):

```bash
AIRPX_API_KEY=sk-proxy-... pi -e ./extensions/index.ts
```

As a package (add to `~/.pi/agent/settings.json` → `packages`):

```json
{ "packages": ["npm:pi-airpx"] }
```

## Config

| Env | Default | Meaning |
|-----|---------|---------|
| `AIRPX_API_KEY` | — | `sk-proxy-...` key (alternative to `/login airpx`) |
| `AIRPX_BASE_URL` | `https://airpx.cc/v1` | proxy base URL (use `http://127.0.0.1:18100/v1` for local dev) |
| `AIRPX_ALL_MODELS` | — | set to `1` to fetch the FULL keyed catalog (still skips alias/pseudo rows) |

## How it works

- **async factory** resolves a key (`auth.json` `airpx` entry → `AIRPX_API_KEY`),
  fetches `/v1/models` (anonymously by default), maps → `pi.registerProvider("airpx", { models })`.
- **`/login airpx`** prompts for the key, fetches the catalog immediately, and
  re-registers the provider live (no `/reload`).
- A last-good on-disk cache (`~/.pi/agent/airpx-catalog.json`) is merged by id
  so a transient smaller response never drops previously-seen models, and pi
  still boots offline.

## Field mapping (proxy → pi)

| proxy | pi |
|-------|----|
| `id` | `id` |
| `display_name` (else `id`) | `name` |
| `reasoning` | `reasoning` |
| `supports_vision` | `input: ["text","image"]` else `["text"]` |
| `context_window` (0 → 128000) | `contextWindow` |
| `max_output_tokens` (0 → 16384) | `maxTokens` |
| `effective_pricing`\|`pricing` `.input` | `cost.input` (0 if absent) |
| `…​.output` | `cost.output` (0 if absent) |
| `…​.cache_read` | `cost.cacheRead` (0 if absent) |
| `…​.cache_write` | `cost.cacheWrite` (0 if absent) |

A small hand-maintained `_OVERRIDES` table adds per-model tweaks (currently
`gpt-5.3-codex` → `api: "openai-responses"` and `kimi-for-coding` →
`name: "Kimi K2.6 Coding"`).

**Notes:**

- **Prices are runtime-only** — they come from the live `/v1/models` response
  and are **never committed**. Test fixtures deliberately use undiscounted
  `pricing` (not live `effective_pricing`) so they don't rot.
- **Only canonical ids are loaded** — alias rows (those carrying `alias_of`)
  are skipped, as are provider-group pseudo rows (e.g. `anthropic`, detected by
  a known provider name or by having neither `pricing` nor
  `supported_parameters`, **not** by `context_window === 0`).

## Tests

```bash
npm test
# = node --experimental-strip-types --test
```

Pure, offline unit tests of the mapper (`src/map.ts`) against a frozen fixture
(`test/fixtures/v1_models.sample.json`) — no network.

## Architecture

For the design rationale (module boundary, SOLID/DRY/KISS walkthrough, data
flow, failure model, extension points) see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## TODO / open

- Map `thinkingLevelMap` from `supported_parameters` (xhigh/max) per model.
- Replace the `_OVERRIDES` table once the proxy exposes `api_format` per model.
- Decide `openai-completions` vs `anthropic-messages` per model family
  (currently all via `openai-completions`; the proxy normalizes).
