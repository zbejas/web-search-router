import { describe, expect, test } from "bun:test";
import { createTestContext, json, request, type TestContext } from "../helpers/runtime";
import { startMockUpstream } from "../helpers/upstream";
import type { Provider } from "../../src/types";
import { genericAdapter } from "../../src/providers/generic";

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
});
