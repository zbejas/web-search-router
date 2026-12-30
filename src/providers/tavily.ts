import type {
  CreditState,
  FailureKind,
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
  hintForStatus,
  jsonResponse,
  searchRequestFromBody,
  sortByMetric,
  statusFailureKind,
  timedFetch,
  upstreamFailure,
} from "./shared";

type SearchDepth = "basic" | "advanced" | "fast" | "ultra-fast";
type Topic = "general" | "news" | "finance";

interface TavilyConfig {
  searchPath?: string;
  usagePath?: string;
  searchDepth?: SearchDepth;
  topic?: Topic;
  includeAnswer?: boolean | "basic" | "advanced";
  includeRawContent?: boolean | "markdown" | "text";
  includeImages?: boolean;
  includeUsage?: boolean;
  includeDomains?: string[];
  excludeDomains?: string[];
  probeMode?: "usage" | "search";
}

const DEFAULT_SEARCH_PATH = "/search";
const DEFAULT_USAGE_PATH = "/usage";
const DEFAULT_SEARCH_DEPTH: SearchDepth = "basic";
const HEALTH_QUERY = "web search router health check";
const REDACTED = "[redacted]";
const QUOTA_HINT =
  "Tavily has no remaining credits. Add credits or upgrade the plan before re-enabling it.";

const BOOLEAN_OVERFLOW_FIELDS = [
  "include_images",
  "include_image_descriptions",
  "include_favicon",
  "auto_parameters",
  "exact_match",
  "include_usage",
] as const;

const STRING_OVERFLOW_FIELDS = [
  "include_domains_mode",
  "time_range",
  "start_date",
  "end_date",
  "country",
  "language",
] as const;

function configOf(provider: ProviderRecord): TavilyConfig {
  return (provider.config ?? {}) as TavilyConfig;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function numericValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim().length > 0)
  );
}

function pathOf(value: unknown, fallback: string): string {
  return typeof value === "string" && value.startsWith("/") ? value : fallback;
}

function normalizeSearchDepth(value: unknown): SearchDepth | undefined {
  return value === "basic" ||
    value === "advanced" ||
    value === "fast" ||
    value === "ultra-fast"
    ? value
    : undefined;
}

function normalizeTopic(value: unknown): Topic | undefined {
  return value === "general" || value === "news" || value === "finance"
    ? value
    : undefined;
}

function validIncludeAnswer(value: unknown): boolean {
  return (
    typeof value === "boolean" ||
    value === "basic" ||
    value === "advanced"
  );
}

function validIncludeRawContent(value: unknown): boolean {
  return (
    typeof value === "boolean" ||
    value === "markdown" ||
    value === "text"
  );
}

function clampMaxResults(value: unknown): number | null {
  const parsed = numericValue(value);
  if (parsed === null) return null;
  return Math.max(1, Math.min(20, Math.trunc(parsed)));
}

