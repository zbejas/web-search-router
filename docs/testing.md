# Testing — Unit, Integration, and Browser E2E

## Overview

The test strategy has three layers:

1. **Unit**: pure logic and services: settings validation, secret encryption, routing selection, auth, key hashing and scope updates, logger redaction and timeseries bounds.
2. **Integration**: the real Elysia app against real SQLite and a local mock upstream, covering routing, failover, recovery, adapters, auth enforcement, key scope updates, rate limiting, migration, logs/analytics, and management APIs.
3. **Browser E2E**: Playwright against a built dashboard and a seeded server, covering provider CRUD, policy persistence, the beta Firecrawl passthrough toggle, reorder, logs, API key creation and scope editing, the analytics page with date controls/chart/breakdowns/log columns, command palette, the full-height rail, mobile overflow and drawer focus behavior including Analytics, and the auth enable/login/disable flow including the disable confirmation.

Every layer uses an isolated data directory. No test reads or writes `data/` in the repository.

## Key files

| File | Purpose |
|---|---|
| `tests/helpers/runtime.ts` | `createTestContext()`: temp dir, runtime, app, cleanup; `request()`, `json()`, `cookieFrom()`. |
| `tests/helpers/upstream.ts` | `startMockUpstream(port?)`: Bun server returning Firecrawl v1/v2 search plus legacy non-search mock handlers (`/scrape`, `/crawl`, `/map`, `/extract`, `/batch/scrape`, `/v1/team/credit-usage`), DeepSeek, OpenCode (search, usage, billing), SerpApi (`/search.json`, `/account`), Exa (`/search`, `/websets/v0/teams/me`), Tavily (`/search`, `/usage`), generic, health, and usage shapes; mutable failure modes and configurable result arrays for DeepSeek, Exa, SerpApi, Tavily, and generic. |
| `tests/unit/*.test.ts` | Crypto, settings, router selection, provider result sorting, keys (including scope updates), auth, logger. |
| `tests/integration/routing.test.ts` | Priority, failover, auto-disable, recovery, last resort, manual disable, client errors, quota. |
| `tests/integration/adapters.test.ts` | Firecrawl v1/v2 search paths, `/api/search` bridge, search-only enforcement with zero upstream requests even for stale capabilities, beta Firecrawl passthrough for legacy non-search paths and immediate re-blocking after PATCH/reset, direct adapter beta gate, DeepSeek, OpenCode (search, billing, free probe), SerpApi (search, limits, ordering, free account probe, quota, redaction, error status), Exa (search, limits, ordering, costUsd, free team probe, fallback, search probe, quota, error tags, redaction, validation), Tavily (search, limits, ordering, overflow fields, mapping, creditsUsed, free usage probe, credit fallback, quota, search probe, detail errors, custom statuses, redaction, validation), generic GET/POST, generic ordering, provider ordering and sort-before-limit coverage, Tavily preset, unsupported operation, invalid JSON, usage/cost log fields. |
| `tests/integration/auth-api.test.ts` | Auth disabled/open, auth enable, key requirement, scopes, scope updates and ownership, revoke, login/logout, non-admin restrictions, setup guard. |
| `tests/integration/providers-api.test.ts` | Provider CRUD, secret masking/clearing, validation, duplicate IDs, reorder, test, delete, metadata. |
| `tests/integration/settings-logs-api.test.ts` | Settings validation/persistence/reset including the beta Firecrawl passthrough schema, PATCH, and reset, log capture/redaction, filters, pagination bounds, credits/cost and joined key metadata, timeseries cap, health endpoint. |
| `tests/integration/analytics-api.test.ts` | Analytics aggregates, breakdowns, zero-filled series, filters, date/bucket validation, anonymous rows, auth requirement. |
| `tests/integration/health.test.ts` | Probe failure/recovery, Firecrawl credit exhaustion and refresh, SerpApi account credit refresh, OpenCode quota recovery guard, no re-probe of healthy providers, manual test on disabled provider, DeepSeek probe. |
| `tests/integration/ratelimit.test.ts` | Per-key sliding window, headers, reset, disabled behavior. |
| `tests/integration/migration.test.ts` | Legacy `endpoints.json`/`settings.json`, encrypted keys, old `proxy.db` copy, legacy `fr_` key, Firecrawl capabilities normalized to `["search"]` on import and startup. |
| `tests/e2e/server.ts` | Builds `.e2e-data`, seeds three providers, starts mock on 4311 and app on 4310. |
| `tests/e2e/dashboard.spec.ts` | Serial Playwright suite: provider CRUD, policy persistence, beta Firecrawl passthrough toggle default/persistence/restore, reorder, logs, API key creation and scope editing, analytics page/date controls/chart/breakdowns/log columns, command palette, full-height rail, mobile overflow/drawer focus including Analytics, and auth enable/login/disable. |
| `playwright.config.ts` | Chrome channel, desktop viewport, single worker, webServer command. |

