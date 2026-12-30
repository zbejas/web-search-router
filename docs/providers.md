# Providers — Adapters and Configuration

## Overview

A provider is one upstream that can serve search requests. Each provider has a `type` that selects an adapter, a base URL, optional encrypted API key, priority, enabled flag, health state, and adapter-specific JSON config. Every adapter supports `search` by default. Firecrawl adds opt-in beta passthrough for legacy non-search operations when `beta.firecrawlPassthrough` is on. The router filters providers by capability before ordering them, and non-search operations return `501` before any upstream call unless the Firecrawl beta passthrough is enabled.

The adapter registry is the only place that knows about provider-specific HTTP shapes. Adding a provider type means implementing one `ProviderAdapter` and registering it; routing, health, UI metadata, and secret handling stay unchanged.

## Key files

| File | Purpose |
|---|---|
| `src/providers/types.ts` | `ProviderAdapter`, `AdapterMetadata`, `AdapterExecution`, `AdapterPreset` contracts. |
| `src/providers/registry.ts` | Maps `ProviderType` to adapter instances and exposes metadata to the UI. |
| `src/providers/shared.ts` | Shared search-body parsing, stable result sorting, status classification, timed fetch, error hints, Firecrawl capability lists. |
| `src/providers/firecrawl.ts` | Firecrawl search adapter with opt-in beta passthrough, `/api/search` bridge, readiness/credit probes. |
| `src/providers/deepseek.ts` | DeepSeek `/v1/tools/search` adapter. |
| `src/providers/opencode.ts` | OpenCode Console `/console/api/websearch` adapter. |
| `src/providers/serapi.ts` | SerpApi `/search.json` and free `/account` probe adapter. |
| `src/providers/exa.ts` | Exa `POST /search` adapter with team info and lite search probes. |
| `src/providers/tavily.ts` | Tavily `POST /search` adapter with `/usage` credit and search probes. |
| `src/providers/generic.ts` | Config-driven REST search adapter and presets. |
| `src/providers/search.ts` | Firecrawl v1/v2 search response builders. |
| `src/providers/store.ts` | Provider CRUD, validation, encryption, health transitions, events. |
| `src/client/components/ProviderForm.tsx` | Dashboard form: type selection, metadata, presets, JSON config. |
| `tests/integration/adapters.test.ts` | Adapter request/response, auth, and usage-logging contract tests. |
| `tests/integration/providers-api.test.ts` | Provider CRUD, secret masking, reorder, test, delete. |

## How it works

### Provider shape

```ts
interface Provider {
  id: string;                 // slug, immutable after creation
  name: string;
  type: "firecrawl" | "deepseek" | "opencode" | "serapi" | "exa" | "tavily" | "generic";
  baseUrl: string;            // scheme + host, no /v1 or /v2 suffix
  apiKeySet: boolean;         // secret never returned by the API
  apiKeyHint: string | null;  // last 4 characters
  priority: number;           // higher wins
  enabled: boolean;           // manual routing switch
  health: "healthy" | "unhealthy" | "unknown";
  consecutiveFailures: number;
  capabilities: Capability[];
  config: Record<string, unknown>;
  probeIntervalSeconds: number | null; // per-provider override
  creditsRemaining: number | null;     // Firecrawl, SerpApi, and Tavily credit snapshot
  creditsPlan: number | null;
  creditsPeriodEnd: string | null;
  creditsCheckedAt: string | null;
  billing: BillingState | null;        // OpenCode spend/balance snapshot
  // lastCheckedAt, lastHealthyAt, lastError, lastStatusCode, lastLatencyMs,
  // requestCount, successRate, avgLatencyMs, createdAt, updatedAt
}
```

Create/update payloads accept `id`, `name`, `type`, `baseUrl`, `apiKey`, `priority`, `enabled`, `config`, `probeIntervalSeconds`. On update, omit `apiKey` to keep it, send `""` to clear it, or send a value to replace it.

### Capabilities

| Type | Capabilities | Routing behavior |
|---|---|---|
| `firecrawl` | `search` | `/v1/search` and `/v2/search` use Firecrawl's native search endpoints; `/api/search` and `/search` bridge to `/v2/search`. The beta setting `beta.firecrawlPassthrough` gates runtime passthrough for scrape, crawl, map, extract, batch scrape, and proxy without changing stored capabilities. |
| `deepseek` | `search` | Same search paths. |
| `opencode` | `search` | Same search paths. |
| `serapi` | `search` | Same search paths. |
| `exa` | `search` | Same search paths. |
| `tavily` | `search` | Same search paths. |
| `generic` | `search` | Same search paths. |

