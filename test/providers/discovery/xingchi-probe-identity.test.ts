import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { OpenAICompatibleAdapter } from "../../../src/providers/compatible-adapter";
import { createDefaultProviderRegistry } from "../../../src/providers/default-registry";
import { _resetOmpAgentVersion, getOmpAgentVersion } from "../../../src/providers/operations/client-versions";
import {
  buildOmpAgentHeaders,
  ompIdentityHeaders,
} from "../../../src/providers/operations/custom-cli-headers";
import type {
  ProviderAdapter,
  ProviderDispatchContext,
  ProviderDispatchTarget,
} from "../../../src/providers/provider-registry";
import type { CanonicalEvent, CanonicalRequest } from "../../../src/transport/canonical-model";
import { createDispatchStreamEncoder } from "../../../src/transport/dispatch/stream-bridge";
import { chatAdapter } from "../../../src/transport/surface/chat/adapter";
import { responsesAdapter } from "../../../src/transport/surface/responses/adapter";
import { withTurnCapFold } from "../../../src/transport/translation/turn-cap-fold";

/**
 * The vendor gates on client identity: a request carrying only
 * `content-type` + `authorization` is answered
 * `403 Unsupported client: 本站仅支持编程客户端使用…` — the exact failure the
 * probe reported for `xingchi/gpt-6.1-sol` and `xingchi/gpt-6-astra`.
 *
 * These assert the identity the adapter actually stamps on the wire, captured
 * from the outbound fetch, rather than the builder's own return value: a hook
 * that is wired into the spec but dropped by the adapter would still pass a
 * builder-only test.
 */

/** Minimal SSE body so the adapter's stream transform terminates cleanly. */
function sseResponse(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function captureFetch(sink: Record<string, string>[]): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sink.push((init?.headers as Record<string, string>) ?? {});
    return sseResponse();
  }) as unknown as typeof fetch;
}

function chatRequest(model: string): CanonicalRequest {
  return {
    model,
    messages: [{ role: "user", content: [{ kind: "text", text: "hi" }] }],
    generation_controls: {},
    stream: true,
    source_surface: "chat",
  };
}

describe("xingchi probe carries an accepted client identity", () => {
  test("omp identity builder stamps user-agent and x-agent from the resolver", () => {
    // Seed a known version so the assertion cannot depend on registry state.
    _resetOmpAgentVersion("19.1.1");
    try {
      const headers = buildOmpAgentHeaders();
      expect(headers["user-agent"]).toBe("omp/19.1.1");
      expect(headers["x-agent"]).toBe("omp");
    } finally {
      _resetOmpAgentVersion(null);
    }
  });

  test("the identity hook awaits the resolver and keeps the omp face on every wire", async () => {
    _resetOmpAgentVersion("19.1.1");
    try {
      const hook = ompIdentityHeaders();
      for (const wireFamily of ["chat", "responses", "messages"] as const) {
        const headers = await hook({}, {}, { wire_family: wireFamily });
        expect(headers["user-agent"]).toBe("omp/19.1.1");
        expect(headers["x-agent"]).toBe("omp");
      }
    } finally {
      _resetOmpAgentVersion(null);
    }
  });

  test("the xingchi adapter sends the omp identity on the wire", async () => {
    _resetOmpAgentVersion("19.1.1");
    try {
      const registry = createDefaultProviderRegistry();
      const adapter = await registry.resolve("xingchi");
      expect(adapter).toBeDefined();

      const captured: Record<string, string>[] = [];
      const target: ProviderDispatchTarget = {
        provider_id: "xingchi" as ProviderDispatchTarget["provider_id"],
        model_id: "gpt-6.1-sol",
        wire_family: "responses",
        endpoint_path: "/v1/responses",
        capabilities: {},
      };
      const context: ProviderDispatchContext = {
        credential: {
          provider_id: "xingchi" as ProviderDispatchContext["credential"]["provider_id"],
          credential_kind: "api_key",
          secret: new TextEncoder().encode("sk-test"),
        },
        deadline: Date.now() + 5_000,
        abort_signal: new AbortController().signal,
        outbound_fetch: captureFetch(captured),
      };

      for await (const _event of adapter!.dispatch(chatRequest("gpt-6.1-sol"), target, context)) {
        // drain
      }

      expect(captured).toHaveLength(1);
      const sent = captured[0]!;
      expect(sent["user-agent"]).toBe(`omp/${getOmpAgentVersion()}`);
      expect(sent["x-agent"]).toBe("omp");
      // The credential still travels, and the wire is still JSON.
      expect(sent["authorization"]).toBe("Bearer sk-test");
      expect(sent["content-type"]).toBe("application/json");
    } finally {
      _resetOmpAgentVersion(null);
    }
  });

  test("a bundled provider does not inherit the omp identity", async () => {
    const registry = createDefaultProviderRegistry();
    const adapter = await registry.resolve("openai");
    expect(adapter).toBeDefined();

    const captured: Record<string, string>[] = [];
    const target: ProviderDispatchTarget = {
      provider_id: "openai" as ProviderDispatchTarget["provider_id"],
      model_id: "gpt-4o-mini",
      wire_family: "chat",
      endpoint_path: "/v1/chat/completions",
      capabilities: {},
    };
    const context: ProviderDispatchContext = {
      credential: {
        provider_id: "openai" as ProviderDispatchContext["credential"]["provider_id"],
        credential_kind: "api_key",
        secret: new TextEncoder().encode("sk-openai"),
      },
      deadline: Date.now() + 5_000,
      abort_signal: new AbortController().signal,
      outbound_fetch: captureFetch(captured),
    };

    for await (const _event of adapter!.dispatch(chatRequest("gpt-4o-mini"), target, context)) {
      // drain
    }

    expect(captured).toHaveLength(1);
    const sent = captured[0]!;
    expect(sent["x-agent"]).toBeUndefined();
    expect(sent["user-agent"] ?? "").not.toContain("omp/");
    expect(sent["authorization"]).toBe("Bearer sk-openai");
  });
});

