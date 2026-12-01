import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { registerAccountQuotaTenantRoutes } from "../../../src/console/quota/account-quota-tenant";
import type { AccountQuotaRoutesDeps } from "../../../src/console/quota/account-quota-shared";
import { consoleErrorHandler } from "../../../src/console/shared/errors";
import * as sessions from "../../../src/providers/integrations/xingchi/xingchi-session";
import * as snapshots from "../../../src/providers/integrations/xingchi/xingchi-balance-snapshot";
import * as stats from "../../../src/providers/integrations/xingchi/xingchi-stats";
import * as autoClaim from "../../../src/workers/xingchi-auto-claim";

type Account = {
  id: string;
  tenantId: string | null;
  providerId: string;
  email: string | null;
  label: string;
  status: string;
  hasCredential: boolean;
};

const owned = "owned@example.test";
const foreign = "foreign@example.test";
const legacy = "legacy@example.test";
const dialect = new PgDialect();
const queries: { table: string; sql: string; params: unknown[] }[] = [];
let rows: Account[];
let preferences: { tenantId: string; preferences: { xingchiAutoClaim: boolean } }[];

// In-memory query double: the actual Drizzle predicates determine which fixture
// rows are visible. Omitting either tenant or provider filtering exposes decoys.
function fakeDb(): AccountQuotaRoutesDeps["db"] {
  return {
    select: () => ({
      from: (table: Table) => {
        const tableName = getTableName(table);
        const execute = (condition?: SQL) => {
          const compiled = condition === undefined ? { sql: "", params: [] } : dialect.sqlToQuery(condition);
          queries.push({ table: tableName, ...compiled });
          if (tableName === "console_settings") {
            return preferences.filter((row) =>
              !compiled.sql.includes('"tenant_id"') || compiled.params.includes(row.tenantId),
            );
          }
          return rows.filter((row) =>
            (!compiled.sql.includes('"tenant_id"') || compiled.params.includes(row.tenantId)) &&
            (!compiled.sql.includes('"provider_id"') || compiled.params.includes(row.providerId)),
          );
        };
        return {
          where: (condition: SQL) => Promise.resolve(execute(condition)),
          then: (resolve: (value: unknown) => unknown) => Promise.resolve(execute()).then(resolve),
        };
      },
    }),
  } as unknown as AccountQuotaRoutesDeps["db"];
}

function appFor(tenantId = "tenant-a"): Elysia {
  const app = new Elysia();
  app.error(consoleErrorHandler("Quota operation failed"));
  const deps = {
    db: fakeDb(),
    accessResolver: () => ({ id: "test-key", tenantId, scopes: ["dashboard:read", "dashboard:write"], admissionIdentity: "test" }),
    redis: {},
    providerRegistry: {},
    resolveCredential: async () => { throw new Error("unexpected credential read"); },
  } as unknown as AccountQuotaRoutesDeps;
  registerAccountQuotaTenantRoutes(app, deps, deps);
  return app;
}

