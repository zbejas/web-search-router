# Routing and Health — Architecture

## Overview

Web Search Router is a Bun/Elysia service that fronts multiple web search providers. It exposes Firecrawl-compatible search paths `/v1/search`, `/v2/search`, `/api/search`, and `/search`, selects a provider by priority and health, fails over on provider-caused errors, and keeps a SQLite record of every attempt. Every provider adapter supports `search` by default; non-search operations return `501` before any upstream call unless the opt-in `beta.firecrawlPassthrough` setting restores legacy Firecrawl passthrough at runtime. A browser dashboard edits the same state the router reads on the next request.

The router is deliberately state-based, not connection-based: provider health, priorities, configuration, auth, and policy all live in SQLite. The only in-memory state is the rate-limit window and the probe scheduler's in-flight guard.

## Key files

| File | Purpose |
|---|---|
| `src/index.tsx` | CLI entry; parses `--port`, `--host`, `--data-dir`; starts the app and background jobs; handles shutdown. |
| `src/app.ts` | `createRuntime()` and `createApp()`; HTTP routes, auth middleware, routed search handler, management API, static assets. |
| `src/config.ts` | CLI parsing, runtime paths, version, data-directory creation. |
| `src/db.ts` | SQLite schema creation, in-place migrations, legacy `proxy.db` copy. |
| `src/types.ts` | Shared provider, routing, log, analytics, settings, auth, and adapter result types. |
| `src/settings.ts` | Typed settings schema, defaults, validation, grouped/flat patch handling, persistence. |
| `src/crypto.ts` | `SecretBox` AES-256-GCM encryption and key hints. |
| `src/migration.ts` | Imports legacy `endpoints.json` and `settings.json`; renames migrated files. |
| `src/router.ts` | Operation detection, candidate ordering, adapter execution, failover, response materialization, usage extraction, request logging. |
| `src/health.ts` | Probe scheduling, due-provider selection, bounded concurrency, manual tests, recovery transitions. |
| `src/logger.ts` | Redacted request/response logging, query filters, analytics aggregation, stats, time series, retention cleanup. |
| `src/auth.ts` | Users, sessions, login/logout, password changes, setup, cookie handling. |
| `src/apikeys.ts` | Router API key generation, SHA-512 hashing, scope validation and in-place scope updates, revocation. |
| `src/ratelimit.ts` | In-memory sliding-window limiter keyed by API key or client IP. |
| `src/providers/registry.ts` | Adapter map and metadata used by the UI/API. |
| `src/providers/store.ts` | Provider CRUD, secret encryption/decryption, health transitions, event history, request stats. |
| `src/providers/types.ts` | `ProviderAdapter` contract and adapter metadata/result types. |
| `src/providers/shared.ts` | Shared adapter helpers: search parsing, stable result sorting, status classification, timed fetch, hints. |
| `src/providers/firecrawl.ts` | Firecrawl search adapter with opt-in beta passthrough, `/api/search` bridge, readiness/credit probes. |
| `src/providers/deepseek.ts` | DeepSeek `POST /v1/tools/search` adapter. |
| `src/providers/opencode.ts` | OpenCode Console `POST /console/api/websearch` adapter. |
| `src/providers/serapi.ts` | SerpApi `GET /search.json` adapter with free `/account` credit probe. |
| `src/providers/exa.ts` | Exa `POST /search` adapter with team info and lite search probes. |
| `src/providers/tavily.ts` | Tavily `POST /search` adapter with free `/usage` credit probe and search probe. |
| `src/providers/generic.ts` | Configurable REST search adapter with presets and probe config. |
| `src/providers/search.ts` | Firecrawl v1/v2 search response normalization. |

## How it works

### Startup

```text
src/index.tsx
  parseArgs()
  createRuntimeConfig()
  createRuntime():
    openDatabase()          -> copy proxy.db to router.db if needed, migrate schema
    SecretBox.open()        -> read or create data/master.key (0600)
    SettingsService()       -> seed defaults, load persisted settings
    migrateLegacySettings()
    ProviderStore()
    migrateLegacyProviders()
    Logger / AuthService / KeyService / RateLimitService
    RouterService / HealthService
  createApp(runtime)
  app.listen()
  startBackgroundJobs()     -> health.start(), hourly log cleanup
```

`createRuntime()` is exported so tests can construct an isolated runtime against a temp directory. `createApp()` is separate so tests can use `app.handle(new Request(...))` without binding a port.

### Request flow

