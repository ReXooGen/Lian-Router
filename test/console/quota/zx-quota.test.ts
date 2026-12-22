import { expect, test } from "bun:test";
import { Elysia } from "elysia";
import { matchZxStoredSession, registerZxQuotaRoutes } from "../../../src/console/quota/zx-quota";
import type { ZxVendorSessionSecrets, ZxVendorSessionStore } from "../../../src/providers/integrations/zx/zx-vendor-session-store";
import type { AccessDecision } from "../../../src/security/access-control";

const TENANT = "11111111-1111-4111-8111-111111111111";
const access: AccessDecision = { id: "test-key", tenantId: TENANT, scopes: ["dashboard:read", "dashboard:write"], admissionIdentity: "test-user" };

function memoryStore() {
  const rows = new Map<string, ZxVendorSessionSecrets>();
  let sequence = 0;
  const store: ZxVendorSessionStore = {
    async save(_tenantId, profile, accessToken, webCookie = null, webUserId = null) {
      const id = `session-${++sequence}`;
      const row = { id, username: profile.username, email: profile.email, hasWebCookie: webCookie !== null, webCookieState: webCookie ? "valid" as const : "unknown" as const, webCookieCheckedAt: null, connectedAt: new Date(0).toISOString(), accessToken, webCookie, webUserId };
      rows.set(id, row);
      const { accessToken: _access, webCookie: _cookie, webUserId: _webId, ...publicRow } = row;
      return publicRow;
    },
    async list() { return [...rows.values()].map(({ accessToken: _access, webCookie: _cookie, webUserId: _webId, ...row }) => row); },
    async get(_tenantId, id) { return rows.get(id) ?? null; },
    async setWebCookie(_tenantId, id, cookie, webUserId) {
      const row = rows.get(id);
      if (!row) return false;
      rows.set(id, { ...row, webCookie: cookie, webUserId, hasWebCookie: true, webCookieState: "valid" });
      return true;
    },
    async markWebCookieState(_tenantId, id, state) {
      const row = rows.get(id);
      if (!row) return false;
      rows.set(id, { ...row, webCookieState: state, webCookieCheckedAt: new Date(0).toISOString() });
      return true;
    },
    async listTenantIds() { return [TENANT]; },
    async delete(_tenantId, id) { return rows.delete(id); },
  };
  return { store, rows };
}

const fetcher = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.endsWith("/api/user/self")) return Response.json({ success: true, data: { id: 7, username: "zx-user", email: "zx@example.test", status: "active" } });
  if (url.endsWith("/api/user/checkin")) return Response.json({ success: true, data: { enabled: true, today_checked_in: true, reward_points: 3, continuous_days: 2, total_days: 4 } });
  if (url.endsWith("/api/user/self/public-quota/summary")) return Response.json({ success: true, data: { balance: 5 } });
  if (url.endsWith("/api/token/")) return Response.json({ success: true, data: [{ id: "12", name: "key", status: 1, expired_time: 1_800_000_000 }] });
  return new Response("not found", { status: 404 });
}) as unknown as typeof fetch;

function appFor(store: ZxVendorSessionStore, requestFetcher: typeof fetch = fetcher) {
  const app = new Elysia();
  registerZxQuotaRoutes(app, {
    db: {} as never,
    accessResolver: request => request.headers.has("x-no-auth") ? undefined : access,
    sessions: store,
    providerAccounts: { createZxKeyAccount: async () => { throw new Error("not used"); }, syncAccountModels: async () => ({ synced: 0 }) },
    fetcher: requestFetcher,
  });
  return app;
}

test("linking a ZX session validates upstream profile and never echoes token secrets", async () => {
  const { store, rows } = memoryStore();
  const app = appFor(store);
  const response = await app.handle(new Request("http://localhost/quota/zx-vendor-sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accessToken: "opaque-sensitive-token" }) }));
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain("zx-user");
  expect(body).not.toContain("opaque-sensitive-token");
  expect(rows.size).toBe(1);
});

test("linking a ZX cookie matches same-account email when vendor IDs differ", async () => {
  const { store, rows } = memoryStore();
  const requestFetcher = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/api/user/self")) return Response.json({ success: true, data: { id: 7, username: "zx-user", email: "zx@example.test", status: "active" } });
    if (String(input).endsWith("/api/auth/session")) return Response.json({ id: "web-account-9", user: { email: " ZX@example.test " } });
    return fetcher(input);
  }) as unknown as typeof fetch;
  const app = appFor(store, requestFetcher);
  const response = await app.handle(new Request("http://localhost/quota/zx-vendor-sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accessToken: "opaque-sensitive-token", webCookie: "opaque-web-cookie" }) }));
  expect(response.status).toBe(200);
  expect(rows.get("session-1")?.webUserId).toBe("web-account-9");
});


test("links a validated www cookie to an existing ZX session", async () => {
  const { store, rows } = memoryStore();
  await store.save(TENANT, { userId: "7", username: "zx-user", email: "zx@example.test", status: "active" }, "opaque-api-token");
  const requestFetcher = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/api/auth/session")) return Response.json({ id: "web-9", user: { email: "ZX@example.test" } });
    return fetcher(input);
  }) as unknown as typeof fetch;
  const app = appFor(store, requestFetcher);
  const response = await app.handle(new Request("http://localhost/quota/zx-vendor-sessions/session-1/web-cookie", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ webCookie: "opaque-web-cookie" }) }));
  expect(response.status).toBe(200);
  expect(rows.get("session-1")?.webCookie).toBe("opaque-web-cookie");
  expect(rows.get("session-1")?.webUserId).toBe("web-9");
});

