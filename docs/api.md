# HTTP API: Search and Management

## Overview

The router exposes three surfaces:

1. **Firecrawl-compatible search**: `/v1/search`, `/v2/search`, `/api/search`, and `/search`.
2. **Unified search**: `POST /api/search` and `GET /api/search?q=...`, returning a v2-shaped envelope with router metadata for non-Firecrawl providers.
3. **Management API**: providers, settings, auth, users, keys, logs, analytics, health, and overview data used by the dashboard.

All JSON. All responses include `cache-control: no-store` on management and routed paths. Routed responses include `x-router-*` headers. Every provider supports search by default; non-search operations return `501` unless the opt-in `beta.firecrawlPassthrough` setting restores legacy Firecrawl passthrough. Authentication rules are described below.

## Key files

| File | Purpose |
|---|---|
| `src/app.ts` | All HTTP routes, auth middleware, routed search handler, static assets. |
| `src/router.ts` | Operation detection, failover, response headers, request logging. |
| `src/providers/search.ts` | v1/v2 search response envelopes. |
| `src/providers/firecrawl.ts` | Firecrawl search adapter with opt-in beta passthrough and `/api/search` bridge. |
| `src/apikeys.ts` | Key validation, scopes, scope updates, revocation. |
| `src/auth.ts` | Sessions, login, setup, password changes. |
| `src/ratelimit.ts` | Sliding-window limiter and headers. |
| `src/logger.ts` | Log query filters, stats, analytics aggregation. |
| `tests/integration/auth-api.test.ts` | Auth/key enforcement and scope-update contract. |
| `tests/integration/settings-logs-api.test.ts` | Management API and log contract. |
| `tests/integration/analytics-api.test.ts` | Analytics aggregation, filters, buckets, and auth contract. |

## How it works

### Authentication

| State | Dashboard APIs | Routed search |
|---|---|---|
| `auth.enabled = false` | Open; requests act as `system` admin | Anonymous allowed; a supplied router key is still validated |
| `auth.enabled = true` | Session cookie required; mutations require `admin` | Valid router API key required |

