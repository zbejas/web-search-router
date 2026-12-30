<div align="center">

<h1>Web Search Router</h1>

<strong>One endpoint for every search provider. Priority first. Failover by default.</strong>

<p>
  A self-hosted gateway for Firecrawl, DeepSeek, OpenCode Web Search, SerpApi, Exa, Tavily, and a broad library of search APIs.
  It routes to the highest-priority healthy provider, disables broken upstreams,
  probes them on a schedule, and brings them back automatically.
</p>

<p>
  <a href="https://github.com/zbejas/web-search-router/pkgs/container/web-search-router">Docker Image</a>
  ·
  <a href="#quick-start">Quick Start</a>
  ·
  <a href="docs/README.md">Documentation</a>
</p>

<p>
  <a href="https://github.com/zbejas/web-search-router/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/zbejas/web-search-router/ci.yml?branch=main&label=ci&style=flat-square" alt="CI" /></a>
  <a href="https://github.com/zbejas/web-search-router/pkgs/container/web-search-router"><img src="https://img.shields.io/badge/ghcr.io-web--search--router-2496ED?style=flat-square&logo=github" alt="GHCR image" /></a>
  <a href="https://github.com/zbejas/web-search-router/blob/main/package.json"><img src="https://img.shields.io/github/package-json/v/zbejas/web-search-router?style=flat-square&label=version" alt="Version" /></a>
  <a href="https://github.com/zbejas/web-search-router/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-4EAA25?style=flat-square" alt="License" /></a>
  <a href="https://github.com/zbejas/web-search-router/commits/main"><img src="https://img.shields.io/github/last-commit/zbejas/web-search-router?style=flat-square" alt="Last commit" /></a>
</p>

<p>Early, self-hosted, and built for operators</p>

</div>

---

<p align="center">
  <img src="docs/screenshots/overview-dark.png" alt="Web Search Router dashboard showing the live route chain, provider health, and traffic chart" width="100%" />
</p>

## Why Web Search Router

Search APIs fail differently: rate limits, exhausted credits, revoked keys, or a
single upstream going down. Wiring every client to every provider means every app
needs its own retry logic and a way to explain what happened.

Web Search Router puts one stable endpoint in front of all of them:

- **Priority routing.** Higher `priority` wins. Every provider declares `search`
  by default, so unsupported operations return `501` without calling an upstream
  unless the opt-in `beta.firecrawlPassthrough` setting restores legacy Firecrawl
  passthrough.
- **Automatic failover.** Provider-caused failures move to the next eligible
  provider. Client `4xx` errors pass through without disabling anyone.
- **Self-healing health.** After `failureThreshold` consecutive failures a provider
  is auto-disabled. Quota failures (402 or an exhausted Firecrawl credit balance)
  disable it immediately instead of waiting for the threshold. Probes run every
  `healthCheckIntervalSeconds`; a successful probe re-enables it. Manual disable is
  always respected.
- **Last-resort routing.** If every healthy provider fails, auto-disabled providers
  can be retried once before the router returns an error.
- **Firecrawl-compatible search.** `/v1/search` and `/v2/search` keep native v1/v2
  search shapes. Non-Firecrawl results are normalized into the version of the
  incoming path and ordered best-first by provider score or position before the
  request limit is applied. `/api/search` returns the v2 shape, and Firecrawl
  requests on it bridge to `/v2/search`.
- **Unified search.** `POST /api/search` returns the v2-shaped envelope regardless
  of provider.
- **Encrypted secrets.** Provider keys are AES-GCM encrypted at rest with a local
  `master.key`; request logs redact credentials.
- **Editable API key scopes.** Narrow or widen an active key in the dashboard without
  reissuing it, for example keep a key scoped to `search` only. Historical scopes
  remain valid and editable. Changes apply on the next request.
- **One control plane.** Providers, priority, policy, auth, rate limits, retention,
  users, API keys, and usage analytics are all in the dashboard. No `.env`.