function request(path: string, body?: object): Request {
  return new Request(`http://localhost/quota/xingchi-${path}`, body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function snapshot(email: string, balance = 10): snapshots.XingchiBalanceSnapshotAccount {
  return { email, balance, frozen: 0, totalRecharged: 0, checkin: { enabled: true, claimedToday: false, amount: 1, nextClaimAt: null }, error: null };
}

const restores: { mockRestore(): void }[] = [];
function replace<T extends object, K extends keyof T>(object: T, key: K) {
  const spy = spyOn(object, key);
  restores.push(spy);
  return spy;
}

beforeEach(() => {
  queries.length = 0;
  rows = [
    { id: "owned", tenantId: "tenant-a", providerId: "xingchi", email: `  ${owned.toUpperCase()}  `, label: "primary", status: "active", hasCredential: true },
    { id: "key", tenantId: "tenant-a", providerId: "xingchi", email: null, label: foreign, status: "active", hasCredential: true },
    { id: "unlinked", tenantId: "tenant-a", providerId: "xingchi", email: "  ", label: owned, status: "active", hasCredential: false },
    { id: "foreign", tenantId: "tenant-b", providerId: "xingchi", email: foreign, label: "other tenant", status: "active", hasCredential: true },
    { id: "global", tenantId: null, providerId: "xingchi", email: legacy, label: "host", status: "active", hasCredential: true },
    { id: "other-provider", tenantId: "tenant-a", providerId: "openai", email: legacy, label: "not xingchi", status: "active", hasCredential: true },
  ];
  preferences = [
    { tenantId: "tenant-a", preferences: { xingchiAutoClaim: false } },
    { tenantId: "tenant-b", preferences: { xingchiAutoClaim: true } },
  ];
  replace(sessions, "listSessions").mockResolvedValue([owned, foreign, legacy].map((email) => ({ email, refresh_token: "", access_token: "test-only", access_expires_at: "2099-01-01T00:00:00Z" })));
  replace(sessions, "refreshAllAccounts").mockRejectedValue(new Error("global refresh must never run"));
  replace(sessions, "refreshAccount").mockImplementation(async (email) => ({ email, access: "test-only", error: null }));
  replace(sessions, "claimCheckin").mockImplementation(async (email) => ({ email, state: "claimed", amount: 1, message: "claimed" }));
  replace(sessions, "readProfile").mockResolvedValue({ balance: 12, status: "active" });
  replace(sessions, "readCheckinState").mockResolvedValue({ enabled: true, claimedToday: false, amount: 1, nextClaimAt: null });
  replace(snapshots, "readXingchiBalanceSnapshot").mockResolvedValue({ accounts: [snapshot(owned), snapshot(foreign, 100), snapshot(legacy, 1000)], updatedAt: "2026-12-01T00:00:00Z" });
  replace(snapshots, "recordXingchiLiveRead").mockResolvedValue(true);
  replace(stats, "readXingchiAccountStats").mockResolvedValue({ ok: true, stats: {} as stats.XingchiAccountStats });
});

afterEach(() => {
  for (const spy of restores.splice(0).reverse()) spy.mockRestore();
});

describe("xingchi tenant route boundary", () => {
  test("balance excludes foreign and unbound sessions without trusting editable labels", async () => {
    const response = await appFor().handle(request("balance"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.accounts.map((row: { providerAccountId: string }) => row.providerAccountId)).toEqual(["owned", "key", "unlinked"]);
    expect(body.accounts[0].balance).toBe(10);
    expect(body.accounts[1]).toMatchObject({ auth: "api_key_only", balance: null });
    expect(body.accounts[2]).toMatchObject({ auth: "unlinked", balance: null });
    expect(body.unboundSessions).toEqual([]);
    expect(body.totalBalance).toBe(10);
    expect(body.healthy).toBe(1);
    expect(body.total).toBe(3);
    expect(JSON.stringify(body)).not.toContain(legacy);
    expect(sessions.readProfile).not.toHaveBeenCalled();
    expect(sessions.readCheckinState).not.toHaveBeenCalled();
  });

  test("live hydration only reads verified linked tenant accounts", async () => {
    replace(snapshots, "readXingchiBalanceSnapshot").mockResolvedValue({ accounts: [snapshot(foreign, 100)] });
    const response = await appFor().handle(request("balance"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.totalBalance).toBe(12);
    expect(body.unboundSessions).toEqual([]);
    expect(sessions.readProfile).toHaveBeenCalledTimes(1);
    expect(sessions.readCheckinState).toHaveBeenCalledTimes(1);
    expect(snapshots.recordXingchiLiveRead).toHaveBeenCalledWith([expect.objectContaining({ email: owned })], expect.any(String));
  });

  test("stats rejects foreign, host, and label-only emails before refreshing", async () => {
    const app = appFor();
    for (const email of [foreign, legacy, "missing@example.test"]) {
      const response = await app.handle(request(`account-stats?email=${encodeURIComponent(email)}`));
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: "not_found" });
    }
    expect(sessions.refreshAccount).not.toHaveBeenCalled();
    expect(stats.readXingchiAccountStats).not.toHaveBeenCalled();
  });

  test("stats accepts normalized verified email only", async () => {
    const response = await appFor().handle(request(`account-stats?email=${encodeURIComponent(` ${owned.toUpperCase()} `)}`));
    expect(response.status).toBe(200);
    expect(sessions.refreshAccount).toHaveBeenCalledWith(owned);
  });

  test("check-in GET only returns verified tenant snapshot rows", async () => {
    const response = await appFor().handle(request("checkin"));
    expect(response.status).toBe(200);
    expect((await response.json()).accounts.map((row: { email: string }) => row.email)).toEqual([owned]);
  });

  test("check-in POST filters all targets before any refresh or claim", async () => {
    const response = await appFor().handle(request("checkin", {}));
    expect(response.status).toBe(200);
    expect((await response.json()).results.map((row: { email: string }) => row.email)).toEqual([owned]);
    expect(sessions.refreshAllAccounts).not.toHaveBeenCalled();
    expect(sessions.refreshAccount).toHaveBeenCalledTimes(1);
    expect(sessions.refreshAccount).toHaveBeenCalledWith(owned);
    expect(sessions.claimCheckin).toHaveBeenCalledWith(owned, "test-only");
  });

  test("check-in POST rejects arbitrary email without refreshing", async () => {
    const response = await appFor().handle(request("checkin", { email: foreign }));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "not_found" });
    expect(sessions.refreshAllAccounts).not.toHaveBeenCalled();
    expect(sessions.refreshAccount).not.toHaveBeenCalled();
    expect(sessions.claimCheckin).not.toHaveBeenCalled();
  });

  test("no owned linked account stays explicitly not found for check-in", async () => {
    const response = await appFor("empty-tenant").handle(request("checkin", {}));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "not_found" });
    expect(sessions.refreshAccount).not.toHaveBeenCalled();
  });

  test("auto-claim state does not inherit another tenant's enabled toggle", async () => {
    const response = await appFor().handle(request("auto-claim"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: false, lastRunAt: null, nextRunAt: null });
  });
});

