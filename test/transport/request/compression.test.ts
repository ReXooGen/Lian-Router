import { describe, expect, test } from "bun:test";
import type { CanonicalRequest, ContentPart } from "../../../src/transport/canonical-model";
import { compressRequest } from "../../../src/transport/request/rtk/compress-request";
import { RTK_RAW_CAP, RTK_REQUEST_CHAR_BUDGET } from "../../../src/transport/request/rtk/rtk-constants";
import { ponyTailPrompt } from "../../../src/transport/request/rtk/ponytail-prompt";
import { applyTenantPreferences } from "../../../src/transport/dispatch/tenant-preferences";
import { clearConsoleSettingsCacheForTests } from "../../../src/transport/dispatch/attempt-finalize";
import type { PreparedProxyRequest } from "../../../src/transport/request/preparer";
import { handleProviderProxyRequest } from "../../../src/transport/dispatch/proxy-request";
import { ProxyRequestStateStore } from "../../../src/transport/request/state";
import type { ProviderAdapter } from "../../../src/providers/provider-registry";
import { consoleSettings } from "../../../src/persistence/schema";

const grep = Array.from({ length: 100 }, (_, i) => `src/app.ts:${i + 1}:const value${i} = ${i};`).join("\n");
const requestWith = (parts: readonly ContentPart[]): CanonicalRequest => ({
  model: "fast", system: [{ kind: "text", text: "Keep existing instructions." }],
  messages: [{ role: "user", content: [{ kind: "text", text: "Continue" }] }, { role: "tool", content: parts }],
  generation_controls: {}, stream: false, source_surface: "chat",
});
const toolRequest = (text = grep) => requestWith([{ kind: "toolResult", call_id: "call-1", content: text }]);

const toolText = (request: CanonicalRequest): string => {
  const part = request.messages[1]!.content[0]!;
  if (part.kind !== "toolResult" || typeof part.content !== "string") throw new Error("Expected tool text");
  return part.content;
};

test("ultra applies a second bounded pass after structural pruning", () => {
  const text = Array.from({ length: 40 }, (_, file) => Array.from({ length: 20 }, (_, line) =>
    `src/file${file}.ts:${line + 1}:a unique and long matching source line ${line}`).join("\n")).join("\n");
  const original = toolRequest(text);
  const full = compressRequest(original, { rtkPruneEnabled: true, rtkPruneLevel: "full" });
  const ultra = compressRequest(original, { rtkPruneEnabled: true, rtkPruneLevel: "ultra" });
  expect(toolText(full).length).toBeLessThan(text.length);
  expect(toolText(ultra).length).toBeLessThan(toolText(full).length);
});

test("error-only and binary-only history is identity even at ultra", () => {
  const original = requestWith([
    { kind: "toolResult", call_id: "failed", is_error: true, content: [{ kind: "text", text: grep }] },
    { kind: "toolResult", call_id: "binary", content: [{ kind: "file", data: new Uint8Array([1, 2]), media_type: "application/octet-stream" }] },
  ]);
  expect(compressRequest(original, { rtkPruneEnabled: true, rtkPruneLevel: "ultra" })).toBe(original);
});

test("pathological line counts are skipped before allocating line arrays", () => {
  const original = toolRequest("x\n".repeat(50_001));
  expect(compressRequest(original, { rtkPruneEnabled: true, rtkPruneLevel: "ultra" })).toBe(original);
});

test("missing preferences and preference outages leave canonical identity intact", async () => {
  for (const fail of [false, true]) {
    clearConsoleSettingsCacheForTests();
    const canonicalRequest = toolRequest();
    const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => {
      if (fail) throw new Error("settings unavailable");
      return [];
    } }) }) }) };
    const prepared = { canonicalRequest, authorization: { snapshot: { tenant_id: "unconfigured" } }, eligibleRouteCandidates: [] } as unknown as PreparedProxyRequest;
    expect(await applyTenantPreferences(prepared, db as never)).toBe(canonicalRequest);
  }
});

