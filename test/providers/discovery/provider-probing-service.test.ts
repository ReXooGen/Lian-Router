import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, type LianRouterDatabase } from "../../../src/persistence/postgres";
import { encryptCredential } from "../../../src/security/crypto";
import { models, networkPools, providerAccounts, providers } from "../../../src/persistence/schema";
import { createProviderProbingServiceForTests } from "../../../src/providers/discovery/probing-service";
import { GatewayError } from "../../../src/transport/gateway-error";
import { mapUpstreamHttpError } from "../../../src/transport/failure-policy";
import type { ProbeDispatchRequest } from "../../../src/providers/discovery/probe-dispatch";
import { applyDiscoveredWire, constrainWireFamily, resolveDiscoveredWire, staticEndpointForWire, supportedWireFamiliesForProvider } from "../../../src/providers/discovery/probe-wire";
import { selectProbeAccount } from "../../../src/providers/discovery/probe-phases";
import { CLINE_MODELS } from "../../../src/providers/integrations/cline/cline";
import { createDefaultProviderRegistry } from "../../../src/providers/default-registry";
import { defineModel } from "../../../src/providers/model-definition";
import { ProviderRegistry, parseCustomProviderId, parseProviderId } from "../../../src/providers/provider-registry";
import { seedBundledModels } from "../../../src/providers/operations/provider-catalog-seeder";
import { dbDescribe } from "../../helpers/db-gate";
import { NetworkPoolSelector } from "../../../src/network/pool/selector";
import { ProxyConnectError } from "../../../src/network/pool/agent";

function probingDb(options: {
  accounts: Array<{
    id: string;
    tenantId: string | null;
    status: string;
    cooldownUntil: Date | null;
    credentialCiphertext: unknown;
  }>;
  requiresAccount?: boolean;
}) {
  return {
    select: (_columns?: unknown) => ({
      from: (table: unknown) => ({
        where: (_condition?: unknown) => {
          const rows =
            table === providers
              ? [{ requiresAccount: options.requiresAccount ?? true }]
              : table === providerAccounts
                ? options.accounts.map((account) => ({ providerId: "custom", ...account }))
                : [];
          return Object.assign(Promise.resolve(rows), {
            limit: async (_n?: number) => rows,
          });
        },
      }),
    }),
    // `persistDiscoveredModels` prunes superseded discovered rows after a sync;
    // a mock without `delete` would fail every sync test.
    delete: (_table: unknown) => ({ where: async () => [] as unknown[] }),
    // Per-account discovery records the credential's own model slice.
    update: (_table: unknown) => ({
      set: (_values: unknown) => ({ where: async () => [] as unknown[] }),
    }),
  };
}

function probingService(db: unknown, overrides: Record<string, unknown> = {}) {
  return createProviderProbingServiceForTests({
    db: db as never,
    bundledModelCatalog: new Map([["cline", CLINE_MODELS]]),
    ...overrides,
  });
}

describe("probe opaque upstream account refusal", () => {
  async function run(failures: readonly (GatewayError | undefined)[], accountCount = 3, wireFamily: "chat" | "responses" = "chat") {
    const accounts = Array.from({ length: accountCount }, (_, index) => ({
      id: `account-${index}`, tenantId: "tenant-1", providerId: "xingchi",
      status: "active", cooldownUntil: null, credentialKind: "api_key",
      credentialCiphertext: encryptCredential(`synthetic-${index}`),
      modelCatalog: [{ modelId: "gpt-6.1-sol" }], consecutiveFailures: 0,
    }));
    let credentialIndex = 0;
    const attempted: string[] = [];
    const streams: boolean[] = [];
    const db = {
      select: (columns?: Record<string, unknown>) => ({ from: (table: unknown) => ({
        where: () => {
          const rows = table === providers
            ? [{ requiresAccount: true, baseUrl: null, wireFamilyDefault: "chat", compatibilityProfile: null }]
            : table === providerAccounts ? accounts : [];
          return Object.assign(Promise.resolve(rows), { limit: async () =>
            table === providerAccounts
              ? columns && "systemPrompt" in columns ? [{ systemPrompt: null }] : [accounts[credentialIndex++]]
              : rows });
        },
      }) }),
      update: () => ({ set: () => ({ where: async () => [] }) }),
      insert: () => ({ values: async () => [] }),
    };
    const registry = new ProviderRegistry();
    registry.register({ provider_id: parseProviderId("xingchi"), load: async () => ({
      provider_id: parseProviderId("xingchi"),
      async *dispatch(_request, _target, context) {
        attempted.push(context.credential.account_id ?? "none");
        streams.push(_request.stream);
        const failure = failures[attempted.length - 1];
        if (failure) throw failure;
        yield { type: "content_delta", sequence_number: 1, content: { kind: "text", text: "ok" } };
        yield { type: "terminal", sequence_number: 2, state: "complete", stop_reason: "stop" };
      },
    }) });
    const probing = probingService(db, { providerRegistry: registry });
    const result = await probing.probeModel("tenant-1", "xingchi", { modelId: "gpt-6.1-sol", wireFamily });
    return { result, attempted, streams };
  }
  const opaque = (message = "opaque first") => new GatewayError("invalid_request", 400, message, {}, "upstream");

  test("opaque upstream 400 reaches the second account and reports its attempt", async () => {
    const { result, attempted } = await run([opaque(), undefined]);
    expect(result).toMatchObject({ ok: true, kind: "generated", accountAttempt: 2 });
    expect(attempted).toEqual(["account-0", "account-1"]);
  });
  test("quota keeps the existing account failover", async () => {
    const { result, attempted } = await run([new GatewayError("quota_exceeded", 429, "quota", {}, "upstream"), undefined]);
    expect(result.ok).toBe(true);
    expect(attempted).toHaveLength(2);
  });
  test("structured upstream 400 does not gain an account retry", async () => {
    const { result, attempted } = await run([new GatewayError("invalid_request", 400, "shape", { providerCode: "unsupported_parameter" }, "upstream")]);
    expect(result.ok).toBe(false);
    expect(attempted).toHaveLength(1);
  });
  test("two opaque refusals preserve the first failure and never sweep further accounts", async () => {
    const { result, attempted } = await run([opaque(), opaque("opaque second"), undefined], 20);
    expect(result).toMatchObject({ ok: false, kind: "refused", code: "invalid_request", httpStatus: 400 });
    expect(result.error).toContain("opaque first");
    expect(result.error).not.toContain("opaque second");
    expect(attempted).toEqual(["account-0", "account-1"]);
  });
  test("opaque non-stream Responses refusal retries streaming on the same account", async () => {
    const { result, attempted, streams } = await run([opaque(), undefined], 1, "responses");
    expect(result).toMatchObject({ ok: true, kind: "generated", accountAttempt: 1, streamedRetry: true });
    expect(attempted).toEqual(["account-0", "account-0"]);
    expect(streams).toEqual([false, true]);
  });
  test("opaque chat refusal that asks for streaming retries streamed on the same account", async () => {
    const { result, attempted, streams } = await run([
      opaque('本站只支持流式请求，请在客户端开启流式输出（"stream": true）。This site only accepts streaming requests; please set "stream": true.'),
      undefined,
    ], 1, "chat");
    expect(result).toMatchObject({ ok: true, kind: "generated", accountAttempt: 1, streamedRetry: true });
    expect(attempted).toEqual(["account-0", "account-0"]);
    expect(streams).toEqual([false, true]);
  });

  test("a structured 400 still retries streamed when its message demands streaming", async () => {
    const { result, attempted, streams } = await run([
      new GatewayError("invalid_request", 400, 'only accepts streaming requests; please set "stream": true', { providerCode: "invalid_request_error" }, "upstream"),
      undefined,
    ], 1, "chat");
    expect(result).toMatchObject({ ok: true, kind: "generated", streamedRetry: true });
    expect(attempted).toEqual(["account-0", "account-0"]);
    expect(streams).toEqual([false, true]);
  });

  test("streamed refusal reports the retry's own refusal with no second streaming retry", async () => {
    const { result, streams } = await run([opaque(), opaque("stream refused")], 1, "responses");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("stream refused");
    expect(streams).toEqual([false, true]);
  });
  test("nonopaque Responses failures do not gain streamed retries", async () => {
    for (const failure of [
      new GatewayError("quota_exceeded", 429, "quota", {}, "upstream"),
      new GatewayError("authentication_failed", 401, "auth", {}, "upstream"),
      new GatewayError("deadline_exceeded", 504, "deadline"),
      new GatewayError("invalid_request", 400, "structured", { providerCode: "shape" }, "upstream"),
    ]) {
      const { streams } = await run([failure], 1, "responses");
      expect(streams).toEqual([false]);
    }
  });
  test("each account gets at most one streamed retry before account fallback stops", async () => {
    const { result, streams, attempted } = await run([opaque(), opaque(), opaque(), opaque()], 3, "responses");
    expect(result.ok).toBe(false);
    expect(streams).toEqual([false, true, false, true]);
    expect(attempted).toEqual(["account-0", "account-0", "account-1", "account-1"]);
  });
});


