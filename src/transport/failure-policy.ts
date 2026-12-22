import { GatewayError, type GatewayErrorCode, type GatewayErrorOrigin } from "./gateway-error";
import { isRecord } from "../protocol/primitives";
import { resolveFallbackRetryBaseMs, resolveFallbackRetryCapMs } from "../config";

const MAX_UPSTREAM_ERROR_BYTES = 500;
const MAX_COOLDOWN_MS = 24 * 3600 * 1000;

/** Parses Retry-After seconds or an HTTP date, bounded to one day. */
export function parseRetryAfter(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric > 0) return Math.min(MAX_COOLDOWN_MS, numeric * 1000);
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const delay = parsed - Date.now();
  return delay > 0 ? Math.min(MAX_COOLDOWN_MS, delay) : null;
}

/** Parses x-ratelimit-reset as epoch seconds or a relative delay. */
export function parseRateLimitReset(value: string | null | undefined): number | null {
  if (!value) return null;
  const numeric = Number(value.trim());
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const target = numeric >= 1_000_000_000 ? numeric * 1000 : Date.now() + numeric * 1000;
  return Math.min(MAX_COOLDOWN_MS, Math.max(0, target - Date.now()));
}

/** Parses a millisecond-denominated reset header (`retry-after-ms`, `x-ratelimit-reset-ms`). */
export function parseResetAfterMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const numeric = Number(value.trim());
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.min(MAX_COOLDOWN_MS, Math.round(numeric));
}

/**
 * Reads upstream backoff evidence in reference priority order: millisecond
 * variants first (`retry-after-ms`, then `x-ratelimit-reset-ms`), then the
 * classic `retry-after` / `x-ratelimit-reset` pair.
 */
export function parseUpstreamBackoff(headers: {
  get(name: string): string | null;
}): number | null {
  return (
    parseResetAfterMs(headers.get("retry-after-ms")) ??
    parseRetryAfter(headers.get("retry-after")) ??
    parseResetAfterMs(headers.get("x-ratelimit-reset-ms")) ??
    parseRateLimitReset(headers.get("x-ratelimit-reset")) ??
    parseRateLimitReset(headers.get("x-ratelimit-reset-requests")) ??
    parseRateLimitReset(headers.get("retry-after"))
  );
}

/**
 * Extracts bounded reset durations from provider messages when headers omit
 * them.
 *
 * Two shapes are recognized, because providers state resets both ways:
 *
 *   - **Relative** — "quota will reset in 3 hours", "try again in 30s".
 *   - **Absolute** — "your usage will reset at 2026-09-24 02:12:51 UTC+8"
 *     (WorkBuddy/CodeBuddy `6004`). An absolute stamp is *not* a duration, and
 *     the relative-only pattern silently missed it, so the account fell back to
 *     the generic 15-minute default while the provider had actually parked it
 *     for the rest of the window — the account kept re-entering rotation and
 *     failing every request inside the stated reset window.
 */
export function parseProviderResetDuration(message: string): number | null {
  const relative = /(?:quota will reset|resets?|try again|retry(?:ing)?)\s+(?:in|after|over)\s+(?:a\s+)?(?:rolling\s+)?(\d+(?:\.\d+)?)\s*[- ]?(hours?|hrs?|h|minutes?|mins?|m(?!s|o)|seconds?|secs?|s)\b/i.exec(message);
  if (relative?.[1] && relative[2]) {
    const amount = Number(relative[1]);
    if (Number.isFinite(amount) && amount > 0) {
      const unit = relative[2].toLowerCase()[0];
      const multiplier = unit === "h" ? 3600_000 : unit === "m" ? 60_000 : 1_000;
      return Math.min(MAX_COOLDOWN_MS, Math.round(amount * multiplier));
    }
  }
  return parseAbsoluteResetTimestamp(message);
}

/**
 * Reads an absolute reset instant out of a provider message, e.g.
 * `will reset at 2026-09-24 02:12:51 UTC+8`. Returns the delay from now,
 * bounded to one day, or null when no future timestamp is present.
 *
 * `Date.parse` cannot read the space-separated `YYYY-MM-DD HH:MM:SS` form with
 * a bare `UTC±H` offset, so the parts are normalized explicitly rather than
 * relying on engine-specific leniency.
 */
