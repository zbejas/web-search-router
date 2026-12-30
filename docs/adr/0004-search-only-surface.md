# ADR 0004: Search-only surface

- **Status:** Accepted
- **Date:** 2026-12-30
- **Related:** [0003](./0003-firecrawl-compatible-surface.md)
- **Supersedes in part:** Firecrawl passthrough and non-search capability rules in ADR 0003

## Context

The router previously let Firecrawl passthrough `/v1/*` and `/v2/*` requests for scrape, crawl, map, extract, batch scrape, and unknown proxy paths. The product now focuses on web search only. Non-search surfaces add upstream calls, capability drift, and documentation overhead without serving the search routing use case. Existing operators may still need the legacy Firecrawl passthrough during migration, so the search-only default includes an opt-in beta escape hatch.

## Decision

**Every provider, including Firecrawl, supports `search` only by default. Firecrawl non-search passthrough is available only through the off-by-default `beta.firecrawlPassthrough` setting.**

Implementation rules:

- Firecrawl declares capabilities `["search"]`. Its `supports()` returns true for `search` always, and for non-search operations only when `settings?.beta?.firecrawlPassthrough === true` and the operation is in `FIRECRAWL_BETA_CAPABILITIES` (`search`, `scrape`, `crawl`, `map`, `extract`, `batch_scrape`, `proxy`). Stored provider capabilities cannot override this runtime gate.
- Firecrawl `execute()` returns the existing `501` unsupported response (`Firecrawl supports search only`) before any fetch when the operation is not `search` and the beta setting is off. When the beta setting is on, `execute()` restores the legacy `/v1/*` and `/v2/*` passthrough behavior for non-search operations unchanged.
- `beta.firecrawlPassthrough` is a persisted boolean setting with default `false`, schema label `Legacy Firecrawl passthrough (beta)`, and `GET`/`PATCH`/reset behavior through the existing settings API. Turning it off immediately blocks non-search operations again; turning it on immediately restores passthrough without editing providers.
- Search behavior stays unchanged. `/v1/search` and `/v2/search` forward to Firecrawl's matching upstream search endpoints and keep Firecrawl's native v1 or v2 envelope. `/api/search` and `/search` bridge to upstream `/v2/search`.
- By default every non-search operation returns `501` with zero upstream requests, including `/v1/scrape`, `/v2/scrape`, `/v1/crawl`, `/v2/crawl`, `/v2/map`, `/v1/extract`, `/v2/batch/scrape`, and unknown `/v1/*` or `/v2/*` proxy paths.
- Stored `providers.capabilities` for `type = 'firecrawl'` rows are rewritten to `["search"]` on database open, and legacy `endpoints.json` imports store `["search"]`. The beta setting is a runtime routing switch, not a stored capability rewrite.
- Operation enums, API key scopes, log rows, analytics filters, and historical data keep the seven operation values for compatibility.

## Consequences

- Search clients keep the existing Firecrawl-compatible v1, v2, and unified search responses.
- Scrape, crawl, map, extract, batch scrape, and proxy clients receive a clear `501` without touching an upstream by default.
- Operators who need legacy behavior can opt in through Settings or `PATCH /api/settings` with `{"beta":{"firecrawlPassthrough":true}}`; the switch defaults off and resets off.
- Existing Firecrawl provider rows and imported legacy endpoints converge to `["search"]` automatically on open, while beta passthrough still works at runtime without changing stored capabilities.
- Historical logs, analytics, and key scopes that reference non-search operations remain readable and filterable.
- Capability-aware routing still runs before health checks, so unsupported requests cannot mark a provider unhealthy.
