import { describe, expect, test } from "bun:test";
import { createTestContext, json, request, type TestContext } from "../helpers/runtime";
import { startMockUpstream } from "../helpers/upstream";
import type { Provider, Settings } from "../../src/types";
import { firecrawlAdapter } from "../../src/providers/firecrawl";
import { genericAdapter } from "../../src/providers/generic";
import { tavilyAdapter } from "../../src/providers/tavily";

async function addProvider(ctx: TestContext, input: Record<string, unknown>): Promise<Provider> {
  const response = await request(ctx.app, "/api/providers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  expect(response.status).toBe(201);
  return json<Provider>(response);
}

async function postSearch(
  ctx: TestContext,
  path: string,
  body: Record<string, unknown> = { query: "hello", limit: 5 },
): Promise<Response> {
  return request(ctx.app, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("provider adapters", () => {
  test("DeepSeek returns v1 and v2 Firecrawl-shaped responses", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "deepseek",
        type: "deepseek",
        baseUrl: upstream.url,
        apiKey: "sk-test",
        priority: 100,
      });

      const v1 = await postSearch(ctx, "/v1/search");
      expect(v1.status).toBe(200);
      const v1Payload = (await v1.json()) as { data: { title: string; url: string }[] };
      expect(Array.isArray(v1Payload.data)).toBe(true);
      expect(v1Payload.data[0]?.title).toBe("DeepSeek mock");

      const v2 = await postSearch(ctx, "/v2/search");
      const v2Payload = (await v2.json()) as {
        data: { web: { title: string; url: string }[] };
        creditsUsed: number;
      };
      expect(v2Payload.data.web[0]?.title).toBe("DeepSeek mock");
      expect(v2Payload.creditsUsed).toBe(0);

      const unified = await postSearch(ctx, "/api/search");
      const unifiedPayload = (await unified.json()) as { data: { web: { title: string }[] } };
      expect(unifiedPayload.data.web[0]?.title).toBe("DeepSeek mock");

      const deepseekRequest = upstream.requests.find(
        (entry) => entry.path === "/v1/tools/search",
      );
      expect(deepseekRequest?.headers.authorization).toBe("Bearer sk-test");
      const body = JSON.parse(deepseekRequest!.body!) as Record<string, unknown>;
      expect(body.query).toBe("hello");
      expect(body.count).toBe(5);
      expect(body.need_content).toBe(true);

      const logs = ctx.runtime.logger.query({ limit: 10 }).rows;
      expect(logs.length).toBe(3);
      expect(logs.every((row) => row.costUsd === 0.00075)).toBe(true);
      expect(logs.some((row) => row.creditsUsed === null)).toBe(true);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("OpenCode maps hosted search results and sends auth and org headers", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "opencode",
        type: "opencode",
        baseUrl: upstream.url,
        apiKey: "oc_sk_test",
        priority: 100,
        config: { orgId: "org-test" },
      });

      const v2 = await postSearch(ctx, "/v2/search", {
        query: "latest bun release",
        limit: 1,
      });
      expect(v2.status).toBe(200);
      const v2Payload = (await v2.json()) as {
        data: {
          web: {
            title: string;
            url: string;
            description: string;
            markdown: string;
            metadata: { publishedAt?: string };
          }[];
        };
        creditsUsed: number;
      };
      expect(v2Payload.data.web).toHaveLength(1);
      expect(v2Payload.data.web[0]?.title).toBe("OpenCode mock");
      expect(v2Payload.data.web[0]?.url).toBe("https://example.com/opencode");
      expect(v2Payload.data.web[0]?.description).toBe("");
      expect(v2Payload.data.web[0]?.markdown).toBe("An OpenCode hosted search result");
      expect(v2Payload.data.web[0]?.metadata.publishedAt).toBe("2026-10-22T00:00:00.000Z");
      expect(v2Payload.creditsUsed).toBe(0);

      const opencodeRequest = upstream.requests.find(
        (entry) => entry.path === "/console/api/websearch",
      );
      expect(opencodeRequest?.headers.authorization).toBe("Bearer oc_sk_test");
      expect(opencodeRequest?.headers["x-org-id"]).toBe("org-test");
      const body = JSON.parse(opencodeRequest!.body!) as Record<string, unknown>;
      expect(body).toEqual({ query: "latest bun release", providerID: "opencode" });

      const log = ctx.runtime.logger.query({ limit: 1 }).rows[0];
      expect(log?.costUsd).toBe(0.01);
      expect(log?.creditsUsed).toBe(0);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("OpenCode probe posts a health search", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "opencode",
        type: "opencode",
        baseUrl: upstream.url,
        apiKey: "oc_sk_test",
        priority: 100,
        config: { probeMode: "search" },
      });

      const tested = await request(ctx.app, "/api/providers/opencode/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as { ok: boolean; state: { health: string } };
      expect(result.ok).toBe(true);
      expect(result.state.health).toBe("healthy");

      const probeRequest = upstream.requests.find(
        (entry) => entry.path === "/console/api/websearch",
      );
      const body = JSON.parse(probeRequest!.body!) as Record<string, unknown>;
      expect(body.query).toBe("web search router health check");
      expect(body.providerID).toBe("opencode");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("OpenCode probe records workspace spend and balance", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "opencode",
        type: "opencode",
        baseUrl: upstream.url,
        apiKey: "oc_sk_test",
        priority: 100,
        config: { usageRange: "30d" },
      });

      const tested = await request(ctx.app, "/api/providers/opencode/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as {
        ok: boolean;
        billing: {
          balanceUsd: number | null;
          availableUsd: number | null;
          spendUsd: number | null;
          range: string | null;
          webSearchRequests: number | null;
          webSearchSpendUsd: number | null;
          billingMode: string | null;
          mode: string | null;
          checkedAt: string;
        } | null;
        state: { billing: { spendUsd: number | null } | null };
      };
      expect(result.ok).toBe(true);
      expect(result.billing?.balanceUsd).toBeCloseTo(12.34);
      expect(result.billing?.availableUsd).toBeCloseTo(10);
      expect(result.billing?.spendUsd).toBeCloseTo(18.01426762);
      expect(result.billing?.range).toBe("30d");
      expect(result.billing?.webSearchRequests).toBe(7);
      expect(result.billing?.webSearchSpendUsd).toBeCloseTo(0.07);
      expect(result.billing?.billingMode).toBe("pay-as-you-go");
      expect(result.billing?.checkedAt).toBeTruthy();
      expect(result.state.billing?.spendUsd).toBeCloseTo(18.01426762);

      const summaryRequest = upstream.requests.find((entry) =>
        entry.path.startsWith("/console/api/usage/summary"),
      );
      expect(summaryRequest?.path).toBe("/console/api/usage/summary?range=30d");
      expect(summaryRequest?.headers.authorization).toBe("Bearer oc_sk_test");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("OpenCode billing falls back to spend when Billing is forbidden", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      upstream.setBillingAccess("forbidden");
      await addProvider(ctx, {
        id: "opencode",
        type: "opencode",
        baseUrl: upstream.url,
        apiKey: "oc_sk_test",
        priority: 100,
      });

      const tested = await request(ctx.app, "/api/providers/opencode/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as {
        ok: boolean;
        billing: {
          balanceUsd: number | null;
          availableUsd: number | null;
          spendUsd: number | null;
          webSearchSpendUsd: number | null;
        } | null;
      };
      expect(result.ok).toBe(true);
      expect(result.billing?.balanceUsd).toBeNull();
      expect(result.billing?.availableUsd).toBeNull();
      expect(result.billing?.spendUsd).toBeCloseTo(18.01426762);
      expect(result.billing?.webSearchSpendUsd).toBeCloseTo(0.07);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("OpenCode usage probe skips the paid search request", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "opencode",
        type: "opencode",
        baseUrl: upstream.url,
        apiKey: "oc_sk_test",
        priority: 100,
        config: { probeMode: "usage" },
      });

      const tested = await request(ctx.app, "/api/providers/opencode/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as { ok: boolean; state: { health: string } };
      expect(result.ok).toBe(true);
      expect(result.state.health).toBe("healthy");
      expect(
        upstream.requests.some((entry) => entry.path === "/console/api/websearch"),
      ).toBe(false);
      expect(
        upstream.requests.some((entry) => entry.path.startsWith("/console/api/usage/summary")),
      ).toBe(true);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("OpenCode usage probe falls back to search when Usage is forbidden", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      upstream.setUsageAccess("forbidden");
      await addProvider(ctx, {
        id: "opencode",
        type: "opencode",
        baseUrl: upstream.url,
        apiKey: "oc_sk_test",
        priority: 100,
      });

      const tested = await request(ctx.app, "/api/providers/opencode/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as {
        ok: boolean;
        billing: { balanceUsd: number | null; spendUsd: number | null } | null;
        state: { health: string };
      };
      expect(result.ok).toBe(true);
      expect(result.state.health).toBe("healthy");
      expect(result.billing?.balanceUsd).toBeCloseTo(12.34);
      expect(result.billing?.spendUsd).toBeNull();
      expect(
        upstream.requests.some((entry) => entry.path === "/console/api/websearch"),
      ).toBe(true);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("OpenCode invalid JSON is classified as an invalid response", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "opencode",
        type: "opencode",
        baseUrl: upstream.url,
        apiKey: "oc_sk_test",
        priority: 100,
      });
      upstream.setMode("invalid");
      const response = await postSearch(ctx, "/v2/search");
      expect(response.status).toBe(502);
      const payload = (await response.json()) as {
        error: string;
        attempts: { failureKind: string }[];
      };
      expect(payload.error).toBe("All providers failed");
      expect(payload.attempts[0]?.failureKind).toBe("invalid_response");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("generic POST adapter maps configurable results", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      const custom = genericAdapter.metadata.presets!.find((preset) => preset.id === "custom")!;
      await addProvider(ctx, {
        id: "generic",
        type: "generic",
        baseUrl: upstream.url,
        priority: 100,
        config: custom.config,
      });
      const response = await postSearch(ctx, "/v2/search");
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        data: { web: { title: string; url: string }[] };
        creditsUsed: number;
      };
      expect(payload.data.web[0]?.title).toBe("Generic mock");
      expect(payload.creditsUsed).toBe(1);
      expect(upstream.requests[0]?.path).toBe("/search");

      const log = ctx.runtime.logger.query({ limit: 1 }).rows[0];
      expect(log?.creditsUsed).toBe(1);
      expect(log?.costUsd).toBeNull();
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("generic GET adapter sends query parameters", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      const searxng = genericAdapter.metadata.presets!.find((preset) => preset.id === "searxng")!;
      await addProvider(ctx, {
        id: "searxng",
        type: "generic",
        baseUrl: upstream.url,
        priority: 100,
        config: searxng.config,
      });
      const response = await postSearch(ctx, "/v2/search", { query: "hello world", limit: 3 });
      expect(response.status).toBe(200);
      const requestPath = upstream.requests[0]?.path ?? "";
      expect(requestPath.startsWith("/search?")).toBe(true);
      expect(requestPath).toContain("q=hello+world");
      expect(requestPath).toContain("format=json");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("generic presets are unique and pass validation", () => {
    const presets = genericAdapter.metadata.presets ?? [];
    expect(new Set(presets.map((preset) => preset.id)).size).toBe(presets.length);
    for (const preset of presets) {
      const issues = genericAdapter.validate({
        name: preset.label,
        type: "generic",
        baseUrl: preset.baseUrl || "https://example.com",
        config: preset.config,
      });
      expect(issues, `${preset.id}: ${issues.join("; ")}`).toEqual([]);
    }
  });

  test("DuckDuckGo Instant Answer preset maps related topics", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      const duckduckgo = genericAdapter.metadata.presets!.find(
        (preset) => preset.id === "duckduckgo",
      )!;
      await addProvider(ctx, {
        id: "duckduckgo",
        type: "generic",
        baseUrl: upstream.url,
        priority: 100,
        config: duckduckgo.config,
      });
      const response = await postSearch(ctx, "/v2/search", { query: "hello", limit: 3 });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-router-provider")).toBe("duckduckgo");
      const payload = (await response.json()) as {
        data: { web: { title: string; url: string }[] };
      };
      expect(payload.data.web).toHaveLength(1);
      expect(payload.data.web[0]?.title).toBe("DuckDuckGo result");
      expect(upstream.requests[0]?.path).toContain("format=json");
      expect(upstream.requests[0]?.path).toContain("q=hello");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Tavily preset sends bearer auth and max_results", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      const tavily = genericAdapter.metadata.presets!.find((preset) => preset.id === "tavily")!;
      await addProvider(ctx, {
        id: "tavily",
        type: "generic",
        baseUrl: upstream.url,
        apiKey: "tvly-test",
        priority: 100,
        config: tavily.config,
      });
      const response = await postSearch(ctx, "/v2/search", { query: "hello", limit: 4 });
      expect(response.status).toBe(200);
      const mockRequest = upstream.requests[0]!;
      expect(mockRequest.headers.authorization).toBe("Bearer tvly-test");
      const body = JSON.parse(mockRequest.body!) as Record<string, unknown>;
      expect(body.max_results).toBe(4);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Firecrawl search paths keep native envelopes and bridge to /v2/search", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "firecrawl",
        type: "firecrawl",
        baseUrl: upstream.url,
        priority: 100,
      });

      const v1 = await postSearch(ctx, "/v1/search");
      expect(v1.status).toBe(200);
      const v1Payload = (await v1.json()) as {
        success: boolean;
        data: { title: string }[];
      };
      expect(v1Payload.success).toBe(true);
      expect(v1Payload.data[0]?.title).toBe("Firecrawl mock");
      expect(upstream.requests[0]?.path).toBe("/v1/search");

      const v2 = await postSearch(ctx, "/v2/search");
      expect(v2.status).toBe(200);
      const v2Payload = (await v2.json()) as {
        success: boolean;
        data: { web: { title: string }[] };
        creditsUsed: number;
      };
      expect(v2Payload.data.web[0]?.title).toBe("Firecrawl mock");
      expect(v2Payload.creditsUsed).toBe(2);
      expect(upstream.requests[1]?.path).toBe("/v2/search");

      const unified = await postSearch(ctx, "/api/search");
      expect(unified.status).toBe(200);
      const unifiedPayload = (await unified.json()) as {
        data: { web: { title: string }[] };
        creditsUsed: number;
      };
      expect(unifiedPayload.data.web[0]?.title).toBe("Firecrawl mock");
      expect(unifiedPayload.creditsUsed).toBe(2);
      expect(upstream.requests[2]?.path).toBe("/v2/search");

      const short = await postSearch(ctx, "/search");
      expect(short.status).toBe(200);
      expect(upstream.requests[3]?.path).toBe("/v2/search");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Firecrawl rejects every non-search operation with 501 and no upstream request", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "firecrawl",
        type: "firecrawl",
        baseUrl: upstream.url,
        priority: 100,
      });
      ctx.runtime.db
        .prepare("UPDATE providers SET capabilities = ? WHERE id = ?")
        .run(
          JSON.stringify([
            "search",
            "scrape",
            "crawl",
            "map",
            "extract",
            "batch_scrape",
            "proxy",
          ]),
          "firecrawl",
        );
      expect((await ctx.runtime.providers.getPublic("firecrawl"))?.capabilities).toContain("scrape");

      for (const path of [
        "/v1/scrape",
        "/v2/scrape",
        "/v1/crawl",
        "/v2/crawl",
        "/v2/map",
        "/v1/extract",
        "/v2/batch/scrape",
        "/v1/team/credit-usage",
      ]) {
        const response = await request(ctx.app, path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: "https://example.com" }),
        });
        expect(response.status).toBe(501);
        const payload = (await response.json()) as { success: boolean; error: string };
        expect(payload.success).toBe(false);
        expect(payload.error).toContain("No enabled provider supports");
      }
      expect(upstream.requests.length).toBe(0);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Firecrawl adapter rejects non-search operations before fetching", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "firecrawl",
        type: "firecrawl",
        baseUrl: upstream.url,
        priority: 100,
      });
      const provider = (await ctx.runtime.providers.getInternal("firecrawl"))!;
      provider.capabilities = [
        "search",
        "scrape",
        "crawl",
        "map",
        "extract",
        "batch_scrape",
        "proxy",
      ];
      expect(firecrawlAdapter.supports(provider, "search")).toBe(true);
      for (const operation of [
        "scrape",
        "crawl",
        "map",
        "extract",
        "batch_scrape",
        "proxy",
      ] as const) {
        expect(firecrawlAdapter.supports(provider, operation)).toBe(false);
        expect(
          firecrawlAdapter.supports(provider, operation, ctx.runtime.settings.get()),
        ).toBe(false);
        const execution = await firecrawlAdapter.execute(
          provider,
          new Request("http://localhost/v1/search", { method: "POST" }),
          null,
          operation,
          ctx.runtime.settings.get(),
        );
        expect(execution.ok).toBe(false);
        expect(execution.response.status).toBe(501);
        expect(execution.failureKind).toBe("unsupported");
        expect(execution.error).toBe("Firecrawl supports search only");
        expect(await execution.response.json()).toEqual({
          success: false,
          error: "Firecrawl supports search only",
        });
      }
      expect(upstream.requests.length).toBe(0);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Firecrawl adapter beta setting gates direct supports and execute", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "firecrawl",
        type: "firecrawl",
        baseUrl: upstream.url,
        apiKey: "fc-beta",
        priority: 100,
      });
      const record = (await ctx.runtime.providers.getInternal("firecrawl"))!;
      const off: Settings = ctx.runtime.settings.get();
      const on: Settings = { ...off, beta: { firecrawlPassthrough: true } };
      const body = JSON.stringify({ url: "https://example.com" });
      const bodyBuffer = new TextEncoder().encode(body).buffer as ArrayBuffer;

      expect(firecrawlAdapter.supports(record, "scrape", off)).toBe(false);
      expect(firecrawlAdapter.supports(record, "scrape", on)).toBe(true);
      expect(firecrawlAdapter.supports(record, "search", off)).toBe(true);
      expect(firecrawlAdapter.supports(record, "search", on)).toBe(true);

      const blocked = await firecrawlAdapter.execute(
        record,
        new Request("http://localhost/v2/scrape", { method: "POST", body }),
        bodyBuffer,
        "scrape",
        off,
      );
      expect(blocked.ok).toBe(false);
      expect(blocked.response.status).toBe(501);
      expect(blocked.failureKind).toBe("unsupported");
      expect(blocked.error).toBe("Firecrawl supports search only");
      expect(upstream.requests.length).toBe(0);

      const allowed = await firecrawlAdapter.execute(
        record,
        new Request("http://localhost/v2/scrape", { method: "POST", body }),
        bodyBuffer,
        "scrape",
        on,
      );
      expect(allowed.ok).toBe(true);
      expect(allowed.response.status).toBe(200);
      expect(await allowed.response.json()).toEqual({
        success: true,
        data: { markdown: "# mock" },
      });
      expect(upstream.requests[0]?.path).toBe("/v2/scrape");
      expect(upstream.requests[0]?.body).toBe(body);
      expect(upstream.requests[0]?.headers.authorization).toBe("Bearer fc-beta");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Firecrawl beta passthrough restores legacy non-search paths and turns off immediately", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "firecrawl",
        type: "firecrawl",
        baseUrl: upstream.url,
        apiKey: "fc-beta",
        priority: 100,
      });
      const post = (path: string, payload: Record<string, unknown> = { url: "https://example.com" }) =>
        request(ctx.app, path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });

      const blocked = await post("/v2/scrape");
      expect(blocked.status).toBe(501);
      expect(((await blocked.json()) as { error: string }).error).toContain("supports");
      expect(upstream.requests.length).toBe(0);

      const enabled = await request(ctx.app, "/api/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ beta: { firecrawlPassthrough: true } }),
      });
      expect(enabled.status).toBe(200);
      expect(((await enabled.json()) as Settings).beta.firecrawlPassthrough).toBe(true);
      expect((await ctx.runtime.providers.getPublic("firecrawl"))?.capabilities).toEqual(["search"]);

      const scrape = await post("/v2/scrape");
      expect(scrape.status).toBe(200);
      expect(scrape.headers.get("x-router-provider")).toBe("firecrawl");
      expect(await scrape.json()).toEqual({ success: true, data: { markdown: "# mock" } });

      const cases: { path: string; expected: unknown }[] = [
        {
          path: "/v2/crawl",
          expected: { success: true, id: "mock-crawl", data: { crawl: "mock" } },
        },
        {
          path: "/v2/map",
          expected: { success: true, links: ["https://example.com/map"] },
        },
        {
          path: "/v1/extract",
          expected: { success: true, data: { extract: "mock" } },
        },
        {
          path: "/v2/batch/scrape",
          expected: {
            success: true,
            status: "completed",
            data: [{ markdown: "# batch mock" }],
          },
        },
        {
          path: "/v1/team/credit-usage?source=beta",
          expected: {
            success: true,
            data: { remainingCredits: 1_000, path: "/v1/team/credit-usage" },
          },
        },
      ];
      for (const entry of cases) {
        const response = await post(entry.path, {
          url: "https://example.com",
          marker: entry.path,
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(entry.expected);
      }

      expect(upstream.requests.map((entry) => entry.path)).toEqual([
        "/v2/scrape",
        "/v2/crawl",
        "/v2/map",
        "/v1/extract",
        "/v2/batch/scrape",
        "/v1/team/credit-usage?source=beta",
      ]);
      expect(upstream.requests[0]?.headers.authorization).toBe("Bearer fc-beta");
      expect(JSON.parse(upstream.requests[0]!.body!)).toEqual({ url: "https://example.com" });
      expect(JSON.parse(upstream.requests[1]!.body!)).toEqual({
        url: "https://example.com",
        marker: "/v2/crawl",
      });

      const disabled = await request(ctx.app, "/api/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ beta: { firecrawlPassthrough: false } }),
      });
      expect(disabled.status).toBe(200);
      expect(((await disabled.json()) as Settings).beta.firecrawlPassthrough).toBe(false);
      expect((await post("/v2/scrape")).status).toBe(501);
      expect(upstream.requests.length).toBe(6);

      const reenabled = await request(ctx.app, "/api/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ beta: { firecrawlPassthrough: true } }),
      });
      expect(reenabled.status).toBe(200);
      expect((await post("/v2/scrape")).status).toBe(200);
      expect(upstream.requests.length).toBe(7);

      const reset = await request(ctx.app, "/api/settings/reset", { method: "POST" });
      expect(reset.status).toBe(200);
      expect(((await reset.json()) as Settings).beta.firecrawlPassthrough).toBe(false);
      expect((await post("/v2/scrape")).status).toBe(501);
      expect(upstream.requests.length).toBe(7);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("unsupported operations return a clear 501", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "deepseek",
        type: "deepseek",
        baseUrl: upstream.url,
        apiKey: "sk-test",
      });
      const response = await postSearch(ctx, "/v2/scrape", { url: "https://example.com" });
      expect(response.status).toBe(501);
      const payload = (await response.json()) as { error: string };
      expect(payload.error).toContain("supports scrape");
      expect(upstream.requests.length).toBe(0);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("generic invalid JSON is classified as a failure", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      const custom = genericAdapter.metadata.presets!.find((preset) => preset.id === "custom")!;
      await addProvider(ctx, {
        id: "generic",
        type: "generic",
        baseUrl: upstream.url,
        config: custom.config,
      });
      upstream.setMode("invalid");
      const response = await postSearch(ctx, "/v2/search");
      expect(response.status).toBe(502);
      const payload = (await response.json()) as { error: string; attempts: { failureKind: string }[] };
      expect(payload.error).toBe("All providers failed");
      expect(payload.attempts[0]?.failureKind).toBe("invalid_response");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("SerpApi maps v1, v2, and unified search responses and limit", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "serapi",
        type: "serapi",
        baseUrl: upstream.url,
        apiKey: "serapi-test-key",
        priority: 100,
        config: {
          location: "Austin, Texas",
          gl: "us",
          hl: "en",
          googleDomain: "google.com",
          safe: "active",
          device: "desktop",
          noCache: true,
        },
      });

      const v1 = await postSearch(ctx, "/v1/search", { query: "hello world", limit: 2 });
      expect(v1.status).toBe(200);
      const v1Payload = (await v1.json()) as {
        success: boolean;
        data: {
          title: string;
          url: string;
          description: string;
          metadata: Record<string, unknown>;
        }[];
      };
      expect(v1Payload.success).toBe(true);
      expect(v1Payload.data).toHaveLength(2);
      expect(v1Payload.data[0]?.url).toBe("https://example.com/serapi");
      expect(v1Payload.data[0]?.title).toBe("SerpApi mock");
      expect(v1Payload.data[0]?.description).toBe("A SerpApi search result");
      expect(v1Payload.data[0]?.metadata).toMatchObject({
        position: 1,
        source: "Example",
        displayedLink: "example.com",
        siteName: "Example",
        publishedAt: "2026-02-01T00:00:00Z",
      });
      expect(v1Payload.data[1]?.title).toBe("SerpApi undated");
      expect(v1Payload.data.some((item) => item.title === "SerpApi missing link")).toBe(false);

      const v2 = await postSearch(ctx, "/v2/search", { query: "hello world", limit: 2 });
      expect(v2.status).toBe(200);
      const v2Payload = (await v2.json()) as {
        success: boolean;
        data: { web: { title: string; url: string }[] };
        creditsUsed: number;
      };
      expect(v2Payload.data.web).toHaveLength(2);
      expect(v2Payload.data.web[0]?.title).toBe("SerpApi mock");
      expect(v2Payload.creditsUsed).toBe(1);
      expect(JSON.stringify(v2Payload)).not.toContain("serapi-test-key");

      const unified = await postSearch(ctx, "/api/search", { query: "hello world", limit: 1 });
      expect(unified.status).toBe(200);
      const unifiedPayload = (await unified.json()) as {
        data: { web: { title: string }[] };
        creditsUsed: number;
      };
      expect(unifiedPayload.data.web).toHaveLength(1);
      expect(unifiedPayload.data.web[0]?.title).toBe("SerpApi mock");
      expect(unifiedPayload.creditsUsed).toBe(1);

      const firstRequest = upstream.requests[0]!;
      expect(firstRequest.method).toBe("GET");
      const url = new URL(firstRequest.path, "http://mock");
      expect(url.pathname).toBe("/search.json");
      expect(url.searchParams.get("api_key")).toBe("serapi-test-key");
      expect(url.searchParams.get("engine")).toBe("google");
      expect(url.searchParams.get("q")).toBe("hello world");
      expect(url.searchParams.get("num")).toBe("2");
      expect(url.searchParams.get("location")).toBe("Austin, Texas");
      expect(url.searchParams.get("gl")).toBe("us");
      expect(url.searchParams.get("hl")).toBe("en");
      expect(url.searchParams.get("google_domain")).toBe("google.com");
      expect(url.searchParams.get("safe")).toBe("active");
      expect(url.searchParams.get("device")).toBe("desktop");
      expect(url.searchParams.get("no_cache")).toBe("true");

      const logs = ctx.runtime.logger.query({ limit: 10 }).rows;
      expect(logs).toHaveLength(3);
      expect(logs.every((row) => row.creditsUsed === 1)).toBe(true);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("SerpApi accepts scalar overflow fields without allowing api_key override", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "serapi",
        type: "serapi",
        baseUrl: upstream.url,
        apiKey: "serapi-overflow-key",
        priority: 100,
        config: { location: "Austin, Texas", gl: "us", device: "desktop", noCache: true },
      });

      const response = await postSearch(ctx, "/v2/search", {
        query: "overflow",
        limit: 1,
        engine: "google_news",
        location: "London",
        gl: "gb",
        hl: "fr",
        google_domain: "google.co.uk",
        safe: "off",
        tbs: "qdr:d",
        device: "mobile",
        start: 10,
        no_cache: false,
        api_key: "attacker-key",
        unknown_field: "ignored",
      });
      expect(response.status).toBe(200);

      const firstUrl = new URL(upstream.requests[0]!.path, "http://mock");
      expect(firstUrl.searchParams.get("api_key")).toBe("serapi-overflow-key");
      expect(firstUrl.searchParams.get("engine")).toBe("google_news");
      expect(firstUrl.searchParams.get("location")).toBe("London");
      expect(firstUrl.searchParams.get("gl")).toBe("gb");
      expect(firstUrl.searchParams.get("hl")).toBe("fr");
      expect(firstUrl.searchParams.get("google_domain")).toBe("google.co.uk");
      expect(firstUrl.searchParams.get("safe")).toBe("off");
      expect(firstUrl.searchParams.get("tbs")).toBe("qdr:d");
      expect(firstUrl.searchParams.get("device")).toBe("mobile");
      expect(firstUrl.searchParams.get("start")).toBe("10");
      expect(firstUrl.searchParams.get("no_cache")).toBe("false");
      expect(firstUrl.searchParams.get("unknown_field")).toBeNull();
      expect(firstUrl.searchParams.get("q")).toBe("overflow");
      expect(firstUrl.searchParams.get("num")).toBe("1");

      const nonScalar = await postSearch(ctx, "/v2/search", {
        query: "ignored objects",
        limit: 1,
        engine: { value: "bing" },
        location: ["Paris"],
        gl: null,
        no_cache: { value: false },
        api_key: "attacker-key-2",
      });
      expect(nonScalar.status).toBe(200);
      const secondUrl = new URL(upstream.requests[1]!.path, "http://mock");
      expect(secondUrl.searchParams.get("api_key")).toBe("serapi-overflow-key");
      expect(secondUrl.searchParams.get("engine")).toBe("google");
      expect(secondUrl.searchParams.get("location")).toBe("Austin, Texas");
      expect(secondUrl.searchParams.get("gl")).toBe("us");
      expect(secondUrl.searchParams.get("device")).toBe("desktop");
      expect(secondUrl.searchParams.get("no_cache")).toBe("true");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("SerpApi account probe returns credits and redacts the echoed api_key", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "serapi",
        type: "serapi",
        baseUrl: upstream.url,
        apiKey: "serapi-probe-secret",
        priority: 100,
      });
      upstream.setSerapiCredits(321, 2_000);

      const tested = await request(ctx.app, "/api/providers/serapi/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as {
        ok: boolean;
        statusCode: number | null;
        body: string | null;
        failureKind: string | null;
        credits: {
          remainingCredits: number;
          planCredits: number | null;
          periodEnd: string | null;
        } | null;
        state: {
          health: string;
          creditsRemaining: number | null;
          creditsPlan: number | null;
          creditsPeriodEnd: string | null;
          creditsCheckedAt: string | null;
        };
      };
      expect(result.ok).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.failureKind).toBeNull();
      expect(result.body).not.toBeNull();
      expect(result.body).not.toContain("serapi-probe-secret");
      expect(result.body).toContain("[redacted]");
      expect(result.credits).toEqual({
        remainingCredits: 321,
        planCredits: 2_000,
        periodEnd: "2027-01-15T00:00:00.000Z",
      });
      expect(result.state.health).toBe("healthy");
      expect(result.state.creditsRemaining).toBe(321);
      expect(result.state.creditsPlan).toBe(2_000);
      expect(result.state.creditsPeriodEnd).toBe("2027-01-15T00:00:00.000Z");
      expect(result.state.creditsCheckedAt).not.toBeNull();

      const accountRequest = upstream.requests.at(-1)!;
      expect(accountRequest.method).toBe("GET");
      const accountUrl = new URL(accountRequest.path, "http://mock");
      expect(accountUrl.pathname).toBe("/account");
      expect([...accountUrl.searchParams.keys()]).toEqual(["api_key"]);
      expect(accountUrl.searchParams.get("api_key")).toBe("serapi-probe-secret");
      expect(upstream.requests.some((entry) => entry.path.startsWith("/search.json"))).toBe(false);

      upstream.setSerapiAccountMode("fallback");
      upstream.setSerapiCredits(42, 500);
      const fallbackTested = await request(ctx.app, "/api/providers/serapi/test", {
        method: "POST",
      });
      const fallback = (await fallbackTested.json()) as {
        ok: boolean;
        body: string | null;
        credits: {
          remainingCredits: number;
          planCredits: number | null;
          periodEnd: string | null;
        } | null;
      };
      expect(fallback.ok).toBe(true);
      expect(fallback.body).not.toContain("serapi-probe-secret");
      expect(fallback.credits).toEqual({
        remainingCredits: 42,
        planCredits: 500,
        periodEnd: "2027-01-15T00:00:00.000Z",
      });
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("SerpApi account quota failure returns credits and disables the provider", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "serapi",
        type: "serapi",
        baseUrl: upstream.url,
        apiKey: "serapi-quota-key",
        priority: 100,
      });
      upstream.setSerapiCredits(0, 2_000);

      const tested = await request(ctx.app, "/api/providers/serapi/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
        error: string | null;
        credits: {
          remainingCredits: number;
          planCredits: number | null;
          periodEnd: string | null;
        } | null;
        state: { health: string; creditsRemaining: number | null };
      };
      expect(result.ok).toBe(false);
      expect(result.failureKind).toBe("quota");
      expect(result.statusCode).toBe(200);
      expect(result.body).not.toContain("serapi-quota-key");
      expect(result.error).toContain("0 remaining searches");
      expect(result.credits).toEqual({
        remainingCredits: 0,
        planCredits: 2_000,
        periodEnd: "2027-01-15T00:00:00.000Z",
      });
      expect(result.state.health).toBe("unhealthy");
      expect(result.state.creditsRemaining).toBe(0);

      upstream.setSerapiCredits(10, 2_000);
      upstream.setSerapiAccountMode("fail429OutOfSearches");
      const limited = await request(ctx.app, "/api/providers/serapi/test", { method: "POST" });
      const limitedResult = (await limited.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
      };
      expect(limitedResult.ok).toBe(false);
      expect(limitedResult.statusCode).toBe(429);
      expect(limitedResult.failureKind).toBe("quota");
      expect(limitedResult.body).not.toContain("serapi-quota-key");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("SerpApi account probe classifies auth failures, invalid payloads, and redacts errors", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "serapi",
        type: "serapi",
        baseUrl: upstream.url,
        apiKey: "serapi-bad-key",
        priority: 100,
      });

      upstream.setSerapiAccountMode("fail401");
      const unauthorized = await request(ctx.app, "/api/providers/serapi/test", { method: "POST" });
      const unauthorizedResult = (await unauthorized.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
        error: string | null;
      };
      expect(unauthorizedResult.ok).toBe(false);
      expect(unauthorizedResult.statusCode).toBe(401);
      expect(unauthorizedResult.failureKind).toBe("auth");
      expect(unauthorizedResult.body).not.toContain("serapi-bad-key");
      expect(unauthorizedResult.error).toBe("Invalid API key");

      upstream.setSerapiAccountMode("invalid");
      const invalid = await request(ctx.app, "/api/providers/serapi/test", { method: "POST" });
      const invalidResult = (await invalid.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
      };
      expect(invalidResult.ok).toBe(false);
      expect(invalidResult.statusCode).toBe(200);
      expect(invalidResult.failureKind).toBe("invalid_response");
      expect(invalidResult.body).not.toContain("serapi-bad-key");

      upstream.setSerapiAccountMode("unexpected");
      const unexpected = await request(ctx.app, "/api/providers/serapi/test", { method: "POST" });
      const unexpectedResult = (await unexpected.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
      };
      expect(unexpectedResult.ok).toBe(false);
      expect(unexpectedResult.statusCode).toBe(200);
      expect(unexpectedResult.failureKind).toBe("invalid_response");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("SerpApi search probe consumes one search and validates organic_results", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "serapi",
        type: "serapi",
        baseUrl: upstream.url,
        apiKey: "serapi-search-probe-key",
        priority: 100,
        config: { probeMode: "search" },
      });

      const tested = await request(ctx.app, "/api/providers/serapi/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as {
        ok: boolean;
        statusCode: number | null;
        body: string | null;
        failureKind: string | null;
        state: { health: string };
      };
      expect(result.ok).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.failureKind).toBeNull();
      expect(result.state.health).toBe("healthy");
      expect(result.body).not.toContain("serapi-search-probe-key");
      expect(result.body).toContain("[redacted]");
      expect(upstream.requests.some((entry) => entry.path.startsWith("/account"))).toBe(false);

      const probeRequest = upstream.requests.find((entry) =>
        entry.path.startsWith("/search.json"),
      )!;
      expect(probeRequest.method).toBe("GET");
      const probeUrl = new URL(probeRequest.path, "http://mock");
      expect(probeUrl.searchParams.get("api_key")).toBe("serapi-search-probe-key");
      expect(probeUrl.searchParams.get("engine")).toBe("google");
      expect(probeUrl.searchParams.get("q")).toBe("web search router health check");
      expect(probeUrl.searchParams.get("num")).toBe("1");

      upstream.setSerapiSearchMode("unexpected");
      const unexpected = await request(ctx.app, "/api/providers/serapi/test", { method: "POST" });
      const unexpectedResult = (await unexpected.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
      };
      expect(unexpectedResult.ok).toBe(false);
      expect(unexpectedResult.statusCode).toBe(200);
      expect(unexpectedResult.failureKind).toBe("invalid_response");

      upstream.setSerapiSearchMode("invalid");
      const invalid = await request(ctx.app, "/api/providers/serapi/test", { method: "POST" });
      const invalidResult = (await invalid.json()) as {
        ok: boolean;
        failureKind: string | null;
      };
      expect(invalidResult.ok).toBe(false);
      expect(invalidResult.failureKind).toBe("invalid_response");

      upstream.setSerapiSearchMode("fail429OutOfSearches");
      const limited = await request(ctx.app, "/api/providers/serapi/test", { method: "POST" });
      const limitedResult = (await limited.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
      };
      expect(limitedResult.ok).toBe(false);
      expect(limitedResult.statusCode).toBe(429);
      expect(limitedResult.failureKind).toBe("quota");
      expect(limitedResult.body).not.toContain("serapi-search-probe-key");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("SerpApi classifies a 429 out-of-searches response as quota", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "serapi",
        type: "serapi",
        baseUrl: upstream.url,
        apiKey: "serapi-rate-key",
        priority: 100,
      });

      upstream.setSerapiSearchMode("fail429");
      const rateLimited = await postSearch(ctx, "/v2/search");
      expect(rateLimited.status).toBe(502);
      const ratePayload = (await rateLimited.json()) as {
        error: string;
        attempts: { failureKind: string | null }[];
      };
      expect(ratePayload.error).toBe("All providers failed");
      expect(ratePayload.attempts[0]?.failureKind).toBe("rate_limit");

      upstream.setSerapiSearchMode("fail429OutOfSearches");
      const exhausted = await postSearch(ctx, "/v2/search");
      expect(exhausted.status).toBe(502);
      const exhaustedPayload = (await exhausted.json()) as {
        attempts: { failureKind: string | null; error: string | null }[];
      };
      expect(exhaustedPayload.attempts[0]?.failureKind).toBe("quota");
      expect(JSON.stringify(exhaustedPayload)).not.toContain("serapi-rate-key");
      const provider = await ctx.runtime.providers.getPublic("serapi");
      expect(provider?.health).toBe("unhealthy");
      expect(provider?.lastStatusCode).toBe(429);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("SerpApi handles invalid JSON, error status, empty results, and upstream errors", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      ctx.runtime.settings.update({ routing: { failureThreshold: 10 } });
      await addProvider(ctx, {
        id: "serapi",
        type: "serapi",
        baseUrl: upstream.url,
        apiKey: "serapi-error-key",
        priority: 100,
      });

      upstream.setSerapiSearchMode("invalid");
      const invalid = await postSearch(ctx, "/v2/search");
      expect(invalid.status).toBe(502);
      const invalidPayload = (await invalid.json()) as {
        attempts: { failureKind: string | null }[];
      };
      expect(invalidPayload.attempts[0]?.failureKind).toBe("invalid_response");

      upstream.setSerapiSearchMode("errorStatus");
      const errorStatus = await postSearch(ctx, "/v2/search");
      expect(errorStatus.status).toBe(502);
      const errorPayload = (await errorStatus.json()) as {
        attempts: { failureKind: string | null; statusCode: number | null }[];
      };
      expect(errorPayload.attempts[0]?.failureKind).toBe("server");
      expect(errorPayload.attempts[0]?.statusCode).toBe(502);

      upstream.setSerapiSearchMode("unexpected");
      const unexpected = await postSearch(ctx, "/v2/search");
      expect(unexpected.status).toBe(502);
      const unexpectedPayload = (await unexpected.json()) as {
        attempts: { failureKind: string | null }[];
      };
      expect(unexpectedPayload.attempts[0]?.failureKind).toBe("invalid_response");

      upstream.setSerapiSearchMode("empty");
      const empty = await postSearch(ctx, "/v2/search");
      expect(empty.status).toBe(200);
      const emptyPayload = (await empty.json()) as {
        success: boolean;
        data: { web: unknown[] };
        creditsUsed: number;
      };
      expect(emptyPayload.success).toBe(true);
      expect(emptyPayload.data.web).toEqual([]);
      expect(emptyPayload.creditsUsed).toBe(1);
      const emptyLog = ctx.runtime.logger.query({ limit: 1 }).rows[0];
      expect(emptyLog?.creditsUsed).toBe(1);

      upstream.setSerapiSearchMode("fail401");
      const unauthorized = await postSearch(ctx, "/v2/search");
      expect(unauthorized.status).toBe(502);
      const unauthorizedPayload = (await unauthorized.json()) as {
        attempts: { failureKind: string | null }[];
      };
      expect(unauthorizedPayload.attempts[0]?.failureKind).toBe("auth");

      upstream.setSerapiSearchMode("fail500");
      const serverError = await postSearch(ctx, "/v2/search");
      expect(serverError.status).toBe(502);
      const serverPayload = (await serverError.json()) as {
        attempts: { failureKind: string | null }[];
      };
      expect(serverPayload.attempts[0]?.failureKind).toBe("server");

      upstream.setSerapiSearchMode("fail400");
      const clientError = await postSearch(ctx, "/v2/search");
      expect(clientError.status).toBe(400);
      const clientPayload = (await clientError.json()) as { error: string };
      expect(clientPayload.error).toBe("Bad request from upstream");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("SerpApi validates base URL, paths, and probe mode", async () => {
    const ctx = await createTestContext();
    try {
      const response = await request(ctx.app, "/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "bad-serapi",
          type: "serapi",
          baseUrl: "ftp://example.com",
          config: {
            searchPath: "search.json",
            accountPath: "account",
            probeMode: "auto",
          },
        }),
      });
      expect(response.status).toBe(400);
      const payload = (await response.json()) as { issues: string[] };
      const issues = payload.issues.join("; ");
      expect(issues).toContain("Base URL must be a valid http(s) URL");
      expect(issues).toContain("Search path must start with /");
      expect(issues).toContain("Account path must start with /");
      expect(issues).toContain('Probe mode must be "account" or "search"');
    } finally {
      ctx.close();
    }
  });

  test("Exa maps v1, v2, and unified search responses and records cost", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      upstream.setExaCostTotal(0.007);
      await addProvider(ctx, {
        id: "exa",
        type: "exa",
        baseUrl: upstream.url,
        apiKey: "exa-test-key",
        priority: 100,
        config: {
          type: "neural",
          category: "company",
          includeDomains: ["example.com"],
          excludeDomains: ["spam.example"],
          contents: { text: true, highlights: true },
        },
      });

      const v1 = await postSearch(ctx, "/v1/search", { query: "exa query", limit: 2 });
      expect(v1.status).toBe(200);
      const v1Payload = (await v1.json()) as {
        success: boolean;
        data: {
          title: string;
          url: string;
          description: string;
          markdown?: string;
          metadata: Record<string, unknown>;
        }[];
      };
      expect(v1Payload.success).toBe(true);
      expect(v1Payload.data).toHaveLength(2);
      expect(v1Payload.data[0]?.url).toBe("https://example.com/exa");
      expect(v1Payload.data[0]?.title).toBe("Exa mock");
      expect(v1Payload.data[0]?.description).toBe("Exa search summary");
      expect(v1Payload.data[0]?.markdown).toBe("An Exa search result");
      expect(v1Payload.data[0]?.metadata).toMatchObject({
        author: "Exa Author",
        id: "exa-1",
        favicon: "https://example.com/favicon.ico",
        image: "https://example.com/image.png",
        publishedAt: "2026-03-01T00:00:00.000Z",
        score: 0.91,
      });
      expect(v1Payload.data[1]?.title).toBe("Exa highlights");
      expect(v1Payload.data[1]?.description).toBe("First highlight");
      expect(v1Payload.data[1]?.markdown).toBe("Highlights content");

      const v2 = await postSearch(ctx, "/v2/search", { query: "exa query", limit: 3 });
      expect(v2.status).toBe(200);
      const v2Payload = (await v2.json()) as {
        success: boolean;
        data: { web: { title: string; description: string; url: string }[] };
        creditsUsed: number;
      };
      expect(v2Payload.data.web).toHaveLength(3);
      expect(v2Payload.data.web[2]?.title).toBe("Exa content fallback");
      expect(v2Payload.data.web[2]?.description).toBe("Fallback content");
      expect(v2Payload.creditsUsed).toBe(0);
      expect(JSON.stringify(v2Payload)).not.toContain("exa-test-key");

      const unified = await postSearch(ctx, "/api/search", { query: "exa query", limit: 10 });
      expect(unified.status).toBe(200);
      const unifiedPayload = (await unified.json()) as {
        data: { web: { title: string; url: string }[] };
        creditsUsed: number;
      };
      expect(unifiedPayload.data.web.map((item) => item.title)).toEqual([
        "Exa mock",
        "Exa highlights",
        "Exa content fallback",
        "Exa fourth",
      ]);
      expect(unifiedPayload.data.web.some((item) => item.title === "Exa missing url")).toBe(false);
      expect(unifiedPayload.creditsUsed).toBe(0);

      const firstRequest = upstream.requests[0]!;
      expect(firstRequest.method).toBe("POST");
      expect(firstRequest.path).toBe("/search");
      expect(firstRequest.headers["x-api-key"]).toBe("exa-test-key");
      expect(firstRequest.headers["content-type"]).toContain("application/json");
      const body = JSON.parse(firstRequest.body!) as Record<string, unknown>;
      expect(body).toEqual({
        query: "exa query",
        numResults: 2,
        type: "neural",
        contents: { text: true, highlights: true },
        category: "company",
        includeDomains: ["example.com"],
        excludeDomains: ["spam.example"],
      });

      const logs = ctx.runtime.logger.query({ limit: 10 }).rows;
      expect(logs).toHaveLength(3);
      expect(logs.every((row) => row.costUsd === 0.007)).toBe(true);
      expect(logs.every((row) => row.creditsUsed !== 1)).toBe(true);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Exa defaults its request body and leaves costUsd null without costDollars", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      upstream.setExaCostTotal(null);
      await addProvider(ctx, {
        id: "exa",
        type: "exa",
        baseUrl: upstream.url,
        apiKey: "exa-default-key",
        priority: 100,
      });

      const response = await postSearch(ctx, "/v2/search", { query: "defaults", limit: 1 });
      expect(response.status).toBe(200);
      const request = upstream.requests[0]!;
      expect(request.headers["x-api-key"]).toBe("exa-default-key");
      const body = JSON.parse(request.body!) as Record<string, unknown>;
      expect(body).toEqual({
        query: "defaults",
        numResults: 1,
        type: "auto",
        contents: { text: true },
      });

      const log = ctx.runtime.logger.query({ limit: 1 }).rows[0];
      expect(log?.costUsd).toBeNull();
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Exa forwards safe overflow filters and ignores forbidden fields", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "exa",
        type: "exa",
        baseUrl: upstream.url,
        apiKey: "exa-overflow-key",
        priority: 100,
        config: {
          type: "auto",
          category: "config-cat",
          includeDomains: ["configured.example"],
          contents: { text: true },
        },
      });

      const response = await postSearch(ctx, "/v2/search", {
        query: "overflow",
        limit: 1,
        type: "keyword",
        category: "research",
        includeDomains: ["override.example"],
        excludeDomains: ["blocked.example"],
        startPublishedDate: "2025-01-01",
        endPublishedDate: "2025-12-31",
        userLocation: "US",
        moderation: true,
        contents: { text: true, highlights: true },
        api_key: "attacker-key",
        apiKey: "attacker-key-2",
        stream: true,
        outputSchema: { type: "object" },
        unknown_field: "ignored",
      });
      expect(response.status).toBe(200);

      const firstRequest = upstream.requests[0]!;
      expect(firstRequest.headers["x-api-key"]).toBe("exa-overflow-key");
      expect(JSON.stringify(firstRequest.headers)).not.toContain("attacker-key");
      const firstBody = JSON.parse(firstRequest.body!) as Record<string, unknown>;
      expect(firstBody).toEqual({
        query: "overflow",
        numResults: 1,
        type: "keyword",
        contents: { text: true, highlights: true },
        category: "research",
        includeDomains: ["override.example"],
        excludeDomains: ["blocked.example"],
        startPublishedDate: "2025-01-01",
        endPublishedDate: "2025-12-31",
        userLocation: "US",
        moderation: true,
      });
      expect(firstBody).not.toHaveProperty("api_key");
      expect(firstBody).not.toHaveProperty("apiKey");
      expect(firstBody).not.toHaveProperty("stream");
      expect(firstBody).not.toHaveProperty("outputSchema");
      expect(firstBody).not.toHaveProperty("unknown_field");

      const invalid = await postSearch(ctx, "/v2/search", {
        query: "ignored overflow",
        limit: 1,
        type: "",
        category: 5,
        includeDomains: "not-an-array",
        excludeDomains: [1, "example.com"],
        contents: "bad",
        startPublishedDate: null,
        userLocation: ["US"],
        moderation: { value: true },
        api_key: "attacker-key-3",
        stream: true,
        outputSchema: { type: "object" },
      });
      expect(invalid.status).toBe(200);
      const secondBody = JSON.parse(upstream.requests[1]!.body!) as Record<string, unknown>;
      expect(secondBody).toEqual({
        query: "ignored overflow",
        numResults: 1,
        type: "auto",
        contents: { text: true },
        category: "config-cat",
        includeDomains: ["configured.example"],
      });
      expect(secondBody).not.toHaveProperty("api_key");
      expect(secondBody).not.toHaveProperty("stream");
      expect(secondBody).not.toHaveProperty("outputSchema");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Exa team probe is free and redacts the echoed key", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "exa",
        type: "exa",
        baseUrl: upstream.url,
        apiKey: "exa-team-secret",
        priority: 100,
      });

      const tested = await request(ctx.app, "/api/providers/exa/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
        state: {
          health: string;
          creditsRemaining: number | null;
          creditsCheckedAt: string | null;
        };
      };
      expect(result.ok).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.failureKind).toBeNull();
      expect(result.body).not.toBeNull();
      expect(result.body).not.toContain("exa-team-secret");
      expect(result.body).toContain("[redacted]");
      expect(result.state.health).toBe("healthy");
      expect(result.state.creditsRemaining).toBeNull();
      expect(result.state.creditsCheckedAt).toBeNull();

      expect(upstream.requests).toHaveLength(1);
      const teamRequest = upstream.requests[0]!;
      expect(teamRequest.method).toBe("GET");
      expect(teamRequest.path).toBe("/websets/v0/teams/me");
      expect(teamRequest.headers["x-api-key"]).toBe("exa-team-secret");
      expect(upstream.requests.some((entry) => entry.path.startsWith("/search"))).toBe(false);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Exa team probe classifies auth, quota, rate-limit, server, and payload failures", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "exa",
        type: "exa",
        baseUrl: upstream.url,
        apiKey: "exa-team-error-key",
        priority: 100,
      });

      upstream.setExaTeamMode("fail401");
      const unauthorized = await request(ctx.app, "/api/providers/exa/test", { method: "POST" });
      const unauthorizedResult = (await unauthorized.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
        error: string | null;
        hint: string | null;
      };
      expect(unauthorizedResult.ok).toBe(false);
      expect(unauthorizedResult.statusCode).toBe(401);
      expect(unauthorizedResult.failureKind).toBe("auth");
      expect(unauthorizedResult.error).toContain("Exa returned 401 (INVALID_API_KEY)");
      expect(unauthorizedResult.error).not.toContain("exa-team-error-key");
      expect(unauthorizedResult.body).not.toContain("exa-team-error-key");
      expect(unauthorizedResult.hint).toContain("Authentication failed");

      upstream.setExaTeamMode("fail402");
      const quotaResult = (await (
        await request(ctx.app, "/api/providers/exa/test", { method: "POST" })
      ).json()) as { ok: boolean; failureKind: string | null; hint: string | null };
      expect(quotaResult.ok).toBe(false);
      expect(quotaResult.failureKind).toBe("quota");
      expect(quotaResult.hint).toContain("credits");

      upstream.setExaTeamMode("fail429");
      const rateResult = (await (
        await request(ctx.app, "/api/providers/exa/test", { method: "POST" })
      ).json()) as { ok: boolean; failureKind: string | null };
      expect(rateResult.ok).toBe(false);
      expect(rateResult.failureKind).toBe("rate_limit");

      upstream.setExaTeamMode("fail500");
      const serverResult = (await (
        await request(ctx.app, "/api/providers/exa/test", { method: "POST" })
      ).json()) as { ok: boolean; failureKind: string | null };
      expect(serverResult.ok).toBe(false);
      expect(serverResult.failureKind).toBe("server");

      upstream.setExaTeamMode("invalid");
      const invalidResult = (await (
        await request(ctx.app, "/api/providers/exa/test", { method: "POST" })
      ).json()) as { ok: boolean; statusCode: number | null; failureKind: string | null };
      expect(invalidResult.ok).toBe(false);
      expect(invalidResult.statusCode).toBe(200);
      expect(invalidResult.failureKind).toBe("invalid_response");

      upstream.setExaTeamMode("unexpected");
      const unexpectedResult = (await (
        await request(ctx.app, "/api/providers/exa/test", { method: "POST" })
      ).json()) as { ok: boolean; failureKind: string | null };
      expect(unexpectedResult.ok).toBe(false);
      expect(unexpectedResult.failureKind).toBe("invalid_response");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Exa team 403 and 404 fall back to a lite search probe", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "exa",
        type: "exa",
        baseUrl: upstream.url,
        apiKey: "exa-fallback-key",
        priority: 100,
      });

      upstream.setExaTeamMode("fail403");
      const forbidden = await request(ctx.app, "/api/providers/exa/test", { method: "POST" });
      expect(forbidden.status).toBe(200);
      const forbiddenResult = (await forbidden.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        state: { health: string };
      };
      expect(forbiddenResult.ok).toBe(true);
      expect(forbiddenResult.statusCode).toBe(200);
      expect(forbiddenResult.failureKind).toBeNull();
      expect(forbiddenResult.state.health).toBe("healthy");
      expect(upstream.requests[0]?.method).toBe("GET");
      expect(upstream.requests[0]?.path).toBe("/websets/v0/teams/me");
      const firstSearch = upstream.requests[1]!;
      expect(firstSearch.method).toBe("POST");
      expect(firstSearch.path).toBe("/search");
      expect(firstSearch.headers["x-api-key"]).toBe("exa-fallback-key");
      expect(JSON.parse(firstSearch.body!)).toEqual({
        query: "web search router health check",
        numResults: 1,
        type: "lite",
      });

      upstream.setExaTeamMode("fail404");
      const missing = await request(ctx.app, "/api/providers/exa/test", { method: "POST" });
      const missingResult = (await missing.json()) as { ok: boolean; failureKind: string | null };
      expect(missingResult.ok).toBe(true);
      expect(missingResult.failureKind).toBeNull();
      const searches = upstream.requests.filter((entry) => entry.path === "/search");
      expect(searches).toHaveLength(2);

      upstream.setExaTeamMode("fail403");
      upstream.setExaSearchMode("fail402");
      const failed = await request(ctx.app, "/api/providers/exa/test", { method: "POST" });
      const failedResult = (await failed.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
      };
      expect(failedResult.ok).toBe(false);
      expect(failedResult.statusCode).toBe(402);
      expect(failedResult.failureKind).toBe("quota");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Exa search probe mode always uses a lite search and validates results", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "exa",
        type: "exa",
        baseUrl: upstream.url,
        apiKey: "exa-search-probe-key",
        priority: 100,
        config: { probeMode: "search" },
      });

      const tested = await request(ctx.app, "/api/providers/exa/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
        state: { health: string };
      };
      expect(result.ok).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.failureKind).toBeNull();
      expect(result.state.health).toBe("healthy");
      expect(upstream.requests.some((entry) => entry.path.startsWith("/websets"))).toBe(false);
      const probeRequest = upstream.requests[0]!;
      expect(probeRequest.method).toBe("POST");
      expect(probeRequest.path).toBe("/search");
      expect(probeRequest.headers["x-api-key"]).toBe("exa-search-probe-key");
      expect(JSON.parse(probeRequest.body!)).toEqual({
        query: "web search router health check",
        numResults: 1,
        type: "lite",
      });

      upstream.setExaSearchMode("fail401");
      const unauthorized = await request(ctx.app, "/api/providers/exa/test", { method: "POST" });
      const unauthorizedResult = (await unauthorized.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
        error: string | null;
      };
      expect(unauthorizedResult.ok).toBe(false);
      expect(unauthorizedResult.statusCode).toBe(401);
      expect(unauthorizedResult.failureKind).toBe("auth");
      expect(unauthorizedResult.body).not.toContain("exa-search-probe-key");
      expect(unauthorizedResult.error).not.toContain("exa-search-probe-key");
      expect(unauthorizedResult.error).toContain("Exa returned 401 (INVALID_API_KEY)");

      upstream.setExaSearchMode("unexpected");
      const unexpected = await request(ctx.app, "/api/providers/exa/test", { method: "POST" });
      const unexpectedResult = (await unexpected.json()) as {
        ok: boolean;
        failureKind: string | null;
      };
      expect(unexpectedResult.ok).toBe(false);
      expect(unexpectedResult.failureKind).toBe("invalid_response");

      upstream.setExaSearchMode("invalid");
      const invalid = await request(ctx.app, "/api/providers/exa/test", { method: "POST" });
      const invalidResult = (await invalid.json()) as {
        ok: boolean;
        failureKind: string | null;
      };
      expect(invalidResult.ok).toBe(false);
      expect(invalidResult.failureKind).toBe("invalid_response");

      upstream.setExaSearchMode("fail429");
      const limited = await request(ctx.app, "/api/providers/exa/test", { method: "POST" });
      const limitedResult = (await limited.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
      };
      expect(limitedResult.ok).toBe(false);
      expect(limitedResult.statusCode).toBe(429);
      expect(limitedResult.failureKind).toBe("rate_limit");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Exa search errors classify auth, quota, rate limit, and include tags", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      ctx.runtime.settings.update({ routing: { failureThreshold: 10 } });
      await addProvider(ctx, {
        id: "exa",
        type: "exa",
        baseUrl: upstream.url,
        apiKey: "exa-search-secret",
        priority: 100,
      });

      upstream.setExaSearchMode("fail401");
      const unauthorized = await postSearch(ctx, "/v2/search");
      expect(unauthorized.status).toBe(502);
      const unauthorizedPayload = (await unauthorized.json()) as {
        error: string;
        attempts: { failureKind: string | null; error: string | null; statusCode: number | null }[];
      };
      expect(unauthorizedPayload.error).toBe("All providers failed");
      expect(unauthorizedPayload.attempts[0]?.failureKind).toBe("auth");
      expect(unauthorizedPayload.attempts[0]?.statusCode).toBe(401);
      expect(unauthorizedPayload.attempts[0]?.error).toContain(
        "Exa returned 401 (INVALID_API_KEY): Invalid API key: [redacted]",
      );
      expect(JSON.stringify(unauthorizedPayload)).not.toContain("exa-search-secret");

      upstream.setExaSearchMode("fail429");
      const rateLimited = await postSearch(ctx, "/v2/search");
      expect(rateLimited.status).toBe(502);
      const ratePayload = (await rateLimited.json()) as {
        attempts: { failureKind: string | null; error: string | null }[];
      };
      expect(ratePayload.attempts[0]?.failureKind).toBe("rate_limit");
      expect(ratePayload.attempts[0]?.error).toContain("Exa returned 429 (RATE_LIMITED)");

      upstream.setExaSearchMode("fail500");
      const serverError = await postSearch(ctx, "/v2/search");
      expect(serverError.status).toBe(502);
      const serverPayload = (await serverError.json()) as {
        attempts: { failureKind: string | null; error: string | null }[];
      };
      expect(serverPayload.attempts[0]?.failureKind).toBe("server");
      expect(serverPayload.attempts[0]?.error).toContain("Exa returned 500 (INTERNAL_ERROR)");

      upstream.setExaSearchMode("errorPayload");
      const clientError = await postSearch(ctx, "/v2/search");
      expect(clientError.status).toBe(400);
      const clientText = await clientError.text();
      expect(clientText).not.toContain("exa-search-secret");
      const clientPayload = JSON.parse(clientText) as { error: string; tag: string };
      expect(clientPayload.tag).toBe("MOCK_ERROR");
      expect(clientPayload.error).toBe("Exa mock error for [redacted]");
      const clientLog = ctx.runtime.logger.query({ limit: 1 }).rows[0];
      expect(clientLog?.error).toContain("Exa returned 400 (MOCK_ERROR)");
      expect(JSON.stringify(clientLog)).not.toContain("exa-search-secret");

      upstream.setExaSearchMode("fail402");
      const quota = await postSearch(ctx, "/v2/search");
      expect(quota.status).toBe(502);
      const quotaPayload = (await quota.json()) as {
        attempts: { failureKind: string | null; error: string | null }[];
      };
      expect(quotaPayload.attempts[0]?.failureKind).toBe("quota");
      expect(quotaPayload.attempts[0]?.error).toContain("Exa returned 402 (INSUFFICIENT_CREDITS)");
      const provider = await ctx.runtime.providers.getPublic("exa");
      expect(provider?.health).toBe("unhealthy");
      expect(provider?.lastStatusCode).toBe(402);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Exa handles invalid JSON, unexpected payloads, empty results, and missing queries", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "exa",
        type: "exa",
        baseUrl: upstream.url,
        apiKey: "exa-payload-key",
        priority: 100,
      });

      upstream.setExaSearchMode("invalid");
      const invalid = await postSearch(ctx, "/v2/search");
      expect(invalid.status).toBe(502);
      const invalidPayload = (await invalid.json()) as {
        attempts: { failureKind: string | null; error: string | null }[];
      };
      expect(invalidPayload.attempts[0]?.failureKind).toBe("invalid_response");
      expect(invalidPayload.attempts[0]?.error).toBe("Exa returned invalid JSON");

      upstream.setExaSearchMode("unexpected");
      const unexpected = await postSearch(ctx, "/v2/search");
      expect(unexpected.status).toBe(502);
      const unexpectedPayload = (await unexpected.json()) as {
        attempts: { failureKind: string | null; error: string | null }[];
      };
      expect(unexpectedPayload.attempts[0]?.failureKind).toBe("invalid_response");
      expect(unexpectedPayload.attempts[0]?.error).toBe("Exa returned an unexpected payload");

      upstream.setExaSearchMode("empty");
      const empty = await postSearch(ctx, "/v2/search");
      expect(empty.status).toBe(200);
      const emptyPayload = (await empty.json()) as {
        success: boolean;
        data: { web: unknown[] };
        creditsUsed: number;
      };
      expect(emptyPayload.success).toBe(true);
      expect(emptyPayload.data.web).toEqual([]);
      expect(emptyPayload.creditsUsed).toBe(0);

      const requestCount = upstream.requests.length;
      const missing = await postSearch(ctx, "/v2/search", { limit: 5 });
      expect(missing.status).toBe(400);
      expect(((await missing.json()) as { error: string }).error).toBe(
        "A non-empty query is required",
      );
      const blank = await postSearch(ctx, "/v2/search", { query: "   ", limit: 5 });
      expect(blank.status).toBe(400);
      expect(upstream.requests.length).toBe(requestCount);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Exa validates base URL, paths, probe mode, arrays, and contents", async () => {
    const ctx = await createTestContext();
    try {
      const response = await request(ctx.app, "/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "bad-exa",
          type: "exa",
          baseUrl: "ftp://example.com",
          config: {
            searchPath: "search",
            teamPath: "websets/v0/teams/me",
            probeMode: "auto",
            type: "",
            category: 5,
            includeDomains: "example.com",
            excludeDomains: [1, "example.com"],
            contents: ["text"],
          },
        }),
      });
      expect(response.status).toBe(400);
      const payload = (await response.json()) as { issues: string[] };
      const issues = payload.issues.join("; ");
      expect(issues).toContain("Base URL must be a valid http(s) URL");
      expect(issues).toContain("Search path must start with /");
      expect(issues).toContain("Team path must start with /");
      expect(issues).toContain('Probe mode must be "team" or "search"');
      expect(issues).toContain("Type must be a non-empty string");
      expect(issues).toContain("Category must be a non-empty string");
      expect(issues).toContain("Include domains must be an array of strings");
      expect(issues).toContain("Exclude domains must be an array of strings");
      expect(issues).toContain("Contents must be an object");
    } finally {
      ctx.close();
    }
  });

  test("Tavily maps v1, v2, and unified search responses and records credits", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "tavily",
        type: "tavily",
        baseUrl: upstream.url,
        apiKey: "tvly-test-key",
        priority: 100,
        config: {
          searchPath: "/search",
          usagePath: "/usage",
          searchDepth: "advanced",
          topic: "news",
          includeAnswer: "advanced",
          includeRawContent: "markdown",
          includeImages: true,
          includeUsage: true,
          includeDomains: ["example.com"],
          excludeDomains: ["spam.example"],
        },
      });

      const v1 = await postSearch(ctx, "/v1/search", { query: "tavily query", limit: 2 });
      expect(v1.status).toBe(200);
      const v1Payload = (await v1.json()) as {
        success: boolean;
        data: {
          title: string;
          url: string;
          description: string;
          markdown?: string;
          metadata: Record<string, unknown>;
        }[];
      };
      expect(v1Payload.success).toBe(true);
      expect(v1Payload.data).toHaveLength(2);
      expect(v1Payload.data[0]?.url).toBe("https://example.com/tavily");
      expect(v1Payload.data[0]?.title).toBe("Tavily mock");
      expect(v1Payload.data[0]?.description).toBe("A Tavily search result");
      expect(v1Payload.data[0]?.markdown).toBe("# Tavily raw");
      expect(v1Payload.data[0]?.metadata).toMatchObject({
        id: "tavily-1",
        favicon: "https://example.com/favicon.ico",
        publishedAt: "2026-02-01T00:00:00Z",
        score: 0.94,
      });
      expect(v1Payload.data[1]?.title).toBe("Tavily second");

      const v2 = await postSearch(ctx, "/v2/search", { query: "tavily query", limit: 3 });
      expect(v2.status).toBe(200);
      const v2Payload = (await v2.json()) as {
        success: boolean;
        data: { web: { title: string; description: string; url: string }[] };
        creditsUsed: number;
      };
      expect(v2Payload.success).toBe(true);
      expect(v2Payload.data.web).toHaveLength(3);
      expect(v2Payload.data.web[2]?.title).toBe("Tavily third");
      expect(v2Payload.creditsUsed).toBe(2);
      expect(JSON.stringify(v2Payload)).not.toContain("tvly-test-key");

      const unified = await postSearch(ctx, "/api/search", { query: "tavily query", limit: 10 });
      expect(unified.status).toBe(200);
      const unifiedPayload = (await unified.json()) as {
        data: { web: { title: string; url: string }[] };
        creditsUsed: number;
      };
      expect(unifiedPayload.data.web.map((item) => item.title)).toEqual([
        "Tavily mock",
        "Tavily second",
        "Tavily third",
        "Tavily fourth",
      ]);
      expect(unifiedPayload.data.web.some((item) => item.title === "Tavily missing url")).toBe(false);
      expect(unifiedPayload.creditsUsed).toBe(2);

      const firstRequest = upstream.requests[0]!;
      expect(firstRequest.method).toBe("POST");
      expect(firstRequest.path).toBe("/search");
      expect(firstRequest.headers.authorization).toBe("Bearer tvly-test-key");
      expect(firstRequest.headers["content-type"]).toContain("application/json");
      expect(JSON.parse(firstRequest.body!)).toEqual({
        query: "tavily query",
        max_results: 2,
        search_depth: "advanced",
        include_usage: true,
        topic: "news",
        include_answer: "advanced",
        include_raw_content: "markdown",
        include_images: true,
        include_domains: ["example.com"],
        exclude_domains: ["spam.example"],
      });

      const logs = ctx.runtime.logger.query({ limit: 10 }).rows;
      expect(logs).toHaveLength(3);
      expect(logs.every((row) => row.creditsUsed === 2)).toBe(true);
      expect(logs.every((row) => row.costUsd === null)).toBe(true);

      const provider = await ctx.runtime.providers.getInternal("tavily");
      const body = await new Response(JSON.stringify({ query: "raw", limit: 1 })).arrayBuffer();
      const execution = await tavilyAdapter.execute(
        provider!,
        new Request("http://localhost/v2/search", { method: "POST" }),
        body,
        "search",
        ctx.runtime.settings.get(),
      );
      expect(execution.ok).toBe(true);
      expect(JSON.stringify(execution.searchResponse?.raw)).not.toContain("tvly-test-key");
      expect(execution.searchResponse?.raw).toMatchObject({ api_key: "[redacted]" });
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Tavily clamps max_results and forwards safe overflow fields", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "tavily",
        type: "tavily",
        baseUrl: upstream.url,
        apiKey: "tvly-overflow-key",
        priority: 100,
      });

      const defaults = await postSearch(ctx, "/v2/search", { query: "defaults", limit: 50 });
      expect(defaults.status).toBe(200);
      expect(JSON.parse(upstream.requests[0]!.body!)).toEqual({
        query: "defaults",
        max_results: 20,
        search_depth: "basic",
        include_usage: true,
      });

      const overflow = await postSearch(ctx, "/v2/search", {
        query: "overflow",
        limit: 1,
        search_depth: "ultra-fast",
        topic: "finance",
        max_results: 99,
        include_answer: true,
        include_raw_content: "text",
        include_images: true,
        include_image_descriptions: true,
        include_domains: ["a.example"],
        exclude_domains: ["b.example"],
        include_domains_mode: "strict",
        time_range: "week",
        start_date: "2026-01-01",
        end_date: "2026-01-31",
        country: "us",
        chunks_per_source: 3,
        include_published_date: true,
        filter_by_published_date: "2026-01-15",
        max_age_hours: 48,
        language: "en",
        filter_by_language: "en",
        include_favicon: true,
        auto_parameters: false,
        exact_match: true,
        include_usage: false,
        safe_search: true,
        api_key: "attacker-key",
        authorization: "Bearer attacker-token",
        headers: { authorization: "Bearer attacker-token" },
        unknown_field: "ignored",
      });
      expect(overflow.status).toBe(200);
      const overflowRequest = upstream.requests[1]!;
      expect(overflowRequest.headers.authorization).toBe("Bearer tvly-overflow-key");
      expect(JSON.stringify(overflowRequest.headers)).not.toContain("attacker-token");
      const overflowBody = JSON.parse(overflowRequest.body!) as Record<string, unknown>;
      expect(overflowBody).toEqual({
        query: "overflow",
        max_results: 20,
        search_depth: "ultra-fast",
        include_usage: false,
        topic: "finance",
        include_answer: true,
        include_raw_content: "text",
        include_images: true,
        include_image_descriptions: true,
        include_domains: ["a.example"],
        exclude_domains: ["b.example"],
        include_domains_mode: "strict",
        time_range: "week",
        start_date: "2026-01-01",
        end_date: "2026-01-31",
        country: "us",
        chunks_per_source: 3,
        include_published_date: true,
        filter_by_published_date: "2026-01-15",
        max_age_hours: 48,
        language: "en",
        filter_by_language: "en",
        include_favicon: true,
        auto_parameters: false,
        exact_match: true,
        safe_search: true,
      });
      expect(overflowBody).not.toHaveProperty("api_key");
      expect(overflowBody).not.toHaveProperty("authorization");
      expect(overflowBody).not.toHaveProperty("headers");
      expect(overflowBody).not.toHaveProperty("unknown_field");

      const invalid = await postSearch(ctx, "/v2/search", {
        query: "ignored overflow",
        limit: 5,
        search_depth: "turbo",
        topic: { value: "news" },
        max_results: "not-a-number",
        include_answer: ["advanced"],
        include_raw_content: 4,
        include_images: "yes",
        include_image_descriptions: "no",
        include_domains: "example.com",
        exclude_domains: [1, "example.com"],
        include_domains_mode: 5,
        time_range: false,
        start_date: null,
        end_date: [],
        chunks_per_source: { value: 2 },
        include_published_date: null,
        filter_by_published_date: { value: "2026-01-01" },
        max_age_hours: "soon",
        language: ["en"],
        filter_by_language: 5,
        include_favicon: "yes",
        auto_parameters: null,
        exact_match: 1,
        include_usage: "no",
        safe_search: { value: true },
        api_key: "attacker-key",
      });
      expect(invalid.status).toBe(200);
      expect(JSON.parse(upstream.requests[2]!.body!)).toEqual({
        query: "ignored overflow",
        max_results: 5,
        search_depth: "basic",
        include_usage: true,
      });

      const clampedLow = await postSearch(ctx, "/v2/search", {
        query: "clamped low",
        limit: 5,
        max_results: 0,
      });
      expect(clampedLow.status).toBe(200);
      expect(JSON.parse(upstream.requests[3]!.body!)).toEqual({
        query: "clamped low",
        max_results: 1,
        search_depth: "basic",
        include_usage: true,
      });
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Tavily maps result fields, drops items without urls, and sorts by score", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      upstream.setTavilyResults([
        {
          id: "one",
          title: "One",
          url: "https://example.com/one",
          content: "One content",
          raw_content: 42,
          published_date: 123,
          score: "high",
          favicon: "https://example.com/favicon.ico",
        },
        { title: "No url", content: "Dropped" },
        {
          url: "https://example.com/two",
          title: "Two",
          content: "Two content",
          raw_content: "Raw two",
          score: 0.5,
          published_date: "2026-03-01",
        },
      ]);
      await addProvider(ctx, {
        id: "tavily",
        type: "tavily",
        baseUrl: upstream.url,
        apiKey: "tvly-map-key",
        priority: 100,
      });

      const response = await postSearch(ctx, "/v2/search", { query: "shape", limit: 10 });
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        data: {
          web: {
            title: string;
            url: string;
            description: string;
            markdown?: string;
            metadata: Record<string, unknown>;
          }[];
        };
        creditsUsed: number;
      };
      expect(payload.data.web).toHaveLength(2);
      expect(payload.data.web[0]?.url).toBe("https://example.com/two");
      expect(payload.data.web[0]?.markdown).toBe("Raw two");
      expect(payload.data.web[0]?.metadata).toMatchObject({
        publishedAt: "2026-03-01",
        score: 0.5,
      });
      expect(payload.data.web[1]?.url).toBe("https://example.com/one");
      expect(payload.data.web[1]?.description).toBe("One content");
      expect(payload.data.web[1]?.markdown).toBe("One content");
      expect(payload.data.web[1]?.metadata).toMatchObject({
        id: "one",
        favicon: "https://example.com/favicon.ico",
      });
      expect(payload.data.web[1]?.metadata.publishedAt).toBeUndefined();
      expect(payload.data.web[1]?.metadata.score).toBeUndefined();
      expect(payload.creditsUsed).toBe(1);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Tavily default usage probe is free, refreshes credits, and redacts the echoed key", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "tavily",
        type: "tavily",
        baseUrl: upstream.url,
        apiKey: "tvly-probe-secret",
        priority: 100,
      });
      upstream.setTavilyCredits(321, 2_000);

      const tested = await request(ctx.app, "/api/providers/tavily/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
        credits: {
          remainingCredits: number;
          planCredits: number | null;
          periodEnd: string | null;
        } | null;
        state: {
          health: string;
          creditsRemaining: number | null;
          creditsPlan: number | null;
          creditsPeriodEnd: string | null;
          creditsCheckedAt: string | null;
        };
      };
      expect(result.ok).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.failureKind).toBeNull();
      expect(result.body).not.toBeNull();
      expect(result.body).not.toContain("tvly-probe-secret");
      expect(result.body).toContain("[redacted]");
      expect(result.credits).toEqual({
        remainingCredits: 321,
        planCredits: 2_000,
        periodEnd: null,
      });
      expect(result.state.health).toBe("healthy");
      expect(result.state.creditsRemaining).toBe(321);
      expect(result.state.creditsPlan).toBe(2_000);
      expect(result.state.creditsPeriodEnd).toBeNull();
      expect(result.state.creditsCheckedAt).not.toBeNull();

      const usageRequest = upstream.requests.at(-1)!;
      expect(usageRequest.method).toBe("GET");
      expect(usageRequest.path).toBe("/usage");
      expect(usageRequest.headers.authorization).toBe("Bearer tvly-probe-secret");
      expect(upstream.requests.some((entry) => entry.path === "/search")).toBe(false);

      upstream.setTavilyUsageMode("accountOnly");
      upstream.setTavilyCredits(42, 500);
      const fallback = (await (
        await request(ctx.app, "/api/providers/tavily/test", { method: "POST" })
      ).json()) as {
        ok: boolean;
        credits: {
          remainingCredits: number;
          planCredits: number | null;
          periodEnd: string | null;
        } | null;
      };
      expect(fallback.ok).toBe(true);
      expect(fallback.credits).toEqual({
        remainingCredits: 42,
        planCredits: 500,
        periodEnd: null,
      });

      upstream.setTavilyUsageMode("nullKeyLimit");
      upstream.setTavilyCredits(10, 100);
      const nullLimit = (await (
        await request(ctx.app, "/api/providers/tavily/test", { method: "POST" })
      ).json()) as {
        ok: boolean;
        credits: {
          remainingCredits: number;
          planCredits: number | null;
          periodEnd: string | null;
        } | null;
      };
      expect(nullLimit.ok).toBe(true);
      expect(nullLimit.credits).toEqual({
        remainingCredits: 10,
        planCredits: 100,
        periodEnd: null,
      });

      upstream.setTavilyUsageMode("noCredits");
      const noCredits = (await (
        await request(ctx.app, "/api/providers/tavily/test", { method: "POST" })
      ).json()) as {
        ok: boolean;
        credits: unknown;
      };
      expect(noCredits.ok).toBe(true);
      expect(noCredits.credits ?? null).toBeNull();

      upstream.setTavilyUsageMode("unexpected");
      const unexpected = (await (
        await request(ctx.app, "/api/providers/tavily/test", { method: "POST" })
      ).json()) as { ok: boolean; statusCode: number | null; failureKind: string | null; body: string | null };
      expect(unexpected.ok).toBe(false);
      expect(unexpected.statusCode).toBe(200);
      expect(unexpected.failureKind).toBe("invalid_response");
      expect(unexpected.body).not.toContain("tvly-probe-secret");

      upstream.setTavilyUsageMode("invalid");
      const invalid = (await (
        await request(ctx.app, "/api/providers/tavily/test", { method: "POST" })
      ).json()) as { ok: boolean; statusCode: number | null; failureKind: string | null };
      expect(invalid.ok).toBe(false);
      expect(invalid.statusCode).toBe(200);
      expect(invalid.failureKind).toBe("invalid_response");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Tavily usage probe zero credits fails quota and classifies failures", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "tavily",
        type: "tavily",
        baseUrl: upstream.url,
        apiKey: "tvly-quota-secret",
        priority: 100,
      });
      upstream.setTavilyCredits(0, 2_000);
      const exhausted = (await (
        await request(ctx.app, "/api/providers/tavily/test", { method: "POST" })
      ).json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
        error: string | null;
        credits: {
          remainingCredits: number;
          planCredits: number | null;
          periodEnd: string | null;
        } | null;
        state: { health: string; creditsRemaining: number | null };
      };
      expect(exhausted.ok).toBe(false);
      expect(exhausted.statusCode).toBe(200);
      expect(exhausted.failureKind).toBe("quota");
      expect(exhausted.body).not.toContain("tvly-quota-secret");
      expect(exhausted.error).toContain("0 remaining credits");
      expect(exhausted.credits).toEqual({
        remainingCredits: 0,
        planCredits: 2_000,
        periodEnd: null,
      });
      expect(exhausted.state.health).toBe("unhealthy");
      expect(exhausted.state.creditsRemaining).toBe(0);

      upstream.setTavilyCredits(10, 2_000);
      const cases: Array<{
        mode: "fail401" | "fail429" | "fail432" | "fail433" | "fail434" | "fail500";
        statusCode: number;
        failureKind: string;
        errorText: string;
      }> = [
        {
          mode: "fail401",
          statusCode: 401,
          failureKind: "auth",
          errorText: "Tavily returned 401: Invalid API key: [redacted]",
        },
        {
          mode: "fail429",
          statusCode: 429,
          failureKind: "rate_limit",
          errorText: "Tavily returned 429: Rate limit exceeded",
        },
        {
          mode: "fail432",
          statusCode: 432,
          failureKind: "quota",
          errorText: "Tavily returned 432: Plan usage limit reached",
        },
        {
          mode: "fail433",
          statusCode: 433,
          failureKind: "quota",
          errorText: "Tavily returned 433: Pay-as-you-go usage limit reached",
        },
        {
          mode: "fail434",
          statusCode: 434,
          failureKind: "rate_limit",
          errorText: "Tavily returned 434: Too many concurrent requests",
        },
        {
          mode: "fail500",
          statusCode: 500,
          failureKind: "server",
          errorText: "Tavily returned 500: Server error",
        },
      ];
      for (const entry of cases) {
        upstream.setTavilyUsageMode(entry.mode);
        const tested = await request(ctx.app, "/api/providers/tavily/test", { method: "POST" });
        const result = (await tested.json()) as {
          ok: boolean;
          statusCode: number | null;
          failureKind: string | null;
          body: string | null;
          error: string | null;
        };
        expect(result.ok).toBe(false);
        expect(result.statusCode).toBe(entry.statusCode);
        expect(result.failureKind).toBe(entry.failureKind);
        expect(result.error).toContain(entry.errorText);
        expect(result.error).not.toContain("tvly-quota-secret");
        expect(result.body).not.toContain("tvly-quota-secret");
      }
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Tavily search probe consumes one search and validates results", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      await addProvider(ctx, {
        id: "tavily",
        type: "tavily",
        baseUrl: upstream.url,
        apiKey: "tvly-search-probe-key",
        priority: 100,
        config: { probeMode: "search" },
      });

      const tested = await request(ctx.app, "/api/providers/tavily/test", { method: "POST" });
      expect(tested.status).toBe(200);
      const result = (await tested.json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
        state: { health: string };
      };
      expect(result.ok).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.failureKind).toBeNull();
      expect(result.state.health).toBe("healthy");
      expect(result.body).not.toContain("tvly-search-probe-key");
      expect(result.body).toContain("[redacted]");
      expect(upstream.requests.some((entry) => entry.path === "/usage")).toBe(false);
      const probeRequest = upstream.requests[0]!;
      expect(probeRequest.method).toBe("POST");
      expect(probeRequest.path).toBe("/search");
      expect(probeRequest.headers.authorization).toBe("Bearer tvly-search-probe-key");
      expect(JSON.parse(probeRequest.body!)).toEqual({
        query: "web search router health check",
        max_results: 1,
        search_depth: "basic",
      });

      upstream.setTavilySearchMode("fail401");
      const unauthorized = (await (
        await request(ctx.app, "/api/providers/tavily/test", { method: "POST" })
      ).json()) as {
        ok: boolean;
        statusCode: number | null;
        failureKind: string | null;
        body: string | null;
        error: string | null;
        hint: string | null;
      };
      expect(unauthorized.ok).toBe(false);
      expect(unauthorized.statusCode).toBe(401);
      expect(unauthorized.failureKind).toBe("auth");
      expect(unauthorized.body).not.toContain("tvly-search-probe-key");
      expect(unauthorized.error).toContain("Tavily returned 401: Invalid API key: [redacted]");
      expect(unauthorized.hint).toContain("Authentication failed");

      upstream.setTavilySearchMode("unexpected");
      const unexpected = (await (
        await request(ctx.app, "/api/providers/tavily/test", { method: "POST" })
      ).json()) as { ok: boolean; failureKind: string | null };
      expect(unexpected.ok).toBe(false);
      expect(unexpected.failureKind).toBe("invalid_response");

      upstream.setTavilySearchMode("missingResults");
      const missing = (await (
        await request(ctx.app, "/api/providers/tavily/test", { method: "POST" })
      ).json()) as { ok: boolean; failureKind: string | null };
      expect(missing.ok).toBe(false);
      expect(missing.failureKind).toBe("invalid_response");

      upstream.setTavilySearchMode("invalid");
      const invalid = (await (
        await request(ctx.app, "/api/providers/tavily/test", { method: "POST" })
      ).json()) as { ok: boolean; failureKind: string | null };
      expect(invalid.ok).toBe(false);
      expect(invalid.failureKind).toBe("invalid_response");

      upstream.setTavilySearchMode("fail429");
      const limited = (await (
        await request(ctx.app, "/api/providers/tavily/test", { method: "POST" })
      ).json()) as { ok: boolean; statusCode: number | null; failureKind: string | null };
      expect(limited.ok).toBe(false);
      expect(limited.statusCode).toBe(429);
      expect(limited.failureKind).toBe("rate_limit");
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Tavily search errors parse detail shapes and classify statuses", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      ctx.runtime.settings.update({ routing: { failureThreshold: 10 } });
      await addProvider(ctx, {
        id: "tavily",
        type: "tavily",
        baseUrl: upstream.url,
        apiKey: "tvly-error-secret",
        priority: 100,
      });

      upstream.setTavilySearchMode("fail401");
      const unauthorized = await postSearch(ctx, "/v2/search");
      expect(unauthorized.status).toBe(502);
      const unauthorizedPayload = (await unauthorized.json()) as {
        error: string;
        attempts: { failureKind: string | null; error: string | null; statusCode: number | null }[];
      };
      expect(unauthorizedPayload.error).toBe("All providers failed");
      expect(unauthorizedPayload.attempts[0]?.failureKind).toBe("auth");
      expect(unauthorizedPayload.attempts[0]?.statusCode).toBe(401);
      expect(unauthorizedPayload.attempts[0]?.error).toBe(
        "Tavily returned 401: Invalid API key: [redacted]",
      );
      expect(JSON.stringify(unauthorizedPayload)).not.toContain("tvly-error-secret");

      upstream.setTavilySearchMode("fail422");
      const validation = await postSearch(ctx, "/v2/search");
      expect(validation.status).toBe(422);
      const validationText = await validation.text();
      expect(validationText).not.toContain("tvly-error-secret");
      const validationPayload = JSON.parse(validationText) as {
        detail: { msg: string }[];
      };
      expect(validationPayload.detail.map((item) => item.msg)).toEqual([
        "Input should be less than or equal to 20",
        "Input should be general, news, or finance",
      ]);
      const validationLog = ctx.runtime.logger.query({ limit: 1 }).rows[0];
      expect(validationLog?.error).toContain(
        "Tavily returned 422: Input should be less than or equal to 20; Input should be general, news, or finance",
      );

      upstream.setTavilySearchMode("detailString");
      const detailString = await postSearch(ctx, "/v2/search");
      expect(detailString.status).toBe(400);
      const detailText = await detailString.text();
      expect(detailText).not.toContain("tvly-error-secret");
      expect(JSON.parse(detailText)).toEqual({ detail: "Bad request for [redacted]" });
      const detailLog = ctx.runtime.logger.query({ limit: 1 }).rows[0];
      expect(detailLog?.error).toBe("Tavily returned 400: Bad request for [redacted]");

      upstream.setTavilySearchMode("errorPayload");
      const errorPayload = await postSearch(ctx, "/v2/search");
      expect(errorPayload.status).toBe(400);
      const errorText = await errorPayload.text();
      expect(errorText).not.toContain("tvly-error-secret");
      expect(JSON.parse(errorText)).toEqual({ error: "Tavily mock error for [redacted]" });

      upstream.setTavilySearchMode("messagePayload");
      const messagePayload = await postSearch(ctx, "/v2/search");
      expect(messagePayload.status).toBe(400);
      const messageText = await messagePayload.text();
      expect(messageText).not.toContain("tvly-error-secret");
      expect(JSON.parse(messageText)).toEqual({ message: "Tavily mock message for [redacted]" });

      const failedCases: Array<{
        mode: "fail402" | "fail429" | "fail432" | "fail433" | "fail434" | "fail500";
        statusCode: number;
        failureKind: string;
        errorText: string;
      }> = [
        {
          mode: "fail402",
          statusCode: 402,
          failureKind: "quota",
          errorText: "Tavily returned 402: Insufficient credits",
        },
        {
          mode: "fail429",
          statusCode: 429,
          failureKind: "rate_limit",
          errorText: "Tavily returned 429: Rate limit exceeded",
        },
        {
          mode: "fail432",
          statusCode: 432,
          failureKind: "quota",
          errorText: "Tavily returned 432: Plan usage limit reached",
        },
        {
          mode: "fail433",
          statusCode: 433,
          failureKind: "quota",
          errorText: "Tavily returned 433: Pay-as-you-go usage limit reached",
        },
        {
          mode: "fail434",
          statusCode: 434,
          failureKind: "rate_limit",
          errorText: "Tavily returned 434: Too many concurrent requests",
        },
        {
          mode: "fail500",
          statusCode: 500,
          failureKind: "server",
          errorText: "Tavily returned 500: Server error",
        },
      ];
      for (const entry of failedCases) {
        upstream.setTavilySearchMode(entry.mode);
        const response = await postSearch(ctx, "/v2/search");
        expect(response.status).toBe(502);
        const payload = (await response.json()) as {
          attempts: { failureKind: string | null; error: string | null; statusCode: number | null }[];
        };
        expect(payload.attempts[0]?.failureKind).toBe(entry.failureKind);
        expect(payload.attempts[0]?.statusCode).toBe(entry.statusCode);
        expect(payload.attempts[0]?.error).toContain(entry.errorText);
        expect(JSON.stringify(payload)).not.toContain("tvly-error-secret");
      }
      const provider = await ctx.runtime.providers.getPublic("tavily");
      expect(provider?.health).toBe("unhealthy");
      expect(provider?.lastStatusCode).toBe(500);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Tavily handles invalid JSON, unexpected payloads, empty results, and missing queries", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      ctx.runtime.settings.update({ routing: { failureThreshold: 10 } });
      await addProvider(ctx, {
        id: "tavily",
        type: "tavily",
        baseUrl: upstream.url,
        apiKey: "tvly-payload-key",
        priority: 100,
      });

      upstream.setTavilySearchMode("invalid");
      const invalid = await postSearch(ctx, "/v2/search");
      expect(invalid.status).toBe(502);
      const invalidPayload = (await invalid.json()) as {
        attempts: { failureKind: string | null; error: string | null }[];
      };
      expect(invalidPayload.attempts[0]?.failureKind).toBe("invalid_response");
      expect(invalidPayload.attempts[0]?.error).toBe("Tavily returned invalid JSON");

      upstream.setTavilySearchMode("unexpected");
      const unexpected = await postSearch(ctx, "/v2/search");
      expect(unexpected.status).toBe(502);
      const unexpectedPayload = (await unexpected.json()) as {
        attempts: { failureKind: string | null; error: string | null }[];
      };
      expect(unexpectedPayload.attempts[0]?.failureKind).toBe("invalid_response");
      expect(unexpectedPayload.attempts[0]?.error).toBe("Tavily returned an unexpected payload");

      upstream.setTavilySearchMode("missingResults");
      const missing = await postSearch(ctx, "/v2/search");
      expect(missing.status).toBe(502);
      const missingPayload = (await missing.json()) as {
        attempts: { failureKind: string | null; error: string | null }[];
      };
      expect(missingPayload.attempts[0]?.failureKind).toBe("invalid_response");
      expect(missingPayload.attempts[0]?.error).toBe("Tavily returned an unexpected payload");

      upstream.setTavilySearchMode("empty");
      const empty = await postSearch(ctx, "/v2/search");
      expect(empty.status).toBe(200);
      const emptyPayload = (await empty.json()) as {
        success: boolean;
        data: { web: unknown[] };
        creditsUsed: number;
      };
      expect(emptyPayload.success).toBe(true);
      expect(emptyPayload.data.web).toEqual([]);
      expect(emptyPayload.creditsUsed).toBe(1);
      const emptyLog = ctx.runtime.logger.query({ limit: 1 }).rows[0];
      expect(emptyLog?.creditsUsed).toBe(1);
      expect(emptyLog?.costUsd).toBeNull();

      const requestCount = upstream.requests.length;
      const missingQuery = await postSearch(ctx, "/v2/search", { limit: 5 });
      expect(missingQuery.status).toBe(400);
      expect(((await missingQuery.json()) as { error: string }).error).toBe(
        "A non-empty query is required",
      );
      const blankQuery = await postSearch(ctx, "/v2/search", { query: "   ", limit: 5 });
      expect(blankQuery.status).toBe(400);
      expect(upstream.requests.length).toBe(requestCount);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Tavily validates base URL, paths, probe mode, depth, topic, and field types", async () => {
    const ctx = await createTestContext();
    try {
      const response = await request(ctx.app, "/api/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "bad-tavily",
          type: "tavily",
          baseUrl: "ftp://example.com",
          config: {
            searchPath: "search",
            usagePath: "usage",
            probeMode: "auto",
            searchDepth: "deep",
            topic: "sports",
            includeAnswer: "full",
            includeRawContent: "html",
            includeImages: "yes",
            includeUsage: "yes",
            includeDomains: "example.com",
            excludeDomains: [1, "example.com"],
          },
        }),
      });
      expect(response.status).toBe(400);
      const payload = (await response.json()) as { issues: string[] };
      const issues = payload.issues.join("; ");
      expect(issues).toContain("Base URL must be a valid http(s) URL");
      expect(issues).toContain("Search path must start with /");
      expect(issues).toContain("Usage path must start with /");
      expect(issues).toContain('Probe mode must be "usage" or "search"');
      expect(issues).toContain('Search depth must be "basic", "advanced", "fast", or "ultra-fast"');
      expect(issues).toContain('Topic must be "general", "news", or "finance"');
      expect(issues).toContain('Include answer must be a boolean, "basic", or "advanced"');
      expect(issues).toContain('Include raw content must be a boolean, "markdown", or "text"');
      expect(issues).toContain("Include images must be a boolean");
      expect(issues).toContain("Include usage must be a boolean");
      expect(issues).toContain("Include domains must be an array of strings");
      expect(issues).toContain("Exclude domains must be an array of strings");
    } finally {
      ctx.close();
    }
  });

  test("DeepSeek sorts by rerank_score descending before applying the limit", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      upstream.setDeepseekResults([
        {
          title: "DeepSeek low",
          url: "https://example.com/deepseek-low",
          snippet: "Low",
          rerank_score: 0.2,
        },
        {
          title: "DeepSeek missing url",
          rerank_score: 99,
        },
        {
          title: "DeepSeek tie first",
          url: "https://example.com/deepseek-tie-1",
          snippet: "Tie 1",
          rerank_score: 0.5,
        },
        {
          title: "DeepSeek missing first",
          url: "https://example.com/deepseek-missing-1",
          snippet: "Missing 1",
        },
        {
          title: "DeepSeek highest",
          url: "https://example.com/deepseek-highest",
          snippet: "High",
          rerank_score: 0.95,
        },
        {
          title: "DeepSeek tie second",
          url: "https://example.com/deepseek-tie-2",
          snippet: "Tie 2",
          rerank_score: 0.5,
        },
        {
          title: "DeepSeek missing second",
          url: "https://example.com/deepseek-missing-2",
          snippet: "Missing 2",
        },
      ]);
      await addProvider(ctx, {
        id: "deepseek",
        type: "deepseek",
        baseUrl: upstream.url,
        apiKey: "sk-test",
        priority: 100,
      });

      const limited = await postSearch(ctx, "/v2/search", { query: "order", limit: 3 });
      expect(limited.status).toBe(200);
      const limitedPayload = (await limited.json()) as {
        data: {
          web: { title: string; position: number; metadata: { score?: number } }[];
        };
      };
      expect(limitedPayload.data.web.map((item) => item.title)).toEqual([
        "DeepSeek highest",
        "DeepSeek tie first",
        "DeepSeek tie second",
      ]);
      expect(limitedPayload.data.web.map((item) => item.position)).toEqual([1, 2, 3]);
      expect(limitedPayload.data.web.map((item) => item.metadata.score)).toEqual([
        0.95, 0.5, 0.5,
      ]);

      const full = await postSearch(ctx, "/v2/search", { query: "order", limit: 10 });
      expect(full.status).toBe(200);
      const fullPayload = (await full.json()) as {
        data: {
          web: { title: string; position: number; metadata: { score?: number } }[];
        };
      };
      expect(fullPayload.data.web.map((item) => item.title)).toEqual([
        "DeepSeek highest",
        "DeepSeek tie first",
        "DeepSeek tie second",
        "DeepSeek low",
        "DeepSeek missing first",
        "DeepSeek missing second",
      ]);
      expect(fullPayload.data.web.map((item) => item.position)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(fullPayload.data.web[4]?.metadata.score).toBeUndefined();
      expect(fullPayload.data.web[5]?.metadata.score).toBeUndefined();
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Exa sorts by score descending and keeps unscored items and ties stable", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      upstream.setExaResults([
        {
          title: "Exa unscored first",
          url: "https://example.com/exa-unscored-1",
          text: "One",
        },
        {
          title: "Exa low",
          url: "https://example.com/exa-low",
          text: "Low",
          score: 0.2,
        },
        {
          title: "Exa missing url",
          text: "Drop",
          score: 0.99,
        },
        {
          title: "Exa tie first",
          url: "https://example.com/exa-tie-1",
          text: "Tie 1",
          score: 0.8,
        },
        {
          title: "Exa highest",
          url: "https://example.com/exa-highest",
          text: "High",
          score: 0.97,
        },
        {
          title: "Exa tie second",
          url: "https://example.com/exa-tie-2",
          text: "Tie 2",
          score: 0.8,
        },
        {
          title: "Exa unscored second",
          url: "https://example.com/exa-unscored-2",
          text: "Two",
        },
      ]);
      await addProvider(ctx, {
        id: "exa",
        type: "exa",
        baseUrl: upstream.url,
        apiKey: "exa-test-key",
        priority: 100,
      });

      const limited = await postSearch(ctx, "/v2/search", { query: "order", limit: 3 });
      expect(limited.status).toBe(200);
      const limitedPayload = (await limited.json()) as {
        data: {
          web: { title: string; position: number; metadata: { score?: number } }[];
        };
      };
      expect(limitedPayload.data.web.map((item) => item.title)).toEqual([
        "Exa highest",
        "Exa tie first",
        "Exa tie second",
      ]);
      expect(limitedPayload.data.web.map((item) => item.position)).toEqual([1, 2, 3]);
      expect(limitedPayload.data.web.map((item) => item.metadata.score)).toEqual([
        0.97, 0.8, 0.8,
      ]);

      const full = await postSearch(ctx, "/v2/search", { query: "order", limit: 10 });
      expect(full.status).toBe(200);
      const fullPayload = (await full.json()) as {
        data: {
          web: { title: string; position: number; metadata: { score?: number } }[];
        };
      };
      expect(fullPayload.data.web.map((item) => item.title)).toEqual([
        "Exa highest",
        "Exa tie first",
        "Exa tie second",
        "Exa low",
        "Exa unscored first",
        "Exa unscored second",
      ]);
      expect(fullPayload.data.web.map((item) => item.position)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(fullPayload.data.web[4]?.metadata.score).toBeUndefined();
      expect(fullPayload.data.web[5]?.metadata.score).toBeUndefined();

      upstream.setExaResults([
        { title: "Exa only A", url: "https://example.com/exa-a", text: "A" },
        { title: "Exa only B", url: "https://example.com/exa-b", text: "B" },
        { title: "Exa only C", url: "https://example.com/exa-c", text: "C" },
      ]);
      const unscored = await postSearch(ctx, "/v2/search", { query: "order", limit: 2 });
      expect(unscored.status).toBe(200);
      const unscoredPayload = (await unscored.json()) as {
        data: { web: { title: string; position: number }[] };
      };
      expect(unscoredPayload.data.web.map((item) => item.title)).toEqual([
        "Exa only A",
        "Exa only B",
      ]);
      expect(unscoredPayload.data.web.map((item) => item.position)).toEqual([1, 2]);
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("Tavily sorts by score descending with unscored items last before the limit", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      upstream.setTavilyResults([
        {
          title: "Tavily unscored first",
          url: "https://example.com/tavily-unscored-1",
          content: "One",
        },
        {
          title: "Tavily low",
          url: "https://example.com/tavily-low",
          content: "Low",
          score: 0.15,
        },
        {
          title: "Tavily missing url",
          content: "Drop",
          score: 0.99,
        },
        {
          title: "Tavily tie first",
          url: "https://example.com/tavily-tie-1",
          content: "Tie 1",
          score: 0.6,
        },
        {
          title: "Tavily highest",
          url: "https://example.com/tavily-highest",
          content: "High",
          score: 0.93,
        },
        {
          title: "Tavily tie second",
          url: "https://example.com/tavily-tie-2",
          content: "Tie 2",
          score: 0.6,
        },
        {
          title: "Tavily unscored second",
          url: "https://example.com/tavily-unscored-2",
          content: "Two",
          score: "high",
        },
      ]);
      await addProvider(ctx, {
        id: "tavily",
        type: "tavily",
        baseUrl: upstream.url,
        apiKey: "tvly-test-key",
        priority: 100,
      });

      const limited = await postSearch(ctx, "/v2/search", { query: "order", limit: 3 });
      expect(limited.status).toBe(200);
      const limitedPayload = (await limited.json()) as {
        data: {
          web: { title: string; position: number; metadata: { score?: number } }[];
        };
      };
      expect(limitedPayload.data.web.map((item) => item.title)).toEqual([
        "Tavily highest",
        "Tavily tie first",
        "Tavily tie second",
      ]);
      expect(limitedPayload.data.web.map((item) => item.position)).toEqual([1, 2, 3]);
      expect(limitedPayload.data.web.map((item) => item.metadata.score)).toEqual([
        0.93, 0.6, 0.6,
      ]);

      const full = await postSearch(ctx, "/v2/search", { query: "order", limit: 10 });
      expect(full.status).toBe(200);
      const fullPayload = (await full.json()) as {
        data: {
          web: { title: string; position: number; metadata: { score?: number } }[];
        };
      };
      expect(fullPayload.data.web.map((item) => item.title)).toEqual([
        "Tavily highest",
        "Tavily tie first",
        "Tavily tie second",
        "Tavily low",
        "Tavily unscored first",
        "Tavily unscored second",
      ]);
      expect(fullPayload.data.web.map((item) => item.position)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(fullPayload.data.web[4]?.metadata.score).toBeUndefined();
      expect(fullPayload.data.web[5]?.metadata.score).toBeUndefined();
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("generic adapter sorts by configured score descending before the limit", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      upstream.setGenericResults([
        {
          title: "Generic unscored first",
          url: "https://example.com/generic-unscored-1",
          content: "One",
        },
        {
          title: "Generic low",
          url: "https://example.com/generic-low",
          content: "Low",
          rank_score: 0.2,
        },
        {
          title: "Generic missing url",
          content: "Drop",
          rank_score: 99,
        },
        {
          title: "Generic tie first",
          url: "https://example.com/generic-tie-1",
          content: "Tie 1",
          rank_score: 0.65,
        },
        {
          title: "Generic highest",
          url: "https://example.com/generic-highest",
          content: "High",
          rank_score: 0.94,
        },
        {
          title: "Generic tie second",
          url: "https://example.com/generic-tie-2",
          content: "Tie 2",
          rank_score: 0.65,
        },
        {
          title: "Generic unscored second",
          url: "https://example.com/generic-unscored-2",
          content: "Two",
          rank_score: "high",
        },
      ]);
      await addProvider(ctx, {
        id: "generic",
        type: "generic",
        baseUrl: upstream.url,
        priority: 100,
        config: {
          auth: { type: "none" },
          search: {
            method: "POST",
            path: "/search",
            body: { query: "{{query}}", limit: "{{limit}}" },
            resultsPath: "results",
            fields: {
              title: "title",
              url: "url",
              description: "content",
              content: "content",
              score: "rank_score",
            },
          },
        },
      });

      const limited = await postSearch(ctx, "/v2/search", { query: "order", limit: 3 });
      expect(limited.status).toBe(200);
      const limitedPayload = (await limited.json()) as {
        data: {
          web: { title: string; position: number; metadata: { score?: number } }[];
        };
        creditsUsed: number;
      };
      expect(limitedPayload.data.web.map((item) => item.title)).toEqual([
        "Generic highest",
        "Generic tie first",
        "Generic tie second",
      ]);
      expect(limitedPayload.data.web.map((item) => item.position)).toEqual([1, 2, 3]);
      expect(limitedPayload.data.web.map((item) => item.metadata.score)).toEqual([
        0.94, 0.65, 0.65,
      ]);
      expect(limitedPayload.creditsUsed).toBe(1);

      const full = await postSearch(ctx, "/v2/search", { query: "order", limit: 10 });
      expect(full.status).toBe(200);
      const fullPayload = (await full.json()) as {
        data: {
          web: { title: string; position: number; metadata: { score?: number } }[];
        };
      };
      expect(fullPayload.data.web.map((item) => item.title)).toEqual([
        "Generic highest",
        "Generic tie first",
        "Generic tie second",
        "Generic low",
        "Generic unscored first",
        "Generic unscored second",
      ]);
      expect(fullPayload.data.web.map((item) => item.position)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(fullPayload.data.web[4]?.metadata.score).toBeUndefined();
      expect(fullPayload.data.web[5]?.metadata.score).toBeUndefined();
    } finally {
      upstream.close();
      ctx.close();
    }
  });

  test("SerpApi sorts by position ascending before the limit and preserves metadata position", async () => {
    const ctx = await createTestContext();
    const upstream = startMockUpstream();
    try {
      upstream.setSerapiResults([
        {
          position: 10,
          title: "SerpApi tenth",
          link: "https://example.com/serapi-10",
          snippet: "Tenth",
        },
        {
          position: 3,
          title: "SerpApi third",
          link: "https://example.com/serapi-3",
          snippet: "Third",
        },
        {
          title: "SerpApi missing first",
          link: "https://example.com/serapi-missing-1",
          snippet: "Missing 1",
        },
        {
          position: 1,
          title: "SerpApi first",
          link: "https://example.com/serapi-1",
          snippet: "First",
        },
        {
          position: 2,
          title: "SerpApi second",
          link: "https://example.com/serapi-2",
          snippet: "Second",
        },
        {
          position: 0,
          title: "SerpApi missing link",
          snippet: "Drop",
        },
        {
          title: "SerpApi missing second",
          link: "https://example.com/serapi-missing-2",
          snippet: "Missing 2",
        },
      ]);
      await addProvider(ctx, {
        id: "serapi",
        type: "serapi",
        baseUrl: upstream.url,
        apiKey: "serapi-test-key",
        priority: 100,
      });

      const limited = await postSearch(ctx, "/v2/search", { query: "order", limit: 2 });
      expect(limited.status).toBe(200);
      const limitedPayload = (await limited.json()) as {
        data: {
          web: {
            title: string;
            position: number;
            metadata: { position?: number };
          }[];
        };
        creditsUsed: number;
      };
      expect(limitedPayload.data.web.map((item) => item.title)).toEqual([
        "SerpApi first",
        "SerpApi second",
      ]);
      expect(limitedPayload.data.web.map((item) => item.position)).toEqual([1, 2]);
      expect(limitedPayload.data.web.map((item) => item.metadata.position)).toEqual([1, 2]);
      expect(limitedPayload.creditsUsed).toBe(1);

      const full = await postSearch(ctx, "/v2/search", { query: "order", limit: 10 });
      expect(full.status).toBe(200);
      const fullPayload = (await full.json()) as {
        data: {
          web: {
            title: string;
            position: number;
            metadata: { position?: number };
          }[];
        };
      };
      expect(fullPayload.data.web.map((item) => item.title)).toEqual([
        "SerpApi first",
        "SerpApi second",
        "SerpApi third",
        "SerpApi tenth",
        "SerpApi missing first",
        "SerpApi missing second",
      ]);
      expect(fullPayload.data.web.map((item) => item.position)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(fullPayload.data.web.slice(0, 4).map((item) => item.metadata.position)).toEqual([
        1, 2, 3, 10,
      ]);
      expect(fullPayload.data.web[4]?.metadata.position).toBeUndefined();
      expect(fullPayload.data.web[5]?.metadata.position).toBeUndefined();
    } finally {
      upstream.close();
      ctx.close();
    }
  });
});