test("imports web cookies for many existing sessions and reports per-account outcomes", async () => {
  const { store, rows } = memoryStore();
  await store.save(TENANT, { userId: "7", username: "zx-user", email: "zx@example.test", status: "active" }, "opaque-api-token");
  await store.save(TENANT, { userId: "8", username: "other-user", email: "other@example.test", status: "active" }, "opaque-api-token-2");
  const requestFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (String(input).endsWith("/api/auth/session")) {
      const cookie = headers.get("cookie") ?? "";
      const id = cookie.includes("first-cookie") ? "web-7" : "web-8";
      return Response.json({ id, user: { email: id === "web-7" ? "zx@example.test" : "other@example.test" } });
    }
    if (String(input).endsWith("/api/user/self")) {
      return headers.get("authorization") === "opaque-api-token-2"
        ? Response.json({ success: true, data: { id: 8, username: "other-user", email: "other@example.test", status: "active" } })
        : Response.json({ success: true, data: { id: 7, username: "zx-user", email: "zx@example.test", status: "active" } });
    }
    return fetcher(input);
  }) as unknown as typeof fetch;
  const app = appFor(store, requestFetcher);
  const response = await app.handle(new Request("http://localhost/quota/zx-vendor-sessions/web-cookies", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entries: [{ webCookie: "first-cookie" }, { webCookie: "second-cookie" }, { webCookie: "first-cookie" }] }) }));
  expect(response.status).toBe(200);
  const body = await response.json() as { results: readonly { username: string | null; linked: boolean; code?: string }[] };
  expect(body.results.length).toBe(3);
  expect(body.results.filter(item => item.linked).length).toBe(2);
  expect(body.results[2]?.code).toBe("duplicate_cookie");
  expect([...rows.values()].filter(row => row.webCookie !== null).length).toBe(2);
});

test("reports cookies that belong to no stored session", async () => {
  const { store } = memoryStore();
  await store.save(TENANT, { userId: "7", username: "zx-user", email: "zx@example.test", status: "active" }, "opaque-api-token");
  const requestFetcher = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/api/auth/session")) return Response.json({ id: "web-stranger", user: { email: "stranger@example.test" } });
    return fetcher(input);
  }) as unknown as typeof fetch;
  const app = appFor(store, requestFetcher);
  const response = await app.handle(new Request("http://localhost/quota/zx-vendor-sessions/web-cookies", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entries: [{ webCookie: "stranger-cookie" }] }) }));
  expect(response.status).toBe(200);
  const body = await response.json() as { results: readonly { linked: boolean; code?: string }[] };
  expect(body.results[0]?.linked).toBe(false);
  expect(body.results[0]?.code).toBe("no_matching_session");
});

test("balance marks a dead web cookie expired instead of claiming it is linked", async () => {
  const { store, rows } = memoryStore();
  await store.save(TENANT, { userId: "7", username: "zx-user", email: "zx@example.test", status: "active" }, "opaque-api-token", "dead-cookie", "web-7");
  const requestFetcher = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/api/auth/session")) return Response.json({});
    return fetcher(input);
  }) as unknown as typeof fetch;
  const app = appFor(store, requestFetcher);
  const response = await app.handle(new Request("http://localhost/quota/zx-balance"));
  expect(response.status).toBe(200);
  const body = await response.json() as { sessions: readonly { exchange: unknown; session: { webCookieState: string; hasWebCookie: boolean } }[] };
  expect(body.sessions[0]?.exchange).toBeNull();
  expect(body.sessions[0]?.session.webCookieState).toBe("expired");
  expect(rows.get("session-1")?.webCookieState).toBe("expired");
});

