import { describe, expect, test } from "bun:test";
import { createDefaultProviderRegistry, BUNDLED_PROVIDER_MODULES } from "../../src/providers/default-registry";
import { BUNDLED_PROVIDER_METADATA, providerBaseUrl } from "../../src/providers/provider-metadata";
import { parseCustomProviderId } from "../../src/providers/provider-registry";
import { bundledModelCatalog, registerByokProviders } from "../../src/providers/operations/provider-catalog-service";
import { applyDiscoveredWire } from "../../src/providers/discovery/probe-wire";

describe("bundled Xingchi provider", () => {
  test("has one canonical identity and lazy credential-scoped capabilities without a static roster", async () => {
    expect(BUNDLED_PROVIDER_METADATA.filter((row) => row.id === "xingchi")).toEqual([
      expect.objectContaining({ id: "xingchi", displayName: "Xingchi", baseUrl: "https://api.xingchiapi.com/v1", wireFamilyDefault: "responses", requiresAccount: true }),
    ]);
    const registry = createDefaultProviderRegistry();
    expect(registry.registrations().filter((row) => row.provider_id === "xingchi")).toHaveLength(1);
    const module = BUNDLED_PROVIDER_MODULES.find((row) => row.id === "xingchi");
    expect(module?.loadModels).toBeUndefined();
    expect(registry.modelDiscoveryRequiresCredential("xingchi")).toBe(true);
    expect((await registry.resolve("xingchi"))?.provider_id).toBe("xingchi");
    expect(await registry.resolveAuthentication("xingchi")).toBeUndefined();
    expect((await bundledModelCatalog(registry)).modelsByProvider.get("xingchi")).toEqual([]);
  });

  test("discovers each credential's own roster with bearer GET /v1/models and shared model-family rules", async () => {
    const discovery = await createDefaultProviderRegistry().resolveModelDiscovery("xingchi");
    expect(discovery).toBeDefined();
    const seen: string[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.xingchiapi.com/v1/models");
      expect(init?.method ?? "GET").toBe("GET");
      const bearer = new Headers(init?.headers).get("authorization")!;
      seen.push(bearer);
      return Response.json({ data: [{ id: bearer.endsWith("account-a") ? "gpt-6.1-sol" : "claude-opus-4-6" }] });
    }) as typeof fetch;
    const first = await discovery!({ baseUrl: providerBaseUrl("xingchi"), credential: "account-a", fetcher });
    const second = await discovery!({ baseUrl: providerBaseUrl("xingchi"), credential: "account-b", fetcher });
    expect(seen).toEqual(["Bearer account-a", "Bearer account-b"]);
    expect(first?.map((model) => [model.modelId, model.wireFamily])).toEqual([["gpt-6.1-sol", "responses"]]);
    expect(second?.map((model) => model.modelId)).toEqual(["claude-opus-4-6"]);
    const model = first![0]!;
    expect(applyDiscoveredWire({
      resolvedWireFamily: "responses", resolvedEndpointPath: "/responses",
      discoveredWireFamily: model.wireFamily, discoveredEndpointPath: model.endpointPath,
      baseUrl: providerBaseUrl("xingchi"),
    })).toEqual({ wireFamily: "responses", endpointPath: "/responses" });
  });

  test("dispatches Responses to the versioned canonical root with bearer auth", async () => {
    const adapter = await createDefaultProviderRegistry().resolve("xingchi");
    expect(adapter).toBeDefined();
    let called = false;
    for await (const _event of adapter!.dispatch({
      model: "gpt-6.1-sol", messages: [{ role: "user", content: [{ kind: "text", text: "hello" }] }],
      generation_controls: {}, stream: false, source_surface: "responses",
    }, {
      provider_id: "xingchi", model_id: "gpt-6.1-sol", wire_family: "responses", endpoint_path: "/responses", capabilities: {},
    }, {
      credential: { provider_id: "xingchi", credential_kind: "api_key", secret: new TextEncoder().encode("test-account") },
      deadline: Date.now() + 5_000, abort_signal: new AbortController().signal,
      outbound_fetch: async (input, init) => {
        expect(new Headers(init?.headers).get("originator")).toBe("codex_cli_rs");
        called = true;
        expect(String(input)).toBe("https://api.xingchiapi.com/v1/responses");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-account");
        return Response.json({ id: "resp_test", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }] });
      },
    })) { /* Consume the real adapter's response pipeline. */ }
    expect(called).toBe(true);
  });

  test("reserves canonical and case-variant BYOK IDs without weakening generic collisions", async () => {
    for (const id of ["xingchi", "XingChi", "openai"]) {
      expect(() => parseCustomProviderId(id)).toThrow();
      const db = { select: () => ({ from: () => ({ where: async () => [{ id, baseUrl: "https://alternate.example/v1", enabled: true }] }) }) };
      await expect(registerByokProviders(createDefaultProviderRegistry(), db as never)).rejects.toMatchObject({ status: 409 });
    }
  });

});