describe("xingchi automatic target boundary", () => {
  test("only enabled tenants' linked emails are refreshed and claimed without a snapshot", async () => {
    replace(snapshots, "readXingchiBalanceSnapshot").mockResolvedValue(null);
    await autoClaim.runXingchiAutoClaim(fakeDb());
    expect(sessions.refreshAllAccounts).not.toHaveBeenCalled();
    expect(sessions.refreshAccount).toHaveBeenCalledTimes(1);
    expect(sessions.refreshAccount).toHaveBeenCalledWith(foreign);
    expect(sessions.claimCheckin).toHaveBeenCalledTimes(1);
    expect(sessions.claimCheckin).toHaveBeenCalledWith(foreign, "test-only");
  });

  test("an enabled tenant without verified linked accounts never refreshes legacy sessions", async () => {
    rows = rows.filter((row) => row.tenantId !== "tenant-b");
    await autoClaim.runXingchiAutoClaim(fakeDb());
    expect(sessions.refreshAllAccounts).not.toHaveBeenCalled();
    expect(sessions.refreshAccount).not.toHaveBeenCalled();
    expect(sessions.claimCheckin).not.toHaveBeenCalled();
  });

  test("a future owned schedule does not refresh a due foreign or host session", async () => {
    const future = "2099-01-01T00:00:00.000Z";
    replace(snapshots, "readXingchiBalanceSnapshot").mockResolvedValue({ accounts: [
      { ...snapshot(foreign), checkin: { enabled: true, claimedToday: true, amount: 1, nextClaimAt: future } },
      snapshot(owned), snapshot(legacy),
    ] });
    await autoClaim.runXingchiAutoClaim(fakeDb());
    expect(sessions.refreshAllAccounts).not.toHaveBeenCalled();
    expect(sessions.refreshAccount).not.toHaveBeenCalled();
    expect(sessions.claimCheckin).not.toHaveBeenCalled();
    const response = await appFor("tenant-b").handle(request("auto-claim"));
    expect(await response.json()).toMatchObject({ enabled: true, nextRunAt: future });
  });
});
