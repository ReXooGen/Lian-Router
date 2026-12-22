// Account health: error classification, failure/success recording, recovery and cooldown sweeps.
import { and, desc, eq, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import type { LianRouterDatabase } from "../../persistence/postgres";
import { isRecord } from "../../protocol/primitives";
import { BUDDY_PROVIDER_IDS } from "../provider-metadata";
import { healthEvents, providerAccounts } from "../../persistence/schema";

import { parseProviderResetDuration, parseUpstreamBackoff } from "../../transport/failure-policy";
import {
  resolveAccountModelCapacityCooldownMs,
  resolveAccountQuotaCooldownMs,
  resolveAccountRateLimitCooldownMs,
  resolveAccountTransientCooldownMs,
  resolveAccountUnclassifiedCooldownMs,
} from "../../config";
// ===== health/constants.ts =====
/**
 * Account status is authoritative for routing: degraded accounts remain
 * excluded until an explicit success/recovery transition clears the state.
 *
 * Every delay below is a *fallback*: an upstream `Retry-After`/reset header or
 * a duration stated in the provider message always wins. They are read through
 * `src/config.ts` so an operator can tune the health machine without a code
 * change (`LIANROUTER_ACCOUNT_*_COOLDOWN_MS`).
 */
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = resolveAccountRateLimitCooldownMs;
// Fallback when the error states no usable duration: deliberately short (1h,
// not 24h) — quota state is re-probed on the next failure, so an unknown
// reset cadence self-corrects instead of parking the account for a day.
const DEFAULT_QUOTA_COOLDOWN_MS = resolveAccountQuotaCooldownMs;
const MODEL_CAPACITY_COOLDOWN_MS = resolveAccountModelCapacityCooldownMs;
const TRANSIENT_ERROR_COOLDOWN_MS = resolveAccountTransientCooldownMs;
/**
 * 12ZX answers HTTP 403 `INSUFFICIENT_BALANCE` ("Insufficient account balance")
 * sporadically while the account's balance and key expiry are healthy; its own
 * request log records those calls as "result temporarily unconfirmed" with
 * zero quota charged. A full 1h quota cooldown parked both accounts on the
 * first bad response and every later request read `503 ... no available
 * account (2 candidate(s) unusable: cooldown)`. Keep the exclusion brief so a
 * single vendor hiccup costs seconds, not an hour.
 */
const ZX_TRANSIENT_QUOTA_COOLDOWN_MS = 60_000;
/**
 * 12ZX allows one in-flight request per account and answers overlapping calls
 * with 429 `并发请求过多，当前账户总并发上限为 1`. That clears the moment
 * the sibling request finishes, so it must not use the 15-minute generic
 * rate-limit backoff.
 */
const ZX_CONCURRENCY_COOLDOWN_MS = 2_000;
/**
 * Backoff for a failure no rule matched. Short on purpose: an unclassified
 * error is more likely a new upstream shape than a broken account, so the
 * account returns to rotation quickly instead of parking in `degraded`.
 */
const UNCLASSIFIED_COOLDOWN_MS = resolveAccountUnclassifiedCooldownMs;
/**
 * xAI Grok Build's free tier resets on a rolling 24-hour window, so its
 * exhaustion is a full-day quota cooldown — never the generic 1h fallback and
 * never `degraded` (a degraded row is a transport-shaped fault, and treating a
 * free-tier wall as one let the account re-enter rotation inside the window).
 */
const GROK_QUOTA_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/**
 * The buddy family (CodeBuddy `cb`/`cbcn`, WorkBuddy) answers a content-policy
 * rejection with HTTP 403 code `11140` ("request illegal" / "did not pass the
 * safety review"). Unlike a normal one-off content filter, the account stays
 * blocked for *every* subsequent invocation until the upstream cools off, so
 * the account is parked for a long cooldown instead of being left in rotation
 * to fail every request. It is a cooldown, not `disabled`: the credential is
 * valid and the block clears on its own, so an operator does not have to
 * re-enable it by hand.
 */
const POLICY_BLOCK_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * How long a ZCode Start Plan suspension keeps its account out of rotation.
 *
 * A vendor suspension is lifted by support, not by waiting, so the cooldown is
 * not a retry timer — it is the window before the account is offered to routing
 * again. A week is short enough that a cleared flag comes back on its own and
 * long enough that a still-flagged account is not retried into a wall every
 * hour. `sweepExpiredCooldowns` returns it to `active` at the deadline, so a
 * re-check happens automatically and the operator never has to flip a row.
 */
const ZCODE_PLAN_SUSPENSION_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
/** Providers whose `11140` policy block parks the account for a long cooldown. */

// ===== health/account-recorder.ts =====
export interface AccountHealthEventRecord {
  readonly id: string;
  readonly accountId: string;
  readonly fromStatus: string | null;
  readonly toStatus: string;
  readonly reason: string | null;
  readonly errorCategory: string | null;
  readonly createdAt: string;
}

export type AccountErrorCategory =
  | "quota_exhausted"
  | "rate_limit_transient"
  | "model_capacity"
  | "auth_invalidated"
  | "policy_blocked"
  | "server_error"
  | "timeout"
  | "unknown";
export type AccountFailureOrigin = "gateway" | "upstream" | "network";
export type AccountFailureScope =
  | "account"
  | "provider"
  | "model"
  | "pool"
  | "tenant"
  | "request"
  | "network"
  | "unknown";

export interface AccountFailureEvidence {
  readonly origin?: AccountFailureOrigin;
  readonly scope?: AccountFailureScope;
  readonly credentialKind?: string;
  readonly providerCode?: string;
  readonly credentialEvidence?: boolean;
  readonly retryAfterMs?: number;
  readonly statusCode?: number | null;
  readonly headers?: Headers | Record<string, string> | null;
  readonly modelId?: string;
  /**
   * Provider that produced the failure. Used only for the one
   * provider-family-specific policy rule (the buddy family's `11140`
   * content-policy block), never to broaden what disables an account.
   */
  readonly providerId?: string;
}

export interface AccountErrorClassification {
  readonly category: AccountErrorCategory;
  readonly status: "cooldown" | "disabled" | "degraded";
  readonly cooldownMs: number;
  readonly reason: string;
  readonly retryAt: Date | null;
  readonly mutatesAccount: boolean;
}


export function classifyAccountError(
  error: unknown,
  options?: AccountFailureEvidence,
): AccountErrorClassification {
  const errorRecord = isRecord(error) ? error : undefined;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : typeof errorRecord?.message === "string"
          ? errorRecord.message
          : String(error ?? "Unknown error");
  const lower = message.toLowerCase();
  const statusCode =
    options?.statusCode ??
    (typeof errorRecord?.status === "number" ? errorRecord.status : null);
  const origin = options?.origin ?? "gateway";
  const scope = options?.scope ?? "unknown";
  const accountEvidence =
    options?.credentialEvidence === true ||
    (options?.origin === "upstream" && options.scope === "account");
  const canMutate = origin === "upstream" && scope === "account" && accountEvidence;
  const providerCode = options?.providerCode?.toLowerCase() ?? "";

  const getHeader = (name: string): string | null => {
    const headers = options?.headers;
    if (!headers) return null;
    if ("get" in headers && typeof headers.get === "function") return headers.get(name);
    const wanted = name.toLowerCase();
    const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === wanted);
    return entry?.[1] ?? null;
  };

  const headerCooldown =
    options?.retryAfterMs ??
    parseUpstreamBackoff({ get: getHeader });
  const messageCooldown = parseProviderResetDuration(message);
  const reason = (prefix: string): string => `${prefix}: ${message.slice(0, 160)}`;
  const result = (
    category: AccountErrorCategory,
    status: AccountErrorClassification["status"],
    cooldownMs: number,
    retryAt: Date | null,
    explanation: string,
    mutatesAccount = canMutate,
  ): AccountErrorClassification => ({
    category,
    status,
    cooldownMs,
    reason: explanation,
    retryAt,
    mutatesAccount,
  });

  // Quota-shaped provider codes/messages (e.g. xAI's
  // `subscription:free-usage-exhausted`) must win over the 401/403 auth
  // branch below: an exhausted free tier is quota exhaustion with a
  // cooldown, never a dead credential.
  // ZCode's plan lane answers `405 {"code":3012}` for two different verdicts
  // that must not share one classification:
  //
  //  - "This client is not supported. Please use the official ZCode client."
  //    — the request shape did not satisfy the desktop client's attestation
  //    gate. The credential is fine and the account is fine; only our replay
  //    is refused. Disabling the account for that throws away a working
  //    credential because our headers were wrong.
  //  - "Your account has been suspended for misusing the Start Plan, such as
  //    proxying it to non-ZCode clients." — a per-account vendor flag. The
  //    credential authenticates; the account is parked upstream. It must leave
  //    rotation (cooldown) so routing stops selecting it, but it must never be
  //    `disabled`: that state is reserved for a rejected credential, and an
  //    operator re-login cannot lift a vendor suspension.
  //
  // Measured on one batch of seven accounts: three answered "not supported"
  // and four answered "suspended", so the sentence — not the code — is the
  // discriminator.
  const zcodePlanGate = providerCode === "3012" || lower.includes("misusing the start plan");
  if (zcodePlanGate) {
    const suspended = lower.includes("suspended") || lower.includes("misusing the start plan");
    if (suspended) {
      return result(
        "policy_blocked",
        "cooldown",
        ZCODE_PLAN_SUSPENSION_COOLDOWN_MS,
        new Date(Date.now() + ZCODE_PLAN_SUSPENSION_COOLDOWN_MS),
        reason("Provider suspended the Start Plan for this account"),
        origin === "upstream",
      );
    }
    return result(
      "policy_blocked",
      "degraded",
      UNCLASSIFIED_COOLDOWN_MS(),
      new Date(Date.now() + UNCLASSIFIED_COOLDOWN_MS()),
      reason("Provider refused the client shape (not a credential or quota failure)"),
      false,
    );
  }
  const quotaSignal =
    statusCode === 402 ||
    providerCode === "insufficient_quota" ||
    providerCode === "quota_exceeded" ||
    providerCode === "subscription:free-usage-exhausted" ||
    // 12ZX answers a depleted account with HTTP 403 + code
    // INSUFFICIENT_BALANCE ("Insufficient account balance"). That is a
    // funding/quota verdict, not a rejected credential: disabling the account
    // threw away the vendor session link and left the provider with zero
    // usable accounts until an operator re-enabled it manually.
    providerCode === "insufficient_balance" ||
    lower.includes("insufficient_balance") ||
    lower.includes("insufficient account balance") ||
    lower.includes("insufficient_quota") ||
    lower.includes("quota_exceeded") ||
    lower.includes("quota used up") ||
    lower.includes("quota exhausted") ||
    lower.includes("quota exceeded") ||
    lower.includes("usage_limit_reached") ||
    lower.includes("usage-exhausted") ||
    lower.includes("usage_exhausted") ||
    lower.includes("usage exhausted") ||
    lower.includes("free-usage") ||
    lower.includes("free usage") ||
    lower.includes("exceeded your current quota") ||
    lower.includes("balance exhausted") ||
    lower.includes("insufficient balance") ||
    lower.includes("out of credits") ||
    lower.includes("spending limit") ||
    // AutoClaw/Z.ai refuse an exhausted free tier with "GLM-5.4 free quota
    // used up. Subscribe to a membership to continue." — a quota verdict that
    // names no auth condition at all. It used to fall through to the auth
    // branch because the 403 it arrives on plus account evidence read as a
    // rejected credential, which disabled every AutoClaw account the moment
    // one model's free allowance ran out.
    lower.includes("subscribe to a membership") ||
    lower.includes("upgrade your plan") ||
    lower.includes("membership to continue");
  // A deterministic content-policy rejection is NOT credential invalidation.
  // CodeBuddy returns HTTP 403 with provider code 11140 ("request illegal",
  // "did not pass the safety review") — refreshing the token cannot change
  // that outcome and the account itself is healthy, so it must never flip the
  // account to auth_invalidated/disabled. Only real auth signals do.
  //
  // Code 11128 is a *different* rejection that shares the same "request
  // illegal" wording: the intl gateway's channel-verification gate, which
  // fails when the request lacks the official client's `X-Conversation-*`
  // header family. That is a gateway-side request-shape bug, not a policy
  // block, so it must not park a healthy account for a day while the real
  // fix is in the headers we send.
  const channelVerification =
    providerCode === "11128" ||
    lower.includes("channel verification") ||
    lower.includes("official client") ||
    lower.includes("first message is not system prompt");
  const policyRejection =
    !channelVerification &&
    (providerCode === "11140" ||
      lower.includes("safety review") ||
      lower.includes("content did not pass") ||
      lower.includes("request illegal") ||
      lower.includes("content blocked"));
  // ...but on the buddy family a policy block is not a one-off rejection: the
  // account keeps failing every invocation until the upstream lifts it. Park
  // the account for a long cooldown (never `disabled`) so routing stops
  // selecting it instead of retrying into the same wall.
  const policyBlock =
    policyRejection &&
    options?.providerId !== undefined &&
    BUDDY_PROVIDER_IDS.has(options.providerId.toLowerCase());
  if (policyBlock) {
    return result(
      "policy_blocked",
      "cooldown",
      POLICY_BLOCK_COOLDOWN_MS,
      new Date(Date.now() + POLICY_BLOCK_COOLDOWN_MS),
      reason("Provider content-policy block"),
      origin === "upstream",
    );
  }
  // A hosted-tool failure is a per-request outcome of the provider's own
  // server-side tool (web search, x search, web fetch), not evidence about the
  // credential or the account's quota. Some providers surface it as 403, which
  // would otherwise look like an auth signal — refreshing the token cannot fix
  // a search backend, so it must never disable the account.
  const hostedToolFailure =
    lower.includes("web_search") ||
    lower.includes("web search") ||
    lower.includes("web_search_preview") ||
    lower.includes("x_search") ||
    lower.includes("web_fetch") ||
    lower.includes("tool invocation") ||
    lower.includes("tool call failed") ||
    lower.includes("search backend");
  const authSignal =
    !quotaSignal &&
    !policyRejection &&
    !hostedToolFailure &&
    (providerCode === "authentication_failed" ||
      lower.includes("invalid_api_key") ||
      lower.includes("incorrect api key") ||
      lower.includes("invalid token") ||
      lower.includes("token revoked") ||
      lower.includes("reauthorization required") ||
      lower.includes("account deactivated") ||
      ((statusCode === 401 || statusCode === 403) && accountEvidence));
  if (authSignal) {
    const oauthRecovery =
      options?.credentialKind === "oauth" &&
      (lower.includes("expired") || lower.includes("refresh"));
    const cooldownMs = oauthRecovery ? 5 * 60 * 1000 : 0;
    return result(
      "auth_invalidated",
      oauthRecovery ? "cooldown" : "disabled",
      cooldownMs,
      oauthRecovery ? new Date(Date.now() + cooldownMs) : null,
      reason(oauthRecovery ? "OAuth credential requires refresh" : "Provider credential rejected"),
      canMutate,
    );
  }

  if (quotaSignal) {
    // xAI Grok Build's free tier resets on a rolling 24-hour window. Its
    // exhaustion is a full-day cooldown even when the provider states no
    // duration (the live 429 carries only the provider code), so it must not
    // fall back to the generic 1h default — and never `degraded`, which would
    // let the account back into rotation inside the window.
    const grokFreeTier =
      providerCode === "subscription:free-usage-exhausted" ||
      providerCode.startsWith("subscription:") ||
      lower.includes("free-usage") ||
      lower.includes("free usage") ||
      lower.includes("included free usage") ||
      lower.includes("rolling 24-hour") ||
      lower.includes("rolling 24 hour");
    const statedCooldown = messageCooldown ?? headerCooldown;
    const providerId = options?.providerId?.trim().toLowerCase() ?? "";
    const zxTransientBalance =
      providerId === "zx" &&
      (providerCode === "insufficient_balance" ||
        lower.includes("insufficient_balance") ||
        lower.includes("insufficient account balance"));
    const cooldownMs = grokFreeTier
      ? Math.max(statedCooldown ?? 0, GROK_QUOTA_COOLDOWN_MS)
      : zxTransientBalance
        ? Math.min(statedCooldown ?? ZX_TRANSIENT_QUOTA_COOLDOWN_MS, ZX_TRANSIENT_QUOTA_COOLDOWN_MS)
        : (statedCooldown ?? DEFAULT_QUOTA_COOLDOWN_MS());
    // The caller records against the concrete account that just failed
    // upstream, so a provider-scoped quota error still cools THAT account
    // down (enables fallback to the next account). Local-origin quota must
    // never mutate an upstream account.
    return result(
      "quota_exhausted",
      "cooldown",
      cooldownMs,
      new Date(Date.now() + cooldownMs),
      reason("Provider quota exhausted"),
      origin === "upstream",
    );
  }

  const rateSignal =
    statusCode === 429 ||
    providerCode === "rate_limit_exceeded" ||
    lower.includes("rate_limit") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("requests per minute") ||
    lower.includes("tokens per minute") ||
    lower.includes("tpm limit") ||
    lower.includes("rpm limit");
  if (rateSignal) {
    // A concurrency-ceiling rejection clears the instant the overlapping
    // request finishes; a 15-minute cooldown for it parked the only working
    // model. Scope the short backoff to messages that actually name a
    // concurrency / upstream-busy condition.
    // Xingchi's shared gateway answers a full queue with 429
    // `gateway_queue_full` / "Too many pending requests, please retry later".
    // That is a momentary backlog, not an account's 15-minute window: cooling
    // every account for 15m turned one burst into "5 candidate(s) unusable".
    const concurrencyLimited =
      /并发|concurren|当前请求较多|too many concurrent|gateway_queue_full|too many pending|pending requests/i.test(
        message,
      ) || providerCode === "gateway_queue_full";
    const cooldownMs = concurrencyLimited
      ? Math.min(headerCooldown ?? ZX_CONCURRENCY_COOLDOWN_MS, ZX_CONCURRENCY_COOLDOWN_MS)
      : headerCooldown ?? messageCooldown ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS();
    // Same per-account reasoning as quota above: the failing account (or
    // its model, when modelId is present) backs off so routing tries the
    // next candidate instead of hammering the same key.
    return result(
      "rate_limit_transient",
      "cooldown",
      cooldownMs,
      new Date(Date.now() + cooldownMs),
      reason("Provider rate limit"),
      origin === "upstream",
    );
  }

  const capacitySignal =
    statusCode === 503 ||
    statusCode === 529 ||
    providerCode === "model_capacity" ||
    lower.includes("model overloaded") ||
    lower.includes("capacity exceeded") ||
    lower.includes("temporarily unavailable");
  if (capacitySignal) {
    const cooldownMs = headerCooldown ?? messageCooldown ?? MODEL_CAPACITY_COOLDOWN_MS();
    // Capacity is a property of one model: "gemini-4-hydrogen-medium is
    // overloaded" says nothing about the other models this account serves.
    // The old guard also required `scope === "account"`, but a capacity
    // failure is routinely reported with provider scope — which cooled the
    // WHOLE account and made every sibling model unavailable for the same
    // window even though only one model was saturated. Whenever the caller
    // names the model, cool the pair, never the account.
    const modelScopedMutation = origin === "upstream" && options?.modelId !== undefined;
    return result(
      "model_capacity",
      "cooldown",
      cooldownMs,
      new Date(Date.now() + cooldownMs),
      reason("Provider model capacity"),
      modelScopedMutation,
    );
  }

  const serverSignal =
    (statusCode !== null &&
      ((statusCode >= 500 && statusCode <= 504) || (statusCode >= 520 && statusCode <= 524))) ||
    lower.includes("timeout") ||
    lower.includes("abort") ||
    lower.includes("econnrefused") ||
    lower.includes("fetch failed");
  if (serverSignal) {
    // `degraded` still needs a `retryAt`: `sweepExpiredCooldowns` selects on
    // `cooldownUntil IS NOT NULL`, so a degraded row with a null deadline is
    // never swept back to `active` and stays visibly unhealthy until an
    // operator restores it by hand.
    return result(
      lower.includes("timeout") ? "timeout" : "server_error",
      "degraded",
      TRANSIENT_ERROR_COOLDOWN_MS(),
      new Date(Date.now() + TRANSIENT_ERROR_COOLDOWN_MS()),
      reason(`Provider ${statusCode ?? "network"} failure`),
      false,
    );
  }

  // Same reasoning as above, with the shortest backoff: an unmapped failure
  // must still be retried automatically rather than parked forever.
  return result(
    "unknown",
    "degraded",
    UNCLASSIFIED_COOLDOWN_MS(),
    new Date(Date.now() + UNCLASSIFIED_COOLDOWN_MS()),
    reason("Unclassified provider failure"),
    false,
  );
}


