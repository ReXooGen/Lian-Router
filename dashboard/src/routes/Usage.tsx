import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Activity,
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpFromLine,
  Check,
  Copy,
  Database,
  Eye,
  EyeOff,
  Radio,
  Search,
  X,
} from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Button } from "../components/ui/button";
import { Card, CardBody, CardHeader } from "../components/ui/card";

import { EmptyState, ErrorState, LoadingState } from "../components/ui/state";
import { Drawer } from "../components/ui/drawer";
import { ProviderIcon } from "../components/ProviderIcon";
import { Select } from "../components/ui/select";
import { Inline } from "../components/ui/inline";
import { Stack } from "../components/ui/stack";
import { useReducedMotion } from "../lib/use-reduced-motion";
import {
  useUsageBy,
  useUsageChart,
  useUsageRequestDetail,
  useUsageRequests,
  useUsageSummary,
} from "../lib/hooks/system";
import { providerDisplayName } from "../lib/provider-names";

import { useProviderAccounts } from "../lib/hooks/providers";
import { useApiKeys, useSharedKeys } from "../lib/hooks/api-keys";
import { useInFlight, useUsageLive } from "../lib/hooks/live";
import {
  nextUsageRequestFilter,
  type UsageRequestFilter,
  type UsageRequestScope,
} from "./usage-request-filters";
import { useTrackedTimeout } from "../lib/use-timeout";
import { USAGE_PERIODS, type UsagePeriod as Period } from "../lib/usage-periods";
import { USAGE_DIMENSIONS, type UsageDimension } from "../lib/contracts";
import {
  DEFAULT_TOKEN_SCALE,
  RAW_TOKEN_SCALE,
  TOKEN_SCALE_AUTO,
  formatBytes,
  formatDuration,
  formatNumber,
  formatTokens,
  tokenScaleValue,
} from "../lib/format";

type Metric = "requests" | "tokens" | "cached";
/** Mirrors the backend `USAGE_DIMENSIONS`; pinned by usage-dimensions-parity.test.ts. */
type Dimension = UsageDimension;

/** Breakdown rows visible before the list scrolls; the rest scrolls inside. */
/** Row box (12px + 12px padding, ~17px content) plus the 8px flex gap. */


/**
 * Payload panels shown in the request inspector. The client leg (what the
 * client sent / what LianRouter produced / what the client actually received)
 * comes first; the provider leg (what was forwarded upstream / what the
 * upstream returned) follows so proxy and server legs are readable separately.
 * Provider internals stay redacted and bounded at the source
 * (`completeAttempt` capture), never raw secrets.
 */
type PayloadKind = "request" | "response" | "clientResponse" | "providerRequest" | "providerResponse";

const PERIOD_LABELS: Record<Period, string> = {
  "1h": "Last 1 Hour",
  "6h": "Last 6 Hours",
  "12h": "Last 12 Hours",
  "24h": "Last 24 Hours",
  "7d": "Last 7 Days",
  "30d": "Last 30 Days",
  all: "All retained",
};
const PERIOD_OPTIONS = USAGE_PERIODS.map((value) => ({ value, label: PERIOD_LABELS[value] }));

function periodLabel(period: Period): string {
  return PERIOD_LABELS[period];
}

function asPeriod(value: string | null): Period {
  return value !== null && (USAGE_PERIODS as readonly string[]).includes(value)
    ? (value as Period)
    : "24h";
}

function asMetric(value: string | null): Metric {
  return value === "tokens" || value === "cached" ? value : "requests";
}
/**
 * Resolves the card scale. No `scale` param means the exact count (the
 * default); `scale=auto` asks for the compact unit the value lands on; a
 * number pins one of `TOKEN_SCALES`.
 */
function asTokenScale(value: string | null): number {
  if (value === null) return DEFAULT_TOKEN_SCALE;
  if (value === "auto") return TOKEN_SCALE_AUTO;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= RAW_TOKEN_SCALE ? parsed : DEFAULT_TOKEN_SCALE;
}

function asDimension(value: string | null): Dimension {
  return value !== null && (USAGE_DIMENSIONS as readonly string[]).includes(value)
    ? (value as Dimension)
    : "model";
}