export function parseAbsoluteResetTimestamp(message: string): number | null {
  const match = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*(?:UTC|GMT)?\s*([+-]\d{1,2})?(?::?(\d{2}))?/i.exec(
    message,
  );
  if (!match) return null;
  const [, year, month, day, hour, minute, second, offsetHours, offsetMinutes] = match;
  if (!year || !month || !day || !hour || !minute || !second) return null;
  // A bare `UTC+8` means a whole-hour offset; `+08:30`-style halves are rare
  // but cheap to honor. No offset at all is read as UTC (providers that omit
  // it always label the stamp "UTC" in practice).
  const sign = offsetHours?.startsWith("-") ? -1 : 1;
  const offsetTotalMinutes =
    offsetHours === undefined
      ? 0
      : sign * (Math.abs(Number(offsetHours)) * 60 + Number(offsetMinutes ?? 0));
  const utcMs = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  if (!Number.isFinite(utcMs)) return null;
  const targetMs = utcMs - offsetTotalMinutes * 60_000;
  const delay = targetMs - Date.now();
  // A past stamp is not a usable reset (clock skew, stale cached error); fall
  // through to the caller's default instead of returning a negative delay.
  if (!Number.isFinite(delay) || delay <= 0) return null;
  return Math.min(MAX_COOLDOWN_MS, Math.round(delay));
}
/** Extracts a bounded, newline-free provider message from any error envelope. */
export function extractUpstreamMessage(body: unknown): string {
  let raw = "";
  if (typeof body === "string") raw = body;
  else if (isRecord(body)) {
    // Cline-style {"error":"Not Found","success":false} — error is a string, not an envelope.
    if (typeof body.error === "string" && body.error.trim()) raw = body.error;
    else {
      const envelope = isRecord(body.error) ? body.error : body;
      const message = (envelope as Record<string, unknown>).message;
      const code = (envelope as Record<string, unknown>).code;
      if (typeof message === "string" && message.trim()) raw = message;
      else if (typeof code === "string" && code.trim()) raw = code;
      else if (typeof body.message === "string" && body.message.trim()) raw = body.message;
      // WorkBuddy/CodeBuddy put the human-readable text in a top-level `msg`
      // while `extError.message` repeats it; without this the operator saw an
      // empty message for a 400 that had a perfectly clear one.
      else if (typeof body.msg === "string" && body.msg.trim()) raw = body.msg;
      else if (typeof (envelope as Record<string, unknown>).msg === "string" && String((envelope as Record<string, unknown>).msg).trim())
        raw = String((envelope as Record<string, unknown>).msg);
      else if (typeof (envelope as Record<string, unknown>).error === "string" && String((envelope as Record<string, unknown>).error).trim())
        raw = String((envelope as Record<string, unknown>).error);
    }
  }
  return raw.replace(/[\r\n]+/g, " ").trim().slice(0, MAX_UPSTREAM_ERROR_BYTES);
}

/**
 * The provider's own error code from an upstream error body, as a string.
 *
 * Upstreams disagree about where it lives and what type it is:
 *
 *   - `{"error":{"code":"invalid_api_key"}}` — nested, string
 *   - `{"code":11148,"extError":{"code":"tool_call_sequence_broken"}}` —
 *     top-level **number**, with a more specific string nested in `extError`
 *
 * Reading only a nested string dropped the code for the second family
 * entirely, so the operator saw a bare message with no provider code.
 */
export function upstreamProviderCode(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const nested = isRecord(body.error) ? body.error : undefined;
  const ext = isRecord(body.extError) ? body.extError : undefined;
  for (const candidate of [ext?.code, nested?.code, body.code]) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  // A numeric code is still the provider's identifier; keep it as text so an
  // operator can search for it. The nested string above wins when both exist.
  const numeric = ext?.code ?? nested?.code ?? body.code;
  if (typeof numeric === "number" && Number.isFinite(numeric)) return String(numeric);
  return undefined;
}

/** Extracts the stable request ID header used in provider diagnostics. */
export function upstreamRequestId(headers: Headers | undefined): string | undefined {
  return headers?.get("x-request-id") ?? headers?.get("request-id") ?? headers?.get("x-amzn-requestid") ?? headers?.get("cf-ray") ?? undefined;
}

/**
 * Canonical status→code mapping for upstream HTTP failures.
 *
 * This is the single source of truth for every upstream HTTP status. Callers
 * that need an intentional deviation (e.g. an adapter that treats 401/403 as a
 * proxy auth problem) should call this function and then apply their explicit
 * override on top of the result — never restate the table.
 *
 * A second, contradictory table (`statusToErrorCategory`) used to live beside
 * this one and disagreed with it on 5xx and 529. It is gone: the two callers
 * that used it only ever re-derived a code from it, so the disagreement bought
 * nothing and cost a false `proxy_unreachable` label on every generic upstream
 * 5xx (the dashboard reads that code as "network proxy was unreachable").
 *
 * Deliberately absent: a 404 → `model_not_found` branch. An upstream 404 does
 * not mean "model not found" — it also means "that route does not exist here",
 * and the two are indistinguishable without parsing free-text messages, which
 * this taxonomy refuses to do. A 404 body distinguishes a route-level from a
 * model-level miss only in prose, so blanket-mapping 404 would mislabel a
 * route-level misconfiguration as a per-request model problem.
 * `invalid_request` is the honest bucket for an unclassified 4xx.
 */
