import type {
  ProbeResult,
  ProviderInput,
  ProviderRecord,
  SearchResponse,
  SearchResult,
  Settings,
} from "../types";
import { extractCreditsUsed, isHttpUrl, safeJsonParse, truncate } from "../utils";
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

interface ExaConfig {
  searchPath?: string;
  teamPath?: string;
  type?: string;
  category?: string;
  includeDomains?: string[];
  excludeDomains?: string[];
  contents?: Record<string, unknown>;
  probeMode?: "team" | "search";
}

const DEFAULT_SEARCH_PATH = "/search";
const DEFAULT_TEAM_PATH = "/websets/v0/teams/me";
const DEFAULT_TYPE = "auto";
const DEFAULT_CONTENTS: Record<string, unknown> = { text: true };
const HEALTH_QUERY = "web search router health check";
const REDACTED = "[redacted]";

function configOf(provider: ProviderRecord): ExaConfig {
  return (provider.config ?? {}) as ExaConfig;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

function redactText(text: string, apiKey: string | null): string {
  let out = apiKey ? text.split(apiKey).join(REDACTED) : text;
  out = out.replace(
    /("(?:x-api-key|api[_-]?key)"\s*:\s*")([^"]*)(")/gi,
    `$1${REDACTED}$3`,
  );
  out = out.replace(/\b(x-api-key|api[_-]?key)=([^&\s"'<>]+)/gi, `$1=${REDACTED}`);
  return out;
}

function redactValue(value: unknown, apiKey: string | null): unknown {
  if (typeof value === "string") return redactText(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, apiKey));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = /^(?:x-api-key|api[_-]?key)$/i.test(key)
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
  const nullBody = response.status === 204 || response.status === 205 || response.status === 304;
  return new Response(nullBody ? null : redactText(text, apiKey), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function authHeaders(apiKey: string | null): Record<string, string> {
  return apiKey ? { "x-api-key": apiKey } : {};
}

function exaErrorFromBody(text: string, status: number, apiKey: string | null): string {
  const parsed = safeJsonParse(text);
  if (isPlainObject(parsed)) {
    const tag = asString(parsed.tag);
    const direct = asString(parsed.error) ?? asString(parsed.message);
    if (direct) {
      const prefix = tag ? `Exa returned ${status} (${tag})` : `Exa returned ${status}`;
      return redactText(`${prefix}: ${direct}`, apiKey);
    }
    if (tag) return redactText(`Exa returned ${status} (${tag})`, apiKey);
  }
  const raw = text.trim();
  if (raw) return redactText(raw, apiKey);
  return `Exa returned ${status}`;
}

function failureKindFromError(error: unknown): "timeout" | "network" {
  const message = error instanceof Error ? error.message : "Network error";
  const name = error instanceof Error ? error.name : "";
  const lower = message.toLowerCase();
  return name === "TimeoutError" || lower.includes("timed out") || lower.includes("timeout")
    ? "timeout"
    : "network";
}

function buildRequestBody(
  config: ExaConfig,
  parsed: { query: string; limit: number; extra: Record<string, unknown> },
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    query: parsed.query,
    numResults: parsed.limit,
    type: asString(config.type) ?? DEFAULT_TYPE,
    contents: isPlainObject(config.contents) ? config.contents : { ...DEFAULT_CONTENTS },
  };

  const category = asString(config.category);
  if (category !== undefined) body.category = category;
  if (isStringArray(config.includeDomains)) body.includeDomains = config.includeDomains;
  if (isStringArray(config.excludeDomains)) body.excludeDomains = config.excludeDomains;

  const extra = parsed.extra;
  const type = asString(extra.type);
  if (type !== undefined) body.type = type;
  const extraCategory = asString(extra.category);
  if (extraCategory !== undefined) body.category = extraCategory;
  if (isStringArray(extra.includeDomains)) body.includeDomains = extra.includeDomains;
  if (isStringArray(extra.excludeDomains)) body.excludeDomains = extra.excludeDomains;
  for (const field of ["startPublishedDate", "endPublishedDate", "userLocation"] as const) {
    const value = asString(extra[field]);
    if (value !== undefined) body[field] = value;
  }
  if (typeof extra.moderation === "boolean" || asString(extra.moderation) !== undefined) {
    body.moderation = extra.moderation;
  }
  if (isPlainObject(extra.contents)) body.contents = extra.contents;

  return body;
}

function normalizeResults(payload: Record<string, unknown>, limit: number): SearchResult[] {
  if (!Array.isArray(payload.results)) return [];
  const results: SearchResult[] = [];
  for (const item of payload.results) {
    if (!isPlainObject(item)) continue;
    const url = asString(item.url);
    if (!url) continue;

    const highlights = Array.isArray(item.highlights) &&
      item.highlights.every((entry) => typeof entry === "string")
      ? (item.highlights as string[])
      : null;
    const description = asString(item.summary) ?? asString(highlights?.[0]);
    const metadata: Record<string, unknown> = {};
    const author = asString(item.author);
    const id = asString(item.id);
    const favicon = asString(item.favicon);
    const image = asString(item.image);
    if (author !== undefined) metadata.author = author;
    if (id !== undefined) metadata.id = id;
    if (favicon !== undefined) metadata.favicon = favicon;
    if (image !== undefined) metadata.image = image;

    results.push({
      url,
      title: asString(item.title),
      description,
      content: asString(item.text),
      publishedAt: asString(item.publishedDate),
      score:
        typeof item.score === "number" && Number.isFinite(item.score)
          ? item.score
          : undefined,
      metadata,
    });
  }
  return sortByMetric(results, (item) => item.score, "desc").slice(0, limit);
}

function costFromPayload(payload: Record<string, unknown>): number | null {
  const cost = payload.costDollars;
  if (!isPlainObject(cost)) return null;
  const total = cost.total;
  return typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : null;
}

async function probeSearch(
  provider: ProviderRecord,
  config: ExaConfig,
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
        body: JSON.stringify({ query: HEALTH_QUERY, numResults: 1, type: "lite" }),
      },
      settings.routing.probeTimeoutMs,
    );
    const raw = await response.text();
    const body = truncate(redactBody(raw, apiKey), 2_000);

    if (!response.ok) {
      const failureKind = statusFailureKind(response.status);
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: exaErrorFromBody(raw, response.status, apiKey),
        hint: hintForStatus(response.status, "Exa"),
        failureKind,
      };
    }

    const payload = safeJsonParse(raw);
    if (!isPlainObject(payload) || !Array.isArray(payload.results)) {
      const error =
        payload === null
          ? "Exa search endpoint returned invalid JSON"
          : "Exa search endpoint returned an unexpected payload";
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error,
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
      hint: "Could not reach the Exa search endpoint.",
      failureKind: failureKindFromError(error),
    };
  }
}

