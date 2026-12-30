import { describe, expect, test } from "bun:test";
import { createTestContext, json, request, type TestContext } from "../helpers/runtime";
import { startMockUpstream, type MockUpstream } from "../helpers/upstream";
import type { AnalyticsResponse } from "../../src/types";

interface KeyInfo {
  id: string;
  key: string;
  keyPrefix: string;
  userId: string;
  username: string;
}

interface AnalyticsFixture {
  ctx: TestContext;
  upstream: MockUpstream;
  systemKey: KeyInfo;
  aliceKey: KeyInfo;
  aliceId: string;
  close: () => void;
}

async function addProvider(ctx: TestContext, input: Record<string, unknown>): Promise<void> {
  const response = await request(ctx.app, "/api/providers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  expect(response.status).toBe(201);
}

async function createKey(
  ctx: TestContext,
  body: Record<string, unknown>,
): Promise<KeyInfo> {
  const response = await request(ctx.app, "/api/keys", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(201);
  return json<KeyInfo>(response);
}

function setTimestamp(ctx: TestContext, response: Response, timestamp: string): void {
  const requestId = response.headers.get("x-router-request-id");
  expect(requestId).not.toBeNull();
  const result = ctx.runtime.db
    .prepare("UPDATE proxy_logs SET timestamp = ? WHERE request_id = ?")
    .run(timestamp, requestId);
  expect(result.changes).toBe(1);
}

function seedHistoricalScrape(
  ctx: TestContext,
  input: { requestId: string; keyId: string | null; timestamp: string },
): void {
  ctx.runtime.logger.log({
    requestId: input.requestId,
    method: "POST",
    path: "/v2/scrape",
    query: "",
    requestHeaders: { "content-type": "application/json" },
    requestBody: '{"url":"https://example.com"}',
    operation: "scrape",
    providerId: "firecrawl",
    providerType: "firecrawl",
    attempts: [],
    responseStatus: 200,
    responseHeaders: { "content-type": "application/json" },
    responseBody: '{"success":true,"data":{"markdown":"# mock"}}',
    durationMs: 5,
    error: null,
    errorKind: null,
    keyId: input.keyId,
    clientIp: null,
    creditsUsed: 0,
    costUsd: 0,
  });
  const result = ctx.runtime.db
    .prepare("UPDATE proxy_logs SET timestamp = ? WHERE request_id = ?")
    .run(input.timestamp, input.requestId);
  expect(result.changes).toBe(1);
}

async function setupAnalyticsFixture(): Promise<AnalyticsFixture> {
  const ctx = await createTestContext();
  const upstream = startMockUpstream();
  await addProvider(ctx, {
    id: "firecrawl",
    type: "firecrawl",
    baseUrl: upstream.url,
    priority: 100,
  });
  await addProvider(ctx, {
    id: "deepseek",
    type: "deepseek",
    baseUrl: upstream.url,
    apiKey: "sk-test",
    priority: 50,
  });

  const systemKey = await createKey(ctx, { name: "system-key", scopes: ["*"] });
  const alice = await ctx.runtime.auth.createUser("alice", "password123", "user");
  const aliceKey = await createKey(ctx, {
    name: "alice-key",
    user_id: alice.id,
    scopes: ["*"],
  });

  const firstSearch = await request(ctx.app, "/v2/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${systemKey.key}`,
    },
    body: JSON.stringify({ query: "first" }),
  });
  expect(firstSearch.status).toBe(200);
  setTimestamp(ctx, firstSearch, "2026-12-01 10:15:00");

  seedHistoricalScrape(ctx, {
    requestId: "historical-anonymous-scrape",
    keyId: null,
    timestamp: "2026-12-01 11:30:00",
  });

  expect(
    (
      await request(ctx.app, "/api/providers/firecrawl/disable", {
        method: "POST",
      })
    ).status,
  ).toBe(200);
  const deepseekSearch = await request(ctx.app, "/v2/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${aliceKey.key}`,
    },
    body: JSON.stringify({ query: "deepseek" }),
  });
  expect(deepseekSearch.status).toBe(200);
  setTimestamp(ctx, deepseekSearch, "2026-12-02 09:00:00");

  expect(
    (
      await request(ctx.app, "/api/providers/firecrawl/enable", {
        method: "POST",
      })
    ).status,
  ).toBe(200);
  seedHistoricalScrape(ctx, {
    requestId: "historical-alice-scrape",
    keyId: aliceKey.id,
    timestamp: "2026-12-03 20:00:00",
  });

  return {
    ctx,
    upstream,
    systemKey,
    aliceKey,
    aliceId: alice.id,
    close: () => {
      upstream.close();
      ctx.close();
    },
  };
}