```text
client
  -> Elysia route (/v1/*, /v2/*, /api/search, /search)
  -> derive auth state from cookie(s)
  -> handleProxy():
       parse router API key (Authorization Bearer wsr_/fr_ or x-api-key)
       validate key + operation scope
       require key when auth.enabled
       rate-limit by key or client IP
       enforce 25 MB request body cap
       buffer body once
  -> RouterService.route():
       detectOperation(path)
       load providers, decrypt keys
       orderCandidates(providers, operation, settings): enabled + adapter.supports(provider, operation, settings) + priority
       primary phase: health !== unhealthy
       last-resort phase: health === unhealthy (if enabled)
       adapter.execute() with current settings and remaining total budget
       success -> recordSuccess(), materialize response
       failure -> recordFailure() when provider-caused, continue or stop
  -> finalize(): buffer response, extract usage on success, add x-router-* headers, write one log row
  -> client
```

Only successful routed requests carry usage metadata. `RouterService.finalize()` reads `creditsUsed` and `costUsd` from the adapter execution and, when `creditsUsed` is absent, parses the final JSON response body with `extractCreditsUsed()` (top-level `creditsUsed`/`credits_used`, `usage.credits`/`usage.creditsUsed`, or `data.creditsUsed`/`data.credits_used`). Failed requests log both fields as `null`. Health and manual probes update provider state and events through `ProviderStore.recordProbe()` and are not written to `proxy_logs`, so they do not appear in logs or analytics.

`detectOperation()` maps `/v1/search`, `/v2/search`, `/search`, and `/api/search` to `search`. It still classifies `/v1/scrape`, `/v2/crawl/:id`, `/v2/map`, `/v1/extract`, `/v2/batch/scrape`, and unknown `/v1/*` and `/v2/*` paths as their historical operation values for scopes, logs, and analytics. Because every adapter supports `search` only by default, those requests return `501` before any upstream call. When `beta.firecrawlPassthrough` is on, Firecrawl `supports()` accepts `scrape`, `crawl`, `map`, `extract`, `batch_scrape`, and `proxy` at runtime and `execute()` restores the legacy passthrough; other adapters still return unsupported.

### Candidate ordering

`orderCandidates(providers, operation, settings?)` returns:

| Bucket | Rule | Order |
|---|---|---|
| `primary` | `enabled`, adapter supports operation, health is `healthy` or `unknown` | priority desc, then name |
| `lastResort` | `enabled`, adapter supports operation, health is `unhealthy` | priority desc, then name |
| `supporting` | both buckets combined | priority desc |

Manually disabled providers (`enabled = false`) never enter either bucket. `priority` is higher-wins: `100` is tried before `10`. The current `Settings` are forwarded to `adapter.supports(provider, operation, settings)`; direct calls without settings default to beta off. Firecrawl ignores stored `provider.capabilities` and checks `beta.firecrawlPassthrough` at runtime, so stale capability rows cannot block or enable non-search passthrough.

### Failure classification

Adapters return a `failureKind`; the router decides whether to count it against the provider and whether to continue.

| Kind | Typical status | Counts against provider | Continues to next provider |
|---|---|---|---|
| `network` | none | yes | yes |
| `timeout` | 408 / abort | yes | yes |
| `auth` | 401, 403 | yes | yes |
| `quota` | 402 | yes | yes |
| `rate_limit` | 429 | yes | yes |
| `server` | 5xx | yes | yes |
| `invalid_response` | 2xx with unusable body | yes | yes |
| `client` | 400, 404, 405, 422 | no | 404/405 yes; other 4xx stops |
| `unsupported` | adapter mismatch | no | no |

A client error is returned to the caller unchanged when it stops the chain. If every provider fails and the last failure is a client error, that upstream response is returned; otherwise the router returns a `502` with `error: "All providers failed"` and the attempt list.

### Health state machine

```text
unknown --success--> healthy
healthy --failureThreshold consecutive failures--> unhealthy
healthy --quota failure (402 or exhausted credits)--> unhealthy
unhealthy --successful probe (autoRecoverEnabled)--> healthy
unhealthy --successful manual test (forceRecover)--> healthy
enabled --operator disable--> disabled (enabled = false)
disabled --operator enable--> enabled, health = unknown
```