export function statusToGatewayErrorCode(status: number): GatewayErrorCode {
  if (status === 401 || status === 403) return "authentication_failed";
  if (status === 429) return "quota_exceeded";
  if (status === 407) return "proxy_auth_required";
  if (status === 529) return "capacity_exhausted";
  if (status >= 500 && status <= 599) return "platform_unavailable";
  return "invalid_request";
}

/** Normalized account-health evidence and retry decision for one failure. */
export interface UpstreamFailurePolicy {
  readonly retryable: boolean;
  readonly mutatesAccount: boolean;
  readonly cooldownMs?: number;
  readonly category: string;
  readonly scope?: "account" | "provider" | "network";
  readonly origin: GatewayErrorOrigin;
  readonly providerCode?: string;
  readonly credentialEvidence?: boolean;
  readonly retryAfterMs?: number;
  readonly statusCode?: number;
  /** Provider that produced the failure, for the buddy `11140` policy block. */
  readonly providerId?: string;
}

/** Classifies one dispatch failure for both fallback routing and account health. */
export function classifyUpstreamFailure(error: unknown): UpstreamFailurePolicy {
  if (!(error instanceof GatewayError)) {
    return { retryable: true, mutatesAccount: false, category: "network", scope: "network", origin: "network" };
  }
  const providerCode = typeof error.details.providerCode === "string" ? error.details.providerCode : undefined;
  const providerId = typeof error.details.providerId === "string" ? error.details.providerId : undefined;
  const credentialEvidence = error.details.credentialEvidence === true || error.details.accountScope === true;
  const clientPolicyDenial = error.details.clientPolicyDenial === true || (error.status === 403 && providerCode?.trim().toLowerCase() === "client_not_allowed");
  // A 429 states what it limited; that answer outranks the generic
  // credential/default split, because it decides whether the account is parked
  // (so routing tries another one) or the egress is (so routing tries another
  // address). Absent the field, the older derivation stands.
  const rateLimitScope = error.details.rateLimitScope;
  const scope: NonNullable<UpstreamFailurePolicy["scope"]> =
    error.origin === "network"
      ? "network"
      : rateLimitScope === "account" || rateLimitScope === "provider" || rateLimitScope === "network"
        ? rateLimitScope
        : credentialEvidence
          ? "account"
          : "provider";
  const retryAfterMs = typeof error.details.retryAfterMs === "number" ? error.details.retryAfterMs : undefined;
  // `upstream_empty_completion` is listed explicitly even though its 502 status
  // already lands in the 500..504 band: the code is what the attempt loop and
  // the operator read, and a later status change must not silently make an
  // empty stop terminal for the whole request.
  const retryable = !clientPolicyDenial && (error.code === "capability_unsupported" || error.code === "model_not_found" || error.code === "admission_unavailable" || error.code === "capacity_exhausted" || error.code === "accounts_unavailable" || error.code === "quota_exceeded" || error.code === "authentication_failed" || error.code === "proxy_auth_required" || error.code === "upstream_empty_completion" || error.status === 401 || error.status === 403 || error.status === 429 || (error.status >= 500 && error.status <= 504) || (error.status >= 520 && error.status <= 524));
  return {
    retryable,
    mutatesAccount: error.origin === "upstream" && scope === "account",
    category: error.code,
    scope,
    origin: error.origin,
    ...(providerCode ? { providerCode } : {}),
    ...(providerId ? { providerId } : {}),
    ...(credentialEvidence ? { credentialEvidence: true } : {}),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs, cooldownMs: retryAfterMs }),
    statusCode: error.status,
  };
}

/**
 * Terminal telemetry category for one failed attempt.
 *
 * A raw abort is not an unexplained gateway failure: our own deadline timers
 * abort with a `TimeoutError`, a client disconnect bridges the inbound signal
 * or the stream's `cancel()` (both `AbortError`s), and the stall watchdog
 * aborts with a `GatewayError` the reader may surface only as an abort.
 * Labeling every non-GatewayError `unknown_error` recorded ordinary client
 * cancels as "the upstream failure could not be classified" — blameless
 * diagnostics lost the real outcome. Only a failure with no abort behind it
 * stays unknown.
 */
export function classifyTerminalCategory(
  error: unknown,
  signal: AbortSignal,
): GatewayErrorCode | "unknown_error" {
  if (error instanceof GatewayError) return error.code;
  const reason: unknown = signal.reason;
  // The reader often rejects with a bare AbortError while the signal carries
  // the actual cause (watchdog deadline, shutdown).
  if (reason instanceof GatewayError) return reason.code;
  if (signal.aborted) {
    if (reason instanceof DOMException && reason.name === "TimeoutError") return "deadline_exceeded";
    return "transport_closed";
  }
  return "unknown_error";
}

