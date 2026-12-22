import { describe, expect, test } from "bun:test";
import { createApiKeyAdapter } from "../../../src/providers/integrations/configured-provider";
import { ZX_SPEC } from "../../../src/providers/integrations/zx";
import type { CanonicalRequest } from "../../../src/transport/canonical-model";
import { candidateFor, captureRequest, dispatchContext } from "../../helpers/provider-dispatch";

describe("12ZX Responses wire", () => {
  test("omits OpenAI prompt-cache markers that the model rejects", async () => {
    const { fetch, requests } = captureRequest({ id: "resp_1", status: "completed", output: [] });
    const adapter = createApiKeyAdapter(ZX_SPEC, fetch);
    const request: CanonicalRequest = {
      model: "gpt-6.3-astra",
      messages: [
        { role: "user", content: [{ kind: "text" as const, text: "first" }] },
        { role: "assistant", content: [{ kind: "text" as const, text: "ok" }] },
        { role: "user", content: [{ kind: "text" as const, text: "second" }] },
      ],
      generation_controls: {},
      stream: false,
      source_surface: "messages",
      cache_hint: { kind: "breakpoint" as const, list: [0] },
    };
    for await (const _event of adapter.dispatch(
      request,
      candidateFor("zx", "responses", "/v1/responses"),
      dispatchContext("zx"),
    )) {
      // drain
    }
    const body = requests[0]?.body ?? {};
    expect(JSON.stringify(body)).not.toContain("prompt_cache_breakpoint");
    expect(body).not.toHaveProperty("prompt_cache_key");
  });
});

describe("12ZX deferred tool loading", () => {
  test("strips defer_loading from tool definitions the upstream rejects", async () => {
    const { fetch, requests } = captureRequest({ id: "resp_1", status: "completed", output: [] });
    const adapter = createApiKeyAdapter(ZX_SPEC, fetch);
    const request: CanonicalRequest = {
      model: "gpt-6.3-astra",
      messages: [{ role: "user", content: [{ kind: "text", text: "hi" }] }],
      generation_controls: {},
      stream: false,
      source_surface: "messages",
      tools: [
        {
          name: "DeferredToolPlaceholder",
          description: "placeholder",
          jsonSchema: { type: "object", properties: {} },
          defer_loading: true,
        },
        {
          name: "Bash",
          description: "run shell",
          jsonSchema: { type: "object", properties: {} },
        },
      ],
    };
    for await (const _event of adapter.dispatch(
      request,
      candidateFor("zx", "responses", "/v1/responses"),
      dispatchContext("zx"),
    )) {
      // drain
    }
    const tools = (requests[0]?.body.tools ?? []) as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(2);
    expect(tools.every((tool) => !("defer_loading" in tool))).toBe(true);
    expect(tools.map((tool) => tool.name)).toEqual(["DeferredToolPlaceholder", "Bash"]);
  });
});

describe("12ZX non-stream flake", () => {
  test("streams upstream even when the client asks for a buffered response", async () => {
    const { fetch, requests } = captureRequest({ id: "resp_1", status: "completed", output: [] });
    const adapter = createApiKeyAdapter(ZX_SPEC, fetch);
    const request: CanonicalRequest = {
      model: "gpt-6.3-astra",
      messages: [{ role: "user", content: [{ kind: "text" as const, text: "hi" }] }],
      generation_controls: {},
      stream: false,
      source_surface: "responses",
    };
    for await (const _event of adapter.dispatch(
      request,
      candidateFor("zx", "responses", "/v1/responses"),
      dispatchContext("zx"),
    )) {
      // drain
    }
    expect(requests[0]?.body.stream).toBe(true);
  });
});

describe("12ZX malformed tool property", () => {
  test("normalizes a non-object property schema to a string schema", async () => {
    const { fetch, requests } = captureRequest({ id: "resp_1", status: "completed", output: [] });
    const adapter = createApiKeyAdapter(ZX_SPEC, fetch);
    const request: CanonicalRequest = {
      model: "gpt-6.3-astra",
      messages: [{ role: "user", content: [{ kind: "text" as const, text: "hi" }] }],
      generation_controls: {},
      stream: false,
      source_surface: "responses",
      tools: [
        {
          name: "Artifact",
          description: "artifact",
          jsonSchema: {
            type: "object",
            properties: { page_token: "***REDACTED***" as unknown as Record<string, unknown>, action: { type: "string" } },
          },
        },
      ],
    };
    for await (const _event of adapter.dispatch(
      request,
      candidateFor("zx", "responses", "/v1/responses"),
      dispatchContext("zx"),
    )) {
      // drain
    }
    const tools = (requests[0]?.body.tools ?? []) as Array<Record<string, unknown>>;
    const params = tools[0]?.parameters as { properties?: Record<string, unknown> };
    expect(params.properties?.page_token).toEqual({ type: "string" });
    expect(params.properties?.action).toEqual({ type: "string" });
  });
});