- `ProviderStore.recordSuccess()` resets `consecutiveFailures`, sets `health = healthy`, and records `lastHealthyAt`.
- `ProviderStore.recordFailure()` increments the counter and marks `unhealthy` when it reaches `failureThreshold`. A `quota` failure marks the provider `unhealthy` immediately instead of waiting for the threshold: an exhausted balance is a proven state, and retries cannot restore it.
- `ProviderStore.recordProbe()` updates `lastCheckedAt`, `lastError`, `lastStatusCode`, `lastLatencyMs`, and any Firecrawl, SerpApi, or Tavily credit or OpenCode billing snapshot (`creditsRemaining`, `creditsPlan`, `creditsPeriodEnd`, `creditsCheckedAt`, `billing`); success recovers when `autoRecoverEnabled` or `forceRecover` is true. A `quota` failure disables on the first probe instead of waiting for `failureThreshold`: an exhausted balance is a proven state, and retries cannot restore it.
- Provider events (`auto_disabled`, `auto_enabled`, `test_ok`, `test_failed`, `manual_disabled`, `manual_enabled`, `created`, `updated`, `migrated`) are written to `provider_events`.
- `HealthService.runDueChecks()` probes enabled providers that are unhealthy/unknown, or all enabled providers when `probeHealthy` is true, and when the per-provider interval has elapsed. Healthy Firecrawl providers with an API key in `auto`/`credit` mode, OpenCode providers using the free `usage` probe, and SerpApi providers using the default free `account` probe are also probed when due so their credit or billing snapshot stays current. Healthy Tavily providers are not probed between normal health intervals because `/usage` is limited to 10 requests per 10 minutes. It runs four probes concurrently.
- The scheduler ticks every second and reads the current settings, so changing `healthCheckIntervalSeconds` takes effect without a restart.

### Persistence

`data/router.db` is SQLite in WAL mode. Tables:

| Table | Contents |
|---|---|
| `providers` | Provider config, encrypted key, priority, enabled flag, health state, failure counters, last check metadata, Firecrawl, SerpApi, and Tavily credit and OpenCode billing snapshots |
| `provider_events` | State transitions and manual tests |
| `settings` | Flat key/value settings (`routing.failureThreshold`, etc.) |
| `users` | Dashboard users, bcrypt hashes, and a hidden `system` API-key owner |
| `sessions` | Session tokens with expiry |
| `api_keys` | SHA-512 key hashes, prefix, scopes, revocation |
| `proxy_logs` | One row per routed request, including `attempts` JSON, redacted bodies, `credits_used`, and `cost_usd` |
| `meta` | Schema version |

`proxy_logs.credits_used` and `proxy_logs.cost_usd` are nullable `REAL` columns. `migrate()` adds them to existing databases in place with `ensureColumn()` (`ALTER TABLE ... ADD COLUMN`), so upgraded deployments keep existing rows and older rows read back as `null`. `migrate()` also rewrites stored `providers.capabilities` for `type = 'firecrawl'` rows to `["search"]` when different, so upgraded deployments are search-only by default without touching historical logs. The `settings` table also stores `beta.firecrawlPassthrough` (default `false`); toggling it takes effect on the next request without editing providers.

Provider API keys are encrypted with AES-256-GCM using `data/master.key`. The plaintext key is only held in memory during a provider operation or probe. Losing `master.key` makes existing provider keys unreadable; the provider rows remain but requests will go out without auth.

### Logging

`Logger.log()` receives the final response body, redacts `authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-subscription-token`, and `proxy-authorization`, redacts JSON keys matching `api_key`, `authorization`, `cookie`, `password`, `secret`, or `token`, and truncates bodies to `logging.maxBodyChars`. Timestamps are stored as `YYYY-MM-DD HH:MM:SS` UTC for SQLite comparisons. `Logger.log()` writes `credits_used` and `cost_usd`; key metadata is not stored on `proxy_logs`.

`Logger.query()` clamps `limit` to 1–500 and `offset` to ≥ 0 and joins `api_keys` and `users` at read time (`LEFT JOIN`) to add `keyName`, `keyPrefix`, and `keyUsername` (or `null` when the key or user is gone). The `GET /api/logs/timeseries` route rejects windows that would produce more than 300 buckets.

`Logger.analytics()` resolves `from`/`to` (SQLite UTC, ISO 8601, or date-only; default last 7 days), chooses `hour` or `day` when `bucket` is omitted (hour at 48 hours or less), rejects ranges over 400 buckets, and returns summary, breakdowns, and a zero-filled series using the same `LEFT JOIN` metadata. Anonymous series entries use the key `"__anonymous__"`.

## Gotchas & invariants