describe("ProviderProbingService discovery hardening", () => {
  test("syncModels throws a typed error when no usable account exists", async () => {
    const probing = probingService(probingDb({ accounts: [] }));
    const failure = await probing.syncModels("tenant-1", "openai").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GatewayError);
    expect((failure as GatewayError).status).toBe(409);
  });

  test("syncModels surfaces upstream discovery failures instead of synced 0", async () => {
    const probing = probingService(
      probingDb({
        accounts: [
          {
            id: "a1",
            tenantId: "tenant-1",
            status: "active",
            cooldownUntil: null,
            credentialCiphertext: encryptCredential("sk-test"),
          },
        ],
      }),
      {
        outboundFetchFor: () =>
          (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch as never,
      },
    );
    const failure = await probing.syncModels("tenant-1", "openai").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GatewayError);
    expect((failure as GatewayError).status).toBe(502);
    expect((failure as GatewayError).message).toContain("Model discovery failed for openai");
  });

  test("probeModel skips cooldown accounts like the snapshot does", async () => {
    const probing = probingService(
      probingDb({
        accounts: [
          {
            id: "a1",
            tenantId: "tenant-1",
            status: "cooldown",
            cooldownUntil: new Date(Date.now() + 60_000),
            credentialCiphertext: encryptCredential("sk-test"),
          },
        ],
      }),
    );
    const result = await probing.probeModel("tenant-1", "openai", { modelId: "gpt-4" });
    expect(result.ok).toBe(false);
    expect(result.error ?? "").toContain("cooling down");
  });

  test("probeModel records a failed probe to account health (quota cooldown)", async () => {
    const accountRow = {
      id: "a-quota",
            tenantId: "tenant-1",
      providerId: "openai",
      status: "active",
      cooldownUntil: null,
      credentialKind: "api_key",
            credentialCiphertext: encryptCredential("sk-test"),
      modelCooldowns: null,
      consecutiveFailures: 0,
    };
    const updates: unknown[] = [];
    const inserts: unknown[] = [];
    let invalidations = 0;
    const db = {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [{ requiresAccount: true, compatibilityProfile: null }]
                : table === providerAccounts
                  ? [accountRow]
                  : [];
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) => rows,
    });
          },
        }),
      }),
      update: (_table: unknown) => ({
        set: (values: unknown) => ({
          where: async (_condition?: unknown) => {
            updates.push(values);
            return [];
          },
        }),
      }),
      insert: (_table: unknown) => ({
        values: async (values: unknown) => {
          inserts.push(values);
          return [];
          },
      }),
    };
    const probing = probingService(db, {
      snapshotInvalidator: { invalidate: async () => { invalidations++; return invalidations; } },
      outboundFetchFor: () =>
        (async () =>
          new Response(JSON.stringify({ error: { code: "subscription:free-usage-exhausted" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          })) as unknown as typeof fetch as never,
    });
    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-4o-mini",
      wireFamily: "chat",
    });
    expect(result.ok).toBe(false);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ status: "cooldown" });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ errorCategory: "quota_exhausted" });
    expect(invalidations).toBe(1);
  });

  test("probeModel recovers account health on success", async () => {
    const accountRow = {
      id: "a-recovered",
      tenantId: "tenant-1",
      providerId: "openai",
      status: "degraded",
      cooldownUntil: null,
      credentialKind: "api_key",
      credentialCiphertext: encryptCredential("sk-test"),
      modelCooldowns: null,
      consecutiveFailures: 3,
    };
    const updates: unknown[] = [];
    let invalidations = 0;
    const db = {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [{ requiresAccount: true, compatibilityProfile: null }]
                : table === providerAccounts
                  ? [accountRow]
                  : [];
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) => rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({
        set: (values: unknown) => ({
          where: async (_condition?: unknown) => {
            updates.push(values);
            return [];
          },
        }),
      }),
      insert: (_table: unknown) => ({
        values: async (_values: unknown) => [],
      }),
    };
    const probing = probingService(db, {
      snapshotInvalidator: { invalidate: async () => { invalidations++; return invalidations; } },
      outboundFetchFor: () =>
        (async () =>
          new Response(
            JSON.stringify({
              id: "chatcmpl-1",
              model: "gpt-4o-mini",
              choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 5, completion_tokens: 2 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch as never,
    });
    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-4o-mini",
      wireFamily: "chat",
    });
    expect(result.ok).toBe(true);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ status: "active", consecutiveFailures: 0 });
    expect(invalidations).toBe(1);
  });

  test("probeModel fails over past a restricted account instead of reporting a provider fault", async () => {
    // CodeBuddy answers a restricted account with 403 `11140` for every model.
    // Picking only the first usable row made the probe report that as a
    // provider-wide failure while thousands of healthy accounts were unused.
    const restricted = {
      id: "a-restricted",
      tenantId: "tenant-1",
      providerId: "openai",
      status: "active",
      cooldownUntil: null,
      credentialKind: "api_key",
      credentialCiphertext: encryptCredential("sk-restricted"),
      modelCooldowns: null,
      consecutiveFailures: 0,
    };
    const healthy = { ...restricted, id: "a-healthy", credentialCiphertext: encryptCredential("sk-healthy") };
    const updates: unknown[] = [];
    const db = {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [{ requiresAccount: true, compatibilityProfile: null }]
                : table === providerAccounts
                  ? [restricted, healthy]
                  : [];
            const columnsRecord =
              _columns !== null && typeof _columns === "object" ? _columns : {};
            return Object.assign(Promise.resolve(rows), {
              // Credential resolution asks for one row by id; the mock cannot
              // read the SQL condition, so it hands out the restricted row
              // first and the healthy one on the next attempt. The system-prompt
              // lookup selects a different column and must not consume a turn.
              limit: async (_n?: number) =>
                table === providerAccounts
                  ? "systemPrompt" in columnsRecord
                    ? [{ id: "prompt-only", systemPrompt: null }]
                    : [rows[credentialLoads++ % rows.length]]
                  : rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({
        set: (values: unknown) => ({
          where: async (_condition?: unknown) => {
            updates.push(values);
            return [];
          },
        }),
      }),
      insert: (_table: unknown) => ({
        values: async (_values: unknown) => [],
      }),
    };
    let credentialLoads = 0;
    const probedCredentials: string[] = [];
    const probing = probingService(db, {
      snapshotInvalidator: { invalidate: async () => true },
      outboundFetchFor: () =>
        ((_input: unknown, init?: RequestInit) => {
          const authorization = new Headers(init?.headers).get("authorization") ?? "";
          probedCredentials.push(authorization);
          if (authorization.includes("restricted")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  code: 11140,
                  msg: "request illegal",
                  displayMsg: { en: "Your account has been restricted due to unusual activity" },
                }),
                { status: 403, headers: { "content-type": "application/json" } },
              ),
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "chatcmpl-1",
                model: "gpt-4o-mini",
                choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 5, completion_tokens: 2 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }) as unknown as typeof fetch as never,
    });
    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-4o-mini",
      wireFamily: "chat",
    });
    expect(result.ok).toBe(true);
    expect(result.accountId).toBe("a-healthy");
    expect(probedCredentials).toHaveLength(2);
    // The healthy row is recorded as recovered. Whether the restricted row is
    // parked depends on the provider family (only the buddy providers turn a
    // policy rejection into a cooldown), so this test asserts the failover
    // itself rather than that provider-specific health rule.
    expect(updates.map((row) => (row as { status?: string }).status)).toEqual(["active"]);
  });

  test("probeModel fails over past an account whose catalog does not serve the model", async () => {
    // The reported bug: account #1 answered the vendor's own
    // `404 {"type":"model_not_found"}` ("Model X is not supported by any
    // configured account in this group") while account #2 listed the model.
    // The 404 classified as non-retryable `invalid_request`, so the failover
    // loop broke after the first account and the operator read "not supported"
    // for a model the provider does serve. The marker now maps to
    // `model_not_found`, which is retryable, so the probe reaches account #2.
    // Both rows list the model — account #1's catalog is stale, which is the
    // reported shape: the gate admits it, the vendor then refuses it.
    const stale = {
      id: "a-stale",
      tenantId: "tenant-1",
      providerId: "openai",
      status: "active",
      cooldownUntil: null,
      credentialKind: "api_key",
      credentialCiphertext: encryptCredential("sk-stale"),
      modelCatalog: [{ modelId: "gpt-6-astra" }],
      modelCooldowns: null,
      consecutiveFailures: 0,
    };
    const withModel = {
      ...stale,
      id: "a-astra",
      credentialCiphertext: encryptCredential("sk-astra"),
    };
    const db = {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [{ requiresAccount: true, compatibilityProfile: null }]
                : table === providerAccounts
                  ? [stale, withModel]
                  : [];
            const columnsRecord =
              _columns !== null && typeof _columns === "object" ? _columns : {};
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) =>
                table === providerAccounts
                  ? "systemPrompt" in columnsRecord
                    ? [{ id: "prompt-only", systemPrompt: null }]
                    : [rows[credentialLoads++ % rows.length]]
                  : rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({
        set: (_values: unknown) => ({ where: async (_condition?: unknown) => [] }),
      }),
      insert: (_table: unknown) => ({ values: async (_values: unknown) => [] }),
    };
    let credentialLoads = 0;
    const dialed: string[] = [];
    const probing = probingService(db, {
      snapshotInvalidator: { invalidate: async () => true },
      outboundFetchFor: () =>
        ((_input: unknown, init?: RequestInit) => {
          const authorization = new Headers(init?.headers).get("authorization") ?? "";
          dialed.push(authorization);
          if (authorization.includes("stale")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  error: {
                    message: 'Model "gpt-6-astra" is not supported by any configured account in this group',
                    type: "model_not_found",
                  },
                }),
                { status: 404, headers: { "content-type": "application/json" } },
              ),
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                object: "response",
                status: "completed",
                output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }) as unknown as typeof fetch as never,
    });

    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-6-astra",
      wireFamily: "responses",
    });

    expect(result.ok).toBe(true);
    expect(result.accountId).toBe("a-astra");
    expect(dialed).toHaveLength(2);
  });

  test("probeModel still stops after one account on a request-shape failure", async () => {
    // Counter-case: a 400 is identical for every credential in the pool, so the
    // new failover must not turn it into a twelve-account sweep.
    const row = {
      id: "a-shape",
      tenantId: "tenant-1",
      providerId: "openai",
      status: "active",
      cooldownUntil: null,
      credentialKind: "api_key",
      credentialCiphertext: encryptCredential("sk-shape"),
      modelCatalog: [{ modelId: "gpt-6-astra" }],
      modelCooldowns: null,
      consecutiveFailures: 0,
    };
    const db = {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [{ requiresAccount: true, compatibilityProfile: null }]
                : table === providerAccounts
                  ? [row, { ...row, id: "a-shape-2", credentialCiphertext: encryptCredential("sk-shape-2") }]
                  : [];
            const columnsRecord =
              _columns !== null && typeof _columns === "object" ? _columns : {};
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) =>
                table === providerAccounts
                  ? "systemPrompt" in columnsRecord
                    ? [{ id: "prompt-only", systemPrompt: null }]
                    : [rows[0]]
                  : rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({
        set: (_values: unknown) => ({ where: async (_condition?: unknown) => [] }),
      }),
      insert: (_table: unknown) => ({ values: async (_values: unknown) => [] }),
    };
    const dialed: string[] = [];
    const probing = probingService(db, {
      snapshotInvalidator: { invalidate: async () => true },
      outboundFetchFor: () =>
        ((_input: unknown, init?: RequestInit) => {
          dialed.push(new Headers(init?.headers).get("authorization") ?? "");
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: { message: "invalid input shape", type: "invalid_request_error", code: "unsupported_parameter" } }),
              { status: 400, headers: { "content-type": "application/json" } },
            ),
          );
        }) as unknown as typeof fetch as never,
    });

    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-6-astra",
      wireFamily: "responses",
    });

    expect(result.ok).toBe(false);
    expect(dialed).toHaveLength(1);
  });

  test("probeModel retries a refused CONNECT on another exit and cools the failed pool", async () => {
    // A proxy that answers CONNECT with 504 never opened a tunnel, so no
    // upstream saw the request. Treating it as the account's outcome burned
    // one attempt per bad exit and surfaced a proxy fault as a model fault.
    const accountRow = {
      id: "a-egress",
      tenantId: "tenant-1",
      providerId: "openai",
      status: "active",
      cooldownUntil: null,
      credentialKind: "api_key",
      credentialCiphertext: encryptCredential("sk-egress"),
      modelCooldowns: null,
      consecutiveFailures: 0,
    };
    const db = {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [{ requiresAccount: true, compatibilityProfile: null }]
                : table === providerAccounts
                  ? [accountRow]
                  : [];
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) => rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({
        set: (_values: unknown) => ({ where: async (_condition?: unknown) => [] }),
      }),
      insert: (_table: unknown) => ({ values: async (_values: unknown) => [] }),
    };
    const releases: string[] = [];
    const cooled: Array<{ poolId: string; providerId: string; error: unknown }> = [];
    const bindings = [
      {
        fetch: (() => Promise.reject(new ProxyConnectError("pool-a", 504, "Gateway Timeout"))) as never,
        networkPoolId: "pool-a",
        release: () => releases.push("pool-a"),
      },
      {
        fetch: (() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                id: "chatcmpl-1",
                model: "gpt-4o-mini",
                choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 5, completion_tokens: 2 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          )) as never,
        networkPoolId: "pool-b",
        release: () => releases.push("pool-b"),
      },
    ];
    const probing = probingService(db, {
      snapshotInvalidator: { invalidate: async () => true },
      outboundFetchFor: () => bindings.shift()!,
      coolPool: (poolId: string, providerId: string, error: unknown) => {
        cooled.push({ poolId, providerId, error });
      },
    });
    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-4o-mini",
      wireFamily: "chat",
    });
    expect(result.ok).toBe(true);
    expect(releases).toEqual(["pool-a", "pool-b"]);
    expect(cooled).toHaveLength(1);
    expect(cooled[0]).toMatchObject({ poolId: "pool-a", providerId: "openai" });
    expect(cooled[0]?.error).toBeInstanceOf(ProxyConnectError);
  });

  test("probeModel records networkPoolId and releases the outbound slot", async () => {
    const accountRow = {
      id: "a-pooled",
      tenantId: "tenant-1",
      providerId: "openai",
      status: "active",
      cooldownUntil: null,
      credentialKind: "api_key",
      credentialCiphertext: encryptCredential("sk-test"),
      modelCooldowns: null,
      consecutiveFailures: 0,
    };
    const db = {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [{ requiresAccount: true, compatibilityProfile: null }]
                : table === providerAccounts
                  ? [accountRow]
                  : [];
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) => rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({
        set: (_values: unknown) => ({
          where: async (_condition?: unknown) => [],
        }),
      }),
      insert: (_table: unknown) => ({
        values: async (_values: unknown) => [],
      }),
    };
    const events: Array<{ networkPoolId?: string; userAgent?: string }> = [];
    let outboundHeaders: Headers | undefined;
    let outboundBody: string | undefined;
    let released = 0;
    const probing = probingService(db, {
      telemetryBuffer: { enqueue: (event: { networkPoolId?: string; userAgent?: string }) => events.push(event) },
      outboundFetchFor: () => ({
        fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          outboundHeaders = new Headers(init?.headers);
          outboundBody = typeof init?.body === "string" ? init.body : undefined;
          return new Response(
            JSON.stringify({
              id: "chatcmpl-1",
              model: "gpt-4o-mini",
              choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 5, completion_tokens: 2 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as unknown as typeof fetch,
        networkPoolId: "pool-live",
        release: () => {
          released += 1;
        },
      }),
    });
    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-4o-mini",
      wireFamily: "chat",
    });
    expect(result.ok).toBe(true);
    expect(released).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.networkPoolId).toBe("pool-live");
    expect(events[0]?.userAgent).toBe("LianRouter-Probe");
    expect(outboundHeaders?.get("user-agent")).toBeNull();
    expect(outboundBody).not.toContain("LianRouter-Probe");
  });

  test("probeModel returns the serving pool and its host:port without credentials", async () => {
    const accountRow = {
      id: "a-egress",
      tenantId: "tenant-1",
      providerId: "openai",
      status: "active",
      cooldownUntil: null,
      credentialKind: "api_key",
      credentialCiphertext: encryptCredential("sk-test"),
      modelCooldowns: null,
      consecutiveFailures: 0,
    };
    const db = {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [{ requiresAccount: true, compatibilityProfile: null }]
                : table === providerAccounts
                  ? [accountRow]
                  : table === networkPools
                    // A pasted endpoint keeps its userinfo; the probe result must
                    // never echo it back to the console.
                    ? [{ endpointConfig: { endpoint: "http://user:pass@198.51.100.9:8080" } }]
                    : [];
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) => rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({
        set: (_values: unknown) => ({ where: async (_condition?: unknown) => [] }),
      }),
      insert: (_table: unknown) => ({ values: async (_values: unknown) => [] }),
    };
    const probing = probingService(db, {
      outboundFetchFor: () => ({
        fetch: (async () =>
          new Response(
            JSON.stringify({
              id: "chatcmpl-1",
              model: "gpt-4o-mini",
              choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch,
        networkPoolId: "pool-live",
        release: () => {},
      }),
    });

    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-4o-mini",
      wireFamily: "chat",
    });

    expect(result.ok).toBe(true);
    expect(result.networkPoolId).toBe("pool-live");
    expect(result.poolHost).toBe("198.51.100.9:8080");
    expect(JSON.stringify(result)).not.toContain("user:pass");
  });

  test("probeModel omits egress identity on a direct dial", async () => {
    const probing = probingService(probingDb({ accounts: [], requiresAccount: false }), {
      outboundFetchFor: () =>
        (async () =>
          new Response(
            JSON.stringify({
              id: "chatcmpl-2",
              model: "gpt-4o-mini",
              choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch as never,
    });

    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-4o-mini",
      wireFamily: "chat",
    });

    expect(result.ok).toBe(true);
    // Absent, not empty: a direct dial has no exit to name.
    expect(result.networkPoolId).toBeUndefined();
    expect(result.poolHost).toBeUndefined();
  });

  test("passes the internal probe marker without serializing it upstream", async () => {
    const events: Array<{ userAgent?: string }> = [];
    let outboundHeaders: Headers | undefined;
    let outboundBody: string | undefined;
    const probing = probingService(probingDb({ accounts: [], requiresAccount: false }), {
      telemetryBuffer: { enqueue: (event: { userAgent?: string }) => events.push(event) },
      outboundFetchFor: () =>
        (async (_input: RequestInfo | URL, init?: RequestInit) => {
          outboundHeaders = new Headers(init?.headers);
          outboundBody = typeof init?.body === "string" ? init.body : undefined;
          return new Response("{}", {
            status: 202,
            headers: { "content-type": "application/json" },
          });
        }) as unknown as typeof fetch as never,
    });

    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-4o-mini",
      wireFamily: "responses",
    });

    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(202);
    expect(events[0]?.userAgent).toBe("LianRouter-Probe");
    expect(outboundHeaders?.get("user-agent")).toBeNull();
    expect(outboundBody).not.toContain("LianRouter-Probe");
  });

  /** A probe that burns a pool must retire it exactly as live dispatch does. */
  function pooledProbe(options: {
    readonly status: number;
    readonly body: unknown;
    readonly contentType?: string;
    readonly poolId?: string;
  }) {
    const accountRow = {
      id: "a-probe-pool",
      tenantId: "tenant-1",
      providerId: "opencodeft",
      status: "active",
      cooldownUntil: null,
      credentialKind: "api_key",
      credentialCiphertext: null,
      modelCooldowns: null,
      consecutiveFailures: 0,
    };
    const db = {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [{ requiresAccount: false, compatibilityProfile: null }]
                : table === providerAccounts
                  ? [accountRow]
                  : [];
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) => rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({
        set: (_values: unknown) => ({
          where: async (_condition?: unknown) => [],
        }),
      }),
      insert: (_table: unknown) => ({
        values: async (_values: unknown) => [],
      }),
    };
    const selector = new NetworkPoolSelector();
    const probing = probingService(db, {
      poolSelector: selector,
      // The pool-cooldown decision lives on the paid path, so this fixture
      // exercises that path. The double does not invent a classification: it
      // hands the body to the production `mapUpstreamHttpError`, which is the
      // same classifier live dispatch uses, so a cooldown assertion here means
      // what it means in production.
      dispatchProbe: async () => {
        const response = new Response(
          typeof options.body === "string" ? options.body : JSON.stringify(options.body),
          {
            status: options.status,
            headers: { "content-type": options.contentType ?? "application/json" },
          },
        );
        if (!response.ok) {
          let classified: unknown;
          try {
            await mapUpstreamHttpError(response.clone(), "opencodeft");
          } catch (error) {
            classified = error;
          }
          return {
            events: [],
            ttfbMs: undefined,
            networkPoolId: options.poolId ?? "pool-burned",
            reachedUpstream: true,
            exitsTried: 1,
            error: classified,
          };
        }
        const payload = (await response.json().catch(() => undefined)) as
          | { choices?: readonly unknown[] }
          | undefined;
        const hasChoices = (payload?.choices?.length ?? 0) > 0;
        return {
          events: hasChoices
            ? [
                {
                  type: "content_delta" as const,
                  sequence_number: 1,
                  content: { kind: "text" as const, text: "pong" },
                },
                {
                  type: "terminal" as const,
                  sequence_number: 2,
                  state: "complete" as const,
                  stop_reason: "stop" as const,
                },
              ]
            : [],
          ttfbMs: hasChoices ? 5 : undefined,
          networkPoolId: options.poolId ?? "pool-burned",
          reachedUpstream: true,
          exitsTried: 1,
          error: undefined,
        };
      },
    });
    return { probing, selector };
  }

  test("a probe that hits the free-tier limit cools that (pool, provider) pair", async () => {
    const { probing, selector } = pooledProbe({
      status: 429,
      body: {
        type: "error",
        error: {
          type: "FreeUsageLimitError",
          message: "Free usage limit reached. Subscribe to OpenCode Go to keep going.",
        },
      },
    });

    await probing.probeModel("tenant-1", "opencodeft", {
      modelId: "mimo-v2.6-flash-free",
    });

    const cooldown = await selector.isProviderCooldown("pool-burned", "opencodeft");
    expect(cooldown.inCooldown).toBe(true);
    // The remedy is per (pool, provider): a sibling provider on the same egress
    // is untouched, and a sibling pool on the same provider is untouched.
    expect((await selector.isProviderCooldown("pool-burned", "openai")).inCooldown).toBe(false);
    expect((await selector.isProviderCooldown("pool-other", "opencodeft")).inCooldown).toBe(false);
  });

  test("a probe that fails for a non-egress reason leaves the pool alone", async () => {
    // A 400 is the request's fault and identical on every exit; an empty 200 is
    // the model's. Neither is evidence about the pool, so neither may sideline it.
    for (const failure of [
      { status: 400, body: { error: { message: "bad model id" } } },
      { status: 200, body: { choices: [] } },
    ] as const) {
      const { probing, selector } = pooledProbe(failure);
      await probing.probeModel("tenant-1", "opencodeft", {
      modelId: "mimo-v2.6-flash-free",
    });
      const cooldown = await selector.isProviderCooldown("pool-burned", "opencodeft");
      expect(cooldown.inCooldown).toBe(false);
    }
  });

  test("a probe that succeeds leaves the pool alone", async () => {
    const { probing, selector } = pooledProbe({
      status: 200,
      body: {
        id: "chatcmpl-1",
        choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      },
    });

    const result = await probing.probeModel("tenant-1", "opencodeft", {
      modelId: "mimo-v2.6-flash-free",
    });

    expect(result.ok).toBe(true);
    expect((await selector.isProviderCooldown("pool-burned", "opencodeft")).inCooldown).toBe(false);
  });

  /**
   * Fixture for the paid path. `dispatchProbe` is the seam under test: it
   * records every call and returns whatever outcome the case wants, so the
   * suite can assert *how many* completions were sent and with what budget
   * without standing up a route snapshot, a pool, or Postgres.
   */
  function paidProbe(
    outcome:
      | { kind: "generated" }
      | { kind: "refused"; error: unknown; reachedUpstream?: boolean; exitsTried?: number },
    options: { requiresAccount?: boolean } = {},
  ) {
    const calls: ProbeDispatchRequest[] = [];
    const db = {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [{ requiresAccount: options.requiresAccount ?? false, compatibilityProfile: null, baseUrl: null }]
                : table === providerAccounts
                  ? []
                  : [];
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) => rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({
        set: (_values: unknown) => ({ where: async (_condition?: unknown) => [] }),
      }),
      insert: (_table: unknown) => ({ values: async (_values: unknown) => [] }),
    };
    const probing = probingService(db, {
      outboundFetchFor: () => ({
        fetch: (async () =>
          new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as unknown as typeof fetch,
        networkPoolId: "pool-paid",
        release: () => {},
      }),
      dispatchProbe: async (input: ProbeDispatchRequest) => {
        calls.push(input);
        if (outcome.kind === "generated") {
          return {
            events: [
              {
                type: "content_delta",
                sequence_number: 1,
                content: { kind: "text", text: "I am a model." },
              },
              {
                type: "terminal",
                sequence_number: 2,
                state: "complete",
                stop_reason: "stop",
              },
            ],
            ttfbMs: 12,
            networkPoolId: "pool-paid",
            reachedUpstream: true,
            exitsTried: 1,
            error: undefined,
          };
        }
        return {
          events: [],
          ttfbMs: undefined,
          networkPoolId: undefined,
          reachedUpstream: outcome.reachedUpstream ?? false,
          exitsTried: outcome.exitsTried ?? 0,
          error: outcome.error,
        };
      },
    });
    return { probing, calls };
  }

  test("an egress-scoped probe dispatches exactly one minimal completion when the caller opts in", async () => {
    const { probing, calls } = paidProbe({ kind: "generated" });

    const result = await probing.probeModel("tenant-1", "opencodeft", {
      modelId: "mimo-v2.6-flash-free",
    });

    expect(result.ok).toBe(true);
    expect(result.kind).toBe("generated");
    // The whole point of the opt-in: one completion, never a batch, never a
    // retry. A second call would spend a second allowance unit.
    expect(calls).toHaveLength(1);
    // The budget must stay minimal — a probe is not a workload. The request is
    // non-streaming on the client side; the adapter forces `stream: true`
    // upstream, which is the wire's own requirement.
    const request = calls[0]!.canonicalRequest;
    expect(request.stream).toBe(false);
    expect(request.generation_controls.max_tokens).toBeLessThanOrEqual(1024);
    expect(request.messages).toHaveLength(1);
    expect(result.allowanceSpent).toBe(true);
  });

  test("a route refused before egress maps to the refused kind with its classified code", async () => {
    // The shape the operator actually hits on this provider today: the gateway
    // refuses locally because the candidate carries no pool while a pooled
    // sibling exists for another tenant. Nothing left the box, so no allowance
    // was charged and the operator must read it as a routing fault.
    const refused = new GatewayError(
      "proxy_pool_unhealthy",
      503,
      "This route has proxy pools configured, but the selected candidate carries none.",
      { reason: "candidate_pool_missing" },
      "network",
    );
    const { probing, calls } = paidProbe({ kind: "refused", error: refused });

    const result = await probing.probeModel("tenant-1", "opencodeft", {
      modelId: "mimo-v2.6-flash-free",
    });

    expect(calls).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(result.kind).toBe("refused");
    expect(result.code).toBe("proxy_pool_unhealthy");
    expect(result.reason).toBe("candidate_pool_missing");
    expect(result.errorOrigin).toBe("network");
    expect(result.httpStatus).toBe(503);
    expect(result.error).toContain("selected candidate carries none");
    // A local refusal is free: claiming it spent a unit would make the operator
    // avoid a probe that costs nothing.
    expect(result.allowanceSpent).toBeUndefined();
  });

  test("the payload reports how many exits the probe burned, only when it rotated", async () => {
    // One spent exit and nine spent exits are different operator problems. The
    // field is absent for a single attempt so a default probe's payload stays
    // what it was, and present once failover actually happened.
    const refused = new GatewayError(
      "quota_exceeded",
      429,
      "free usage limit reached",
      { upstreamStatus: 429, rateLimitScope: "network" },
      "upstream",
    );
    const single = paidProbe({ kind: "refused", error: refused, reachedUpstream: true });
    const singleResult = await single.probing.probeModel("tenant-1", "opencodeft", {
      modelId: "mimo-v2.6-flash-free",
    });
    expect(singleResult.exitsTried).toBeUndefined();

    const rotated = paidProbe({
      kind: "refused",
      error: refused,
      reachedUpstream: true,
      exitsTried: 9,
    });
    const rotatedResult = await rotated.probing.probeModel("tenant-1", "opencodeft", {
      modelId: "mimo-v2.6-flash-free",
    });
    expect(rotatedResult.exitsTried).toBe(9);
  });

  test("a refused dispatch never retries", async () => {
    // A retryable-looking failure still must not be retried here: the second
    // attempt would charge a second unit for an answer already given.
    const refused = new GatewayError(
      "quota_exceeded",
      429,
      "free usage limit reached",
      { upstreamStatus: 429, rateLimitScope: "network" },
      "upstream",
    );
    const { probing, calls } = paidProbe({ kind: "refused", error: refused, reachedUpstream: true });

    const result = await probing.probeModel("tenant-1", "opencodeft", {
      modelId: "mimo-v2.6-flash-free",
    });

    expect(calls).toHaveLength(1);
    expect(result.kind).toBe("refused");
    expect(result.code).toBe("quota_exceeded");
    // It reached the provider, so the unit is gone even though no output came back.
    expect(result.allowanceSpent).toBe(true);
  });

  test("a dispatch double that throws produces one call and one refusal, never a retry", async () => {
    // The strongest form of "no retry": the failure escapes the dispatch call
    // itself rather than arriving as a returned outcome, which is exactly the
    // shape a retry loop would catch and re-enter. One throw must yield one
    // call and a `refused` result — a second attempt would spend a second unit
    // for an answer the first attempt already gave.
    const calls: ProbeDispatchRequest[] = [];
    const probing = probingService(
      {
        select: (_columns?: unknown) => ({
          from: (table: unknown) => ({
            where: (_condition?: unknown) => {
              const rows =
                table === providers
                  ? [{ requiresAccount: false, compatibilityProfile: null, baseUrl: null }]
                  : [];
              return Object.assign(Promise.resolve(rows), {
                limit: async (_n?: number) => rows,
              });
            },
          }),
        }),
        update: (_table: unknown) => ({
          set: (_values: unknown) => ({ where: async (_condition?: unknown) => [] }),
        }),
        insert: (_table: unknown) => ({ values: async (_values: unknown) => [] }),
      },
      {
        outboundFetchFor: () => ({
          fetch: (async () =>
            new Response(JSON.stringify({ data: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })) as unknown as typeof fetch,
          networkPoolId: "pool-paid",
          release: () => {},
        }),
        dispatchProbe: async (input: ProbeDispatchRequest) => {
          calls.push(input);
          throw new GatewayError(
            "transport_closed",
            502,
            "upstream closed the connection",
            { upstreamStatus: 502 },
            "upstream",
          );
        },
      },
    );

    const result = await probing.probeModel("tenant-1", "opencodeft", {
      modelId: "mimo-v2.6-flash-free",
    });

    expect(calls).toHaveLength(1);
    expect(result.kind).toBe("refused");
    expect(result.code).toBe("transport_closed");
    // The throw happened before the adapter was reached, so no unit was charged
    // and the caller is told exactly that.
    expect(result.allowanceSpent).toBeUndefined();
  });

  test("the opt-in flag is a no-op for a credential-keyed provider", async () => {
    // Such a provider's probe has always dispatched, through its own account
    // selection and failover. Routing it through the paid path would change
    // both, so the flag must not touch it.
    const dialed: string[] = [];
    const { calls } = paidProbe({ kind: "generated" });
    const probing = probingService(probingDb({ accounts: [], requiresAccount: false }), {
      outboundFetchFor: () =>
        (async (input: RequestInfo | URL) => {
          dialed.push(String(input));
          return new Response(
            JSON.stringify({
              id: "chatcmpl-2",
              choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as unknown as typeof fetch as never,
      dispatchProbe: async () => {
        throw new Error("credential-keyed providers must not take the paid probe path");
      },
    });

    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-4o-mini",
      wireFamily: "chat",
    });

    expect(result.ok).toBe(true);
    expect(dialed.some((url) => url.includes("/chat/completions"))).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("a credential-scoped provider still dispatches by default", async () => {
    const dialed: string[] = [];
    const probing = probingService(probingDb({ accounts: [], requiresAccount: false }), {
      outboundFetchFor: () =>
        (async (input: RequestInfo | URL) => {
          dialed.push(String(input));
          return new Response(
            JSON.stringify({
              id: "chatcmpl-2",
              choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as unknown as typeof fetch as never,
    });

    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-4o-mini",
      wireFamily: "chat",
    });

    expect(result.ok).toBe(true);
    expect(dialed.some((url) => url.includes("/chat/completions"))).toBe(true);
  });

  test("registry exposes discovery capabilities for wired providers", async () => {
    const registry = createDefaultProviderRegistry();
    for (const providerId of ["openai", "cloudflare", "gemini", "openrouter", "zai"]) {
      expect(await registry.resolveModelDiscovery(providerId)).toBeDefined();
    }
  });
});

dbDescribe("provider model catalog replacement", () => {
  const providerId = parseCustomProviderId(`sync-roster-${randomUUID().slice(0, 8)}`);
  const accountId = randomUUID();
  const endpointPath = "/v1internal:generateContent";
  let db: LianRouterDatabase;

  beforeAll(async () => {
    db = getDb();
    await db.insert(providers).values({ id: providerId, requiresAccount: true, baseUrl: "https://antigravity.test" });
    await db.insert(providerAccounts).values({
      id: accountId,
      providerId,
      label: "discovery fixture",
      credentialKind: "oauth",
      credentialCiphertext: encryptCredential("roster-discovery-token"),
    });
    await db.insert(models).values([
      { providerId, modelId: "removed-builtin", wireFamily: "chat", endpointPath, source: "builtin", enabled: true },
      { providerId, modelId: "removed-discovered", wireFamily: "chat", endpointPath, source: "discovered", enabled: true },
      { providerId, modelId: "manual-model", wireFamily: "chat", endpointPath, source: "manual", enabled: false },
    ]);
  });

  afterAll(async () => {
    if (db) await db.delete(providers).where(eq(providers.id, providerId));
  });

  test("replaces stale automatic rows, preserves manual state, and survives builtin seeding", async () => {
    let availableModels: readonly ReturnType<typeof defineModel>[] = [
      defineModel({ id: "live-model", wireFamily: "chat", endpoint: endpointPath, ctx: 96_000, out: 12_000, reasoning: true }),
      defineModel({ id: "manual-model", wireFamily: "chat", endpoint: endpointPath, ctx: 64_000, out: 8_000, reasoning: true }),
    ];
    let failDiscovery = false;
    const registry = new ProviderRegistry();
    registry.register({
      provider_id: providerId,
      load: async () => ({ provider_id: providerId } as never),
      modelDiscoveryMode: "replace",
      loadModelDiscovery: async () => async () => {
        if (failDiscovery) throw new Error("upstream unavailable");
        return availableModels;
      },
    });
    const probing = createProviderProbingServiceForTests({
      db,
      providerRegistry: registry,
      bundledModelCatalog: new Map([[providerId, [defineModel({ id: "removed-builtin", endpoint: endpointPath })]]]),
      outboundFetchFor: () => (async () => Response.json({})) as never,
    });

    const result = await probing.syncModels(randomUUID(), providerId);
    expect(result.synced).toBe(1);
    let catalog = await db.select().from(models).where(eq(models.providerId, providerId));
    expect(catalog.map((row) => [row.modelId, row.source, row.enabled]).sort()).toEqual([
      ["live-model", "discovered", true],
      ["manual-model", "manual", false],
    ]);
    expect(catalog.find((row) => row.modelId === "live-model")).toMatchObject({
      contextLimit: 96_000, outputLimit: 12_000, reasoning: true,
    });

    await seedBundledModels(db, new Map([[providerId, [defineModel({ id: "removed-builtin", endpoint: endpointPath })]]]), registry);
    catalog = await db.select().from(models).where(eq(models.providerId, providerId));
    expect(catalog.map((row) => row.modelId).sort()).toEqual(["live-model", "manual-model"]);
    availableModels = [];
    await expect(probing.syncModels(randomUUID(), providerId)).rejects.toBeInstanceOf(GatewayError);
    failDiscovery = true;
    await expect(probing.syncModels(randomUUID(), providerId)).rejects.toBeInstanceOf(GatewayError);
    catalog = await db.select().from(models).where(eq(models.providerId, providerId));
    expect(catalog.map((row) => [row.modelId, row.source, row.enabled]).sort()).toEqual([
      ["live-model", "discovered", true],
      ["manual-model", "manual", false],
    ]);
  });
});

describe("applyDiscoveredWire", () => {
  test("keeps the discovery module's own endpoint (cline /chat/completions, not the /v1 default)", () => {
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "chat",
        resolvedEndpointPath: "/v1/chat/completions",
        discoveredWireFamily: "chat",
        discoveredEndpointPath: "/chat/completions",
      }),
    ).toEqual({ wireFamily: "chat", endpointPath: "/chat/completions" });
  });

  test("preserves a responses inference from generic discovery instead of forcing chat", () => {
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "chat",
        resolvedEndpointPath: "/v1/chat/completions",
        discoveredWireFamily: "responses",
        discoveredEndpointPath: "/v1/responses",
      }),
    ).toEqual({ wireFamily: "responses", endpointPath: "/v1/responses" });
  });

  test("operator compat-profile overrides win over discovery", () => {
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "chat",
        resolvedEndpointPath: "/v1/chat/completions",
        discoveredWireFamily: "chat",
        discoveredEndpointPath: "/chat/completions",
        endpointOverrides: { chat: "/custom/chat" },
      }),
    ).toEqual({ wireFamily: "chat", endpointPath: "/custom/chat" });
  });

  test("falls back to the static catalog, then the generic default", () => {
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "chat",
        resolvedEndpointPath: "/v1/chat/completions",
        staticEndpoints: { chat: "/chat/completions" },
      }),
    ).toEqual({ wireFamily: "chat", endpointPath: "/chat/completions" });
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "chat",
        resolvedEndpointPath: "/v1/chat/completions",
      }),
    ).toEqual({ wireFamily: "chat", endpointPath: "/v1/chat/completions" });
  });

  test("a declared set rejects a wire family the provider does not serve", () => {
    // Anthropic-compatible custom provider: the generic `/models` fetch guesses
    // `chat` for every id, which is exactly the family the adapter rejects.
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "messages",
        resolvedEndpointPath: "/v1/messages",
        discoveredWireFamily: "chat",
        discoveredEndpointPath: "/v1/chat/completions",
        supportedWireFamilies: ["messages"],
      }),
    ).toEqual({ wireFamily: "messages", endpointPath: "/v1/messages" });
  });

  test("a chat-only declared set rejects a responses guess (OpenAI-compatible custom)", () => {
    // `isResponsesNativeModelId` marks gpt-5/o3 ids as responses; a provider
    // whose profile declares only chat must keep them on the chat wire.
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "chat",
        resolvedEndpointPath: "/v1/chat/completions",
        discoveredWireFamily: "responses",
        discoveredEndpointPath: "/v1/responses",
        supportedWireFamilies: ["chat"],
      }),
    ).toEqual({ wireFamily: "chat", endpointPath: "/v1/chat/completions" });
  });

  test("a declared set still admits a discovered family it serves", () => {
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "chat",
        resolvedEndpointPath: "/v1/chat/completions",
        discoveredWireFamily: "responses",
        discoveredEndpointPath: "/v1/responses",
        supportedWireFamilies: ["chat", "responses"],
      }),
    ).toEqual({ wireFamily: "responses", endpointPath: "/v1/responses" });
  });

  test("an undeclared provider leaves the discovery guess alone", () => {
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "chat",
        resolvedEndpointPath: "/v1/chat/completions",
        discoveredWireFamily: "responses",
        discoveredEndpointPath: "/v1/responses",
      }),
    ).toEqual({ wireFamily: "responses", endpointPath: "/v1/responses" });
  });

  test("strips a /v1-prefixed path on a versioned root (no /v1/v1 doubling at dispatch)", () => {
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "chat",
        resolvedEndpointPath: "/v1/chat/completions",
        discoveredWireFamily: "chat",
        discoveredEndpointPath: "/v1/chat/completions",
        baseUrl: "https://api.example.test/v1",
      }),
    ).toEqual({ wireFamily: "chat", endpointPath: "/chat/completions" });
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "responses",
        resolvedEndpointPath: "/v1/responses",
        discoveredWireFamily: "responses",
        discoveredEndpointPath: "/v1/responses",
        baseUrl: "https://api.example.test/v1",
      }),
    ).toEqual({ wireFamily: "responses", endpointPath: "/responses" });
  });

  test("leaves root-relative paths and bare hosts untouched", () => {
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "chat",
        resolvedEndpointPath: "/v1/chat/completions",
        discoveredWireFamily: "chat",
        discoveredEndpointPath: "/chat/completions",
        baseUrl: "https://api.cline.bot/api/v1",
      }),
    ).toEqual({ wireFamily: "chat", endpointPath: "/chat/completions" });
    expect(
      applyDiscoveredWire({
        resolvedWireFamily: "chat",
        resolvedEndpointPath: "/v1/chat/completions",
        baseUrl: "https://api.example.com",
      }),
    ).toEqual({ wireFamily: "chat", endpointPath: "/v1/chat/completions" });
  });
});

