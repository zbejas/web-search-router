import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  BarChart3,
  ChevronDown,
  ChevronUp,
  CircleDollarSign,
  Coins,
  KeyRound,
  ListChecks,
  RefreshCw,
  X,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { TooltipProps } from "recharts";
import { useAuth } from "../hooks/useAuth";
import type {
  AnalyticsByKey,
  AnalyticsBucket,
  AnalyticsResponse,
  AnalyticsSeriesBucket,
  Provider,
} from "../lib/api";
import { api } from "../lib/api";
import { formatDate, formatNumber, formatRelative, formatSpend } from "../lib/format";
import {
  Button,
  EmptyState,
  ErrorNotice,
  Input,
  LoadError,
  Panel,
  Select,
  Skeleton,
} from "../components/ui";

type Preset = "7D" | "30D" | "90D" | "custom";
type Metric = "credits" | "spend" | "requests";

const PRESETS: { id: Exclude<Preset, "custom">; days: number }[] = [
  { id: "7D", days: 7 },
  { id: "30D", days: 30 },
  { id: "90D", days: 90 },
];
const OPERATIONS = ["search", "scrape", "crawl", "map", "extract", "batch_scrape", "proxy"];
const SERIES_COLORS = [
  "var(--accent)",
  "var(--info)",
  "var(--ok)",
  "var(--warn)",
  "var(--bad)",
  "#a78bfa",
  "#2dd4bf",
  "#f472b6",
];
const ANONYMOUS_KEY = "__anonymous__";
const OTHER_KEY = "__other__";
const METRIC_LABELS: Record<Metric, string> = {
  credits: "Credits",
  spend: "Spend",
  requests: "Requests",
};

interface KeyOption {
  id: string;
  label: string;
  prefix: string | null;
}

interface ChartSeries {
  dataKey: string;
  label: string;
  color: string;
  total: number;
}

interface ChartRow {
  label: string;
  [key: string]: string | number;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function toLocalDateInput(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function presetDates(days: number): { from: string; to: string } {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1));
  return { from: toLocalDateInput(start), to: toLocalDateInput(today) };
}

function localDayToSqliteUtc(value: string, endOfDay: boolean): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = endOfDay
    ? new Date(year, month - 1, day, 23, 59, 59)
    : new Date(year, month - 1, day, 0, 0, 0);
  if (Number.isNaN(date.getTime())) return null;
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return date.toISOString().slice(0, 19).replace("T", " ");
}