describe("Xingchi Astra upstream transport", () => {
  beforeEach(() => _resetOmpAgentVersion("19.1.1"));
  afterEach(() => _resetOmpAgentVersion(null));

  const registry = createDefaultProviderRegistry();
  const upstream = [
    'data: {"type":"response.created","response":{"id":"resp_test"}}',
    'data: {"type":"response.output_text.delta","delta":"synthetic"}',
    'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"call_1","call_id":"call_1","name":"tool_0"}}',
    'data: {"type":"response.function_call_arguments.delta","item_id":"call_1","delta":"{}"}',
    'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":6,"total_tokens":18}}}',
    "data: [DONE]",
    "",
  ].join("\n\n");

  async function capture(
    request: CanonicalRequest,
    wire: ProviderDispatchTarget["wire_family"],
    path: string,
    adapter?: ProviderAdapter,
  ) {
    const provider = adapter ?? await registry.resolve("xingchi");
    if (!provider) throw new Error("Xingchi adapter missing");
    const target: ProviderDispatchTarget = Object.freeze({
      provider_id: provider.provider_id, model_id: request.model, wire_family: wire,
      endpoint_path: path, capabilities: {},
    });
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    const events: CanonicalEvent[] = [];
    const context: ProviderDispatchContext = {
      credential: { provider_id: target.provider_id, credential_kind: "none" },
      deadline: Date.now() + 5_000,
      abort_signal: new AbortController().signal,
      outbound_fetch: async (url, init) => {
        sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        if (String(url).endsWith("/messages")) {
          return Response.json({ type: "message", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
        }
        return String(url).endsWith("/responses")
          ? new Response(upstream, { headers: { "content-type": "text/event-stream" } })
          : sseResponse();
      },
    };
    for await (const event of provider.dispatch(Object.freeze(request), target, context)) events.push(event);
    expect(sent).toHaveLength(1);
    return { ...sent[0]!, events };
  }

  for (const [surface, model, path] of [
    ["chat", "gpt-6.3-astra", "/v1/chat/completions"],
    ["responses", "gpt-6-astra", "/responses"],
    ["responses", "gpt-6.3-astra", "/v1/responses"],
  ] as const) {
    for (const stream of [false, true]) {
      test(`${model} preserves ${surface} ${stream ? "SSE" : "JSON"} over streaming Responses`, async () => {
        const request: CanonicalRequest = {
          ...chatRequest(model), source_surface: surface, stream,
          reasoning: { effort: "high" },
          generation_controls: {
            max_output_tokens: 64_000,
            "extension:include_usage": true,
            ...(surface === "responses" ? { "extension:responses.stream_options": { include_usage: true } } : {}),
          },
          tools: Array.from({ length: 10 }, (_, i) => ({
            name: `tool_${i}`, jsonSchema: { type: "object", properties: {} },
          })),
        };
        const { url, body, events } = await capture(request, surface, path);
        expect(url).toBe("https://api.xingchiapi.com/v1/responses");
        expect(body).toMatchObject({ model, stream: true, max_output_tokens: 64_000, reasoning: { effort: "high" } });
        expect(body).not.toHaveProperty("stream_options");
        expect(body.tools).toHaveLength(10);
        expect(events).toContainEqual(expect.objectContaining({ type: "tool_call_delta", call_id: "call_1", arguments_delta: "{}" }));
        expect(events.find((event) => event.type === "terminal")?.usage).toMatchObject({ input_tokens: 12, output_tokens: 6 });
        expect(request.stream).toBe(stream);
        const decoder = new TextDecoder();
        if (request.stream) {
          const encoder = createDispatchStreamEncoder(request.source_surface, { include_usage: true });
          const frames = [...events.flatMap((event) => encoder.push(event)), ...encoder.finish()];
          const sse = frames.map((frame) => decoder.decode(frame)).join("");
          expect(sse).toContain(surface === "chat" ? "data: [DONE]" : "event: response.completed");
          expect(sse).toContain("synthetic");
          expect(sse).toContain("call_1");
          expect(sse).toContain(surface === "chat" ? '"completion_tokens":6' : '"output_tokens":6');
        } else {
          const output = surface === "chat" ? chatAdapter.encode(events) : responsesAdapter.encodeOutput(events);
          expect(output.content_type).toBe("application/json");
          const json = decoder.decode(output.bytes);
          expect(JSON.parse(json).usage).toMatchObject(surface === "chat" ? { completion_tokens: 6 } : { output_tokens: 6 });
          expect(json).toContain("synthetic");
          expect(json).toContain("call_1");
        }
      });
    }
  }

  test("the proxy's existing turn fold survives Chat to Responses conversion", async () => {
    const request = chatAdapter.parse({
      model: "gpt-6-astra",
      messages: [
        ...Array.from({ length: 100 }, (_, i) => [
          { role: "user", content: `prompt ${i}` }, { role: "assistant", content: `answer ${i}` },
        ]).flat(),
        { role: "user", content: "final" },
      ],
    });
    const { body } = await capture(withTurnCapFold(request, "xingchi"), "chat", "/v1/chat/completions");
    const input = body.input as { role: string }[];
    expect(input.filter((item) => item.role === "assistant")).toHaveLength(99);
    expect(JSON.stringify(input)).toContain("answer 0");
    expect(JSON.stringify(input)).toContain("answer 99");
  });

  test("sibling and lookalike models retain non-stream Chat", async () => {
    for (const model of ["gpt-6.1-sol", "gpt-6-astra-preview", "gpt-6.3-astra-extra"]) {
      const { url, body } = await capture({ ...chatRequest(model), stream: false }, "chat", "/v1/chat/completions");
      expect(url).toBe("https://api.xingchiapi.com/v1/chat/completions");
      expect(body.stream).toBe(false);
    }
  });

  test("Messages targets stay on Messages", async () => {
    const request = { ...chatRequest("gpt-6-astra"), stream: false, generation_controls: { max_tokens: 64 } };
    const { url, body } = await capture(request, "messages", "/v1/messages");
    expect(url).toBe("https://api.xingchiapi.com/v1/messages");
    expect(body.stream).not.toBe(true);
  });

  test("a Chat-only Xingchi adapter never upgrades to an unsupported wire", async () => {
    const adapter = new OpenAICompatibleAdapter({
      provider_id: "xingchi", base_url: "https://example.invalid", authentication_header_shape: "authorization_bearer",
      supported_wire_families: ["chat"],
    });
    const request = { ...chatRequest("gpt-6-astra"), stream: false };
    const { url, body } = await capture(request, "chat", "/v1/chat/completions", adapter);
    expect(url).toBe("https://example.invalid/v1/chat/completions");
    expect(body.stream).toBe(false);
  });

  test("another adapter keeps its Responses usage opt-in for the same model", async () => {
    const adapter = new OpenAICompatibleAdapter({
      provider_id: "openai", base_url: "https://example.invalid", authentication_header_shape: "authorization_bearer",
      supported_wire_families: ["chat", "responses"],
    });
    const { body } = await capture(chatRequest("gpt-6-astra"), "responses", "/v1/responses", adapter);
    expect(body.stream_options).toEqual({ include_usage: true });
  });
});
