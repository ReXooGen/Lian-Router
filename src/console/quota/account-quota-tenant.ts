import { t } from "elysia";
import type { Elysia } from "elysia";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { providerAccounts, providers } from "../../persistence/schema";
import { providerDisplayName } from "../../providers/provider-metadata";
import { requireTenantScope } from "../shared/errors";
// AutoClaw's facade resets its daily tasks on the vendor's local day, not UTC:
// measured 2026-11-15, a claim landed 04:58 WIB while the UTC marker still read
// done. The autoclaw branches key the ledger on the vendor's day instead.
import {
  claimAutoClawCheckin,
  fetchAutoClawExpirySummary,
  fetchAutoClawLedger,
  fetchAutoClawWallet,
  reportAutoClawActivity,
  type AutoClawLedgerDirection,
} from "../../providers/integrations/autoclaw/autoclaw-credits";
import {
  GLOBAL_QUOTA_LENS,
  getCachedQuotaEntries,
  getCachedQuotaEntry,
  invalidateQuotaCache,
} from "./quota-cache";
import {
  QUOTA_REFRESH_TIMEOUT_MS,
  refreshAccountQuota,
  signalFetch,
  timeoutSignal,
  type QuotaRefreshDeps,
  type QuotaRefreshFailureCode,
} from "./quota-refresh";
import type { ProviderId } from "../../providers/provider-registry";
import {
  DAILY_CHECKIN_PROVIDER_IDS,
  checkinDayKeyFor,
  ledgerKey,
} from "../../workers/daily-checkin";
import {
  fetchBuddyActivityReport,
  fetchDailyCheckin,
  fetchDailyCheckinStatus,
  type BuddyActivityReportResult,
  type DailyCheckinResult,
} from "../../providers/integrations/buddy/buddy-checkin";
import { buddyAccountUid } from "../../providers/integrations/buddy/buddy-oauth-shared";
import { summarizeBuddyQuota } from "./buddy-balance-summary";
import { fetchWorkBuddyEvents } from "./buddy-events";
import { fetchAutoClawEvents } from "./autoclaw-events";
import {
  claimZcodePlan,
  fetchZcodeClaimVerificationConfig,
  listZcodeClaims,
} from "../../providers/integrations/zcode/zcode-claim";
import {
  claimCheckin as claimXingchiCheckin,
  listSessions as listXingchiSessions,
  persistLinkedSession as persistXingchiSession,
  readCheckinState as readXingchiCheckinState,
  readProfile as readXingchiProfile,
  refreshAccount as refreshXingchiAccount,
} from "../../providers/integrations/xingchi/xingchi-session";
import { readXingchiAccountStats } from "../../providers/integrations/xingchi/xingchi-stats";
import {
  readXingchiBalanceSnapshot,
  recordXingchiLiveRead,
  writeXingchiBalanceSnapshot,
} from "../../providers/integrations/xingchi/xingchi-balance-snapshot";
import { mergeXingchiAccounts, sumUniqueXingchiBalance } from "../../providers/integrations/xingchi/xingchi-account-list";
import { runXingchiCheckinPass } from "./xingchi-checkin-pass";
import {
  createXingchiLiveHydrator,
  type XingchiSessionToken,
} from "../../providers/integrations/xingchi/xingchi-live-read";
import {
  loginAndValidate as loginXingchiPassword,
  inspectAccessToken as inspectXingchiAccessToken,
  rememberPassword as rememberXingchiPassword,
  validateAccessToken as validateXingchiAccessToken,
} from "../../providers/integrations/xingchi/xingchi-link";
import { findLocalBrowser } from "../../providers/integrations/xingchi/xingchi-browser-login";
import {
  describeXingchiAutoClaim,
  runXingchiAutoClaim,
  setXingchiAutoClaim,
} from "../../workers/xingchi-auto-claim";
import {
  supportsAccountReset,
  consumeAccountResetCredit,
  listAccountResetCredits,
} from "../../providers/operations/account-reset-service";
import { DrizzleXingchiVendorSessionStore } from "../../providers/integrations/xingchi/xingchi-vendor-session-store";
import {
  enqueueBackgroundQuotaRefresh,
  pendingQuotaRefreshes,
  toQuotaView,
} from "./account-quota-view";
import {
  ACCOUNT_STATUSES,
  type AccountQuotaRoutesDeps,
  type AccountStatus,
} from "./account-quota-shared";
import { notificationCacheKey, readCheckinEvidence, recordCheckinEvidence, recordClaimedPlan } from "../notifications/store";
import type { XingchiAccessTokenLookup } from "../../providers/integrations/xingchi/xingchi-vendor-session-store";

const XINGCHI_REDEEM_URL = "https://xingchiapi.com/api/v1/redeem";
const XINGCHI_REDEEM_TYPES = ["balance", "admin_balance", "concurrency", "admin_concurrency", "subscription"] as const;
const XINGCHI_REDEEM_TIMEOUT_MS = 15_000;

function safeXingchiRedeemResult(value: unknown, code: string, accessToken: string): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const result = value as Record<string, unknown>;
  if (!(XINGCHI_REDEEM_TYPES as readonly unknown[]).includes(result.type)
    || typeof result.value !== "number" || !Number.isFinite(result.value)
    || typeof result.message !== "string") return null;

  const safeMessage = "Redemption completed.";
  const safe: Record<string, unknown> = { type: result.type, value: result.value, message: safeMessage };
  for (const field of ["new_balance", "new_concurrency", "validity_days"] as const) {
    const fieldValue = result[field];
    if (typeof fieldValue === "number" && Number.isFinite(fieldValue)) safe[field] = fieldValue;
  }
  if (typeof result.group_name === "string" && result.group_name.length <= 200
    && !result.group_name.includes(code) && !result.group_name.includes(accessToken)) {
    safe.group_name = result.group_name;
  }
  return safe;
}

