import type {
  CreditState,
  FailureKind,
  Operation,
  ProbeResult,
  ProviderInput,
  ProviderRecord,
  SearchResponse,
  SearchResult,
  Settings,
} from "../types";
import { isHttpUrl, safeJsonParse, truncate } from "../utils";
import type { AdapterExecution, ProviderAdapter } from "./types";
import {
  errorMessageFromBody,
  hintForStatus,
  jsonResponse,
  searchRequestFromBody,
  sortByMetric,
  statusFailureKind,
  timedFetch,
  upstreamFailure,
} from "./shared";

interface SerapiConfig {
  searchPath?: string;
  accountPath?: string;
  engine?: string;
  location?: string;
  gl?: string;
  hl?: string;
  googleDomain?: string;
  safe?: string;
  device?: string;
  noCache?: boolean;
  probeMode?: "account" | "search";
}

const DEFAULT_SEARCH_PATH = "/search.json";
const DEFAULT_ACCOUNT_PATH = "/account";
const DEFAULT_ENGINE = "google";
const REDACTED = "[redacted]";
const QUOTA_HINT =
  "SerpApi has run out of searches. Upgrade the plan or wait for the plan to renew before re-enabling it.";

const OVERFLOW_PARAMS: Record<string, string> = {
  engine: "engine",
  location: "location",
  gl: "gl",
  hl: "hl",
  google_domain: "google_domain",
  safe: "safe",
  tbs: "tbs",
  device: "device",
  start: "start",
  no_cache: "no_cache",
};

