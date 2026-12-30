export type MockMode =
  | "ok"
  | "fail400"
  | "fail401"
  | "fail402"
  | "fail429"
  | "fail500"
  | "timeout"
  | "invalid";

export type SerapiSearchMode =
  | MockMode
  | "fail429OutOfSearches"
  | "errorStatus"
  | "empty"
  | "unexpected";

export type SerapiAccountMode =
  | MockMode
  | "fail429OutOfSearches"
  | "fallback"
  | "unexpected";

export type ExaMode =
  | MockMode
  | "fail403"
  | "fail404"
  | "errorPayload"
  | "unexpected"
  | "empty";

export type TavilySearchMode =
  | MockMode
  | "fail422"
  | "fail432"
  | "fail433"
  | "fail434"
  | "detailString"
  | "errorPayload"
  | "messagePayload"
  | "missingResults"
  | "unexpected"
  | "empty";

export type TavilyUsageMode =
  | TavilySearchMode
  | "accountOnly"
  | "nullKeyLimit"
  | "noCredits"
  | "missingFields";

export interface CapturedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface MockUpstream {
  url: string;
  requests: CapturedRequest[];
  mode: MockMode;
  healthMode: "ok" | "fail";
  billingAccess: "ok" | "forbidden";
  usageAccess: "ok" | "forbidden";
  opencodeSearchMode: MockMode;
  serapiSearchMode: SerapiSearchMode;
  serapiAccountMode: SerapiAccountMode;
  serapiCreditsRemaining: number;
  serapiPlanCredits: number;
  exaSearchMode: ExaMode;
  exaTeamMode: ExaMode;
  exaCostTotal: number | null;
  exaResults: unknown[];
  deepseekResults: unknown[];
  serapiResults: unknown[];
  tavilySearchMode: TavilySearchMode;
  tavilyUsageMode: TavilyUsageMode;
  tavilyCreditsRemaining: number;
  tavilyPlanCredits: number;
  tavilySearchCredits: number | null;
  tavilyResults: unknown[];
  genericResults: unknown[];
  creditsRemaining: number;
  setMode: (mode: MockMode) => void;
  setHealthMode: (mode: "ok" | "fail") => void;
  setBillingAccess: (mode: "ok" | "forbidden") => void;
  setUsageAccess: (mode: "ok" | "forbidden") => void;
  setOpencodeSearchMode: (mode: MockMode) => void;
  setSerapiSearchMode: (mode: SerapiSearchMode) => void;
  setSerapiAccountMode: (mode: SerapiAccountMode) => void;
  setSerapiCredits: (remaining: number, plan?: number) => void;
  setExaSearchMode: (mode: ExaMode) => void;
  setExaTeamMode: (mode: ExaMode) => void;
  setExaCostTotal: (total: number | null) => void;
  setExaResults: (results: unknown[]) => void;
  setDeepseekResults: (results: unknown[]) => void;
  setSerapiResults: (results: unknown[]) => void;
  setTavilySearchMode: (mode: TavilySearchMode) => void;
  setTavilyUsageMode: (mode: TavilyUsageMode) => void;
  setTavilyCredits: (remaining: number, plan?: number) => void;
  setTavilySearchCredits: (credits: number | null) => void;
  setTavilyResults: (results: unknown[]) => void;
  setGenericResults: (results: unknown[]) => void;
  setCredits: (credits: number) => void;
  close: () => void;
}

function firecrawlSearch(version: "v1" | "v2", title: string): unknown {
  const item = {
    url: "https://example.com/result",
    title,
    description: "Mock search result",
  };
  if (version === "v1") return { success: true, data: [item] };
  return {
    success: true,
    data: { web: [{ ...item, position: 1 }] },
    creditsUsed: 2,
    id: crypto.randomUUID(),
  };
}

function defaultDeepseekResults(): unknown[] {
  return [
    {
      title: "DeepSeek mock",
      url: "https://example.com/deepseek",
      snippet: "A DeepSeek search result",
      summary: "Summary",
      content: "Content",
      site_name: "Example",
      date: "2026-01-01T00:00:00Z",
      rerank_score: 2.4,
    },
  ];
}

