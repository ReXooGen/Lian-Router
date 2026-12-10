import { ConsoleDomainError } from "../../../src/console/shared/errors";
import { describe, expect, test } from "bun:test";
import {
  createRuntimeSettingsOperations,
  createRuntimeSettingsRoutes,
  type RuntimeSettingsResponse,
  type RuntimeSettingsStore,
  type UpdateRuntimeSettingsRequest,
} from "../../../src/console/settings/contracts";
import { resolveRedisMode } from "../../../src/persistence/readiness";
import type { AccessDecision } from "../../../src/security/access-control";

const access: AccessDecision = {
  id: "key-1",
  tenantId: "tenant-1",
  scopes: ["dashboard:read", "dashboard:write"],
  admissionIdentity: "key-1",
};
const readOnly: AccessDecision = { ...access, scopes: ["dashboard:read"] };
const REMOVED_RUNTIME_SETTING_KEYS = [
  "tokenSaverProfile",
  "ponytailEnabled",
  "cavemanEnabled",
  "contentStrip",
  // Redis mode is a deployment setting, not per-tenant intent: the field was
  // validated here but absent from `runtimeUpdateBody`, so Elysia stripped it
  // and no HTTP caller could ever set it.
  "redisModeDesired",
] as const;

function makeStore(): RuntimeSettingsStore {
  const rows = new Map<string, RuntimeSettingsResponse>();
  return {
    async get(tenantId) {
      return rows.get(tenantId) ?? {
        redisModeActual: resolveRedisMode(),
        tenantConcurrencyLimit: null,
        thinkingNormalizationEnabled: false,
        responsesReasoningSummary: "detailed",
        rtkPruneEnabled: false,
        rtkPruneLevel: "full",
        ponyTailEnabled: false,
        ponyTailLevel: "full",
        telemetryPayloads: "bounded",
        privacyMode: "masked",
        updatedAt: new Date(0).toISOString(),
      };
    },
    async update(tenantId, patch) {
      const next = { ...(await this.get(tenantId)), ...patch } as RuntimeSettingsResponse;
      rows.set(tenantId, next);
      return next;
    },
  };
}

describe("runtime settings operations", () => {
  test("returns clean defaults without removed runtime settings", async () => {
    const factory = createRuntimeSettingsOperations({ store: makeStore(), accessResolver: () => access });
    const result = await factory.get(access);
    expect(result.redisModeActual).toBe(resolveRedisMode());
    for (const key of REMOVED_RUNTIME_SETTING_KEYS) {
      expect(key in result).toBe(false);
    }
  });

  test("validates tenant concurrency", async () => {
    const factory = createRuntimeSettingsOperations({ store: makeStore(), accessResolver: () => access });
    await expect(factory.update(access, { tenantConcurrencyLimit: 0 })).rejects.toBeInstanceOf(ConsoleDomainError);
  });

  test("requires dashboard write scope", async () => {
    const factory = createRuntimeSettingsOperations({ store: makeStore(), accessResolver: () => access });
    await expect(factory.update(readOnly, { thinkingNormalizationEnabled: true })).rejects.toMatchObject({
      code: "insufficient_scope",
    });
  });

  test("round-trips active settings", async () => {
    const factory = createRuntimeSettingsOperations({ store: makeStore(), accessResolver: () => access });
    const result = await factory.update(access, {
      thinkingNormalizationEnabled: true,
      responsesReasoningSummary: "concise",
      telemetryPayloads: "none",
    });
    expect(result.thinkingNormalizationEnabled).toBe(true);
    expect(result.responsesReasoningSummary).toBe("concise");
    expect(result.telemetryPayloads).toBe("none");
  });

  test("round-trips compression intent independently for each tenant", async () => {
    const factory = createRuntimeSettingsOperations({ store: makeStore(), accessResolver: () => access });
    const result = await factory.update(access, {
      rtkPruneEnabled: true,
      rtkPruneLevel: "ultra",
      ponyTailEnabled: true,
      ponyTailLevel: "lite",
    });
    expect(result).toMatchObject({ rtkPruneEnabled: true, rtkPruneLevel: "ultra", ponyTailEnabled: true, ponyTailLevel: "lite" });
    expect(await factory.get({ ...access, tenantId: "other" })).toMatchObject({
      rtkPruneEnabled: false, rtkPruneLevel: "full", ponyTailEnabled: false, ponyTailLevel: "full",
    });
  });

  test("rejects invalid compression strengths and non-boolean toggles", async () => {
    const factory = createRuntimeSettingsOperations({ store: makeStore(), accessResolver: () => access });
    for (const field of ["rtkPruneLevel", "ponyTailLevel"]) {
      for (const value of ["extreme", "", null, true]) {
        await expect(factory.update(access, { [field]: value } as UpdateRuntimeSettingsRequest))
          .rejects.toMatchObject({ code: "invalid_request" });
      }
    }
    for (const field of ["rtkPruneEnabled", "ponyTailEnabled"]) {
      await expect(factory.update(access, { [field]: "true" } as UpdateRuntimeSettingsRequest))
        .rejects.toMatchObject({ code: "invalid_request" });
    }
  });

  test("PATCH validates compression fields and returns their persisted values", async () => {
    const store = makeStore();
    const routes = createRuntimeSettingsRoutes({ store, accessResolver: () => access });
    for (const field of ["rtkPruneLevel", "ponyTailLevel"]) {
      const response = await routes.handle(new Request("http://console.test/settings/runtime", {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ [field]: "invalid" }),
      }));
      expect(response.status).toBe(422);
    }
    expect(await store.get("tenant-1")).toMatchObject({ rtkPruneLevel: "full", ponyTailLevel: "full" });
    const response = await routes.handle(new Request("http://console.test/settings/runtime", {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ rtkPruneEnabled: true, rtkPruneLevel: "ultra", ponyTailEnabled: true, ponyTailLevel: "lite" }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ rtkPruneEnabled: true, rtkPruneLevel: "ultra", ponyTailEnabled: true, ponyTailLevel: "lite" });
  });

  test("rejects invalid telemetry payload mode", async () => {
    const factory = createRuntimeSettingsOperations({ store: makeStore(), accessResolver: () => access });
    const bad = { telemetryPayloads: "always" } as unknown as UpdateRuntimeSettingsRequest;
    await expect(factory.update(access, bad)).rejects.toMatchObject({ code: "invalid_request" });
  });
});
