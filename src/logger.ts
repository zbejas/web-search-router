import type { Database } from "bun:sqlite";
import type {
  AnalyticsBucket,
  AnalyticsByKey,
  AnalyticsByKeyOperation,
  AnalyticsByKeyProvider,
  AnalyticsByOperation,
  AnalyticsByProvider,
  AnalyticsByUser,
  AnalyticsQuery,
  AnalyticsResponse,
  AnalyticsSeriesBucket,
  LogEntry,
  LogStats,
  RequestLogInput,
  RouteAttempt,
} from "./types";
import type { SettingsService } from "./settings";
import {
  redactHeaders,
  redactJson,
  safeJsonParse,
  truncate,
} from "./utils";

interface LogRow {
  id: number;
  timestamp: string;
  request_id: string | null;
  request_method: string;
  request_path: string;
  request_query: string | null;
  request_headers: string | null;
  request_body: string | null;
  operation: string | null;
  endpoint_id: string | null;
  endpoint_url: string | null;
  provider_id: string | null;
  provider_type: string | null;
  attempts: string | null;
  response_status: number | null;
  response_headers: string | null;
  response_body: string | null;
  duration_ms: number | null;
  error: string | null;
  error_kind: string | null;
  key_id: string | null;
  client_ip: string | null;
  credits_used: number | null;
  cost_usd: number | null;
  key_name: string | null;
  key_prefix: string | null;
  key_username: string | null;
}

export class AnalyticsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnalyticsValidationError";
  }
}

