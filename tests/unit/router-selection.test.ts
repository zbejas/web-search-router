import { describe, expect, test } from "bun:test";
import { detectOperation, orderCandidates } from "../../src/router";
import { DEFAULT_SETTINGS } from "../../src/settings";
import type { ProviderRecord, Settings } from "../../src/types";

function withBeta(firecrawlPassthrough: boolean): Settings {
  return { ...DEFAULT_SETTINGS, beta: { firecrawlPassthrough } };
}

function provider(overrides: Partial<ProviderRecord>): ProviderRecord {
  return {
    id: "p",
    name: "Provider",
    type: "firecrawl",
    baseUrl: "http://localhost",
    apiKey: null,
    apiKeyEncrypted: null,
    apiKeyHint: null,
    priority: 10,
    enabled: true,
    health: "healthy",
    consecutiveFailures: 0,
    lastCheckedAt: null,
    lastHealthyAt: null,
    lastError: null,
    lastStatusCode: null,
    lastLatencyMs: null,
    creditsRemaining: null,
    creditsPlan: null,
    creditsPeriodEnd: null,
    creditsCheckedAt: null,
    billing: null,
    capabilities: [],
    config: {},
    probeIntervalSeconds: null,
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

describe("detectOperation", () => {
  test("maps Firecrawl v1/v2 paths to capabilities", () => {
    expect(detectOperation("/v1/search")).toBe("search");
    expect(detectOperation("/v2/search")).toBe("search");
    expect(detectOperation("/v1/scrape")).toBe("scrape");
    expect(detectOperation("/v2/crawl")).toBe("crawl");
    expect(detectOperation("/v2/crawl/abc")).toBe("crawl");
    expect(detectOperation("/v2/map")).toBe("map");
    expect(detectOperation("/v1/extract")).toBe("extract");
    expect(detectOperation("/v2/batch/scrape")).toBe("batch_scrape");
    expect(detectOperation("/api/search")).toBe("search");
    expect(detectOperation("/search")).toBe("search");
    expect(detectOperation("/v1/team/credit-usage")).toBe("proxy");
  });
});

describe("orderCandidates", () => {
  test("orders by priority descending and separates unhealthy providers", () => {
    const a = provider({ id: "a", priority: 10 });
    const b = provider({ id: "b", priority: 50 });
    const c = provider({ id: "c", priority: 30, health: "unhealthy" });
    const d = provider({ id: "d", priority: 100, enabled: false });
    const result = orderCandidates([a, b, c, d], "search");
    expect(result.primary.map((p) => p.id)).toEqual(["b", "a"]);
    expect(result.lastResort.map((p) => p.id)).toEqual(["c"]);
    expect(result.supporting.map((p) => p.id)).toEqual(["b", "c", "a"]);
  });

  test("filters by capability", () => {
    const firecrawl = provider({ id: "fc", type: "firecrawl", priority: 10 });
    const deepseek = provider({
      id: "ds",
      type: "deepseek",
      priority: 100,
      capabilities: ["search"],
    });
    const search = orderCandidates([firecrawl, deepseek], "search");
    expect(search.supporting.map((p) => p.id)).toEqual(["ds", "fc"]);

    const scrape = orderCandidates([firecrawl, deepseek], "scrape");
    expect(scrape.supporting.map((p) => p.id)).toEqual([]);

    const staleFirecrawl = provider({
      id: "fc-stale",
      type: "firecrawl",
      priority: 50,
      capabilities: ["search", "scrape", "crawl", "map", "extract", "batch_scrape", "proxy"],
    });
    expect(orderCandidates([staleFirecrawl], "scrape").supporting).toEqual([]);
  });

  test("gates Firecrawl non-search operations on the beta setting and ignores stale capabilities", () => {
    const allCapabilities = [
      "search",
      "scrape",
      "crawl",
      "map",
      "extract",
      "batch_scrape",
      "proxy",
    ] as const;
    const firecrawl = provider({ id: "fc", type: "firecrawl", capabilities: [] });
    const stale = provider({
      id: "fc-stale",
      type: "firecrawl",
      capabilities: [...allCapabilities],
    });
    const searchOnlyStale = provider({
      id: "fc-search-only",
      type: "firecrawl",
      capabilities: ["search"],
    });
    const deepseek = provider({
      id: "ds",
      type: "deepseek",
      capabilities: ["search"],
    });

    for (const operation of [
      "scrape",
      "crawl",
      "map",
      "extract",
      "batch_scrape",
      "proxy",
    ] as const) {
      expect(orderCandidates([firecrawl], operation).supporting).toEqual([]);
      expect(orderCandidates([firecrawl], operation, withBeta(false)).supporting).toEqual([]);
      expect(orderCandidates([stale], operation, withBeta(false)).supporting).toEqual([]);
      expect(orderCandidates([firecrawl], operation, withBeta(true)).supporting.map((p) => p.id)).toEqual([
        "fc",
      ]);
      expect(orderCandidates([stale], operation, withBeta(true)).supporting.map((p) => p.id)).toEqual([
        "fc-stale",
      ]);
      expect(
        orderCandidates([searchOnlyStale], operation, withBeta(true)).supporting.map((p) => p.id),
      ).toEqual(["fc-search-only"]);
      expect(
        orderCandidates([firecrawl, deepseek], operation, withBeta(true)).supporting.map((p) => p.id),
      ).toEqual(["fc"]);
    }
  });

  test("always selects Firecrawl for search regardless of beta", () => {
    const firecrawl = provider({ id: "fc", type: "firecrawl", capabilities: [] });
    for (const settings of [undefined, withBeta(false), withBeta(true)]) {
      expect(orderCandidates([firecrawl], "search", settings).supporting.map((p) => p.id)).toEqual([
        "fc",
      ]);
    }
  });

  test("unknown health is eligible before unhealthy providers", () => {
    const unknown = provider({ id: "unknown", health: "unknown", priority: 1 });
    const healthy = provider({ id: "healthy", health: "healthy", priority: 100 });
    const unhealthy = provider({ id: "unhealthy", health: "unhealthy", priority: 1000 });
    const result = orderCandidates([unknown, healthy, unhealthy], "search");
    expect(result.primary.map((p) => p.id)).toEqual(["healthy", "unknown"]);
    expect(result.lastResort.map((p) => p.id)).toEqual(["unhealthy"]);
  });
});