/**
 * Structured upstream identifiers meaning "the request exceeded the model's
 * context window".
 *
 * Matched as exact identifiers on `error.code` / `error.type` (and the same
 * keys at the top level) — never as substrings of a free-text message. A
 * substring rule fires on any message containing the word, including text the
 * client itself wrote, and prose scans for phrases like "context window" or
 * "too many tokens" misfire the same way. Those heuristics
 * mislabel unrelated failures, so we read only the machine-readable field.
 *
 * Consequence, stated plainly: an upstream that reports overflow *only* in
 * prose (Anthropic's `invalid_request_error` with "prompt is too long") is not
 * recognized here and keeps its generic code. That is the deliberate cost of
 * refusing text matching — a wrong `context_length_exceeded` is worse than a
 * missing one, because it tells the client to truncate a prompt that was fine.
 */
const CONTEXT_LENGTH_CODES: ReadonlySet<string> = new Set([
  "context_length_exceeded",
  "context_too_large",
  "model_context_window_exceeded",
]);

/** True when an upstream error body names a context-window overflow. */
/**
 * Whether an upstream 404 body itself declares "this model is not served here".
 *
 * `statusToGatewayErrorCode` deliberately maps every 404 to `invalid_request`
 * because a status alone cannot tell a model miss from a route miss. Some
 * providers do say which one it is, in a structured field rather than prose:
 * xingchi answers
 * `{"error":{"message":"Model \"gpt-6-astra\" is not supported by any
 * configured account in this group","type":"model_not_found"}}`.
 *
 * That is a statement about the *account*, not the request: a sibling account
 * on the same provider may well serve the model, so the failure must be
 * retryable and the failover must move on. Reading the structured `type`/`code`
 * keeps the taxonomy's rule — never parse free-text messages — and leaves a
 * generic 404 (`type` absent, route-level miss) on the non-retryable
 * `invalid_request` path where it belongs.
 */
const MODEL_NOT_FOUND_CODES: ReadonlySet<string> = new Set(["model_not_found", "model_not_supported"]);

export function isModelNotFoundFailure(body: unknown): boolean {
  if (!isRecord(body)) return false;
  const envelope = isRecord(body.error) ? body.error : body;
  for (const candidate of [envelope.type, envelope.code, body.type, body.code]) {
    if (typeof candidate === "string" && MODEL_NOT_FOUND_CODES.has(candidate.trim().toLowerCase())) return true;
  }
  return false;
}

export function isContextLengthFailure(body: unknown): boolean {
  if (!isRecord(body)) return false;
  const envelope = isRecord(body.error) ? body.error : body;
  for (const candidate of [envelope.code, envelope.type, body.code, body.type]) {
    if (typeof candidate === "string" && CONTEXT_LENGTH_CODES.has(candidate.toLowerCase())) return true;
  }
  return false;
}

/**
 * The buddy intl gateway's channel-verification rejection: HTTP 400, provider
 * code 11128 with "conversation id missing". Code 11128 is overloaded — it
 * also reports "first message is not system prompt", a body-shape problem —
 * so branch on the message, never on the code alone. Without this, the
 * failure reads as a generic `invalid_request` 400 and the actual cause (the
 * missing `X-Conversation-*` header family) has to be rediscovered.
 */
const CHANNEL_VERIFICATION_PATTERN = /conversation id missing/i;

export function isChannelVerificationFailure(body: unknown, status: number): boolean {
  if (status !== 400) return false;
  if (!isRecord(body)) return false;
  if (body.code !== 11128) return false;
  const message = typeof body.msg === "string" ? body.msg : "";
  return CHANNEL_VERIFICATION_PATTERN.test(message);
}

/**
 * What a 429 actually limited. This decides two independent things: whether the
 * failing *account* is parked (so routing tries another one) and whether the
 * *egress pool* is parked (so routing tries another address).
 *
 * - `account` — the allowance or request window attached to the identity the
 *   request presented. Another account may have a fresh one; another egress
 *   address cannot change it, so cooling a pool here sidelines healthy egress
 *   for every other request to the provider.
 * - `provider` — the provider's own capacity, not this caller's share.
 * - `network` — the limit follows the egress address rather than a credential.
 *   Rotating the pool is the only remedy, so the (pool, provider) pair cools.
 */
export type UpstreamRateLimitScope = "account" | "provider" | "network";

/**
 * Identifiers that name provider-wide capacity rather than a caller's share.
 * Matched as exact identifiers on the structured error fields, never as prose.
 */
const CAPACITY_SCOPE_IDENTIFIERS: Readonly<Record<string, true>> = {
  capacity_exhausted: true,
  model_at_capacity: true,
  server_is_overloaded: true,
  server_overloaded: true,
  overloaded_error: true,
};