function redactText(text: string, apiKey: string | null): string {
  let out = apiKey ? text.split(apiKey).join(REDACTED) : text;
  out = out.replace(
    /("(?:api[_-]?key|authorization|token)"\s*:\s*")([^"]*)(")/gi,
    `$1${REDACTED}$3`,
  );
  out = out.replace(
    /\b(api[_-]?key|authorization)=([^&\s"'<>]+)/gi,
    `$1=${REDACTED}`,
  );
  return out;
}

function redactValue(value: unknown, apiKey: string | null): unknown {
  if (typeof value === "string") return redactText(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, apiKey));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = /^(?:api[_-]?key|authorization|token)$/i.test(key)
        ? REDACTED
        : redactValue(item, apiKey);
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

function sanitizedUpstreamResponse(
  response: Response,
  text: string,
  apiKey: string | null,
): Response {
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

function authHeaders(apiKey: string | null): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

function tavilyFailureKind(status: number): FailureKind {
  if (status === 432 || status === 433) return "quota";
  if (status === 434) return "rate_limit";
  return statusFailureKind(status);
}

function tavilyHint(status: number): string | null {
  if (status === 432 || status === 433) return QUOTA_HINT;
  if (status === 434) {
    return "Tavily is at its capacity limit. Retry after its current requests finish.";
  }
  return hintForStatus(status, "Tavily");
}

function detailMessage(detail: unknown): string | undefined {
  if (typeof detail === "string") return asString(detail);
  if (isPlainObject(detail)) {
    return asString(detail.error) ?? asString(detail.message);
  }
  if (Array.isArray(detail)) {
    const messages = detail
      .map((item) => {
        if (isPlainObject(item)) {
          return asString(item.msg) ?? asString(item.message);
        }
        return asString(item);
      })
      .filter((item): item is string => Boolean(item));
    if (messages.length > 0) return messages.join("; ");
  }
  return undefined;
}

function tavilyErrorFromBody(
  text: string,
  status: number,
  apiKey: string | null,
): string {
  const parsed = safeJsonParse(text);
  if (isPlainObject(parsed)) {
    const detail = detailMessage(parsed.detail);
    if (detail) return redactText(`Tavily returned ${status}: ${detail}`, apiKey);
    const direct = asString(parsed.error) ?? asString(parsed.message);
    if (direct) return redactText(`Tavily returned ${status}: ${direct}`, apiKey);
  }
  const raw = text.trim();
  if (raw) return redactText(raw, apiKey);
  return `Tavily returned ${status}`;
}

function failureKindFromError(error: unknown): "timeout" | "network" {
  const message = error instanceof Error ? error.message : "Network error";
  const name = error instanceof Error ? error.name : "";
  const lower = message.toLowerCase();
  return name === "TimeoutError" || lower.includes("timed out") || lower.includes("timeout")
    ? "timeout"
    : "network";
}

function applyOverflow(body: Record<string, unknown>, extra: Record<string, unknown>): void {
  const searchDepth = normalizeSearchDepth(extra.search_depth);
  if (searchDepth !== undefined) body.search_depth = searchDepth;

  const topic = normalizeTopic(extra.topic);
  if (topic !== undefined) body.topic = topic;

  const maxResults = clampMaxResults(extra.max_results);
  if (maxResults !== null) body.max_results = maxResults;

  if (validIncludeAnswer(extra.include_answer)) {
    body.include_answer = extra.include_answer;
  }
  if (validIncludeRawContent(extra.include_raw_content)) {
    body.include_raw_content = extra.include_raw_content;
  }

  for (const field of BOOLEAN_OVERFLOW_FIELDS) {
    if (typeof extra[field] === "boolean") body[field] = extra[field];
  }

  if (isStringArray(extra.include_domains)) body.include_domains = extra.include_domains;
  if (isStringArray(extra.exclude_domains)) body.exclude_domains = extra.exclude_domains;

  for (const field of STRING_OVERFLOW_FIELDS) {
    const value = asString(extra[field]);
    if (value !== undefined) body[field] = value;
  }

  const chunksPerSource = numericValue(extra.chunks_per_source);
  if (chunksPerSource !== null) body.chunks_per_source = chunksPerSource;

  for (const field of [
    "include_published_date",
    "filter_by_published_date",
    "filter_by_language",
    "safe_search",
  ] as const) {
    const value = extra[field];
    if (typeof value === "boolean" || asString(value) !== undefined) {
      body[field] = value;
    }
  }

  const maxAgeHours = numericValue(extra.max_age_hours);
  if (maxAgeHours !== null) body.max_age_hours = maxAgeHours;
}

function buildRequestBody(
  config: TavilyConfig,
  parsed: { query: string; limit: number; extra: Record<string, unknown> },
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    query: parsed.query,
    max_results: Math.max(1, Math.min(parsed.limit, 20)),
    search_depth: normalizeSearchDepth(config.searchDepth) ?? DEFAULT_SEARCH_DEPTH,
    include_usage:
      typeof config.includeUsage === "boolean" ? config.includeUsage : true,
  };

  const topic = normalizeTopic(config.topic);
  if (topic !== undefined) body.topic = topic;
  if (validIncludeAnswer(config.includeAnswer)) {
    body.include_answer = config.includeAnswer;
  }
  if (validIncludeRawContent(config.includeRawContent)) {
    body.include_raw_content = config.includeRawContent;
  }
  if (typeof config.includeImages === "boolean") {
    body.include_images = config.includeImages;
  }
  if (isStringArray(config.includeDomains)) {
    body.include_domains = config.includeDomains;
  }
  if (isStringArray(config.excludeDomains)) {
    body.exclude_domains = config.excludeDomains;
  }

  applyOverflow(body, parsed.extra);
  return body;
}

function normalizeResults(record: Record<string, unknown>, limit: number): SearchResult[] {
  if (!Array.isArray(record.results)) return [];
  const results: SearchResult[] = [];
  for (const item of record.results) {
    if (!isPlainObject(item)) continue;
    const url = asString(item.url);
    if (!url) continue;

    const content = asString(item.content);
    const metadata: Record<string, unknown> = {};
    const id = asString(item.id);
    const favicon = asString(item.favicon);
    if (id !== undefined) metadata.id = id;
    if (favicon !== undefined) metadata.favicon = favicon;

    const rawContent = asString(item.raw_content);
    const result: SearchResult = {
      url,
      title: asString(item.title),
      description: content,
      content,
      publishedAt: asString(item.published_date),
      score: finiteNumber(item.score) ?? undefined,
      metadata,
    };
    if (rawContent !== undefined) result.markdown = rawContent;
    results.push(result);
  }
  return sortByMetric(results, (item) => item.score, "desc").slice(0, limit);
}

function creditsFromPayload(record: Record<string, unknown>): number | null {
  const usage = record.usage;
  if (!isPlainObject(usage)) return null;
  const credits = usage.credits;
  return typeof credits === "number" && Number.isFinite(credits) && credits >= 0
    ? credits
    : null;
}

function creditsFromUsage(payload: Record<string, unknown>): {
  credits: CreditState | null;
  hasShape: boolean;
} {
  const key = isPlainObject(payload.key) ? payload.key : null;
  const account = isPlainObject(payload.account) ? payload.account : null;
  const hasShape = key !== null || account !== null;

  const keyLimit = key ? finiteNumber(key.limit) : null;
  const keyUsage = key ? finiteNumber(key.usage) : null;
  const accountLimit = account ? finiteNumber(account.plan_limit) : null;
  const accountUsage = account ? finiteNumber(account.plan_usage) : null;

  let remaining: number | null = null;
  if (keyLimit !== null && keyUsage !== null) {
    remaining = keyLimit - keyUsage;
  } else if (accountLimit !== null && accountUsage !== null) {
    remaining = accountLimit - accountUsage;
  }
  if (remaining === null) return { credits: null, hasShape };

  return {
    credits: {
      remainingCredits: remaining,
      planCredits: keyLimit ?? accountLimit,
      periodEnd: null,
    },
    hasShape,
  };
}

async function probeUsage(
  provider: ProviderRecord,
  config: TavilyConfig,
  settings: Settings,
): Promise<ProbeResult> {
  const started = Date.now();
  const apiKey = provider.apiKey;
  const url = `${provider.baseUrl}${pathOf(config.usagePath, DEFAULT_USAGE_PATH)}`;
  try {
    const response = await timedFetch(
      url,
      { method: "GET", headers: authHeaders(apiKey) },
      settings.routing.probeTimeoutMs,
    );
    const raw = await response.text();
    const body = truncate(redactBody(raw, apiKey), 2_000);

    if (!response.ok) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: tavilyErrorFromBody(raw, response.status, apiKey),
        hint: tavilyHint(response.status),
        failureKind: tavilyFailureKind(response.status),
      };
    }

    const payload = safeJsonParse(raw);
    if (payload === null) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: "Tavily usage endpoint returned invalid JSON",
        hint: "Expected a JSON object from the usage endpoint.",
        failureKind: "invalid_response",
      };
    }
    if (!isPlainObject(payload)) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: "Tavily usage endpoint returned an unexpected payload",
        hint: "Expected a JSON object from the usage endpoint.",
        failureKind: "invalid_response",
      };
    }

    const { credits, hasShape } = creditsFromUsage(payload);
    if (!hasShape) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: "Tavily usage endpoint returned an unexpected payload",
        hint: "Expected key or account credit fields in the usage response.",
        failureKind: "invalid_response",
      };
    }

    if (credits && credits.remainingCredits <= 0) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: `Tavily reports ${credits.remainingCredits} remaining credits`,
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
      ...(credits ? { credits } : {}),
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
      hint: "Could not reach the Tavily usage endpoint.",
      failureKind: failureKindFromError(error),
    };
  }
}