function registerXingchiRedeemRoute(app: Elysia, deps: AccountQuotaRoutesDeps): void {
  app.post("/quota/xingchi-redeem", {
    body: t.Object({ vendorSessionId: t.String(), code: t.String() }),
  }, async ({ request, body, set }) => {
    const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
    const vendorSessionId = body.vendorSessionId.trim();
    const code = body.code.trim();
    if (vendorSessionId.length === 0 || vendorSessionId.length > 128 || /[\u0000-\u001f\u007f]/.test(vendorSessionId)
      || code.length === 0 || code.length > 512 || /[\u0000-\u001f\u007f]/.test(code)) {
      set.status = 400;
      return { error: "Invalid redemption request", code: "invalid_request" };
    }
    if (!deps.xingchiVendorSessions) {
      set.status = 503;
      return { error: "Redemption is unavailable", code: "redeem_unavailable" };
    }

    let token: XingchiAccessTokenLookup;
    try {
      token = await deps.xingchiVendorSessions.lookupAccessToken(access.tenantId, vendorSessionId);
    } catch {
      set.status = 503;
      return { error: "Redemption is unavailable", code: "redeem_unavailable" };
    }
    if (token.status === "missing") {
      set.status = 404;
      return { error: "Vendor session not found", code: "not_found" };
    }
    if (token.status === "expired" || token.access.length === 0) {
      set.status = 409;
      return { error: "Vendor session needs sign-in", code: "session_unavailable" };
    }

    let response: Response;
    let payload: unknown;
    try {
      response = await (deps.xingchiRedeemFetcher ?? fetch)(XINGCHI_REDEEM_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${token.access}`, "content-type": "application/json" },
        body: JSON.stringify({ code }),
        redirect: "error",
        signal: AbortSignal.timeout(XINGCHI_REDEEM_TIMEOUT_MS),
      });
      if (!response.ok) {
        set.status = response.status === 429 ? 429 : 502;
        return { error: response.status === 429 ? "Redemption rate limited" : "Redemption failed", code: "redeem_failed" };
      }
      const rawPayload = await response.json();
      if (typeof rawPayload === "object" && rawPayload !== null && !Array.isArray(rawPayload) && "code" in rawPayload) {
        const envelope = rawPayload as Record<string, unknown>;
        if (envelope.code !== 0) {
          set.status = 502;
          return { error: "Redemption failed", code: "redeem_failed" };
        }
        payload = envelope.data;
      } else {
        payload = rawPayload;
      }
    } catch {
      set.status = 502;
      return { error: "Redemption failed", code: "redeem_failed" };
    }
    const result = safeXingchiRedeemResult(payload, code, token.access);
    if (result === null) {
      set.status = 502;
      return { error: "Unexpected redemption response", code: "invalid_redeem_response" };
    }
    return result;
  });
}
/** Daily check-in only exists on the buddy billing facade; everything else 400s with intent. */
/**
 * Providers whose daily check-in this route can drive.
 *
 * The buddy family answers through its own billing facade and AutoClaw through
 * its task proxy; both are claimed by the same `POST /accounts/:id/checkin`, so
 * the route branches on the provider rather than exposing a second path. Any
 * other provider still 400s with intent instead of pretending.
 */
function supportsAccountCheckin(providerId: string): boolean {
  return providerId === "autoclaw"
    || (DAILY_CHECKIN_PROVIDER_IDS as readonly string[]).includes(providerId);
}

/** One account's check-in through the buddy billing facade. */
async function runAccountCheckin(
  account: { id: string; providerId: string },
  credential: string,
  forceClaim: boolean,
): Promise<DailyCheckinResult> {
  return fetchDailyCheckin({
    providerId: account.providerId,
    accountId: account.id,
    credential,
    fetcher: globalThis.fetch,
    ...(forceClaim ? { forceClaim } : {}),
  });
}

/**
 * Reads the sweep ledger for today's check-in slot: a present marker means the
 * sweep already attempted this account today, so the card can show the state
 * without spending an upstream request. Absent (or unreadable) means unknown —
 * never "not claimed", since the sweep may simply not have reached it yet.
 */
async function todayCheckinAttempted(
  redis: AccountQuotaRoutesDeps["redis"],
  accountId: string,
  providerId?: string,
): Promise<boolean> {
  try {
    // The day key is the vendor's own, resolved in one place: buddy resets on
    // UTC while AutoClaw resets on its local day, and a mismatch here would
    // read a marker the sweep never wrote.
    const marker = await redis.get(ledgerKey(checkinDayKeyFor(providerId ?? ""), accountId));
    return marker !== null;
  } catch {
    return false;
  }
}

function checkinStateMessage(result: DailyCheckinResult): string {
  switch (result.state) {
    case "claimed":
      return result.credit !== null
        ? `Daily check-in claimed (+${result.credit} credits${result.streakDays !== null ? `, ${result.streakDays}-day streak` : ""})`
        : "Daily check-in claimed";
    case "already_claimed":
      return "Already checked in today";
    case "not_eligible":
      return "Account is not eligible for daily check-in";
    case "event_ended":
      return "Daily check-in event has ended";
    case "unavailable":
      return result.error ?? "Daily check-in is unavailable";
    case "error":
      return result.error ?? "Daily check-in failed";
  }
}

const QUOTA_REFRESH_CONCURRENCY = 5;
const QUOTA_REFRESH_MAX_IDS = 100;

/**
 * How stale a cached value may be before the overview asks for a refresh.
 *
 * The cache TTL is 300 s, so a value older than this is close enough to expiry
 * that re-fetching now avoids the page ever rendering an expired entry. The
 * background queue dedupes, so a page that polls every couple of seconds still
 * produces at most one upstream fetch per account per window.
 */
const QUOTA_STALE_AFTER_MS = 240_000;

/** Where a relay-stored desktop reading lives, one per account. */
function observedCreditsKey(accountId: string): string {
  return `lianrouter:autoclaw:observed:${accountId}`;
}

/**
 * How long an observed reading stays authoritative.
 *
 * The desktop app refreshes its own card on open and after a claim, so a relay
 * that posts every minute keeps this warm. Ten minutes is comfortably longer
 * than that beat and short enough that a relay which died over lunch cannot
 * leave the card showing a balance the account has since spent down.
 */
const OBSERVED_CREDITS_TTL_SECONDS = 10 * 60;

/** Shape the relay writes and the credits read consumes. */
interface ObservedCredits {
  readonly observedAt: string;
  readonly totalPoints: number;
  readonly dailyPoints: number | null;
  readonly checkinDate: string | null;
  readonly claimStatus: string | null;
  readonly claimedAmount: number | null;
  readonly streakDays: number | null;
}

/** One account's recent desktop reading, or `null` when there is none or it is unreadable. */
async function readObservedCredits(
  redis: AccountQuotaRoutesDeps["redis"],
  accountId: string,
): Promise<ObservedCredits | null> {
  try {
    const raw = await redis.get(observedCreditsKey(accountId));
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const total = parsed["totalPoints"];
    if (typeof total !== "number" || !Number.isFinite(total)) return null;
    return {
      observedAt: String(parsed["observedAt"] ?? ""),
      totalPoints: total,
      dailyPoints: typeof parsed["dailyPoints"] === "number" ? parsed["dailyPoints"] : null,
      checkinDate: typeof parsed["checkinDate"] === "string" ? parsed["checkinDate"] : null,
      claimStatus: typeof parsed["claimStatus"] === "string" ? parsed["claimStatus"] : null,
      claimedAmount: typeof parsed["claimedAmount"] === "number" ? parsed["claimedAmount"] : null,
      streakDays: typeof parsed["streakDays"] === "number" ? parsed["streakDays"] : null,
    };
  } catch {
    return null;
  }
}

/**
 * Registers the tenant-scoped account/quota routes onto `app`. Every route here
 * authorises through `requireTenantScope`, so the caller only ever touches its
 * own tenant's accounts.
 */
export function registerAccountQuotaTenantRoutes(
  app: Elysia,
  deps: AccountQuotaRoutesDeps,
  refreshDeps: QuotaRefreshDeps,
): void {
  registerXingchiRedeemRoute(app, deps);
  const { db, accessResolver, redis, snapshotInvalidator, auditRecorder, providerRegistry } = deps;
  app
    .get("/quota/overview", async ({ request }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const rows = await db
        .select({
          id: providerAccounts.id,
          providerId: providerAccounts.providerId,
          tenantId: providerAccounts.tenantId,
          label: providerAccounts.label,
          credentialKind: providerAccounts.credentialKind,
          status: providerAccounts.status,
          lastError: providerAccounts.lastError,
          lastErrorCategory: providerAccounts.lastErrorCategory,
          lastSuccessAt: providerAccounts.lastSuccessAt,
        })
        .from(providerAccounts)
        .innerJoin(providers, eq(providerAccounts.providerId, providers.id))
        .where(
          and(
            or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, access.tenantId)),
            or(isNull(providers.tenantId), eq(providers.tenantId, access.tenantId)),
          ),
        );

      // One batch read per lens instead of one round trip per account: the page
      // renders every account at once, so per-account reads would make opening
      // it scale with the account count.
      const ownedIds: string[] = [];
      const globalIds: string[] = [];
      for (const row of rows) {
        if (row.tenantId === null) globalIds.push(row.id);
        else ownedIds.push(row.id);
      }
      const [ownedCache, globalCache] = await Promise.all([
        getCachedQuotaEntries(access.tenantId, ownedIds, redis),
        getCachedQuotaEntries(GLOBAL_QUOTA_LENS, globalIds, redis),
      ]);

      const now = Date.now();
      const pending = pendingQuotaRefreshes();
      const providerIds = [...new Set(rows.map((row) => row.providerId))];
      // The dropdown is a quota-page control, not a provider directory: only
      // providers whose registry entry can actually answer a quota fetch
      // appear, so key-only providers with no quota endpoint never show up.
      const quotaProviders = providerIds.filter((providerId) =>
        providerRegistry.hasQuotaCollector(providerId),
      );
      const providersSummary = quotaProviders
        .sort((left, right) => left.localeCompare(right))
        .map((providerId) => ({
          id: providerId,
          name: providerDisplayName(providerId),
          icon: providerId,
        }));
      let refreshing = 0;
      // The sweep's day markers answer "attempted today" without an upstream
      // request; only check-in-capable accounts can carry one, so only they
      // are read.
      const checkinCandidates = rows.filter((row) => supportsAccountCheckin(row.providerId));
      const checkinAttempted = new Map<string, boolean>();
      await Promise.all(
        checkinCandidates.map(async (row) => {
          checkinAttempted.set(row.id, await todayCheckinAttempted(redis, row.id, row.providerId));
        }),
      );
      const accounts = rows.map((row) => {
        const entry =
          row.tenantId === null ? globalCache.get(row.id) : ownedCache.get(row.id);
        const ageMs = entry?.fetchedAt ? now - new Date(entry.fetchedAt).getTime() : Number.POSITIVE_INFINITY;
        // Providers with no quota collector (custom BYOK endpoints, key-only
        // providers) intentionally never refresh: there is no upstream quota
        // endpoint to ask, so enqueueing would only manufacture the
        // "not available" error the page would then have to explain away.
        const canRefresh = providerRegistry.hasQuotaCollector(row.providerId);
        const wantsRefresh = canRefresh && ageMs >= QUOTA_STALE_AFTER_MS;
        if (wantsRefresh) {
          enqueueBackgroundQuotaRefresh(refreshDeps, {
            accountId: row.id,
            providerId: row.providerId,
            tenantId: row.tenantId,
            credentialKind: row.credentialKind,
          });
        }
        const isRefreshing = canRefresh && (pending.has(row.id) || entry === undefined);
        return {
          id: row.id,
          provider: row.providerId,
          name: row.label || row.id,
          credentialHint: row.credentialKind,
          active: row.status === "active",
          quota: entry
            ? toQuotaView(entry.quota, row, {
                fetchedAt: entry.fetchedAt,
                ...(isRefreshing ? { status: "refreshing" as const } : {}),
              })
            : null,
          pending: isRefreshing,
          health: {
            status: row.status,
            sanitizedMessage: row.lastError ?? null,
            lastErrorCategory: row.lastErrorCategory ?? null,
          },
          providerName: providerDisplayName(row.providerId),
          providerIcon: row.providerId,
          // Present only on buddy accounts. `attemptedToday` is the sweep
          // ledger (no upstream cost); the card combines it with the manual
          // trigger result to render claimed / already / due / unknown.
          ...(supportsAccountCheckin(row.providerId)
            ? { checkin: { attemptedToday: checkinAttempted.get(row.id) ?? false } }
            : {}),
        };
      });

      // `refreshing > 0` tells the client to poll quickly; once the worker has
      // filled everything this drops to 0 and the client falls back to its slow
      // cadence without a manual reload.
      return { providers: providersSummary, accounts, refreshing };
    })
    .get("/quota/xingchi-balance", async ({ request }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const [snapshot, stored, sessions] = await Promise.all([
        readXingchiBalanceSnapshot(),
        db
          .select({
            id: providerAccounts.id,
            vendorSessionId: providerAccounts.vendorSessionId,
            email: providerAccounts.accountEmail,
            label: providerAccounts.label,
            status: providerAccounts.status,
            credentialCiphertext: providerAccounts.credentialCiphertext,
          })
          .from(providerAccounts)
          .where(
            and(
              eq(providerAccounts.tenantId, access.tenantId),
              eq(providerAccounts.providerId, "xingchi"),
            ),
          ),
        listXingchiSessions(),
      ]);
      // The token and its expiry travel together: a live read needs to know
      // whether the access token can still answer before it spends a request,
      const tenantSessionStore = new DrizzleXingchiVendorSessionStore(db);
      const linkedSessions = await tenantSessionStore.tokens(access.tenantId);
      const linkedSessionById = new Map(linkedSessions.map((session) => [session.id, session]));
      if (linkedSessions.length > 0) {
        const tenantTokens = new Map<string, XingchiSessionToken>();
        for (const identity of linkedSessions) {
          const usable=await tenantSessionStore.usableToken(access.tenantId,identity.id);
          if(usable!==null) tenantTokens.set(usable.email.toLowerCase(),{access:usable.access,refresh:usable.refresh,expiresAt:usable.expiresAt});
        }
        const tenantHydrator=createXingchiLiveHydrator({profile:(token)=>readXingchiProfile(token),checkin:(token)=>readXingchiCheckinState(token)});
        const identities=linkedSessions.map(session=>({email:session.email,label:session.email,providerAccountId:stored.find(row=>row.vendorSessionId===session.id)?.id??null,auth:"session" as const,balance:null,frozen:null,totalRecharged:null,status:"active",checkin:null,error:tenantTokens.has(session.email.toLowerCase())?null:"Session needs sign-in",authState:tenantTokens.has(session.email.toLowerCase())?"ok" as const:"needs_login" as const,vendorSessionId:session.id}));
        const hydrated=await tenantHydrator.hydrate(identities,tenantTokens,{force:new URL(request.url).searchParams.get("live")==="1"});
        const unrelated=stored.filter(row=>row.vendorSessionId===null).map(row=>({email:row.email,label:row.label,providerAccountId:row.id,auth:row.credentialCiphertext!==null?"api_key_only" as const:"unlinked" as const,balance:null,frozen:null,totalRecharged:null,status:row.status,checkin:null,error:null}));
        const accounts=[...hydrated.rows,...unrelated];
        const totalBalance = sumUniqueXingchiBalance(hydrated.rows.map((row) => ({
          balance: row.balance,
          vendorSessionId: row.vendorSessionId,
          providerAccountId: row.providerAccountId,
        })));
        return {available:true,accounts,unboundSessions:[],totalBalance,healthy:hydrated.rows.filter(row=>row.error===null).length,total:accounts.length,updatedAt:hydrated.readAt};
      }
      const tokensByEmail = new Map<string, XingchiSessionToken>();
      for (const session of linkedSessions) {
        tokensByEmail.set(session.email.toLowerCase(), { access: session.access, refresh: session.refresh, expiresAt: session.expiresAt });
      }
      const legacyOwnedEmails=new Set(stored.filter(row=>row.vendorSessionId===null && row.email!==null).map(row=>row.email!.trim().toLowerCase()));
      for (const session of sessions) {
        if (!legacyOwnedEmails.has(session.email.trim().toLowerCase())) continue;
        const token = typeof session.access_token === "string" ? session.access_token.trim() : "";
        if (token.length === 0 || tokensByEmail.has(session.email.toLowerCase())) continue;
        tokensByEmail.set(session.email.toLowerCase(), { access: token, refresh: typeof session.refresh_token === "string" ? session.refresh_token : "", expiresAt: typeof session.access_expires_at === "string" ? session.access_expires_at : null });
      }
      const ownedSnapshot={...(snapshot??{updatedAt:null,totalBalance:0,healthy:0,total:0,accounts:[]}),accounts:(snapshot?.accounts??[]).filter(row=>legacyOwnedEmails.has(row.email.trim().toLowerCase()))};
      const merged = mergeXingchiAccounts(
        ownedSnapshot.accounts,
        stored.map((row) => ({
          id: row.id,
          email: row.vendorSessionId === null ? row.email : linkedSessionById.get(row.vendorSessionId)?.email ?? row.email,
          label: row.email ?? "",
          status: row.status,
          hasCredential: row.credentialCiphertext !== null,
        })),
        sessions.filter(session=>legacyOwnedEmails.has(session.email.trim().toLowerCase())).map((session) => session.email),
      );
      // A freshly linked session has no snapshot row yet, and an account linked
      // by pasting an access token never gets one: the host timer rotates
      // refresh tokens, and there is none to rotate. Reading profile and
      // check-in with the cached access token is a live read, not a rotation,
      // and it is what lets the card answer without the timer at all. One read
      // per address per pass, shared by every row naming it.
      //
      // `?live=1` is the operator pressing Refresh: re-read every linked
      // session from the vendor instead of trusting the timer's snapshot. The
      // snapshot is a cache with its own cadence, so without this the button
      // re-served a stale number and could not change what it displayed.
      const forceLive = new URL(request.url).searchParams.get("live") === "1";
      const liveReads = createXingchiLiveHydrator({
        profile: (token) => readXingchiProfile(token),
        checkin: (token) => readXingchiCheckinState(token),
      });
      const accountRead = await liveReads.hydrate(merged.accounts, tokensByEmail, {
        force: forceLive,
      });
      const unboundRead = await liveReads.hydrate(merged.unboundSessions, tokensByEmail, {
        force: forceLive,
      });
      const accounts = accountRead.rows;
      const unboundSessions = unboundRead.rows;
      const readAt = unboundRead.readAt ?? accountRead.readAt;
      if (readAt !== null) {
        try {
          // Write the read back so the timer, the card and the auto-claim pass
          // agree on `updatedAt`. A read-only data dir must not fail the read.
          await recordXingchiLiveRead(liveReads.patches(), readAt);
        } catch {
          // The response is still true; only the cache write was lost.
        }
      }
      const live = [
        ...accounts.filter((account) => account.auth === "session"),
        ...unboundSessions,
      ];
      const totalBalance = sumUniqueXingchiBalance(live.map((account) => {
        const email = account.email?.trim().toLowerCase() ?? "";
        const providerAccountId = "providerAccountId" in account ? account.providerAccountId : null;
        const storedAccount = stored.find((row) => row.id === providerAccountId);
        return {
          balance: account.balance,
          ...(storedAccount?.vendorSessionId == null ? {} : { vendorSessionId: storedAccount.vendorSessionId }),
          legacyAccountEmail: legacyOwnedEmails.has(email) ? email : null,
          providerAccountId,
        };
      }));
      const healthy = live.filter((account) => account.error === null).length;
      // A live read also refreshes the shared cache, so every consumer sees the
      // vendor's numbers instead of the console being fresher for one poll and
      // then snapping back to the timer's older file. `readAt` is the instant
      // the vendor actually answered, so the footer is honest even on a pass
      // that only filled the check-in state.
      const updatedAt = readAt ?? (forceLive ? new Date().toISOString() : (snapshot?.updatedAt ?? null));
      if (forceLive) {
        await writeXingchiBalanceSnapshot({
          ...(updatedAt === null ? {} : { updatedAt }),
          totalBalance,
          healthy,
          total: accounts.length,
          accounts: [...accounts, ...unboundSessions]
            .filter((account): account is typeof account & { email: string } => account.email !== null)
            .map((account) => ({
              email: account.email,
              balance: account.balance,
              frozen: account.frozen,
              totalRecharged: account.totalRecharged,
              status: account.status,
              checkin: account.checkin,
              error: account.error,
            })),
        });
      }
      return {
        ...merged,
        accounts,
        unboundSessions,
        totalBalance,
        healthy,
        total: accounts.length,
        updatedAt,
      };
    })
    .get("/quota/xingchi-account-link", async ({ request }) => {
      requireTenantScope(accessResolver(request), "dashboard:read");
      return { browser: findLocalBrowser() !== null };
    })
    .post(
      "/quota/xingchi-account-link",
      {
        body: t.Union([
          t.Object({
            providerAccountId: t.Optional(t.String()),
            email: t.Optional(t.String()),
            accessToken: t.String(),
            refreshToken: t.Optional(t.String()),
            rememberPassword: t.Optional(t.Boolean()),
          }),
          t.Object({
            providerAccountId: t.Optional(t.String()),
            email: t.String(),
            password: t.String(),
            rememberPassword: t.Optional(t.Boolean()),
          }),
        ]),
      },
      async ({ request, body, set }) => {
        const access = requireTenantScope(accessResolver(request), "dashboard:write");
        const rows = await db
          .select({
            id: providerAccounts.id,
            email: providerAccounts.accountEmail,
            label: providerAccounts.label,
          })
          .from(providerAccounts)
          .where(
            and(
              eq(providerAccounts.tenantId, access.tenantId),
              eq(providerAccounts.providerId, "xingchi"),
            ),
          );
        const requestedId = "providerAccountId" in body ? body.providerAccountId : undefined;
        const requestedEmail = "email" in body ? body.email : undefined;
        const target =
          requestedId !== undefined
            ? rows.find((row) => row.id === requestedId)
            : requestedEmail !== undefined
              ? rows.find(
                  (row) => (row.email ?? "").toLowerCase() === requestedEmail.trim().toLowerCase(),
                )
              : undefined;
        if (target === undefined) {
          set.status = 404;
          return { error: "xingchi provider account not found", code: "not_found" };
        }

        let linked: {
          email: string;
          plan: string;
          balance: number | null;
          accessToken: string;
          refreshToken: string | null;
          expiresAt: string;
          bnd: string | null;
        };
        let remember: { email: string; password: string } | null = null;
        if ("password" in body) {
          const result = await loginXingchiPassword(body.email, body.password);
          if (!result.ok) {
            // Every failure here is about the vendor credential or the local
            // browser, never about the console session. A 401 would be read as
            // "dashboard session expired" and bounce the operator to the login
            // page on a typo — the same trap the provider routes avoid by
            // answering 4xx/5xx with a typed code.
            set.status =
              result.code === "browser_unavailable"
                ? 503
                : result.code === "timeout"
                  ? 504
                  : result.code === "bad_credentials"
                    ? 400
                    : 502;
            return { error: result.error, code: result.code, details: { step: result.step } };
          }
          linked = result.session;
          if (body.rememberPassword === true) remember = { email: linked.email, password: body.password };
        } else {
          const precheck = inspectXingchiAccessToken(body.accessToken);
          if (!precheck.ok) {
            set.status = 400;
            return { error: precheck.error, code: precheck.code };
          }
          const result = await validateXingchiAccessToken(body.accessToken, body.refreshToken ?? null);
          if (!result.ok) {
            // A rejected paste is invalid input (400), not a dead console
            // session: the operator fixes it by pasting another token.
            set.status = 400;
            return { error: result.error, code: result.code };
          }
          linked = result.session;
        }

        // A row already tied to another address is not relinkable by token: the
        // operator must relink that address, or the merge would show one
        // account's quota under another account's key.
        if (
          target.email !== null &&
          target.email.toLowerCase() !== linked.email.toLowerCase()
        ) {
          set.status = 409;
          return {
            error: `this account is linked to ${target.email}; relink that address`,
            code: "email_mismatch",
          };
        }

        await persistXingchiSession({
          email: linked.email,
          accessToken: linked.accessToken,
          ...(linked.refreshToken !== null ? { refreshToken: linked.refreshToken } : {}),
          expiresAt: linked.expiresAt,
          ...(linked.bnd !== null ? { bnd: linked.bnd } : {}),
        });
        if (remember !== null) await rememberXingchiPassword(remember.email, remember.password);
        await db
          .update(providerAccounts)
          .set({ accountEmail: linked.email })
          .where(eq(providerAccounts.id, target.id));
        return {
          ok: true,
          auth: "session",
          email: linked.email,
          plan: linked.plan,
          balance: linked.balance,
        };
      },
    )
    .get(
      "/quota/xingchi-account-stats",
      { query: t.Object({ email: t.String() }) },
      async ({ request, query, set }) => {
        const access = requireTenantScope(accessResolver(request), "dashboard:read");
        const email = query.email.trim();
        const tenantStore = new DrizzleXingchiVendorSessionStore(db);
        const tenantIdentity = (await tenantStore.list(access.tenantId)).find(session=>session.email.toLowerCase()===email.toLowerCase());
        if (tenantIdentity) {
          const token = await tenantStore.usableToken(access.tenantId,tenantIdentity.id);
          if (!token) { set.status=400; return {error:"This account needs sign-in again",code:"needs_login"}; }
          const result=await readXingchiAccountStats(token.email,token.access);
          if (!result.ok) { set.status=result.code==="needs_login"?400:502; return {error:result.error,code:result.code}; }
          return result.stats;
        }
        if (email.length === 0) {
          set.status = 400;
          return { error: "email is required", code: "invalid_request" };
        }
        // One account, one rotation: the stats dialog reads a single address,
        // so the other stored refresh tokens are left untouched.
        const [owned] = await db.select({id:providerAccounts.id}).from(providerAccounts).where(and(eq(providerAccounts.tenantId,access.tenantId),eq(providerAccounts.providerId,"xingchi"),isNull(providerAccounts.vendorSessionId),eq(providerAccounts.accountEmail,email))).limit(1);
        if (!owned) { set.status=404; return {error:"Xingchi account not found",code:"not_found"}; }
        const outcome = await refreshXingchiAccount(email);
        if (outcome === null) {
          set.status = 404;
          return { error: `xingchi account ${email} not found`, code: "not_found" };
        }
        if (outcome.access === null) {
          // A dead vendor session is a row state the operator repairs, not an
          // expired console session. 400 keeps the stats dialog open with its
          // `needs_login` message instead of redirecting to the login screen.
          set.status = 400;
          return {
            error: outcome.error ?? "xingchi session expired — re-import the account",
            code: "needs_login",
          };
        }
        const result = await readXingchiAccountStats(outcome.email, outcome.access);
        if (!result.ok) {
          set.status = result.code === "needs_login" ? 400 : 502;
          return { error: result.error, code: result.code };
        }
        return result.stats;
      },
    )
    .get("/quota/xingchi-checkin", async ({ request }) => {
      requireTenantScope(accessResolver(request), "dashboard:read");
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const [snapshot, rows] = await Promise.all([readXingchiBalanceSnapshot(),db.select({email:providerAccounts.accountEmail}).from(providerAccounts).where(and(eq(providerAccounts.tenantId,access.tenantId),eq(providerAccounts.providerId,"xingchi"),isNull(providerAccounts.vendorSessionId)))]);
      const ownedEmails=new Set(rows.flatMap(row=>row.email?[row.email.trim().toLowerCase()]:[]));
      const visible=(snapshot?.accounts??[]).filter(account=>ownedEmails.has(account.email.trim().toLowerCase()));
      return {
        available: visible.length > 0,
        accounts: visible.map((account) => ({
          email: account.email,
          checkin: account.checkin,
          error: account.error,
        })),
      };
    })
    .post(
      "/quota/xingchi-checkin",
      {
        body: t.Optional(t.Object({ email: t.Optional(t.String()) })),
      },
      async ({ request, body, set }) => {
        const access = requireTenantScope(accessResolver(request), "dashboard:write");
        const requestedEmail = body?.email ?? null;
        const tenantStore = new DrizzleXingchiVendorSessionStore(db);
        const identities = await tenantStore.list(access.tenantId);
        const tenantOutcomes = await Promise.all(identities.filter(session=>requestedEmail===null||session.email===requestedEmail).map(async(session)=>{const token=await tenantStore.usableToken(access.tenantId,session.id);return {email:session.email,access:token?.access??null,error:token?null:"Session needs sign-in"};}));
        const legacyRows=await db.select({email:providerAccounts.accountEmail}).from(providerAccounts).where(and(eq(providerAccounts.tenantId,access.tenantId),eq(providerAccounts.providerId,"xingchi"),isNull(providerAccounts.vendorSessionId)));
        const legacyOwned=new Set(legacyRows.flatMap(row=>row.email?[row.email.trim().toLowerCase()]:[]));
        const legacyOutcomes=await Promise.all([...legacyOwned].filter(email=>requestedEmail===null||email===requestedEmail.toLowerCase()).map(async email=>await refreshXingchiAccount(email)??{email,access:null,error:"Session needs sign-in"}));
        const outcomes = [...tenantOutcomes, ...legacyOutcomes];
        const matching =
          requestedEmail === null
            ? outcomes
            : outcomes.filter((outcome) => outcome.email === requestedEmail);
        if (requestedEmail !== null && matching.length === 0) {
          set.status = 404;
          return { error: `xingchi account ${requestedEmail} not found`, code: "not_found" };
        }
        // A rotation that failed is a result, not an absence: skipping it made
        // an all-dead pass answer `ok: true` over an empty list.
        return runXingchiCheckinPass(matching, claimXingchiCheckin);
      },
    )
    .get("/quota/xingchi-auto-claim", async ({ request }) => {
      requireTenantScope(accessResolver(request), "dashboard:read");
      return describeXingchiAutoClaim(db);
    })
    .post(
      "/quota/xingchi-auto-claim",
      {
        body: t.Object({ enabled: t.Boolean() }),
      },
      async ({ request, body }) => {
        const access = requireTenantScope(accessResolver(request), "dashboard:write");
        await setXingchiAutoClaim(db, access.tenantId, body.enabled);
        // Turning it on is an instruction to claim now, not tomorrow: the
        // operator should see the pass it enables. Fire-and-forget keeps the
        // toggle response instant while the claims run in the background.
        if (body.enabled) void runXingchiAutoClaim(db);
        return { enabled: body.enabled };
      },
    )
    .get("/accounts/:id/quota", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const accountId = params.id;
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(eq(providerAccounts.id, accountId), eq(providerAccounts.tenantId, access.tenantId)),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${accountId} not found`, code: "not_found" };
      }
      // No quota collector means no upstream surface to ask: answer the
      // untracked state directly instead of caching a manufactured error.
      if (!providerRegistry.hasQuotaCollector(account.providerId)) {
        return {
          accountId,
          quota: null,
          health: {
            status: account.status,
            sanitizedMessage: account.lastError ?? null,
            lastErrorCategory: account.lastErrorCategory ?? null,
          },
        };
      }
      const cached = await getCachedQuotaEntry(access.tenantId, accountId, redis);
      if (cached) {
        return {
          accountId,
          quota: toQuotaView(cached.quota, account, { fetchedAt: cached.fetchedAt }),
          health: {
            status: account.status,
            sanitizedMessage: account.lastError ?? null,
            lastErrorCategory: account.lastErrorCategory ?? null,
          },
        };
      }

      // Cold read: this is the one path that legitimately waits on upstream, and
      // it shares the in-flight fetch with any queued background fill so a cold
      // page open never issues two requests for the same account.
      const outcome = await refreshAccountQuota(
        refreshDeps,
        { accountId, providerId: account.providerId, tenantId: account.tenantId, credentialKind: account.credentialKind },
        signalFetch(timeoutSignal(request.signal, QUOTA_REFRESH_TIMEOUT_MS)),
      );
      const fresh = await getCachedQuotaEntry(access.tenantId, accountId, redis);
      return {
        accountId,
        quota: toQuotaView(outcome.quota, account, {
          fetchedAt: fresh?.fetchedAt ?? new Date().toISOString(),
          lastAttemptAt: new Date().toISOString(),
          lastSuccessAt: outcome.quota.error === null ? new Date().toISOString() : null,
        }),
        health: {
          status: account.status,
          sanitizedMessage: account.lastError ?? null,
          lastErrorCategory: account.lastErrorCategory ?? null,
        },
      };
    })
    .post("/accounts/:id/quota/refresh", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:write");
      const accountId = params.id;
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(eq(providerAccounts.id, accountId), eq(providerAccounts.tenantId, access.tenantId)),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${accountId} not found`, code: "not_found" };
      }
      // Manual refresh on a collectorless provider is a no-op by design, not
      // a 502: there is nothing upstream to probe.
      if (!providerRegistry.hasQuotaCollector(account.providerId)) {
        return { ok: true, status: 200, data: { id: accountId, quota: null } };
      }

      const attemptedAt = new Date().toISOString();
      const outcome = await refreshAccountQuota(
        refreshDeps,
        { accountId, providerId: account.providerId, tenantId: account.tenantId, credentialKind: account.credentialKind },
        signalFetch(timeoutSignal(request.signal, QUOTA_REFRESH_TIMEOUT_MS)),
      );
      const httpStatus = outcome.quota.error === null ? 200 : 502;
      set.status = httpStatus;
      return {
        ok: outcome.quota.error === null,
        status: httpStatus,
        data: {
          id: accountId,
          quota: toQuotaView(outcome.quota, account, {
            fetchedAt: attemptedAt,
            lastAttemptAt: attemptedAt,
            lastSuccessAt: outcome.quota.error === null ? attemptedAt : null,
          }),
        },
        message: outcome.quota.error ?? undefined,
      };
    })
    .post(
      "/quota/refresh",
      {
        body: t.Optional(
          t.Object({
            accountIds: t.Optional(t.Array(t.String())),
            ids: t.Optional(t.Array(t.String())),
          }),
        ),
      },
      async ({ request, body, set }) => {
        const access = requireTenantScope(accessResolver(request), "dashboard:write");
        const ids = body?.accountIds ?? body?.ids ?? [];
        if (ids.length === 0) {
          set.status = 400;
          return { error: "accountIds must be a non-empty array", code: "invalid_request" };
        }
        if (ids.length > QUOTA_REFRESH_MAX_IDS) {
          set.status = 400;
          return {
            error: `accountIds exceeds the limit of ${QUOTA_REFRESH_MAX_IDS}`,
            code: "invalid_request",
          };
        }
        const accounts = await db
          .select({
            accountId: providerAccounts.id,
            providerId: providerAccounts.providerId,
            tenantId: providerAccounts.tenantId,
            credentialKind: providerAccounts.credentialKind,
          })
          .from(providerAccounts)
          .where(
            and(
              inArray(providerAccounts.id, ids),
              or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, access.tenantId)),
            ),
          );
        // Collectorless accounts are done without a fetch: counted as
        // succeeded with no quota, never as failures.
        const refreshable = accounts.filter((account) => providerRegistry.hasQuotaCollector(account.providerId));

        const timedFetch = signalFetch(timeoutSignal(request.signal, QUOTA_REFRESH_TIMEOUT_MS));
        const failures: Array<{
          accountId: string;
          code: QuotaRefreshFailureCode;
          message: string;
        }> = [];
        let succeeded = accounts.length - refreshable.length;
        let cursor = 0;
        await Promise.all(
          Array.from(
            { length: Math.min(QUOTA_REFRESH_CONCURRENCY, refreshable.length) },
            async () => {
              while (cursor < refreshable.length) {
                const target = refreshable[cursor++]!;
                const outcome = await refreshAccountQuota(refreshDeps, target, timedFetch);
                if (outcome.failure !== null) {
                  failures.push({
                    accountId: target.accountId,
                    code: outcome.failure,
                    message: outcome.quota.error ?? "Failed to refresh quota",
                  });
                  continue;
                }
                succeeded += 1;
              }
            },
          ),
        );

        return {
          ok: failures.length === 0,
          queued: accounts.length,
          succeeded,
          failed: failures.length,
          failures,
          accountIds: accounts.map((a) => a.accountId),
        };
      },
    )
    .patch(
      "/accounts/:id",
      {
        body: t.Object({
          active: t.Optional(t.Boolean()),
          status: t.Optional(t.String()),
        }),
      },
      async ({ request, params, body, set }) => {
        const access = requireTenantScope(accessResolver(request), "dashboard:write");
        if (body.status !== undefined && !ACCOUNT_STATUSES.includes(body.status as AccountStatus)) {
          set.status = 400;
          return {
            error: `status must be one of: ${ACCOUNT_STATUSES.join(", ")}`,
            code: "invalid_status",
          };
        }
        const nextStatus: AccountStatus | undefined =
          body.active !== undefined
            ? body.active
              ? "active"
              : "disabled"
            : (body.status as AccountStatus | undefined);
        if (!nextStatus) {
          set.status = 400;
          return { error: "active or status is required", code: "invalid_request" };
        }
        const updated = await db
          .update(providerAccounts)
          .set({ status: nextStatus })
          .where(
            and(
              eq(providerAccounts.id, params.id),
              eq(providerAccounts.tenantId, access.tenantId),
            ),
          )
          .returning({ id: providerAccounts.id });
        if (updated.length === 0) {
          set.status = 404;
          return { error: `Account ${params.id} not found`, code: "not_found" };
        }
        // A status flip must not drop a good cached quota: the value is an
        // upstream fact that the flip does not change, and clearing it would
        // blank the card the user is looking at. Only the route snapshot
        // (dispatch eligibility) needs to change.
        await snapshotInvalidator?.invalidate();
        return { ok: true, status: 200 };
      },
    )
    .patch(
      "/accounts/batch",
      {
        body: t.Object({
          ids: t.Array(t.String()),
          active: t.Boolean(),
        }),
      },
      async ({ request, body, set }) => {
        const access = requireTenantScope(accessResolver(request), "dashboard:write");
        if (body.ids.length === 0) return { ok: true, updated: 0 };
        if (body.ids.length > QUOTA_REFRESH_MAX_IDS) {
          set.status = 400;
          return {
            error: `ids exceeds the limit of ${QUOTA_REFRESH_MAX_IDS}`,
            code: "invalid_request",
          };
        }
        const status = body.active ? ("active" as const) : ("disabled" as const);
        const updated = await db
          .update(providerAccounts)
          .set({ status })
          .where(
            and(
              inArray(providerAccounts.id, body.ids),
              eq(providerAccounts.tenantId, access.tenantId),
            ),
          )
          .returning({ id: providerAccounts.id });
        await snapshotInvalidator?.invalidate();
        return {
          ok: true,
          status: 200,
          data: {
            updated: updated.length,
            ids: updated.map((row) => row.id),
          },
        };
      },
    )
    .delete("/accounts/:id", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:write");
      const accountId = params.id;
      const deleted = await db
        .delete(providerAccounts)
        .where(
          and(eq(providerAccounts.id, accountId), eq(providerAccounts.tenantId, access.tenantId)),
        )
        .returning({ id: providerAccounts.id });
      if (deleted.length === 0) {
        set.status = 404;
        return { error: `Account ${accountId} not found`, code: "not_found" };
      }
      // The account is gone, so its cached quota must go with it — unlike a
      // status flip, nothing can make this value meaningful again.
      await invalidateQuotaCache(access.tenantId, accountId, redis);
      await snapshotInvalidator?.invalidate();
      await auditRecorder?.record({
        access,
        action: "provider_account.deleted",
        target: accountId,
      });
      return { success: true };
    })
    .post("/accounts/:id/checkin", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:write");
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(eq(providerAccounts.id, params.id), eq(providerAccounts.tenantId, access.tenantId)),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${params.id} not found`, code: "not_found" };
      }
      if (!supportsAccountCheckin(account.providerId)) {
        set.status = 400;
        return {
          error: `Daily check-in is not supported for provider ${account.providerId}`,
          code: "checkin_unsupported",
        };
      }
      // A manual trigger is the operator asserting "try now", so it bypasses
      // the sweep's once-per-day ledger and forces the status probe. The
      // upstream itself stays idempotent: a duplicate claim answers
      // `already_claimed`, never a double grant.
      if (account.providerId === "autoclaw") {
        // AutoClaw grants through its task proxy, so its result shape is its
        // own: several tasks in one pass, and the points come from each claim.
        try {
          const credential = await refreshDeps.resolveCredential(
            account.providerId as ProviderId,
            account.id,
          );
          // The campaign engine reads activity, not claims: report before the
          // claim so a period whose reward is still unpaid can settle in the
          // same pass the operator asked for.
          await reportAutoClawActivity(credential);
          const outcome = await claimAutoClawCheckin(credential);
          // Record the day the sweep's ledger also reads, so the card can show
          // "checked in today" without a second upstream round trip. A failed
          // pass is not recorded: the day slot must stay open for a retry.
          if (outcome.state === "claimed" || outcome.state === "already_claimed") {
            // Keyed on the vendor's own day, through the same helper the sweep
            // reserves with — a second spelling of this key is a second source.
            await redis
              .set(ledgerKey(checkinDayKeyFor("autoclaw"), account.id), "1", "EX", 3 * 24 * 60 * 60)
              .catch(() => undefined);
          }
          if (outcome.state === "error") {
            set.status = 502;
            return {
              ok: false,
              status: 502,
              data: { id: account.id, state: outcome.state },
              message: outcome.error ?? "Daily check-in failed",
              code: "checkin_failed",
            };
          }
          return {
            ok: true,
            status: 200,
            data: {
              id: account.id,
              state: outcome.state,
              credit: outcome.credit,
              streakDays: null,
              claims: outcome.claims,
              already: outcome.already,
            },
            message:
              outcome.state === "claimed"
                ? `Claimed ${outcome.claims.length} task(s)${outcome.credit !== null && outcome.credit > 0 ? ` (+${outcome.credit} points)` : ""}`
                : outcome.state === "already_claimed"
                  ? "Already checked in today"
                  : (outcome.error ?? "Nothing to claim"),
          };
        } catch (error) {
          set.status = 502;
          return {
            ok: false,
            status: 502,
            data: { id: account.id, state: "error" },
            message: error instanceof Error ? error.message : "Daily check-in failed",
            code: "checkin_failed",
          };
        }
      }
      let result: DailyCheckinResult;
      try {
        const credential = await refreshDeps.resolveCredential(
          account.providerId as ProviderId,
          account.id,
        );
        result = await runAccountCheckin(account, credential, true);
      } catch (error) {
        result = {
          providerId: account.providerId,
          accountId: account.id,
          state: "error",
          credit: null,
          streakDays: null,
          error: error instanceof Error ? error.message : "Daily check-in failed.",
        };
      }
      if (result.state === "error") {
        set.status = 502;
        return {
          ok: false,
          status: 502,
          data: { id: account.id, state: result.state },
          message: result.error ?? "Daily check-in failed",
          code: "checkin_failed",
        };
      }
      if (result.state === "claimed" || result.state === "already_claimed") {
        await recordCheckinEvidence(redis, account.providerId, account.id, {
          state: "completed",
          dayKey: checkinDayKeyFor(account.providerId),
          observedAt: new Date().toISOString(),
          credit: result.credit,
          streakDays: result.streakDays,
        });
      }
      return {
        ok: true,
        status: 200,
        data: {
          id: account.id,
          state: result.state,
          credit: result.credit,
          streakDays: result.streakDays,
        },
        message: checkinStateMessage(result),
      };
    })
    .get("/quota/workbuddy-events", async ({ request, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const rows = await db
        .select({ id: providerAccounts.id })
        .from(providerAccounts)
        .where(
          and(
            eq(providerAccounts.providerId, "workbuddy"),
            eq(providerAccounts.status, "active"),
            or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, access.tenantId)),
          ),
        )
        .limit(1);
      const row = rows[0];
      if (!row) {
        set.status = 404;
        return { error: "No active WorkBuddy account found", code: "no_workbuddy_account" };
      }
      try {
        const credential = await refreshDeps.resolveCredential("workbuddy", row.id);
        return await fetchWorkBuddyEvents(credential);
      } catch (err) {
        set.status = 502;
        return { ok: false, error: err instanceof Error ? err.message : "Failed to read WorkBuddy events" };
      }
    })
    .get("/quota/autoclaw-events", async ({ request, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const rows = await db
        .select({ id: providerAccounts.id })
        .from(providerAccounts)
        .where(
          and(
            eq(providerAccounts.providerId, "autoclaw"),
            eq(providerAccounts.status, "active"),
            or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, access.tenantId)),
          ),
        )
        .limit(20);
      if (rows.length === 0) {
        set.status = 404;
        return { error: "No active AutoClaw account found", code: "no_autoclaw_account" };
      }
      try {
        return await fetchAutoClawEvents(rows, (pid, id) => refreshDeps.resolveCredential(pid as ProviderId, id));
      } catch (err) {
        set.status = 502;
        return { ok: false, error: err instanceof Error ? err.message : "Failed to read AutoClaw events" };
      }
    })
    .get("/quota/workbuddy-auto-claim-status", ({ request }) => {
      requireTenantScope(accessResolver(request), "dashboard:read");
      // Built-in quotaRefreshSweep runs inside this gateway process (every minute)
      // and executes daily check-in for every active Buddy/AutoClaw account, on both
      // Windows and Linux. On Linux VPS an optional systemd timer also reports here.
      if (process.platform === "win32" || process.env.LIANROUTER_DEPLOYMENT_MODE === "local") {
        return { timerEnabled: true, serviceActive: true, mode: "embedded-sweep" };
      }
      const check = (verb: string): boolean => {
        try {
          const res = Bun.spawnSync(["systemctl", verb, "lianrouter-workbuddy-claim.timer"], {
            stdout: "ignore",
            stderr: "ignore",
          });
          return res.exitCode === 0;
        } catch {
          return false;
        }
      };
      const timerOn = check("is-enabled");
      const timerActive = check("is-active");
      // Even when the external timer is absent, the in-process sweep handles daily claim.
      return { timerEnabled: timerOn || true, serviceActive: timerActive || true, mode: timerOn ? "systemd+embedded-sweep" : "embedded-sweep" };
    })
    .get("/accounts/:id/buddy-balance", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(
            eq(providerAccounts.id, params.id),
            or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, access.tenantId)),
          ),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${params.id} not found`, code: "not_found" };
      }
      if (!(DAILY_CHECKIN_PROVIDER_IDS as readonly string[]).includes(account.providerId)) {
        set.status = 400;
        return {
          error: `Balance is not exposed for provider ${account.providerId}`,
          code: "buddy_unsupported",
        };
      }
      let credential: string;
      try {
        credential = await refreshDeps.resolveCredential(
          account.providerId as ProviderId,
          account.id,
        );
      } catch (err) {
        set.status = 502;
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Credential read failed",
          code: "credential_failed",
        };
      }
      const collector = providerRegistry.hasQuotaCollector(account.providerId)
        ? await providerRegistry.resolveQuotaCollector(account.providerId)
        : undefined;
      const signal = signalFetch(timeoutSignal(request.signal, QUOTA_REFRESH_TIMEOUT_MS));
      const [status, quota] = await Promise.all([
        fetchDailyCheckinStatus({
          providerId: account.providerId,
          accountId: account.id,
          credential,
          fetcher: signal,
        }),
        collector
          ? collector(credential, signal)
          : Promise.resolve({
              source: account.providerId,
              plan: null,
              windows: [],
              error: "No quota collector is registered for this provider.",
            }),
      ]);
      const summary = summarizeBuddyQuota(quota.windows ?? []);
      const dayKey = checkinDayKeyFor(account.providerId);
      if (status.state === "completed" || status.state === "due") {
        await recordCheckinEvidence(redis, account.providerId, account.id, {
          state: status.state,
          dayKey,
          observedAt: new Date().toISOString(),
          credit: null,
          streakDays: status.streakDays,
        }).catch(() => undefined);
      }
      const evidence = await readCheckinEvidence(redis, account.providerId, account.id, dayKey).catch(
        () => null,
      );
      return {
        ok: true,
        accountId: account.id,
        ...summary,
        dailyCredit: status.dailyCredit,
        checkin: {
          state: status.state,
          streakDays: status.streakDays,
          error: status.error,
          lastCredit: evidence?.state === "completed" ? evidence.credit : null,
        },
        quotaError: quota.error ?? null,
      };
    })
    .post("/accounts/:id/activity-report", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:write");
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(eq(providerAccounts.id, params.id), eq(providerAccounts.tenantId, access.tenantId)),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${params.id} not found`, code: "not_found" };
      }
      if (!supportsAccountCheckin(account.providerId)) {
        set.status = 400;
        return {
          error: `Activity report is not supported for provider ${account.providerId}`,
          code: "report_unsupported",
        };
      }
      // One report per account per day lights the login streak; more is
      // rate-limit bait, so the sweep's check-in day marker gates this too.
      // The marker only proves an attempt happened today — the growth event is
      // a different upstream call, but sharing the marker keeps the "one
      // growth action per day" budget honest across both buttons.
      let alreadyReported = false;
      try {
        alreadyReported =
          (await redis.get(ledgerKey(checkinDayKeyFor(account.providerId), account.id))) !== null;
      } catch {
        alreadyReported = false;
      }
      if (alreadyReported) {
        return {
          ok: true,
          status: 200,
          data: { id: account.id, state: "reported", alreadyToday: true },
          message: "Activity already reported today",
        };
      }
      let result: BuddyActivityReportResult;
      try {
        const credential = await refreshDeps.resolveCredential(
          account.providerId as ProviderId,
          account.id,
        );
        // The growth event scores by uid, and only a JWT carries one. An
        // opaque API key must fail closed here — reporting it under another
        // account's uid would poison someone else's streak.
        const userId = buddyAccountUid(credential);
        if (!userId) {
          set.status = 400;
          return {
            error: "Activity report needs an OAuth account (no uid in this credential)",
            code: "report_requires_oauth",
          };
        }
        result = await fetchBuddyActivityReport({
          providerId: account.providerId,
          accountId: account.id,
          credential,
          userId,
          fetcher: globalThis.fetch,
        });
      } catch (error) {
        result = {
          providerId: account.providerId,
          accountId: account.id,
          state: "error",
          error: error instanceof Error ? error.message : "Activity report failed.",
        };
      }
      if (result.state === "error") {
        set.status = 502;
        return {
          ok: false,
          status: 502,
          data: { id: account.id, state: result.state },
          message: result.error ?? "Activity report failed",
          code: "report_failed",
        };
      }
      return {
        ok: true,
        status: 200,
        data: { id: account.id, state: result.state, alreadyToday: false },
        message: "Activity reported — login streak lit for today",
      };
    })
    .get("/accounts/:id/resets", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(eq(providerAccounts.id, params.id), eq(providerAccounts.tenantId, access.tenantId)),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${params.id} not found`, code: "not_found" };
      }
      if (!supportsAccountReset(account.providerId)) {
        return { availableCount: 0, credits: [] };
      }
      try {
        const credential = await refreshDeps.resolveCredential(
          account.providerId as ProviderId,
          account.id,
        );
        const list = await listAccountResetCredits(account.providerId, credential);
        return list ?? { availableCount: 0, credits: [] };
      } catch (err) {
        return { availableCount: 0, credits: [] };
      }
    })
    .post("/accounts/:id/reset", async ({ request, params, set, body }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:write");
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(eq(providerAccounts.id, params.id), eq(providerAccounts.tenantId, access.tenantId)),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${params.id} not found`, code: "not_found" };
      }
      if (!supportsAccountReset(account.providerId)) {
        set.status = 400;
        return {
          error: `Reset is not supported for provider ${account.providerId}`,
          code: "reset_unsupported",
        };
      }
      const reqBody = (body && typeof body === "object" ? body : {}) as { creditId?: string };
      try {
        const credential = await refreshDeps.resolveCredential(
          account.providerId as ProviderId,
          account.id,
        );
        const outcome = await consumeAccountResetCredit({
          db,
          accountId: account.id,
          providerId: account.providerId,
          credentialRaw: credential,
          creditId: reqBody.creditId,
          snapshotInvalidator,
        });
        if (!outcome.ok) {
          // A business no-op ("nothing_to_reset", "already_redeemed") is not a
          // client error: the request was well-formed and the provider answered.
          // Only a provider-side failure (4xx/5xx) carries a failure status.
          set.status = outcome.status >= 400 ? outcome.status : 200;
          return {
            ok: false,
            code: outcome.code,
            message: outcome.message ?? `Reset failed: ${outcome.code}`,
          };
        }
        if (auditRecorder) {
          await auditRecorder.record({
            access,
            action: "provider_account.recovered",
            target: account.id,
            detail: { reason: "rate_limit_reset_consumed", provider: account.providerId },
          });
        }
        return {
          ok: true,
          code: outcome.code,
          message: outcome.message ?? "Rate limit reset applied successfully",
          creditId: outcome.creditId,
        };
      } catch (err) {
        set.status = 502;
        return {
          ok: false,
          code: "reset_failed",
          message: err instanceof Error ? err.message : "Reset operation failed",
        };
      }
    })
    // ---------------------------------------------------------------------
    // Claimable campaigns (ZCODE start-plan)
    // ---------------------------------------------------------------------
    //
    // A start-plan account can hold time-boxed campaigns that are claimed rather
    // than bought. Listing reads both surfaces that advertise them (billing
    // preview and marketing deliveries); claiming posts one plan id. Claiming is
    // captcha-gated upstream for the campaigns that matter, and that gate is
    // reported as its own outcome so the operator is told to finish in the
    // desktop app instead of retrying a request that can never succeed here.
    .get("/accounts/:id/claims", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(eq(providerAccounts.id, params.id), eq(providerAccounts.tenantId, access.tenantId)),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${params.id} not found`, code: "not_found" };
      }
      if (account.providerId !== "zcode") {
        return { plans: [], errors: [], supported: false };
      }
      try {
        const credential = await refreshDeps.resolveCredential(
          account.providerId as ProviderId,
          account.id,
        );
        const listing = await listZcodeClaims(credential, signalFetch(timeoutSignal(request.signal, QUOTA_REFRESH_TIMEOUT_MS)));
        return { ...listing, supported: true };
      } catch (err) {
        set.status = 502;
        return {
          plans: [],
          errors: [err instanceof Error ? err.message : "Claim listing failed"],
          supported: true,
        };
      }
    })
    // The captcha the claim endpoint expects, so the dashboard can render the
    // same widget the desktop app does instead of dead-ending the operator with
    // "claim it in the app".
    .get("/accounts/:id/claims/verification", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(eq(providerAccounts.id, params.id), eq(providerAccounts.tenantId, access.tenantId)),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${params.id} not found`, code: "not_found" };
      }
      if (account.providerId !== "zcode") {
        set.status = 400;
        return { error: `Claiming is not supported for provider ${account.providerId}`, code: "claim_unsupported" };
      }
      try {
        const credential = await refreshDeps.resolveCredential(
          account.providerId as ProviderId,
          account.id,
        );
        const config = await fetchZcodeClaimVerificationConfig(
          credential,
          signalFetch(timeoutSignal(request.signal, QUOTA_REFRESH_TIMEOUT_MS)),
        );
        return { ok: true, config };
      } catch (err) {
        set.status = 502;
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Captcha config read failed",
          code: "claim_verification_failed",
        };
      }
    })
    .post("/accounts/:id/claims", async ({ request, params, set, body }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:write");
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(eq(providerAccounts.id, params.id), eq(providerAccounts.tenantId, access.tenantId)),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${params.id} not found`, code: "not_found" };
      }
      if (account.providerId !== "zcode") {
        set.status = 400;
        return { error: `Claiming is not supported for provider ${account.providerId}`, code: "claim_unsupported" };
      }
      const payload = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const planId = payload["planId"];
      if (typeof planId !== "string" || planId.trim().length === 0) {
        set.status = 400;
        return { error: "planId is required", code: "invalid_request" };
      }
      // The challenge token is supplied by the dashboard widget. Absent, the
      // claim is attempted bare and the gateway answers its own captcha code,
      // which is reported as the captcha state; present, the claim carries it.
      const captchaParam = typeof payload["captchaParam"] === "string" ? payload["captchaParam"] : "";
      const captchaRegion = typeof payload["captchaRegion"] === "string" ? payload["captchaRegion"] : "";
      try {
        const credential = await refreshDeps.resolveCredential(
          account.providerId as ProviderId,
          account.id,
        );
        const outcome = await claimZcodePlan(
          credential,
          planId,
          signalFetch(timeoutSignal(request.signal, QUOTA_REFRESH_TIMEOUT_MS)),
          { param: captchaParam, region: captchaRegion },
        );
        if (outcome.kind === "claimed") {
          await recordClaimedPlan(redis, account.id, outcome.planId, outcome.endsAt);
          await invalidateQuotaCache(access.tenantId, account.id, redis);
          await snapshotInvalidator?.invalidate();
          if (auditRecorder) {
            await auditRecorder.record({
              access,
              action: "provider_account.recovered",
              target: account.id,
              detail: { reason: "plan_claimed", provider: account.providerId, planId: outcome.planId },
            });
          }
          return { ok: true, status: "claimed", planId: outcome.planId, startsAt: outcome.startsAt, endsAt: outcome.endsAt };
        }
        if (outcome.kind === "captcha_required") {
          // Not a client error and not a transient failure: the campaign is real
          // and the credential works, but the claim must be finished where a
          // human can solve the challenge.
          set.status = 409;
          return {
            ok: false,
            status: "captcha_required",
            planId: outcome.planId,
            message: outcome.message,
            code: "claim_captcha_required",
          };
        }
        if (outcome.kind === "rate_limited") {
          // 429 rather than 502: the request was valid and the campaign exists,
          // so this is the vendor's own throttle and the operator can retry.
          set.status = 429;
          return {
            ok: false,
            status: "rate_limited",
            planId: outcome.planId,
            message: outcome.message,
            code: "claim_rate_limited",
          };
        }
        set.status = 502;
        return {
          ok: false,
          status: "rejected",
          planId: outcome.planId,
          message: outcome.message,
          code: "claim_rejected",
        };
      } catch (err) {
        set.status = 502;
        return {
          ok: false,
          status: "error",
          message: err instanceof Error ? err.message : "Claim operation failed",
          code: "claim_failed",
        };
      }
    })
    /**
     * AutoClaw: the account's points.
     *
     * The desktop client shows this next to the account, and the number comes
     * from a billing facade that answers a bearer alone — no app signature, so
     * this read keeps working even after the client version ages out of the
     * gateway's accepted range.
     */
    /**
     * AutoClaw: accept a balance the desktop client itself just read.
     *
     * The check-in event surface (`/asset-operation/api/v1/checkin/*`) refuses
     * a credential minted by this gateway — measured across the app signature
     * family, the zai token lane, the desktop device headers, and every
     * first-party origin. The wallet route still answers, so the balance is
     * readable directly; what is not readable is the *event* state, which only
     * the running client can report.
     *
     * Rather than forge that client, this route accepts what it says: a relay
     * posts the numbers the app's own Credits screen is showing, and the credits
     * read prefers them while they are fresh. Stale observations are ignored, so
     * a relay that stops running degrades to the vendor read instead of pinning
     * a number that has since moved.
     */
    .post(
      "/accounts/:id/credits/observed",
      {
        body: t.Object({
          /** Total points across every wallet, as the app's Credits screen shows. */
          totalPoints: t.Number(),
          /** Points in the daily wallet when the app reports it separately. */
          dailyPoints: t.Optional(t.Number()),
          /** Vendor day the app's card was showing, `YYYY-MM-DD`. */
          checkinDate: t.Optional(t.String()),
          /** `claimed` / `processing` / `unclaimed` from the app's card. */
          claimStatus: t.Optional(t.String()),
          /** Points granted by today's check-in, when the app reports them. */
          claimedAmount: t.Optional(t.Number()),
          /** Current streak length, when the app reports it. */
          streakDays: t.Optional(t.Number()),
        }),
      },
      async ({ request, params, body, set }) => {
        const access = requireTenantScope(accessResolver(request), "dashboard:write");
        const rows = await db
          .select({ id: providerAccounts.id, providerId: providerAccounts.providerId })
          .from(providerAccounts)
          .where(
            and(
              eq(providerAccounts.id, params.id),
              // Same visibility rule the credits read uses. A migrated account
              // carries no tenant, and matching only owned rows answered 404 for
              // the very account the card was rendering — so a relay could never
              // post to it while the read worked.
              or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, access.tenantId)),
            ),
          )
          .limit(1);
        const account = rows[0];
        if (!account) {
          set.status = 404;
          return { error: `Account ${params.id} not found`, code: "not_found" };
        }
        if (account.providerId !== "autoclaw") {
          set.status = 400;
          return {
            error: `Observed credits are only accepted for autoclaw accounts`,
            code: "observed_unsupported",
          };
        }
        const observedAt = new Date();
        const envelope = {
          v: 1,
          observedAt: observedAt.toISOString(),
          totalPoints: body.totalPoints,
          dailyPoints: body.dailyPoints ?? null,
          checkinDate: body.checkinDate ?? null,
          claimStatus: body.claimStatus ?? null,
          claimedAmount: body.claimedAmount ?? null,
          streakDays: body.streakDays ?? null,
        };
        try {
          await redis.set(
            observedCreditsKey(account.id),
            JSON.stringify(envelope),
            "EX",
            OBSERVED_CREDITS_TTL_SECONDS,
          );
        } catch (error) {
          set.status = 503;
          return {
            error: error instanceof Error ? error.message : "Observation store unavailable",
            code: "observed_store_unavailable",
          };
        }
        // A claim the app reports makes the day marker unnecessary: the sweep
        // reads that marker to decide whether the account still needs a pass.
        if (body.claimStatus === "claimed" && typeof body.checkinDate === "string") {
          await redis
            .set(
              ledgerKey(body.checkinDate, account.id),
              "1",
              "EX",
              3 * 24 * 60 * 60,
            )
            .catch(() => undefined);
        }
        await redis.del(notificationCacheKey(account.id)).catch(() => undefined);
        if (body.claimStatus === "claimed" && body.checkinDate === checkinDayKeyFor("autoclaw")) {
          await recordCheckinEvidence(redis, "autoclaw", account.id, {
            state: "completed",
            dayKey: body.checkinDate,
            observedAt: envelope.observedAt,
            credit: body.claimedAmount ?? null,
            streakDays: body.streakDays ?? null,
          });
        }
        return { ok: true, observedAt: envelope.observedAt };
      },
    )
    .get("/accounts/:id/credits", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      // Unowned accounts are visible to every tenant through `/quota/overview`,
      // so the points read has to follow the same rule; scoping it to owned rows
      // alone answered 404 for the account the card was rendering.
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(
            eq(providerAccounts.id, params.id),
            or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, access.tenantId)),
          ),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${params.id} not found`, code: "not_found" };
      }
      if (account.providerId !== "autoclaw") {
        set.status = 400;
        return {
          ok: false,
          error: `Credits are not exposed for provider ${account.providerId}`,
          code: "credits_unsupported",
        };
      }
      // A fresh reading relayed from the running desktop client is the better
      // answer, and on this provider sometimes the only one: the event surface
      // refuses a credential this gateway mints, so the card's own state is
      // reachable solely through the app. Reading it first also means the vendor
      // path becomes an enrichment rather than a prerequisite — a key that has
      // aged out of the gateway's accepted range still leaves the operator with
      // the number that is on his screen.
      const observed = await readObservedCredits(redis, account.id);
      const checkedInToday =
        (await redis.get(ledgerKey(checkinDayKeyFor("autoclaw"), account.id))) !== null;

      let walletEmail: string | null = null;
      let vendorError: string | null = null;
      try {
        const credential = await refreshDeps.resolveCredential(
          account.providerId as ProviderId,
          account.id,
        );
        // Campaign grants (the "Limited-time Bonus" family) are paid when the
        // server sees the account active, and the desktop client is what
        // normally supplies that signal. Posting it here means an account that
        // lives only in this gateway still collects the period's reward instead
        // of waiting for someone to open the app on a desktop.
        await reportAutoClawActivity(
          credential,
          signalFetch(timeoutSignal(request.signal, QUOTA_REFRESH_TIMEOUT_MS)),
        );
        const wallet = await fetchAutoClawWallet(
          credential,
          signalFetch(timeoutSignal(request.signal, QUOTA_REFRESH_TIMEOUT_MS)),
        );
        walletEmail = wallet.email;
        if (observed === null) {
          return { ok: true, wallet, checkedInToday };
        }
      } catch (err) {
        vendorError = err instanceof Error ? err.message : "Credit read failed";
      }

      if (observed !== null) {
        return {
          ok: true,
          wallet: {
            totalBalance: observed.totalPoints,
            dailyPoints: observed.dailyPoints,
            // The relay does not read the profile route, so email is the
            // vendor's answer when it answered at all — never a fabricated "".
            email: walletEmail,
            updatedAt: observed.observedAt,
          },
          checkedInToday: observed.claimStatus === "claimed" ? true : checkedInToday,
          observed: {
            source: "desktop-relay",
            observedAt: observed.observedAt,
            claimStatus: observed.claimStatus,
            claimDate: observed.checkinDate,
            claimedAmount: observed.claimedAmount,
            streakDays: observed.streakDays,
          },
          ...(vendorError === null ? {} : { vendorError }),
        };
      }
      set.status = 502;
      return {
        ok: false,
        error: vendorError ?? "Credit read failed",
        code: "credits_failed",
      };
    })
    /**
     * AutoClaw: the points ledger, newest first.
     *
     * Grants and model charges are the same stream with a signed amount, so one
     * route serves both the "where did my points go" question and the "what did
     * I earn" one; `direction` narrows it upstream rather than filtering here,
     * because the page the operator sees must match the page the vendor paged.
     */
    .get("/accounts/:id/credits/expiring", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(
            eq(providerAccounts.id, params.id),
            or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, access.tenantId)),
          ),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${params.id} not found`, code: "not_found" };
      }
      if (account.providerId !== "autoclaw") {
        set.status = 400;
        return {
          ok: false,
          error: `Point expiry is not exposed for provider ${account.providerId}`,
          code: "credits_unsupported",
        };
      }
      const url = new URL(request.url);
      const rawWithin = Number(url.searchParams.get("withinDays") ?? "7");
      const withinDays = Number.isFinite(rawWithin)
        ? Math.min(Math.max(Math.trunc(rawWithin), 1), 60)
        : 7;
      try {
        const credential = await refreshDeps.resolveCredential(
          account.providerId as ProviderId,
          account.id,
        );
        const summary = await fetchAutoClawExpirySummary(credential, fetch, { withinDays });
        return { ok: true, ...summary };
      } catch (err) {
        set.status = 502;
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Expiry summary read failed",
          code: "credits_expiry_failed",
        };
      }
    })
    .get("/accounts/:id/credits/history", async ({ request, params, set }) => {
      const access = requireTenantScope(accessResolver(request), "dashboard:read");
      const rows = await db
        .select()
        .from(providerAccounts)
        .where(
          and(
            eq(providerAccounts.id, params.id),
            or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, access.tenantId)),
          ),
        )
        .limit(1);
      const account = rows[0];
      if (!account) {
        set.status = 404;
        return { error: `Account ${params.id} not found`, code: "not_found" };
      }
      if (account.providerId !== "autoclaw") {
        set.status = 400;
        return {
          ok: false,
          error: `Credit history is not exposed for provider ${account.providerId}`,
          code: "credits_unsupported",
        };
      }
      const url = new URL(request.url);
      const rawDirection = url.searchParams.get("direction") ?? "all";
      if (rawDirection !== "all" && rawDirection !== "income" && rawDirection !== "expense") {
        set.status = 400;
        return {
          ok: false,
          error: "direction must be one of: all, income, expense",
          code: "invalid_request",
        };
      }
      const cursor = url.searchParams.get("cursor") ?? undefined;
      const rawPageSize = Number(url.searchParams.get("pageSize") ?? "20");
      const pageSize = Number.isFinite(rawPageSize)
        ? Math.min(Math.max(Math.trunc(rawPageSize), 1), 100)
        : 20;
      try {
        const credential = await refreshDeps.resolveCredential(
          account.providerId as ProviderId,
          account.id,
        );
        const page = await fetchAutoClawLedger(
          credential,
          {
            direction: rawDirection as AutoClawLedgerDirection,
            ...(cursor ? { cursor } : {}),
            pageSize,
          },
          signalFetch(timeoutSignal(request.signal, QUOTA_REFRESH_TIMEOUT_MS)),
        );
        return { ok: true, ...page };
      } catch (err) {
        set.status = 502;
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Ledger read failed",
          code: "credits_history_failed",
        };
      }
    });
}