/**
 * Providers whose 429 is keyed on the egress address rather than a credential.
 *
 * `opencodeft` is the one bundled provider that presents no caller identity at
 * all: `requires_account: false` and `credential_forwarding: "never"` mean every
 * request carries the literal `Authorization: Bearer public`, so upstream has no
 * credential to key an allowance on. It keys on the source address instead — a
 * spent address answers `FreeUsageLimitError` whatever `x-opencode-session` it
 * is handed. A pool row is one proxy endpoint, so a pool identifies one address,
 * and cooling that (pool, provider) pair is what moves the next request to an
 * exit that may still have quota.
 *
 * The live deployment serves this traffic through a BYOK row (`id:
 * "ocfree-ft"`, `requires_account: false`) rather than the bundled id, and a
 * BYOK id is not in this table. The dispatch path therefore answers the
 * question from the request itself (`presentsCredential` below); this set is
 * the fallback for callers that have no request in hand, and the answer the
 * probe path needs *before* any request exists so it does not spend an
 * allowance unit to learn what the catalog already states.
 *
 * Measured, not assumed: the fingerprint itself is not the limit. The adapter's
 * own captured outbound bytes (headers and body) were replayed to the live
 * endpoint and returned `200` with a real stream, while a malformed
 * `x-opencode-session` returned `403 FreeTierError` and a `user-agent` below
 * `1.18.0` returned `426 UpgradeRequired`. A freshly minted session from a spent
 * address is still refused while an unspent address serves both, so the handle
 * is an identity, not an allowance key. Production telemetry was previously
 * reported as showing no 429s on real client traffic and every recorded
 * `FreeUsageLimitError` on the model-probe path; that read is not reproducible
 * from this repository, so it is background for the design rather than a
 * measurement this code rests on.
 *
 * For every provider that does present a credential, the same 429 is
 * `account`-scoped instead.
 */
const EGRESS_SCOPED_PROVIDER_IDS: Readonly<Record<string, true>> = { opencodeft: true };

/**
 * Provider codes that deny a MODEL, not the credential presenting it.
 *
 * `xingchi` answers a Claude id from an OpenAI-group key with
 * `403 {"error":{"code":"client_not_allowed","message":"本站 Claude 模型仅支持
 * Claude Code 客户端使用"}}`. The key is valid; that model id is simply not in
 * this key's group. Reading the 403 as credential evidence flipped a healthy
 * account to `auth_invalidated`, which removed every model the account DID
 * serve from rotation — one refused model id became a provider-wide outage
 * and a client-visible 404. A code in this table therefore reports the failure
 * without credential evidence: only the (account, model) pair is refused.
 */
const MODEL_SCOPED_DENIAL_CODES: Readonly<Record<string, true>> = { client_not_allowed: true };

/** Xingchi's stable prose markers for a denied request-client class. */
const XINGCHI_CLIENT_POLICY_PHRASES = /仅支持编程客户端使用|第三方聊天客户端暂不支持/i;

/**
 * Prose that refuses an attached modality rather than the credential.
 *
 * The account may serve every text model it is entitled to; it just cannot
 * accept this part. Kept provider-neutral because more than one host words it
 * this way, and the alternative — a per-provider phrase list — drifts the
 * moment a second vendor answers the same way.
 */
const CAPABILITY_DENIAL_PHRASES =
  /image input (?:is )?not (?:available|supported)|(?:does|do) not support (?:image|vision)|unsupported (?:image|vision|modality)|(?:image|vision) (?:is )?not (?:available|enabled)/i;

/**
 * Whether this provider's quota is keyed on the source address rather than a
 * credential.
 *
 * Exported because the answer decides more than error classification: a probe
 * against an egress-scoped provider must not spend an allowance unit to answer
 * a question the free catalog already answers, so the probe path branches on
 * exactly this predicate instead of keeping a second list that could drift.
 *
 * This answers from the *catalog* alone and is therefore only authoritative for
 * bundled ids. The dispatch path knows something better — whether the request
 * actually carried a credential — and passes that to
 * {@link classifyRateLimitScope}; a BYOK row serving a public endpoint is not a
 * bundled id and cannot be recognized here.
 */
export function isEgressScopedProvider(providerId: string | undefined): boolean {
  if (providerId === undefined) return false;
  return Object.hasOwn(EGRESS_SCOPED_PROVIDER_IDS, providerId.trim().toLowerCase());
}

/** Structured identifiers carried by an upstream error body, lowercased. */
function rateLimitIdentifiers(body: unknown, providerCode?: string): readonly string[] {
  const identifiers: string[] = [];
  if (providerCode) identifiers.push(providerCode);
  if (isRecord(body)) {
    const envelope = isRecord(body.error) ? body.error : body;
    for (const candidate of [envelope.code, envelope.type, body.code, body.type]) {
      if (typeof candidate === "string" && candidate.trim().length > 0) identifiers.push(candidate.trim());
    }
  }
  return identifiers.map((value) => value.toLowerCase());
}

