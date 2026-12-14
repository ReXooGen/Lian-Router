import { expect, test } from "bun:test";
import { Elysia } from "elysia";
import { registerXingchiAccountBatchRoute } from "../../../src/console/quota/xingchi-account-batch-routes";
import type { AccountQuotaRoutesDeps } from "../../../src/console/quota/account-quota-shared";
import { ConsoleDomainError } from "../../../src/console/shared/errors";
import type { ProviderAccountResponse } from "../../../src/console/providers/catalog/contracts";

const API_KEY = "sk-71d1b803863658d46638767b561ebaff365f6af975aa724c8a1ea3e0af365856";

function accessToken(email: string): string {
  const claims = Buffer.from(JSON.stringify({ email, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
  return `header.${claims}.signature`;
}

interface HarnessOptions {
  readonly scopes?: readonly string[];
  readonly profileRejects?: boolean;
  readonly saveFails?: boolean;
  readonly createFails?: (label: string) => Error | undefined;
  readonly syncFails?: boolean;
  readonly vendorTimeout?: boolean;
}

function harness(options: HarnessOptions = {}) {
  const created: Array<{ label: string; secret: string; vendorSessionId?: string | null | undefined }> = [];
  const saved: string[] = [];
  const audits: string[] = [];
  let synced = 0;
  let invalidated = 0;

  const deps = {
    db: {} as never,
    redis: {} as never,
    providerRegistry: {} as never,
    resolveCredential: (credential: string) => credential,
    accessResolver: () => ({
      id: "session",
      tenantId: "tenant-a",
      scopes: (options.scopes ?? ["dashboard:read", "dashboard:write"]) as never,
      admissionIdentity: "user-a",
    }),
    snapshotInvalidator: { invalidate: async () => { invalidated += 1; return 1; } },
    auditRecorder: { record: async (entry: { action: string }) => { audits.push(entry.action); } },
    xingchiKeyCreation: {
      accessResolver: () => ({ id: "session", tenantId: "tenant-a", scopes: ["dashboard:write"], admissionIdentity: "user-a" }),
      resolvePeerAddress: () => "127.0.0.1",
      browserAvailable: false,
      fetcher: Object.assign(async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        if (url.endsWith("/user/profile")) {
          // An unreachable vendor throws from the transport, not from a status:
          // this is the shape that used to escape the per-row handling.
          if (options.vendorTimeout === true) throw new DOMException("The operation timed out.", "TimeoutError");
          return options.profileRejects === true
            ? new Response("nope", { status: 401 })
            : Response.json({ code: 0, data: { email: "person@example.com", role: "user" } });
        }
        return Response.json({ code: 0, data: {} });
      }, { preconnect: fetch.preconnect }),
      providerAccounts: {
        createAccount: async (_tenant: string, _provider: string, input: { label?: string; secret: string; vendorSessionId?: string | null }) => {
          const failure = options.createFails?.(input.label ?? "");
          if (failure !== undefined) throw failure;
          created.push({ label: input.label ?? "", secret: input.secret, vendorSessionId: input.vendorSessionId });
          return { id: `account-${created.length}`, label: input.label ?? "" } as unknown as ProviderAccountResponse;
        },
      } as never,
      vendorSessions: {
        save: async (_tenant: string, session: { email: string }) => {
          if (options.saveFails === true) throw new Error("storage down");
          saved.push(session.email);
          return { id: `vs-${saved.length}`, email: session.email, status: "connected" as const, connectedAt: new Date().toISOString() };
        },
        reconnect: async () => null,
        delete: async () => false,
        list: async () => [],
        tokens: async () => [],
        usableToken: async () => null,
      },
      syncProviderModels: async () => {
        synced += 1;
        if (options.syncFails === true) throw new Error("discovery down");
        return { synced: 1 };
      },
    },
  } as unknown as AccountQuotaRoutesDeps;

  const app = new Elysia();
  registerXingchiAccountBatchRoute(app, deps);
  return {
    app,
    created,
    saved,
    audits,
    get synced() { return synced; },
    get invalidated() { return invalidated; },
  };
}

function post(body: unknown) {
  return new Request("http://localhost/quota/xingchi-accounts/batch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("a triple imports with its session bound and the routing refresh run once", async () => {
  const h = harness();
  const response = await h.app.handle(post({
    accounts: [{ apiKey: API_KEY, accessToken: accessToken("person@example.com"), refreshToken: "rt-1", label: "first" }],
  }));
  const dto = await response.json() as { imported: number; rows: Array<{ status: string; email?: string }> };
  expect(response.status).toBe(200);
  expect(dto.imported).toBe(1);
  expect(dto.rows[0]).toMatchObject({ status: "imported", email: "person@example.com" });
  expect(h.created).toEqual([{ label: "first", secret: API_KEY, vendorSessionId: "vs-1" }]);
  expect(h.saved).toEqual(["person@example.com"]);
  expect(h.synced).toBe(1);
  expect(h.invalidated).toBe(1);
  expect(h.audits).toEqual(["xingchi_account_batch_imported"]);
});

test("ten accounts are ten accounts, not one", async () => {
  const h = harness();
  const accounts = Array.from({ length: 10 }, (_, index) => ({
    apiKey: `sk-${String(index).padStart(3, "0")}${"0".repeat(60)}`,
    accessToken: accessToken(`person${index}@example.com`),
    refreshToken: `rt-${index}`,
  }));
  const dto = await (await h.app.handle(post({ accounts }))).json() as { imported: number };
  expect(dto.imported).toBe(10);
  expect(h.created).toHaveLength(10);
  expect(h.saved).toHaveLength(10);
  expect(h.synced).toBe(1);
});

test("a rejected session still stores the key and says why", async () => {
  const h = harness({ profileRejects: true });
  const dto = await (await h.app.handle(post({
    accounts: [{ apiKey: API_KEY, accessToken: accessToken("person@example.com"), refreshToken: "rt-1" }],
  }))).json() as { imported: number; sessionRejected: number; rows: Array<{ reason?: string }> };
  expect(dto.imported).toBe(1);
  expect(dto.sessionRejected).toBe(1);
  expect(dto.rows[0]?.reason).toContain("vendor did not accept");
  expect(h.created).toEqual([{ label: API_KEY.slice(-8), secret: API_KEY, vendorSessionId: undefined }]);
  expect(h.saved).toEqual([]);
});

test("a duplicate key is counted, not retried as a failure", async () => {
  const h = harness({ createFails: () => new ConsoleDomainError("provider_account_duplicate", 409, "duplicate") });
  const dto = await (await h.app.handle(post({ accounts: [{ apiKey: API_KEY }] }))).json() as { duplicates: number; failed: number };
  expect(dto.duplicates).toBe(1);
  expect(dto.failed).toBe(0);
});

test("one failing row does not abort the batch", async () => {
  const h = harness({
    createFails: (label) => (label === "broken" ? new Error("storage down") : undefined),
  });
  const dto = await (await h.app.handle(post({
    accounts: [
      { apiKey: `sk-${"a".repeat(64)}`, label: "broken" },
      { apiKey: `sk-${"b".repeat(64)}`, label: "fine" },
    ],
  }))).json() as { imported: number; failed: number; rows: Array<{ label: string; status: string }> };
  expect(dto.imported).toBe(1);
  expect(dto.failed).toBe(1);
  expect(dto.rows.map((row) => row.status)).toEqual(["failed", "imported"]);
});

test("a failed discovery still reports the import as durable", async () => {
  const h = harness({ syncFails: true });
  const dto = await (await h.app.handle(post({ accounts: [{ apiKey: API_KEY }] }))).json() as {
    imported: number;
    routingRefreshWarning?: boolean;
  };
  expect(dto.imported).toBe(1);
  expect(dto.routingRefreshWarning).toBe(true);
});

test("read-only scope is refused before any write", async () => {
  const h = harness({ scopes: ["dashboard:read"] });
  const response = await h.app.handle(post({ accounts: [{ apiKey: API_KEY }] }));
  expect(response.status).toBe(403);
  expect(h.created).toHaveLength(0);
});

test("a masked key and an unknown field are both rejected", async () => {
  const masked = harness();
  expect((await masked.app.handle(post({ accounts: [{ apiKey: "sk-****masked****" }] }))).status).toBe(400);
  expect((await masked.app.handle(post({ accounts: [{ apiKey: API_KEY, api_key: API_KEY }] }))).status).toBe(400);
  expect(masked.created).toHaveLength(0);
});

test("an unreachable vendor stores the key instead of failing the batch", async () => {
  const h = harness({ vendorTimeout: true });
  const response = await h.app.handle(post({
    accounts: [
      { apiKey: API_KEY, accessToken: accessToken("person@example.com"), refreshToken: "rt-1" },
      { apiKey: `sk-${"e".repeat(64)}`, accessToken: accessToken("other@example.com") },
    ],
  }));
  const dto = await response.json() as { imported: number; failed: number; sessionRejected: number; rows: Array<{ status: string; reason?: string }> };
  expect(response.status).toBe(200);
  expect(dto.imported).toBe(2);
  expect(dto.failed).toBe(0);
  expect(dto.sessionRejected).toBe(2);
  expect(dto.rows[0]?.reason).toContain("could not be reached");
  expect(h.created).toHaveLength(2);
  expect(h.saved).toEqual([]);
});