function bucketLabel(time: string, bucket: AnalyticsBucket): string {
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return time;
  if (bucket === "hour") {
    return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}

function keyLabel(row: { keyId: string | null; keyName: string | null }): string {
  if (row.keyName) return row.keyName;
  if (row.keyId) return `Deleted key ${row.keyId.slice(0, 8)}`;
  return "Anonymous";
}

function ownerLabel(row: Pick<AnalyticsByKey, "userId" | "username">): string {
  if (row.username) return row.username;
  if (row.userId) return "deleted user";
  return "anonymous";
}

function metricField(metric: Metric): "credits" | "costUsd" | "requests" {
  return metric === "spend" ? "costUsd" : metric;
}

function formatMetric(value: number, metric: Metric): string {
  return metric === "spend" ? formatSpend(value) : formatNumber(value);
}

function keyIdentity(keyId: string | null): string {
  return keyId ?? ANONYMOUS_KEY;
}

function StatCard({
  label,
  value,
  detail,
  icon: Icon,
  tone = "dim",
}: {
  label: string;
  value: string;
  detail: string;
  icon: typeof Coins;
  tone?: "ok" | "warn" | "bad" | "dim";
}) {
  return (
    <div className="panel min-w-0 p-4">
      <div className="flex items-start justify-between gap-2">
        <span className="mono-label">{label}</span>
        <Icon
          size={14}
          className={
            tone === "ok"
              ? "status-ok"
              : tone === "warn"
                ? "status-warn"
                : tone === "bad"
                  ? "status-bad"
                  : "text-dim"
          }
        />
      </div>
      <p className="metric mt-3 truncate text-[26px] font-bold leading-none text-ink" title={value}>
        {value}
      </p>
      <p className="mt-2 break-words text-[10px] leading-relaxed text-dim">{detail}</p>
    </div>
  );
}

function UsageTooltip({
  active,
  payload,
  label,
  metric,
}: TooltipProps<number, string> & { metric: Metric }) {
  if (!active || !payload || payload.length === 0) return null;
  return (
    <div className="rounded-sm border border-line-strong bg-panel-raised px-3 py-2 text-[11px] text-ink shadow-lg">
      <p className="mb-1.5 font-mono text-[9px] uppercase tracking-[0.12em] text-dim">{label}</p>
      <div className="space-y-1">
        {payload.map((item) => (
          <div key={String(item.dataKey)} className="flex items-center justify-between gap-4">
            <span className="flex items-center gap-1.5 text-muted">
              <span
                className="h-2 w-2 shrink-0 rounded-sm"
                style={{ backgroundColor: item.color ?? "var(--dim)" }}
              />
              {item.name}
            </span>
            <span className="metric text-[10px] text-ink">
              {formatMetric(Number(item.value ?? 0), metric)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function KeyDetailTable({
  title,
  firstColumn,
  empty,
  rows,
}: {
  title: string;
  firstColumn: string;
  empty: string;
  rows: { key: string; label: ReactNode; requests: number; credits: number; costUsd: number }[];
}) {
  return (
    <div className="min-w-0">
      <p className="mono-label mb-1.5">{title}</p>
      {rows.length === 0 ? (
        <p className="text-[10px] text-dim">{empty}</p>
      ) : (
        <div className="overflow-x-auto rounded-sm border border-line">
          <table className="data-table min-w-[360px]">
            <thead>
              <tr>
                <th>{firstColumn}</th>
                <th className="text-right">Requests</th>
                <th className="text-right">Credits</th>
                <th className="text-right">Spend</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <td>{row.label}</td>
                  <td className="num text-right">{formatNumber(row.requests)}</td>
                  <td className="num text-right">{formatNumber(row.credits)}</td>
                  <td className="num text-right">{formatSpend(row.costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function AnalyticsPage() {
  const { state: authState } = useAuth();
  const initialRange = useMemo(() => presetDates(7), []);
  const [fromDate, setFromDate] = useState(initialRange.from);
  const [toDate, setToDate] = useState(initialRange.to);
  const [preset, setPreset] = useState<Preset>("7D");
  const [metric, setMetric] = useState<Metric>("credits");
  const [keyFilter, setKeyFilter] = useState("");
  const [operationFilter, setOperationFilter] = useState("");
  const [providerFilter, setProviderFilter] = useState("");
  const [report, setReport] = useState<AnalyticsResponse | null>(null);
  const [keyOptions, setKeyOptions] = useState<Map<string, KeyOption>>(() => new Map());
  const [providers, setProviders] = useState<Provider[]>([]);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const rangeError = useMemo(() => {
    if (!fromDate || !toDate) return "Choose both a from date and a to date.";
    if (!localDayToSqliteUtc(fromDate, false) || !localDayToSqliteUtc(toDate, true)) {
      return "Enter valid from and to dates.";
    }
    if (fromDate > toDate) return "From date must be on or before To date.";
    return null;
  }, [fromDate, toDate]);

  const requestParams = useMemo(() => {
    if (rangeError) return null;
    const from = localDayToSqliteUtc(fromDate, false);
    const to = localDayToSqliteUtc(toDate, true);
    if (!from || !to) return null;
    return {
      from,
      to,
      bucket: fromDate === toDate ? "hour" : "day",
      key_id: keyFilter || undefined,
      operation: operationFilter || undefined,
      provider_id: providerFilter || undefined,
    };
  }, [rangeError, fromDate, toDate, keyFilter, operationFilter, providerFilter]);

  useEffect(() => {
    api
      .providers()
      .then(setProviders)
      .catch(() => {});
  }, []);

  const load = useCallback(
    async (silent = false) => {
      if (!requestParams) return;
      const seq = ++requestSeq.current;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const nextReport = await api.analytics(requestParams);
        if (seq !== requestSeq.current) return;
        setReport(nextReport);
        setKeyOptions((current) => {
          let next: Map<string, KeyOption> | null = null;
          for (const row of nextReport.byKey) {
            if (!row.keyId) continue;
            const label = keyLabel(row);
            const prefix = row.keyPrefix ?? null;
            const existing = (next ?? current).get(row.keyId);
            if (!existing || existing.label !== label || existing.prefix !== prefix) {
              if (!next) next = new Map(current);
              next.set(row.keyId, { id: row.keyId, label, prefix });
            }
          }
          return next ?? current;
        });
        setError(null);
      } catch (err) {
        if (seq !== requestSeq.current) return;
        setError(err instanceof Error ? err.message : "Could not load analytics");
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [requestParams],
  );

  useEffect(() => {
    if (!requestParams) {
      requestSeq.current += 1;
      setLoading(false);
      return;
    }
    load();
  }, [requestParams, load]);

  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) loadRef.current(true);
    }, 15_000);
    return () => clearInterval(timer);
  }, []);

  const applyPreset = (nextPreset: Exclude<Preset, "custom">, days: number) => {
    const range = presetDates(days);
    setFromDate(range.from);
    setToDate(range.to);
    setPreset(nextPreset);
  };

  const keyOptionList = useMemo(
    () => [...keyOptions.values()].sort((a, b) => a.label.localeCompare(b.label)),
    [keyOptions],
  );

  const keyNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const option of keyOptions.values()) names.set(option.id, option.label);
    for (const row of report?.byKey ?? []) {
      if (row.keyId) names.set(row.keyId, keyLabel(row));
    }
    return names;
  }, [keyOptions, report?.byKey]);

  const topKey = useMemo(() => {
    const rows = report?.byKey ?? [];
    if (rows.length === 0) return null;
    return rows.reduce((best, row) => {
      if (row.credits > best.credits) return row;
      if (row.credits === best.credits && row.requests > best.requests) return row;
      return best;
    });
  }, [report?.byKey]);

  const chart = useMemo(() => {
    if (!report) return { series: [] as ChartSeries[], rows: [] as ChartRow[] };
    const field = metricField(metric);
    const buckets: AnalyticsSeriesBucket[] = report.series.buckets;
    const totals = new Map<string, number>();
    for (const bucket of buckets) {
      for (const [mapKey, entry] of Object.entries(bucket.keys)) {
        totals.set(mapKey, (totals.get(mapKey) ?? 0) + (entry[field] ?? 0));
      }
    }
    const labelFor = (mapKey: string): string => {
      if (mapKey === ANONYMOUS_KEY) return "Anonymous";
      return keyNames.get(mapKey) ?? `Deleted key ${mapKey.slice(0, 8)}`;
    };
    const anonymousPresent = totals.has(ANONYMOUS_KEY);
    const namedKeys = [...totals.keys()].filter((mapKey) => mapKey !== ANONYMOUS_KEY);
    namedKeys.sort(
      (a, b) =>
        (totals.get(b) ?? 0) - (totals.get(a) ?? 0) ||
        labelFor(a).localeCompare(labelFor(b)),
    );
    const topNamed = namedKeys.slice(0, 7);
    const remaining = namedKeys.slice(7);
    const series: ChartSeries[] = [];
    let colorIndex = 0;
    for (const mapKey of topNamed) {
      series.push({
        dataKey: `key:${mapKey}`,
        label: labelFor(mapKey),
        color: SERIES_COLORS[Math.min(colorIndex, SERIES_COLORS.length - 1)],
        total: totals.get(mapKey) ?? 0,
      });
      colorIndex += 1;
    }
    if (anonymousPresent) {
      series.push({
        dataKey: `key:${ANONYMOUS_KEY}`,
        label: "Anonymous",
        color: SERIES_COLORS[Math.min(colorIndex, SERIES_COLORS.length - 1)],
        total: totals.get(ANONYMOUS_KEY) ?? 0,
      });
      colorIndex += 1;
    }
    if (remaining.length > 0) {
      series.push({
        dataKey: OTHER_KEY,
        label: "Other keys",
        color: "var(--dim)",
        total: remaining.reduce((sum, mapKey) => sum + (totals.get(mapKey) ?? 0), 0),
      });
    }
    const rows = buckets.map((bucket) => {
      const row: ChartRow = { label: bucketLabel(bucket.time, report.series.bucket) };
      for (const item of series) {
        if (item.dataKey === OTHER_KEY) {
          row[item.dataKey] = remaining.reduce(
            (sum, mapKey) => sum + (bucket.keys[mapKey]?.[field] ?? 0),
            0,
          );
        } else {
          const mapKey = item.dataKey.slice(4);
          row[item.dataKey] = bucket.keys[mapKey]?.[field] ?? 0;
        }
      }
      return row;
    });
    return { series, rows };
  }, [report, metric, keyNames]);

  const toggleKey = (identity: string) => {
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (next.has(identity)) next.delete(identity);
      else next.add(identity);
      return next;
    });
  };

  const clearFilters = () => {
    setKeyFilter("");
    setOperationFilter("");
    setProviderFilter("");
  };

  const hasActiveFilters = Boolean(keyFilter || operationFilter || providerFilter);
  const authEnabled = authState?.enabled === true;
  const initialLoading = loading && !report;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <p className="mono-label mb-2">Usage ledger</p>
          <h2 className="text-[26px] font-extrabold tracking-[-0.03em] text-ink">Credit analytics</h2>
          <p className="mt-1.5 max-w-2xl text-xs leading-relaxed text-muted">
            Per-key credit and spend totals with the request split across users, operations, and
            providers.
          </p>
        </div>
      </div>

      <section className="panel p-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <span className="mono-label block">Range</span>
              <div className="flex gap-1" role="group" aria-label="Date range presets">
                {PRESETS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => applyPreset(option.id, option.days)}
                    aria-pressed={preset === option.id}
                    className={`rounded-sm border px-2.5 py-1.5 font-mono text-[10px] transition-colors ${
                      preset === option.id
                        ? "border-accent bg-accent-soft text-ink"
                        : "border-line text-muted hover:border-line-strong"
                    }`}
                  >
                    {option.id}
                  </button>
                ))}
              </div>
            </div>
            <label className="space-y-1">
              <span className="mono-label">From</span>
              <Input
                type="date"
                aria-label="From date"
                value={fromDate}
                onChange={(event) => {
                  setFromDate(event.target.value);
                  setPreset("custom");
                }}
                className="w-[150px] max-w-full"
              />
            </label>
            <label className="space-y-1">
              <span className="mono-label">To</span>
              <Input
                type="date"
                aria-label="To date"
                value={toDate}
                onChange={(event) => {
                  setToDate(event.target.value);
                  setPreset("custom");
                }}
                className="w-[150px] max-w-full"
              />
            </label>
          </div>
          <div className="ml-auto">
            <Button
              variant="secondary"
              onClick={() => load()}
              loading={loading}
              disabled={Boolean(rangeError)}
            >
              <RefreshCw size={13} /> Refresh
            </Button>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-3 border-t border-line pt-3">
          <label className="min-w-[150px] flex-1 space-y-1 sm:max-w-[220px]">
            <span className="mono-label">Key</span>
            <Select
              aria-label="Key filter"
              value={keyFilter}
              onChange={(event) => setKeyFilter(event.target.value)}
            >
              <option value="">All keys</option>
              {keyOptionList.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </Select>
          </label>
          <label className="min-w-[150px] flex-1 space-y-1 sm:max-w-[200px]">
            <span className="mono-label">Operation</span>
            <Select
              aria-label="Operation filter"
              value={operationFilter}
              onChange={(event) => setOperationFilter(event.target.value)}
            >
              <option value="">All operations</option>
              {OPERATIONS.map((operation) => (
                <option key={operation} value={operation}>
                  {operation}
                </option>
              ))}
            </Select>
          </label>
          <label className="min-w-[150px] flex-1 space-y-1 sm:max-w-[220px]">
            <span className="mono-label">Provider</span>
            <Select
              aria-label="Provider filter"
              value={providerFilter}
              onChange={(event) => setProviderFilter(event.target.value)}
            >
              <option value="">All providers</option>
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                </option>
              ))}
            </Select>
          </label>
          {hasActiveFilters ? (
            <Button variant="ghost" onClick={clearFilters}>
              <X size={12} /> Clear filters
            </Button>
          ) : null}
        </div>
      </section>

      {rangeError ? <ErrorNotice message={rangeError} /> : null}
      {error && !rangeError && report ? <ErrorNotice message={error} /> : null}

      {initialLoading ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, index) => (
              <Skeleton key={index} className="h-28 w-full" />
            ))}
          </div>
          <Skeleton className="h-80 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : !report && error && !rangeError ? (
        <LoadError message={error} onRetry={() => load()} />
      ) : !report ? null : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard
              label="Credits"
              value={formatNumber(report.summary.credits)}
              detail="Reported by provider responses"
              icon={Coins}
            />
            <StatCard
              label="Spend (USD)"
              value={formatSpend(report.summary.costUsd)}
              detail="Computed from provider rates"
              icon={CircleDollarSign}
            />
            <StatCard
              label="Requests"
              value={formatNumber(report.summary.requests)}
              detail={`${formatNumber(report.summary.successCount)} success, ${formatNumber(report.summary.errorCount)} errors`}
              icon={ListChecks}
            />
            <StatCard
              label="Top key"
              value={topKey ? keyLabel(topKey) : "-"}
              detail={
                topKey
                  ? `${formatNumber(topKey.credits)} credits · ${formatNumber(topKey.requests)} requests`
                  : "No requests in this range"
              }
              icon={KeyRound}
            />
          </div>

          <Panel
            eyebrow="Usage trend"
            title={`${METRIC_LABELS[metric]} over time`}
            action={
              <div className="flex gap-1" role="group" aria-label="Chart metric">
                {(["credits", "spend", "requests"] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    onClick={() => setMetric(option)}
                    aria-pressed={metric === option}
                    className={`rounded-sm px-2 py-1 font-mono text-[9px] tracking-wider transition-colors ${
                      metric === option ? "bg-accent text-bg" : "text-dim hover:text-ink"
                    }`}
                  >
                    {METRIC_LABELS[option]}
                  </button>
                ))}
              </div>
            }
          >
            {report.summary.requests === 0 ? (
              <EmptyState
                icon={<BarChart3 size={20} />}
                title="No usage in this window"
                description="Send a keyed request to /v2/search or /api/search, or widen the date range, to populate the usage trend."
              />
            ) : (
              <>
                <div className="h-[260px] w-full min-w-0">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={chart.rows} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
                      <CartesianGrid stroke="var(--line)" vertical={false} />
                      <XAxis
                        dataKey="label"
                        tick={{ fill: "var(--dim)", fontSize: 9 }}
                        axisLine={false}
                        tickLine={false}
                        minTickGap={24}
                      />
                      <YAxis
                        tick={{ fill: "var(--dim)", fontSize: 9 }}
                        axisLine={false}
                        tickLine={false}
                        allowDecimals={metric === "spend"}
                      />
                      <Tooltip
                        content={<UsageTooltip metric={metric} />}
                        cursor={{ fill: "var(--accent-soft)" }}
                      />
                      {chart.series.map((item) => (
                        <Bar
                          key={item.dataKey}
                          dataKey={item.dataKey}
                          name={item.label}
                          stackId="usage"
                          fill={item.color}
                          isAnimationActive={false}
                        />
                      ))}
                    </BarChart>
                  </ResponsiveContainer>
                </div>
                <div className="mt-3 grid grid-cols-1 gap-x-4 gap-y-2 border-t border-line pt-3 sm:grid-cols-2 xl:grid-cols-3">
                  {chart.series.map((item) => (
                    <div
                      key={item.dataKey}
                      className="flex min-w-0 items-center justify-between gap-3 text-[10px]"
                    >
                      <span className="flex min-w-0 items-center gap-1.5 text-muted">
                        <span
                          className="h-2 w-2 shrink-0 rounded-sm"
                          style={{ backgroundColor: item.color }}
                        />
                        <span className="truncate">{item.label}</span>
                      </span>
                      <span className="metric shrink-0 text-[10px] text-ink">
                        {formatMetric(item.total, metric)}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}
            <p className="mt-3 border-t border-line pt-3 text-[10px] leading-relaxed text-dim">
              Credits come from provider responses; requests that do not report a credit value count
              as 0 credits.
            </p>
          </Panel>

          <Panel eyebrow="Ledger" title="Usage by API key" bodyClassName="p-0">
            {report.byKey.length === 0 ? (
              <EmptyState
                icon={<KeyRound size={20} />}
                title="No key usage in this window"
                description="Send a keyed request to /v2/search or /api/search, or widen the date range, to see per-key credits and spend."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="data-table min-w-[820px]">
                  <thead>
                    <tr>
                      <th>Key</th>
                      <th>Owner</th>
                      <th className="text-right">Requests</th>
                      <th className="text-right">Credits</th>
                      <th className="text-right">Spend</th>
                      <th className="text-right">Errors</th>
                      <th>Last used</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {report.byKey.map((row) => {
                      const identity = keyIdentity(row.keyId);
                      const label = keyLabel(row);
                      const expanded = expandedKeys.has(identity);
                      const operations = report.byKeyOperation.filter(
                        (item) => keyIdentity(item.keyId) === identity,
                      );
                      const providerRows = report.byKeyProvider.filter(
                        (item) => keyIdentity(item.keyId) === identity,
                      );
                      return (
                        <Fragment key={identity}>
                          <tr className="cursor-pointer" onClick={() => toggleKey(identity)}>
                            <td>
                              <span className="block text-xs font-semibold text-ink">{label}</span>
                              {row.keyPrefix ? (
                                <span className="block font-mono text-[9px] text-dim">
                                  {row.keyPrefix}…
                                </span>
                              ) : null}
                            </td>
                            <td className="font-mono text-[10px] text-muted">{ownerLabel(row)}</td>
                            <td className="num text-right">{formatNumber(row.requests)}</td>
                            <td className="num text-right">{formatNumber(row.credits)}</td>
                            <td className="num text-right">{formatSpend(row.costUsd)}</td>
                            <td className="num text-right">{formatNumber(row.errorCount)}</td>
                            <td
                              className="whitespace-nowrap font-mono text-[10px] text-dim"
                              title={row.lastRequestAt ? formatDate(row.lastRequestAt) : undefined}
                            >
                              {row.lastRequestAt ? formatRelative(row.lastRequestAt) : "never"}
                            </td>
                            <td className="text-right">
                              <button
                                type="button"
                                className="btn btn-ghost btn-icon"
                                aria-expanded={expanded}
                                aria-label={`${expanded ? "Hide" : "Show"} breakdown for ${label}`}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  toggleKey(identity);
                                }}
                              >
                                {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                              </button>
                            </td>
                          </tr>
                          {expanded ? (
                            <tr>
                              <td colSpan={8} className="bg-bg/60 p-0">
                                <div className="grid grid-cols-1 gap-4 border-y border-line px-4 py-4 lg:grid-cols-2">
                                  <KeyDetailTable
                                    title="Operations"
                                    firstColumn="Operation"
                                    empty="No operation breakdown for this key."
                                    rows={operations.map((item) => ({
                                      key: item.operation,
                                      label: (
                                        <span className="font-mono text-[10px] text-ink">
                                          {item.operation}
                                        </span>
                                      ),
                                      requests: item.requests,
                                      credits: item.credits,
                                      costUsd: item.costUsd,
                                    }))}
                                  />
                                  <KeyDetailTable
                                    title="Providers"
                                    firstColumn="Provider"
                                    empty="No provider breakdown for this key."
                                    rows={providerRows.map((item, index) => ({
                                      key: `${item.providerId ?? "unknown"}-${item.providerType ?? "unknown"}-${index}`,
                                      label: (
                                        <span>
                                          <span className="block font-mono text-[10px] text-ink">
                                            {item.providerId ?? "unknown"}
                                          </span>
                                          {item.providerType ? (
                                            <span className="block font-mono text-[9px] text-dim">
                                              {item.providerType}
                                            </span>
                                          ) : null}
                                        </span>
                                      ),
                                      requests: item.requests,
                                      credits: item.credits,
                                      costUsd: item.costUsd,
                                    }))}
                                  />
                                </div>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
            {authEnabled ? (
              <Panel className="min-w-0" eyebrow="Accounts" title="Usage by user" bodyClassName="p-0">
                {report.byUser.length === 0 ? (
                  <EmptyState
                    title="No user usage in this window"
                    description="Send a keyed request or widen the date range to see usage per owner."
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="data-table min-w-[480px]">
                      <thead>
                        <tr>
                          <th>User</th>
                          <th className="text-right">Keys</th>
                          <th className="text-right">Requests</th>
                          <th className="text-right">Credits</th>
                          <th className="text-right">Spend</th>
                          <th className="text-right">Errors</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.byUser.map((row, index) => (
                          <tr key={row.userId ?? `anonymous-${index}`}>
                            <td className="text-xs font-semibold text-ink">
                              {row.username ?? (row.userId ? "Deleted user" : "Anonymous")}
                            </td>
                            <td className="num text-right">{formatNumber(row.keyCount)}</td>
                            <td className="num text-right">{formatNumber(row.requests)}</td>
                            <td className="num text-right">{formatNumber(row.credits)}</td>
                            <td className="num text-right">{formatSpend(row.costUsd)}</td>
                            <td className="num text-right">{formatNumber(row.errorCount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Panel>
            ) : null}

            <Panel className="min-w-0" eyebrow="Operations" title="Usage by operation" bodyClassName="p-0">
              {report.byOperation.length === 0 ? (
                <EmptyState
                  title="No operation usage in this window"
                  description="Send a keyed request or widen the date range to see usage by operation."
                />
              ) : (
                <div className="overflow-x-auto">
                  <table className="data-table min-w-[420px]">
                    <thead>
                      <tr>
                        <th>Operation</th>
                        <th className="text-right">Requests</th>
                        <th className="text-right">Credits</th>
                        <th className="text-right">Spend</th>
                        <th className="text-right">Errors</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.byOperation.map((row) => (
                        <tr key={row.operation}>
                          <td className="font-mono text-[10px] text-ink">{row.operation}</td>
                          <td className="num text-right">{formatNumber(row.requests)}</td>
                          <td className="num text-right">{formatNumber(row.credits)}</td>
                          <td className="num text-right">{formatSpend(row.costUsd)}</td>
                          <td className="num text-right">{formatNumber(row.errorCount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>

            <Panel className="min-w-0" eyebrow="Providers" title="Usage by provider" bodyClassName="p-0">
              {report.byProvider.length === 0 ? (
                <EmptyState
                  title="No provider usage in this window"
                  description="Send a keyed request or widen the date range to see usage by provider."
                />
              ) : (
                <div className="overflow-x-auto">
                  <table className="data-table min-w-[440px]">
                    <thead>
                      <tr>
                        <th>Provider</th>
                        <th className="text-right">Requests</th>
                        <th className="text-right">Credits</th>
                        <th className="text-right">Spend</th>
                        <th className="text-right">Errors</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.byProvider.map((row, index) => (
                        <tr key={`${row.providerId ?? "unknown"}-${row.providerType ?? "unknown"}-${index}`}>
                          <td>
                            <span className="block font-mono text-[10px] text-ink">
                              {row.providerId ?? "unknown"}
                            </span>
                            {row.providerType ? (
                              <span className="block font-mono text-[9px] text-dim">
                                {row.providerType}
                              </span>
                            ) : null}
                          </td>
                          <td className="num text-right">{formatNumber(row.requests)}</td>
                          <td className="num text-right">{formatNumber(row.credits)}</td>
                          <td className="num text-right">{formatSpend(row.costUsd)}</td>
                          <td className="num text-right">{formatNumber(row.errorCount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}