/**
 * Classifies one 429 by what the upstream's own structured evidence says was
 * limited. Status alone is not evidence: a bare 429 is the caller's window
 * until something says otherwise, so it stays `account` rather than taking a
 * pool out of service on a guess.
 *
 * `presentsCredential` is the property that actually makes a limit
 * egress-scoped: a request with no credential gives upstream no identity to key
 * an allowance on, so it keys on the source address instead. Callers holding the
 * dispatched request pass what they sent; callers that only have a provider id
 * (a probe deciding whether to spend a unit, a wire-level error frame) omit it
 * and fall back to the bundled-id table, which is the same fact stated for the
 * catalog. A BYOK id is not in that table, which is exactly why the dispatch
 * path must pass the property rather than the id.
 */
export function classifyRateLimitScope(input: {
  readonly status: number;
  readonly providerId?: string;
  readonly providerCode?: string;
  readonly body?: unknown;
  readonly presentsCredential?: boolean;
}): UpstreamRateLimitScope {
  if (input.status === 529) return "provider";
  const identifiers = rateLimitIdentifiers(input.body, input.providerCode);
  if (identifiers.some((identifier) => Object.hasOwn(CAPACITY_SCOPE_IDENTIFIERS, identifier))) return "provider";
  const presentsCredential = input.presentsCredential ?? !isEgressScopedProvider(input.providerId);
  return presentsCredential ? "account" : "network";
}

/**
 * OpenCode Free's cap answers a structured `FreeUsageLimitError` with a
 * subscribe link and nothing an operator can act on: the model stays in the
 * catalog and the gateway has no account to fail over to. Say what the gateway
 * actually does about it instead of relaying the sales copy.
 */
const FREE_TIER_GATE_IDENTIFIER = "freeusagelimiterror";

/**
 * Renders a cooldown TTL as the operator reads it ("18h 7m").
 *
 * Minutes are rounded up because the gateway rounds the same way when it
 * arms the flag; rounding down would print a window that has already expired
 * by the time the message is read.
 */