Every provider adapter supports `search` only by default. Paths for other operations (`scrape`, `crawl`, `map`, `extract`, `batch_scrape`, `proxy`) are still classified for scopes, logs, and historical analytics, but return `501` with a message naming the operation because no provider supports them. The exception is Firecrawl when `beta.firecrawlPassthrough` is enabled: its runtime `supports()` accepts the non-search operations in `FIRECRAWL_BETA_CAPABILITIES`, and `execute()` restores legacy `/v1/*` and `/v2/*` passthrough. Stored Firecrawl capabilities stay `["search"]` and are normalized on database open and legacy import; the beta switch is runtime routing only.

### Result ordering

Non-Firecrawl adapters enforce provider-side best-first ordering during normalization, before slicing results to the request limit:

- Scored providers sort by score descending, where higher is better: DeepSeek `rerank_score`, Exa `score`, Tavily `score`, and the generic adapter's configured `score` field.
- SerpApi has no score and sorts by upstream `organic_results[].position` ascending, where `1` is best.
- OpenCode has no score or position metric and preserves upstream order.
- Firecrawl search responses are not normalized, reordered, or renumbered.
- Items missing the metric come after items that have one and preserve their original relative order. Ties also preserve original relative order.
- `sortByMetric()` in `src/providers/shared.ts` returns a new sorted array and breaks ties by original index.
- `buildFirecrawlSearchResponse()` assigns `position` after adapters return ordered results, so normalized non-Firecrawl responses are numbered `1..n` in the enforced order.

### Firecrawl

```json
{
  "probeMode": "auto"
}
```

- `probeMode`: `"auto"` (default), `"readiness"`, or `"credit"`.
  - `auto` uses `/v2/team/credit-usage` when an API key is configured, otherwise `/v0/health/readiness`.
  - `credit` forces the credit endpoint; `404` falls back to readiness for older/self-hosted builds.
  - `readiness` always uses `/v0/health/readiness`.
- The credit probe reads `data.remainingCredits`, `data.planCredits`, and `data.billingPeriodEnd`, persists them on the provider, and exposes them in the dashboard. A zero or negative balance is a `quota` probe failure and marks the provider unhealthy on that same probe, ahead of the configured failure threshold, so an exhausted provider leaves rotation until the balance recovers. An unparseable credit response is an `invalid_response` failure.
- Firecrawl providers with an API key in `auto`/`credit` mode are probed on the normal health interval even while healthy, so their credit snapshot stays current without enabling `routing.probeHealthy` for every provider type.
- Auth is `Authorization: Bearer <key>` when a key is set. Omit the key for self-hosted instances with `USE_DB_AUTHENTICATION=false` and for Firecrawl keyless endpoints.
- Base URL: `https://api.firecrawl.dev` for Cloud, `http://localhost:3002` for the official self-host quickstart. Do not include `/v1` or `/v2`.
- Firecrawl supports `search` by default. `/v1/search` and `/v2/search` forward to the matching upstream path and preserve the upstream status, body, content type, and result order. `/api/search` and `/search` send a POST to upstream `/v2/search` with the parsed query and limit. Other operations return `501` before any upstream request. When the `beta.firecrawlPassthrough` setting is on, non-search operations pass through to the matching `/v1/*` or `/v2/*` path with the original method, headers, query, and body, preserving the upstream status and body. Turning the setting off blocks them again immediately. Stored capabilities remain `["search"]` regardless of the setting.
- Successful routed searches are logged with credits extracted from the JSON body when present, such as `creditsUsed` on `/v2/search`; `costUsd` remains `null`. Probes are not request-logged.

### DeepSeek

```json
{
  "searchPath": "/v1/tools/search",
  "needContent": true,
  "probeMode": "search"
}
```