/** Persists one classified failure to the account row and appends a health event. */
async function persistAccountFailure(
  db: LianRouterDatabase,
  accountId: string,
  error: unknown,
  options?: AccountFailureEvidence,
): Promise<AccountErrorClassification | null> {
  const classification = classifyAccountError(error, options);
  if (!classification.mutatesAccount) return classification;

  const persist = async (client: LianRouterDatabase): Promise<AccountErrorClassification | null> => {
    const accountRows = await client
      .select()
      .from(providerAccounts)
      .where(eq(providerAccounts.id, accountId))
      .limit(1);
    const account = accountRows[0];
    if (!account || account.status === "disabled") return null;

    const fromStatus = account.status;
    const now = new Date();

    const modelId = options?.modelId;
    const isThrottle =
      classification.category === "rate_limit_transient" ||
      classification.category === "model_capacity";
    const shouldModelCooldown = modelId !== undefined && isThrottle;

    if (shouldModelCooldown) {
      const existing = (account.modelCooldowns as Record<string, string> | null) ?? {};
      // `status`/`cooldownUntil` stay untouched: only this (account, model)
      // pair backs off, and the account remains routable for every other model.
      // The error fields ARE written, because they are what provider detail and
      // the health dialog read to explain *why* a model is cooling — without
      // them the row showed "1 model cooling" with no reason at all.
      await client
        .update(providerAccounts)
        .set({
          modelCooldowns: {
            ...existing,
            [modelId]: classification.retryAt?.toISOString() ?? new Date(Date.now() + classification.cooldownMs).toISOString(),
          },
          lastError: classification.reason,
          lastErrorCategory: classification.category,
          lastErrorAt: now,
        })
        .where(eq(providerAccounts.id, accountId));
    } else {
      await client
        .update(providerAccounts)
        .set({
          status: classification.status,
          consecutiveFailures: sql`${providerAccounts.consecutiveFailures} + 1`,
          lastError: classification.reason,
          lastErrorCategory: classification.category,
          lastErrorAt: now,
          cooldownUntil: classification.retryAt,
        })
        .where(eq(providerAccounts.id, accountId));
    }

    if (typeof client.insert === "function") {
      await client.insert(healthEvents).values({
        entityKind: "account",
        accountId,
        fromStatus: fromStatus as "active" | "degraded" | "cooldown" | "disabled",
        toStatus: classification.status,
        reason: classification.reason,
        errorCategory: classification.category,
        createdAt: now,
      });
    }
    return classification;
  };

  try {
    // Kept as a capability probe, not a correctness guard: this function is
    // reachable with a partially-implemented database handle (the dispatch
    // tests pass a narrow double), and a transaction is an optimization here,
    // not a requirement — the same writes are correct without one.
    if (typeof db.transaction === "function") {
      return await db.transaction((tx) => persist(tx as LianRouterDatabase));
    }
    return await persist(db);
  } catch {
    return null;
  }
}