function cooldownLabel(retryAfterMs: number | null | undefined): string | undefined {
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return undefined;
  }
  const totalMinutes = Math.ceil(retryAfterMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/**
 * `poolLeased` says whether this attempt actually held a pool slot, because the
 * cooldown sentence is a claim about an action the gateway takes and only a
 * pooled attempt takes it. A direct dial has no (pool, provider) pair to cool —
 * `flagPoolCooldown` is skipped for it — so asserting the cooldown there told
 * the operator a remedy was applied when nothing was. `undefined` means the
 * caller cannot say (a token exchange, a wire-level frame); the sentence then
 * stays, because removing the remedy from every caller that omits the flag
 * would hide it for the pooled case that is the common one.
 */
function openCodeFreeTierMessage(
  rateLimitScope: UpstreamRateLimitScope,
  identifiers: readonly string[],
  retryAfterMs: number | null | undefined,
  poolLeased: boolean | undefined,
): string | undefined {
  // Keyed on the *scope*, not the id: a BYOK row serving the same public
  // endpoint is refused by the same gate, and naming the remedy only for the
  // bundled id left that deployment reading raw sales copy.
  if (rateLimitScope !== "network") return undefined;
  if (!identifiers.includes(FREE_TIER_GATE_IDENTIFIER)) return undefined;
  // The header is the operator's only actionable number: the gateway applies
  // this TTL verbatim, so a message that omits it invites retries inside a
  // window that cannot succeed.
  const cooldown = cooldownLabel(retryAfterMs);
  const cooldownClause =
    poolLeased === false
      ? "This request dialed direct, so there is no proxy exit to cool; "
      : cooldown === undefined
        ? "The gateway cools this (pool, provider) pair so the next request leaves through a different exit; "
        : `The gateway cools this (pool, provider) pair for ${cooldown}, so the next request leaves through a different exit; `;
  return (
    "OpenCode Free usage limit reached (upstream 429 FreeUsageLimitError). The free allowance is " +
    "keyed on the egress address, so this proxy exit is spent, not the account — the endpoint " +
    "accepts only the public credential. " +
    cooldownClause +
    "when every exit is spent the request fails, and only a different egress network changes that. " +
    "Paid tier: `opencodego` serves the same MiMo-V2.6-Flash family."
  );
}

/** Converts one failed upstream response into the shared GatewayError contract. */
export async function mapUpstreamHttpError(
  response: Response,
  providerId: string,
  evidence: {
    readonly presentsCredential?: boolean;
    /**
     * Whether this dispatch actually held a proxy pool slot.
     *
     * Supplied by callers that hold the dispatch context, where
     * `network_pool_id` is set only when a slot was leased. Omitted by callers
     * that cannot know (a token exchange), which keeps the cooldown sentence
     * rather than silently dropping it for the pooled case.
     */
    readonly poolLeased?: boolean;
  } = {},
): Promise<never> {
  const text = await response.text().catch(() => "");
  let providerCode: string | undefined;
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(text);
    providerCode = upstreamProviderCode(parsedBody);
  } catch {
    parsedBody = undefined;
  }
  const identifiers = rateLimitIdentifiers(parsedBody, providerCode);
  const rateLimitScope = classifyRateLimitScope({
    status: response.status,
    providerId,
    ...(providerCode === undefined ? {} : { providerCode }),
    ...(evidence.presentsCredential === undefined
      ? {}
      : { presentsCredential: evidence.presentsCredential }),
    body: parsedBody,
  });
  // A named overflow outranks the status bucket: the upstream may send it as a
  // generic 400, where `invalid_request` told the client its syntax was wrong
  // and invited a byte-identical retry that could never fit. The envelope
  // status becomes 413 so a status-only client reads "too large" too, while
  // `providerStatus` below keeps the literal upstream status for diagnostics.
  const contextLength = isContextLengthFailure(parsedBody);
  const channelVerification = isChannelVerificationFailure(parsedBody, response.status);
  // A refusal of *media*, not of the credential. FreePi CLI answers a request
  // carrying an image with HTTP 403 `type=authentication_failed` and the
  // sentence "image input is not available for this account" — the status says
  // auth, the body says capability. Read as credential evidence, that one
  // image disabled an account that serves every text model fine, and the
  // operator lost the whole account to a per-request shape mismatch. Matched on
  // prose because these hosts put no stable code in the body.
  const capabilityDenial =
    (response.status === 400 || response.status === 403) &&
    CAPABILITY_DENIAL_PHRASES.test(extractUpstreamMessage(parsedBody ?? text));
  const xingchiClientPolicyDenial =
    response.status === 403 &&
    providerId.trim().toLowerCase() === "xingchi" &&
    XINGCHI_CLIENT_POLICY_PHRASES.test(extractUpstreamMessage(parsedBody ?? text));
  const structuredClientDenial =
    response.status === 403 &&
    (xingchiClientPolicyDenial || (providerCode !== undefined && Object.hasOwn(MODEL_SCOPED_DENIAL_CODES, providerCode.trim().toLowerCase())));
  // A 404 whose own body names a model miss is the one 404 that is retryable:
  // another account on this provider may serve the model, so the attempt loop
  // must be allowed to try it. Every other 404 keeps `invalid_request`.
  const modelNotFound =
    response.status === 404 && isModelNotFoundFailure(parsedBody ?? text);
  const code: GatewayErrorCode = capabilityDenial
    ? "capability_unsupported"
    : channelVerification
      ? "invalid_request"
      : contextLength
        ? "context_length_exceeded"
        : modelNotFound
          ? "model_not_found"
          : statusToGatewayErrorCode(response.status);
  // 400, not the upstream 403: the request shape was wrong for this route, and
  // the planner degrades the media part and re-plans. Reporting 403 told the
  // client its credential was rejected and invited a byte-identical retry.
  const status = capabilityDenial ? 400 : contextLength ? 413 : response.status;
  const extracted = extractUpstreamMessage(parsedBody ?? text);
  // Parsed before the message because the free-tier text states the cooldown
  // the gateway is about to apply; deriving it twice would let the two drift.
  const retryAfterMs = parseUpstreamBackoff(response.headers);
  const message = (
    channelVerification
      ? "CodeBuddy channel verification failed (11128 \"conversation id missing\"): the upstream gateway requires the X-Conversation-ID / X-Conversation-Request-ID / X-Conversation-Message-ID header family on every request. If this appears, the gate likely changed (e.g. a new required header)."
      : xingchiClientPolicyDenial
        ? `Unsupported client: ${extracted}`
        : response.status === 429
          ? openCodeFreeTierMessage(rateLimitScope, identifiers, retryAfterMs, evidence.poolLeased) ?? (extracted.length > 0 ? extracted : text.trim() || `Provider returned HTTP ${status}.`)
          : extracted.length > 0
            ? extracted
            : text.trim() || `Provider returned HTTP ${status}.`
  ).slice(0, MAX_UPSTREAM_ERROR_BYTES).replace(/[\r\n]+/g, " ");
  const requestId = upstreamRequestId(response.headers);
  // A spent free-tier allowance is attributed to the client handle the request
  // presented, so the retry has to present a different one. That decision
  // belongs to the adapter that owns the handle, not to this classifier, which
  // only reports what upstream's own structured body said. Keyed on the scope
  // for the same reason the message is: a BYOK row serving the public endpoint
  // spends its handle identically, and gating on the bundled id would leave
  // that deployment handing the spent handle to the next conversation.
  const freeTierAllowanceExhausted =
    response.status === 429 &&
    rateLimitScope === "network" &&
    identifiers.includes(FREE_TIER_GATE_IDENTIFIER);
  // These known client/model denials preserve the upstream 403 and message but
  // do not prove the account credential was rejected.
  throw new GatewayError(code, status, message, {
    providerId,
    providerStatus: response.status,
    ...(providerCode ? { providerCode } : {}),
    ...(requestId ? { upstreamRequestId: requestId } : {}),
    raw: text.slice(0, MAX_UPSTREAM_ERROR_BYTES).replace(/[\r\n]+/g, " "),
    ...(retryAfterMs === null || retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(response.status === 429 ? { rateLimitScope } : {}),
    ...(freeTierAllowanceExhausted ? { freeTierAllowanceExhausted: true } : {}),
    ...(capabilityDenial ? { capability: "image" } : {}),
    ...(response.status === 401 ||
    (response.status === 403 && !structuredClientDenial && !capabilityDenial)
      ? { credentialEvidence: true }
      : {}),
    ...(xingchiClientPolicyDenial ? { clientPolicyDenial: true } : {}),
  }, response.status === 407 ? "network" : "upstream");
}

const TITLE_PATTERN = /<title[^>]*>([\s\S]*?)<\/title>/i;
/** Extracts a bounded human-readable title or text excerpt from an HTML error page. */
export function extractHtmlTitle(html: string): string {
  const match = TITLE_PATTERN.exec(html);
  if (match?.[1]) {
    const title = match[1].replace(/\s+/g, " ").trim();
    if (title) return title;
  }
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Throws a typed transport error when an upstream returns an HTML error page. */
export async function throwIfHtmlResponse(response: Response): Promise<void> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) return;
  const body = await response.text().catch(() => "");
  const summary = body ? extractHtmlTitle(body) : `HTTP ${response.status}`;
  // The page came from the upstream (an edge proxy or the origin itself), so
  // it is an upstream failure: attributing it to `lianrouter` made the console
  // blame the gateway for a provider/edge response.
  throw new GatewayError(
    "transport_unavailable",
    502,
    `Upstream returned an HTML error page: ${summary}`.slice(0, 300),
    { upstreamStatus: response.status, contentType },
    "upstream",
  );
}