- Calls `POST https://api.deepseek.com/v1/tools/search` with `Authorization: Bearer <key>`.
- Request body: `{ query, count: limit, need_content }`, plus `ori_question`/`localization` when supplied by the caller.
- Response fields map to: `url`, `title`, `description` (`snippet` or `summary`), `content` (`content` or `summary`), `siteName`, `publishedAt`, `score` (`rerank_score`).
- Results are sorted by `rerank_score` descending before slicing to the request limit. Items without a numeric `rerank_score` come last in upstream order.
- `probeMode`: `"search"` (default) issues a one-result search; `"models"` uses `GET /models` for a cheaper auth/liveness check.
- DeepSeek bills successful search requests. Probes are not free and are not written to `proxy_logs`.
- Successful routed searches set `costUsd: 0.00075` as a fixed estimate for logs and analytics; DeepSeek responses do not report provider credits.

### OpenCode

```json
{
  "searchPath": "/console/api/websearch",
  "providerID": "opencode",
  "orgId": "<workspace or org id>",
  "probeMode": "usage",
  "usageRange": "30d"
}
```

- Calls `POST https://opencode.ai/console/api/websearch` with `Authorization: Bearer <key>`.
- Request body: `{ query, providerID }`. `providerID` defaults to `opencode`; other values are rejected upstream with `400`.
- Optional `orgId` is sent as `x-org-id` for keys that can access more than one workspace.
- Response fields map to: `url`, `title`, `content` (emitted as `markdown`), and `publishedAt` (`time.published`, epoch milliseconds converted to ISO 8601). `description` is left empty so the page text is not duplicated.
- Preserves upstream order and returns at most eight results; larger `limit` values are clamped to eight. The adapter has no score or position metric to sort on.
- Error bodies use `{"_tag":"Unauthorized"}` or `{"_tag":"BadRequest"}`; the adapter reports them as `OpenCode returned <status> (<tag>)`.
- Enable **Hosted Web Search** for the workspace in OpenCode Console first. Each successful search costs $0.01.
- Successful routed searches set `costUsd: 0.01` as a fixed estimate for logs and analytics; OpenCode responses do not report provider credits.
- `probeMode`: `"usage"` (default) uses the free usage summary as the liveness check for healthy and unknown providers and does not call the search endpoint. An unhealthy provider is probed through a one-result paid search instead, because the usage summary can succeed while Hosted Web Search returns `402`; a successful recovery probe therefore costs $0.01. `"search"` always issues a one-result paid search. If the usage summary returns `401`/`403`/`4xx`, the adapter falls back to the search probe so a key without Usage read can still be healthy.
- `usageRange`: window for spend reporting; one of `24h`, `7d`, `30d` (default), or `all`.

#### Billing

The probe also reads two Console endpoints for money:

| Endpoint | Data | Permission |
|---|---|---|
| `GET /console/api/usage/summary?range=30d` | Workspace spend and the `web-search` service breakdown | **Usage › Read** |
| `GET /console/api/billing/status` | `balanceMicroCents`, `availableMicroCents`, billing mode | **Billing › Read** |

- Amounts are micro-cents; the adapter divides by `100,000,000` to store USD.
- A key without **Billing › Read** gets `403` from the balance endpoint. The adapter ignores that response and still reports spend from the usage summary. With no balance, the dashboard badge shows the **web-search slice** (`$X / 30d`) instead of the workspace total.
- The usage summary totals the whole workspace, including inference; the dashboard surfaces only the `web-search` share (badge, tooltip, and provider test panel) because that is the spend this router causes. `spendUsd` remains in the API payload for consumers that want the total.
- Probe billing reads are free; only the search probe is billed.

### SerpApi

```json
{
  "searchPath": "/search.json",
  "accountPath": "/account",
  "engine": "google",
  "location": "Austin, Texas",
  "gl": "us",
  "hl": "en",
  "googleDomain": "google.com",
  "safe": "active",
  "device": "desktop",
  "noCache": false,
  "probeMode": "account"
}
```

