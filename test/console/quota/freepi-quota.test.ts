import { expect, test } from "bun:test";
import { Elysia } from "elysia";
import { registerFreepiQuotaRoutes } from "../../../src/console/quota/freepi-quota";
import type { AccessDecision } from "../../../src/security/access-control";
import type {
  FreepiCookieJar,
  FreepiVendorSessionResponse,
  FreepiVendorSessionStore,
} from "../../../src/providers/integrations/freepi/freepi-vendor-session-store";

const TENANT = "11111111-1111-4111-8111-111111111111";
const access: AccessDecision = {
  id: "test-key",
  tenantId: TENANT,
  scopes: ["dashboard:read", "dashboard:write"],
  admissionIdentity: "test-identity",
};

/** In-memory stand-in for the Drizzle store: the routes only use this interface. */
function memoryStore() {
  const rows = new Map<string, { email: string; cookies: FreepiCookieJar }>();
  const reads: string[] = [];
  let next = 0;
  const store: FreepiVendorSessionStore = {
    async save(_tenantId, input) {
      const id = `sess-${++next}`;
      rows.set(id, { email: input.email, cookies: input.cookies });
      const at = new Date().toISOString();
      return {
        id,
        email: input.email,
        status: "connected",
        referralCode: input.referralCode ?? null,
        lastReadAt: null,
        connectedAt: at,
      } satisfies FreepiVendorSessionResponse;
    },
    async delete(_tenantId, id) {
      return rows.delete(id);
    },
    async list() {
      return [...rows.entries()].map(([id, row]) => ({
        id,
        email: row.email,
        status: "connected" as const,
        referralCode: null,
        lastReadAt: null,
        connectedAt: new Date(0).toISOString(),
      }));
    },
    async cookies(_tenantId, id) {
      return rows.get(id)?.cookies ?? null;
    },
    async markRead(_tenantId, id) {
      reads.push(id);
    },
  };
  return { store, reads, rows };
}

const USAGE_HTML = `<html><body>
  <h1>Usage</h1>
  <p>1,250 of 4,000 credits left today</p>
  <p>15 Used today</p>
  <p>3h 20m Resets in</p>
  <p>Requests today 14</p>
  <p>Lifetime requests 91</p>
  <p>Credits balance 5,000</p>
</body></html>`;

/** Answers both dashboard reads; anything else is a test bug. */
function dashboardFetcher(calls: string[]) {
  return Object.assign(
    async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/sponsored-account")) {
        return Response.json({ suspended: false, keys: [{ id: "k1", api_key: "sk-test-abcdef123456", status: "active" }] });
      }
      if (url.endsWith("/dashboard/usage")) {
        return new Response(USAGE_HTML, { status: 200, headers: { "content-type": "text/html" } });
      }
      return new Response("not found", { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );
}

function buildApp() {
  const mem = memoryStore();
  const calls: string[] = [];
  const app = new Elysia();
  registerFreepiQuotaRoutes(app, {
    accessResolver: (request) => (request.headers.has("x-no-auth") ? undefined : access),
    freepiVendorSessions: mem.store,
    freepiFetcher: dashboardFetcher(calls) as unknown as typeof fetch,
  });
  return { app, mem, calls };
}

const cookies = { __session: "s", __client_uat: "u" };

test("listing sessions returns registration links and nothing secret", async () => {
  const { app } = buildApp();
  const res = await app.handle(new Request("http://localhost/quota/freepi-sessions"));
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    sessions: unknown[];
    registration: { signUpUrl: string; signInUrl: string; referralCode: string };
  };
  expect(body.sessions).toEqual([]);
  expect(body.registration.signUpUrl).toBe("https://freepi.ai/?ref=6vmehfcm");
  expect(body.registration.signInUrl).toBe("https://freepi.ai/sign-in");
  expect(body.registration.referralCode).toBe("6vmehfcm");
});

test("401 without an access decision", async () => {
  const { app } = buildApp();
  const res = await app.handle(
    new Request("http://localhost/quota/freepi-sessions", { headers: { "x-no-auth": "1" } }),
  );
  expect(res.status).toBe(401);
});

test("linking proves the bundle answers, then stores it", async () => {
  const { app, mem, calls } = buildApp();
  const res = await app.handle(
    new Request("http://localhost/quota/freepi-sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: " Operator@Example.Test ", cookies }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    session: { id: string; email: string };
    allowance: { left: number; cap: number; used: number | null };
    usage: { requestsToday: number | null };
  };
  expect(body.session.email).toBe("operator@example.test");
  expect(body.allowance).toMatchObject({ left: 1250, cap: 4000, used: 15 });
  expect(body.usage.requestsToday).toBe(14);
  expect(mem.rows.size).toBe(1);
  expect(mem.reads).toHaveLength(1);
  expect(calls.every((url) => url.startsWith("https://freepi.ai"))).toBe(true);
});

test("a bundle missing the Clerk cookies is rejected before any fetch", async () => {
  const { app, mem, calls } = buildApp();
  const res = await app.handle(
    new Request("http://localhost/quota/freepi-sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "operator@example.test", cookies: { __client: "c" } }),
    }),
  );
  expect(res.status).toBe(400);
  expect(mem.rows.size).toBe(0);
  expect(calls).toHaveLength(0);
});

test("allowance reads live and echoes only the key prefix", async () => {
  const { app, mem } = buildApp();
  await mem.store.save(TENANT, { email: "operator@example.test", cookies });
  const res = await app.handle(
    new Request("http://localhost/quota/freepi-allowance?sessionId=sess-1"),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    available: boolean;
    needsLogin: boolean;
    allowance: { left: number };
    usage: { lifetimeRequests: number | null };
    keys: Array<{ id: string; prefix: string; status: string; createdAt: string | null }>;
  };
  expect(body.available).toBe(true);
  expect(body.allowance.left).toBe(1250);
  expect(body.usage.lifetimeRequests).toBe(91);
  expect(body.keys).toEqual([{ id: "k1", prefix: "sk-test-", status: "active", createdAt: null }]);
});

test("allowance for an unknown session is a 404, not an empty number", async () => {
  const { app } = buildApp();
  const res = await app.handle(new Request("http://localhost/quota/freepi-allowance?sessionId=nope"));
  expect(res.status).toBe(404);
});

test("a sign-in redirect reports needs_login instead of a fake zero", async () => {
  const mem = memoryStore();
  await mem.store.save(TENANT, { email: "operator@example.test", cookies });
  const app = new Elysia();
  registerFreepiQuotaRoutes(app, {
    accessResolver: () => access,
    freepiVendorSessions: mem.store,
    freepiFetcher: (async () =>
      new Response(null, { status: 307, headers: { location: "/sign-in" } })) as unknown as typeof fetch,
  });
  const res = await app.handle(
    new Request("http://localhost/quota/freepi-allowance?sessionId=sess-1"),
  );
  const body = (await res.json()) as { available: boolean; needsLogin: boolean; allowance: unknown };
  expect(body).toMatchObject({ available: false, needsLogin: true, allowance: null });
});

test("forgetting a session deletes it and unknown ids 404", async () => {
  const { app, mem } = buildApp();
  await mem.store.save(TENANT, { email: "operator@example.test", cookies });
  const ok = await app.handle(
    new Request("http://localhost/quota/freepi-sessions/sess-1", { method: "DELETE" }),
  );
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ deleted: true });
  expect(mem.rows.size).toBe(0);
  const missing = await app.handle(
    new Request("http://localhost/quota/freepi-sessions/sess-1", { method: "DELETE" }),
  );
  expect(missing.status).toBe(404);
});