describe("tenant request compression", () => {
  test("the same canonical shaping applies to every conversational surface", () => {
    for (const source_surface of ["chat", "responses", "messages", "completion"] as const) {
      const original = { ...toolRequest(), source_surface };
      const next = compressRequest(original, { rtkPruneEnabled: true, ponyTailEnabled: true });
      expect(next.source_surface).toBe(source_surface);
      expect(toolText(next).length).toBeLessThan(grep.length);
      expect(next.system?.at(-1)).toEqual({ kind: "text", text: ponyTailPrompt("full") });
    }
  });
  test("off is identity and enabled no-op does not copy request or history", () => {
    const request = toolRequest();
    expect(compressRequest(request, {})).toBe(request);
    expect(compressRequest(request, { rtkPruneEnabled: false, ponyTailEnabled: false })).toBe(request);
    const small = toolRequest("ok");
    expect(compressRequest(small, { rtkPruneEnabled: true })).toBe(small);
  });

  test("strength changes generic pruning and size gates meaningfully", () => {
    const repeated = toolRequest(Array(40).fill("Completed an ordinary task with no diagnostic details").join("\n"));
    expect(compressRequest(repeated, { rtkPruneEnabled: true, rtkPruneLevel: "lite" })).toBe(repeated);
    const full = compressRequest(repeated, { rtkPruneEnabled: true, rtkPruneLevel: "full" });
    expect(toolText(full).length).toBeLessThan(toolText(repeated).length);
    const smaller = toolRequest(Array(8).fill("ordinary repeated task output here").join("\n"));
    expect(compressRequest(smaller, { rtkPruneEnabled: true, rtkPruneLevel: "full" })).toBe(smaller);
    expect(toolText(compressRequest(smaller, { rtkPruneEnabled: true, rtkPruneLevel: "ultra" })).length)
      .toBeLessThan(toolText(smaller).length);
  });

  test("preserves errors, binary content, tool identities and all unrelated payloads", () => {
    const image: ContentPart = { kind: "image", payload: { data: "binary" } };
    const error: ContentPart = { kind: "toolResult", call_id: "error-id", is_error: true, content: grep };
    const call: ContentPart = { kind: "toolCall", call_id: "call-id", item_id: "item-call", call_kind: "custom", name: "run", arguments: { command: "rg" } };
    const original = requestWith([call, error, { kind: "toolResult", call_id: "call-id", item_id: "item-result", call_kind: "custom", content: [image, { kind: "text", text: grep }] }]);
    const next = compressRequest(original, { rtkPruneEnabled: true });
    expect(next.messages[0]).toBe(original.messages[0]);
    expect(next.system).toBe(original.system);
    expect(next.generation_controls).toBe(original.generation_controls);
    const parts = next.messages[1]!.content;
    expect(parts[0]).toBe(call);
    expect(parts[1]).toBe(error);
    const result = parts[2]!;
    expect(result).toMatchObject({ call_id: "call-id", item_id: "item-result", call_kind: "custom" });
    if (result.kind !== "toolResult" || typeof result.content === "string") throw new Error("Expected structured result");
    expect(result.content[0]).toBe(image);
    expect(result.content[1]!.kind === "text" && result.content[1]!.text.length).toBeLessThan(grep.length);
    expect(original.messages[1]!.content[2]).toMatchObject({ content: [image, { kind: "text", text: grep }] });
  });

  test("no-grow and bounded-work guards retain oversized tool results", () => {
    const huge = toolRequest("x".repeat(RTK_RAW_CAP + 1));
    expect(compressRequest(huge, { rtkPruneEnabled: true })).toBe(huge);
    const unique = toolRequest(Array.from({ length: 20 }, (_, i) => `unique ordinary line ${i} with a little more output`).join("\n"));
    expect(compressRequest(unique, { rtkPruneEnabled: true })).toBe(unique);
    const content = Array.from({ length: Math.ceil(RTK_REQUEST_CHAR_BUDGET / grep.length) + 10 }, (_, i): ContentPart => ({ kind: "toolResult", call_id: `id-${i}`, content: grep }));
    const bounded = compressRequest(requestWith(content), { rtkPruneEnabled: true });
    expect(bounded.messages[1]!.content.at(-1)).toBe(content.at(-1));
  });

  test("PonyTail appends without replacing system text and is idempotent across strengths", () => {
    const original = toolRequest();
    const first = compressRequest(original, { ponyTailEnabled: true, ponyTailLevel: "lite" });
    expect(first.system?.[0]).toBe(original.system?.[0]);
    expect(first.system?.[1]).toEqual({ kind: "text", text: ponyTailPrompt("lite") });
    expect(first.messages).toBe(original.messages);
    expect(compressRequest(first, { ponyTailEnabled: true, ponyTailLevel: "lite" })).toBe(first);
    expect(compressRequest(first, { ponyTailEnabled: true, ponyTailLevel: "ultra" })).toBe(first);
    expect(ponyTailPrompt("lite")).not.toBe(ponyTailPrompt("full"));
    expect(ponyTailPrompt("full")).not.toBe(ponyTailPrompt("ultra"));
    const embeddings: CanonicalRequest = { ...original, source_surface: "embeddings", embedding_input: ["hello"] };
    expect(compressRequest(embeddings, { ponyTailEnabled: true, rtkPruneEnabled: true })).toBe(embeddings);
  });

  test("tenant shaping uses authenticated tenant preferences without changing the prepared request", async () => {
    clearConsoleSettingsCacheForTests();
    const canonicalRequest = toolRequest();
    let reads = 0;
    const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => {
      reads++;
      return [{ preferences: { rtkPruneEnabled: true, ponyTailEnabled: true, ponyTailLevel: "ultra" } }];
    } }) }) }) };
    const prepared = { canonicalRequest, authorization: { snapshot: { tenant_id: "compression-tenant" } }, eligibleRouteCandidates: [] } as unknown as PreparedProxyRequest;
    const next = await applyTenantPreferences(prepared, db as never);
    expect(toolText(next).length).toBeLessThan(grep.length);
    expect(next.system?.at(-1)).toEqual({ kind: "text", text: ponyTailPrompt("ultra") });
    expect(prepared.canonicalRequest).toBe(canonicalRequest);
    expect(toolText(canonicalRequest)).toBe(grep);
    await applyTenantPreferences(prepared, db as never);
    expect(reads).toBe(1);
  });

  test("provider dispatch receives compressed history and PonyTail while usage remains upstream-owned", async () => {
    clearConsoleSettingsCacheForTests();
    const candidate = { provider_id: "anthropic", model_id: "test-model", wire_family: "chat" as const, endpoint: "/v1/chat/completions", capability_profile: {}, provider_account_id: "compression-account" };
    const original = toolRequest();
    const prepared = {
      canonicalRequest: original,
      authorization: { id: "key", tenantId: "compression-dispatch", scopes: [], snapshot: { api_key_id: "key", tenant_id: "compression-dispatch" } },
      candidate, eligibleRouteCandidates: [candidate],
      plan: { revision: 1, candidates: [candidate], requested_model: "fast", resolved_model: "test-model", provider_id: "anthropic" },
      estimatedInputTokens: 10, estimatedOutputTokens: 10, deadlineMs: Date.now() + 60_000,
      routingEngine: { reserve: async () => ({ candidate, lease_id: "reservation", expires_at: Date.now() + 60_000, acquired_at: Date.now() }), release: async () => {} },
      admissionService: { admit: async () => ({ reservationId: "lease", apiKeyId: "key", released: false, commitUsage: async () => {}, release: async () => {} }) },
    } as unknown as PreparedProxyRequest;
    let dispatched: CanonicalRequest | undefined;
    const adapter: ProviderAdapter = { provider_id: "anthropic", dispatch: async function* (request) {
      dispatched = request;
      yield { type: "content_delta", sequence_number: 1, content: { kind: "text", text: "ok" } };
      yield { type: "terminal", sequence_number: 2, state: "complete", usage: { input_tokens: 5, cached_input_tokens: 0, cache_write_tokens: 0, uncached_input_tokens: 5, output_tokens: 7, reasoning_tokens: 0, estimated_cost: 0 } };
    } };
    const db = { select: () => ({ from: (table: unknown) => ({ where: () => ({ limit: async () => table === consoleSettings
      ? [{ preferences: { rtkPruneEnabled: true, ponyTailEnabled: true } }]
      : [{ id: "compression-account", providerId: "anthropic", credentialKind: "none", credentialCiphertext: null }] }) }) }) };
    const stateStore = new ProxyRequestStateStore();
    const request = new Request("https://gateway.test/v1/chat/completions", { method: "POST" });
    stateStore.initialize(request, Date.now(), 60_000).preparedRequest = prepared;
    const response = await handleProviderProxyRequest(request, { db: db as never, providerAdapters: new Map([["anthropic", adapter]]), stateStore });
    expect(response.status).toBe(200);
    expect(dispatched).toBeDefined();
    expect(toolText(dispatched!).length).toBeLessThan(grep.length);
    expect(dispatched!.system?.at(-1)).toEqual({ kind: "text", text: ponyTailPrompt("full") });
    expect(toolText(original)).toBe(grep);
    const body = await response.json() as { usage: { prompt_tokens: number; completion_tokens: number } };
    expect(body.usage.prompt_tokens).toBe(5);
    expect(body.usage.completion_tokens).toBe(7);
  });
});