async function probeSearch(
  provider: ProviderRecord,
  config: TavilyConfig,
  settings: Settings,
): Promise<ProbeResult> {
  const started = Date.now();
  const apiKey = provider.apiKey;
  const url = `${provider.baseUrl}${pathOf(config.searchPath, DEFAULT_SEARCH_PATH)}`;
  try {
    const response = await timedFetch(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authHeaders(apiKey),
        },
        body: JSON.stringify({
          query: HEALTH_QUERY,
          max_results: 1,
          search_depth: "basic",
        }),
      },
      settings.routing.probeTimeoutMs,
    );
    const raw = await response.text();
    const body = truncate(redactBody(raw, apiKey), 2_000);

    if (!response.ok) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: tavilyErrorFromBody(raw, response.status, apiKey),
        hint: tavilyHint(response.status),
        failureKind: tavilyFailureKind(response.status),
      };
    }

    const payload = safeJsonParse(raw);
    if (payload === null) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: "Tavily search endpoint returned invalid JSON",
        hint: "Expected a JSON body with a results array. Check the base URL and search path.",
        failureKind: "invalid_response",
      };
    }
    if (!isPlainObject(payload) || !Array.isArray(payload.results)) {
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: "Tavily search endpoint returned an unexpected payload",
        hint: "Expected a JSON body with a results array. Check the base URL and search path.",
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
      hint: "Could not reach the Tavily search endpoint.",
      failureKind: failureKindFromError(error),
    };
  }
}

