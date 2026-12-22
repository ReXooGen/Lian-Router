import { describe, expect, test } from "bun:test";
import { runAttemptLoop } from "../../../src/transport/dispatch/attempt-loop";
import { ProxyRequestStateStore } from "../../../src/transport/request/state";
import { GatewayError } from "../../../src/transport/gateway-error";
import { createAuthorizationSnapshot } from "../../../src/security/api-key-auth";
import type { RouteCandidate, RoutePlan } from "../../../src/transport/routing/route-model";

/**
 * Transient upstream faults retry on the same candidate before the loop moves
 * to the next one. Without it a Cloudflare/edge 5xx or 12ZX's per-account
 * concurrency 429 ended the request while another attempt seconds later would
 * have succeeded.
 */

const PROVIDER = "zx";
const MODEL = "gpt-6.3-astra";

function candidate(): RouteCandidate {
  return {
    provider_id: PROVIDER,
    model_id: MODEL,
    wire_family: "responses",
    endpoint: "/v1/responses",
    capability_profile: {},
    tenant_id: null,
    requires_account: false,
  };
}

function planOf(candidates: readonly RouteCandidate[]): RoutePlan {
  return {
    revision: 1,
    candidates,
    requested_model: MODEL,
    resolved_model: MODEL,
    provider_id: PROVIDER,
  };
}

function stubDb(): never {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [],
        }),
      }),
    }),
  } as never;
}

async function run(candidates: readonly RouteCandidate[], attempt: () => Promise<string>): Promise<{
  result?: string;
  error?: unknown;
  dialed: number;
}> {
  let dialed = 0;
  const stateStore = new ProxyRequestStateStore();
  const state = stateStore.initialize(
    new Request("https://gateway.test/v1/responses", { method: "POST" }),
    Date.now(),
    60_000,
  );
  try {
    const result = await runAttemptLoop<string, unknown>({
      state,
      deps: { db: stubDb() },
      leaseSource: {
        admissionService: {
          admit: async () => ({
            reservationId: "lease-1",
            apiKeyId: "key-1",
            released: false,
            commitUsage: async () => {},
            release: async () => {},
          }),
        } as never,
        routingEngine: {
          reserve: async (plan: RoutePlan) => ({
            candidate: plan.candidates[0]!,
            lease_id: "reservation-1",
            expires_at: Date.now() + 60_000,
            acquired_at: Date.now(),
          }),
          release: async () => {},
        } as never,
        plan: planOf(candidates),
        estimatedInputTokens: 10,
        estimatedOutputTokens: 10,
        authorizationSnapshot: createAuthorizationSnapshot({
          api_key_id: "key-1",
          tenant_id: "tenant-requesting",
        }),
        networkPoolId: undefined,
      },
      candidates,
      tenantId: "tenant-requesting",
      strictPoolSelection: false,
      prepare: async () => ({
        credential: { provider_id: PROVIDER, credential_kind: "none" as const },
        adapter: {},
      }),
      attempt: async () => {
        dialed += 1;
        return await attempt();
      },
      exhaustedError: new GatewayError("admission_unavailable", 503, "no eligible route"),
    });
    return { result, dialed };
  } catch (error) {
    return { error, dialed };
  }
}

const upstream502 = () =>
  new GatewayError(
    "transport_unavailable",
    502,
    "Upstream returned an HTML error page: Bad gateway",
    { upstreamStatus: 502 },
    "upstream",
  );

describe("same-candidate retry for transient upstream failures", () => {
  test("an upstream 502 is retried on the same candidate before failing over", async () => {
    let calls = 0;
    const outcome = await run([candidate(), candidate()], async () => {
      calls += 1;
      if (calls <= 2) throw upstream502();
      return "served";
    });
    expect(outcome.result).toBe("served");
    // initial attempt + 2 same-candidate retries, still on candidate 0
    expect(outcome.dialed).toBe(3);
  });

  test("a per-account concurrency 429 is retried on the same candidate", async () => {
    let calls = 0;
    const outcome = await run([candidate()], async () => {
      calls += 1;
      if (calls === 1) {
        throw new GatewayError(
          "quota_exceeded",
          429,
          "并发请求过多，当前账户总并发上限为 1，请稍后重试 (request id: 1)",
          { providerStatus: 429 },
          "upstream",
        );
      }
      return "served";
    });
    expect(outcome.result).toBe("served");
    expect(outcome.dialed).toBe(2);
  });

  test("Xingchi's queue-full 429 is retried on the same candidate", async () => {
    let calls = 0;
    const outcome = await run([candidate()], async () => {
      calls += 1;
      if (calls === 1) {
        throw new GatewayError(
          "quota_exceeded",
          429,
          "Provider rate limit: Too many pending requests, please retry later",
          { providerStatus: 429, providerCode: "gateway_queue_full" },
          "upstream",
        );
      }
      return "served";
    });
    expect(outcome.result).toBe("served");
    expect(outcome.dialed).toBe(2);
  });

  test("12ZX's flaky 403 INSUFFICIENT_BALANCE is retried on the same candidate", async () => {
    let calls = 0;
    const outcome = await run([candidate()], async () => {
      calls += 1;
      if (calls === 1) {
        throw new GatewayError(
          "authentication_failed",
          403,
          "Insufficient account balance",
          { providerStatus: 403, providerId: "zx", providerCode: "INSUFFICIENT_BALANCE" },
          "upstream",
        );
      }
      return "served";
    });
    expect(outcome.result).toBe("served");
    expect(outcome.dialed).toBe(2);
  });

  test("a plain 429 that is not concurrency-shaped fails over instead of retrying", async () => {
    let calls = 0;
    const outcome = await run([candidate(), candidate()], async () => {
      calls += 1;
      if (calls === 1) {
        throw new GatewayError("quota_exceeded", 429, "rate limit exceeded", { providerStatus: 429 }, "upstream");
      }
      return "served";
    });
    expect(outcome.result).toBe("served");
    // First candidate dialled once, then the second candidate served.
    expect(outcome.dialed).toBe(2);
  });
});