## Highlights

| | |
|---|---|
| **Route board** | See the primary lane, standby lane, priority, health, request count, success rate, and latency at a glance. Reorder without leaving the board. |
| **Usage analytics** | Per-key credits and spend, request splits by operation and provider, per-user usage when auth is enabled, a calendar date range with 7D/30D/90D presets, and a stacked per-key trend chart. |
| **Health state machine** | `unknown` → `healthy` / `unhealthy`, with configurable failure thresholds, scheduled probes, automatic recovery, and manual tests. |
| **Firecrawl-compatible search** | `/v1/search`, `/v2/search`, `/api/search`, and `/search` return Firecrawl v1/v2 search envelopes. Firecrawl search requests use its native upstream search paths, and `/api/search` bridges to `/v2/search`. |
| **Search-only surface** | Every provider supports search only by default. Scrape, crawl, map, extract, batch scrape, and unknown `/v1`/`/v2` proxy paths return `501` before any upstream call. The opt-in `beta.firecrawlPassthrough` setting restores legacy Firecrawl passthrough at runtime while stored capabilities stay `["search"]`. Historical operation values remain in logs, analytics, and key scopes. |
| **Provider types and presets** | Firecrawl, DeepSeek, OpenCode Web Search, SerpApi, Exa, Tavily, and generic presets including Brave, SearXNG, Serper, DuckDuckGo, Google CSE, SerpAPI, SearchApi, ScrapingDog, ValueSERP, Zenserp, Kagi, You.com, NewsAPI, GNews, Hacker News, GitHub, Stack Exchange, Reddit, Crossref, Semantic Scholar, and Google Books. |
| **Operator-first UI** | Dark and light themes, keyboard navigation, real error states, mobile layout, and a command palette. |
| **Safe defaults** | Authentication is off on first run. Enabling it requires an admin account; router traffic then requires a router API key. |

## Quick Start

Run the published image:

```bash
docker run -d \
  --name web-search-router \
  -p 8123:8123 \
  -v web-search-router-data:/app/data \
  --restart unless-stopped \
  ghcr.io/zbejas/web-search-router:latest
```