/**
 * Clears failure state after a successful dispatch; true when the account
 * changed.
 *
 * `modelId` is the model the success proves healthy. A per-model cooldown is
 * an exclusion of one (account, model) pair, so a success on that pair must
 * drop exactly that key — this is what makes a passing probe clear the very
 * state that made `/v1` answer `accounts_unavailable`. Other models' entries
 * are left alone: success on model B says nothing about model A's limit.
 */
async function persistAccountSuccess(
  db: LianRouterDatabase,
  accountId: string,
  modelId?: string,
): Promise<boolean> {
  const mutate = async (client: LianRouterDatabase): Promise<boolean> => {
    const rows = await client
      .select()
      .from(providerAccounts)
      .where(eq(providerAccounts.id, accountId))
      .limit(1);
    const account = rows[0];
    if (!account || account.status === "disabled") return false;
    const fromStatus = account.status;
    const existingCooldowns = (account.modelCooldowns as Record<string, string> | null) ?? {};
    const clearsModelCooldown = modelId !== undefined && existingCooldowns[modelId] !== undefined;
    const hadFailures =
      (account.consecutiveFailures ?? 0) > 0 ||
      account.status !== "active" ||
      account.cooldownUntil !== null ||
      clearsModelCooldown;
    const now = new Date();
    await client
      .update(providerAccounts)
      .set({
        status: "active",
        consecutiveFailures: 0,
        cooldownUntil: null,
        lastSuccessAt: now,
        ...(clearsModelCooldown
          ? {
              modelCooldowns: Object.fromEntries(
                Object.entries(existingCooldowns).filter(([key]) => key !== modelId),
              ),
            }
          : {}),
        ...(hadFailures ? { lastRecoveredAt: now } : {}),
      })
      .where(eq(providerAccounts.id, accountId));
    if (hadFailures && typeof client.insert === "function") {
      await client.insert(healthEvents).values({
        entityKind: "account",
        accountId,
        fromStatus: fromStatus as "active" | "degraded" | "cooldown" | "disabled",
        toStatus: "active",
        reason: "Request dispatched successfully",
        errorCategory: null,
        createdAt: now,
      });
    }
    return hadFailures;
  };
  try {
    if (typeof db.transaction === "function") {
      return await db.transaction((tx) => mutate(tx as LianRouterDatabase));
    }
    return await mutate(db);
  } catch {
    return false;
  }
}