## How it works

### Commands

```bash
bun run typecheck                 # tsc --noEmit
bun test tests/unit tests/integration
bun run test:e2e                 # playwright test
bun run test:all                 # bun test + playwright
```

CI runs [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) on pushes to `main` and pull requests: typecheck, unit/integration, build, and a separate Playwright E2E job. Bumping `version` in `package.json` on `main` runs [`.github/workflows/docker-publish.yml`](../.github/workflows/docker-publish.yml), which repeats the cheap gates, tags `v<version>`, publishes a multi-arch image to GHCR, and creates the GitHub release — each step skipped when it already exists.

The E2E webServer command is:

```text
bun run build && bun run tests/e2e/server.ts
```

Playwright waits for `http://127.0.0.1:4310/_router/health`. The server seeds:

| ID | Type | Priority | State |
|---|---|---|---|
| `primary` | Firecrawl | 100 | healthy after startup probe |
| `secondary` | Firecrawl | 50 | healthy after startup probe |
| `disabled-fallback` | Generic | 10 | manually disabled |

The mock upstream on `127.0.0.1:4311` returns Firecrawl v1/v2, DeepSeek, OpenCode, generic, readiness, and usage responses. Integration tests use the same helper on a random port.

### Isolation

`createTestContext()`:

```ts
const dir = mkdtempSync(join(tmpdir(), "wsr-test-"));
const config = createRuntimeConfig({ dataDir: dir, port: 0 });
const runtime = await createRuntime(config);
const app = createApp(runtime);
return { dir, runtime, app, close };
```

- Each context gets its own `router.db`, `master.key`, and settings rows.
- `close()` stops background jobs, closes SQLite, and removes the temp directory.
- `createRuntime()` does not start the health scheduler; tests call `runtime.health.runDueChecks()` explicitly.
- Integration requests use `app.handle(new Request(...))`; no port binding and no shared server state.
- `tests/helpers/upstream.ts` tracks every request and exposes `setMode()`/`setHealthMode()` for failure injection.

### Failure modes in the mock

| Mode | Behavior |
|---|---|
| `ok` | Normal provider response |
| `fail400` | 400 client error |
| `fail401` | 401 auth error |
| `fail402` | 402 quota error |
| `fail429` | 429 with `retry-after: 30` |
| `fail500` | 500 server error |
| `timeout` | Waits 2 seconds; tests set a short request timeout |
| `invalid` | 200 with HTML, triggering `invalid_response` |