- Calls `GET <baseUrl><searchPath>` (default `/search.json`) with `api_key` when a key is set, `engine` (default `google`), `q`, and `num` equal to the request limit. Optional config params `location`, `gl`, `hl`, `googleDomain` (`google_domain`), `safe`, `device`, and `noCache` (`no_cache`) are sent when set.
- Caller overflow fields from the request body for `engine`, `location`, `gl`, `hl`, `google_domain`, `safe`, `tbs`, `device`, `start`, and `no_cache` are forwarded when scalar. They cannot override `api_key`, `q`, or `num`.
- Validation requires an http(s) base URL, paths that start with `/`, and `probeMode` set to `"account"` or `"search"`.
- Response mapping: `organic_results` items map `link` to `url`, `title` to `title`, `snippet` to `description`, `source` to `siteName`, and `date` to `publishedAt`. Items without `link` are dropped, then remaining results are sorted by numeric `position` ascending (missing positions after positioned results in upstream order) and sliced to the request limit. Result metadata keeps the upstream `position`, `source`, and `displayedLink`, and the raw payload is returned with `api_key` redacted.
- Successful routed searches record `creditsUsed: 1` in `proxy_logs` and in v2 or `/api/search` envelopes.
- A `search_metadata.status` of `"Error"` returns a `502` failure. A `429` whose body says searches ran out classifies as `quota` instead of `rate_limit`. Invalid JSON classifies as `invalid_response`. A `Success` response with empty `organic_results` is a successful empty result.
- Default probe: `probeMode: "account"` calls `GET <baseUrl><accountPath>` (default `/account`) with only `api_key`. This endpoint is free and does not consume searches. It reads `plan_searches_left` with fallback to `total_searches_left` as remaining searches, `searches_per_month` as plan credits, and `plan_renewal_date` as the period end. A remaining balance of `0` or less is a `quota` probe failure that still returns `credits` and disables the provider on that probe. Healthy providers refresh credits on the normal health interval.
- Probe responses and errors redact the API key, including the `api_key` value echoed by `/account`, and return `[redacted]` in its place. Search responses and errors are redacted the same way.
- `probeMode: "search"` calls the normal search path with `q` set to the health-check text and `num=1`, then validates the `organic_results` array. It may consume one search and does not refresh the credit snapshot.

### Exa

```json
{
  "searchPath": "/search",
  "teamPath": "/websets/v0/teams/me",
  "type": "auto",
  "category": "company",
  "includeDomains": ["example.com"],
  "excludeDomains": ["spam.example"],
  "contents": { "text": true },
  "probeMode": "team"
}
```

- Calls `POST <baseUrl><searchPath>` (default `/search`) with `x-api-key` when a key is set and `content-type: application/json`. Base URL is `https://api.exa.ai`.
- Request body: `{ query, numResults: limit, type, contents }`. `type` defaults to `auto` and `contents` defaults to `{"text": true}`. Optional config `category`, `includeDomains`, and `excludeDomains` are sent when set.
- Caller overflow fields from the request body for `type`, `category`, `includeDomains`, `excludeDomains`, `startPublishedDate`, `endPublishedDate`, `userLocation`, and `moderation` are forwarded when valid, and `contents` is forwarded when it is an object. These override config values. `api_key`/auth fields, `stream`, and `outputSchema` are never forwarded.
- Validation requires an http(s) base URL, paths that start with `/`, a `probeMode` of `"team"` or `"search"`, string arrays for domain filters, and an object for `contents`.
- Response mapping: `results` must be an array. Each item maps `url` to `url`, `title` to `title`, `text` to content, `publishedDate` to `publishedAt`, and numeric `score` when present. `description` uses `summary` when it is a string, otherwise the first `highlights` string, otherwise the serializer falls back to content. Metadata includes `author`, `id`, `favicon`, and `image` when present. Items without `url` are dropped, then results are sorted by numeric `score` descending when present and sliced to the request limit. Unscored items follow scored items in upstream order, ties preserve upstream order, and when no scores are present upstream order is preserved.
- `costDollars.total` is extracted as a finite number and recorded as `costUsd` on the request log and analytics when present. No fixed cost or `creditsUsed` is invented when Exa does not return one. Raw payloads and errors redact the API key.
- Non-2xx responses parse Exa error bodies (`requestId`, `error`, `tag`) and include the tag in messages such as `Exa returned 401 (INVALID_API_KEY): ...`. `402` classifies as `quota`, `401` as `auth`, `429` as `rate_limit`, `5xx` as `server`, and invalid JSON or missing `results` as `invalid_response`.
- Default probe: `probeMode: "team"` calls `GET <baseUrl><teamPath>` (default `/websets/v0/teams/me`) with `x-api-key` and expects a JSON object. It does not consume search credits. A `403` or `404` falls back to the lite search probe. Other failures classify normally, and the key is redacted in the probe body and error.
- `probeMode: "search"` posts `{"query": "web search router health check", "numResults": 1, "type": "lite"}` to the search path, validates `results` is an array, and may consume one search.
- The dedicated provider records no credit snapshot because Exa has no credit snapshot endpoint. The generic `exa` preset remains available for custom configs with its own header and body mapping.

