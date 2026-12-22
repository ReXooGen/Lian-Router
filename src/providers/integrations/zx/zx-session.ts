import {
  ZX_API_ORIGIN,
  ZX_PUBLIC_AI_OFFER_ID,
  ZX_WEB_ORIGIN,
} from "./zx-onboarding-config";

export type ZxFetch = typeof fetch;
export interface ZxProfile {
  readonly userId: string;
  readonly username: string;
  readonly email: string | null;
  readonly status: string;
}
export interface ZxCheckinState {
  readonly enabled: boolean;
  readonly claimedToday: boolean;
  readonly rewardPoints: number;
  readonly continuousDays: number;
  readonly totalDays: number;
  readonly date: string | null;
}
export interface ZxQuotaSummary {
  readonly balance: number;
  readonly expiringQuota24h: number;
  readonly nearestExpiryAt: number | null;
  readonly expiresInSeconds: number | null;
  /** Vendor-side admin lock: true means the renew endpoint will refuse. */
  readonly keyRenewLocked: boolean;
  readonly quotaRenewLocked: boolean;
}
export interface ZxToken {
  readonly id: string;
  readonly name: string;
  readonly status: number;
  readonly createdAt: number | null;
  readonly expiresAt: number | null;
  readonly remainingQuota: number;
  readonly unlimitedQuota: boolean;
  readonly boundPoolName: string | null;
}
export interface ZxExchangeOffer {
  readonly id: string;
  readonly name: string;
  readonly rate: number;
  readonly enabled: boolean;
  readonly minimumLevel: number;
}
export type ZxWebCookieState = "valid" | "expired";