The mock credit endpoint returns `data.remainingCredits` from a mutable balance plus fixed plan and billing-period metadata. Integration tests call `upstream.setCredits(0)` to reproduce Firecrawl's real exhausted-credit behavior: HTTP 200 with a zero balance, which the credit probe must treat as a quota failure that disables the provider on the first probe even with the default `failureThreshold` of 3. Out-of-process E2E runs change the balance over HTTP with `POST http://127.0.0.1:4311/__mock/credits` and `{ "remaining": n }`; the spec sets it to zero, checks the probe dialog and the provider row, then restores `1000` and re-probes so later tests start healthy. The E2E seed gives both Firecrawl providers an API key and `auto` probe mode so the credit badge is exercised in the browser. The mock also exposes `setOpencodeSearchMode()` so tests can fail the paid OpenCode search endpoint while its usage summary and billing endpoints stay healthy. SerpApi handlers cover `/search.json` and `/account` with `setSerapiSearchMode()` and `setSerapiAccountMode()`, including 429 out-of-searches responses, error-status payloads, fallback account fields, and configurable account credits through `setSerapiCredits()`. The mock echoes the `api_key` in SerpApi responses so tests verify redaction and exposes `setSerapiResults()` for ordering tests. DeepSeek results are configurable with `setDeepseekResults()`, and generic results with `setGenericResults()`. Exa handlers cover `POST /search` and `GET /websets/v0/teams/me` with `setExaSearchMode()`, `setExaTeamMode()`, `setExaCostTotal()`, and `setExaResults()`, including team 403/404 fallback, Exa error tags, quota, rate limits, invalid JSON, configurable results and cost, and key redaction. Tavily handlers cover `POST /search` and `GET /usage` with `setTavilySearchMode()`, `setTavilyUsageMode()`, `setTavilyCredits()`, `setTavilySearchCredits()`, and `setTavilyResults()`. `POST /search` is matched only for a Bearer header plus a Tavily-style body (`max_results`, `search_depth`, or `include_usage`), so Exa and generic custom POST requests keep their own handlers while the generic Tavily preset still receives a compatible Tavily shape. `GET /usage` returns a combined `key` and `account` credit shape that remains HTTP 200 for the generic preset probe. Tavily modes cover `detail` objects, strings, 422 validation arrays, top-level `error` and `message`, 401/402/422/429/432/433/434/500 failures, timeout, invalid JSON, missing or unexpected `results`, empty results, account-only and null-limit usage shapes, zero credits, and echoed key redaction.

### Beta Firecrawl passthrough coverage

`tests/unit/settings.test.ts` covers the beta setting default, schema metadata, persistence, and reset. `tests/unit/router-selection.test.ts` covers `orderCandidates` with beta off/on for all six non-search operations, stale Firecrawl capabilities, and search selection regardless of beta. `tests/integration/adapters.test.ts` covers `501` with zero upstream requests when beta is off, legacy passthrough for `/v2/scrape`, crawl, map, extract, batch scrape, and proxy when on, direct adapter `supports()`/`execute()` gating, immediate re-blocking after PATCH, and reset behavior. The mock upstream exposes explicit handlers for the legacy non-search paths so tests verify forwarded path, method, headers, body, and status separately from search. `tests/integration/settings-logs-api.test.ts` covers the `beta.firecrawlPassthrough` schema entry, PATCH persistence, invalid type rejection, and reset to `false`. Browser E2E covers the Settings switch default off, save/reload persistence, and restoring it off.

### Analytics and key scope coverage

`tests/integration/analytics-api.test.ts` covers summary totals, key/user/operation/provider breakdowns, zero-filled hour/day series, date parsing (SQLite UTC, ISO with offsets, date-only), automatic bucket selection, the 400 validation cases, combined filters, anonymous rows, joined key metadata, and the auth requirement. It seeds historical scrape log rows directly so scrape aggregation and filtering stay covered without routing live scrape traffic. `tests/integration/auth-api.test.ts` and `tests/unit/keys.test.ts` cover key scope updates through both PATCH routes, normalization, validation errors, ownership, revoked keys, and immediate enforcement on the next request.

Browser E2E coverage in `tests/e2e/dashboard.spec.ts` covers API key creation before auth, scope editing from Access (including the immediate `403` wrong-scope response and `501` unsupported-operation response), the Analytics page summary cards, chart panel and metric toggles, per-key breakdown show/hide, `7D`/`30D` presets and custom single-day hourly bucket requests, Logs `Key`/`Credits` columns, the `Usage by user` panel after auth is enabled, and mobile Analytics layout without horizontal overflow.

### E2E flow

Tests run serially with one worker because they share the seeded database. The auth test remains last: it enables authentication, creates the first admin, signs out, signs in, checks Access and the Analytics `Usage by user` panel, then disables authentication again. Earlier tests create keys, edit scopes, generate search traffic, and assert analytics over that data without auth enabled. If you add tests, keep state-changing auth tests at the end or reset `.e2e-data`.

Selectors rely on accessible names:

- Page headings are `h2`; use `getByRole("heading", { level: 2 })` to avoid the top-bar `h1`. Analytics tests target `Credit analytics` at level 2.
- Provider actions use `aria-label`: `Test <name>`, `Edit <name>`, `Disable <name>`, `Enable <name>`, `Delete <name>`.
- Switches use labels such as `Require authentication`, `Enabled in routing`, and `Legacy Firecrawl passthrough`.
- Dialogs use `getByRole("dialog")`; the header close and footer close can both be named “Close”, so use `.last()` when targeting the footer.
- Disabling authentication now opens a confirmation dialog; the test must click `Disable authentication` inside it.
- Analytics controls use the `From date` and `To date` labels, the `Date range presets` group (`7D`/`30D` with `aria-pressed`), the `Chart metric` group (`Credits`/`Spend`/`Requests` buttons), and `Show breakdown for <key>`/`Hide breakdown for <key>` buttons. The page also exposes `Key filter`, `Operation filter`, and `Provider filter` labels; current E2E assertions exercise key rows, date controls and presets, metric buttons, and breakdown toggles.
- Access scope editing uses the `Edit scopes for <key name>` aria-label, the `Edit scopes` dialog heading, scope buttons checked with `aria-pressed`, `Save scopes`, and the `Scopes updated` toast.
- Logs assertions use the `Key` and `Credits` column headers and a row containing the key name.
- The mobile test runs at 390 px: the closed rail is inert/`aria-hidden`, opening focuses the first nav item, closing restores focus to the hamburger, Providers and Analytics stay within 1 px of the viewport width, and the drawer opens Analytics with `Credit analytics`, the `Usage by API key` panel, `From date`/`To date`, `7D`/`30D`, chart metric controls, and the key row visible.

### Optional live smoke test

Automated tests never call a real provider. For a manual live check:

1. Add a Firecrawl provider in the UI with a real `fc-` key and `baseUrl: https://api.firecrawl.dev`.
2. Probe it once; a healthy result confirms `/v2/team/credit-usage` accepted the key.
3. Send a one-result search:

```bash
curl -D - -X POST http://localhost:8123/v2/search \
  -H 'content-type: application/json' \
  -d '{"query":"web search router smoke test","limit":1}'
```

4. Confirm `x-router-provider: <id>` and a real result body. This consumes Firecrawl credits.

Do not store a live key in the repository. Provider keys belong in the encrypted SQLite store.

### What is not covered

- Real provider outages, rate limits, or billing changes.
- CORS, reverse-proxy TLS termination, or login brute-force protection.
- Live Firecrawl non-search operations beyond the mock passthrough contract; the beta path is tested against local mock handlers, not a real Firecrawl instance.
- DeepSeek, SerpApi, Exa, and Tavily live behavior; their adapters are tested against mock shapes from public docs.
- Load/concurrency testing of SQLite under sustained traffic.

## Gotchas & invariants

- **Run `bun test tests/unit tests/integration`, not bare `bun test`,** if you want to avoid Playwright `.spec.ts` files being picked up by Bun’s test discovery. The package script already scopes the paths.
- **No test writes to repository `data/`.** If you see `data/proxy.db` created during a test, a test is using the old singleton pattern; fix it to use `createTestContext()`.
- **E2E has fixed ports 4310/4311.** Stop any other server on those ports before `bun run test:e2e`.
- **E2E deletes `.e2e-data` on startup and shutdown.** Do not put manual data there.
- **The health scheduler is off in integration tests.** `HealthService.runDueChecks({ force: true })` is the deterministic trigger; do not wait on wall-clock intervals.
- **Time-sensitive tests set `failureThreshold: 1`.** The default of 3 means one failed probe leaves the provider `healthy` (or `unknown` before its first success), not `unhealthy`. Quota failures on probes and routed requests are the exception: they disable immediately, so a quota test does not need a lower threshold.
- **The mock’s `timeout` mode waits 2 seconds.** Set `routing.requestTimeoutMs` below that in the test, or the test will be slow.
- **Playwright uses `channel: "chrome"`.** If Chrome is not installed, change `playwright.config.ts` to the bundled Chromium or add an `executablePath`.
- **The auth E2E test must stay last in the serial file.** It changes the global auth setting and the session state for the seeded server.
- **Live smoke tests cost credits.** Firecrawl and DeepSeek probes/search can bill the provider; the mock suite never does.
- **`master.key` is per temp context.** Copying a test database without its key will not decrypt provider keys; integration helpers always create both.

## Related docs

- [`architecture.md`](architecture.md) — routing and health behavior under test.
- [`providers.md`](providers.md) — adapter contracts and probe modes.
- [`api.md`](api.md): management and search endpoints used by tests.
- [`migration.md`](migration.md) — legacy data migration cases.
