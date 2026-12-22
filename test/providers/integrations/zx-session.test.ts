import { describe, expect, test } from "bun:test";
import { createZxToken, exchangeZxPoints, probeZxWebCookie, readZxCheckinState, readZxProfile, readZxQuotaPerUnit, readZxQuotaSummary, readZxWebProfile, zxProfilesMatch } from "../../../src/providers/integrations/zx/zx-session";

function response(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ success: true, data }), { status, headers: { "content-type": "application/json" } });
}

describe("12ZX session client", () => {
  test("maps profile and check-in state without exposing raw response objects", async () => {
    const fetcher = (async (input: RequestInfo | URL) => String(input).endsWith("/api/user/self")
      ? response({ id: 42, username: "operator", email: "a@example.test", status: "active" })
      : response({ enabled: true, today_checked_in: false, reward_points: 60, continuous_days: 3, total_days: 9, date: "2026-12-21" })) as unknown as typeof fetch;
    expect(await readZxProfile("opaque-token", fetcher)).toEqual({ userId: "42", username: "operator", email: "a@example.test", status: "active" });
    expect(await readZxCheckinState("opaque-token", fetcher)).toEqual({ enabled: true, claimedToday: false, rewardPoints: 60, continuousDays: 3, totalDays: 9, date: "2026-12-21" });
  });

  test("reads the public quota-per-unit conversion from status", async () => {
    const fetcher = (async () => Response.json({ data: { quota_per_unit: 500_000 } })) as unknown as typeof fetch;
    expect(await readZxQuotaPerUnit(fetcher)).toBe(500_000);
  });

  test("maps expiring quota summary fields", async () => {
    const fetcher = (async () => response({ balance: 10, expiring_quota_24h: 2, nearest_expiry_at: 1_800_000_000, expires_in_seconds: 3600 })) as unknown as typeof fetch;
    expect(await readZxQuotaSummary("opaque-token", fetcher)).toEqual({ balance: 10, expiringQuota24h: 2, nearestExpiryAt: 1_800_000_000, expiresInSeconds: 3600, keyRenewLocked: false, quotaRenewLocked: false });
  });

  test("uses the points-to-units rate supplied by the current public offer", async () => {
    let requestBody: Record<string, unknown> | undefined;
    let requestOrigin: string | null | undefined;
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requestOrigin = new Headers(init?.headers).get("origin");
      return Response.json({ status: "applied" });
    }) as unknown as typeof fetch;
    await exchangeZxPoints("web-cookie", { userId: "42", points: 3, units: 30, requestId: "stable-request-id" }, fetcher);
    expect(requestBody?.points).toBe(3);
    expect(requestBody?.units).toBe(30);
    expect(requestBody?.expectedUserId).toBe("42");
    // 12ZX rejects the exchange POST with 403 "请求来源不正确" when Origin is missing.
    expect(requestOrigin).toBe("https://www.12zx.net");
  });

  test("matches API and web sessions by normalized email when vendor IDs differ", async () => {
    const webFetcher = (async () => Response.json({ id: "web-9", user: { email: " ZX@Example.test " } })) as unknown as typeof fetch;
    const web = await readZxWebProfile("opaque-cookie", webFetcher);
    expect(web).toEqual({ userId: "web-9", email: "ZX@Example.test" });
    expect(zxProfilesMatch({ userId: "api-7", username: "zx-user", email: "zx@example.test", status: "active" }, web)).toBe(true);
    expect(zxProfilesMatch({ userId: "api-7", username: "zx-user", email: "other@example.test", status: "active" }, web)).toBe(false);
    expect(zxProfilesMatch({ userId: "api-7", username: "zx-user", email: null, status: "active" }, web)).toBe(false);
  });

  test("creates a bounded-expiry token and rejects zero or over-day expiry", async () => {
    let sent: Record<string, unknown> | undefined;
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return response({ id: "tk-1", key: "secret-key" });
    }) as unknown as typeof fetch;
    const created = await createZxToken("opaque-token", { name: "test", expiresInHours: 24 }, fetcher);
    expect(created.id).toBe("tk-1");
    expect(created.key).toBe("secret-key");
    expect(sent?.name).toBe("test");
    expect(typeof sent?.expired_time).toBe("number");
    await expect(createZxToken("opaque-token", { name: "x", expiresInHours: 0 }, fetcher)).rejects.toThrow("1 and 24");
    await expect(createZxToken("opaque-token", { name: "x", expiresInHours: 25 }, fetcher)).rejects.toThrow("1 and 24");
  });

  test("detects a dead web session instead of assuming the cookie still works", async () => {
    const valid = (async () => Response.json({ id: "web-9", user: { email: "zx@example.test" } })) as unknown as typeof fetch;
    expect(await probeZxWebCookie("opaque-cookie", valid)).toEqual({ state: "valid", userId: "web-9", email: "zx@example.test" });

    const loggedOut = (async () => Response.json({})) as unknown as typeof fetch;
    expect((await probeZxWebCookie("opaque-cookie", loggedOut)).state).toBe("expired");

    const rejected = (async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch;
    expect((await probeZxWebCookie("opaque-cookie", rejected)).state).toBe("expired");

    const wrongAccount = (async () => Response.json({ id: "web-9", user: { email: "other@example.test" } })) as unknown as typeof fetch;
    expect((await probeZxWebCookie("opaque-cookie", wrongAccount, "zx@example.test")).state).toBe("expired");
  });
});