export interface ZxWebCookieProbe {
  readonly state: ZxWebCookieState;
  readonly userId: string | null;
  readonly email: string | null;
}
export interface ZxExchangeState {
  readonly available: number;
  readonly level: number;
  readonly offers: readonly ZxExchangeOffer[];
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}
function envelopeData(value: unknown): unknown {
  const root = record(value);
  if (!root) throw new Error("Invalid 12ZX response");
  if (root.success === false) throw new Error("12ZX rejected the request");
  return root.data ?? root;
}
function finite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function identifier(value: unknown): string | null {
  return text(value) ?? (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : null);
}
async function json(fetcher: ZxFetch, url: string, token: string, init: RequestInit = {}): Promise<unknown> {
  const headers = new Headers(init.headers);
  // 12ZX's own dashboard sends the access token as the raw Authorization value.
  headers.set("Authorization", token);
  headers.set("Accept", "application/json");
  if (init.body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetcher(url, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`12ZX request failed (${response.status})`);
  return envelopeData(await response.json());
}
function api(fetcher: ZxFetch, path: string, token: string, init?: RequestInit): Promise<unknown> {
  return json(fetcher, `${ZX_API_ORIGIN}${path}`, token, init);
}
function cookieHeader(value: string): string {
  return `__Secure-next-auth.session-token=${value}`;
}

export async function readZxProfile(token: string, fetcher: ZxFetch = fetch): Promise<ZxProfile> {
  const data = record(await api(fetcher, "/api/user/self", token));
  const userId = data && (text(data.id) ?? (typeof data.id === "number" && Number.isFinite(data.id) ? String(data.id) : null));
  if (!data || userId === null) throw new Error("12ZX session is not valid");
  return {
    userId,
    username: text(data.username) ?? text(data.name) ?? "12ZX account",
    email: text(data.email),
    status: text(data.status) ?? "active",
  };
}

export async function readZxCheckinState(token: string, fetcher: ZxFetch = fetch): Promise<ZxCheckinState> {
  const data = record(await api(fetcher, "/api/user/checkin", token));
  if (!data) throw new Error("12ZX returned an invalid check-in state");
  return {
    enabled: data.enabled === true,
    claimedToday: data.today_checked_in === true || data.claimed_today === true,
    rewardPoints: finite(data.reward_points),
    continuousDays: finite(data.continuous_days),
    totalDays: finite(data.total_days),
    date: text(data.date),
  };
}

export async function claimZxCheckin(token: string, fetcher: ZxFetch = fetch): Promise<unknown> {
  return api(fetcher, "/api/user/checkin", token, { method: "POST", body: "{}" });
}

export async function readZxQuotaPerUnit(fetcher: ZxFetch = fetch): Promise<number | null> {
  const response = await fetcher(`${ZX_API_ORIGIN}/api/status`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) return null;
  const root = record(await response.json());
  const data = record(root?.data) ?? root;
  const rate = data ? finite(data.quota_per_unit, 0) : 0;
  return rate > 0 ? rate : null;
}

export async function readZxQuotaSummary(token: string, fetcher: ZxFetch = fetch): Promise<ZxQuotaSummary> {
  const data = record(await api(fetcher, "/api/user/self/public-quota/summary", token));
  if (!data) throw new Error("12ZX returned an invalid quota summary");
  return {
    balance: finite(data.balance),
    expiringQuota24h: finite(data.expiring_quota_24h),
    nearestExpiryAt: finite(data.nearest_expiry_at, 0) || null,
    expiresInSeconds: finite(data.expires_in_seconds, 0) || null,
    keyRenewLocked: data.key_renew_locked === true,
    quotaRenewLocked: data.quota_renew_locked === true,
  };
}

/**
 * Renews the 12ZX public balance for 24 hours.
 *
 * The vendor gates this on Cloudflare Turnstile: the token is minted by the
 * widget on `api.12zx.net` (site key from `/api/status`, action
 * `quota_renew`) and replayed in `X-Turnstile-Token`. It is single-use and
 * expires in ~5 minutes, so it must be consumed immediately.
 */
export async function renewZxPublicQuota(
  token: string,
  turnstileToken: string,
  fetcher: ZxFetch = fetch,
): Promise<{ readonly message: string | null }> {
  return renewCall(fetcher, "/api/user/self/public-quota/renew", token, turnstileToken, {});
}

/**
 * Renews one 12ZX API key for 24 hours.
 *
 * `renewQuota` mirrors the vendor's own checkbox: renew the public balance in
 * the same human verification step instead of asking for a second one.
 */
export async function renewZxToken(
  token: string,
  tokenId: string,
  options: { readonly turnstileToken: string; readonly renewQuota: boolean },
  fetcher: ZxFetch = fetch,
): Promise<{ readonly message: string | null }> {
  if (!tokenId.trim()) throw new Error("12ZX key id is required");
  return renewCall(fetcher, `/api/token/${encodeURIComponent(tokenId)}/renew`, token, options.turnstileToken, {
    renew_quota: options.renewQuota === true,
  });
}

/** Shared POST+envelope handling for both renew endpoints. */
async function renewCall(
  fetcher: ZxFetch,
  path: string,
  token: string,
  turnstileToken: string,
  body: Record<string, unknown>,
): Promise<{ readonly message: string | null }> {
  if (!turnstileToken.trim()) throw new Error("A Turnstile token is required for 12ZX renewal");
  const headers = new Headers();
  headers.set("Authorization", token);
  headers.set("Accept", "application/json");
  headers.set("Content-Type", "application/json");
  headers.set("X-Turnstile-Token", turnstileToken.trim());
  const response = await fetcher(`${ZX_API_ORIGIN}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = record(await response.json().catch(() => null));
  if (!response.ok || payload?.success === false) {
    throw new Error(text(payload?.message) ?? `12ZX renewal failed (${response.status})`);
  }
  return { message: text(payload?.message) };
}

export async function listZxTokens(token: string, fetcher: ZxFetch = fetch): Promise<readonly ZxToken[]> {
  const raw = await api(fetcher, "/api/token/", token);
  const data = Array.isArray(raw) ? raw : record(raw)?.tokens;
  if (!Array.isArray(data)) throw new Error("12ZX returned an invalid token list");
  return data.flatMap((item): ZxToken[] => {
    const row = record(item);
    if (!row || identifier(row.id) === null) return [];
    const pool = text(row.bound_pool_display_name);
    return [{
      id: identifier(row.id)!, name: text(row.name) ?? "API key", status: finite(row.status),
      createdAt: finite(row.created_time, 0) || null,
      expiresAt: finite(row.expired_time, 0) || null,
      remainingQuota: finite(row.remain_quota), unlimitedQuota: row.unlimited_quota === true,
      boundPoolName: pool,
    }];
  });
}

export async function createZxToken(
  token: string,
  options: { readonly name: string; readonly expiresInHours: number },
  fetcher: ZxFetch = fetch,
): Promise<{ readonly id: string; readonly key: string; readonly expiresAt: number }> {
  const name = options.name.trim();
  if (!name || name.length > 100) throw new Error("Key name must be 1–100 characters");
  if (!Number.isInteger(options.expiresInHours) || options.expiresInHours < 1 || options.expiresInHours > 24) {
    throw new Error("Expiry must be between 1 and 24 hours");
  }
  const expiresAt = Math.floor(Date.now() / 1000) + options.expiresInHours * 3600;
  const data = record(await api(fetcher, "/api/token/", token, {
    method: "POST",
    body: JSON.stringify({ name, remain_quota: 0, unlimited_quota: true, quota_limit_5h: 0, quota_limit_24h: 0, quota_limit_7d: 0, expired_time: expiresAt, bound_pool_id: 0, concurrent_limit: 0, models: [] }),
  }));
  const id = data && identifier(data.id);
  if (!id) throw new Error("12ZX did not return the new key id");
  let key = data && (text(data.key) ?? text(record(data.token)?.key));
  if (!key) {
    const revealedRaw = await api(fetcher, `/api/token/${encodeURIComponent(id)}/key`, token, { method: "POST", body: "{}" });
    const revealed = record(revealedRaw);
    key = (revealed && text(revealed.key)) ?? text(record(revealed?.token)?.key);
  }
  if (!key) throw new Error("12ZX did not return the new key");
  return { id, key, expiresAt };
}

export async function deleteZxToken(id: string, token: string, fetcher: ZxFetch = fetch): Promise<void> {
  await api(fetcher, `/api/token/${encodeURIComponent(id)}`, token, { method: "DELETE" });
}

export interface ZxWebProfile {
  readonly userId: string;
  readonly email: string | null;
}

export async function readZxWebProfile(cookie: string, fetcher: ZxFetch = fetch): Promise<ZxWebProfile> {
  const response = await fetcher(`${ZX_WEB_ORIGIN}/api/auth/session`, {
    headers: { Cookie: cookieHeader(cookie), Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("12ZX web session is not valid");
  const data = record(await response.json());
  const user = record(data?.user);
  const rawId = data?.id ?? user?.id;
  const userId = text(rawId) ?? (typeof rawId === "number" && Number.isFinite(rawId) ? String(rawId) : null);
  if (!userId) throw new Error("12ZX web session is not valid");
  return { userId, email: text(user?.email) ?? text(data?.email) };
}

/**
 * Checks whether a stored `www.12zx.net` cookie still authenticates.
 *
 * NextAuth answers `{}` with a 200 once a session token is dead, so a missing
 * user id is an expiry signal, not an empty profile. A supplied `expectedEmail`
 * turns an account switch into an expiry too, because the stored cookie is then
 * useless for this row even though it is live for someone else.
 */
export async function probeZxWebCookie(cookie: string, fetcher: ZxFetch = fetch, expectedEmail?: string | null): Promise<ZxWebCookieProbe> {
  try {
    const web = await readZxWebProfile(cookie, fetcher);
    const wanted = expectedEmail?.trim().toLowerCase();
    if (wanted && web.email?.trim().toLowerCase() !== wanted) return { state: "expired", userId: null, email: null };
    return { state: "valid", userId: web.userId, email: web.email };
  } catch {
    return { state: "expired", userId: null, email: null };
  }
}

export function zxProfilesMatch(api: ZxProfile, web: ZxWebProfile): boolean {
  if (api.userId === web.userId) return true;
  const apiEmail = api.email?.trim().toLocaleLowerCase();
  const webEmail = web.email?.trim().toLocaleLowerCase();
  return apiEmail !== undefined && apiEmail.length > 0 && apiEmail === webEmail;
}

export async function readZxExchangeState(cookie: string, fetcher: ZxFetch = fetch): Promise<ZxExchangeState> {
  const response = await fetcher(`${ZX_WEB_ORIGIN}/api/user/exchange`, {
    headers: { Cookie: cookieHeader(cookie), Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("12ZX exchange request failed");
  const root = record(await response.json());
  const account = root && record(root.account);
  const offers = root && Array.isArray(root.offers) ? root.offers : [];
  return {
    available: finite(account?.available),
    level: finite(account?.level),
    offers: offers.flatMap((item): ZxExchangeOffer[] => {
      const row = record(item);
      if (!row || text(row.id) === null) return [];
      return [{ id: String(row.id), name: text(row.name) ?? "Exchange", rate: finite(row.rate, 10), enabled: row.enabled === true, minimumLevel: finite(row.min_level, 1) }];
    }),
  };
}

export async function exchangeZxPoints(
  cookie: string,
  request: { readonly userId: string; readonly points: number; readonly units: number; readonly requestId: string },
  fetcher: ZxFetch = fetch,
): Promise<unknown> {
  if (!Number.isInteger(request.points) || request.points < 1) throw new Error("Points must be a positive integer");
  const response = await fetcher(`${ZX_WEB_ORIGIN}/api/user/exchange`, {
    method: "POST",
    headers: {
      Cookie: cookieHeader(cookie),
      Accept: "application/json",
      "Content-Type": "application/json",
      // 12ZX's exchange endpoint rejects a same-site POST with
      // 403 {"error":"请求来源不正确"} unless the browser Origin header is
      // present. Sending it is required; without it every exchange returned
      // 502 from the console route.
      Origin: ZX_WEB_ORIGIN,
      Referer: `${ZX_WEB_ORIGIN}/dashboard`,
    },
    body: JSON.stringify({ expectedUserId: request.userId, id: ZX_PUBLIC_AI_OFFER_ID, points: request.points, units: request.units, requestId: request.requestId }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`12ZX exchange failed (${response.status})`);
  return response.json();
}
