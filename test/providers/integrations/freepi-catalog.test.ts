import { describe, expect, test } from "bun:test";
import { createDefaultProviderRegistry } from "../../../src/providers/default-registry";
import { modelsDevCatalog } from "../../../src/providers/discovery/models-dev-catalog";
import { discoveryPathsFor } from "../../../src/providers/discovery/probe-wire";
import { providerBaseUrl } from "../../../src/providers/provider-metadata";
import { FREEPI_CATALOG, FREEPI_MODELS, freepiCatalogEntry } from "../../../src/providers/integrations/freepi/freepi-models";
import { FREEPI_SERVED_MODEL_ID } from "../../../src/providers/integrations/freepi/freepi-onboarding-config";

describe("freepi catalog", () => {
  test("bundled rows are exactly the served model", () => {
    expect(FREEPI_MODELS.map((model) => model.modelId)).toEqual([FREEPI_SERVED_MODEL_ID]);
    const served = FREEPI_MODELS[0]!;
    expect(served).toMatchObject({
      wireFamily: "chat",
      endpointPath: "/v1/chat/completions",
      contextLimit: 1_048_576,
      outputLimit: 393_216,
      cost: { input: 0, output: 0, pricing_model: "pay-per-use" },
      modalities: { input: ["text", "image"], output: ["text"] },
      reasoning: true,
      toolCall: true,
    });
  });

  test("the advertised catalog keeps its four vendor groups", () => {
    const groups = new Set(FREEPI_CATALOG.map((entry) => entry.group));
    expect([...groups].sort()).toEqual(["allowance", "credits", "defense", "unlimited"]);
    // "Free, no daily limit" is the group the operator asked to be visible.
    expect(FREEPI_CATALOG.filter((entry) => entry.group === "unlimited").map((entry) => entry.id))
      .toEqual(["particle", "deepseek-v4.1-flash", "glm-5.3-flash"]);
  });

  test("relative credit rates are display metadata, not free routes", () => {
    for (const row of FREEPI_CATALOG) {
      if (row.group === "unlimited") expect(row.allowanceMultiplier).toBeNull();
      else expect(row.allowanceMultiplier ?? 0).toBeGreaterThan(0);
    }
    expect(freepiCatalogEntry("gpt-oss-20b")?.allowanceMultiplier).toBe(0.2);
    expect(freepiCatalogEntry("gpt-6.3-astra")?.allowanceMultiplier).toBe(51);
    expect(FREEPI_MODELS.some((row) => row.modelId === "gpt-6.3-astra")).toBe(false);
  });

  test("lookup is exact-id, and an unknown id is undefined", () => {
    expect(freepiCatalogEntry("deepseek-v4.1-flash")?.intelligence).toBe(32);
    expect(freepiCatalogEntry(FREEPI_SERVED_MODEL_ID)?.contextLimit).toBe(1_048_576);
    expect(freepiCatalogEntry("deepseek-v4.1-flash-pro")).toBeUndefined();
  });
});

const origin = "https://inference.freepi.ai";
const registry = createDefaultProviderRegistry();

async function discover(baseUrl: string, data: readonly Record<string, unknown>[]) {
  const calls: string[] = [];
  const fetcher = Object.assign(async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return Response.json({ data });
  }, { preconnect: fetch.preconnect });
  const discovery = await registry.resolveModelDiscovery("freepi");
  const models = await discovery!({ baseUrl, credential: "synthetic", fetcher });
  return { calls, models };
}

describe("Freepi discovery", () => {
  test("the account roster replaces the automatic fallback, not the advertised catalog", async () => {
    expect(registry.modelDiscoveryRequiresCredential("freepi")).toBe(true);
    expect(registry.modelDiscoveryMode("freepi")).toBe("replace");
    const { models } = await discover(origin, [{ id: "new-model" }, { id: "new-model" }]);
    expect(models?.map((row) => row.modelId)).toEqual(["new-model"]);
  });

  test("both official bases request exactly one version segment and return the published baseline", async () => {
    expect(providerBaseUrl("freepi")).toBe(origin);
    for (const suffix of ["", "/", "/v1", "/v1/"]) {
      const { calls, models } = await discover(origin + suffix, [{ id: FREEPI_SERVED_MODEL_ID }]);
      expect(calls).toEqual([`${origin}/v1/models`]);
      expect(models).toEqual(FREEPI_MODELS);
    }
  });

  test("other hosts and noncanonical paths never receive a discovery request", async () => {
    for (const url of ["https://freepi.ai", `${origin}.example`, `${origin}/proxy`, `${origin}/v1/v1`]) {
      expect(await discover(url, [])).toEqual({ calls: [], models: null });
    }
  });

  test("explicit vendor limits and restrictions win over model defaults", async () => {
    const { models } = await discover(origin, [{
      id: FREEPI_SERVED_MODEL_ID, context_length: 32_768, max_output_tokens: 4096,
      capabilities: { input: ["text"], reasoning: false, tools: false },
    }]);
    expect(models?.[0]).toMatchObject({
      contextLimit: 32_768, outputLimit: 4096, modalities: { input: ["text"] },
      reasoning: false, toolCall: false, cost: { input: 0, output: 0 },
    });
  });

  test("sync pricing is free only for the exact Freepi model", () => {
    const free = { input: 0, output: 0, pricing_model: "pay-per-use" } as const;
    expect(modelsDevCatalog.costFor("freepi", FREEPI_SERVED_MODEL_ID)).toEqual(free);
    expect(modelsDevCatalog.costFor("freepi", `${FREEPI_SERVED_MODEL_ID}-1017-ultrafast`)).not.toEqual(free);
    expect(modelsDevCatalog.costFor("other", FREEPI_SERVED_MODEL_ID)).toEqual(modelsDevCatalog.costFor("", FREEPI_SERVED_MODEL_ID));
  });
});

describe("Freepi dispatch", () => {
  const paths = { chat: "/v1/chat/completions", responses: "/v1/responses", messages: "/v1/messages" };
  for (const wire of ["chat", "responses", "messages"] as const) {
    test(`probe and adapter agree on ${wire}`, async () => {
      expect(discoveryPathsFor("freepi")?.[wire]).toBe(paths[wire]);
      const adapter = await registry.resolve("freepi");
      const calls: string[] = [];
      const model = FREEPI_SERVED_MODEL_ID;
      let streamOptions: unknown;
      const events = adapter!.dispatch({
        model, system: [], messages: [{ role: "user", content: [{ kind: "text", text: "test" }] }],
        tools: [], generation_controls: {}, stream: true, source_surface: wire,
      }, {
        provider_id: "freepi", model_id: model, wire_family: wire, endpoint_path: "", capabilities: {},
      }, {
        credential: { provider_id: "freepi", credential_kind: "api_key", secret: new TextEncoder().encode("synthetic") },
        deadline: Date.now() + 10_000, abort_signal: new AbortController().signal,
        outbound_fetch: async (input, init) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          streamOptions = body.stream_options;
          calls.push(String(input));
          if (wire === "responses") return Response.json({ id: "resp_test", status: "completed", output: [] });
          if (wire === "messages") return Response.json({ id: "msg_test", type: "message", role: "assistant", model,
            content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
          return Response.json({ id: "chat_test", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
        },
      });
      for await (const event of events) void event;
      expect(calls).toEqual([origin + paths[wire]]);
      expect(streamOptions).toEqual(wire === "chat" ? { include_usage: true } : undefined);
    });
  }
});