/** Operator-initiated recovery: forces the account back to active and logs the transition. */
async function persistAccountRecovery(
  db: LianRouterDatabase,
  accountId: string,
  reason: string,
): Promise<boolean> {
  const recover = async (client: LianRouterDatabase): Promise<boolean> => {
    const accountRows = await client
      .select()
      .from(providerAccounts)
      .where(eq(providerAccounts.id, accountId))
      .limit(1);
    const account = accountRows[0];
    if (!account) return false;
    const fromStatus = account.status;
    const now = new Date();
    await client
      .update(providerAccounts)
      .set({
        status: "active",
        consecutiveFailures: 0,
        cooldownUntil: null,
        lastRecoveredAt: now,
        // Recovery is the operator asserting the account works now, so it must
        // clear EVERY routing exclusion, not just the account-wide ones. A
        // per-model cooldown entry excludes the (account, model) pair in
        // `route-catalog.ts`, so leaving it behind kept the account blocked for
        // that model through `/v1` even though the account read `active` and a
        // direct probe (which addresses the account by id, bypassing routing
        // eligibility) succeeded. Clearing the error fields for the same reason:
        // a stale reason on a recovered row misreports the current state.
        modelCooldowns: {},
        lastError: null,
        lastErrorCategory: null,
        lastErrorAt: null,
      })
      .where(eq(providerAccounts.id, accountId));
    if (typeof client.insert === "function") {
      await client.insert(healthEvents).values({
        entityKind: "account",
        accountId,
        fromStatus: fromStatus as "active" | "degraded" | "cooldown" | "disabled",
        toStatus: "active",
        reason,
        errorCategory: null,
        createdAt: now,
      });
    }
    return true;
  };
  try {
    if (typeof db.transaction === "function") {
      return await db.transaction((tx) => recover(tx as LianRouterDatabase));
    }
    return await recover(db);
  } catch {
    return false;
  }
}