### Tavily

```json
{
  "searchPath": "/search",
  "usagePath": "/usage",
  "searchDepth": "basic",
  "topic": "general",
  "includeAnswer": "basic",
  "includeRawContent": "markdown",
  "includeImages": false,
  "includeUsage": true,
  "includeDomains": ["example.com"],
  "excludeDomains": ["spam.example"],
  "probeMode": "usage"
}
```

- Calls `POST <baseUrl><searchPath>` (default `/search`) with `content-type: application/json` and `Authorization: Bearer <key>` when a key is set. Base URL is `https://api.tavily.com`.
- Request body: `{ query, max_results, search_depth, include_usage }`, plus configured `topic`, `include_answer`, `include_raw_content`, `include_images`, `include_domains`, and `exclude_domains` when set. `max_results` is the request limit clamped to `1..20`. `search_depth` defaults to `basic`; `include_usage` defaults to `true` so responses report `usage.credits`.
- Caller overflow fields from the request body for the documented snake_case params `search_depth`, `topic`, `max_results` (clamped to `1..20`), `include_answer`, `include_raw_content`, `include_images`, `include_image_descriptions`, `include_domains`, `exclude_domains`, `include_domains_mode`, `time_range`, `start_date`, `end_date`, `country`, `chunks_per_source`, `include_published_date`, `filter_by_published_date`, `max_age_hours`, `language`, `filter_by_language`, `include_favicon`, `auto_parameters`, `exact_match`, `include_usage`, and `safe_search` are forwarded when valid. Scalar values and string arrays are accepted per field. Auth fields, arbitrary keys, and query overrides are ignored.
- Validation requires an http(s) base URL, paths that start with `/`, `probeMode` set to `"usage"` or `"search"`, `searchDepth` in `basic`/`advanced`/`fast`/`ultra-fast`, `topic` in `general`/`news`/`finance`, boolean or allowed string values for `includeAnswer` and `includeRawContent`, booleans for `includeImages` and `includeUsage`, and arrays of strings for `includeDomains` and `excludeDomains`.
- Response mapping: `results` must be an array. Each item requires `url`; items without one are dropped. `title` maps to `title`, `content` maps to both `content` and `description` (Tavily has no separate description), string `raw_content` maps to `markdown`, `published_date` maps to `publishedAt`, and numeric `score` maps to `score`. Metadata includes `id` and `favicon` when present. Results are sorted by numeric `score` descending before slicing to the request limit, with unscored items after scored items in upstream order and stable ties.
- `usage.credits` is recorded as `creditsUsed` on the search response, adapter execution, and request log when it is a finite number. `costUsd` stays `null`; Tavily has no response-derived currency total.
- Non-2xx responses parse `detail` objects (`detail.error`), `detail` strings, `422` `detail` arrays of validation objects (`msg` fields), and top-level `error` or `message` fallbacks. Errors include status and text such as `Tavily returned 422: ...`. `401` classifies as `auth`, `402` as `quota`, `429` as `rate_limit`, `432` and `433` as `quota`, `434` as `rate_limit` (capacity), `5xx` as `server`, and other `4xx` as `client`. Invalid JSON or missing `results` returns `502` `invalid_response`. Upstream error bodies are sanitized and the API key is redacted from bodies, errors, and raw payloads.
- Successful routed searches consume Tavily credits: basic, fast, and ultra-fast searches use 1 credit, and advanced searches use 2.
- Default probe: `probeMode: "usage"` calls `GET <baseUrl><usagePath>` (default `/usage`) with `Authorization: Bearer <key>`. It is free and does not call `/search` or consume search credits, and Tavily limits it to 10 requests per 10 minutes. The response must be a JSON object with `key` and/or `account`. Credits prefer `key.limit - key.usage` when both are finite, otherwise `account.plan_limit - account.plan_usage`. `planCredits` comes from `key.limit` or `account.plan_limit`; `periodEnd` is `null`. A remaining balance of `0` or less is a `quota` probe failure that still returns `credits` and disables the provider on that probe. The probe updates the stored credit snapshot; healthy providers are not re-probed outside the normal health schedule, so the `/usage` rate limit is respected.
- `probeMode: "search"` posts `{"query": "web search router health check", "max_results": 1, "search_depth": "basic"}` to the search path, validates `results` is an array, and can consume 1 credit. It does not refresh the credit snapshot.
- All probe bodies are truncated to 2000 characters and redact the API key. The generic `tavily` preset remains available for custom configs; the dedicated `tavily` type adds validated request fields, richer result mapping, credit extraction, and the usage-aware probe.