- **Priority is higher-wins.** A provider with `priority: 100` is tried before one with `priority: 50`. The UI labels this as “higher wins”.
- **Manual disable is sticky.** `enabled = false` excludes a provider from primary and last-resort phases; probes do not touch disabled providers. Use enable to bring it back as `unknown`.
- **A successful last-resort request can recover a provider.** `recordSuccess()` is called on any successful request, including last-resort attempts, so the provider becomes healthy and rejoins the primary lane.
- **Firecrawl v1 and v2 search are different shapes.** `/v1/search` returns `data: []`; `/v2/search` returns `data.web[]`. Non-Firecrawl providers are normalized into the version of the incoming path and sorted best-first by provider score or position before the request limit is applied; `position` is assigned from that sorted order. `/api/search` always uses the v2 shape. Firecrawl search responses keep their native upstream shape and order.
- **Every provider is search only by default.** Firecrawl supports `/v1/search`, `/v2/search`, `/api/search`, and `/search`. Scrape, crawl, map, extract, batch scrape, and unknown proxy paths return `501` before any upstream call, even when a provider row still has stale stored capabilities. Firecrawl's opt-in `beta.firecrawlPassthrough` setting restores legacy scrape, crawl, map, extract, batch scrape, and proxy passthrough at runtime; stored capabilities stay `["search"]`. Firecrawl `/api/search` and `/search` requests bridge to upstream `/v2/search`.
- **Client 4xx errors do not disable providers.** A `400`/`422` stops the chain and is returned to the caller. `404`/`405` are still failover candidates because they often indicate a wrong base URL.
- **Timeouts are two-layered.** `routing.requestTimeoutMs` is per attempt; `routing.totalTimeoutMs` is the budget for all attempts. Each adapter receives `min(requestTimeoutMs, remaining total budget)`.
- **Probes are provider-specific and may cost money.** Firecrawl uses the free readiness endpoint, plus credit usage when a key is configured; a zero or negative credit balance is a `quota` probe failure, so credit-exhausted providers do not auto-recover before their balance returns. Healthy Firecrawl providers with a key in `auto`/`credit` mode, OpenCode providers using the free `usage` probe, and SerpApi providers using the default free `account` probe are still probed each interval so the displayed credit or billing snapshot stays current. DeepSeek probes issue a one-result search. OpenCode `search` probes issue a one-result search; the default `usage` probe is free while the provider is healthy or unknown, and an unhealthy OpenCode provider is probed through the paid search path so a passing usage check cannot re-enable a provider whose search endpoint returns `402`. SerpApi `account` probes are free; `search` probes issue a one-result search and can consume one plan search. Exa `team` probes call the team info endpoint for free and fall back to a one-result `lite` search when it returns `403` or `404`; `search` probes always consume one search. Tavily `usage` probes call the free `/usage` endpoint, refresh the credit snapshot, and are limited to 10 requests per 10 minutes; healthy Tavily providers are not probed between normal intervals. `search` probes issue a one-result search and consume 1 credit. Generic probes use the configured probe request or a one-result search.
- **Health state is not scoped to a capability.** A provider that supports search only is never sent a non-search operation; capability filtering, including the Firecrawl beta gate, happens before health is consulted.
- **Settings patches validate every key.** Unknown keys, out-of-range numbers, and wrong types return `400` with an `issues` array. There is no silent partial apply.
- **Analytics follows log retention.** Log cleanup deletes `proxy_logs` rows older than `logging.retentionDays` at startup and hourly, so `/api/analytics` can only aggregate surviving rows. Older ranges return zeros or partial totals; there is no separate analytics store.
- **Deleting a key or user does not delete request logs.** `proxy_logs` has no foreign key to `api_keys` or `users`; log and analytics queries `LEFT JOIN` the metadata, so requests and totals remain with `null` names. A `user_id` analytics filter will not match orphaned rows whose key row is gone.
- **Costs are estimates or response-derived; credits are response-derived.** DeepSeek logs `costUsd: 0.00075` and OpenCode `0.01` per successful routed search, Exa logs `costUsd` from response `costDollars.total` when present, and credits come from response bodies (Firecrawl `creditsUsed`, Tavily and generic `usage.credits`, and similar keys). SerpApi logs `creditsUsed: 1` per successful routed search. Tavily logs `creditsUsed` from `usage.credits` when present and never sets `costUsd`. Failed requests leave both `null`; analytics sums ignore nulls. See [`providers.md`](providers.md) for adapter details.
- **`master.key` is the recovery boundary.** Back up the entire data directory. Copying `router.db` without `master.key` does not preserve usable provider credentials.
- **`dist/` must be built before serving.** `createApp()` serves `/` from `dist/index.html` and assets from `dist/assets`; a missing build returns a “Build missing” page, not a crash.
- **Static asset names are sanitized with `basename()`.** Do not replace this with raw path concatenation.
- **Login rate limiting is not implemented.** The rate limiter applies to routed requests, not `/api/auth/login`. Put a reverse proxy in front of a public deployment if login brute force is a concern.

## Related docs

- [`providers.md`](providers.md) — adapter contract and provider config.
- [`api.md`](api.md) — request/response shapes and auth rules.
- [`testing.md`](testing.md) — how routing and health are verified.
- [`migration.md`](migration.md) — legacy data and key migration.
- [`design.md`](design.md) — dashboard visual system.
