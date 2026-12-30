import type {
  Capability,
  CreditState,
  Operation,
  ProbeResult,
  ProviderInput,
  ProviderRecord,
  Settings,
} from "../types";
import { isHttpUrl, truncate } from "../utils";
import type { AdapterExecution, ProviderAdapter } from "./types";
import {
  FIRECRAWL_BETA_CAPABILITIES,
  FIRECRAWL_CAPABILITIES,
  errorMessageFromBody,
  hintForStatus,
  jsonResponse,
  searchRequestFromBody,
  statusFailureKind,
  timedFetch,
  upstreamFailure,
} from "./shared";

const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "cookie",
]);

function upstreamHeaders(
  request: Request,
  provider: ProviderRecord,
  includeAuth: boolean,
): Headers {
  const headers = new Headers();
  for (const [key, value] of request.headers.entries()) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (lower === "authorization" || lower === "x-api-key") continue;
    headers.set(key, value);
  }
  if (includeAuth && provider.apiKey) {
    headers.set("Authorization", `Bearer ${provider.apiKey}`);
  }
  return headers;
}

function targetUrl(provider: ProviderRecord, request: Request): string {
  const url = new URL(request.url);
  return `${provider.baseUrl}${url.pathname}${url.search}`;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

function creditStateFromBody(text: string): CreditState | null {
  try {
    const parsed = JSON.parse(text) as {
      data?: {
        remainingCredits?: unknown;
        planCredits?: unknown;
        billingPeriodEnd?: unknown;
      };
    };
    const remainingCredits = finiteNumber(parsed.data?.remainingCredits);
    if (remainingCredits === null) return null;
    return {
      remainingCredits,
      planCredits: finiteNumber(parsed.data?.planCredits),
      periodEnd:
        typeof parsed.data?.billingPeriodEnd === "string"
          ? parsed.data.billingPeriodEnd
          : null,
    };
  } catch {
    return null;
  }
}

async function executeSearchApiPath(
  provider: ProviderRecord,
  request: Request,
  body: ArrayBuffer | null,
  settings: Settings,
): Promise<AdapterExecution> {
  const parsed = searchRequestFromBody(body, new URL(request.url));
  if (!parsed) {
    return {
      ok: false,
      response: new Response(
        JSON.stringify({ success: false, error: "A non-empty query is required" }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
      failureKind: "client",
      error: "A non-empty query is required",
    };
  }

  const payload: Record<string, unknown> = {
    query: parsed.query,
    limit: parsed.limit,
    ...parsed.extra,
  };
  const headers = upstreamHeaders(request, provider, true);
  headers.set("content-type", "application/json");

  try {
    const response = await timedFetch(
      `${provider.baseUrl}/v2/search`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      },
      settings.routing.requestTimeoutMs,
    );
    if (!response.ok) {
      const text = await response.clone().text();
      return upstreamFailure(
        response,
        statusFailureKind(response.status),
        errorMessageFromBody(text, `Firecrawl returned ${response.status}`),
      );
    }
    return { ok: true, response, failureKind: null, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Network error";
    return {
      ok: false,
      response: new Response(
        JSON.stringify({ success: false, error: message }),
        { status: 502, headers: { "content-type": "application/json" } },
      ),
      failureKind: message.toLowerCase().includes("timed out") ? "timeout" : "network",
      error: message,
    };
  }
}

export const firecrawlAdapter: ProviderAdapter = {
  metadata: {
    type: "firecrawl",
    label: "Firecrawl",
    shortLabel: "Firecrawl",
    description:
      "Firecrawl Cloud or a self-hosted Firecrawl instance. Supports search by default, with opt-in beta passthrough for legacy Firecrawl operations.",
    defaultBaseUrl: "https://api.firecrawl.dev",
    docsUrl: "https://docs.firecrawl.dev",
    auth: {
      required: false,
      label: "Firecrawl API key",
      placeholder: "fc-...",
      hint: "Optional for self-hosted instances and Firecrawl's keyless endpoints. Cloud keys start with fc-.",
    },
    capabilities: FIRECRAWL_CAPABILITIES,
    notes: [
      "Supports search only by default. /v1/search and /v2/search keep Firecrawl's native search shapes, and /api/search and /search bridge to /v2/search. Enable the beta Firecrawl passthrough setting to restore scrape, crawl, map, extract, batch scrape, and proxy paths.",
      "Health probes use /v0/health/readiness. When an API key is configured, the credit usage endpoint validates the key and reports an exhausted balance as a quota failure.",
    ],
  },

  supports(_provider: ProviderRecord, operation: Operation, settings?: Settings): boolean {
    if (operation === "search") return true;
    return (
      settings?.beta?.firecrawlPassthrough === true &&
      FIRECRAWL_BETA_CAPABILITIES.includes(operation)
    );
  },

  validate(input: ProviderInput): string[] {
    const issues: string[] = [];
    if (!isHttpUrl(input.baseUrl)) issues.push("Base URL must be a valid http(s) URL");
    return issues;
  },

  async execute(provider, request, body, operation, settings) {
    const betaPassthrough =
      settings?.beta?.firecrawlPassthrough === true &&
      FIRECRAWL_BETA_CAPABILITIES.includes(operation);
    if (operation !== "search" && !betaPassthrough) {
      return {
        ok: false,
        response: jsonResponse({ success: false, error: "Firecrawl supports search only" }, 501),
        failureKind: "unsupported",
        error: "Firecrawl supports search only",
      };
    }

    const url = new URL(request.url);
    const isUnifiedSearch = url.pathname === "/api/search" || url.pathname === "/search";

    if (isUnifiedSearch) {
      return executeSearchApiPath(provider, request, body, settings);
    }

    // Firecrawl search keeps its native v1/v2 path; beta restores the legacy passthrough for other operations.
    try {
      const response = await timedFetch(
        targetUrl(provider, request),
        {
          method: request.method,
          headers: upstreamHeaders(request, provider, true),
          body:
            request.method !== "GET" && request.method !== "HEAD"
              ? (body ?? undefined)
              : undefined,
        },
        settings.routing.requestTimeoutMs,
      );

      if (!response.ok) {
        const text = await response.clone().text();
        return upstreamFailure(
          response,
          statusFailureKind(response.status),
          errorMessageFromBody(text, `Firecrawl returned ${response.status}`),
        );
      }

      return { ok: true, response, failureKind: null, error: null };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Network error";
      return {
        ok: false,
        response: new Response(
          JSON.stringify({ success: false, error: message }),
          { status: 502, headers: { "content-type": "application/json" } },
        ),
        failureKind: message.toLowerCase().includes("timed out") ? "timeout" : "network",
        error: message,
      };
    }
  },

  async probe(provider, settings): Promise<ProbeResult> {
    const started = Date.now();
    const config = provider.config as { probeMode?: string };
    const mode = config.probeMode ?? "auto";
    const timeout = settings.routing.probeTimeoutMs;

    async function probeReadiness(): Promise<ProbeResult> {
      try {
        const response = await timedFetch(
          `${provider.baseUrl}/v0/health/readiness`,
          { method: "GET" },
          timeout,
        );
        const text = truncate(await response.text(), 2_000);
        if (response.ok) {
          return {
            ok: true,
            statusCode: response.status,
            latencyMs: Date.now() - started,
            body: text,
            error: null,
            hint: null,
            failureKind: null,
          };
        }
        return {
          ok: false,
          statusCode: response.status,
          latencyMs: Date.now() - started,
          body: text,
          error: `Health endpoint returned ${response.status}`,
          hint: hintForStatus(response.status, "Firecrawl"),
          failureKind: statusFailureKind(response.status),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Network error";
        return {
          ok: false,
          statusCode: null,
          latencyMs: Date.now() - started,
          body: null,
          error: message,
          hint: "Could not reach the Firecrawl readiness endpoint.",
          failureKind: message.toLowerCase().includes("timed out") ? "timeout" : "network",
        };
      }
    }

    const shouldCheckCredits =
      Boolean(provider.apiKey) && (mode === "auto" || mode === "credit");

    if (shouldCheckCredits) {
      try {
        const response = await timedFetch(
          `${provider.baseUrl}/v2/team/credit-usage`,
          {
            method: "GET",
            headers: { Authorization: `Bearer ${provider.apiKey}` },
          },
          timeout,
        );
        const raw = await response.text();
        const text = truncate(raw, 2_000);
        const credits = creditStateFromBody(raw);
        if (response.ok) {
          if (credits === null) {
            return {
              ok: false,
              statusCode: response.status,
              latencyMs: Date.now() - started,
              body: text,
              error: "Credit usage endpoint returned an unexpected payload",
              hint: "Expected data.remainingCredits in the Firecrawl credit usage response.",
              failureKind: "invalid_response",
            };
          }
          if (credits.remainingCredits <= 0) {
            return {
              ok: false,
              statusCode: response.status,
              latencyMs: Date.now() - started,
              body: text,
              error: `Firecrawl reports ${credits.remainingCredits} remaining credits`,
              hint: "Firecrawl has exhausted its credits. Add credits or wait for the plan to reset before re-enabling it.",
              failureKind: "quota",
              credits,
            };
          }
          return {
            ok: true,
            statusCode: response.status,
            latencyMs: Date.now() - started,
            body: text,
            error: null,
            hint: null,
            failureKind: null,
            credits,
          };
        }
        // Older/self-hosted builds may not expose the billing route. Fall back
        // to readiness in that case.
        if (response.status === 404) {
          return probeReadiness();
        }
        return {
          ok: false,
          statusCode: response.status,
          latencyMs: Date.now() - started,
          body: text,
          error: `Credit usage endpoint returned ${response.status}`,
          hint: hintForStatus(response.status, "Firecrawl"),
          failureKind: statusFailureKind(response.status),
          credits,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Network error";
        return {
          ok: false,
          statusCode: null,
          latencyMs: Date.now() - started,
          body: null,
          error: message,
          hint: "Could not reach the Firecrawl credit usage endpoint.",
          failureKind: message.toLowerCase().includes("timed out") ? "timeout" : "network",
        };
      }
    }

    return probeReadiness();
  },
};

export type { Capability };