function defaultSerapiResults(): unknown[] {
  return [
    {
      position: 1,
      title: "SerpApi mock",
      link: "https://example.com/serapi",
      snippet: "A SerpApi search result",
      source: "Example",
      date: "2026-02-01T00:00:00Z",
      displayed_link: "example.com",
    },
    {
      position: 2,
      title: "SerpApi undated",
      link: "https://example.com/serapi-2",
      snippet: "A second SerpApi result",
      source: "Example 2",
      displayed_link: "example.com/serapi-2",
    },
    {
      position: 3,
      title: "SerpApi missing link",
      snippet: "Dropped because it has no link",
    },
    {
      position: 4,
      title: "SerpApi third",
      link: "https://example.com/serapi-3",
      snippet: "A third SerpApi result",
      source: "Example 3",
      displayed_link: "example.com/serapi-3",
    },
  ];
}

function defaultGenericResults(): unknown[] {
  return [
    {
      title: "Generic mock",
      url: "https://example.com/generic",
      content: "A generic search result",
    },
  ];
}

function defaultExaResults(): unknown[] {
  return [
    {
      id: "exa-1",
      url: "https://example.com/exa",
      title: "Exa mock",
      text: "An Exa search result",
      summary: "Exa search summary",
      highlights: ["Exa highlight one", "Exa highlight two"],
      publishedDate: "2026-03-01T00:00:00.000Z",
      author: "Exa Author",
      favicon: "https://example.com/favicon.ico",
      image: "https://example.com/image.png",
      score: 0.91,
    },
    {
      id: "exa-2",
      url: "https://example.com/exa-highlights",
      title: "Exa highlights",
      text: "Highlights content",
      highlights: ["First highlight", "Second highlight"],
    },
    {
      id: "exa-3",
      url: "https://example.com/exa-fallback",
      title: "Exa content fallback",
      text: "Fallback content",
      summary: 42,
    },
    {
      id: "exa-missing",
      title: "Exa missing url",
      text: "Dropped because it has no url",
      summary: "Should be dropped",
    },
    {
      id: "exa-4",
      url: "https://example.com/exa-fourth",
      title: "Exa fourth",
      text: "A fourth Exa result",
    },
  ];
}

function isExaSearchRequest(req: Request, body: string | null): boolean {
  if (req.headers.has("x-api-key")) return true;
  if (!body) return false;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    return Boolean(
      parsed &&
        typeof parsed === "object" &&
        "numResults" in parsed &&
        "type" in parsed,
    );
  } catch {
    return false;
  }
}

function exaSearchPayload(results: unknown[], costTotal: number | null): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    requestId: "exa-mock-request",
    results,
  };
  if (costTotal !== null) {
    payload.costDollars = { total: costTotal, search: costTotal };
  }
  return payload;
}

function exaFailureResponse(mode: ExaMode, apiKey: string | null): Response {
  if (mode === "invalid") return failureResponse("invalid");
  let status = 500;
  let tag = "INTERNAL_ERROR";
  let error = "Server error";
  if (mode === "fail400") {
    status = 400;
    tag = "INVALID_REQUEST";
    error = "Bad request from upstream";
  } else if (mode === "fail401") {
    status = 401;
    tag = "INVALID_API_KEY";
    error = `Invalid API key: ${apiKey ?? ""}`;
  } else if (mode === "fail402") {
    status = 402;
    tag = "INSUFFICIENT_CREDITS";
    error = "Insufficient credits";
  } else if (mode === "fail403") {
    status = 403;
    tag = "FORBIDDEN";
    error = "Team access unavailable";
  } else if (mode === "fail404") {
    status = 404;
    tag = "NOT_FOUND";
    error = "Endpoint not found";
  } else if (mode === "fail429") {
    status = 429;
    tag = "RATE_LIMITED";
    error = "Rate limit exceeded";
  } else if (mode === "errorPayload") {
    status = 400;
    tag = "MOCK_ERROR";
    error = `Exa mock error for ${apiKey ?? ""}`;
  }
  const init: ResponseInit =
    status === 429
      ? { status, headers: { "retry-after": "30" } }
      : { status };
  return Response.json({ requestId: "exa-mock-request", error, tag }, init);
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function isTavilySearchRequest(req: Request, body: string | null): boolean {
  if (req.method !== "POST") return false;
  if (!bearerToken(req)) return false;
  if (!body) return false;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    return Boolean(
      parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        ("max_results" in parsed || "search_depth" in parsed || "include_usage" in parsed),
    );
  } catch {
    return false;
  }
}