async function probeTeam(
  provider: ProviderRecord,
  config: ExaConfig,
  settings: Settings,
): Promise<ProbeResult> {
  const started = Date.now();
  const apiKey = provider.apiKey;
  const url = `${provider.baseUrl}${pathOf(config.teamPath, DEFAULT_TEAM_PATH)}`;
  try {
    const response = await timedFetch(
      url,
      { method: "GET", headers: authHeaders(apiKey) },
      settings.routing.probeTimeoutMs,
    );
    const raw = await response.text();

    if (response.status === 403 || response.status === 404) {
      return probeSearch(provider, config, settings);
    }

    const body = truncate(redactBody(raw, apiKey), 2_000);
    if (!response.ok) {
      const failureKind = statusFailureKind(response.status);
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error: exaErrorFromBody(raw, response.status, apiKey),
        hint: hintForStatus(response.status, "Exa"),
        failureKind,
      };
    }

    const payload = safeJsonParse(raw);
    if (!isPlainObject(payload)) {
      const error =
        payload === null
          ? "Exa team endpoint returned invalid JSON"
          : "Exa team endpoint returned an unexpected payload";
      return {
        ok: false,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        body,
        error,
        hint: "Expected a JSON object from the team info endpoint.",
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
      hint: "Could not reach the Exa team endpoint.",
      failureKind: failureKindFromError(error),
    };
  }
}