export const tavilyAdapter: ProviderAdapter = {
  metadata: {
    type: "tavily",
    label: "Tavily",
    shortLabel: "Tavily",
    description:
      "Tavily search API with configurable search depth, optional raw content and answers, and credit usage reporting.",
    defaultBaseUrl: "https://api.tavily.com",
    docsUrl: "https://docs.tavily.com/documentation/api-reference/endpoint/search",
    auth: {
      required: true,
      label: "Tavily API key",
      placeholder: "tvly-...",
      hint: "Sent as Authorization: Bearer <key> to api.tavily.com.",
    },
    capabilities: ["search"],
    notes: [
      "Searches consume Tavily credits (basic, fast, and ultra-fast use 1 credit; advanced uses 2).",
      "The default health probe uses the free GET /usage endpoint (limited to 10 requests per 10 minutes per Tavily docs) and can refresh the credit balance.",
      'Set probeMode to "search" to probe with a one-result search, which consumes 1 credit.',
    ],
  },

  supports(_provider, operation): boolean {
    return operation === "search";
  },

  validate(input: ProviderInput): string[] {
    const issues: string[] = [];
    if (!isHttpUrl(input.baseUrl)) issues.push("Base URL must be a valid http(s) URL");
    const config = (input.config ?? {}) as Record<string, unknown>;

    if (
      config.searchPath !== undefined &&
      (typeof config.searchPath !== "string" || !config.searchPath.startsWith("/"))
    ) {
      issues.push("Search path must start with /");
    }
    if (
      config.usagePath !== undefined &&
      (typeof config.usagePath !== "string" || !config.usagePath.startsWith("/"))
    ) {
      issues.push("Usage path must start with /");
    }
    if (
      config.probeMode !== undefined &&
      config.probeMode !== "usage" &&
      config.probeMode !== "search"
    ) {
      issues.push('Probe mode must be "usage" or "search"');
    }
    if (
      config.searchDepth !== undefined &&
      normalizeSearchDepth(config.searchDepth) === undefined
    ) {
      issues.push('Search depth must be "basic", "advanced", "fast", or "ultra-fast"');
    }
    if (config.topic !== undefined && normalizeTopic(config.topic) === undefined) {
      issues.push('Topic must be "general", "news", or "finance"');
    }
    if (
      config.includeAnswer !== undefined &&
      !validIncludeAnswer(config.includeAnswer)
    ) {
      issues.push('Include answer must be a boolean, "basic", or "advanced"');
    }
    if (
      config.includeRawContent !== undefined &&
      !validIncludeRawContent(config.includeRawContent)
    ) {
      issues.push('Include raw content must be a boolean, "markdown", or "text"');
    }
    if (
      config.includeImages !== undefined &&
      typeof config.includeImages !== "boolean"
    ) {
      issues.push("Include images must be a boolean");
    }
    if (
      config.includeUsage !== undefined &&
      typeof config.includeUsage !== "boolean"
    ) {
      issues.push("Include usage must be a boolean");
    }
    if (
      config.includeDomains !== undefined &&
      !isStringArray(config.includeDomains)
    ) {
      issues.push("Include domains must be an array of strings");
    }
    if (
      config.excludeDomains !== undefined &&
      !isStringArray(config.excludeDomains)
    ) {
      issues.push("Exclude domains must be an array of strings");
    }
    return issues;
  },

  async execute(provider, request, body, operation, settings): Promise<AdapterExecution> {
    if (operation !== "search") {
      return {
        ok: false,
        response: jsonResponse({ success: false, error: "Tavily supports search only" }, 501),
        failureKind: "unsupported",
        error: "Tavily supports search only",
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
    const url = `${provider.baseUrl}${pathOf(config.searchPath, DEFAULT_SEARCH_PATH)}`;
    const payload = buildRequestBody(config, parsed);

    try {
      const response = await timedFetch(
        url,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...authHeaders(provider.apiKey),
          },
          body: JSON.stringify(payload),
        },
        settings.routing.requestTimeoutMs,
      );

      if (!response.ok) {
        const text = await response.text();
        const error = tavilyErrorFromBody(text, response.status, provider.apiKey);
        return upstreamFailure(
          sanitizedUpstreamResponse(response, text, provider.apiKey),
          tavilyFailureKind(response.status),
          error,
        );
      }

      const text = await response.text();
      const record = safeJsonParse(text);
      if (record === null) {
        const error = "Tavily returned invalid JSON";
        return {
          ok: false,
          response: jsonResponse({ success: false, error }, 502),
          failureKind: "invalid_response",
          error,
        };
      }
      if (!isPlainObject(record) || !Array.isArray(record.results)) {
        const error = "Tavily returned an unexpected payload";
        return {
          ok: false,
          response: jsonResponse({ success: false, error }, 502),
          failureKind: "invalid_response",
          error,
        };
      }

      const creditsUsed = creditsFromPayload(record);
      const searchResponse: SearchResponse = {
        results: normalizeResults(record, parsed.limit),
        raw: redactValue(record, provider.apiKey),
        ...(creditsUsed !== null ? { creditsUsed } : {}),
      };
      return {
        ok: true,
        response: jsonResponse(searchResponse),
        failureKind: null,
        error: null,
        searchResponse,
        ...(creditsUsed !== null ? { creditsUsed } : {}),
      };
    } catch (error) {
      const message = redactText(
        error instanceof Error ? error.message : "Network error",
        provider.apiKey,
      );
      return {
        ok: false,
        response: jsonResponse({ success: false, error: message }, 502),
        failureKind: failureKindFromError(error),
        error: message,
      };
    }
  },

  async probe(provider, settings): Promise<ProbeResult> {
    const config = configOf(provider);
    if (config.probeMode === "search") {
      return probeSearch(provider, config, settings);
    }
    return probeUsage(provider, config, settings);
  },
};