function defaultTavilyResults(): unknown[] {
  return [
    {
      id: "tavily-1",
      title: "Tavily mock",
      url: "https://example.com/tavily",
      content: "A Tavily search result",
      raw_content: "# Tavily raw",
      published_date: "2026-02-01T00:00:00Z",
      score: 0.94,
      favicon: "https://example.com/favicon.ico",
    },
    {
      title: "Tavily second",
      url: "https://example.com/tavily-2",
      content: "A second Tavily result",
      score: 0.71,
    },
    {
      title: "Tavily missing url",
      content: "Dropped because it has no url",
    },
    {
      title: "Tavily third",
      url: "https://example.com/tavily-3",
      content: "A third Tavily result",
    },
    {
      title: "Tavily fourth",
      url: "https://example.com/tavily-4",
      content: "A fourth Tavily result",
    },
  ];
}

function tavilySearchPayload(
  results: unknown[],
  credits: number,
  apiKey: string | null,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    request_id: "tavily-mock-request",
    response_time: 0.12,
    results,
    usage: { credits },
  };
  if (apiKey) payload.api_key = apiKey;
  return payload;
}

function tavilyUsagePayload(
  state: { tavilyCreditsRemaining: number; tavilyPlanCredits: number },
  mode: TavilyUsageMode,
  apiKey: string | null,
): Response {
  const planLimit = state.tavilyPlanCredits;
  const planUsage = planLimit - state.tavilyCreditsRemaining;
  const keyField = apiKey ? { api_key: apiKey } : {};
  if (mode === "accountOnly") {
    return Response.json({
      account: { plan_limit: planLimit, plan_usage: planUsage },
      ...keyField,
    });
  }
  if (mode === "nullKeyLimit") {
    return Response.json({
      key: { limit: null, usage: 12 },
      account: { plan_limit: planLimit, plan_usage: planUsage },
      ...keyField,
    });
  }
  if (mode === "noCredits" || mode === "empty") {
    return Response.json({ key: {}, account: {}, ...keyField });
  }
  return Response.json({
    key: { usage: planUsage, limit: planLimit },
    account: {
      current_plan: "Researcher",
      plan_usage: planUsage,
      plan_limit: planLimit,
      paygo_usage: 0,
      paygo_limit: 0,
    },
    ...keyField,
  });
}

function tavilyFailureResponse(
  mode: TavilySearchMode | TavilyUsageMode,
  apiKey: string | null,
): Response {
  if (mode === "invalid") return failureResponse("invalid");
  const respond = (status: number, payload: unknown): Response =>
    Response.json(
      payload,
      status === 429 || status === 434
        ? { status, headers: { "retry-after": "30" } }
        : { status },
    );
  if (mode === "fail400") {
    return respond(400, { detail: { error: "Bad request from upstream" } });
  }
  if (mode === "fail401") {
    return respond(401, { detail: { error: `Invalid API key: ${apiKey ?? ""}` } });
  }
  if (mode === "fail402") {
    return respond(402, { detail: { error: "Insufficient credits" } });
  }
  if (mode === "fail422") {
    return respond(422, {
      detail: [
        {
          loc: ["body", "max_results"],
          msg: "Input should be less than or equal to 20",
          type: "less_than_equal",
        },
        {
          loc: ["body", "topic"],
          msg: "Input should be general, news, or finance",
          type: "literal_error",
        },
      ],
    });
  }
  if (mode === "fail429") {
    return respond(429, { detail: { error: "Rate limit exceeded" } });
  }
  if (mode === "fail432") {
    return respond(432, { detail: { error: "Plan usage limit reached" } });
  }
  if (mode === "fail433") {
    return respond(433, { detail: { error: "Pay-as-you-go usage limit reached" } });
  }
  if (mode === "fail434") {
    return respond(434, { detail: { error: "Too many concurrent requests" } });
  }
  if (mode === "detailString") {
    return respond(400, { detail: `Bad request for ${apiKey ?? ""}` });
  }
  if (mode === "errorPayload") {
    return respond(400, { error: `Tavily mock error for ${apiKey ?? ""}` });
  }
  if (mode === "messagePayload") {
    return respond(400, { message: `Tavily mock message for ${apiKey ?? ""}` });
  }
  return respond(500, { detail: { error: "Server error" } });
}