Session cookie: `wsr_session` (legacy `fc_session` is accepted). Cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` when the request is HTTPS or `x-forwarded-proto: https`.

Router key headers:

```http
Authorization: Bearer wsr_...
x-api-key: wsr_...
```

Legacy `fr_` keys continue to validate. New keys are `wsr_` plus 48 hex characters. Keys are hashed with SHA-512; the plaintext is returned only once at creation.

Scopes:

| Scope | Allows |
|---|---|
| `*` | Every operation |
| `search` | Search paths |
| `scrape` | Scrape paths |
| `crawl` | Crawl paths |
| `map` | Map paths |
| `extract` | Extract paths |
| `batch_scrape` | Batch scrape paths |

Scopes are checked before rate limiting and routing. All adapters support `search` only by default, so non-search paths return `501` once the scope check passes unless the Firecrawl beta passthrough setting is enabled. Historical scopes (`scrape`, `crawl`, `map`, `extract`, `batch_scrape`) remain valid for existing keys and policy updates. `proxy` operations (unrecognized `/v1/*` or `/v2/*` paths) require `scrape` or `crawl`, or `*`.

Scopes can be updated on an active key without reissuing it via `PATCH /api/keys/:id` (admin) or `PATCH /api/keys/mine/:id` (user). The body requires a non-empty array of known scope names; `*` normalizes to `["*"]`, duplicates are removed, and changes apply to the next routed request. See [API keys](#api-keys) for validation and error codes.

### Search routes

| Route | Operation | Response shape |
|---|---|---|
| `POST /v1/search` | `search` | Firecrawl v1: `{ success, data: [...] }` |
| `POST /v2/search` | `search` | Firecrawl v2: `{ success, data: { web: [...] }, creditsUsed, id }` |
| `POST /api/search` | `search` | Firecrawl v2 shape plus `router` metadata (non-Firecrawl) |
| `GET /api/search?q=...&limit=...` | `search` | Same as `/api/search` |
| `POST /search` | `search` | Same as `/api/search` |

All providers support `search` by default. Search requests to non-Firecrawl providers are normalized into the version of the incoming path; `/api/search` always uses v2. Normalized results are ordered best-first by the provider adapter before the request limit is applied, and `position` is assigned `1..n` from that final order. Firecrawl search responses are not normalized, reordered, or renumbered. Firecrawl `/api/search` and `/search` requests bridge to upstream `/v2/search`.

Non-search paths are still detected as their historical operations for scope checks, logs, and analytics, but return `501` because no provider supports them by default. This includes `/v1/scrape`, `/v2/scrape`, `/v1/crawl`, `/v2/crawl`, `/v2/map`, `/v1/extract`, `/v2/batch/scrape`, and unknown `/v1/*` or `/v2/*` proxy paths. When `beta.firecrawlPassthrough` is `true`, Firecrawl providers support and pass through these non-search `/v1/*` and `/v2/*` paths with their legacy behavior; other provider types remain search-only. Stored Firecrawl capabilities remain `["search"]` in either case.

Example:

```bash
curl -X POST http://localhost:8123/api/search \
  -H 'content-type: application/json' \
  -d '{"query":"web search routing","limit":5}'
```

```json
{
  "success": true,
  "id": "uuid",
  "data": {
    "web": [
      {
        "url": "https://example.com",
        "title": "Example",
        "description": "Result description",
        "position": 1,
        "markdown": "Optional content",
        "metadata": { "sourceURL": "https://example.com" }
      }
    ]
  },
  "creditsUsed": 0,
  "router": {
    "providerId": "deepseek",
    "providerType": "deepseek",
    "attempts": [
      {
        "providerId": "deepseek",
        "providerType": "deepseek",
        "priority": 100,
        "phase": "primary",
        "ok": true,
        "statusCode": 200,
        "latencyMs": 412,
        "error": null,
        "failureKind": null
      }
    ],
    "latencyMs": 415,
    "requestId": "uuid"
  }
}
```

Firecrawl search responses are not re-serialized or reordered. A `/v2/search` request sent to Firecrawl returns Firecrawl's exact body, including `creditsUsed`, `id`, and result order.

### Router response headers

| Header | Meaning |
|---|---|
| `x-router-request-id` | UUID for this routed request; matches the log row. |
| `x-router-provider` | Provider ID that served the response (or last attempted on failure). |
| `x-router-provider-type` | Provider type. |
| `x-router-attempts` | Number of provider attempts. |
| `x-router-latency-ms` | Total router time including failover. |
| `x-ratelimit-limit` | Requests/minute limit. |
| `x-ratelimit-remaining` | Remaining in the current window. |
| `x-ratelimit-reset` | Unix seconds when the window resets. |

### Error responses

Router-generated errors are JSON:

```json
{
  "success": false,
  "error": "All providers failed",
  "attempts": [ ... ]
}
```

| Status | Meaning |
|---|---|
| `400` | Invalid request body, query, provider payload, or settings. |
| `401` | Missing/invalid/revoked router key, expired session, or missing authentication. |
| `403` | Valid key/session but insufficient scope/role. |
| `404` | Management resource not found, or upstream client error. |
| `409` | Auth setup required or duplicate provider ID. |
| `413` | Request body larger than 25 MB. |
| `429` | Router rate limit exceeded. |
| `501` | No enabled provider supports the operation. Adapters support `search` only by default, so non-search operations return `501` unless the Firecrawl beta passthrough setting is enabled. |
| `502` | All providers failed with provider-caused errors. |
| `503` | No providers configured/enabled, or no healthy providers with last-resort disabled. |

Client errors from upstream (`400`, `422`, etc.) are returned unchanged when they stop the chain. `404`/`405` are tried against the next provider first; if every provider returns them, the last upstream response is returned.

### Management endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/_router/health` | public | Router status and sanitized provider health; `503` when down |
| `GET` | `/api/auth/state` | public | Auth enabled, users exist, current user, needs setup |
| `POST` | `/api/auth/login` | public | Login; sets session cookie |
| `POST` | `/api/auth/logout` | public | Clear session |
| `POST` | `/api/auth/setup` | public if no users | Create first admin; optional `enableAuth` |
| `POST` | `/api/auth/enable` | admin | Enable/disable auth; creates admin when no users exist; with existing users requires valid admin credentials and does not enable on failure |
| `POST` | `/api/auth/password` | user | Change own password |
| `GET` | `/api/users` | admin | List users |
| `POST` | `/api/users` | admin | Create user |
| `POST` | `/api/users/:id/password` | admin | Reset a user's password |
| `DELETE` | `/api/users/:id` | admin | Delete a user (last admin protected) |
| `GET` | `/api/providers/types` | user | Adapter metadata and generic presets |
| `GET` | `/api/providers` | user | List providers with stats, no secrets |
| `POST` | `/api/providers` | admin | Create provider |
| `GET` | `/api/providers/:id` | user | Get provider |
| `PUT`/`PATCH` | `/api/providers/:id` | admin | Update provider; omit `apiKey` to keep, `""` to clear |
| `DELETE` | `/api/providers/:id` | admin | Delete provider and its events |
| `POST` | `/api/providers/:id/test` | admin | Run a provider-specific probe |
| `POST` | `/api/providers/:id/enable` | admin | Enable manually; health becomes `unknown` |
| `POST` | `/api/providers/:id/disable` | admin | Disable manually; excluded from routing |
| `POST` | `/api/providers/reorder` | admin | Body `{ ids: [...] }` in desired order; rewrites priorities |
| `GET` | `/api/providers/:id/events` | user | Provider state-transition history |
| `GET` | `/api/events` | user | Recent events across providers |
| `GET` | `/api/settings` | user | Full settings object |
| `GET` | `/api/settings/schema` | user | Field schema and defaults |
| `PATCH` | `/api/settings` | admin | Grouped or flat partial update, validated |
| `POST` | `/api/settings/reset` | admin | Restore defaults (auth returns to disabled and beta Firecrawl passthrough returns to off) |
| `POST` | `/api/health/check` | admin | Probe all due providers immediately |
| `GET` | `/api/meta` | public | Version, port, host, uptime |
| `GET` | `/api/overview` | user | Providers, route, stats, events, settings, meta |
| `GET` | `/api/logs` | user | Paginated request logs |
| `GET` | `/api/logs/stats` | user | Totals, error rate, p50/p95, per provider |
| `GET` | `/api/logs/timeseries` | user | Minute buckets (`minutes`, `bucket`) |
| `GET` | `/api/logs/timeseries/daily` | user | Daily buckets (`days`) |
| `GET` | `/api/logs/timeseries/weekly` | user | Weekly buckets (`weeks`) |
| `GET` | `/api/logs/source-totals` | user | Request totals per provider |
| `GET` | `/api/analytics` | user | Usage analytics from `proxy_logs` (summary, breakdowns, zero-filled series) |
| `GET` | `/api/keys` | admin | All API keys, no hashes |
| `POST` | `/api/keys` | admin | Create key (`name`, optional `user_id`, `scopes`) |
| `PATCH` | `/api/keys/:id` | admin | Update scopes on an active key |
| `DELETE` | `/api/keys/:id` | admin | Revoke key |
| `GET` | `/api/keys/mine` | user | Current user's keys |
| `POST` | `/api/keys/mine` | user | Create key for current user |
| `PATCH` | `/api/keys/mine/:id` | user | Update scopes on an owned active key |
| `DELETE` | `/api/keys/mine/:id` | user | Revoke own key |

### API keys

`POST /api/keys` (admin) creates a key with `{ name?, user_id?, scopes? }`; `POST /api/keys/mine` (user) creates one for the current user. Creation returns the plaintext `key` once plus the key row. Missing `scopes` defaults to `["*"]`, and `*` anywhere normalizes to `["*"]`.

`PATCH /api/keys/:id` (admin) and `PATCH /api/keys/mine/:id` (user, own active keys only) accept `{ "scopes": [...] }` and return the updated key row with no plaintext secret.

| Condition | Status | Error |
|---|---|---|
| Body is not an object, `scopes` is missing/not an array, or contains non-strings | `400` | `scopes must be an array of strings` |
| `scopes` is empty | `400` | `At least one scope is required` |
| Unknown scope name | `400` | `Invalid API key scope: <names>` |
| Key does not exist, is revoked, or is owned by another user on the `mine` route | `404` | `Key not found or already revoked` |

On success, duplicate scopes are removed and any `*` collapses the stored scopes to `["*"]`. Updates apply to the next proxied request because scope checks read the key row on each request. With auth enabled, a non-admin calling the admin route gets `403` and an unauthenticated call gets `401`.

### Provider payload

```json
{
  "id": "deepseek",
  "name": "DeepSeek Search",
  "type": "deepseek",
  "baseUrl": "https://api.deepseek.com",
  "apiKey": "sk-...",
  "priority": 10,
  "enabled": true,
  "config": { "needContent": true, "probeMode": "search" },
  "probeIntervalSeconds": null
}
```

Responses never include `apiKey`; they include `apiKeySet` and `apiKeyHint` (last four characters). `id` is immutable after creation. Duplicate explicit IDs return `400` with an `issues` array.

Firecrawl, SerpApi, and Tavily providers include the latest credit snapshot from their health probe: `creditsRemaining`, `creditsPlan`, `creditsPeriodEnd`, and `creditsCheckedAt`. These are `null` until a credit probe succeeds, and are cleared when a provider stops being Firecrawl, SerpApi, or Tavily or its API key is removed. SerpApi defaults to the free `/account` probe, where credits are remaining plan searches and the plan is the monthly search allowance. Tavily defaults to the free `/usage` probe, where credits are remaining plan credits computed from `key.limit - key.usage` or the account fallback, `creditsPlan` is the key limit or account plan limit, and `creditsPeriodEnd` stays `null`. `POST /api/providers/:id/test` includes the probe's `credits` object.

OpenCode providers include a `billing` snapshot: `balanceUsd`, `availableUsd`, `spendUsd`, `range`, `webSearchRequests`, `webSearchSpendUsd`, `billingMode`, `mode`, and `checkedAt`. Spend requires Usage read; the balance fields stay `null` when the key lacks Billing read. `POST /api/providers/:id/test` includes the probe's `billing` object. The dashboard surfaces only `webSearchSpendUsd` (the spend this service causes); `spendUsd` (the workspace total, including inference) remains in the payload for consumers that want it.

Exa providers do not store a credit snapshot. Successful Exa searches record `costDollars.total` from the upstream response as `costUsd` when present.

### Settings payload

Grouped:

```json
{
  "routing": { "failureThreshold": 3, "healthCheckIntervalSeconds": 300 },
  "logging": { "retentionDays": 90 },
  "rateLimit": { "enabled": true, "rpm": 60 },
  "beta": { "firecrawlPassthrough": false }
}
```

Flat keys are also accepted:

```json
{ "routing.failureThreshold": 3, "beta.firecrawlPassthrough": true }
```

`beta.firecrawlPassthrough` is a boolean that defaults to `false`. The schema endpoint lists it as path `beta.firecrawlPassthrough`, group `beta`, label `Legacy Firecrawl passthrough (beta)`, with `default: false`. When `true`, Firecrawl routes restore legacy passthrough for scrape, crawl, map, extract, batch scrape, and proxy paths; `/v1/search`, `/v2/search`, `/api/search`, and `/search` stay unchanged. When `false`, non-search operations return `501` with zero upstream requests. The switch applies on the next request, persists in SQLite, and resets to `false` with `POST /api/settings/reset`.

Unknown keys, out-of-range numbers, and wrong types return `400` with `issues`. Enabling auth via this endpoint when no users exist returns `409` with `needsSetup: true`; use `POST /api/auth/enable` with credentials or `POST /api/auth/setup`.

### Logs

`GET /api/logs` query parameters:

| Parameter | Meaning |
|---|---|
| `limit` | 1–500, default 50 |
| `offset` | ≥ 0 |
| `provider_id` | Provider ID |
| `key_id` | Router API key ID |
| `operation` | `search`, `scrape`, `crawl`, `map`, `extract`, `batch_scrape`, `proxy` (historical values remain filterable) |
| `status` | Numeric status, or `error` for null/≥400/error rows |
| `search` | Substring match in path/body/response/error |
| `from`, `to` | `YYYY-MM-DD HH:MM:SS` UTC |

Time-series endpoints cap total buckets at 300. `GET /api/logs/timeseries?minutes=1440&bucket=1` returns `400`; use a larger bucket.

Each log row includes `creditsUsed`, `costUsd`, `keyName`, `keyPrefix`, and `keyUsername`. `creditsUsed` and `costUsd` are `null` when unknown (including failed requests, providers without an estimate, and rows logged before the columns existed). `keyName`, `keyPrefix`, and `keyUsername` are joined at query time from `api_keys` and `users`, not stored on `proxy_logs`; they are `null` when the key or user no longer exists. Keys created while auth is off belong to the hidden `system` user, so `keyUsername` is `"system"`.

### Analytics

`GET /api/analytics` aggregates `proxy_logs` for the requested range and filters. Any authenticated session can call it when auth is enabled; results are not narrowed to the caller's own keys. All filter parameters combine with AND.

| Parameter | Meaning |
|---|---|
| `from`, `to` | Range bounds. Accepts `YYYY-MM-DD HH:MM:SS` SQLite UTC, ISO 8601 with optional `Z` or offset, or `YYYY-MM-DD` (date-only bounds use `00:00:00` for `from` and `23:59:59` for `to`, UTC). Defaults: last 7 days ending now. Returned in `range` as SQLite UTC strings. |
| `bucket` | `hour` or `day`. Defaults to `hour` when the span is 48 hours or less, otherwise `day`. |
| `key_id` | Exact API key ID. |
| `user_id` | Key owner user ID, matched through the joined `api_keys` row. |
| `provider_id` | Provider ID (`provider_id` or legacy `endpoint_id`). |
| `operation` | `search`, `scrape`, `crawl`, `map`, `extract`, `batch_scrape`, or `proxy`; null operation rows count as `proxy`. Historical rows retain their original operation values. |

Invalid dates or `from > to` return `400` with `{ "error": "Invalid date range" }`. Invalid `bucket` values return `400` with `{ "error": "Invalid bucket" }`. Ranges that span more than 400 buckets (inclusive) return `400` with `{ "error": "Too many buckets requested; use a larger bucket or narrower range" }`.

Response fields:

| Field | Contents |
|---|---|
| `range` | Normalized `{ from, to, bucket }` actually used. |
| `summary` | `requests`, `successCount`, `errorCount`, `credits`, `costUsd`, and `keyCount` (distinct non-null key IDs). |
| `byKey[]` | `keyId`, `keyName`, `keyPrefix`, `userId`, `username`, `requests`, `successCount`, `errorCount`, `credits`, `costUsd`, `lastRequestAt`. Anonymous rows have all-null identity fields; deleted-key rows keep `keyId` with `keyName`, `keyPrefix`, `userId`, and `username` null. |
| `byUser[]` | `userId`, `username`, `requests`, `successCount`, `errorCount`, `credits`, `costUsd`, `keyCount`. Anonymous rows use `userId: null` and `keyCount: 0`. |
| `byOperation[]` | `operation`, `requests`, `successCount`, `errorCount`, `credits`, `costUsd`. |
| `byProvider[]` | `providerId`, `providerType`, `requests`, `successCount`, `errorCount`, `credits`, `costUsd`. |
| `byKeyOperation[]` | `keyId`, `operation`, `requests`, `credits`, `costUsd`. |
| `byKeyProvider[]` | `keyId`, `providerId`, `providerType`, `requests`, `credits`, `costUsd`. |
| `series` | `{ bucket, buckets[] }`; each bucket is `{ time, requests, credits, costUsd, keys }`. `time` is the bucket start in ISO UTC. `keys` maps key IDs (or `"__anonymous__"` when the row has no key) to `{ requests, credits, costUsd }`. |

Computation and grouping:

- `requests` counts matching rows.
- `successCount` counts rows with `response_status` from 200 to 299.
- `errorCount` counts rows with `response_status >= 400` or a non-null `error`.
- `credits` is `SUM(credits_used)` with `NULL` treated as 0; `costUsd` is `SUM(cost_usd)` with `NULL` treated as 0.
- `series.buckets` is zero-filled from the bucket containing `from` through the bucket containing `to`; bucket totals sum the per-key entries in `keys`, and anonymous rows use the key `"__anonymous__"`.
- Key/user metadata comes from `LEFT JOIN api_keys` and `LEFT JOIN users`, so requests made with deleted keys or users stay in totals and breakdowns with `null` names. A `user_id` filter matches only rows whose joined key still exists.
- Breakdown arrays are sorted by `credits` descending, then `requests` descending, then label/key ID.

## Gotchas & invariants

- **A supplied but invalid router key gets `401` even when auth is disabled.** Anonymous traffic is allowed only when no key is supplied.
- **`Authorization` is never forwarded upstream.** Firecrawl adapters strip `authorization`, `x-api-key`, `cookie`, and hop-by-hop headers, then inject the provider key.
- **`/v1/search` and `/v2/search` are not shape-compatible.** Non-Firecrawl providers are normalized per route; `/api/search` is always v2.
- **`/api/search` with Firecrawl returns Firecrawl’s v2 response, not the unified `router` metadata envelope.** The bridge calls `/v2/search` and returns the upstream body.
- **Search is the only routed operation by default.** Every adapter declares `search` only. Non-search paths are classified for historical scopes, logs, and analytics, but return `501` before any upstream request unless the opt-in `beta.firecrawlPassthrough` setting restores legacy Firecrawl passthrough at runtime. Stored capabilities stay `["search"]`.
- **Management mutations are admin-only when auth is enabled.** Regular users can read providers, settings, logs, and overview, and manage their own keys.
- **Provider deletion leaves request logs.** Logs keep the provider ID after the provider is gone; stats may show IDs with no provider row.
- **Rate limiting happens before routing.** A `429` never reaches an upstream provider. Anonymous callers are keyed by client IP (`ip:<address>`).
- **Request bodies are capped at 25 MB.** The cap is checked from `content-length` and again after buffering.
- **`/api/auth/login` is not rate-limited.** Put a reverse proxy in front of public deployments.
- **CORS is not enabled.** The dashboard is same-origin; browser clients on another origin need a proxy or a CORS layer.
- **`/api/settings/reset` disables auth and beta Firecrawl passthrough.** If you reset while relying on auth, re-enable it before leaving; non-search Firecrawl paths are blocked again immediately.
- **`/api/keys` returns the plaintext key only in the creation response.** No endpoint can retrieve it later, including the scope-update PATCH routes.
- **Keys can be created while authentication is off.** They are owned by a hidden `system` user that is excluded from `/api/users` and `hasUsers`. The owner keeps the key valid when authentication is enabled later; it cannot log in.
- **Credits come from provider responses; DeepSeek and OpenCode cost is fixed, Exa cost is response-derived, Tavily credits are response-derived.** `creditsUsed` is extracted from the final response body (`creditsUsed`, `credits_used`, `usage.credits`, `usage.creditsUsed`, `data.creditsUsed`, `data.credits_used`), so Firecrawl v2 search reports its `creditsUsed`, and Tavily and generic adapters report `usage.credits`. SerpApi logs `creditsUsed: 1` per successful routed search. DeepSeek and OpenCode do not report provider credits; they log fixed `costUsd` estimates of `$0.00075` and `$0.01` per successful routed search. Exa logs `costUsd` from response `costDollars.total` when present and does not set `creditsUsed` unless the response returns one. Tavily logs `creditsUsed` from `usage.credits` when present and never sets `costUsd`. Failed requests and responses with no numeric credit field stay `null`; analytics sums treat `null` as 0. The normalized v2 envelope always sets `creditsUsed` (to `0` when an adapter omits it), so DeepSeek, OpenCode, and Exa v2 or `/api/search` rows log `creditsUsed: 0` while v1 rows log `null`.
- **Analytics is derived from retained `proxy_logs` rows.** Log cleanup deletes rows older than `logging.retentionDays` at startup and hourly; `/api/analytics` reads no other store, so older windows contain only surviving rows (or zeros). Deleting a key or user keeps request logs via LEFT JOIN with null names.

## Related docs

- [`architecture.md`](architecture.md) — routing and health internals.
- [`providers.md`](providers.md) — provider config and adapter behavior.
- [`testing.md`](testing.md) — API integration tests.
- [`../README.md`](../README.md) — quick start and first search.