/** Recovers accounts whose cooldown elapsed and prunes expired per-model keys. */
async function sweepExpiredCooldownsFor(db: LianRouterDatabase): Promise<number> {
  const recover = async (client: LianRouterDatabase): Promise<number> => {
    const now = new Date();
    const nowIso = now.toISOString();
    const expired = await client
      .select({
        id: providerAccounts.id,
        status: providerAccounts.status,
      })
      .from(providerAccounts)
      .where(
        and(
          or(
            eq(providerAccounts.status, "cooldown"),
            eq(providerAccounts.status, "degraded"),
          ),
          isNotNull(providerAccounts.cooldownUntil),
          lte(providerAccounts.cooldownUntil, now),
        ),
      );
    if (expired.length > 0) {
      await client
        .update(providerAccounts)
        .set({
          status: "active",
          consecutiveFailures: 0,
          cooldownUntil: null,
          lastRecoveredAt: now,
        })
        .where(inArray(providerAccounts.id, expired.map((account) => account.id)));
      if (typeof client.insert === "function") {
        for (let offset = 0; offset < expired.length; offset += 500) {
          await client.insert(healthEvents).values(
            expired.slice(offset, offset + 500).map((account) => ({
              entityKind: "account" as const,
              accountId: account.id,
              fromStatus: account.status,
              toStatus: "active" as const,
              reason: "Cooldown period elapsed — auto-recovered",
              errorCategory: null,
              createdAt: now,
            })),
          );
        }
      }
    }

    // Prune per-model cooldowns: remove entries whose ISO timestamp has passed.
    //
    // One set-based UPDATE rather than a SELECT followed by an UPDATE per row.
    // The per-row form issued one statement per account holding any cooldown —
    // on a deployment where many accounts are throttled at once that is the
    // sweep's dominant cost, and it all runs inside this transaction, holding
    // its locks for the whole pass. Recomputing the object in SQL does the same
    // work in one statement.
    //
    // `jsonb_typeof(...) = 'object'` guards the shape the same way the old
    // `typeof raw !== "object"` check did: a malformed value must not abort the
    // whole sweep. `IS DISTINCT FROM` keeps the update from rewriting rows it
    // did not change, so the returned row count is the number of accounts whose
    // cooldown set actually shrank — the same thing the loop counted.
    const pruned = await client
      .update(providerAccounts)
      .set({
        modelCooldowns: sql`COALESCE(
          (SELECT jsonb_object_agg(entry.key, entry.value)
           FROM jsonb_each_text(${providerAccounts.modelCooldowns}) AS entry
           WHERE entry.value > ${nowIso}),
          '{}'::jsonb
        )`,
      })
      .where(
        sql`jsonb_typeof(${providerAccounts.modelCooldowns}) = 'object'
          AND ${providerAccounts.modelCooldowns} IS DISTINCT FROM COALESCE(
            (SELECT jsonb_object_agg(entry.key, entry.value)
             FROM jsonb_each_text(${providerAccounts.modelCooldowns}) AS entry
             WHERE entry.value > ${nowIso}),
            '{}'::jsonb
          )`,
      );
    return expired.length + (pruned.rowCount ?? 0);
  };
  try {
    if (typeof db.transaction === "function") {
      return await db.transaction((tx) => recover(tx as LianRouterDatabase));
    }
    return await recover(db);
  } catch {
    return 0;
  }
}