Open [http://localhost:8123](http://localhost:8123), add a provider, and send a test
search. Authentication is disabled on first run; enable it in **Settings** before
exposing the host.

Or build and run the compose file from source:

```bash
git clone https://github.com/zbejas/web-search-router.git
cd web-search-router
docker compose up -d --build
```

Local Bun workflow:

```bash
bun install
bun run build
bun run start -- --port 8123 --host 0.0.0.0
```

The dashboard is served from `dist/`. For development, run `bun run dev` and
`bun run build:watch` in a second terminal.

## First Search

```bash
curl -X POST http://localhost:8123/v2/search \
  -H 'content-type: application/json' \
  -d '{"query":"web search routing","limit":5}'
```

Router headers identify where the request went:

```text
x-router-provider: firecrawl-cloud
x-router-provider-type: firecrawl
x-router-attempts: 1
x-router-latency-ms: 2144
x-router-request-id: ...
```

When authentication is enabled, send a router key:

```bash
curl -X POST http://localhost:8123/v2/search \
  -H 'authorization: Bearer wsr_...' \
  -H 'content-type: application/json' \
  -d '{"query":"web search routing","limit":5}'
```

## Providers

| Type | Target | Capabilities |
|---|---|---|
| `firecrawl` | Firecrawl Cloud or self-hosted | search by default; optional beta passthrough for scrape, crawl, map, extract, batch_scrape, proxy |
| `deepseek` | `https://api.deepseek.com` | search |
| `opencode` | `https://opencode.ai` | search |
| `serapi` | `https://serpapi.com` | search |
| `exa` | `https://api.exa.ai` | search |
| `tavily` | `https://api.tavily.com` | search |
| `generic` | Any JSON search API | search, with broad presets and custom result mapping |

The generic adapter covers web search, news, research, and developer APIs. Presets
are starting points: each one is editable JSON, and provider-specific limits,
billing, and response shapes are documented in [docs/providers.md](docs/providers.md).

Firecrawl is search-only by default. Enable **Settings > Legacy Firecrawl passthrough (beta)**
or PATCH `beta.firecrawlPassthrough` to restore legacy Firecrawl non-search
passthrough at runtime without editing providers or stored capabilities.

OpenCode providers also show workspace spend from the Console usage summary; the
credit balance appears when the key has Billing read permission. SerpApi providers
use the free `/account` probe by default to show remaining plan searches; setting
`probeMode` to `search` probes through a one-result search instead and can consume
one search. Exa providers record response `costDollars.total` as `costUsd` when
present and use the team info endpoint for the default health probe; setting
`probeMode` to `search` uses a one-result `lite` search instead and can consume
one search. Tavily providers use the free `/usage` probe by default to show
remaining credits and plan size, limited to 10 requests per 10 minutes, and record
response `usage.credits` as `creditsUsed` without a `costUsd` estimate; setting
`probeMode` to `search` uses a one-result search instead and can consume 1 credit.

Firecrawl keys and provider secrets are entered in the dashboard and encrypted with
`data/master.key`. Back up the entire data directory; without `master.key`, saved
keys cannot be decrypted.

## Configuration

All application configuration lives in SQLite and is edited in the web UI, including
the off-by-default beta Firecrawl passthrough switch. The only CLI options are:

```text
--port 8123          listening port
--host 0.0.0.0       listening host
--data-dir ./data    runtime data directory
```

There is no `.env` file. The compose file uses the named volume
`web-search-router-data` mounted at `/app/data`.

## Development

```bash
bun install
bun run dev              # backend watch mode
bun run build            # dashboard -> dist/
bun run typecheck        # tsc --noEmit
bun test tests/unit tests/integration
bun run test:e2e         # Playwright + Chrome
bun run test:all         # unit + integration + E2E
```

The test suite uses isolated temporary data directories and a local mock upstream.
E2E starts its own server on `127.0.0.1:4310` with a mock provider on
`127.0.0.1:4311`. See [docs/testing.md](docs/testing.md).

The version lives only in `package.json`; nothing else hardcodes it. CI runs on
every push and pull request. Bumping `version` in `package.json` on `main` tags
the commit `v<version>`, publishes `ghcr.io/zbejas/web-search-router:<version>`
plus `:latest`, and creates the GitHub release. Re-runs are idempotent: an
already published image, tag, or release is left alone. The workflow lives in
[`.github/workflows/docker-publish.yml`](.github/workflows/docker-publish.yml).

## Documentation

| Doc | Covers |
|---|---|
| [docs/product.md](docs/product.md) | Users, purpose, constraints, product principles |
| [docs/design.md](docs/design.md) | Visual system, components, responsive rules |
| [docs/architecture.md](docs/architecture.md) | Runtime, routing engine, health state machine, persistence |
| [docs/providers.md](docs/providers.md) | Provider types, config, probes, adding adapters |
| [docs/api.md](docs/api.md) | Search, management API, analytics, auth, errors |
| [docs/ui.md](docs/ui.md) | Dashboard structure, analytics, key scope editing, data flow |
| [docs/testing.md](docs/testing.md) | Test layers, isolation, live smoke tests |
| [docs/migration.md](docs/migration.md) | Upgrading from `firecrawl_router` |
| [AGENTS.md](AGENTS.md) | Task routing for coding agents |

## Project Layout

```text
src/index.tsx          CLI entry and server startup
src/app.ts             Runtime construction and HTTP routes
src/router.ts          Priority routing, failover, attempt logging
src/health.ts          Probe scheduler and recovery state
src/providers/         Adapter registry and provider implementations
src/client/            React dashboard
tests/                 Unit, integration, E2E, and helpers
docs/                  Engineering documentation
```

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE).