export function startMockUpstream(port = 0): MockUpstream {
  const requests: CapturedRequest[] = [];
  const state = {
    mode: "ok" as MockMode,
    healthMode: "ok" as "ok" | "fail",
    billingAccess: "ok" as "ok" | "forbidden",
    usageAccess: "ok" as "ok" | "forbidden",
    opencodeSearchMode: "ok" as MockMode,
    serapiSearchMode: "ok" as SerapiSearchMode,
    serapiAccountMode: "ok" as SerapiAccountMode,
    serapiCreditsRemaining: 1_000,
    serapiPlanCredits: 5_000,
    serapiRenewalDate: "2027-01-15T00:00:00.000Z",
    exaSearchMode: "ok" as ExaMode,
    exaTeamMode: "ok" as ExaMode,
    exaCostTotal: 0.007 as number | null,
    exaResults: defaultExaResults(),
    deepseekResults: defaultDeepseekResults(),
    serapiResults: defaultSerapiResults(),
    tavilySearchMode: "ok" as TavilySearchMode,
    tavilyUsageMode: "ok" as TavilyUsageMode,
    tavilyCreditsRemaining: 1_000,
    tavilyPlanCredits: 5_000,
    tavilySearchCredits: null as number | null,
    tavilyResults: defaultTavilyResults(),
    genericResults: defaultGenericResults(),
    creditsRemaining: 1_000,
  };

  const server = Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.body ? await req.text() : null;
      requests.push({
        method: req.method,
        path: url.pathname + url.search,
        headers: Object.fromEntries(req.headers.entries()),
        body,
      });

      if (state.mode === "timeout") {
        await Bun.sleep(2_000);
      }

      // Out-of-process control surface for the E2E suite, which talks to the mock
      // over HTTP instead of holding the Bun.serve handle.
      if (url.pathname === "/__mock/credits") {
        const payload = body ? (JSON.parse(body) as { remaining?: unknown }) : {};
        if (typeof payload.remaining === "number") state.creditsRemaining = payload.remaining;
        return Response.json({ remaining: state.creditsRemaining });
      }

      if (url.pathname === "/v0/health/readiness") {
        if (state.healthMode === "fail") {
          return Response.json({ status: "unhealthy" }, { status: 503 });
        }
        return Response.json({ status: "ok" });
      }

      if (url.pathname === "/v2/team/credit-usage") {
        if (state.mode === "ok") {
          return Response.json({
            success: true,
            data: {
              remainingCredits: state.creditsRemaining,
              planCredits: 5_000,
              billingPeriodStart: "2026-11-01T00:00:00.000Z",
              billingPeriodEnd: "2026-12-01T00:00:00.000Z",
            },
          });
        }
        return failureResponse(state.mode);
      }

      if (url.pathname === "/v1/search" || url.pathname === "/v2/search") {
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json(
          firecrawlSearch(url.pathname.startsWith("/v1") ? "v1" : "v2", "Firecrawl mock"),
        );
      }

      if (url.pathname === "/v1/scrape" || url.pathname === "/v2/scrape") {
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({ success: true, data: { markdown: "# mock" } });
      }

      if (
        url.pathname === "/v1/crawl" ||
        url.pathname === "/v2/crawl" ||
        url.pathname.startsWith("/v2/crawl/")
      ) {
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({ success: true, id: "mock-crawl", data: { crawl: "mock" } });
      }

      if (url.pathname === "/v1/map" || url.pathname === "/v2/map") {
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({ success: true, links: ["https://example.com/map"] });
      }

      if (url.pathname === "/v1/extract" || url.pathname === "/v2/extract") {
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({ success: true, data: { extract: "mock" } });
      }

      if (url.pathname === "/v1/batch/scrape" || url.pathname === "/v2/batch/scrape") {
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({
          success: true,
          status: "completed",
          data: [{ markdown: "# batch mock" }],
        });
      }

      if (url.pathname === "/v1/team/credit-usage") {
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({
          success: true,
          data: { remainingCredits: state.creditsRemaining, path: url.pathname },
        });
      }

      if (url.pathname === "/v1/tools/search") {
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({ results: state.deepseekResults });
      }

      if (url.pathname === "/console/api/websearch") {
        const searchMode = state.mode !== "ok" ? state.mode : state.opencodeSearchMode;
        if (searchMode !== "ok") return failureResponse(searchMode);
        return Response.json({
          providerID: "opencode",
          results: [
            {
              title: "OpenCode mock",
              url: "https://example.com/opencode",
              content: "An OpenCode hosted search result",
              time: { published: 1_792_627_200_000 },
            },
            {
              title: "OpenCode undated",
              url: "https://example.com/opencode-undated",
              content: "A second OpenCode result",
              time: {},
            },
          ],
        });
      }

      if (url.pathname === "/account") {
        const apiKey = url.searchParams.get("api_key");
        const mode = state.mode !== "ok" ? state.mode : state.serapiAccountMode;
        if (mode === "fail429OutOfSearches") {
          return Response.json(
            { error: "Your account has run out of searches.", api_key: apiKey },
            { status: 429, headers: { "retry-after": "30" } },
          );
        }
        if (mode === "unexpected") {
          return Response.json({ account_email: "mock@example.com" });
        }
        if (mode === "fallback") {
          return Response.json({
            account_email: "mock@example.com",
            plan_name: "Developer",
            total_searches_left: state.serapiCreditsRemaining,
            searches_per_month: state.serapiPlanCredits,
            plan_renewal_date: state.serapiRenewalDate,
            api_key: apiKey,
          });
        }
        if (mode === "fail401") {
          return Response.json(
            { error: "Invalid API key", api_key: apiKey },
            { status: 401 },
          );
        }
        if (mode !== "ok") return failureResponse(mode);
        return Response.json({
          account_email: "mock@example.com",
          plan_name: "Developer",
          plan_searches_left: state.serapiCreditsRemaining,
          total_searches_left: state.serapiCreditsRemaining,
          searches_per_month: state.serapiPlanCredits,
          plan_renewal_date: state.serapiRenewalDate,
          api_key: apiKey,
        });
      }

      if (url.pathname === "/search.json") {
        const apiKey = url.searchParams.get("api_key");
        const mode = state.mode !== "ok" ? state.mode : state.serapiSearchMode;
        if (mode === "fail429OutOfSearches") {
          return Response.json(
            { error: "Your account has run out of searches.", api_key: apiKey },
            { status: 429, headers: { "retry-after": "30" } },
          );
        }
        if (mode === "errorStatus") {
          return Response.json({
            search_metadata: { status: "Error" },
            error: "SerpApi mock error",
          });
        }
        if (mode === "empty") {
          return Response.json({
            search_metadata: { status: "Success" },
            organic_results: [],
          });
        }
        if (mode === "unexpected") {
          return Response.json({ search_metadata: { status: "Success" } });
        }
        if (mode !== "ok") return failureResponse(mode);
        return Response.json({
          search_metadata: { id: "mock-search", status: "Success" },
          search_parameters: {
            engine: url.searchParams.get("engine"),
            q: url.searchParams.get("q"),
            num: url.searchParams.get("num"),
            api_key: apiKey,
          },
          organic_results: state.serapiResults,
        });
      }

      if (url.pathname === "/websets/v0/teams/me" && req.method === "GET") {
        const apiKey = req.headers.get("x-api-key");
        const mode = state.mode !== "ok" ? state.mode : state.exaTeamMode;
        if (state.mode === "ok" && mode === "timeout") await Bun.sleep(2_000);
        if (mode === "invalid") return failureResponse("invalid");
        if (mode === "unexpected") return Response.json([]);
        if (mode === "empty") return Response.json({});
        if (mode !== "ok") return exaFailureResponse(mode, apiKey);
        return Response.json({
          id: "team_mock",
          name: "Mock Team",
          apiKey,
          api_key: apiKey,
          createdAt: "2026-01-01T00:00:00.000Z",
        });
      }

      if (url.pathname === "/search" && req.method === "POST" && isExaSearchRequest(req, body)) {
        const apiKey = req.headers.get("x-api-key");
        const mode = state.mode !== "ok" ? state.mode : state.exaSearchMode;
        if (state.mode === "ok" && mode === "timeout") await Bun.sleep(2_000);
        if (mode === "invalid") return failureResponse("invalid");
        if (mode === "unexpected") return Response.json({ requestId: "exa-mock-request" });
        if (mode === "empty") return Response.json(exaSearchPayload([], state.exaCostTotal));
        if (mode !== "ok") return exaFailureResponse(mode, apiKey);
        return Response.json(exaSearchPayload(state.exaResults, state.exaCostTotal));
      }

      if (url.pathname === "/search" && req.method === "POST" && isTavilySearchRequest(req, body)) {
        const apiKey = bearerToken(req);
        const mode = state.mode !== "ok" ? state.mode : state.tavilySearchMode;
        if (state.mode === "ok" && mode === "timeout") await Bun.sleep(2_000);
        let credits = state.tavilySearchCredits;
        if (credits === null) {
          try {
            const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
            credits = parsed.search_depth === "advanced" ? 2 : 1;
          } catch {
            credits = 1;
          }
        }
        if (mode === "invalid") return failureResponse("invalid");
        if (mode === "missingResults") {
          return Response.json({
            request_id: "tavily-mock-request",
            response_time: 0.12,
            usage: { credits },
          });
        }
        if (mode === "unexpected") {
          return Response.json({
            request_id: "tavily-mock-request",
            results: { web: [] },
          });
        }
        if (mode === "empty") {
          return Response.json(tavilySearchPayload([], credits, apiKey));
        }
        if (mode !== "ok") return tavilyFailureResponse(mode, apiKey);
        return Response.json(tavilySearchPayload(state.tavilyResults, credits, apiKey));
      }

      if (url.pathname === "/console/api/usage/summary") {
        if (state.usageAccess === "forbidden") {
          return Response.json({ _tag: "Forbidden" }, { status: 403 });
        }
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({
          totalRequests: "30",
          totalInputTokens: "0",
          totalOutputTokens: "0",
          totalCacheReadTokens: "0",
          totalCacheWrite5mTokens: "0",
          totalCacheWrite1hTokens: "0",
          totalCostMicroCents: "1801426762",
          services: [
            {
              service: "web-search",
              totalRequests: "7",
              totalCostMicroCents: "7000000",
            },
          ],
        });
      }

      if (url.pathname === "/console/api/billing/status") {
        if (state.billingAccess === "forbidden") {
          return Response.json({ _tag: "Forbidden" }, { status: 403 });
        }
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({
          billingMode: "pay-as-you-go",
          mode: "pay-as-you-go",
          balanceMicroCents: 1_234_000_000,
          creditLimitMicroCents: null,
          availableMicroCents: 1_000_000_000,
          canPurchaseCredits: true,
          canEnableAutoRecharge: true,
        });
      }

      if (url.pathname === "/" && url.searchParams.has("q")) {
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({
          RelatedTopics: [
            {
              FirstURL: "https://example.com/duckduckgo",
              Text: "DuckDuckGo result",
            },
            {
              Name: "Nested topic group",
              Topics: [
                {
                  FirstURL: "https://example.com/nested",
                  Text: "Nested DuckDuckGo result",
                },
              ],
            },
          ],
        });
      }

      if (url.pathname === "/search") {
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({
          results: state.genericResults,
          usage: { credits: 1 },
        });
      }

      if (url.pathname === "/healthz") {
        return new Response("OK");
      }

      if (url.pathname === "/usage") {
        const apiKey = bearerToken(req);
        const mode = state.mode !== "ok" ? state.mode : state.tavilyUsageMode;
        if (state.mode === "ok" && mode === "timeout") await Bun.sleep(2_000);
        if (mode === "invalid") return failureResponse("invalid");
        if (mode === "unexpected") return Response.json({ message: "unexpected" });
        if (mode === "missingFields") {
          return Response.json({
            message: "no key or account",
            ...(apiKey ? { api_key: apiKey } : {}),
          });
        }
        if (
          mode === "ok" ||
          mode === "accountOnly" ||
          mode === "nullKeyLimit" ||
          mode === "noCredits" ||
          mode === "empty"
        ) {
          return tavilyUsagePayload(state, mode, apiKey);
        }
        if (state.mode !== "ok") return failureResponse(state.mode);
        return tavilyFailureResponse(mode, apiKey);
      }

      if (url.pathname === "/res/v1/web/search") {
        if (state.mode !== "ok") return failureResponse(state.mode);
        return Response.json({
          web: {
            results: [
              { title: "Brave mock", url: "https://example.com/brave", description: "Brave result" },
            ],
          },
        });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    get mode() {
      return state.mode;
    },
    set mode(value: MockMode) {
      state.mode = value;
    },
    get healthMode() {
      return state.healthMode;
    },
    set healthMode(value: "ok" | "fail") {
      state.healthMode = value;
    },
    get billingAccess() {
      return state.billingAccess;
    },
    set billingAccess(value: "ok" | "forbidden") {
      state.billingAccess = value;
    },
    get usageAccess() {
      return state.usageAccess;
    },
    set usageAccess(value: "ok" | "forbidden") {
      state.usageAccess = value;
    },
    get opencodeSearchMode() {
      return state.opencodeSearchMode;
    },
    set opencodeSearchMode(value: MockMode) {
      state.opencodeSearchMode = value;
    },
    get serapiSearchMode() {
      return state.serapiSearchMode;
    },
    set serapiSearchMode(value: SerapiSearchMode) {
      state.serapiSearchMode = value;
    },
    get serapiAccountMode() {
      return state.serapiAccountMode;
    },
    set serapiAccountMode(value: SerapiAccountMode) {
      state.serapiAccountMode = value;
    },
    get serapiCreditsRemaining() {
      return state.serapiCreditsRemaining;
    },
    set serapiCreditsRemaining(value: number) {
      state.serapiCreditsRemaining = value;
    },
    get serapiPlanCredits() {
      return state.serapiPlanCredits;
    },
    set serapiPlanCredits(value: number) {
      state.serapiPlanCredits = value;
    },
    get exaSearchMode() {
      return state.exaSearchMode;
    },
    set exaSearchMode(value: ExaMode) {
      state.exaSearchMode = value;
    },
    get exaTeamMode() {
      return state.exaTeamMode;
    },
    set exaTeamMode(value: ExaMode) {
      state.exaTeamMode = value;
    },
    get exaCostTotal() {
      return state.exaCostTotal;
    },
    set exaCostTotal(value: number | null) {
      state.exaCostTotal = value;
    },
    get exaResults() {
      return state.exaResults;
    },
    set exaResults(value: unknown[]) {
      state.exaResults = value;
    },
    get deepseekResults() {
      return state.deepseekResults;
    },
    set deepseekResults(value: unknown[]) {
      state.deepseekResults = value;
    },
    get serapiResults() {
      return state.serapiResults;
    },
    set serapiResults(value: unknown[]) {
      state.serapiResults = value;
    },
    get tavilySearchMode() {
      return state.tavilySearchMode;
    },
    set tavilySearchMode(value: TavilySearchMode) {
      state.tavilySearchMode = value;
    },
    get tavilyUsageMode() {
      return state.tavilyUsageMode;
    },
    set tavilyUsageMode(value: TavilyUsageMode) {
      state.tavilyUsageMode = value;
    },
    get tavilyCreditsRemaining() {
      return state.tavilyCreditsRemaining;
    },
    set tavilyCreditsRemaining(value: number) {
      state.tavilyCreditsRemaining = value;
    },
    get tavilyPlanCredits() {
      return state.tavilyPlanCredits;
    },
    set tavilyPlanCredits(value: number) {
      state.tavilyPlanCredits = value;
    },
    get tavilySearchCredits() {
      return state.tavilySearchCredits;
    },
    set tavilySearchCredits(value: number | null) {
      state.tavilySearchCredits = value;
    },
    get tavilyResults() {
      return state.tavilyResults;
    },
    set tavilyResults(value: unknown[]) {
      state.tavilyResults = value;
    },
    get genericResults() {
      return state.genericResults;
    },
    set genericResults(value: unknown[]) {
      state.genericResults = value;
    },
    get creditsRemaining() {
      return state.creditsRemaining;
    },
    set creditsRemaining(value: number) {
      state.creditsRemaining = value;
    },
    setMode: (mode) => {
      state.mode = mode;
    },
    setHealthMode: (mode) => {
      state.healthMode = mode;
    },
    setBillingAccess: (mode) => {
      state.billingAccess = mode;
    },
    setUsageAccess: (mode) => {
      state.usageAccess = mode;
    },
    setOpencodeSearchMode: (mode) => {
      state.opencodeSearchMode = mode;
    },
    setSerapiSearchMode: (mode) => {
      state.serapiSearchMode = mode;
    },
    setSerapiAccountMode: (mode) => {
      state.serapiAccountMode = mode;
    },
    setSerapiCredits: (remaining, plan) => {
      state.serapiCreditsRemaining = remaining;
      if (typeof plan === "number") state.serapiPlanCredits = plan;
    },
    setExaSearchMode: (mode) => {
      state.exaSearchMode = mode;
    },
    setExaTeamMode: (mode) => {
      state.exaTeamMode = mode;
    },
    setExaCostTotal: (total) => {
      state.exaCostTotal = total;
    },
    setExaResults: (results) => {
      state.exaResults = results;
    },
    setDeepseekResults: (results) => {
      state.deepseekResults = results;
    },
    setSerapiResults: (results) => {
      state.serapiResults = results;
    },
    setTavilySearchMode: (mode) => {
      state.tavilySearchMode = mode;
    },
    setTavilyUsageMode: (mode) => {
      state.tavilyUsageMode = mode;
    },
    setTavilyCredits: (remaining, plan) => {
      state.tavilyCreditsRemaining = remaining;
      if (typeof plan === "number") state.tavilyPlanCredits = plan;
    },
    setTavilySearchCredits: (credits) => {
      state.tavilySearchCredits = credits;
    },
    setTavilyResults: (results) => {
      state.tavilyResults = results;
    },
    setGenericResults: (results) => {
      state.genericResults = results;
    },
    setCredits: (credits) => {
      state.creditsRemaining = credits;
    },
    close: () => server.stop(true),
  };
}

function failureResponse(mode: MockMode): Response {
  if (mode === "invalid") {
    return new Response("<html>not json</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  }
  if (mode === "fail400") {
    return Response.json({ success: false, error: "Bad request from upstream" }, { status: 400 });
  }
  if (mode === "fail401") {
    return Response.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }
  if (mode === "fail402") {
    return Response.json({ success: false, error: "Payment required" }, { status: 402 });
  }
  if (mode === "fail429") {
    return Response.json(
      { success: false, error: "Rate limited" },
      { status: 429, headers: { "retry-after": "30" } },
    );
  }
  return Response.json({ success: false, error: "Server error" }, { status: 500 });
}