export const exaAdapter: ProviderAdapter = {
  metadata: {
    type: "exa",
    label: "Exa",
    shortLabel: "Exa",
    description:
      "Exa search API for neural web search with page text, highlights, and per-search cost reporting.",
    defaultBaseUrl: "https://api.exa.ai",
    docsUrl: "https://exa.ai/docs/reference/search",
    auth: {
      required: true,
      label: "Exa API key",
      placeholder: "exa_sk_...",
      hint: "Sent as the x-api-key header to api.exa.ai.",
    },
    capabilities: ["search"],
    notes: [
      "Searches are billed by Exa. Response costDollars.total is recorded as costUsd when present.",
      "The default health probe uses the team info endpoint and falls back to a one-result lite search if the team endpoint is unavailable.",
      'Set probeMode to "search" to always probe with a one-result lite search, which consumes one search.',
    ],
  },

  supports(_provider, operation): boolean {
    return operation === "search";
  },

  validate(input: ProviderInput): string[] {
    const issues: string[] = [];
    if (!isHttpUrl(input.baseUrl)) issues.push("Base URL must be a valid http(s) URL");
    const config = (input.config ?? {}) as ExaConfig;
    if (
      config.searchPath !== undefined &&
      (typeof config.searchPath !== "string" || !config.searchPath.startsWith("/"))
    ) {
      issues.push("Search path must start with /");
    }
    if (
      config.teamPath !== undefined &&
      (typeof config.teamPath !== "string" || !config.teamPath.startsWith("/"))
    ) {
      issues.push("Team path must start with /");
    }
    if (
      config.probeMode !== undefined &&
      config.probeMode !== "team" &&
      config.probeMode !== "search"
    ) {
      issues.push('Probe mode must be "team" or "search"');
    }
    if (config.type !== undefined && !asString(config.type)) {
      issues.push("Type must be a non-empty string");
    }
    if (config.category !== undefined && !asString(config.category)) {
      issues.push("Category must be a non-empty string");
    }
    if (config.includeDomains !== undefined && !isStringArray(config.includeDomains)) {
      issues.push("Include domains must be an array of strings");
    }
    if (config.excludeDomains !== undefined && !isStringArray(config.excludeDomains)) {
      issues.push("Exclude domains must be an array of strings");
    }
    if (config.contents !== undefined && !isPlainObject(config.contents)) {
      issues.push("Contents must be an object");
    }
    return issues;
  },

  async execute(provider, request, body, operation, settings): Promise<AdapterExecution> {
    if (operation !== "search") {
      return {
        ok: false,
        response: jsonResponse({ success: false, error: "Exa supports search only" }, 501),
        failureKind: "unsupported",
        error: "Exa supports search only",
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
        const error = exaErrorFromBody(text, response.status, provider.apiKey);
        return upstreamFailure(
          sanitizedUpstreamResponse(response, text, provider.apiKey),
          statusFailureKind(response.status),
          error,
        );
      }

      const text = await response.text();
      const record = safeJsonParse(text);
      if (record === null) {
        const error = "Exa returned invalid JSON";
        return {
          ok: false,
          response: jsonResponse({ success: false, error }, 502),
          failureKind: "invalid_response",
          error,
        };
      }
      if (!isPlainObject(record) || !Array.isArray(record.results)) {
        const error = "Exa returned an unexpected payload";
        return {
          ok: false,
          response: jsonResponse({ success: false, error }, 502),
          failureKind: "invalid_response",
          error,
        };
      }

      const costUsd = costFromPayload(record);
      const creditsUsed = extractCreditsUsed(record);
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
        ...(costUsd !== null ? { costUsd } : {}),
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
    return probeTeam(provider, config, settings);
  },
};