### Generic REST

```json
{
  "auth": {
    "type": "bearer"
  },
  "search": {
    "method": "POST",
    "path": "/search",
    "body": {
      "query": "{{query}}",
      "max_results": "{{limit}}"
    },
    "resultsPath": "results",
    "fields": {
      "title": "title",
      "url": "url",
      "content": "content",
      "description": "content"
    }
  },
  "probe": {
    "method": "GET",
    "path": "/usage",
    "expectStatus": [200]
  }
}
```

#### `auth`

| Type | Behavior |
|---|---|
| `"none"` | No auth. |
| `"bearer"` | `Authorization: Bearer <key>`. |
| `"header"` | `<headerName>: <prefix><key>`; `headerName` defaults to `X-API-Key`. |
| `"query"` | `<queryParam>=<key>`; `queryParam` defaults to `api_key`. |
| `"basic"` | `Authorization: Basic base64(<username>:<key>)`; `username` defaults to `user`. |

#### `search`

| Key | Meaning |
|---|---|
| `method` | `"GET"` or `"POST"`; default `POST`. |
| `path` | Path appended to `baseUrl`; default `/search`. |
| `queryParam` | GET query parameter for the search text; default `q`. |
| `limitParam` | GET query parameter for the limit; optional. |
| `extraQuery` | Static query parameters, e.g. `{"format":"json"}` for SearXNG. |
| `body` | POST template. `{{query}}` and `{{limit}}` are substituted; exact `{{limit}}` becomes a number. |
| `headers` | Extra request headers. |
| `resultsPath` | Dot path to the results array; default `results`. |
| `fields` | Dot paths for `title`, `url`, `description`, `content`, `markdown`, `siteName`, `publishedAt`, `score`. Numeric `score` values are assumed higher-is-better. |

The URL field is required per result; items without one are dropped. When the configured `score` field maps to a finite number, results are sorted by it descending before slicing to the request limit. Non-numeric or missing scores come last in upstream order, and ties preserve upstream order. Arrays in content fields are joined with blank lines.

If the upstream JSON contains `creditsUsed`, `credits_used`, `usage.credits`, `usage.creditsUsed`, `data.creditsUsed`, or `data.credits_used`, the adapter records it as `creditsUsed` on the search response and request log. `costUsd` remains `null` for generic providers.

#### `probe`

| Key | Meaning |
|---|---|
| `method` | `GET`, `POST`, or `HEAD`; default `GET`. |
| `path` | Path appended to `baseUrl`. |
| `body` | POST probe body template. |
| `headers` | Extra probe headers. |
| `expectStatus` | Accepted status codes; default `[200]`. |
| `expectJsonPath` | Dot path that must exist in the response JSON. |

If `probe` is omitted entirely, the adapter issues a one-result search and verifies `resultsPath` is an array. That tests the search path but may cost credits.

#### Presets

`GET /api/providers/types` returns the generic presets the UI uses:

| Preset | Search | Auth | Probe |
|---|---|---|---|
| `tavily` | `POST /search`, `results` | Bearer | `GET /usage` |
| `brave` | `GET /res/v1/web/search`, `web.results` | `X-Subscription-Token` header | one-result search |
| `searxng` | `GET /search?format=json`, `results` | none | `GET /healthz` |
| `exa` | `POST /search`, `results` | Bearer | one-result search |
| `serper` | `POST /search`, `organic` | `X-API-KEY` header | one-result search |
| `duckduckgo` | `GET /`, related topics | none | HTTP 200 |
| `google-cse` | `GET /customsearch/v1`, `items` | `key` query | one-result search |
| `serpapi` | `GET /search.json`, `organic_results` | `api_key` query | one-result search |
| `searchapi` | `GET /api/v1/search`, `organic_results` | `api_key` query | one-result search |
| `scrapingdog` | `GET /google`, `organic_results` | `api_key` query | one-result search |
| `valueserp` | `GET /search`, `organic_results` | `api_key` query | one-result search |
| `zenserp` | `GET /api/v2/search`, `organic` | `apikey` query | one-result search |
| `kagi` | `GET /api/v0/search`, `data` | `Authorization: Bot` header | one-result search |
| `youcom` | `GET /v1/search`, `hits` | `X-API-Key` header | one-result search |
| `newsapi` | `GET /v2/everything`, `articles` | `X-Api-Key` header | one-result search |
| `gnews` | `GET /api/v4/search`, `articles` | `apikey` query | one-result search |
| `hackernews` | `GET /api/v1/search`, `hits` | none | one-result search |
| `github` | `GET /search/repositories`, `items` | optional Bearer | `GET /rate_limit` |
| `stackexchange` | `GET /2.3/search/advanced`, `items` | optional `key` query | `GET /2.3/info` |
| `reddit` | `GET /search.json`, `data.children` | none | one-result search |
| `crossref` | `GET /works`, `message.items` | none | one-result search |
| `semantic-scholar` | `GET /graph/v1/paper/search`, `data` | optional `x-api-key` | one-result search |
| `google-books` | `GET /books/v1/volumes`, `items` | optional `key` query | one-result search |
| `custom` | `POST /search`, `results` | none | one-result search |

SearXNG instances must enable JSON output (`search.formats: [html, json]`); otherwise `/search?format=json` returns `403`. Google Programmable Search also needs a `cx` Search Engine ID in both the search `extraQuery` and the probe path. DuckDuckGo is the Instant Answer API only; it returns related topics, not a full web result page. Reddit public JSON may be rate-limited or blocked. Presets that probe with a one-result search can consume credits. The `tavily` preset is kept for generic custom configs; prefer the dedicated `tavily` provider type for credit tracking and richer mapping.

### Adding an adapter

1. Add a value to `ProviderType` in `src/types.ts`.
2. Create `src/providers/<type>.ts` exporting a `ProviderAdapter`.
3. Implement `metadata`, `supports()`, `validate()`, `execute()`, and `probe()`.
4. Register it in `src/providers/registry.ts`.
5. Add a `ProviderTypeMark` icon mapping in `src/client/components/status.tsx`.
6. Add integration tests in `tests/integration/adapters.test.ts` using the mock upstream.
7. Add a row to the provider matrix in [`../README.md`](../README.md) and this doc.

The adapter contract:

```ts
interface ProviderAdapter {
  metadata: AdapterMetadata;
  supports(provider: ProviderRecord, operation: Operation, settings?: Settings): boolean;
  validate(input: ProviderInput): string[];
  execute(
    provider: ProviderRecord,
    request: Request,
    body: ArrayBuffer | null,
    operation: Operation,
    settings: Settings,
  ): Promise<AdapterExecution>;
  probe(provider: ProviderRecord, settings: Settings): Promise<ProbeResult>;
}
```

- `supports()` receives the current `Settings` as an optional third argument when called from routing. Existing two-argument adapters remain valid; Firecrawl uses the settings to gate non-search operations on `beta.firecrawlPassthrough` and ignores stale stored capabilities.
- `execute()` returns a raw upstream `Response` (Firecrawl search and beta passthrough) or a normalized `searchResponse` for the router to serialize into v1/v2. Non-search operations return a `501` unsupported failure before any fetch unless the Firecrawl beta passthrough is enabled.
- Normalize and order search results best-first before slicing to the request limit. Use `sortByMetric()` from `src/providers/shared.ts` for stable metric ordering; the serializer assigns `position` from the final order.
- `AdapterExecution.creditsUsed` and `AdapterExecution.costUsd` carry optional usage metadata for a successful routed request. The router records them on the `proxy_logs` row; if `creditsUsed` is absent it falls back to extracting a non-negative count from the final JSON response body (`creditsUsed`, `credits_used`, `usage.credits`, `usage.creditsUsed`, `data.creditsUsed`, `data.credits_used`).
- DeepSeek and OpenCode set `costUsd` on successful routed searches (`0.00075` and `0.01` USD) and do not report provider credits; the normalized v2 envelope emits `creditsUsed: 0`, which the router's body fallback logs for v2 and `/api/search` requests. Exa sets `costUsd` from response `costDollars.total` when present and does not set `creditsUsed` unless Exa returns one. Tavily sets `creditsUsed` from `usage.credits` when present and never invents `costUsd`. The generic adapter extracts `creditsUsed` from its upstream payload. Failed executions log usage as `null`.
- `probe()` must consume its response body and return `failureKind` so the health state machine can classify auth, quota, rate-limit, server, and network failures.
- Probes are not written to `proxy_logs`; only routed requests are logged and included in analytics. Probe outcomes update provider health and events instead.
- Never log or return the decrypted provider key.