function configOf(provider: ProviderRecord): SerapiConfig {
  return (provider.config ?? {}) as SerapiConfig;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function scalarString(value: unknown): string | undefined {
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return undefined;
}

function isOutOfSearches(text: string): boolean {
  return /out of searches|searches? (?:have |has )?(?:run|ran) out/i.test(text);
}

function redactText(text: string, apiKey: string | null): string {
  let out = apiKey ? text.split(apiKey).join(REDACTED) : text;
  out = out.replace(/("api[_-]?key"\s*:\s*")([^"]*)(")/gi, `$1${REDACTED}$3`);
  out = out.replace(/\b(api[_-]?key)=([^&\s"'<>]+)/gi, `$1=${REDACTED}`);
  return out;
}

function redactValue(value: unknown, apiKey: string | null): unknown {
  if (typeof value === "string") return redactText(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, apiKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = /^api[_-]?key$/i.test(key) ? REDACTED : redactValue(item, apiKey);
    }
    return out;
  }
  return value;
}

function redactBody(raw: string, apiKey: string | null): string {
  const parsed = safeJsonParse(raw);
  if (parsed !== null && typeof parsed === "object") {
    return JSON.stringify(redactValue(parsed, apiKey));
  }
  return redactText(raw, apiKey);
}

function buildSearchUrl(
  provider: ProviderRecord,
  config: SerapiConfig,
  input: { query: string; limit: number; extra?: Record<string, unknown> },
): string {
  const target = new URL(`${provider.baseUrl}${config.searchPath ?? DEFAULT_SEARCH_PATH}`);
  const params = target.searchParams;
  if (provider.apiKey) params.set("api_key", provider.apiKey);
  params.set("engine", asString(config.engine) ?? DEFAULT_ENGINE);

  const configured: Array<[string, string | undefined]> = [
    ["location", asString(config.location)],
    ["gl", asString(config.gl)],
    ["hl", asString(config.hl)],
    ["google_domain", asString(config.googleDomain)],
    ["safe", asString(config.safe)],
    ["device", asString(config.device)],
  ];
  for (const [name, value] of configured) {
    if (value !== undefined) params.set(name, value);
  }
  if (typeof config.noCache === "boolean") {
    params.set("no_cache", String(config.noCache));
  }

  const extra = input.extra ?? {};
  for (const [field, param] of Object.entries(OVERFLOW_PARAMS)) {
    const value = scalarString(extra[field]);
    if (value !== undefined) params.set(param, value);
  }

  params.set("q", input.query);
  params.set("num", String(input.limit));
  return target.toString();
}

function normalizeResults(payload: unknown, limit: number): SearchResult[] {
  const organic = (payload as { organic_results?: unknown })?.organic_results;
  if (!Array.isArray(organic)) return [];
  const results: SearchResult[] = [];
  for (const item of organic) {
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    const url = asString(value.link);
    if (!url) continue;
    results.push({
      url,
      title: asString(value.title),
      description: asString(value.snippet),
      siteName: asString(value.source),
      publishedAt: asString(value.date),
      metadata: {
        position: value.position,
        source: value.source,
        displayedLink: value.displayed_link,
      },
    });
  }
  return sortByMetric(
    results,
    (result) => finiteNumber(result.metadata?.position),
    "asc",
  ).slice(0, limit);
}

function searchErrorFromPayload(payload: Record<string, unknown>): string | undefined {
  const direct = asString(payload.error);
  if (direct) return direct;
  const metadata = payload.search_metadata;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    return asString((metadata as Record<string, unknown>).error);
  }
  return undefined;
}

function isSearchErrorStatus(payload: Record<string, unknown>): boolean {
  const metadata = payload.search_metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const status = (metadata as Record<string, unknown>).status;
  return typeof status === "string" && status.toLowerCase() === "error";
}

function sanitizedUpstreamResponse(response: Response, text: string, apiKey: string | null): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  const nullBody =
    response.status === 204 || response.status === 205 || response.status === 304;
  return new Response(nullBody ? null : redactText(text, apiKey), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function probeAccount(
  provider: ProviderRecord,
  config: SerapiConfig,
  settings: Settings,
): Promise<ProbeResult> {
  const started = Date.now();
  const apiKey = provider.apiKey;
  try {
    const target = new URL(`${provider.baseUrl}${config.accountPath ?? DEFAULT_ACCOUNT_PATH}`);
    if (apiKey) target.searchParams.set("api_key", apiKey);
    const response = await timedFetch(
      target.toString(),
      { method: "GET" },
      settings.routing.probeTimeoutMs,
    );
    const raw = await response.text();
    const body = truncate(redactBody(raw, apiKey), 2_000);

    if (!response.ok) {
      const failureKind: FailureKind =
        response.status === 429 && isOutOfSearches(raw)
          ? "quota"
          : statusFailureKind(response.status);
      const error = redactText(
        errorMessageFromBody(raw, `SerpApi returned ${response.status}`),
        apiKey,
      );
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error,
        hint: failureKind === "quota" ? QUOTA_HINT : hintForStatus(response.status, "SerpApi"),
        failureKind,
      };
    }

    const payload = safeJsonParse<Record<string, unknown>>(raw);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: "SerpApi account endpoint returned an unexpected payload",
        hint: "Expected JSON with plan_searches_left or total_searches_left.",
        failureKind: "invalid_response",
      };
    }

    const remaining =
      finiteNumber(payload.plan_searches_left) ??
      finiteNumber(payload.total_searches_left);
    if (remaining === null) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: "SerpApi account endpoint returned an unexpected payload",
        hint: "Expected plan_searches_left or total_searches_left in the account response.",
        failureKind: "invalid_response",
      };
    }

    const credits: CreditState = {
      remainingCredits: remaining,
      planCredits: finiteNumber(payload.searches_per_month),
      periodEnd: asString(payload.plan_renewal_date) ?? null,
    };

    if (remaining <= 0) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: `SerpApi reports ${remaining} remaining searches`,
        hint: QUOTA_HINT,
        failureKind: "quota",
        credits,
      };
    }

    return {
      ok: true,
      statusCode: response.status,
      latencyMs: Date.now() - started,
      body,
      error: null,
      hint: null,
      failureKind: null,
      credits,
    };
  } catch (error) {
    const message = redactText(
      error instanceof Error ? error.message : "Network error",
      apiKey,
    );
    return {
      ok: false,
      statusCode: null,
      latencyMs: Date.now() - started,
      body: null,
      error: message,
      hint: "Could not reach the SerpApi account endpoint.",
      failureKind: message.toLowerCase().includes("timed out") ? "timeout" : "network",
    };
  }
}