/** True when fallback routing should try another candidate. */
export function isRetryableFailure(error: unknown): boolean {
  return classifyUpstreamFailure(error).retryable;
}

/**
 * A refusal that is a statement about *this candidate*, not about the request.
 *
 * `acquirePoolSlot` refuses an unpooled candidate when the same plan carries a
 * pooled sibling for the same provider (`proxy_pool_unhealthy` /
 * `candidate_pool_missing`). The refusal is correct — that candidate must never
 * dial direct — but it says nothing about whether the request can be served:
 * the sibling it was refused *for* is the candidate that can serve it. The
 * attempt loop therefore skips such an attempt instead of letting it end the
 * request, because at the last index it otherwise did exactly that and replaced
 * the sibling's real failure with this refusal, so an operator saw
 * `candidate_pool_missing` for a request whose actual fault was a saturated or
 * cooling pool.
 *
 * Deliberately narrow. Only this one reason, on this one code, from the network
 * origin: `no_healthy_pool` (every configured pool unusable) and
 * `proxy_pool_capacity_exceeded` / `proxy_pool_cooldown` stay terminal-shaped,
 * because retrying an exhausted pool set is what those codes exist to prevent —
 * and a plan whose *only* candidate is refused still surfaces this error, since
 * there is nothing left to skip to.
 */
export function isCandidateScopedPoolRefusal(error: unknown): boolean {
  return (
    error instanceof GatewayError &&
    error.code === "proxy_pool_unhealthy" &&
    error.origin === "network" &&
    error.details.reason === "candidate_pool_missing"
  );
}

/**
 * Capped exponential backoff with full jitter for a zero-based attempt index.
 * The base and cap are operator-tunable (`LIANROUTER_FALLBACK_RETRY_BASE_MS`,
 * `LIANROUTER_FALLBACK_RETRY_CAP_MS`) and default to 100ms / 2000ms.
 */
export function fallbackRetryDelayMs(attemptIndex: number): number {
  const exp = Math.min(resolveFallbackRetryCapMs(), resolveFallbackRetryBaseMs() * 2 ** attemptIndex);
  return Math.random() * exp;
}

/** Sleeps until the delay expires or the request is aborted. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new GatewayError("transport_closed", 499, "request was cancelled"));
  if (ms <= 0) return Promise.resolve();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(new GatewayError("transport_closed", 499, "request was cancelled")); };
  signal.addEventListener("abort", onAbort, { once: true });
  return promise;
}