describe("analytics API", () => {
  test("aggregates totals, breakdowns, and zero-filled series", async () => {
    const fixture = await setupAnalyticsFixture();
    try {
      const response = await request(
        fixture.ctx.app,
        "/api/analytics?from=2026-12-01&to=2026-12-04&bucket=day",
      );
      expect(response.status).toBe(200);
      const payload = await json<AnalyticsResponse>(response);

      expect(payload.range).toEqual({
        from: "2026-12-01 00:00:00",
        to: "2026-12-04 23:59:59",
        bucket: "day",
      });
      expect(payload.summary.requests).toBe(4);
      expect(payload.summary.successCount).toBe(4);
      expect(payload.summary.errorCount).toBe(0);
      expect(payload.summary.credits).toBe(2);
      expect(payload.summary.costUsd).toBeCloseTo(0.00075);
      expect(payload.summary.keyCount).toBe(2);

      expect(payload.byKey.length).toBe(3);
      const bySystemKey = payload.byKey.find((row) => row.keyId === fixture.systemKey.id);
      expect(bySystemKey).toMatchObject({
        keyName: "system-key",
        keyPrefix: fixture.systemKey.keyPrefix,
        userId: "system",
        username: "system",
        requests: 1,
        successCount: 1,
        errorCount: 0,
        credits: 2,
        costUsd: 0,
        lastRequestAt: "2026-12-01 10:15:00",
      });
      const byAliceKey = payload.byKey.find((row) => row.keyId === fixture.aliceKey.id);
      expect(byAliceKey).toMatchObject({
        keyName: "alice-key",
        keyPrefix: fixture.aliceKey.keyPrefix,
        userId: fixture.aliceId,
        username: "alice",
        requests: 2,
        successCount: 2,
        errorCount: 0,
        credits: 0,
        lastRequestAt: "2026-12-03 20:00:00",
      });
      expect(byAliceKey?.costUsd).toBeCloseTo(0.00075);
      const byAnonymous = payload.byKey.find((row) => row.keyId === null);
      expect(byAnonymous).toMatchObject({
        keyName: null,
        keyPrefix: null,
        userId: null,
        username: null,
        requests: 1,
        credits: 0,
        costUsd: 0,
        lastRequestAt: "2026-12-01 11:30:00",
      });
      expect(payload.byKey[0]?.keyId).toBe(fixture.systemKey.id);

      const bySystemUser = payload.byUser.find((row) => row.userId === "system");
      expect(bySystemUser).toMatchObject({
        username: "system",
        requests: 1,
        credits: 2,
        costUsd: 0,
        keyCount: 1,
      });
      const byAliceUser = payload.byUser.find((row) => row.userId === fixture.aliceId);
      expect(byAliceUser).toMatchObject({
        username: "alice",
        requests: 2,
        credits: 0,
        keyCount: 1,
      });
      expect(byAliceUser?.costUsd).toBeCloseTo(0.00075);
      const byAnonymousUser = payload.byUser.find((row) => row.userId === null);
      expect(byAnonymousUser).toMatchObject({
        username: null,
        requests: 1,
        credits: 0,
        keyCount: 0,
      });
      expect(payload.byUser[0]?.userId).toBe("system");

      const searchOp = payload.byOperation.find((row) => row.operation === "search");
      expect(searchOp).toMatchObject({
        requests: 2,
        successCount: 2,
        errorCount: 0,
        credits: 2,
      });
      expect(searchOp?.costUsd).toBeCloseTo(0.00075);
      const scrapeOp = payload.byOperation.find((row) => row.operation === "scrape");
      expect(scrapeOp).toMatchObject({ requests: 2, credits: 0, costUsd: 0 });
      expect(payload.byOperation[0]?.operation).toBe("search");

      const firecrawlProvider = payload.byProvider.find((row) => row.providerId === "firecrawl");
      expect(firecrawlProvider).toMatchObject({
        providerType: "firecrawl",
        requests: 3,
        credits: 2,
        costUsd: 0,
      });
      const deepseekProvider = payload.byProvider.find((row) => row.providerId === "deepseek");
      expect(deepseekProvider).toMatchObject({
        providerType: "deepseek",
        requests: 1,
        credits: 0,
      });
      expect(deepseekProvider?.costUsd).toBeCloseTo(0.00075);
      expect(payload.byProvider[0]?.providerId).toBe("firecrawl");

      const keyOp = payload.byKeyOperation.find(
        (row) => row.keyId === fixture.systemKey.id && row.operation === "search",
      );
      expect(keyOp).toMatchObject({ requests: 1, credits: 2, costUsd: 0 });
      const anonOp = payload.byKeyOperation.find(
        (row) => row.keyId === null && row.operation === "scrape",
      );
      expect(anonOp).toMatchObject({ requests: 1, credits: 0, costUsd: 0 });

      const keyProvider = payload.byKeyProvider.find(
        (row) => row.keyId === fixture.aliceKey.id && row.providerId === "deepseek",
      );
      expect(keyProvider).toMatchObject({
        providerType: "deepseek",
        requests: 1,
        credits: 0,
      });
      expect(keyProvider?.costUsd).toBeCloseTo(0.00075);

      expect(payload.series.bucket).toBe("day");
      expect(payload.series.buckets.map((bucket) => bucket.time)).toEqual([
        "2026-12-01T00:00:00.000Z",
        "2026-12-02T00:00:00.000Z",
        "2026-12-03T00:00:00.000Z",
        "2026-12-04T00:00:00.000Z",
      ]);
      const [day1, day2, day3, day4] = payload.series.buckets;
      expect(day1).toMatchObject({ requests: 2, credits: 2, costUsd: 0 });
      expect(day1?.keys[fixture.systemKey.id]).toMatchObject({
        requests: 1,
        credits: 2,
        costUsd: 0,
      });
      expect(day1?.keys.__anonymous__).toMatchObject({
        requests: 1,
        credits: 0,
        costUsd: 0,
      });
      expect(day2?.requests).toBe(1);
      expect(day2?.keys[fixture.aliceKey.id]?.costUsd).toBeCloseTo(0.00075);
      expect(day3?.requests).toBe(1);
      expect(day3?.keys[fixture.aliceKey.id]).toMatchObject({
        requests: 1,
        credits: 0,
        costUsd: 0,
      });
      expect(day4).toMatchObject({ requests: 0, credits: 0, costUsd: 0, keys: {} });
    } finally {
      fixture.close();
    }
  });

  test("combines filters with AND and keeps anonymous rows in totals", async () => {
    const fixture = await setupAnalyticsFixture();
    try {
      const aliceResponse = await request(
        fixture.ctx.app,
        `/api/analytics?from=2026-12-01&to=2026-12-03&bucket=day&key_id=${fixture.aliceKey.id}`,
      );
      expect(aliceResponse.status).toBe(200);
      const alicePayload = await json<AnalyticsResponse>(aliceResponse);
      expect(alicePayload.summary.requests).toBe(2);
      expect(alicePayload.summary.keyCount).toBe(1);
      expect(alicePayload.summary.costUsd).toBeCloseTo(0.00075);
      expect(alicePayload.byKey.length).toBe(1);
      expect(alicePayload.byKey[0]?.keyId).toBe(fixture.aliceKey.id);
      expect(alicePayload.byUser.length).toBe(1);
      expect(alicePayload.byUser[0]?.username).toBe("alice");
      expect(alicePayload.byKeyOperation.every((row) => row.keyId === fixture.aliceKey.id)).toBe(
        true,
      );

      const scrapeResponse = await request(
        fixture.ctx.app,
        "/api/analytics?from=2026-12-01&to=2026-12-04&bucket=day&operation=scrape",
      );
      expect(scrapeResponse.status).toBe(200);
      const scrapePayload = await json<AnalyticsResponse>(scrapeResponse);
      expect(scrapePayload.summary.requests).toBe(2);
      expect(scrapePayload.byOperation.length).toBe(1);
      expect(scrapePayload.byOperation[0]?.operation).toBe("scrape");
      expect(scrapePayload.byKey.some((row) => row.keyId === null)).toBe(true);
      expect(scrapePayload.byKey.some((row) => row.keyId === fixture.aliceKey.id)).toBe(true);

      const providerResponse = await request(
        fixture.ctx.app,
        "/api/analytics?from=2026-12-01&to=2026-12-04&bucket=day&provider_id=deepseek",
      );
      expect(providerResponse.status).toBe(200);
      const providerPayload = await json<AnalyticsResponse>(providerResponse);
      expect(providerPayload.summary.requests).toBe(1);
      expect(providerPayload.summary.costUsd).toBeCloseTo(0.00075);
      expect(providerPayload.byProvider.length).toBe(1);
      expect(providerPayload.byProvider[0]?.providerId).toBe("deepseek");

      const userResponse = await request(
        fixture.ctx.app,
        `/api/analytics?from=2026-12-01&to=2026-12-04&bucket=day&user_id=${fixture.aliceId}`,
      );
      expect(userResponse.status).toBe(200);
      const userPayload = await json<AnalyticsResponse>(userResponse);
      expect(userPayload.summary.requests).toBe(2);
      expect(userPayload.byKey.length).toBe(1);
      expect(userPayload.byKey[0]?.keyId).toBe(fixture.aliceKey.id);
      expect(userPayload.byKey.some((row) => row.keyId === null)).toBe(false);
      expect(userPayload.byUser.length).toBe(1);
      expect(userPayload.byUser[0]?.keyCount).toBe(1);

      const combined = await request(
        fixture.ctx.app,
        `/api/analytics?from=2026-12-01&to=2026-12-04&bucket=day&key_id=${fixture.aliceKey.id}&operation=search&provider_id=deepseek`,
      );
      expect(combined.status).toBe(200);
      const combinedPayload = await json<AnalyticsResponse>(combined);
      expect(combinedPayload.summary.requests).toBe(1);
      expect(combinedPayload.byKeyOperation).toEqual([
        {
          keyId: fixture.aliceKey.id,
          operation: "search",
          requests: 1,
          credits: 0,
          costUsd: 0.00075,
        },
      ]);
    } finally {
      fixture.close();
    }
  });

  test("selects buckets from spans and rejects invalid ranges and bucket limits", async () => {
    const fixture = await setupAnalyticsFixture();
    try {
      const hourly = await request(
        fixture.ctx.app,
        "/api/analytics?from=2026-12-01T10:00:00Z&to=2026-12-02T12:30:00Z",
      );
      expect(hourly.status).toBe(200);
      const hourlyPayload = await json<AnalyticsResponse>(hourly);
      expect(hourlyPayload.range).toEqual({
        from: "2026-12-01 10:00:00",
        to: "2026-12-02 12:30:00",
        bucket: "hour",
      });
      expect(hourlyPayload.series.bucket).toBe("hour");
      expect(hourlyPayload.series.buckets.length).toBe(27);
      expect(hourlyPayload.series.buckets[0]?.time).toBe("2026-12-01T10:00:00.000Z");
      expect(hourlyPayload.series.buckets.at(-1)?.time).toBe("2026-12-02T12:00:00.000Z");
      expect(hourlyPayload.summary.requests).toBe(3);
      expect(
        hourlyPayload.series.buckets.find((bucket) => bucket.time === "2026-12-01T10:00:00.000Z")
          ?.keys[fixture.systemKey.id]?.requests,
      ).toBe(1);
      expect(
        hourlyPayload.series.buckets.find((bucket) => bucket.time === "2026-12-01T11:00:00.000Z")
          ?.keys.__anonymous__?.requests,
      ).toBe(1);
      expect(
        hourlyPayload.series.buckets.find((bucket) => bucket.time === "2026-12-02T09:00:00.000Z")
          ?.keys[fixture.aliceKey.id]?.costUsd,
      ).toBeCloseTo(0.00075);

      const autoDay = await request(
        fixture.ctx.app,
        "/api/analytics?from=2026-12-01&to=2026-12-04",
      );
      expect(autoDay.status).toBe(200);
      const autoDayPayload = await json<AnalyticsResponse>(autoDay);
      expect(autoDayPayload.series.bucket).toBe("day");
      expect(autoDayPayload.series.buckets.length).toBe(4);

      const sqliteAndOffset = await request(
        fixture.ctx.app,
        "/api/analytics?from=2026-12-01T05:00:00-05:00&to=2026-12-01%2012:00:00&bucket=hour",
      );
      expect(sqliteAndOffset.status).toBe(200);
      const sqlitePayload = await json<AnalyticsResponse>(sqliteAndOffset);
      expect(sqlitePayload.range).toEqual({
        from: "2026-12-01 10:00:00",
        to: "2026-12-01 12:00:00",
        bucket: "hour",
      });
      expect(sqlitePayload.series.buckets.length).toBe(3);

      const reversed = await request(
        fixture.ctx.app,
        "/api/analytics?from=2026-12-04&to=2026-12-01",
      );
      expect(reversed.status).toBe(400);
      expect(await reversed.json()).toEqual({ error: "Invalid date range" });

      const malformed = await request(
        fixture.ctx.app,
        "/api/analytics?from=not-a-date&to=2026-12-01",
      );
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toEqual({ error: "Invalid date range" });

      const badBucket = await request(
        fixture.ctx.app,
        "/api/analytics?from=2026-12-01&to=2026-12-04&bucket=week",
      );
      expect(badBucket.status).toBe(400);

      const tooMany = await request(
        fixture.ctx.app,
        "/api/analytics?from=2025-01-01&to=2026-12-31&bucket=day",
      );
      expect(tooMany.status).toBe(400);
      expect(await tooMany.json()).toEqual({
        error: "Too many buckets requested; use a larger bucket or narrower range",
      });
    } finally {
      fixture.close();
    }
  });

  test("requires authentication when auth is enabled", async () => {
    const ctx = await createTestContext();
    try {
      const setup = await request(ctx.app, "/api/auth/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "admin",
          password: "password123",
          enableAuth: true,
        }),
      });
      expect(setup.status).toBe(201);
      const cookie = setup.headers.get("set-cookie")?.split(";")[0] ?? "";
      expect((await request(ctx.app, "/api/analytics")).status).toBe(401);
      expect(
        (await request(ctx.app, "/api/analytics", { headers: { cookie } })).status,
      ).toBe(200);
    } finally {
      ctx.close();
    }
  });
});
