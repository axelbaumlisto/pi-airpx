# pi-airpx

Login to the **airpx** LLM proxy with an API key and auto-import the model
catalog (prices, context windows, reasoning/vision flags) into pi — instead of
hand-maintaining hundreds of entries in `models.json`.

The proxy's `GET /v1/models` already returns, **filtered to the models each key
is allowed to use**, per-model metadata: `pricing` / `effective_pricing`,
`context_window`, `max_output_tokens`, `reasoning`, `supports_vision`,
`supports_tools`, `supported_parameters`, `display_name`. This extension maps
that into pi model configs and registers a provider named `airpx`.

## Install / run

```bash
# ad-hoc
pi -e ./extensions/index.ts
# then inside pi:
/login airpx        # paste your sk-proxy-... key
```

Or via env var (no /login needed):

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

## How it works

- **async factory** resolves a key (auth.json `airpx` entry → `AIRPX_API_KEY`),
  fetches `/v1/models`, maps → `pi.registerProvider("airpx", { models })`.
- **`/login airpx`** prompts for the key, fetches the catalog immediately, and
  re-registers the provider live (no `/reload`).
- Because the proxy already scopes `/v1/models` to the key's `allowed_models`,
  the pi model list is automatically limited to what the user may use.

## Field mapping (proxy → pi)

| proxy | pi |
|-------|----|
| `id` | `id` |
| `display_name` | `name` |
| `reasoning` | `reasoning` |
| `supports_vision` | `input: ["text","image"]` else `["text"]` |
| `context_window` (0 → 128000) | `contextWindow` |
| `max_output_tokens` (0 → 16384) | `maxTokens` |
| `effective_pricing`\|`pricing` `{input,output,cache_read,cache_write}` | `cost {input,output,cacheRead,cacheWrite}` |

## TODO / open

- Map `thinkingLevelMap` from `supported_parameters` (xhigh/max) per model.
- Optionally filter out provider-group pseudo-models (`airpx/anthropic`, …)
  that appear for admin keys.
- Decide `openai-completions` (via `/v1`) vs `anthropic-messages` (via `/v1/messages`)
  per model family; currently all via `openai-completions` (proxy normalizes).