test("exchange refuses a dead web cookie before calling upstream", async () => {
  const { store, rows } = memoryStore();
  await store.save(TENANT, { userId: "7", username: "zx-user", email: "zx@example.test", status: "active" }, "opaque-api-token", "dead-cookie", "web-7");
  let reachedExchange = false;
  const requestFetcher = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/api/auth/session")) return Response.json({});
    if (String(input).endsWith("/api/user/exchange")) { reachedExchange = true; return Response.json({ account: { available: 5, level: 2 }, offers: [] }); }
    return fetcher(input);
  }) as unknown as typeof fetch;
  const app = appFor(store, requestFetcher);
  const response = await app.handle(new Request("http://localhost/quota/zx-exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "session-1", points: 1 }) }));
  expect(response.status).toBe(409);
  expect((await response.json() as { code: string }).code).toBe("web_session_expired");
  expect(reachedExchange).toBe(false);
  expect(rows.get("session-1")?.webCookieState).toBe("expired");
});

test("reuses a stored session for the same account so browser login never duplicates it", () => {
  const sessions = [
    { id: "session-1", username: "zx-user", email: "zx@example.test", hasWebCookie: false, webCookieState: "unknown" as const, webCookieCheckedAt: null, connectedAt: new Date(0).toISOString() },
    { id: "session-2", username: "other-user", email: "other@example.test", hasWebCookie: true, webCookieState: "valid" as const, webCookieCheckedAt: null, connectedAt: new Date(0).toISOString() },
  ];
  expect(matchZxStoredSession(sessions, { username: "zx-user", email: null })?.id).toBe("session-1");
  expect(matchZxStoredSession(sessions, { username: "renamed", email: " OTHER@example.test " })?.id).toBe("session-2");
  expect(matchZxStoredSession(sessions, { username: "stranger", email: "stranger@example.test" })).toBeNull();
  expect(matchZxStoredSession(sessions, { username: "stranger", email: null })).toBeNull();
});

test("ZX balance exposes status and expiry but not token credentials", async () => {
  const { store } = memoryStore();
  await store.save(TENANT, { userId: "7", username: "zx-user", email: "zx@example.test", status: "active" }, "opaque-sensitive-token");
  const app = appFor(store);
  const response = await app.handle(new Request("http://localhost/quota/zx-balance"));
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain("claimedToday");
  expect(body).toContain("expiresAt");
  expect(body).not.toContain("opaque-sensitive-token");
});

function renewApp(store: ZxVendorSessionStore, options: { readonly browserAvailable?: boolean } = {}) {
  const app = new Elysia();
  registerZxQuotaRoutes(app, {
    db: {} as never,
    accessResolver: () => access,
    sessions: store,
    providerAccounts: { createZxKeyAccount: async () => { throw new Error("not used"); }, syncAccountModels: async () => ({ synced: 0 }) },
    fetcher,
    resolvePeerAddress: () => "127.0.0.1",
    ...(options.browserAvailable === undefined ? {} : { browserAvailable: options.browserAvailable }),
  });
  return app;
}

test("12ZX renew flow rejects an unknown target before touching the browser", async () => {
  const { store } = memoryStore();
  const app = renewApp(store, { browserAvailable: true });
  const response = await app.handle(new Request("http://localhost/quota/zx-renew-flows", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "session-1", target: "balance" }),
  }));
  expect(response.status).toBe(400);
  expect((await response.json() as { code: string }).code).toBe("invalid_target");
});

test("12ZX renew flow reports browser_unavailable when the host has no browser", async () => {
  const { store } = memoryStore();
  const app = renewApp(store, { browserAvailable: false });
  const response = await app.handle(new Request("http://localhost/quota/zx-renew-flows", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "session-1", target: "quota" }),
  }));
  expect(response.status).toBe(409);
  expect((await response.json() as { code: string }).code).toBe("browser_unavailable");
});

test("12ZX renew flow refuses an unknown session without spawning a browser", async () => {
  const { store } = memoryStore();
  const app = renewApp(store, { browserAvailable: true });
  const response = await app.handle(new Request("http://localhost/quota/zx-renew-flows", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "missing-session", target: "token" }),
  }));
  expect(response.status).toBe(404);
  expect((await response.json() as { code: string }).code).toBe("not_found");
});

test("12ZX renew flow status is hidden for unknown flow ids", async () => {
  const { store } = memoryStore();
  const app = renewApp(store, { browserAvailable: true });
  const response = await app.handle(new Request("http://localhost/quota/zx-renew-flows/does-not-exist"));
  expect(response.status).toBe(404);
});

test("12ZX browser login rejects an unknown entry before spawning a browser", async () => {
  const { store } = memoryStore();
  const app = renewApp(store, { browserAvailable: true });
  const response = await app.handle(new Request("http://localhost/quota/zx-login-flows", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entry: "signup" }),
  }));
  expect(response.status).toBe(400);
  expect((await response.json() as { code: string }).code).toBe("invalid_entry");
});