describe("staticEndpointForWire", () => {
  const catalog = new Map([["cline", CLINE_MODELS]]);
  test("resolves cline chat to /chat/completions (never the /v1 default)", () => {
    expect(staticEndpointForWire(catalog, "cline", "chat")).toBe("/chat/completions");
  });
  test("returns undefined for unknown providers and undeclared families", () => {
    expect(staticEndpointForWire(catalog, "nope", "chat")).toBeUndefined();
    expect(staticEndpointForWire(catalog, "cline", "messages")).toBeUndefined();
    expect(staticEndpointForWire(new Map(), "cline", "chat")).toBeUndefined();
  });
});

describe("syncModels endpoint persistence", () => {
  test("cline sync persists /chat/completions rows (reachable on the versioned base)", async () => {
    const inserted: unknown[] = [];
    const db = {
      ...probingDb({ accounts: [] }),
      insert: (_table: unknown) => ({
        values: (values: unknown) => {
          inserted.push(...(Array.isArray(values) ? values : [values]));
          return { onConflictDoUpdate: async () => [] as unknown[] };
        },
      }),
    };
    const probing = probingService(db, {
      outboundFetchFor: () =>
        (async () =>
          new Response(JSON.stringify({ free: [{ id: "test-model", tags: ["vision"] }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as unknown as typeof fetch as never,
    });
    const result = await probing.syncModels("tenant-1", "cline");
    expect(result.synced).toBe(1);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      providerId: "cline",
      modelId: "test-model",
      wireFamily: "chat",
      endpointPath: "/chat/completions",
    });
  });

  test("cline sync skips ids the builtin catalog already owns (no discovered shadows)", async () => {
    const inserted: unknown[] = [];
    const db = {
      ...probingDb({ accounts: [] }),
      insert: (_table: unknown) => ({
        values: (values: unknown) => {
          inserted.push(...(Array.isArray(values) ? values : [values]));
          return { onConflictDoUpdate: async () => [] as unknown[] };
        },
      }),
    };
    const probing = probingService(db, {
      outboundFetchFor: () =>
        (async () =>
          new Response(
            JSON.stringify({
              free: [{ id: "deepseek/deepseek-v4-flash" }, { id: "brand-new-model" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch as never,
    });
    const result = await probing.syncModels("tenant-1", "cline");
    expect(result.synced).toBe(1);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ modelId: "brand-new-model" });
  });

  test("a sync upserts every model in one multi-row statement, not one per row", async () => {
    const batches: unknown[][] = [];
    const db = {
      ...probingDb({ accounts: [] }),
      insert: (_table: unknown) => ({
        values: (values: unknown) => {
          batches.push(Array.isArray(values) ? values : [values]);
          return { onConflictDoUpdate: async () => [] as unknown[] };
        },
      }),
    };
    const probing = probingService(db, {
      outboundFetchFor: () =>
        (async () =>
          new Response(
            JSON.stringify({
              free: [{ id: "model-a" }, { id: "model-b" }, { id: "model-c" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch as never,
    });
    const result = await probing.syncModels("tenant-1", "cline");
    expect(result.synced).toBe(3);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(3);
  });

  test("a duplicate upstream id upserts once, without a second row for the same conflict key", async () => {
    // PostgreSQL rejects a multi-row `ON CONFLICT DO UPDATE` that names one
    // conflict key twice ("cannot affect row a second time"), so a listing that
    // repeats an id must collapse before the statement is built.
    const batches: unknown[][] = [];
    const db = {
      ...probingDb({ accounts: [] }),
      insert: (_table: unknown) => ({
        values: (values: unknown) => {
          batches.push(Array.isArray(values) ? values : [values]);
          return { onConflictDoUpdate: async () => [] as unknown[] };
        },
      }),
    };
    const probing = probingService(db, {
      outboundFetchFor: () =>
        (async () =>
          new Response(
            JSON.stringify({ free: [{ id: "dup-model" }, { id: "dup-model" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch as never,
    });
    const result = await probing.syncModels("tenant-1", "cline");
    expect(result.synced).toBe(1);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(1);
  });
});

describe("resolveDiscoveredWire endpoint layering", () => {
  const fallbackEndpoints = {
    chat: "/v1/chat/completions",
    responses: "/v1/responses",
    messages: "/v1/messages",
    embeddings: "/v1/embeddings",
    native: "/v1/chat/completions",
  };

  test("a messages-only provider resolves its own endpoint, never chat's", () => {
    expect(
      resolveDiscoveredWire(
        "some-model",
        { wireFamilyDefault: "messages", endpointPathsByWireFamily: undefined, modelWireFamilies: undefined },
        undefined,
        fallbackEndpoints,
      ),
    ).toEqual({ wireFamily: "messages", endpointPath: "/v1/messages" });
  });

  test("a discovery map that declares only chat does not leak chat's path onto messages", () => {
    // The old `discoveryPaths?.chat` fallback handed a messages provider the
    // chat endpoint; the per-family lookup (then the generic default) is the
    // only correct source.
    expect(
      resolveDiscoveredWire(
        "some-model",
        { wireFamilyDefault: "messages", endpointPathsByWireFamily: undefined, modelWireFamilies: undefined },
        { chat: "/chat/completions" },
        fallbackEndpoints,
      ),
    ).toEqual({ wireFamily: "messages", endpointPath: "/v1/messages" });
  });

  test("an operator profile path for the family still wins", () => {
    expect(
      resolveDiscoveredWire(
        "some-model",
        {
          wireFamilyDefault: "messages",
          endpointPathsByWireFamily: { messages: "/custom/messages" },
          modelWireFamilies: undefined,
        },
        undefined,
        fallbackEndpoints,
      ),
    ).toEqual({ wireFamily: "messages", endpointPath: "/custom/messages" });
  });
});

describe("supportedWireFamiliesForProvider", () => {
  test("a messages-only custom row resolves to messages, not the chat default", () => {
    expect(supportedWireFamiliesForProvider("htf", "messages", null)).toEqual(["messages"]);
  });

  test("a custom row with no wire family and no profile falls back to the OpenAI pair", () => {
    expect(supportedWireFamiliesForProvider("custom", null, null)).toEqual(["chat", "responses"]);
  });

  test("an explicit profile names exactly the served families", () => {
    expect(
      supportedWireFamiliesForProvider("custom", "chat", {
        endpoint_paths_by_wire_family: { messages: "/v1/messages" },
      }),
    ).toEqual(["messages"]);
  });

  test("a built-in resolves its registry paths (anthropic is messages-only)", () => {
    expect(supportedWireFamiliesForProvider("anthropic", null, null)).toEqual(["messages"]);
    // OpenAI also serves /v1/embeddings; the registry is the authority.
    expect(supportedWireFamiliesForProvider("openai", null, null)).toEqual([
      "chat",
      "responses",
      "embeddings",
    ]);
  });

  test("a built-in with no declared paths resolves to undefined", () => {
    expect(supportedWireFamiliesForProvider("groq", null, null)).toBeUndefined();
  });
});

describe("BYOK sync respects the provider's own wire contract", () => {
  /** DB mock for the custom-provider path: a `providers` row with a base URL and
   * a wire family, one usable account, plus insert/delete capture. */
  function byokDb(providerRow: {
    baseUrl: string;
    wireFamilyDefault: string | null;
    compatibilityProfile: unknown;
  }) {
    const inserted: unknown[] = [];
    const deletes: unknown[] = [];
    // The per-account catalog the service writes; prune reads it back, so the
    // mock has to remember what the update carried.
    let accountCatalog: unknown = [];
    return {
      inserted,
      deletes,
      db: {
        select: (columns?: unknown) => ({
          from: (table: unknown) => ({
            where: (_condition?: unknown) => {
              const selectsRowId =
                columns !== null && typeof columns === "object" && "id" in columns;
              const selectsCatalog =
                columns !== null && typeof columns === "object" && "catalog" in columns;
              const rows =
                table === providers
                  ? [providerRow]
                  : table === providerAccounts
                    ? selectsCatalog
                      ? [{ catalog: accountCatalog }]
                      : [
                          {
                            id: "acct-1",
                            providerId: "custom",
                            tenantId: "tenant-1",
                            status: "active",
                            cooldownUntil: null,
                            credentialCiphertext: encryptCredential("sk-test"),
                          },
                        ]
                    : table === models && selectsRowId
                      ? // The stale row a corrected-wire sync must prune; the
                        // manual-id query selects `modelId` only and stays empty.
                        [{ id: "row-stale", modelId: "lfm-2.5-2.6b", endpointPath: "/responses" }]
                      : [];
              return Object.assign(Promise.resolve(rows), {
                limit: async (_n?: number) => rows,
              });
            },
          }),
        }),
        insert: (_table: unknown) => ({
          values: (values: unknown) => {
            inserted.push(...(Array.isArray(values) ? values : [values]));
            return { onConflictDoUpdate: async () => [] as unknown[] };
          },
        }),
        update: (_table: unknown) => ({
          set: (values: unknown) => {
            if (values !== null && typeof values === "object" && "modelCatalog" in values) {
              accountCatalog = values.modelCatalog;
            }
            return { where: async () => [] as unknown[] };
          },
        }),
        delete: (table: unknown) => ({
          where: async (_condition?: unknown) => {
            deletes.push(table);
            return [] as unknown[];
          },
        }),
      },
    };
  }

  function upstreamListing(ids: readonly string[]) {
    return () =>
      (async () =>
        new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as never;
  }

  /** Reads the model id off a captured insert payload without asserting a shape. */
  function insertedModelId(value: unknown): string | undefined {
    if (value === null || typeof value !== "object" || !("modelId" in value)) return undefined;
    const id = value.modelId;
    return typeof id === "string" ? id : undefined;
  }

  test("a messages-only custom provider persists messages rows, never chat", async () => {
    // Regression: the generic `/models` fetch guesses `chat` from the id, so a
    // Messages-only row was persisted on a wire its own adapter rejects with
    // `supports only wire family "messages", got "chat"`.
    const { db, inserted } = byokDb({
      baseUrl: "https://api.howtofix.id/v1",
      wireFamilyDefault: "messages",
      compatibilityProfile: { cli_identity: true },
    });
    const probing = probingService(db, { outboundFetchFor: upstreamListing(["lfm-2.5-2.6b"]) });
    const result = await probing.syncModels("tenant-1", "htf");

    expect(result.synced).toBe(1);
    expect(inserted[0]).toMatchObject({
      providerId: "htf",
      modelId: "lfm-2.5-2.6b",
      wireFamily: "messages",
      endpointPath: "/messages",
    });
  });

  test("an OpenAI-compatible custom provider keeps responses-native ids on chat when it only serves chat", async () => {
    const { db, inserted } = byokDb({
      baseUrl: "https://api.openai-compatible.test/v1",
      wireFamilyDefault: "chat",
      // A declared path is an explicit operator override and is used verbatim,
      // so it is root-relative to a base that already carries `/v1`.
      compatibilityProfile: { endpoint_paths_by_wire_family: { chat: "/chat/completions" } },
    });
    const probing = probingService(db, { outboundFetchFor: upstreamListing(["gpt-5.1", "plain-model"]) });
    await probing.syncModels("tenant-1", "custom");

    expect(inserted).toHaveLength(2);
    for (const row of inserted) {
      expect(row).toMatchObject({ wireFamily: "chat", endpointPath: "/chat/completions" });
    }
  });

  test("an OpenAI-compatible custom provider that serves both keeps the responses inference", async () => {
    const { db, inserted } = byokDb({
      baseUrl: "https://api.openai-compatible.test/v1",
      wireFamilyDefault: "chat",
      compatibilityProfile: null,
    });
    const probing = probingService(db, { outboundFetchFor: upstreamListing(["gpt-5.1", "plain-model"]) });
    await probing.syncModels("tenant-1", "custom");

    expect(inserted).toHaveLength(2);
    expect(inserted.find((row) => insertedModelId(row) === "gpt-5.1")).toMatchObject({
      wireFamily: "responses",
      endpointPath: "/responses",
    });
    expect(inserted.find((row) => insertedModelId(row) === "plain-model")).toMatchObject({
      wireFamily: "chat",
      endpointPath: "/chat/completions",
    });
  });

  test("a sync prunes the provider's superseded discovered rows", async () => {
    const { db, deletes } = byokDb({
      baseUrl: "https://api.howtofix.id/v1",
      wireFamilyDefault: "messages",
      compatibilityProfile: null,
    });
    const probing = probingService(db, { outboundFetchFor: upstreamListing(["lfm-2.5-2.6b"]) });
    await probing.syncModels("tenant-1", "htf");

    // A corrected wire family lands on a new `(model, endpoint)` row, so the
    // stale pair must be deleted or it stays a dead route forever.
    expect(deletes).toEqual([models]);
  });
});

describe("probeModel respects the provider's wire contract", () => {
  /** DB mock that reports one provider row, one usable account, and a stored
   * `models` row in whatever wire the caller wants to simulate. */
  function probeDb(options: {
    provider: Record<string, unknown>;
    storedModel?: { wireFamily: string; endpointPath: string };
  }) {
    const accountRow = {
      id: "acct-1",
      tenantId: "tenant-1",
      providerId: "htf",
      status: "active",
      cooldownUntil: null,
      credentialKind: "api_key",
      credentialCiphertext: encryptCredential("sk-test"),
      modelCooldowns: null,
      consecutiveFailures: 0,
    };
    return {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [options.provider]
                : table === providerAccounts
                  ? [accountRow]
                  : options.storedModel
                    ? [options.storedModel]
                    : [];
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) => rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({ set: () => ({ where: async () => [] }) }),
      insert: (_table: unknown) => ({ values: async () => [] }),
    };
  }

  /** Captures every URL the probe dials. */
  function dialingFetch(dialed: string[]) {
    return () =>
      (async (input: RequestInfo | URL) => {
        dialed.push(String(input));
        return new Response(
          JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [], model: "m", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as never;
  }

  test("a stored chat row on a Messages-only provider probes /messages, never /chat/completions", async () => {
    // Regression: `htf/atria-dawn-preview via chat /chat/completions — htf
    // supports only wire family "messages", got "chat"`. The stored row was a
    // stale cache of the derivation, and the probe trusted it, so the adapter
    // rejected the request with `capability_unsupported`.
    const dialed: string[] = [];
    const probing = probingService(
      probeDb({
        provider: {
          requiresAccount: true,
          baseUrl: "https://api.howtofix.id/v1",
          wireFamilyDefault: "messages",
          compatibilityProfile: null,
        },
        storedModel: { wireFamily: "chat", endpointPath: "/chat/completions" },
      }),
      { outboundFetchFor: dialingFetch(dialed) },
    );

    await probing.probeModel("tenant-1", "htf", { modelId: "atria-dawn-preview" });

    // The adapter may re-dial after a decode failure; what matters is that the
    // chat wire is never reached.
    expect(dialed.length).toBeGreaterThan(0);
    expect(dialed.every((url) => url === "https://api.howtofix.id/v1/messages")).toBe(true);
  });

  test("a stored row the contract already admits is dialed as stored", async () => {
    const dialed: string[] = [];
    const probing = probingService(
      probeDb({
        provider: {
          requiresAccount: true,
          baseUrl: "https://api.howtofix.id/v1",
          wireFamilyDefault: "messages",
          compatibilityProfile: null,
        },
        storedModel: { wireFamily: "messages", endpointPath: "/messages" },
      }),
      { outboundFetchFor: dialingFetch(dialed) },
    );

    await probing.probeModel("tenant-1", "htf", { modelId: "atria-dawn-preview" });

    expect(dialed.every((url) => url === "https://api.howtofix.id/v1/messages")).toBe(true);
  });

  test("an upstream 503 keeps the provider's own body and never claims a gateway account shortage", async () => {
    // Regression: xingchi answers 503 "No available accounts: no available
    // accounts" for a model this gateway holds a healthy account for. Passed
    // through unattributed, that sentence read as this router's own routing
    // verdict, so the operator went looking for a catalog problem that did not
    // exist. Exactly one sentence must reach the operator, and it must be the
    // provider's.
    const recorded: Array<{ httpStatus?: number; errorCategory?: string; errorOrigin?: string }> = [];
    const probing = probingService(
      probeDb({
        provider: {
          requiresAccount: true,
          baseUrl: "https://api.xingchiapi.test/v1",
          wireFamilyDefault: "responses",
          compatibilityProfile: null,
        },
        storedModel: { wireFamily: "responses", endpointPath: "/responses" },
      }),
      {
        telemetryBuffer: {
          enqueue: (event: { httpStatus?: number; errorCategory?: string; errorOrigin?: string }) =>
            recorded.push(event),
        },
        outboundFetchFor: () =>
          (async () =>
            new Response(
              JSON.stringify({
                error: { code: "api_error", message: "No available accounts: no available accounts" },
              }),
              {
                status: 503,
                headers: { "content-type": "application/json", "x-request-id": "req-1" },
              },
            )) as unknown as never,
      },
    );

    const result = await probing.probeModel("tenant-1", "htf", { modelId: "claude-opus-5-5" });

    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(503);
    expect(result.error).toContain("upstream error: No available accounts: no available accounts");
    expect(result.error).toContain("(upstream 503)");
    // The gateway's own routing verdict must never be glued onto an upstream
    // body: that is the collapse this regression exists to prevent.
    expect(result.error).not.toContain("has no available account");
    expect(result.error).not.toContain("candidate(s) unusable");

    // The stored contract: the row the console Reads must say "upstream" too,
    // not "gateway", or the operator still cannot tell whose failure it was.
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.httpStatus).toBe(503);
    expect(recorded[0]?.errorOrigin).toBe("upstream");
    expect(recorded[0]?.errorCategory).toBe("platform_unavailable");
  });

  test("a provider with no declared contract keeps the stored row untouched", async () => {
    // `undefined` means "this provider declares nothing", not "no wires": the
    // gate must not second-guess a row when there is no contract to check it
    // against. A bundled provider without registry paths is that case.
    expect(supportedWireFamiliesForProvider("groq", null, null)).toBeUndefined();
    expect(constrainWireFamily("chat", undefined)).toEqual({ wireFamily: "chat", corrected: false });
    expect(constrainWireFamily("messages", undefined)).toEqual({
      wireFamily: "messages",
      corrected: false,
    });
  });
});

describe("probe account selection honours the per-account catalog gate", () => {
  /**
   * Minimal double for the selector's single `provider_accounts` read.
   *
   * `selectProbeAccount` asks one question of the database — which accounts does
   * this provider hold, and what does each catalog list — so the double answers
   * exactly that.
   */
  function gateDb(
    accounts: ReadonlyArray<{
      readonly id: string;
      readonly modelCatalog: unknown;
      readonly status?: string;
      readonly cooldownUntil?: Date | null;
    }>,
  ) {
    const rows = accounts.map((account) => ({
      id: account.id,
      tenantId: null,
      credentialKind: "api_key",
      status: account.status ?? "active",
      cooldownUntil: account.cooldownUntil ?? null,
      lastErrorAt: null,
      consecutiveFailures: 0,
      modelCatalog: account.modelCatalog,
    }));
    return {
      select: (_columns?: unknown) => ({
        from: (_table: unknown) => ({ where: async (_condition?: unknown) => rows }),
      }),
    } as never;
  }

  /** One synced catalog entry, in the shape the jsonb column stores. */
  const catalog = (modelId: string) => [
    {
      modelId,
      endpointPath: "/responses",
      wireFamily: "responses",
      syncedAt: "2026-12-01T00:00:00.000Z",
    },
  ];

  const select = (db: unknown, modelId: string) =>
    selectProbeAccount({
      db: db as never,
      tenantId: "tenant-1",
      providerId: "xingchi",
      modelId,
      requestedAccountId: undefined,
      requiresAccount: true,
    });

  test("an account whose catalog lists the model is selected, a sibling that does not is not", async () => {
    const result = await select(
      gateDb([
        { id: "acct-anthropic", modelCatalog: catalog("claude-opus-5-5") },
        { id: "acct-openai", modelCatalog: catalog("gpt-6.1-sol") },
      ]),
      "claude-opus-5-5",
    );

    expect(result).toEqual({
      ok: true,
      accountIds: ["acct-anthropic"],
      accountId: "acct-anthropic",
    });
  });

  test("every account listing another model reports a catalog miss, not a cooldown", async () => {
    // Regression: the gate was the only reason nothing was selected, but the
    // message claimed a cooldown and the probe dialled an account that provably
    // could not serve the model.
    const result = await select(
      gateDb([{ id: "acct-openai", modelCatalog: catalog("gpt-6.1-sol") }]),
      "claude-opus-5-5",
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a refused selection");
    expect(result.reason).toBe("catalog_miss");
    expect(result.error).toContain("'claude-opus-5-5'");
    expect(result.error).toContain("sync");
    expect(result.error).not.toContain("cooling down");
  });

  test("a never-synced catalog stays eligible, and a parked account still reports the cooldown", async () => {
    // Empty/null means "unknown", never "serves nothing": accounts that predate
    // the column must keep routing exactly as before.
    for (const empty of [[], null, undefined, "garbage"]) {
      expect(
        await select(gateDb([{ id: "acct-1", modelCatalog: empty }]), "claude-opus-5-5"),
      ).toEqual({ ok: true, accountIds: ["acct-1"], accountId: "acct-1" });
    }

    const parked = await select(
      gateDb([{ id: "acct-1", status: "disabled", modelCatalog: catalog("claude-opus-5-5") }]),
      "claude-opus-5-5",
    );
    expect(parked.ok).toBe(false);
    if (parked.ok) throw new Error("expected a refused selection");
    expect(parked.reason).toBe("all_unusable");
    expect(parked.error).toContain("disabled or cooling down");
  });

  test("no accounts at all reports no_account", async () => {
    const result = await select(gateDb([]), "claude-opus-5-5");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a refused selection");
    expect(result.reason).toBe("no_account");
  });
});

describe("constrainWireFamily", () => {
  test("keeps a family the provider serves", () => {
    expect(constrainWireFamily("messages", ["messages"])).toEqual({
      wireFamily: "messages",
      corrected: false,
    });
    expect(constrainWireFamily("responses", ["chat", "responses"])).toEqual({
      wireFamily: "responses",
      corrected: false,
    });
  });

  test("replaces a family the provider does not serve with its first declared one", () => {
    // The reported failure: a stored `chat` row on a Messages-only provider.
    expect(constrainWireFamily("chat", ["messages"])).toEqual({
      wireFamily: "messages",
      corrected: true,
    });
    // The OpenAI mirror: a stored `responses` row on a chat-only provider.
    expect(constrainWireFamily("responses", ["chat"])).toEqual({
      wireFamily: "chat",
      corrected: true,
    });
  });

  test("treats an empty declaration as no contract, not as a rejection", () => {
    expect(constrainWireFamily("chat", [])).toEqual({ wireFamily: "chat", corrected: false });
  });
});

describe("testByokConnection", () => {
  /** Captures the URL and headers the ad-hoc probe actually sends. */
  function capturingFetch(captured: { url?: string; headers?: Headers; method?: string }) {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.url = String(input);
      if (init?.method !== undefined) captured.method = init.method;
      captured.headers = new Headers(init?.headers);
      return new Response(JSON.stringify({ data: [{ id: "a" }, { id: "b" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as never;
  }

  test("a messages-wire test sends x-api-key to <base>/v1/models", async () => {
    const captured: { url?: string; headers?: Headers; method?: string } = {};
    const probing = probingService(probingDb({ accounts: [] }), {
      outboundFetchFor: () => capturingFetch(captured),
    });
    const result = await probing.testByokConnection("tenant-1", {
      baseUrl: "https://api.anthropic-compatible.test",
      apiKey: "sk-ant-test",
      wireFamily: "messages",
    });
    expect(result.ok).toBe(true);
    expect(result.modelCount).toBe(2);
    expect(captured.method).toBe("GET");
    expect(captured.url).toBe("https://api.anthropic-compatible.test/v1/models");
    expect(captured.headers?.get("x-api-key")).toBe("sk-ant-test");
    expect(captured.headers?.get("authorization")).toBeNull();
    // The CLI identity UA (`claude-cli/...`) must reach the upstream even on
    // probes — gates like OpenCode Free's "FreeTierError" reject requests
    // without a recognisable first-party user-agent. Only the gateway's own
    // `LianRouter/*` UA is scrubbed before the network boundary.
    expect(captured.headers?.get("user-agent")).toMatch(/^claude-cli\//);
  });

  test("a chat-wire test sends bearer auth and honours a base that already has /v1", async () => {
    const captured: { url?: string; headers?: Headers; method?: string } = {};
    const probing = probingService(probingDb({ accounts: [] }), {
      outboundFetchFor: () => capturingFetch(captured),
    });
    const result = await probing.testByokConnection("tenant-1", {
      baseUrl: "https://api.openai-compatible.test/v1",
      apiKey: "sk-test",
      wireFamily: "chat",
    });
    expect(result.ok).toBe(true);
    expect(captured.url).toBe("https://api.openai-compatible.test/v1/models");
    expect(captured.headers?.get("authorization")).toBe("Bearer sk-test");
    expect(captured.headers?.get("x-api-key")).toBeNull();
  });

  test("cliIdentity:false suppresses the CLI identity headers", async () => {
    const captured: { headers?: Headers } = {};
    const probing = probingService(probingDb({ accounts: [] }), {
      outboundFetchFor: () => capturingFetch(captured),
    });
    await probing.testByokConnection("tenant-1", {
      baseUrl: "https://api.openai-compatible.test",
      apiKey: "sk-test",
      wireFamily: "chat",
      cliIdentity: false,
    });
    expect(captured.headers?.get("originator")).toBeNull();
  });

  test("a non-2xx response reports the status instead of throwing", async () => {
    const probing = probingService(probingDb({ accounts: [] }), {
      outboundFetchFor: () =>
        (async () => new Response("nope", { status: 401 })) as unknown as never,
    });
    const result = await probing.testByokConnection("tenant-1", {
      baseUrl: "https://api.example.test",
      apiKey: "bad",
      wireFamily: "chat",
    });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(result.error).toContain("401");
  });

  test("a transport failure is reported, never thrown", async () => {
    const probing = probingService(probingDb({ accounts: [] }), {
      outboundFetchFor: () =>
        (async () => {
          throw new Error("dial tcp: connection refused");
        }) as unknown as never,
    });
    const result = await probing.testByokConnection("tenant-1", {
      baseUrl: "https://down.example.test",
      apiKey: "sk-test",
      wireFamily: "chat",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("connection refused");
  });
});

describe("probe budget matches the live-traffic upstream contract", () => {
  /**
   * A model that answers only after `answerAfterMs`. The probe's deadline is
   * observable through the abort signal the adapter receives, which is what
   * decides whether a slow reasoning model is reported as broken.
   */
  function slowModelFetch(answerAfterMs: number) {
    return () =>
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, answerAfterMs);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true },
          );
        });
        return new Response(
          JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion",
            model: "deepseek-v4.1-flash",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "I am a model." },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch as never;
  }

  function customProviderDb() {
    return {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [
                    {
                      requiresAccount: false,
                      baseUrl: "https://api.rdhx.tech/v1",
                      wireFamilyDefault: "chat",
                      compatibilityProfile: null,
                    },
                  ]
                : [];
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) => rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({ set: () => ({ where: async () => [] }) }),
      insert: (_table: unknown) => ({ values: async () => [] }),
    };
  }

  test("a model whose first token takes longer than 30s still passes the probe", async () => {
    // Regression: the probe used a hardcoded 30s budget while live dispatch
    // allowed `LIANROUTER_UPSTREAM_TIMEOUT_MS`. A reasoning model that needed
    // 31s to answer was reported as "request was cancelled (upstream 499)" in
    // the console even though every live request to it succeeded.
    const previous = process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS;
    process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS = "60000";
    try {
      const probing = probingService(customProviderDb(), {
        outboundFetchFor: slowModelFetch(31_000),
      });
      const result = await probing.probeModel("tenant-1", "rdhx", {
        modelId: "deepseek-v4.1-flash",
      });
      expect(result.ok).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS;
      else process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS = previous;
    }
  }, 45_000);

  test("the probe's own budget still bounds a model that never answers", async () => {
    // The budget must remain a real bound: widening it to the live contract
    // must not turn the Test button into an unbounded wait.
    const previous = process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS;
    process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS = "5000";
    try {
      const probing = probingService(customProviderDb(), {
        outboundFetchFor: slowModelFetch(60_000),
      });
      const result = await probing.probeModel("tenant-1", "rdhx", {
        modelId: "deepseek-v4.1-flash",
      });
      expect(result.ok).toBe(false);
      expect(result.error ?? "").not.toContain("request was cancelled");
    } finally {
      if (previous === undefined) delete process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS;
      else process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS = previous;
    }
  }, 30_000);
});

describe("probe error attribution", () => {
  test("a gateway deadline is not reported as an upstream status", async () => {
    // Regression: a probe timeout surfaced as
    // `rdhx/deepseek-v4.1-flash via chat /chat/completions — request was
    // cancelled (upstream 499)`. The 499 was the gateway's own abort, so the
    // operator was pointed at the provider for a router-side timeout.
    const previous = process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS;
    process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS = "5000";
    try {
      const probing = probingService(
        {
          select: (_columns?: unknown) => ({
            from: (table: unknown) => ({
              where: (_condition?: unknown) => {
                const rows =
                  table === providers
                    ? [
                        {
                          requiresAccount: false,
                          baseUrl: "https://api.rdhx.tech/v1",
                          wireFamilyDefault: "chat",
                          compatibilityProfile: null,
                        },
                      ]
                    : [];
                return Object.assign(Promise.resolve(rows), { limit: async () => rows });
              },
            }),
          }),
          update: (_table: unknown) => ({ set: () => ({ where: async () => [] }) }),
          insert: (_table: unknown) => ({ values: async () => [] }),
        },
        {
          outboundFetchFor: () =>
            (async (_input: RequestInfo | URL, init?: RequestInit) => {
              const signal = init?.signal;
              await new Promise<void>((_resolve, reject) => {
                signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
              });
              return new Response("{}", { status: 200 });
            }) as unknown as never,
        },
      );
      const result = await probing.probeModel("tenant-1", "rdhx", {
        modelId: "deepseek-v4.1-flash",
      });
      expect(result.ok).toBe(false);
      expect(result.error ?? "").not.toContain("upstream 499");
      expect(result.error ?? "").not.toContain("request was cancelled");
      expect(result.error ?? "").toContain("(504)");
    } finally {
      if (previous === undefined) delete process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS;
      else process.env.LIANROUTER_UPSTREAM_TIMEOUT_MS = previous;
    }
  }, 30_000);
});

/**
 * A probe has no client response of its own, so its recorded `http_status` and
 * its returned `httpStatus` ARE the answer. Both used to be absent, and the
 * console projection fills a missing `http_status` with 500 for a `failed`
 * row — so an upstream 429 ("Free usage limit reached … Subscribe to OpenCode
 * Go") surfaced as `Error 500`, telling the caller the gateway broke and
 * inviting blind retries against an allowance that was simply spent.
 */
describe("probeModel preserves the failing status", () => {
  const accountRow = {
    id: "a-status",
    tenantId: "tenant-1",
    providerId: "openai",
    status: "active",
    cooldownUntil: null,
    credentialKind: "api_key",
    credentialCiphertext: encryptCredential("sk-test"),
    modelCooldowns: null,
    consecutiveFailures: 0,
  };

  /** DB double: one provider row, one usable account, no stored model row. */
  function statusDb() {
    return {
      select: (_columns?: unknown) => ({
        from: (table: unknown) => ({
          where: (_condition?: unknown) => {
            const rows =
              table === providers
                ? [{ requiresAccount: true, compatibilityProfile: null }]
                : table === providerAccounts
                  ? [accountRow]
                  : [];
            return Object.assign(Promise.resolve(rows), {
              limit: async (_n?: number) => rows,
            });
          },
        }),
      }),
      update: (_table: unknown) => ({ set: () => ({ where: async () => [] }) }),
      insert: (_table: unknown) => ({ values: async () => [] }),
    };
  }

  test("records and returns 429 for an upstream rate limit, never 500", async () => {
    const recorded: Array<{ httpStatus?: number; status?: string; errorCategory?: string; errorOrigin?: string }> = [];
    const probing = probingService(statusDb(), {
      telemetryBuffer: { enqueue: (event: { httpStatus?: number; status?: string; errorCategory?: string; errorOrigin?: string }) => recorded.push(event) },
      outboundFetchFor: () =>
        (async () =>
          new Response(
            JSON.stringify({ error: { code: "FreeUsageLimitError", message: "Free usage limit reached. Subscribe to OpenCode Go to keep going" } }),
            { status: 429, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch as never,
    });

    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "deepseek-v4.1-flash-free",
      wireFamily: "chat",
    });

    // The response the caller sees.
    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(429);
    expect(result.code).toBe("quota_exceeded");
    expect(result.error ?? "").toContain("(upstream 429)");

    // The telemetry row the console Request Detail reads.
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.httpStatus).toBe(429);
    expect(recorded[0]?.status).toBe("failed");
    expect(recorded[0]?.errorCategory).toBe("quota_exceeded");
    expect(recorded[0]?.errorOrigin).toBe("upstream");
  });

  test("an unexpected throw still records 500 unknown_error", async () => {
    const recorded: Array<{ httpStatus?: number; errorCategory?: string; errorOrigin?: string }> = [];
    // A dispatch that rejects with a plain Error is a gateway-side bug, not an
    // upstream answer: it must stay a 500 so real defects cannot masquerade as
    // provider failures.
    const probing = probingService(statusDb(), {
      telemetryBuffer: { enqueue: (event: { httpStatus?: number; errorCategory?: string; errorOrigin?: string }) => recorded.push(event) },
      outboundFetchFor: () =>
        (async () => {
          throw new Error("adapter exploded");
        }) as unknown as typeof fetch as never,
    });

    const result = await probing.probeModel("tenant-1", "openai", {
      modelId: "gpt-4o-mini",
      wireFamily: "chat",
    });

    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(500);
    expect(result.code).toBe("unknown_error");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.httpStatus).toBe(500);
    expect(recorded[0]?.errorCategory).toBe("unknown_error");
    expect(recorded[0]?.errorOrigin).toBe("gateway");
  });
});

describe("probeAllAccounts fan-out", () => {
  /** Accounts the fake DB hands back; the WHERE clause is not simulated here. */
  const accounts = Array.from({ length: 23 }, (_, index) => ({
    id: `acct-${index}`,
    tenantId: "tenant-1",
    status: "active",
    cooldownUntil: null,
    credentialCiphertext: encryptCredential("sk-test"),
  }));

  test("bounds concurrency and still returns one entry per account", async () => {
    const probing = probingService(probingDb({ accounts }));
    let inFlight = 0;
    let peak = 0;
    const probed: string[] = [];
    probing.probeModel = async (_tenantId, _providerId, request) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      probed.push(request.accountId ?? "");
      // Wide enough that every slot of a batch is filled before any settles.
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { ok: true, latencyMs: 5, httpStatus: 200 };
    };

    const result = await probing.probeAllAccounts("tenant-1", "openai", { modelId: "gpt-test" });

    expect(peak).toBeLessThanOrEqual(8);
    expect(peak).toBeGreaterThan(1);
    expect(result.results).toHaveLength(accounts.length);
    expect(result.results.map((entry) => entry.accountId)).toEqual(accounts.map((account) => account.id));
    expect(new Set(probed).size).toBe(accounts.length);
  });
});