export interface LogQuery {
  from?: string;
  to?: string;
  provider_id?: string;
  key_id?: string;
  status?: number | null;
  operation?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

function rowToEntry(row: LogRow): LogEntry {
  const attempts = safeJsonParse<RouteAttempt[]>(row.attempts) ?? [];
  return {
    id: row.id,
    timestamp: row.timestamp,
    requestId: row.request_id ?? "",
    method: row.request_method,
    path: row.request_path,
    query: row.request_query ?? "",
    requestHeaders: safeJsonParse<Record<string, string>>(row.request_headers) ?? {},
    requestBody: row.request_body,
    operation: (row.operation ?? "proxy") as LogEntry["operation"],
    providerId: row.provider_id ?? row.endpoint_id,
    providerType: (row.provider_type ?? null) as LogEntry["providerType"],
    attempts,
    responseStatus: row.response_status,
    responseHeaders: safeJsonParse<Record<string, string>>(row.response_headers) ?? {},
    responseBody: row.response_body,
    durationMs: row.duration_ms ?? 0,
    error: row.error,
    errorKind: (row.error_kind ?? null) as LogEntry["errorKind"],
    keyId: row.key_id,
    clientIp: row.client_ip,
    creditsUsed: row.credits_used ?? null,
    costUsd: row.cost_usd ?? null,
    keyName: row.key_name ?? null,
    keyPrefix: row.key_prefix ?? null,
    keyUsername: row.key_username ?? null,
  };
}

function sqliteTimestamp(date = new Date()): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

function parseDbTimestamp(text: string): number {
  const normalized = text.includes("T") ? text : `${text.replace(" ", "T")}Z`;
  return new Date(normalized).getTime();
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_ANALYTICS_BUCKETS = 400;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SQLITE_UTC_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/;
const ISO_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?([Zz]|[+-]\d{2}:?\d{2})?$/;

function toSqliteUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

function utcDateMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | null {
  if (
    year < 1 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }
  return date.getTime();
}

function parseAnalyticsDateBound(
  raw: string,
  bound: "from" | "to",
): { ms: number; sqlite: string } | null {
  const text = raw.trim();
  const dateOnly = text.match(DATE_ONLY_RE);
  if (dateOnly) {
    const ms = utcDateMs(
      Number(dateOnly[1]),
      Number(dateOnly[2]),
      Number(dateOnly[3]),
      bound === "from" ? 0 : 23,
      bound === "from" ? 0 : 59,
      bound === "from" ? 0 : 59,
    );
    return ms === null ? null : { ms, sqlite: toSqliteUtc(ms) };
  }

  const sqlite = text.match(SQLITE_UTC_RE);
  if (sqlite) {
    const ms = utcDateMs(
      Number(sqlite[1]),
      Number(sqlite[2]),
      Number(sqlite[3]),
      Number(sqlite[4]),
      Number(sqlite[5]),
      Number(sqlite[6]),
    );
    return ms === null ? null : { ms, sqlite: toSqliteUtc(ms) };
  }

  const iso = text.match(ISO_UTC_RE);
  if (iso) {
    const localMs = utcDateMs(
      Number(iso[1]),
      Number(iso[2]),
      Number(iso[3]),
      Number(iso[4]),
      Number(iso[5]),
      Number(iso[6]),
    );
    if (localMs === null) return null;
    const zone = iso[7];
    let offsetMinutes = 0;
    if (zone && zone.toUpperCase() !== "Z") {
      const sign = zone.startsWith("+") ? 1 : -1;
      const digits = zone.slice(1).replace(":", "");
      const hours = Number(digits.slice(0, 2));
      const minutes = Number(digits.slice(2, 4));
      if (hours > 23 || minutes > 59) return null;
      offsetMinutes = sign * (hours * 60 + minutes);
    }
    const ms = localMs - offsetMinutes * 60_000;
    return { ms, sqlite: toSqliteUtc(ms) };
  }

  return null;
}

function resolveAnalyticsRange(filters: AnalyticsQuery): {
  fromMs: number;
  toMs: number;
  from: string;
  to: string;
  bucket: AnalyticsBucket;
} {
  const nowMs = Math.floor(Date.now() / 1000) * 1000;
  const fromRaw = filters.from?.trim();
  const toRaw = filters.to?.trim();
  const defaultFromMs = nowMs - 7 * DAY_MS;
  const fromParsed = fromRaw
    ? parseAnalyticsDateBound(fromRaw, "from")
    : { ms: defaultFromMs, sqlite: toSqliteUtc(defaultFromMs) };
  const toParsed = toRaw
    ? parseAnalyticsDateBound(toRaw, "to")
    : { ms: nowMs, sqlite: toSqliteUtc(nowMs) };
  if (!fromParsed || !toParsed || fromParsed.ms > toParsed.ms) {
    throw new AnalyticsValidationError("Invalid date range");
  }

  const rawBucket = filters.bucket?.trim();
  let bucket: AnalyticsBucket;
  if (rawBucket) {
    if (rawBucket !== "hour" && rawBucket !== "day") {
      throw new AnalyticsValidationError("Invalid bucket");
    }
    bucket = rawBucket;
  } else {
    bucket = toParsed.ms - fromParsed.ms <= 48 * HOUR_MS ? "hour" : "day";
  }

  const bucketMs = bucket === "hour" ? HOUR_MS : DAY_MS;
  const bucketCount =
    Math.floor(toParsed.ms / bucketMs) - Math.floor(fromParsed.ms / bucketMs) + 1;
  if (bucketCount > MAX_ANALYTICS_BUCKETS) {
    throw new AnalyticsValidationError(
      "Too many buckets requested; use a larger bucket or narrower range",
    );
  }

  return {
    fromMs: fromParsed.ms,
    toMs: toParsed.ms,
    from: fromParsed.sqlite,
    to: toParsed.sqlite,
    bucket,
  };
}

function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * fraction)));
  return sorted[index] ?? 0;
}

export class Logger {
  constructor(
    private readonly db: Database,
    private readonly settings: SettingsService,
  ) {}