function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value === 0) return "$0.00";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}
function formatSpeed(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return "—";
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded.toLocaleString("en-US")} tok/s`;
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

/** Wire surface mapped to its compact `/surface` label for the status cell. */
function protocolLabel(surface: string | undefined): string {
  switch (surface) {
    case "chat":
      return "/chat";
    case "messages":
      return "/messages";
    case "responses":
      return "/responses";
    case "completion":
      return "/completions";
    default:
      return surface ? `/${surface}` : "—";
  }
}

/**
 * Lifecycle status mapped to an HTTP-style code label for the compact table cell.
 *
 * `cancelled` renders as `499` (client closed the request) — a distinct status
 * from `500 ERR`: it is expected client behavior, not a gateway failure, and
 * is never counted in any error total. The code cell carries the explainer so
 * the distinction is visible exactly where the number appears.
 */
function statusCode(
  status: string,
  httpStatus?: number,
): { code: string; tone: "ok" | "err" | "warn" } {
  if (httpStatus !== undefined) {
    const tone = httpStatus >= 500 || (httpStatus >= 400 && httpStatus !== 499)
      ? "err"
      : httpStatus === 200
        ? "ok"
        : "warn";
    return { code: httpStatus === 200 ? "200 OK" : String(httpStatus), tone };
  }
  switch (status) {
    case "completed":
      return { code: "200 OK", tone: "ok" };
    case "failed":
      return { code: "500 ERR", tone: "err" };
    case "cancelled":
      return { code: "499", tone: "warn" };
    case "truncated":
      return { code: "502", tone: "err" };
    default:
      return { code: status, tone: "warn" };
  }
}

/**
 * `200` confirms success, `499` names the client abort so a cancelled row is
 * never mistaken for a gateway error. Pure display — no error totals change.
 */
function StatusCodeWithExplainer({
  status,
  errorKind,
  httpStatus,
}: {
  readonly status: string;
  readonly errorKind: string | undefined;
  readonly httpStatus?: number;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const code = statusCode(status, httpStatus);
  const explainer = statusExplainer(status, errorKind, httpStatus);
  return (
    <span style={{ position: "relative", display: "inline-block" }}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        aria-expanded={open}
        aria-label={explainer}
        title={explainer}
        style={{
          fontFamily: "var(--font-mono)",
          fontWeight: 700,
          fontVariantNumeric: "tabular-nums",
          color: STATUS_TONE_COLOR[code.tone],
          background: "none",
          border: "1px solid transparent",
          borderRadius: "6px",
          padding: "0 4px",
          cursor: "pointer",
          fontSize: "inherit",
        }}
      >
        {code.code}
      </button>
      {open ? (
        <span
          role="status"
          style={{
            position: "absolute",
            zIndex: 30,
            top: "calc(100% + 6px)",
            left: 0,
            whiteSpace: "normal",
            minWidth: "220px",
            maxWidth: "280px",
            border: "1px solid var(--inner-border)",
            borderRadius: "10px",
            background: "var(--popover-bg)",
            boxShadow: "0 12px 32px rgba(0,0,0,0.16)",
            padding: "8px 10px",
            fontFamily: "var(--font-sans, system-ui)",
            fontWeight: 400,
            fontSize: "11px",
            lineHeight: 1.5,
            color: "var(--text-secondary)",
          }}
        >
          {explainer}
        </span>
      ) : null}
    </span>
  );
}


/** One-line explainer for the actual client-facing HTTP status. */
function statusExplainer(
  status: string,
  errorKind: string | undefined,
  httpStatus?: number,
): string {
  if (httpStatus === 499 || status === "cancelled") {
    return `499 · client aborted the request (${errorKind ?? "cancelled"}) — not a gateway error`;
  }
  if (httpStatus === 200 || status === "completed") return "200 · request succeeded";
  const code = httpStatus ?? statusCode(status).code;
  return errorKind ? `${code} · ${errorKind}` : String(code);
}

/**
 * `200` confirms success, `499` names the client abort so a cancelled row is
 * never mistaken for a gateway error. Pure display — no error totals change.
 */


/**
 * `200` confirms success, `499` names the client abort so a cancelled row is
 * never mistaken for a gateway error. Pure display — no error totals change.
 */
function errorMessageFor(errorKind: string | undefined): string {
  const messages: Record<string, string> = {
    transport_closed: "request was cancelled by client",
    transport_unavailable: "upstream stream failed or ended before completion",
    timeout: "request timed out before a response was received",
    deadline_exceeded: "upstream stream stalled past the deadline",
    invalid_request: "request was rejected as invalid",
    internal_error: "the gateway was misconfigured for this request",
    provider_error: "upstream provider returned an error",
    platform_unavailable: "upstream provider was unavailable",
    proxy_unreachable: "network proxy was unreachable",
    proxy_auth_required: "network proxy rejected the credential",
    quota_exceeded: "upstream rate limit or quota was exceeded",
    upstream_empty_completion:
      "upstream reported completion with no text, tool call, or reasoning",
    authentication_failed: "upstream rejected the credential",
    capacity_exhausted: "upstream capacity was exhausted",
    model_not_found: "no route served this model",
    context_length_exceeded: "the request exceeded the model's context window",
    capability_unsupported: "the route does not support this request",
    admission_unavailable: "gateway dependencies were unavailable",
    unknown_error: "the upstream failure could not be classified",
    // Codes that previously had no entry and fell through to a mechanical
    // underscore-to-space rendering of the raw code.
    accounts_unavailable: "no account for this route was available",
    ambiguous_model: "the model id matched more than one route",
    invalid_pool_limits: "the network pool limits were rejected",
    max_connections_exceeded: "the connection ceiling was reached",
    proxy_pool_capacity_exceeded: "the proxy pool had no free slot",
    proxy_pool_cooldown: "the proxy pool is cooling down",
    proxy_pool_unavailable: "no usable proxy pool was available",
    proxy_pool_unhealthy: "the selected proxy pool could not establish a tunnel",
    slug_reserved: "that slug is reserved by the gateway",
    tenant_capacity_exhausted: "the tenant concurrency ceiling was reached",
    tls_rejected: "the upstream TLS handshake was rejected",
    tool_call_loop_detected: "the request looped on the same tool call",
    tunnel_setup_failed: "the tunnel could not be established",
    unsupported_field: "the request carried a field this route rejects",
  };
  if (errorKind && messages[errorKind]) return messages[errorKind];
  if (errorKind) return errorKind.replaceAll("_", " ");
  return "request failed";
}

/**
 * Names the failing layer before the message.
 *
 * `invalid_request` is recorded both when the caller's body is malformed (our
 * rejection) and when the upstream rejects a well-formed body (theirs). Without
 * the layer, an operator cannot tell whether to look at the router or at the
 * provider — which is the whole point of recording `error_origin`.
 */
function originLabel(errorOrigin: string | undefined): string {
  if (errorOrigin === "gateway") return "Gateway";
  if (errorOrigin === "upstream") return "Upstream";
  if (errorOrigin === "network") return "Network";
  return "";
}

/**
 * Drawer headline for a failed or cancelled request. A client abort is not an
 * error: the headline says so explicitly instead of blaming the gateway.
 */
function errorLabel(
  status: string,
  errorKind: string | undefined,
  errorOrigin: string | undefined,
  httpStatus?: number,
): string {
  if (status === "cancelled") {
    const layer = originLabel(errorOrigin);
    const message = errorMessageFor(errorKind);
    return layer
      ? `Cancelled 499 · ${layer}: ${message} — not a gateway error`
      : `Cancelled 499: ${message} — not a gateway error`;
  }
  const code = statusCode(status, httpStatus).code.split(" ", 1)[0] ?? status;
  const layer = originLabel(errorOrigin);
  const message = errorMessageFor(errorKind);
  return layer ? `Error ${code} · ${layer}: ${message}` : `Error ${code}: ${message}`;
}

const STATUS_TONE_COLOR: Record<"ok" | "err" | "warn", string> = {
  ok: "var(--green)",
  err: "var(--red)",
  warn: "var(--orange)",
};
function PillTabs<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  readonly options: ReadonlyArray<{ readonly id: T; readonly label: string }>;
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly ariaLabel: string;
}): ReactNode {
  return (
    <div role="tablist" aria-label={ariaLabel} style={{ display: "flex", gap: "4px" }}>
      {options.map((option) => (
        <Button
          key={option.id}
          role="tab"
          aria-selected={value === option.id}
          variant={value === option.id ? "primary" : "secondary"}
          size="sm"
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </Button>
      ))}
    </div>
  );
}

/** Which panel a control refers to: the traffic chart or the breakdown list. */
type PanelKey = "traffic" | "breakdown";

/**
 * Width control for one panel, rendered at the far left of the card header.
 *
 * Widening makes the panel span both grid columns — the one thing the
 * side-by-side layout cannot do on its own, for a chart or list that needs the
 * full row.
 */

function ChartPanel({ period, metric }: { readonly period: Period; readonly metric: Metric }): ReactNode {
  const chartQuery = useUsageChart(period);
  const reducedMotion = useReducedMotion();
  const buckets = useMemo(() => chartQuery.data?.buckets ?? [], [chartQuery.data]);
  const formatTickTime = (iso: string): string => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(11, 16);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  if (chartQuery.isPending && buckets.length === 0) {
    return <LoadingState label="Loading chart…" />;
  }
  if (chartQuery.isError && buckets.length === 0) {
    return <ErrorState message="Failed to load chart data." onRetry={() => void chartQuery.refetch()} />;
  }
  if (buckets.length === 0) {
    return (
      <EmptyState
        title="No traffic in this window"
        message="Route requests through the gateway to populate the chart."
      />
    );
  }
  const isTokens = metric === "tokens";
  const tooltipStyle = {
    background: "var(--surface-2)",
    border: "1px solid var(--inner-border)",
    borderRadius: 10,
    fontSize: 11.5,
    color: "var(--text-primary)",
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
      <div style={{ height: "232px" }}>
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={buckets} margin={{ top: 8, right: 12, left: -6, bottom: 0 }}>
            <defs>
              <linearGradient id="usageChartInputGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#2dd4bf" stopOpacity={0.35} />
                <stop offset="100%" stopColor="#2dd4bf" stopOpacity={0.02} />
              </linearGradient>
              <linearGradient id="usageChartOutputGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#fb923c" stopOpacity={0.28} />
                <stop offset="100%" stopColor="#fb923c" stopOpacity={0.02} />
              </linearGradient>
              <linearGradient id="usageChartSingleGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#60a5fa" stopOpacity={0.35} />
                <stop offset="100%" stopColor="#60a5fa" stopOpacity={0.02} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke="var(--inner-border)" strokeDasharray="3 3" vertical={false} />
            <XAxis
              dataKey="t"
              tick={{ fontSize: 10, fill: "var(--text-tertiary)" }}
              tickFormatter={formatTickTime}
              axisLine={false}
              tickLine={false}
              minTickGap={32}
            />
            <YAxis
              tick={{ fontSize: 10, fill: "var(--text-tertiary)" }}
              axisLine={false}
              tickLine={false}
              tickFormatter={(value: number) => (metric === "requests" ? formatNumber(value) : formatTokens(value))}
              width={46}
            />
            <Tooltip
              contentStyle={tooltipStyle}
              formatter={(value, name) => [
                formatNumber(Number(value)),
                name === "input" ? "Input" : name === "output" ? "Output" : name === "cached" ? "Cached" : "Requests",
              ]}
              labelFormatter={(label) => formatDateTime(String(label))}
            />
            {isTokens ? <Area type="monotone" dataKey="input" name="input" stroke="#2dd4bf" strokeWidth={2.2} fill="url(#usageChartInputGrad)" isAnimationActive={!reducedMotion} animationDuration={250} /> : null}
            {isTokens ? <Area type="monotone" dataKey="output" name="output" stroke="#fb923c" strokeWidth={2} fill="url(#usageChartOutputGrad)" isAnimationActive={!reducedMotion} animationDuration={250} /> : null}
            {metric === "requests" ? <Area type="monotone" dataKey="requests" name="requests" stroke="#60a5fa" strokeWidth={2.2} fill="url(#usageChartSingleGrad)" isAnimationActive={!reducedMotion} animationDuration={250} /> : null}
            {metric === "cached" ? <Area type="monotone" dataKey="cached" name="cached" stroke="#c084fc" strokeWidth={2.2} fill="url(#usageChartSingleGrad)" isAnimationActive={!reducedMotion} animationDuration={250} /> : null}
          </AreaChart>
        </ResponsiveContainer>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: "16px", fontSize: "10.5px", color: "var(--text-secondary)", paddingLeft: "6px" }}>
        {isTokens ? (
          <div style={{ display: "flex", alignItems: "center", gap: "16px" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
              <span style={{ width: "12px", height: "3px", borderRadius: "2px", background: "#2dd4bf" }} /> Input tokens
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
              <span style={{ width: "12px", height: "3px", borderRadius: "2px", background: "#fb923c" }} /> Output tokens
            </span>
          </div>
        ) : (
          <span style={{ color: "var(--text-tertiary)" }}>
            {metric === "cached" ? "Cached prompt tokens per bucket (local time)" : "Completed requests per bucket (local time)"}
          </span>
        )}
      </div>
    </div>
  );
}

type BrandKey =
  | "kimi"
  | "deepseek"
  | "zai"
  | "openai"
  | "claude"
  | "gemini"
  | "qwen"
  | "minimax"
  | "mistral"
  | "grok"
  | "llama"
  | "workbuddy";

const BRAND_META: Record<BrandKey, { label: string; asset?: string; svg?: string; bg: string; fg: string }> = {
  kimi: { label: "Kimi", asset: "kimi-code.webp", bg: "#18181b", fg: "#ffffff" },
  deepseek: { label: "DeepSeek", asset: "deepseek.webp", bg: "#101b33", fg: "#4d8dff" },
  zai: {
    label: "Z.ai",
    bg: "#2b213f",
    fg: "#b794f6",
    svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="#a78bfa" xmlns="http://www.w3.org/2000/svg"><path d="M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z"/></svg>',
  },
  openai: {
    label: "OpenAI",
    asset: "openai-light.svg",
    bg: "#1c1c1f",
    fg: "#f4f4f5",
  },
  claude: { label: "Claude", asset: "claude.webp", bg: "#2a211b", fg: "#d97757" },
  gemini: { label: "Gemini", asset: "gemini.webp", bg: "#152238", fg: "#60a5fa" },
  qwen: { label: "Qwen", asset: "qwen.webp", bg: "#231e3d", fg: "#a78bfa" },
  minimax: { label: "MiniMax", asset: "minimax.webp", bg: "#2a1b24", fg: "#f43f5e" },
  mistral: { label: "Mistral", asset: "mistral.webp", bg: "#2c1f12", fg: "#fb923c" },
  grok: { label: "Grok", asset: "xai.webp", bg: "#1c1c1e", fg: "#e4e4e7" },
  llama: { label: "Llama", bg: "#172554", fg: "#60a5fa" },
  workbuddy: { label: "WorkBuddy", asset: "codebuddy.webp", bg: "#172554", fg: "#60a5fa" },
};

function detectModelBrand(text: string): BrandKey | null {
  const v = text.toLowerCase();
  if (v.includes("kimi") || v.includes("moonshot")) return "kimi";
  if (v.includes("deepseek")) return "deepseek";
  if (v.includes("glm") || v.startsWith("zai") || v.includes("z-ai") || v.includes("/zai")) return "zai";
  if (v.includes("gpt") || v.includes("openai") || v.includes("codex") || v.startsWith("o1") || v.startsWith("o3") || v.startsWith("o4")) return "openai";
  if (v.includes("claude") || v.includes("anthropic")) return "claude";
  if (v.includes("gemini") || v.includes("google")) return "gemini";
  if (v.includes("qwen") || v.includes("qwq")) return "qwen";
  if (v.includes("minimax") || v.includes("abab")) return "minimax";
  if (v.includes("mistral") || v.includes("mixtral")) return "mistral";
  if (v.includes("grok") || v.includes("xai")) return "grok";
  if (v.includes("llama")) return "llama";
  return null;
}

function ModelBrandIcon({
  text,
  size = 28,
}: {
  readonly text: string;
  readonly size?: number;
}): ReactNode {
  const brand = detectModelBrand(text);
  const meta = brand ? BRAND_META[brand] : null;
  const initials = text.replace(/[^a-zA-Z0-9]/g, "").slice(0, 2).toUpperCase() || "?";
  return (
    <div
      aria-hidden="true"
      style={{
        width: `${size}px`,
        height: `${size}px`,
        borderRadius: "7px",
        background: meta ? meta.bg : "var(--surface-2)",
        border: "1px solid var(--inner-border)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        overflow: "hidden",
        color: meta ? meta.fg : "var(--text-secondary)",
      }}
    >
      {meta?.asset ? (
        <img
          src={`${import.meta.env.BASE_URL}providers/${meta.asset}`}
          alt=""
          width={size - 4}
          height={size - 4}
          loading="lazy"
          decoding="async"
          style={{ width: `${size - 4}px`, height: `${size - 4}px`, objectFit: "contain" }}
        />
      ) : meta?.svg ? (
        <span style={{ display: "inline-flex" }} dangerouslySetInnerHTML={{ __html: meta.svg }} />
      ) : brand === "llama" ? (
        <span style={{ fontSize: "13px", fontWeight: 800 }}>∞</span>
      ) : (
        <span style={{ fontSize: `${Math.max(10, Math.floor(size * 0.4))}px`, fontWeight: 700 }}>{initials}</span>
      )}
    </div>
  );
}

function BreakdownSnapshot({
  period,
  dimension,
  onDimensionChange,
  wide,
}: {
  readonly period: Period;
  readonly dimension: Dimension;
  readonly onDimensionChange: (value: Dimension) => void;
  readonly wide: boolean;
  readonly onToggleWide: () => void;
}): ReactNode {
  const byQuery = useUsageBy(period, dimension);
  const rows = byQuery.data?.rows ?? [];
  const maxTotal = rows.length > 0 ? Math.max(...rows.map((row) => row.total)) : 1;
  const totalRequests = rows.reduce((sum, row) => sum + row.requests, 0);
  const totalErrors = rows.reduce((sum, row) => sum + row.errors, 0);
  const breakdownSubtitle = (() => {
    if (byQuery.isPending && rows.length === 0) return "Loading…";
    if (rows.length === 0) return "No traffic in this period";
    const ok = Math.max(0, totalRequests - totalErrors);
    const pct = totalRequests > 0 ? Math.round((ok / totalRequests) * 100) : 0;
    const plural = rows.length === 1 ? "group" : "groups";
    return `${rows.length} ${plural} · ${formatNumber(totalRequests)} hits · ${pct}% ok`;
  })();
  return (
    <Card className={wide ? "grid-span-full" : ""} style={{ height: "100%" }}>
      <CardHeader
        title="Top breakdown"
        subtitle={breakdownSubtitle}
        action={
          <PillTabs
            ariaLabel="Breakdown dimension"
            value={dimension}
            onChange={onDimensionChange}
            options={[
              { id: "model", label: "Model" },
              { id: "provider", label: "Provider" },
              { id: "key", label: "Key" },
              { id: "client", label: "Client" },
            ]}
          />
        }
      />
      <CardBody>
        {byQuery.isPending && rows.length === 0 ? (
          <LoadingState label="Loading breakdown…" />
        ) : byQuery.isError && rows.length === 0 ? (
          <ErrorState message="Failed to load breakdown." onRetry={() => void byQuery.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState title="No usage for this period" message="Route requests to populate the breakdown." />
        ) : (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "6px",
              maxHeight: "292px",
              overflowY: "auto",
              paddingRight: "2px",
            }}
          >
            {rows.map((row) => {
              const pct = maxTotal > 0 ? Math.max(2, (row.total / maxTotal) * 100) : 2;
              const displayName =
                dimension === "provider"
                  ? providerDisplayName(row.name)
                  : dimension === "key"
                    ? (row.label ?? `${row.name.slice(0, 8)}…`)
                    : row.name;
              const okCount = Math.max(0, row.requests - row.errors);
              const shortName =
                dimension === "model" && displayName.includes("/")
                  ? displayName.split("/").slice(1).join("/")
                  : displayName;
              return (
                <div
                  key={row.name}
                  title={`Filter by ${dimension}: ${displayName} · ${formatNumber(row.requests)} hits (${formatNumber(okCount)} ok) · ${formatTokens(row.total)} tokens`}
                  style={{
                    textAlign: "left",
                    flexShrink: 0,
                    borderRadius: "10px",
                    border: "1px solid var(--inner-border)",
                    background: "var(--surface-2)",
                    padding: "7px 10px",
                    width: "100%",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                    {dimension === "provider" ? (
                      <ProviderIcon icon={row.name} name={displayName} size={28} />
                    ) : dimension === "model" ? (
                      <ModelBrandIcon text={displayName} size={28} />
                    ) : (
                      <div
                        aria-hidden="true"
                        style={{
                          width: "28px",
                          height: "28px",
                          borderRadius: "7px",
                          background: "var(--surface-1)",
                          border: "1px solid var(--inner-border)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          fontSize: "11px",
                          fontWeight: 700,
                          color: "var(--text-secondary)",
                          flexShrink: 0,
                        }}
                      >
                        {dimension === "key" ? "K" : "C"}
                      </div>
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
                        <span
                          className="truncate"
                          style={{ minWidth: 0, fontFamily: "var(--font-mono)", fontSize: "11.5px", fontWeight: 600, color: "var(--text-primary)" }}
                        >
                          {shortName}
                        </span>
                        <span style={{ flexShrink: 0, fontSize: "11.5px", fontWeight: 700, color: "var(--text-primary)", fontVariantNumeric: "tabular-nums" }}>
                          {formatTokens(row.total)}
                        </span>
                      </div>
                      <div
                        style={{
                          marginTop: "5px",
                          height: "7px",
                          width: "100%",
                          borderRadius: "999px",
                          background: "color-mix(in srgb, var(--text-tertiary) 22%, transparent)",
                          overflow: "hidden",
                        }}
                      >
                        <div
                          style={{
                            width: `${pct}%`,
                            height: "100%",
                            borderRadius: "999px",
                            background: "#38bdf8",
                            boxShadow: "0 0 8px rgba(56, 189, 248, 0.35)",
                          }}
                        />
                      </div>
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: "4px", paddingLeft: "38px", fontSize: "10px", color: "var(--text-secondary)" }}>
                    <span>
                      {formatNumber(row.requests)} hits ·{" "}
                      <span style={{ color: row.errors > 0 ? "var(--orange)" : "var(--green)" }}>{formatNumber(okCount)} ok</span>
                    </span>
                    <span style={{ color: row.costUsd && row.costUsd > 0 ? "var(--orange)" : "var(--text-tertiary)", fontWeight: 600 }}>
                      {row.costUsd !== null ? formatUsd(row.costUsd) : "—"}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function FlowNode({
  title,
  meta,
  tone,
  last,
}: {
  readonly title: string;
  readonly meta: string;
  readonly tone?: string;
  readonly last?: boolean;
}): ReactNode {
  return (
    <div style={{ display: "flex", gap: "10px", minWidth: 0 }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", flexShrink: 0 }}>
        <span
          aria-hidden="true"
          style={{
            width: "9px",
            height: "9px",
            borderRadius: "999px",
            marginTop: "4px",
            background: tone ?? "var(--accent)",
            boxShadow: `0 0 0 3px color-mix(in srgb, ${tone ?? "var(--accent)"} 18%, transparent)`,
          }}
        />
        {last ? null : (
          <span aria-hidden="true" style={{ width: "2px", flex: 1, minHeight: "14px", background: "var(--inner-border)" }} />
        )}
      </div>
      <div style={{ minWidth: 0, flex: 1, paddingBottom: last ? 0 : "12px" }}>
        <div style={{ fontSize: "12px", fontWeight: 700 }}>{title}</div>
        <div
          className="select-text"
          style={{ marginTop: "2px", whiteSpace: "pre-line", fontSize: "11px", color: "var(--text-secondary)", overflowWrap: "anywhere", wordBreak: "break-word" }}
        >
          {meta}
        </div>
      </div>
    </div>
  );
}

/**
 * Renders a payload body with lazy serialization and a hard display cap.
 *
 * `<pre>` nodes carrying multi-MB JSON freeze layout/scroll even behind a
 * `maxHeight` because the DOM text node is the full string. We cap the
 * displayed slice at 256 KiB and surface a "download full JSON" fallback for
 * everything above that; the Copy button still writes the complete payload
 * because `navigator.clipboard` can take the big string without blocking the
 * paint.
 */
const PAYLOAD_DISPLAY_CAP_BYTES = 256 * 1024;

function PayloadBody({
  kind,
  label,
  payload,
  copied,
  onCopy,
}: {
  readonly kind: string;
  readonly label: string;
  readonly payload: unknown;
  readonly copied: boolean;
  readonly onCopy: () => void;
}): ReactNode {
  const { displayText, truncatedBytes, fullBytes, downloadUrl } = useMemo(() => {
    let text: string;
    try {
      text = JSON.stringify(payload, null, 2);
    } catch {
      text = String(payload);
    }
    const full = new TextEncoder().encode(text).length;
    const over = full > PAYLOAD_DISPLAY_CAP_BYTES;
    const slice = over ? text.slice(0, PAYLOAD_DISPLAY_CAP_BYTES) : text;
    const url = over ? URL.createObjectURL(new Blob([text], { type: "application/json" })) : null;
    return { displayText: slice, truncatedBytes: over ? full - slice.length : 0, fullBytes: full, downloadUrl: url };
  }, [payload]);
  useEffect(() => () => {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  }, [downloadUrl]);
  return (
    <>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", borderTop: "1px solid var(--inner-border)", padding: "5px 8px 0" }}>
        <span style={{ fontSize: "10px", color: "var(--text-tertiary)" }}>
          {truncatedBytes > 0 ? `Showing first ${formatBytes(PAYLOAD_DISPLAY_CAP_BYTES)} of ${formatBytes(fullBytes)}` : null}
        </span>
        <span style={{ display: "inline-flex", gap: "4px" }}>
          {downloadUrl ? (
            <a
              href={downloadUrl}
              download={`${kind}.json`}
              aria-label={`Download full ${label}`}
              title={`Download full ${label}`}
              style={{ display: "inline-flex", alignItems: "center", padding: "2px", color: "var(--text-tertiary)", textDecoration: "none" }}
            >
              ⬇
            </a>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            icon={copied ? <Check size={11} /> : <Copy size={11} />}
            aria-label={`Copy ${label}`}
            title={`Copy ${label}`}
            onClick={onCopy}
            style={{ padding: "2px" }}
          />
        </span>
      </div>
      <pre
        className="select-text"
        style={{
          maxHeight: "256px",
          overflow: "auto",
          whiteSpace: "pre-wrap",
          overflowWrap: "break-word",
          wordBreak: "break-word",
          margin: 0,
          borderTop: "1px solid var(--inner-border)",
          padding: "8px 12px 12px",
          fontFamily: "var(--font-mono)",
          fontSize: "10px",
          color: "var(--text-secondary)",
        }}
      >
        {displayText}
        {truncatedBytes > 0 ? `\n\n… (${formatBytes(truncatedBytes)} more; use ⬇ to download the full JSON)` : null}
      </pre>
    </>
  );
}

function RequestDetailDrawer({
  requestId,
  onClose,
}: {
  readonly requestId: string | null;
  readonly onClose: () => void;
}): ReactNode {
  const detailQuery = useUsageRequestDetail(requestId);
  const detail = detailQuery.data;
  const providerAccounts = useProviderAccounts(detail?.providerId);
  const accountLabel = (item: { readonly accountId?: string } | null | undefined): string => {
    const accountId = item?.accountId;
    if (!accountId) return "—";
    const found = (providerAccounts.data ?? []).find((account) => account.id === accountId);
    return found?.label || `${accountId.slice(0, 8)}…`;
  };
  const apiKeyName = detail?.apiKeyLabel ?? (detail?.apiKeyId ? `${detail.apiKeyId.slice(0, 8)}…` : "—");
  const isProbe = detail?.userAgent === "LianRouter Probe";
  const displayApiKeyName = isProbe ? "Probe" : apiKeyName;
  const [copiedRequestId, setCopiedRequestId] = useState(false);
  const [copiedPayload, setCopiedPayload] = useState<PayloadKind | null>(null);
  const scheduleReset = useTrackedTimeout();
  const copyRequestId = () => {
    void navigator.clipboard?.writeText(detail?.requestId ?? "");
    setCopiedRequestId(true);
    scheduleReset(() => setCopiedRequestId(false), 1500);
  };
  const copyPayload = (kind: PayloadKind, payload: unknown) => {
    void navigator.clipboard?.writeText(JSON.stringify(payload, null, 2));
    setCopiedPayload(kind);
    scheduleReset(() => setCopiedPayload(null), 1500);
  };
  // Byte sizes computed cheaply (no pretty-print) so the header badges can
  // always show them. Pretty-printed text is deferred to lazy render below
  // because serializing multi-MB payloads up-front freezes the browser.
  const payloadViews = useMemo(
    () => (["request", "response", "clientResponse", "providerRequest", "providerResponse"] as const).map((kind) => {
        const payload = detail?.payloads?.[kind];
        if (payload === undefined) return { kind, bytes: null };
        let bytes: number | null = null;
        try {
          bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
        } catch {
          bytes = null;
        }
        return { kind, bytes };
      }),
    [detail?.payloads],
  );
  const payloadView = (kind: PayloadKind) =>
    payloadViews.find((view) => view.kind === kind) ?? { kind, bytes: null };

  // Tracks which panels have been opened; opening serializes the payload
  // once (and caches the result) rather than up-front for every request.
  const [openPayloads, setOpenPayloads] = useState<Record<PayloadKind, true>>({} as Record<PayloadKind, true>);
  const togglePayloadOpen = (kind: PayloadKind, open: boolean) => {
    setOpenPayloads((prev) => {
      if (open && prev[kind]) return prev;
      if (!open && !prev[kind]) return prev;
      const next: Record<PayloadKind, true> = { ...prev };
      if (open) next[kind] = true;
      else delete next[kind];
      return next;
    });
  };

  return (
    <Drawer open={requestId !== null} onClose={onClose} title="Request Detail">
      {detailQuery.isPending ? (
        <Stack gap="12px">
          <div className="animate-pulse" style={{ height: "24px", width: "66%", borderRadius: "8px", background: "var(--surface-2)" }} />
          <div className="animate-pulse" style={{ height: "96px", borderRadius: "10px", background: "var(--surface-2)" }} />
          <div className="animate-pulse" style={{ height: "96px", borderRadius: "10px", background: "var(--surface-2)" }} />
        </Stack>
      ) : detailQuery.isError || !detail ? (
        <ErrorState message="Failed to load request detail." onRetry={() => void detailQuery.refetch()} />
      ) : (
        <Stack gap="12px">
          <div style={{ display: "flex", alignItems: "center", gap: "8px", borderRadius: "10px", border: "1px solid var(--inner-border)", background: "var(--surface-2)", padding: "8px 12px", minWidth: 0 }}>
            <span
              className="select-text"
              title={detail.requestId}
              style={{
                minWidth: 0,
                flex: 1,
                overflowWrap: "anywhere",
                wordBreak: "break-word",
                fontFamily: "var(--font-mono)",
                fontSize: "11.5px",
              }}
            >
              request_id {detail.requestId}
            </span>
            <Button
              variant="ghost"
              size="sm"
              icon={copiedRequestId ? <Check size={12} /> : <Copy size={12} />}
              aria-label="Copy request ID"
              title="Copy request ID"
              onClick={copyRequestId}
              style={{ flexShrink: 0, padding: "3px" }}
            />
          </div>


          {detail.errorKind ? (
            <div
              role="alert"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "4px",
                border: "1px solid color-mix(in srgb, var(--red) 35%, var(--inner-border))",
                borderRadius: "10px",
                background: "color-mix(in srgb, var(--red) 8%, var(--surface-2))",
                padding: "10px 12px",
                overflowWrap: "anywhere",
                wordBreak: "break-word",
              }}
            >
              <strong style={{ color: "var(--red)", fontSize: "12px" }}>
                {errorLabel(detail.status, detail.errorKind, detail.errorOrigin, detail.httpStatus)}
              </strong>
              <span style={{ color: "var(--text-tertiary)", fontFamily: "var(--font-mono)", fontSize: "10px", overflowWrap: "anywhere" }}>
                {detail.errorKind}
              </span>
            </div>
          ) : null}
          <section style={{ border: "1px solid var(--inner-border)", borderRadius: "10px", overflow: "hidden" }}>
            <div style={{ borderBottom: "1px solid var(--inner-border)", padding: "10px 12px", fontSize: "12.5px", fontWeight: 700 }}>
              Flow and Detail
            </div>
            <div style={{ display: "flex", flexDirection: "column", padding: "12px" }}>
              <FlowNode
                title="Client request in"
                meta={`Client IP : ${detail.clientIp ?? "—"}\n${detail.clientName ?? "—"} · ${detail.userAgent ?? "—"} · ${detail.surface ?? "—"} · ${detail.mode === "stream" ? "streaming" : "non-streaming"}`}
              />
              <FlowNode
                title="Gateway"
                meta={`${formatDuration(detail.durationMs)} total · TTFT ${formatDuration(detail.ttfbMs)} · ${formatSpeed(detail.tokensPerSec)} · ${detail.cachedTokens !== undefined ? formatNumber(detail.cachedTokens) : "—"} from cache`}
              />
              <FlowNode
                title={`Upstream · ${detail.providerId ?? "—"}`}
                meta={`${[accountLabel(detail), detail.model ?? "—"].filter((part) => part !== "—").join(" · ") || "—"}\nApi Key : ${displayApiKeyName}\nProxy : ${detail.proxy ?? "direct"}`}
              />
              <FlowNode
                last
                title="Response out"
                meta={`${statusCode(detail.status, detail.httpStatus).code}${payloadView("response").bytes !== null ? ` · ${formatBytes(payloadView("response").bytes)}` : ""}${detail.estimatedCost ? ` · ${formatUsd(detail.estimatedCost)}` : ""}`}
                tone={STATUS_TONE_COLOR[statusCode(detail.status, detail.httpStatus).tone]}
              />
            </div>
          </section>


          {(
            [
              ["request", "Client Request", detail.payloads?.request, ArrowUpFromLine],
              ["response", "Proxy → Server Response", detail.payloads?.response, ArrowDownToLine],
              ["clientResponse", "Server → Client Response", detail.payloads?.clientResponse, ArrowDownToLine],
              ["providerRequest", "Proxy → Provider Request", detail.payloads?.providerRequest, ArrowUp],
              ["providerResponse", "Provider → Proxy Response", detail.payloads?.providerResponse, ArrowDown],
            ] as const
          ).map(([kind, label, payload, Icon]) => (
            <details
              key={kind}
              onToggle={(e) => togglePayloadOpen(kind, (e.currentTarget as HTMLDetailsElement).open)}
              style={{
                borderRadius: "10px",
                border: "1px solid var(--inner-border)",
                background: "var(--surface-2)",
                overflow: "hidden",
              }}
            >
              <summary
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  cursor: "pointer",
                  padding: "10px 12px",
                  fontSize: "12px",
                  fontWeight: 700,
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: "7px", minWidth: 0 }}>
                  <Icon size={14} style={{ flexShrink: 0, color: kind === "request" ? "var(--accent)" : "var(--green)" }} />
                  <span style={{ overflowWrap: "anywhere", wordBreak: "break-word" }}>{label}</span>
                </span>
                <span style={{ flexShrink: 0, color: "var(--text-tertiary)", fontFamily: "var(--font-mono)", fontSize: "10px", fontWeight: 500 }}>
                  {formatBytes(payloadView(kind).bytes)}
                </span>
              </summary>
              {payload === undefined ? (
                <div
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "10px",
                    borderTop: "1px solid var(--inner-border)",
                    background: "var(--surface-1)",
                    padding: "14px 12px",
                  }}
                >
                  <Database size={15} style={{ flexShrink: 0, color: "var(--text-tertiary)", marginTop: "1px" }} />
                  <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: "3px" }}>
                    <strong style={{ fontSize: "12px", color: "var(--text-secondary)" }}>No payload captured</strong>
                    <span style={{ fontSize: "11px", color: "var(--text-tertiary)", overflowWrap: "anywhere", wordBreak: "break-word" }}>
                      {label} is unavailable for this request.
                    </span>
                  </div>
                </div>
              ) : openPayloads[kind] ? (
                <PayloadBody
                  kind={kind}
                  label={label}
                  payload={payload}
                  copied={copiedPayload === kind}
                  onCopy={() => copyPayload(kind, payload)}
                />
              ) : (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    borderTop: "1px solid var(--inner-border)",
                    background: "var(--surface-1)",
                    padding: "10px 12px",
                    fontSize: "11px",
                    color: "var(--text-tertiary)",
                  }}
                >
                  Expand to load {formatBytes(payloadView(kind).bytes) || "payload"}.
                </div>
              )}
            </details>
          ))}
        </Stack>
      )}
    </Drawer>
  );
}

/** Live in-flight gauge for the Requests card header. Green pulse while the
 * SSE stream pushes, grey with the last value when the stream drops. */
function InFlightPill({ count, live }: { count: number | null; live: boolean }): ReactNode {
  return (
    <span
      title={live ? "Live requests currently executing on the gateway" : "Live feed disconnected — last seen value"}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "4px",
        fontSize: "11px",
        color: "var(--text-secondary)",
        whiteSpace: "nowrap",
      }}
    >
      <span style={{ fontFamily: "var(--font-mono)", fontWeight: 700, color: "var(--text-primary)" }}>
        {count ?? 0}
      </span>
      <span>in flight request</span>
    </span>
  );
}

/**
 * Scale switcher on a token card. Cards start on the exact count; each click
 * steps through the compact units from the coarsest that fits down to K and
 * then wraps back to the exact count, so the raw number and the readable
 * abbreviated form are both one click away with no dead end. Hidden when the
 * value is so small that no unit would compress it.
 */


/**
 * Returns `current` with one parameter set, leaving every other parameter
 * untouched.
 *
 * The page re-renders on its own every 10s (four queries carry
 * `refetchInterval`), so a handler that built its `URLSearchParams` from the
 * `searchParams` of an earlier render could write that stale snapshot back and
 * silently revert a sibling parameter — the "breakdown tab will not switch"
 * symptom, where a click set `dim` and a concurrent update from an older
 * closure restored the previous value.
 *
 * React Router 7's `setSearchParams` accepts a functional updater that reads
 * the *current* params, so the snapshot never goes stale. This helper is the
 * pure core of that updater, kept separate so it can be tested directly.
 */
export function withParam(
  current: URLSearchParams,
  key: string,
  value: string,
): URLSearchParams {
  const next = new URLSearchParams(current);
  next.set(key, value);
  return next;
}

/**
 * Returns `set` with `key` flipped: removed when present, added when absent.
 *
 * Backs the per-panel collapse and widen toggles. Kept pure and separate from
 * the component so the transition can be tested without a DOM.
 */
export function toggleInSet<T>(set: ReadonlySet<T>, key: T): Set<T> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export default function Usage(): ReactNode {
  const [searchParams, setSearchParams] = useSearchParams();
  const period = asPeriod(searchParams.get("period"));
  const metric = asMetric(searchParams.get("metric"));
  const dimension = asDimension(searchParams.get("dim"));
  const tokenScale = asTokenScale(searchParams.get("scale"));
  // Per-panel presentation state. Deliberately not in the URL: a widened panel
  // is a local reading preference, and putting it in the query string would
  // make every toggle a navigation.
  const [widePanels, setWidePanels] = useState<ReadonlySet<PanelKey>>(() => new Set());
  const togglePanel = (
    setter: React.Dispatch<React.SetStateAction<ReadonlySet<PanelKey>>>,
    key: PanelKey,
  ) => {
    setter((prev) => toggleInSet(prev, key));
  };
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hideProviderName, setHideProviderName] = useState(() => {
    try {
      return localStorage.getItem("lianrouter:usage:hide-provider") === "true";
    } catch {
      return false;
    }
  });

  const toggleHideProviderName = () => {
    setHideProviderName((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("lianrouter:usage:hide-provider", String(next));
      } catch {}
      return next;
    });
  };
  const summaryQuery = useUsageSummary(period);
  const [requestLimit, setRequestLimit] = useState(50);
  const [requestStatusFilter, setRequestStatusFilter] = useState<number | null>(null);
  // Access scope plus the shared-key cascade. Only the scope persists per
  // browser, like the provider-name mask; template and key stay transient so a
  // stale id cannot leave the table silently empty.
  const [requestFilter, setRequestFilter] = useState<UsageRequestFilter>(() => {
    let accessScope: UsageRequestScope = "all";
    try {
      accessScope =
        window.localStorage.getItem("lianrouter:usage:access-scope") === "shared"
          ? "shared"
          : "all";
    } catch {
      // Storage denied: start from the unfiltered view.
    }
    return { accessScope, parentKeyId: "", childKeyId: "" };
  });
  const { accessScope, parentKeyId, childKeyId } = requestFilter;
  const applyAccessScope = (next: UsageRequestScope) => {
    setRequestFilter((current) => nextUsageRequestFilter(current, { kind: "scope", scope: next }));
    setRequestLimit(50);
    try {
      window.localStorage.setItem("lianrouter:usage:access-scope", next);
    } catch {
      // Storage denied: the filter still applies for this view.
    }
  };
  const applyShareTemplate = (nextParentKeyId: string) => {
    setRequestFilter((current) =>
      nextUsageRequestFilter(current, { kind: "template", parentKeyId: nextParentKeyId }),
    );
    setRequestLimit(50);
  };
  const applyChildKey = (nextChildKeyId: string) => {
    setRequestFilter((current) =>
      nextUsageRequestFilter(current, { kind: "childKey", childKeyId: nextChildKeyId }),
    );
    setRequestLimit(50);
  };
  const apiKeysQuery = useApiKeys();
  const shareTemplates = useMemo(
    () => (apiKeysQuery.data ?? []).filter((key) => key.keyMode === "share"),
    [apiKeysQuery.data],
  );
  const sharedKeysQuery = useSharedKeys(
    accessScope === "shared" ? parentKeyId || null : null,
  );
  const requestsQuery = useUsageRequests(
    period,
    requestLimit,
    requestStatusFilter,
    accessScope === "shared" ? true : undefined,
    parentKeyId,
    childKeyId,
  );
  const seenIdsRef = useRef<Set<string>>(new Set());
  const [newRowIds, setNewRowIds] = useState<Set<string>>(new Set());

  // Detect newly arrived requests and briefly highlight them
  useEffect(() => {
    const items = requestsQuery.data?.items ?? [];
    if (items.length === 0) return;
    const seen = seenIdsRef.current;
    if (seen.size === 0) {
      // First load: seed without highlighting
      for (const item of items) seen.add(item.requestId);
      return;
    }
    const fresh = new Set<string>();
    for (const item of items) {
      if (!seen.has(item.requestId)) {
        seen.add(item.requestId);
        fresh.add(item.requestId);
      }
    }
    if (fresh.size > 0) {
      setNewRowIds((prev) => new Set([...prev, ...fresh]));
      const timer = window.setTimeout(() => {
        setNewRowIds((current) => {
          const next = new Set(current);
          for (const id of fresh) next.delete(id);
          return next;
        });
      }, 3000);
      return () => window.clearTimeout(timer);
    }
  }, [requestsQuery.data?.items]);

  const handleTableScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const target = e.currentTarget;
    if (target.scrollHeight - target.scrollTop - target.clientHeight < 40) {
      if (!requestsQuery.isFetching && requestItems.length >= requestLimit && requestLimit < 500) {
        setRequestLimit((prev) => prev + 50);
      }
    }
  };
  const flight = useInFlight();
  // Refreshes every usage query on this page when telemetry lands, instead of
  // waiting out the polling interval.
  useUsageLive();
  const summary = summaryQuery.data?.totals;
  const requestItems = requestsQuery.data?.items ?? [];
  const toggleRequestStatus = (status: number): void => {
    setRequestLimit(50);
    setRequestStatusFilter((current) => (current === status ? null : status));
  };

  // Live data without a refresh button: whenever the in-flight count settles
  // (a request started or finished), re-pull the summary and the table after
  // a short debounce so fresh completions appear on their own.
  const lastFlight = useRef<{ count: number | null; live: boolean }>({ count: null, live: false });
  useEffect(() => {
    const previous = lastFlight.current;
    lastFlight.current = { count: flight.count, live: flight.live };
    if (flight.count === null) return;
    if (previous.count === flight.count && previous.live === flight.live) return;
    const timer = window.setTimeout(() => {
      void Promise.all([summaryQuery.refetch(), requestsQuery.refetch()]).catch(() => undefined);
    }, 750);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flight.count, flight.live]);

  const setParam = (key: string, value: string) => {
    setSearchParams((current) => withParam(current, key, value), { replace: true });
  };
  const [searchQuery, setSearchQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState("");
  const [apiKeyFilter, setApiKeyFilter] = useState("");
  const [errorGroupFilter, setErrorGroupFilter] = useState<"all" | "ok" | "err">("all");

  const providerOptions = useMemo(() => {
    const names = new Set<string>();
    for (const r of requestItems) if (r.providerId) names.add(r.providerId);
    return [...names].sort().map((id) => ({ value: id, label: providerDisplayName(id) }));
  }, [requestItems]);

  const apiKeyOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const k of apiKeysQuery.data ?? []) {
      if (k.keyMode === "personal") map.set(k.id, k.label || k.keyPrefix || k.id.slice(0, 8));
    }
    for (const r of requestItems) {
      if (r.apiKeyId && !map.has(r.apiKeyId)) map.set(r.apiKeyId, r.apiKeyLabel ?? r.apiKeyId.slice(0, 8));
    }
    return [...map.entries()].map(([value, label]) => ({ value, label }));
  }, [apiKeysQuery.data, requestItems]);

  const filteredRequestItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return requestItems.filter((row) => {
      if (providerFilter && row.providerId !== providerFilter) return false;
      if (apiKeyFilter && row.apiKeyId !== apiKeyFilter) return false;
      if (errorGroupFilter === "ok" && ((row.httpStatus ?? 200) >= 400)) return false;
      if (errorGroupFilter === "err" && (row.httpStatus ?? 200) < 400) return false;
      if (!q) return true;
      const haystack = [row.model, row.providerId, row.apiKeyLabel, row.clientName, row.userAgent, row.errorKind, row.status, row.httpStatus].filter(Boolean).join(" ").toLowerCase();
      return haystack.includes(q);
    });
  }, [requestItems, searchQuery, providerFilter, apiKeyFilter, errorGroupFilter]);

  const okRate = useMemo(() => {
    if (!summary || !summary.requests) return null;
    const ok = Math.max(0, summary.requests - summary.errors - (summary.cancelled ?? 0));
    return Math.round((ok / summary.requests) * 1000) / 10;
  }, [summary]);

  const avgPerReq = summary && summary.requests > 0 ? Math.round(summary.inputTokens / summary.requests) : 0;

  return (
    <Stack gap="14px">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px",
          flexWrap: "wrap",
          padding: "10px 14px",
          borderRadius: "12px",
          border: "1px solid var(--inner-border)",
          background: "var(--surface-1)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
          {PERIOD_OPTIONS.map((option) => {
            const active = period === option.value;
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => setParam("period", option.value)}
                style={{
                  fontSize: "11.5px",
                  fontWeight: active ? 700 : 500,
                  padding: "5px 11px",
                  borderRadius: "999px",
                  border: active ? "1px solid var(--accent)" : "1px solid transparent",
                  background: active ? "var(--accent-soft)" : "transparent",
                  color: active ? "var(--accent)" : "var(--text-secondary)",
                  cursor: "pointer",
                }}
              >
                {option.label.replace("Last ", "")}
              </button>
            );
          })}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <div style={{ position: "relative", display: "flex", alignItems: "center", background: "var(--surface-muted)", border: "1px solid var(--inner-border)", borderRadius: "8px", padding: "0 8px", height: "30px", minWidth: "170px" }}>
            <Search size={12} color="var(--text-tertiary)" style={{ flexShrink: 0 }} />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search model, key, error…"
              aria-label="Search requests"
              style={{ width: "100%", background: "transparent", border: "none", outline: "none", fontSize: "11.5px", color: "var(--text-primary)", marginLeft: "6px" }}
            />
            {searchQuery ? (
              <button type="button" onClick={() => setSearchQuery("")} aria-label="Clear search" style={{ background: "transparent", border: "none", color: "var(--text-tertiary)", cursor: "pointer", padding: 0, display: "flex" }}>
                <X size={12} />
              </button>
            ) : null}
          </div>
          <Select
            aria-label="Filter by provider"
            placeholder="All providers"
            value={providerFilter}
            size="sm"
            style={{ width: "auto", minWidth: "130px", flex: "0 0 auto" }}
            onValueChange={(v) => setProviderFilter(v === "__all__" ? "" : v)}
            options={[{ value: "__all__", label: "All providers" }, ...providerOptions]}
          />
          <Select
            aria-label="Filter by API key"
            placeholder="All API keys"
            value={apiKeyFilter}
            size="sm"
            style={{ width: "auto", minWidth: "120px", flex: "0 0 auto" }}
            onValueChange={(v) => setApiKeyFilter(v === "__all__" ? "" : v)}
            options={[{ value: "__all__", label: "All API keys" }, ...apiKeyOptions]}
          />
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: "10px" }}>
        {[
          {
            label: "Requests",
            value: summaryQuery.isPending ? "…" : formatNumber(summary?.requests),
            sub: `${okRate !== null ? `${okRate}% ok · ` : ""}${flight.count ?? 0} in flight`,
            subColor: okRate !== null && okRate < 95 ? "var(--orange)" : "var(--green)",
          },
          {
            label: "Input tokens",
            value: summaryQuery.isPending ? "…" : tokenScaleValue(summary?.inputTokens, tokenScale),
            sub: `avg ${formatNumber(avgPerReq)} tok / req`,
            subColor: "var(--text-secondary)",
          },
          {
            label: "Cache hit rate",
            value: summaryQuery.isPending ? "…" : `${summary?.cacheHitRate !== undefined ? Math.round(summary.cacheHitRate * 10) / 10 : 0}%`,
            sub: `${tokenScaleValue(summary?.cachedTokens, tokenScale)} cached`,
            subColor: "var(--purple)",
          },
          {
            label: "Output tokens",
            value: summaryQuery.isPending ? "…" : tokenScaleValue(summary?.outputTokens, tokenScale),
            sub: "Completion tokens",
            subColor: "var(--text-secondary)",
          },
          {
            label: "Est. cost",
            value: summaryQuery.isPending ? "…" : formatUsd(summary?.estimatedCostUsd),
            sub: summary?.partial ? "Estimated · partial pricing" : "Estimated · complete",
            subColor: summary?.partial ? "var(--orange)" : "var(--text-secondary)",
          },
        ].map((card) => (
          <div
            key={card.label}
            style={{
              padding: "12px 14px",
              borderRadius: "11px",
              border: "1px solid var(--inner-border)",
              background: "var(--surface-1)",
              display: "flex",
              flexDirection: "column",
              gap: "4px",
            }}
          >
            <span style={{ fontSize: "10.5px", fontWeight: 600, color: "var(--text-secondary)", letterSpacing: "0.02em" }}>{card.label}</span>
            <span style={{ fontSize: "22px", fontWeight: 700, color: "var(--text-primary)", fontVariantNumeric: "tabular-nums", lineHeight: 1.15 }}>
              {card.value}
            </span>
            <span style={{ fontSize: "10.5px", color: card.subColor, fontWeight: 500 }}>{card.sub}</span>
          </div>
        ))}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.65fr) minmax(0, 1fr)", gap: "14px", alignItems: "stretch" }}>
        <Card className={widePanels.has("traffic") ? "grid-span-full" : ""}>
          <CardHeader
            title="Traffic"
            subtitle={`Per bucket · ${periodLabel(period)}`}
            icon={<Radio size={16} />}
            action={
              <PillTabs
                ariaLabel="Traffic metric"
                value={metric}
                onChange={(value) => setParam("metric", value)}
                options={[
                  { id: "requests", label: "Requests" },
                  { id: "tokens", label: "Tokens" },
                  { id: "cached", label: "Cached" },
                ]}
              />
            }
          />
          <CardBody>
            <ChartPanel period={period} metric={metric} />
          </CardBody>
        </Card>
        <BreakdownSnapshot
          period={period}
          dimension={dimension}
          onDimensionChange={(value) => setParam("dim", value)}
          wide={widePanels.has("breakdown")}
          onToggleWide={() => togglePanel(setWidePanels, "breakdown")}
        />
      </div>

      <Card>
        <CardHeader
          title="Requests"
          subtitle={`Most recent first · showing ${filteredRequestItems.length} of ${requestItems.length} loaded · open a row to inspect`}
          subtitleAddon={
            <div className="usage-status-filters" role="group" aria-label="Filter requests by HTTP status">
              <button
                type="button"
                className="usage-status-filter"
                aria-pressed={requestStatusFilter === null && errorGroupFilter === "all"}
                onClick={() => {
                  setRequestStatusFilter(null);
                  setErrorGroupFilter("all");
                }}
              >
                All
              </button>
              <button
                type="button"
                className="usage-status-filter"
                aria-pressed={errorGroupFilter === "ok"}
                onClick={() => {
                  setRequestStatusFilter(null);
                  setErrorGroupFilter((v) => (v === "ok" ? "all" : "ok"));
                }}
              >
                2xx
              </button>
              <button
                type="button"
                className="usage-status-filter"
                aria-pressed={errorGroupFilter === "err"}
                onClick={() => {
                  setRequestStatusFilter(null);
                  setErrorGroupFilter((v) => (v === "err" ? "all" : "err"));
                }}
              >
                4xx/5xx
              </button>
              {(summary?.statusCounts ?? [])
                .filter((item) => item.status !== 200 && item.count > 0)
                .slice(0, 4)
                .map((item) => (
                  <button
                    key={item.status}
                    type="button"
                    className="usage-status-filter"
                    data-status={item.status}
                    aria-pressed={requestStatusFilter === item.status}
                    onClick={() => toggleRequestStatus(item.status)}
                  >
                    <span>{item.status}</span>
                    <span className="usage-status-filter-count">{formatNumber(item.count)}</span>
                  </button>
                ))}
            </div>
          }
          icon={<Activity size={16} />}
          action={
            <Inline gap="8px" align="center" wrap>
              <Select
                aria-label="Access scope"
                value={accessScope}
                size="sm"
                style={{ width: "auto", minWidth: "118px", flex: "0 0 auto" }}
                onValueChange={(value) => applyAccessScope(value === "shared" ? "shared" : "all")}
                options={[
                  { value: "all", label: "All requests" },
                  { value: "shared", label: "Shared access" },
                ]}
              />
              {accessScope === "shared" && (
                <Select
                  aria-label="Share template"
                  value={parentKeyId}
                  size="sm"
                  style={{ width: "auto", minWidth: "140px", flex: "0 0 auto" }}
                  onValueChange={applyShareTemplate}
                  options={[
                    { value: "", label: "All templates" },
                    ...shareTemplates.map((key) => ({
                      value: key.id,
                      label: key.label.trim() || key.id.slice(0, 8),
                    })),
                  ]}
                />
              )}
              {accessScope === "shared" && parentKeyId !== "" && (
                <Select
                  aria-label="Child key"
                  value={childKeyId}
                  size="sm"
                  disabled={sharedKeysQuery.isPending}
                  style={{ width: "auto", minWidth: "130px", flex: "0 0 auto" }}
                  onValueChange={applyChildKey}
                  options={[
                    { value: "", label: "All keys" },
                    ...(sharedKeysQuery.data ?? []).map((key) => ({
                      value: key.id,
                      label: key.revokedAt ? `${key.label} (revoked)` : key.label,
                    })),
                  ]}
                />
              )}
              <Button
                variant="ghost"
                size="sm"
                icon={hideProviderName ? <EyeOff size={13} /> : <Eye size={13} />}
                onClick={toggleHideProviderName}
                title={hideProviderName ? "Show real provider names" : "Mask provider names"}
                style={{ fontSize: "11px", height: "26px", padding: "0 8px", color: "var(--text-secondary)" }}
              />
              <InFlightPill count={flight.count} live={flight.live} />
            </Inline>
          }
        />
        <CardBody style={{ padding: "0 14px 14px" }}>
          {requestsQuery.isPending && requestItems.length === 0 ? (
            <div style={{ padding: "20px" }}>
              <LoadingState label="Loading requests…" />
            </div>
          ) : requestsQuery.isError && requestItems.length === 0 ? (
            <div style={{ padding: "20px" }}>
              <ErrorState message="Could not load recent requests." onRetry={() => void requestsQuery.refetch()} />
            </div>
          ) : filteredRequestItems.length === 0 ? (
            <div style={{ padding: "20px" }}>
              <EmptyState
                title="No matching requests"
                message={requestItems.length > 0 ? "Clear the search or filter pills to see more rows." : "Route requests through the gateway to populate the table."}
                icon={<Activity size={20} />}
              />
            </div>
          ) : (
            <div
              onScroll={handleTableScroll}
              style={{ maxHeight: "480px", overflow: "auto", borderRadius: "10px", border: "1px solid var(--inner-border)" }}
            >
              <table className="data-table" style={{ width: "100%", minWidth: "1240px", borderCollapse: "collapse", fontSize: "11.5px" }}>
                <thead>
                  <tr>
                    {[
                      { label: "Time", align: "left" },
                      { label: "Provider / model", align: "left" },
                      { label: "Status", align: "left" },
                      { label: "API key / client", align: "left" },
                      { label: "In / Out / Total", align: "right" },
                      { label: "Cached (of input)", align: "right" },
                      { label: "TTFT", align: "right" },
                      { label: "Speed", align: "right" },
                      { label: "Duration", align: "right" },
                      { label: "Est. cost", align: "right" },
                    ].map((col) => (
                      <th
                        key={col.label}
                        scope="col"
                        style={{
                          textAlign: col.align as "left" | "right",
                          padding: "10px",
                          fontSize: "10.5px",
                          fontWeight: 600,
                          color: "var(--text-tertiary)",
                          background: "var(--surface-1)",
                          position: "sticky",
                          top: 0,
                          zIndex: 1,
                          whiteSpace: "nowrap",
                          borderBottom: "1px solid var(--inner-border)",
                        }}
                      >
                        {col.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filteredRequestItems.map((row) => {
                    const isNew = newRowIds.has(row.requestId);
                    const cached = row.cachedTokens ?? 0;
                    const inTok = row.inputTokens ?? 0;
                    const cachePct = cached > 0 && inTok > 0 ? Math.round((cached / inTok) * 100) : 0;
                    const provLabel = hideProviderName ? "Mysterious" : row.providerId ? providerDisplayName(row.providerId) : "—";
                    const modelFull = row.model ?? "—";
                    return (
                      <tr
                        key={row.requestId}
                        onClick={() => setSelectedId(row.requestId)}
                        style={{
                          cursor: "pointer",
                          background: isNew ? "color-mix(in srgb, #60a5fa 14%, transparent)" : "transparent",
                          borderBottom: "1px solid color-mix(in srgb, var(--inner-border) 65%, transparent)",
                        }}
                      >
                        <td style={{ padding: "9px 10px", whiteSpace: "nowrap", color: "var(--text-secondary)", fontFamily: "var(--font-mono)", fontSize: "11px", verticalAlign: "top" }}>
                          <div>{formatTime(row.startedAt)}</div>
                          <div style={{ fontSize: "9.5px", color: "var(--text-tertiary)", marginTop: "2px" }}>{formatDateTime(row.startedAt).split(",")[0]}</div>
                        </td>
                        <td style={{ padding: "9px 10px", maxWidth: "260px", verticalAlign: "top" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "7px" }}>
                            <span className="truncate" title={row.providerId ?? "—"} style={{ fontSize: "12px", fontWeight: 700, color: "var(--text-primary)" }}>
                              {provLabel}
                            </span>
                            {row.providerId ? (
                              <ProviderIcon icon={row.providerId} name={provLabel} size={20} style={{ borderRadius: "5px" }} />
                            ) : null}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: "6px", marginTop: "3px", minWidth: 0 }}>
                            {modelFull !== "—" ? <ModelBrandIcon text={modelFull} size={18} /> : null}
                            <span
                              className="truncate"
                              title={modelFull}
                              style={{ fontFamily: "var(--font-mono)", fontSize: "11px", color: "var(--text-secondary)", minWidth: 0 }}
                            >
                              {hideProviderName && modelFull.includes("/") ? modelFull.slice(modelFull.indexOf("/") + 1) : modelFull}
                            </span>
                          </div>
                          <div style={{ fontSize: "10px", color: "var(--text-tertiary)", marginTop: "2px" }}>
                            {protocolLabel(row.surface)} · {row.mode === "stream" ? "streaming" : "non-streaming"}
                          </div>
                        </td>
                        <td style={{ padding: "9px 10px", whiteSpace: "nowrap", verticalAlign: "top" }}>
                          <div style={{ fontSize: "11.5px" }}>
                            <StatusCodeWithExplainer status={row.status} errorKind={row.errorKind} httpStatus={row.httpStatus} />
                          </div>
                          <div
                            className="truncate"
                            title={row.errorKind ?? row.errorOrigin ?? ""}
                            style={{ fontFamily: "var(--font-mono)", fontSize: "10px", color: row.errorKind ? "var(--red)" : "var(--text-tertiary)", marginTop: "2px", maxWidth: "180px" }}
                          >
                            {row.errorKind ? `${row.errorKind}${row.errorOrigin ? ` (${row.errorOrigin})` : ""}` : row.status}
                          </div>
                        </td>
                        <td style={{ padding: "9px 10px", maxWidth: "200px", verticalAlign: "top" }}>
                          <div className="truncate" style={{ fontSize: "11.5px", fontWeight: 600, color: "var(--text-secondary)" }} title={row.apiKeyLabel ?? row.apiKeyId ?? "—"}>
                            {row.apiKeyLabel ?? (row.apiKeyId ? `${row.apiKeyId.slice(0, 8)}…` : "Direct / —")}
                          </div>
                          <div className="truncate" title={row.userAgent ?? row.clientName ?? "—"} style={{ fontFamily: "var(--font-mono)", fontSize: "10px", color: "var(--text-tertiary)", marginTop: "2px" }}>
                            {row.clientName ?? row.userAgent ?? row.clientIp ?? "—"}
                            {row.clientName && row.clientIp ? ` · ${row.clientIp}` : ""}
                          </div>
                        </td>
                        <td style={{ padding: "9px 10px", textAlign: "right", fontFamily: "var(--font-mono)", fontSize: "11px", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums", verticalAlign: "top" }}>
                          <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: "2px", color: "var(--text-primary)", fontWeight: 600 }} title="Input tokens">
                              <ArrowUp size={10} color="var(--teal)" /> {formatNumber(row.inputTokens)}
                            </span>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: "2px", color: "var(--orange)", fontWeight: 600 }} title="Output tokens">
                              <ArrowDown size={10} /> {formatNumber(row.outputTokens)}
                            </span>
                          </div>
                          <div style={{ fontSize: "10px", color: "var(--text-tertiary)", marginTop: "2px" }}>
                            total {formatNumber(row.totalTokens ?? (inTok + (row.outputTokens ?? 0)))}
                            {row.reasoningTokens ? ` · think ${formatNumber(row.reasoningTokens)}` : ""}
                          </div>
                        </td>
                        <td style={{ padding: "9px 10px", textAlign: "right", fontFamily: "var(--font-mono)", fontSize: "11px", whiteSpace: "nowrap", verticalAlign: "top" }}>
                          <div style={{ color: cached > 0 ? "var(--purple)" : "var(--text-tertiary)", fontWeight: cached > 0 ? 600 : 400 }}>
                            {formatNumber(cached)}
                            {inTok > 0 ? <span style={{ color: "var(--text-tertiary)", fontWeight: 400 }}> / {formatNumber(inTok)}</span> : null}
                          </div>
                          <div style={{ fontSize: "10px", color: "var(--text-tertiary)", marginTop: "2px" }}>
                            {cached > 0 && cachePct > 0 ? `${cachePct}% hit` : "no cache"}
                          </div>
                        </td>
                        <td style={{ padding: "9px 10px", textAlign: "right", fontFamily: "var(--font-mono)", fontSize: "11px", color: "var(--text-secondary)", whiteSpace: "nowrap", verticalAlign: "top" }}>
                          {formatDuration(row.ttfbMs)}
                        </td>
                        <td style={{ padding: "9px 10px", textAlign: "right", fontFamily: "var(--font-mono)", fontSize: "11px", color: "var(--text-secondary)", whiteSpace: "nowrap", verticalAlign: "top" }}>
                          {row.tokensPerSec ? formatSpeed(row.tokensPerSec) : "—"}
                        </td>
                        <td style={{ padding: "9px 10px", textAlign: "right", fontFamily: "var(--font-mono)", fontSize: "11px", color: "var(--text-secondary)", whiteSpace: "nowrap", verticalAlign: "top" }}>
                          {formatDuration(row.durationMs)}
                        </td>
                        <td style={{ padding: "9px 10px", textAlign: "right", fontFamily: "var(--font-mono)", fontSize: "11px", color: row.estimatedCost && row.estimatedCost > 0 ? "var(--orange)" : "var(--text-tertiary)", whiteSpace: "nowrap", verticalAlign: "top" }}>
                          {row.estimatedCost && row.estimatedCost > 0 ? formatUsd(row.estimatedCost) : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardBody>
      </Card>

      <RequestDetailDrawer requestId={selectedId} onClose={() => setSelectedId(null)} />
    </Stack>
  );
}