export async function recordAccountFailure(
  db: LianRouterDatabase,
  accountId: string,
  error: unknown,
  options?: AccountFailureEvidence,
): Promise<AccountErrorClassification | null> {
  return persistAccountFailure(db, accountId, error, options);
}

export async function recordAccountSuccess(
  db: LianRouterDatabase,
  accountId: string,
  modelId?: string,
): Promise<boolean> {
  return persistAccountSuccess(db, accountId, modelId);
}

/**
 * Single attempt health reporter: one home for the success/failure writes
 * every dispatch attempt ends with. Success records recovery; failure
 * records with caller-supplied evidence (origin/scope classification plus
 * model id). A mutating write invalidates the route snapshot so the next
 * plan sees fresh health. Never throws — health must not fail requests.
 */
export interface AttemptHealthReport {
  readonly accountId: string | undefined;
  readonly modelId?: string;
  readonly error?: unknown;
  readonly evidence?: AccountFailureEvidence;
  readonly snapshotService?: { invalidate(): unknown };
}

export async function reportAttemptOutcome(
  db: LianRouterDatabase,
  report: AttemptHealthReport,
): Promise<void> {
  if (!report.accountId) return;
  if (report.error === undefined) {
    const recovered = await recordAccountSuccess(db, report.accountId, report.modelId).catch(() => false);
    if (recovered) await report.snapshotService?.invalidate();
    return;
  }
  const classification = await recordAccountFailure(db, report.accountId, report.error, {
    ...report.evidence,
    ...(report.modelId === undefined ? {} : { modelId: report.modelId }),
  }).catch(() => null);
  if (classification?.mutatesAccount) await report.snapshotService?.invalidate();
}

export async function recoverAccount(
  db: LianRouterDatabase,
  accountId: string,
  reason = "manual_operator_recovery",
): Promise<boolean> {
  return persistAccountRecovery(db, accountId, reason);
}

export async function sweepExpiredCooldowns(db: LianRouterDatabase): Promise<number> {
  return sweepExpiredCooldownsFor(db);
}
export async function listAccountHealthEvents(
  db: LianRouterDatabase,
  accountId: string,
  limit = 50,
): Promise<readonly AccountHealthEventRecord[]> {
  try {
    const rows = await db
      .select()
      .from(healthEvents)
      .where(and(eq(healthEvents.entityKind, "account"), eq(healthEvents.accountId, accountId)))
      .orderBy(desc(healthEvents.createdAt))
      .limit(limit);

    return rows.map((r) => ({
      id: r.id,
      accountId: r.accountId as string,
      fromStatus: r.fromStatus,
      toStatus: r.toStatus,
      reason: r.reason,
      errorCategory: r.errorCategory,
      createdAt: r.createdAt.toISOString(),
    }));
  } catch {
    return [];
  }
}