async function probeSearch(
  provider: ProviderRecord,
  config: SerapiConfig,
  settings: Settings,
): Promise<ProbeResult> {
  const started = Date.now();
  const apiKey = provider.apiKey;
  try {
    const url = buildSearchUrl(provider, config, {
      query: "web search router health check",
      limit: 1,
    });
    const response = await timedFetch(
      url,
      { method: "GET" },
      settings.routing.probeTimeoutMs,
    );
    const raw = await response.text();
    const body = truncate(redactBody(raw, apiKey), 2_000);

    if (!response.ok) {
      const failureKind: FailureKind =
        response.status === 429 && isOutOfSearches(raw)
          ? "quota"
          : statusFailureKind(response.status);
      const error = redactText(
        errorMessageFromBody(raw, `SerpApi returned ${response.status}`),
        apiKey,
      );
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error,
        hint: failureKind === "quota" ? QUOTA_HINT : hintForStatus(response.status, "SerpApi"),
        failureKind,
      };
    }

    const payload = safeJsonParse<Record<string, unknown>>(raw);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: "SerpApi search endpoint returned an unexpected payload",
        hint: "Expected a JSON body with an organic_results array.",
        failureKind: "invalid_response",
      };
    }

    if (isSearchErrorStatus(payload)) {
      const rawError = searchErrorFromPayload(payload) ?? "SerpApi returned an error";
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: redactText(rawError, apiKey),
        hint: "SerpApi reported an error in search_metadata.status.",
        failureKind: isOutOfSearches(rawError) ? "quota" : "server",
      };
    }

    if (!Array.isArray(payload.organic_results)) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: "SerpApi search endpoint returned an unexpected payload",
        hint: "Expected an organic_results array. Check the base URL and search path.",
        failureKind: "invalid_response",
      };
    }

    return {
      ok: true,
      statusCode: response.status,
      latencyMs: Date.now() - started,
      body,
      error: null,
      hint: null,
      failureKind: null,
    };
  } catch (error) {
    const message = redactText(
      error instanceof Error ? error.message : "Network error",
      apiKey,
    );
    return {
      ok: false,
      statusCode: null,
      latencyMs: Date.now() - started,
      body: null,
      error: message,
      hint: "Could not reach the SerpApi search endpoint.",
      failureKind: message.toLowerCase().includes("timed out") ? "timeout" : "network",
    };
  }
}