  log(input: RequestLogInput): number {
    const settings = this.settings.get().logging;
    const requestHeaders = JSON.stringify(redactHeaders(input.requestHeaders));
    const responseHeaders = JSON.stringify(redactHeaders(input.responseHeaders));
    const requestBody = settings.logBodies
      ? this.safeBody(input.requestBody, settings.maxBodyChars)
      : null;
    const responseBody = settings.logBodies
      ? this.safeBody(input.responseBody, settings.maxBodyChars)
      : null;

    const result = this.db
      .prepare(
        `INSERT INTO proxy_logs (
          timestamp, request_id, request_method, request_path, request_query,
          request_headers, request_body, operation, endpoint_id, endpoint_url,
          provider_id, provider_type, attempts, response_status, response_headers,
          response_body, duration_ms, error, error_kind, key_id, client_ip,
          credits_used, cost_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sqliteTimestamp(),
        input.requestId,
        input.method,
        input.path,
        input.query,
        requestHeaders,
        requestBody,
        input.operation,
        input.providerId,
        null,
        input.providerId,
        input.providerType,
        JSON.stringify(input.attempts),
        input.responseStatus,
        responseHeaders,
        responseBody,
        input.durationMs,
        input.error,
        input.errorKind,
        input.keyId,
        input.clientIp,
        input.creditsUsed,
        input.costUsd,
      );
    return Number(result.lastInsertRowid);
  }

  private safeBody(text: string | null, maxChars: number): string | null {
    if (!text) return null;
    const parsed = safeJsonParse(text);
    if (parsed !== null) {
      return truncate(JSON.stringify(redactJson(parsed)), maxChars);
    }
    return truncate(text, maxChars);
  }

  query(filters: LogQuery): { rows: LogEntry[]; total: number } {
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (filters.from) {
      conditions.push("l.timestamp >= ?");
      params.push(filters.from);
    }
    if (filters.to) {
      conditions.push("l.timestamp <= ?");
      params.push(filters.to);
    }
    if (filters.provider_id) {
      conditions.push("(l.provider_id = ? OR l.endpoint_id = ?)");
      params.push(filters.provider_id, filters.provider_id);
    }
    if (filters.key_id) {
      conditions.push("l.key_id = ?");
      params.push(filters.key_id);
    }
    if (filters.operation) {
      conditions.push("l.operation = ?");
      params.push(filters.operation);
    }
    if (filters.search) {
      conditions.push(
        "(l.request_path LIKE ? OR l.request_body LIKE ? OR l.response_body LIKE ? OR l.error LIKE ?)",
      );
      const term = `%${filters.search}%`;
      params.push(term, term, term, term);
    }
    if (filters.status !== undefined) {
      if (filters.status === null) {
        conditions.push(
          "(l.response_status IS NULL OR l.response_status >= 400 OR l.error IS NOT NULL)",
        );
      } else {
        conditions.push("l.response_status = ?");
        params.push(filters.status);
      }
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const total = (
      this.db.prepare(`SELECT COUNT(*) as c FROM proxy_logs l ${where}`).get(...params) as {
        c: number;
      }
    ).c;
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 500);
    const offset = Math.max(filters.offset ?? 0, 0);
    const rows = this.db
      .prepare(
        `SELECT l.*, k.name AS key_name, k.key_prefix AS key_prefix, u.username AS key_username
         FROM proxy_logs l
         LEFT JOIN api_keys k ON k.id = l.key_id
         LEFT JOIN users u ON u.id = k.user_id
         ${where}
         ORDER BY l.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as LogRow[];

    return { rows: rows.map(rowToEntry), total };
  }

  stats(): LogStats {
    const window = `-${this.settings.get().logging.retentionDays} days`;
    const summary = this.db
      .prepare(
        `SELECT COUNT(*) as total,
                SUM(CASE WHEN response_status >= 200 AND response_status < 300 THEN 1 ELSE 0 END) as success,
                SUM(CASE WHEN response_status >= 400 OR error IS NOT NULL THEN 1 ELSE 0 END) as errors,
                AVG(duration_ms) as avg_duration
         FROM proxy_logs WHERE timestamp >= datetime('now', ?)`,
      )
      .get(window) as {
      total: number;
      success: number | null;
      errors: number | null;
      avg_duration: number | null;
    };

    const durations = (
      this.db
        .prepare(
          `SELECT duration_ms FROM proxy_logs
           WHERE timestamp >= datetime('now', ?) AND duration_ms IS NOT NULL
           ORDER BY duration_ms`,
        )
        .all(window) as { duration_ms: number }[]
    ).map((row) => row.duration_ms);
    const sorted = durations.sort((a, b) => a - b);

    const perProvider = this.db
      .prepare(
        `SELECT COALESCE(provider_id, endpoint_id) as provider_id,
                COUNT(*) as count,
                SUM(CASE WHEN response_status >= 200 AND response_status < 300 THEN 1 ELSE 0 END) as success,
                AVG(duration_ms) as avg_latency
         FROM proxy_logs
         WHERE timestamp >= datetime('now', ?) AND COALESCE(provider_id, endpoint_id) IS NOT NULL
         GROUP BY COALESCE(provider_id, endpoint_id)`,
      )
      .all(window) as {
      provider_id: string;
      count: number;
      success: number;
      avg_latency: number | null;
    }[];

    return {
      total: summary.total,
      successCount: summary.success ?? 0,
      errorCount: summary.errors ?? 0,
      avgDurationMs: Math.round(summary.avg_duration ?? 0),
      p50: percentile(sorted, 0.5),
      p95: percentile(sorted, 0.95),
      perProvider: perProvider.map((row) => ({
        providerId: row.provider_id,
        count: row.count,
        successRate: row.count > 0 ? row.success / row.count : 0,
        avgLatencyMs: Math.round(row.avg_latency ?? 0),
      })),
    };
  }

  timeseries(minutes = 60, bucketMinutes = 5): { buckets: { time: string; requests: number; errors: number; p50: number; p95: number }[] } {
    const window = `-${Math.min(Math.max(minutes, 1), 1_440)} minutes`;
    const bucket = Math.min(Math.max(bucketMinutes, 1), 60);
    const rows = this.db
      .prepare(
        `SELECT timestamp, duration_ms,
                CASE WHEN response_status >= 400 OR error IS NOT NULL THEN 1 ELSE 0 END as is_error
         FROM proxy_logs WHERE timestamp >= datetime('now', ?) ORDER BY timestamp`,
      )
      .all(window) as { timestamp: string; duration_ms: number | null; is_error: number }[];

    const bucketMs = bucket * 60_000;
    const groups = new Map<number, { durations: number[]; errors: number }>();
    for (const row of rows) {
      const timestamp = parseDbTimestamp(row.timestamp);
      if (!Number.isFinite(timestamp)) continue;
      const key = Math.floor(timestamp / bucketMs) * bucketMs;
      const group = groups.get(key) ?? { durations: [], errors: 0 };
      if (row.duration_ms !== null) group.durations.push(row.duration_ms);
      if (row.is_error) group.errors++;
      groups.set(key, group);
    }

    const now = Date.now();
    const end = Math.floor(now / bucketMs) * bucketMs;
    const buckets: { time: string; requests: number; errors: number; p50: number; p95: number }[] = [];
    for (let key = end - bucketMs * (Math.ceil(minutes / bucket) - 1); key <= end; key += bucketMs) {
      const group = groups.get(key) ?? { durations: [], errors: 0 };
      const sorted = group.durations.sort((a, b) => a - b);
      buckets.push({
        time: new Date(key).toISOString(),
        requests: sorted.length,
        errors: group.errors,
        p50: percentile(sorted, 0.5),
        p95: percentile(sorted, 0.95),
      });
    }
    return { buckets };
  }

  dailyTimeseries(days = 30): { buckets: { date: string; requests: number; errors: number; p50: number; p95: number }[] } {
    const window = `-${Math.min(Math.max(days, 1), 365)} days`;
    const rows = this.db
      .prepare(
        `SELECT strftime('%Y-%m-%d', timestamp) as date, duration_ms,
                CASE WHEN response_status >= 400 OR error IS NOT NULL THEN 1 ELSE 0 END as is_error
         FROM proxy_logs WHERE timestamp >= datetime('now', ?) ORDER BY date`,
      )
      .all(window) as { date: string; duration_ms: number | null; is_error: number }[];

    const groups = new Map<string, { durations: number[]; errors: number }>();
    for (const row of rows) {
      const group = groups.get(row.date) ?? { durations: [], errors: 0 };
      if (row.duration_ms !== null) group.durations.push(row.duration_ms);
      if (row.is_error) group.errors++;
      groups.set(row.date, group);
    }

    return {
      buckets: [...groups.entries()].map(([date, group]) => {
        const sorted = group.durations.sort((a, b) => a - b);
        return {
          date,
          requests: sorted.length,
          errors: group.errors,
          p50: percentile(sorted, 0.5),
          p95: percentile(sorted, 0.95),
        };
      }),
    };
  }

  weeklyTimeseries(weeks = 12): { buckets: { week: string; requests: number; errors: number; p50: number; p95: number }[] } {
    const window = `-${Math.min(Math.max(weeks, 1), 52) * 7} days`;
    const rows = this.db
      .prepare(
        `SELECT strftime('%Y-%W', timestamp) as week, duration_ms,
                CASE WHEN response_status >= 400 OR error IS NOT NULL THEN 1 ELSE 0 END as is_error
         FROM proxy_logs WHERE timestamp >= datetime('now', ?) ORDER BY week`,
      )
      .all(window) as { week: string; duration_ms: number | null; is_error: number }[];

    const groups = new Map<string, { durations: number[]; errors: number }>();
    for (const row of rows) {
      const group = groups.get(row.week) ?? { durations: [], errors: 0 };
      if (row.duration_ms !== null) group.durations.push(row.duration_ms);
      if (row.is_error) group.errors++;
      groups.set(row.week, group);
    }

    return {
      buckets: [...groups.entries()].map(([week, group]) => {
        const sorted = group.durations.sort((a, b) => a - b);
        return {
          week,
          requests: sorted.length,
          errors: group.errors,
          p50: percentile(sorted, 0.5),
          p95: percentile(sorted, 0.95),
        };
      }),
    };
  }

  sourceTotals(): { sources: { providerId: string; total: number }[] } {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(provider_id, endpoint_id) as provider_id, COUNT(*) as total
         FROM proxy_logs WHERE COALESCE(provider_id, endpoint_id) IS NOT NULL
         GROUP BY COALESCE(provider_id, endpoint_id) ORDER BY total DESC`,
      )
      .all() as { provider_id: string; total: number }[];
    return { sources: rows.map((row) => ({ providerId: row.provider_id, total: row.total })) };
  }

  analytics(filters: AnalyticsQuery): AnalyticsResponse {
    const range = resolveAnalyticsRange(filters);
    const conditions = ["l.timestamp >= ?", "l.timestamp <= ?"];
    const params: (string | number)[] = [range.from, range.to];
    if (filters.key_id) {
      conditions.push("l.key_id = ?");
      params.push(filters.key_id);
    }
    if (filters.user_id) {
      conditions.push("k.user_id = ?");
      params.push(filters.user_id);
    }
    if (filters.provider_id) {
      conditions.push("COALESCE(l.provider_id, l.endpoint_id) = ?");
      params.push(filters.provider_id);
    }
    if (filters.operation) {
      conditions.push("COALESCE(l.operation, 'proxy') = ?");
      params.push(filters.operation);
    }
    const where = `WHERE ${conditions.join(" AND ")}`;
    const fromSql = `FROM proxy_logs l
      LEFT JOIN api_keys k ON k.id = l.key_id
      LEFT JOIN users u ON u.id = k.user_id`;

    const successExpr =
      "SUM(CASE WHEN l.response_status >= 200 AND l.response_status < 300 THEN 1 ELSE 0 END)";
    const errorExpr =
      "SUM(CASE WHEN l.response_status >= 400 OR l.error IS NOT NULL THEN 1 ELSE 0 END)";
    const creditsExpr = "COALESCE(SUM(l.credits_used), 0)";
    const costExpr = "COALESCE(SUM(l.cost_usd), 0)";

    const byKey = (
      this.db
        .prepare(
          `SELECT l.key_id as key_id, k.name as key_name, k.key_prefix as key_prefix,
                  k.user_id as user_id, u.username as username,
                  COUNT(*) as requests, ${successExpr} as success_count,
                  ${errorExpr} as error_count, ${creditsExpr} as credits,
                  ${costExpr} as cost_usd, MAX(l.timestamp) as last_request_at
           ${fromSql} ${where}
           GROUP BY l.key_id, k.name, k.key_prefix, k.user_id, u.username`,
        )
        .all(...params) as {
        key_id: string | null;
        key_name: string | null;
        key_prefix: string | null;
        user_id: string | null;
        username: string | null;
        requests: number;
        success_count: number | null;
        error_count: number | null;
        credits: number;
        cost_usd: number;
        last_request_at: string | null;
      }[]
    ).map(
      (row): AnalyticsByKey => ({
        keyId: row.key_id,
        keyName: row.key_name,
        keyPrefix: row.key_prefix,
        userId: row.user_id,
        username: row.username,
        requests: Number(row.requests),
        successCount: Number(row.success_count ?? 0),
        errorCount: Number(row.error_count ?? 0),
        credits: Number(row.credits ?? 0),
        costUsd: Number(row.cost_usd ?? 0),
        lastRequestAt: row.last_request_at,
      }),
    );
    byKey.sort(
      (a, b) =>
        b.credits - a.credits ||
        b.requests - a.requests ||
        (a.keyName ?? a.keyId ?? "").localeCompare(b.keyName ?? b.keyId ?? ""),
    );

    const byUser = (
      this.db
        .prepare(
          `SELECT k.user_id as user_id, u.username as username,
                  COUNT(*) as requests, ${successExpr} as success_count,
                  ${errorExpr} as error_count, ${creditsExpr} as credits,
                  ${costExpr} as cost_usd, COUNT(DISTINCT l.key_id) as key_count
           ${fromSql} ${where}
           GROUP BY k.user_id, u.username`,
        )
        .all(...params) as {
        user_id: string | null;
        username: string | null;
        requests: number;
        success_count: number | null;
        error_count: number | null;
        credits: number;
        cost_usd: number;
        key_count: number;
      }[]
    ).map(
      (row): AnalyticsByUser => ({
        userId: row.user_id,
        username: row.username,
        requests: Number(row.requests),
        successCount: Number(row.success_count ?? 0),
        errorCount: Number(row.error_count ?? 0),
        credits: Number(row.credits ?? 0),
        costUsd: Number(row.cost_usd ?? 0),
        keyCount: Number(row.key_count ?? 0),
      }),
    );
    byUser.sort(
      (a, b) =>
        b.credits - a.credits ||
        b.requests - a.requests ||
        (a.username ?? a.userId ?? "").localeCompare(b.username ?? b.userId ?? ""),
    );

    const byOperation = (
      this.db
        .prepare(
          `SELECT COALESCE(l.operation, 'proxy') as operation,
                  COUNT(*) as requests, ${successExpr} as success_count,
                  ${errorExpr} as error_count, ${creditsExpr} as credits,
                  ${costExpr} as cost_usd
           ${fromSql} ${where}
           GROUP BY COALESCE(l.operation, 'proxy')`,
        )
        .all(...params) as {
        operation: string;
        requests: number;
        success_count: number | null;
        error_count: number | null;
        credits: number;
        cost_usd: number;
      }[]
    ).map(
      (row): AnalyticsByOperation => ({
        operation: row.operation,
        requests: Number(row.requests),
        successCount: Number(row.success_count ?? 0),
        errorCount: Number(row.error_count ?? 0),
        credits: Number(row.credits ?? 0),
        costUsd: Number(row.cost_usd ?? 0),
      }),
    );
    byOperation.sort(
      (a, b) =>
        b.credits - a.credits ||
        b.requests - a.requests ||
        a.operation.localeCompare(b.operation),
    );

    const byProvider = (
      this.db
        .prepare(
          `SELECT COALESCE(l.provider_id, l.endpoint_id) as provider_id,
                  l.provider_type as provider_type,
                  COUNT(*) as requests, ${successExpr} as success_count,
                  ${errorExpr} as error_count, ${creditsExpr} as credits,
                  ${costExpr} as cost_usd
           ${fromSql} ${where}
           GROUP BY COALESCE(l.provider_id, l.endpoint_id), l.provider_type`,
        )
        .all(...params) as {
        provider_id: string | null;
        provider_type: string | null;
        requests: number;
        success_count: number | null;
        error_count: number | null;
        credits: number;
        cost_usd: number;
      }[]
    ).map(
      (row): AnalyticsByProvider => ({
        providerId: row.provider_id,
        providerType: row.provider_type,
        requests: Number(row.requests),
        successCount: Number(row.success_count ?? 0),
        errorCount: Number(row.error_count ?? 0),
        credits: Number(row.credits ?? 0),
        costUsd: Number(row.cost_usd ?? 0),
      }),
    );
    byProvider.sort(
      (a, b) =>
        b.credits - a.credits ||
        b.requests - a.requests ||
        (a.providerId ?? "").localeCompare(b.providerId ?? ""),
    );

    const byKeyOperation = (
      this.db
        .prepare(
          `SELECT l.key_id as key_id, COALESCE(l.operation, 'proxy') as operation,
                  COUNT(*) as requests, ${creditsExpr} as credits,
                  ${costExpr} as cost_usd
           ${fromSql} ${where}
           GROUP BY l.key_id, COALESCE(l.operation, 'proxy')`,
        )
        .all(...params) as {
        key_id: string | null;
        operation: string;
        requests: number;
        credits: number;
        cost_usd: number;
      }[]
    ).map(
      (row): AnalyticsByKeyOperation => ({
        keyId: row.key_id,
        operation: row.operation,
        requests: Number(row.requests),
        credits: Number(row.credits ?? 0),
        costUsd: Number(row.cost_usd ?? 0),
      }),
    );
    byKeyOperation.sort(
      (a, b) =>
        b.credits - a.credits ||
        b.requests - a.requests ||
        (a.keyId ?? "").localeCompare(b.keyId ?? "") ||
        a.operation.localeCompare(b.operation),
    );

    const byKeyProvider = (
      this.db
        .prepare(
          `SELECT l.key_id as key_id, COALESCE(l.provider_id, l.endpoint_id) as provider_id,
                  l.provider_type as provider_type,
                  COUNT(*) as requests, ${creditsExpr} as credits,
                  ${costExpr} as cost_usd
           ${fromSql} ${where}
           GROUP BY l.key_id, COALESCE(l.provider_id, l.endpoint_id), l.provider_type`,
        )
        .all(...params) as {
        key_id: string | null;
        provider_id: string | null;
        provider_type: string | null;
        requests: number;
        credits: number;
        cost_usd: number;
      }[]
    ).map(
      (row): AnalyticsByKeyProvider => ({
        keyId: row.key_id,
        providerId: row.provider_id,
        providerType: row.provider_type,
        requests: Number(row.requests),
        credits: Number(row.credits ?? 0),
        costUsd: Number(row.cost_usd ?? 0),
      }),
    );
    byKeyProvider.sort(
      (a, b) =>
        b.credits - a.credits ||
        b.requests - a.requests ||
        (a.keyId ?? "").localeCompare(b.keyId ?? "") ||
        (a.providerId ?? "").localeCompare(b.providerId ?? ""),
    );

    const summary = {
      requests: byKey.reduce((total, row) => total + row.requests, 0),
      successCount: byKey.reduce((total, row) => total + row.successCount, 0),
      errorCount: byKey.reduce((total, row) => total + row.errorCount, 0),
      credits: byKey.reduce((total, row) => total + row.credits, 0),
      costUsd: byKey.reduce((total, row) => total + row.costUsd, 0),
      keyCount: new Set(byKey.map((row) => row.keyId).filter((id): id is string => id !== null))
        .size,
    };

    const bucketExpr =
      range.bucket === "hour"
        ? "strftime('%Y-%m-%d %H:00:00', l.timestamp)"
        : "strftime('%Y-%m-%d 00:00:00', l.timestamp)";
    const seriesRows = this.db
      .prepare(
        `SELECT ${bucketExpr} as bucket, l.key_id as key_id,
                COUNT(*) as requests, ${creditsExpr} as credits,
                ${costExpr} as cost_usd
         ${fromSql} ${where}
         GROUP BY ${bucketExpr}, l.key_id`,
      )
      .all(...params) as {
      bucket: string | null;
      key_id: string | null;
      requests: number;
      credits: number;
      cost_usd: number;
    }[];

    const bucketMs = range.bucket === "hour" ? HOUR_MS : DAY_MS;
    const startBucket = Math.floor(range.fromMs / bucketMs) * bucketMs;
    const endBucket = Math.floor(range.toMs / bucketMs) * bucketMs;
    const buckets: AnalyticsSeriesBucket[] = [];
    const byTime = new Map<string, AnalyticsSeriesBucket>();
    for (let time = startBucket; time <= endBucket; time += bucketMs) {
      const iso = new Date(time).toISOString();
      const bucket: AnalyticsSeriesBucket = {
        time: iso,
        requests: 0,
        credits: 0,
        costUsd: 0,
        keys: {},
      };
      buckets.push(bucket);
      byTime.set(iso, bucket);
    }
    for (const row of seriesRows) {
      if (!row.bucket) continue;
      const ms = parseDbTimestamp(row.bucket);
      if (!Number.isFinite(ms)) continue;
      const bucket = byTime.get(new Date(ms).toISOString());
      if (!bucket) continue;
      const requests = Number(row.requests ?? 0);
      const credits = Number(row.credits ?? 0);
      const costUsd = Number(row.cost_usd ?? 0);
      const mapKey = row.key_id ?? "__anonymous__";
      const keyEntry = bucket.keys[mapKey] ?? { requests: 0, credits: 0, costUsd: 0 };
      keyEntry.requests += requests;
      keyEntry.credits += credits;
      keyEntry.costUsd += costUsd;
      bucket.keys[mapKey] = keyEntry;
      bucket.requests += requests;
      bucket.credits += credits;
      bucket.costUsd += costUsd;
    }

    return {
      range: { from: range.from, to: range.to, bucket: range.bucket },
      summary,
      byKey,
      byUser,
      byOperation,
      byProvider,
      byKeyOperation,
      byKeyProvider,
      series: { bucket: range.bucket, buckets },
    };
  }

  cleanupOldLogs(): number {
    const days = this.settings.get().logging.retentionDays;
    const result = this.db
      .prepare("DELETE FROM proxy_logs WHERE timestamp < datetime('now', ?)")
      .run(`-${days} days`);
    return result.changes;
  }

  deleteAll(): void {
    this.db.exec("DELETE FROM proxy_logs");
  }
}