## Gotchas & invariants

- **Base URLs never include `/v1` or `/v2`.** Paths are appended by the adapter or preserved from the incoming request. Trailing slashes are stripped by the provider store.
- **Firecrawl self-hosted may not expose team/billing routes.** `probeMode: "auto"` falls back to `/v0/health/readiness` when credit usage returns `404`.
- **Firecrawl probes do not validate auth in readiness mode.** Use `probeMode: "auto"`/`"credit"` with a Cloud key so the credit endpoint validates the key; a bad key will fail the probe.
- **DeepSeek probes, OpenCode search probes, SerpApi search probes, Exa search probes, and Tavily search probes cost money.** A one-result search is billed if successful. OpenCode bills $0.01 per successful search. Use DeepSeek `probeMode: "models"`, OpenCode `probeMode: "usage"`, SerpApi `probeMode: "account"`, Exa `probeMode: "team"`, or Tavily `probeMode: "usage"` for a free auth check while the provider is healthy or unknown; unhealthy OpenCode providers are probed through search so a passing usage check cannot re-enable a provider whose paid search path returns `402`. The SerpApi account probe is free and returns remaining searches; its search probe consumes one search. The Exa team probe is free and falls back to a one-result lite search when the team endpoint returns `403` or `404`; its search probe always consumes one search. The Tavily usage probe is free, refreshes the credit snapshot, and is limited to 10 requests per 10 minutes; its search probe consumes 1 credit. Healthy Tavily providers are not re-probed between normal health intervals. Probe spend does not appear in `/api/logs` or `/api/analytics` because probes are not request-logged.
- **Logged credits and cost come from different sources.** `creditsUsed` is extracted from provider response bodies (Firecrawl `creditsUsed`, Tavily and generic `usage.credits`, and similar keys), and SerpApi sets it to `1` per successful routed search; `costUsd` comes from `costDollars.total` for Exa when present, and fixed estimates for DeepSeek (`$0.00075`) and OpenCode (`$0.01`) per successful routed search. Tavily never sets `costUsd`. Failed requests and responses with no numeric credit field stay `null`; analytics sums treat `null` as 0. Normalized v2 search envelopes set `creditsUsed: 0` when an adapter omits it, so DeepSeek, OpenCode, and Exa v2 or `/api/search` rows log `creditsUsed: 0` while v1 rows log `null`.
- **Generic preset mapping is path-based, not schema-based.** If a provider changes its response shape, update `resultsPath`/`fields`; no code change is needed.
- **A generic provider with no `search` config is rejected.** Use the `custom` preset or send a complete `search` object.
- **Capabilities are derived from the adapter, not from config.** Every adapter, including Firecrawl, declares `search` only by default. Changing `config` cannot enable non-search operations, and stale stored Firecrawl capability rows are normalized to `["search"]` on database open. Firecrawl non-search routing is gated at runtime by `beta.firecrawlPassthrough`; it ignores stale stored capability rows and defaults to off.
- **Provider keys are encrypted, but the adapter receives plaintext.** Keep `execute()`/`probe()` free of logging; use `src/utils.ts` redaction helpers if you add diagnostics.
- **`apiKey` is optional in validation for every type.** The adapter will send an unauthenticated request; the provider will usually return `401`, and the health state machine will auto-disable it after the configured threshold.
- **Changing a provider's type resets capabilities to the new adapter's metadata.** The old config JSON is replaced by the form's default when the UI changes type; review it before saving.

## Related docs

- [`architecture.md`](architecture.md) — routing and health state machine.
- [`api.md`](api.md): provider management endpoints and routed request auth.
- [`testing.md`](testing.md) — mock upstream and adapter tests.
- [`../README.md`](../README.md) — provider matrix and quick start.