export const serapiAdapter: ProviderAdapter = {
  metadata: {
    type: "serapi",
    label: "SerpApi",
    shortLabel: "SerpApi",
    description:
      "SerpApi search API for Google and other engines. Searches consume plan searches and map organic results into the standard response.",
    defaultBaseUrl: "https://serpapi.com",
    docsUrl: "https://serpapi.com/search-api",
    auth: {
      required: true,
      label: "SerpApi API key",
      placeholder: "SerpApi API key",
      hint: "Sent as the api_key query parameter to serpapi.com.",
    },
    capabilities: ["search"],
    notes: [
      "Searches consume plan searches. Each successful routed search is recorded as 1 credit.",
      "The default health probe uses the free /account endpoint and refreshes remaining searches, plan size, and renewal date.",
      'Set probeMode to "search" to probe through a one-result search, which can consume one search.',
    ],
  },

  supports(_provider, operation): boolean {
    return operation === "search";
  },

  validate(input: ProviderInput): string[] {
    const issues: string[] = [];
    if (!isHttpUrl(input.baseUrl)) issues.push("Base URL must be a valid http(s) URL");
    const config = (input.config ?? {}) as SerapiConfig;
    if (
      config.searchPath !== undefined &&
      (typeof config.searchPath !== "string" || !config.searchPath.startsWith("/"))
    ) {
      issues.push("Search path must start with /");
    }
    if (
      config.accountPath !== undefined &&
      (typeof config.accountPath !== "string" || !config.accountPath.startsWith("/"))
    ) {
      issues.push("Account path must start with /");
    }
    if (
      config.probeMode !== undefined &&
      config.probeMode !== "account" &&
      config.probeMode !== "search"
    ) {
      issues.push('Probe mode must be "account" or "search"');
    }
    return issues;
  },

  async execute(provider, request, body, operation, settings): Promise<AdapterExecution> {
    if (operation !== "search") {
      return {
        ok: false,
        response: jsonResponse({ success: false, error: "SerpApi supports search only" }, 501),
        failureKind: "unsupported",
        error: "SerpApi supports search only",
      };
    }

    const parsed = searchRequestFromBody(body, new URL(request.url));
    if (!parsed) {
      return {
        ok: false,
        response: jsonResponse({ success: false, error: "A non-empty query is required" }, 400),
        failureKind: "client",
        error: "A non-empty query is required",
      };
    }

    const config = configOf(provider);
    const url = buildSearchUrl(provider, config, {
      query: parsed.query,
      limit: parsed.limit,
      extra: parsed.extra,
    });

    try {
      const response = await timedFetch(
        url,
        { method: "GET" },
        settings.routing.requestTimeoutMs,
      );
      if (!response.ok) {
        const text = await response.text();
        const failureKind =
          response.status === 429 && isOutOfSearches(text)
            ? "quota"
            : statusFailureKind(response.status);
        const error = redactText(
          errorMessageFromBody(text, `SerpApi returned ${response.status}`),
          provider.apiKey,
        );
        return upstreamFailure(
          sanitizedUpstreamResponse(response, text, provider.apiKey),
          failureKind,
          error,
        );
      }

      const text = await response.text();
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        const error = "SerpApi returned invalid JSON";
        return {
          ok: false,
          response: jsonResponse({ success: false, error }, 502),
          failureKind: "invalid_response",
          error,
        };
      }

      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        const error = "SerpApi returned an unexpected payload";
        return {
          ok: false,
          response: jsonResponse({ success: false, error }, 502),
          failureKind: "invalid_response",
          error,
        };
      }

      const record = payload as Record<string, unknown>;
      if (isSearchErrorStatus(record)) {
        const rawError = searchErrorFromPayload(record) ?? "SerpApi returned an error";
        const error = redactText(rawError, provider.apiKey);
        return {
          ok: false,
          response: jsonResponse({ success: false, error }, 502),
          failureKind: isOutOfSearches(rawError) ? "quota" : "server",
          error,
        };
      }

      if (!Array.isArray(record.organic_results)) {
        const error = "SerpApi returned an unexpected payload";
        return {
          ok: false,
          response: jsonResponse({ success: false, error }, 502),
          failureKind: "invalid_response",
          error,
        };
      }

      const searchResponse: SearchResponse = {
        results: normalizeResults(record, parsed.limit),
        raw: redactValue(record, provider.apiKey),
        creditsUsed: 1,
      };
      return {
        ok: true,
        response: jsonResponse(searchResponse),
        failureKind: null,
        error: null,
        searchResponse,
        creditsUsed: 1,
      };
    } catch (error) {
      const message = redactText(
        error instanceof Error ? error.message : "Network error",
        provider.apiKey,
      );
      return {
        ok: false,
        response: jsonResponse({ success: false, error: message }, 502),
        failureKind: message.toLowerCase().includes("timed out") ? "timeout" : "network",
        error: message,
      };
    }
  },

  async probe(provider, settings): Promise<ProbeResult> {
    const config = configOf(provider);
    if (config.probeMode === "search") {
      return probeSearch(provider, config, settings);
    }
    return probeAccount(provider, config, settings);
  },
};
