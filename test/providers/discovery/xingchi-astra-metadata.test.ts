import { expect, test } from "bun:test";
import { createDefaultProviderRegistry } from "../../../src/providers/default-registry";
import { fetchOpenAICompatibleModels } from "../../../src/providers/discovery/openai-model-discovery";

test("Xingchi Astra uses exact official metadata while honoring vendor restrictions and preserving siblings", async () => {
  const registry = createDefaultProviderRegistry();
  const discover = await registry.resolveModelDiscovery("xingchi");
  expect(discover).toBeDefined();
  let astra: Record<string, unknown> = { id: "gpt-6-astra" };
  const requests: string[] = [];
  const fetcher = Object.assign(async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return Response.json({ data: [astra, { id: "gpt-6.1-sol" }, { id: "claude-sonnet-4-6" }, { id: "gpt-6-astra-unlisted" }] });
  }, { preconnect: fetch.preconnect });
  const discoverXingchi = () => discover!({
    baseUrl: "https://api.xingchiapi.com/v1",
    credential: "synthetic-metadata-key",
    fetcher,
  });

  const bare = await discoverXingchi();
  expect(bare?.find((model) => model.modelId === "gpt-6-astra")).toMatchObject({
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  });

  astra = { id: "gpt-6-astra", context_length: 32_000 };
  const contextOnly = await discoverXingchi();
  expect(contextOnly?.find((model) => model.modelId === "gpt-6-astra")).toMatchObject({
    contextLimit: 32_000,
    outputLimit: 32_000,
  });

  astra = { id: "gpt-6-astra", max_output_tokens: 8_192 };
  const outputOnly = await discoverXingchi();
  expect(outputOnly?.find((model) => model.modelId === "gpt-6-astra")).toMatchObject({
    contextLimit: 1_050_000,
    outputLimit: 8_192,
  });
  astra = {
    id: "gpt-6-astra",
    context_length: 4_096,
    max_output_tokens: 1_024,
    input_modalities: ["text"],
    capabilities: { input: ["text"], reasoning: false, tool_call: false, web_search: false },
  };
  const explicitRestrictions = await discoverXingchi();
  expect(explicitRestrictions?.find((model) => model.modelId === "gpt-6-astra")).toMatchObject({
    contextLimit: 4_096,
    outputLimit: 1_024,
    modalities: { input: ["text"], output: ["text"] },
    reasoning: false,
    toolCall: false,
    webSearch: false,
  });

  astra = {
    id: "gpt-6-astra",
    context_length: 98_304,
    max_output_tokens: 12_000,
    capabilities: { input: ["text", "image"], reasoning: true, tool_call: true },
  };
  const declared = await discoverXingchi();
  expect(declared?.find((model) => model.modelId === "gpt-6-astra")).toMatchObject({
    contextLimit: 98_304,
    outputLimit: 12_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
  });

  const unchanged = await fetchOpenAICompatibleModels({
    providerId: "xingchi",
    baseUrl: "https://api.xingchiapi.com/v1",
    fetcher,
  });
  expect(declared?.find((model) => model.modelId === "gpt-6-astra-unlisted"))
    .toEqual(unchanged?.find((model) => model.modelId === "gpt-6-astra-unlisted"));
  expect(declared?.find((model) => model.modelId === "gpt-6.1-sol"))
    .toEqual(unchanged?.find((model) => model.modelId === "gpt-6.1-sol"));
  const unchangedClaude = unchanged?.find((model) => model.modelId === "claude-sonnet-4-6");
  if (unchangedClaude === undefined) throw new Error("Synthetic Claude sibling was not discovered");
  expect(declared?.find((model) => model.modelId === "claude-sonnet-4-6"))
    .toEqual({ ...unchangedClaude, wireFamily: "messages", endpointPath: "/v1/messages" });

  astra = { id: "gpt-6-astra" };
  const byok = await fetchOpenAICompatibleModels({ providerId: "xingchi", baseUrl: "https://api.xingchiapi.com/v1", fetcher });
  expect(byok?.find((model) => model.modelId === "gpt-6-astra")).toMatchObject({
    contextLimit: 1_050_000, outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true, toolCall: true, webSearch: true,
  });
  astra = { id: "gpt-6-astra", context_length: 4_096, max_output_tokens: 1_024,
    capabilities: { input: ["text"], reasoning: false, tool_call: false, web_search: false } };
  const byokRestricted = await fetchOpenAICompatibleModels({ providerId: "xingchi", baseUrl: "https://api.xingchiapi.com/v1", fetcher });
  expect(byokRestricted?.find((model) => model.modelId === "gpt-6-astra")).toMatchObject({
    contextLimit: 4_096, outputLimit: 1_024,
    modalities: { input: ["text"], output: ["text"] },
    reasoning: false, toolCall: false, webSearch: false,
  });
  astra = { id: "gpt-6-astra" };
  const openai = await fetchOpenAICompatibleModels({
    providerId: "openai",
    baseUrl: "https://api.openai.com/v1",
    fetcher,
  });
  expect(openai?.find((model) => model.modelId === "gpt-6-astra")).toMatchObject({
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    reasoning: true,
    toolCall: true,
    webSearch: false,
  });
  expect(requests).toHaveLength(9);
  expect(requests.every((url) => url.endsWith("/v1/models"))).toBe(true);
});

test("Xingchi 6.3 Astra inherits the same official baseline, exact id only", async () => {
  const registry = createDefaultProviderRegistry();
  const discover = await registry.resolveModelDiscovery("xingchi");
  expect(discover).toBeDefined();
  const requests: string[] = [];
  let entries: Record<string, unknown>[] = [
    { id: "gpt-6.3-astra" },
    { id: "gpt-6.3-astra-healthcare" },
    { id: "gpt-6.2-astra" },
  ];
  const fetcher = Object.assign(async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return Response.json({ data: entries });
  }, { preconnect: fetch.preconnect });
  const discoverXingchi = () => discover!({
    baseUrl: "https://api.xingchiapi.com/v1",
    credential: "synthetic-metadata-key",
    fetcher,
  });

  // The vendor's own `/models` row carries the bare id and nothing else: this
  // is the exact shape that produced 200K/64K with every capability off.
  const bare = await discoverXingchi();
  expect(bare?.find((model) => model.modelId === "gpt-6.3-astra")).toMatchObject({
    contextLimit: 1_050_000,
    outputLimit: 128_000,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    toolCall: true,
    webSearch: true,
    wireFamily: "responses",
    endpointPath: "/v1/responses",
  });
  // Exact id only: a sibling that is not in the baseline must not inherit it.
  expect(bare?.find((model) => model.modelId === "gpt-6.3-astra-healthcare")).toMatchObject({
    contextLimit: 200_000,
    outputLimit: 64_192,
    modalities: { input: ["text"], output: ["text"] },
    reasoning: false,
    toolCall: false,
    webSearch: false,
  });

  // Explicit vendor limits and restrictions still win over the baseline.
  entries = [{
    id: "gpt-6.3-astra",
    context_length: 32_000,
    max_output_tokens: 8_192,
    capabilities: { input: ["text"], reasoning: false, tool_call: false, web_search: false },
  }];
  const restricted = await discoverXingchi();
  expect(restricted?.find((model) => model.modelId === "gpt-6.3-astra")).toMatchObject({
    contextLimit: 32_000,
    outputLimit: 8_192,
    modalities: { input: ["text"], output: ["text"] },
    reasoning: false,
    toolCall: false,
    webSearch: false,
  });

  // A non-Xingchi gateway serving the same id gets no vendor-specific baseline:
  // the flags the baseline would have flipped stay off. Limits are not asserted
  // here because they come from the bundled catalog snapshot, whose freshness is
  // a separate concern from this override.
  entries = [{ id: "gpt-6.3-astra" }];
  const openai = await fetchOpenAICompatibleModels({
    providerId: "openai",
    baseUrl: "https://api.openai.com/v1",
    fetcher,
  });
  expect(openai?.find((model) => model.modelId === "gpt-6.3-astra")).toMatchObject({
    reasoning: false,
    toolCall: false,
    webSearch: false,
  });
});

test("Xingchi gpt-6 roster keeps published limits when vendor rows carry only an id", async () => {
  const registry = createDefaultProviderRegistry();
  const discover = await registry.resolveModelDiscovery("xingchi");
  expect(discover).toBeDefined();
  // The vendor's `/v1/models` answers a bare id for every row. Before the
  // gpt-6 baseline existed these landed on the bare-id catalog fallback, which
  // fails closed when resellers disagree: `gpt-6-luna` has one row stating
  // 50,000 output, and that alone pushed the model to the fabricated
  // 200K/64K default with reasoning and tool calling switched off.
  const ids = [
    "gpt-6",
    "gpt-6-astra",
    "gpt-6-luna",
    "gpt-6-sol",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6.3-astra",
  ];
  const fetcher = Object.assign(
    async () => Response.json({ data: ids.map((id) => ({ id })) }),
    { preconnect: fetch.preconnect },
  );
  const discovered = await discover!({
    baseUrl: "https://api.xingchiapi.com/v1",
    credential: "synthetic-metadata-key",
    fetcher,
  });
  for (const id of ids) {
    expect(discovered?.find((model) => model.modelId === id)).toMatchObject({
      contextLimit: 1_050_000,
      outputLimit: 128_000,
      modalities: { input: ["text", "image"], output: ["text"] },
      reasoning: true,
      toolCall: true,
      wireFamily: "responses",
      endpointPath: "/v1/responses",
    });
  }
});

test("Xingchi gpt-5 roster uses first-party limits and leaves unsourced ids alone", async () => {
  const registry = createDefaultProviderRegistry();
  const discover = await registry.resolveModelDiscovery("xingchi");
  expect(discover).toBeDefined();
  const sourced = {
    "gpt-5.2": 400_000,
    "gpt-5.4": 1_050_000,
    "gpt-5.4-mini": 400_000,
    "gpt-5.5": 1_050_000,
    "gpt-5.6": 1_050_000,
    "gpt-5.6-luna": 1_050_000,
    "gpt-5.6-sol": 1_050_000,
    "gpt-5.6-terra": 1_050_000,
  };
  const ids = [...Object.keys(sourced), "gpt-5.3-codex-spark", "gpt-image-2"];
  const fetcher = Object.assign(
    async () => Response.json({ data: ids.map((id) => ({ id })) }),
    { preconnect: fetch.preconnect },
  );
  const discovered = await discover!({
    baseUrl: "https://api.xingchiapi.com/v1",
    credential: "synthetic-metadata-key",
    fetcher,
  });
  for (const [id, contextLimit] of Object.entries(sourced)) {
    expect(discovered?.find((model) => model.modelId === id)).toMatchObject({
      contextLimit,
      outputLimit: 128_000,
      reasoning: true,
      toolCall: true,
    });
  }
  // No first-party row publishes a window for these, so they keep the
  // vendor-declared shape rather than inheriting a guessed one.
  for (const id of ["gpt-5.3-codex-spark", "gpt-image-2"]) {
    expect(discovered?.find((model) => model.modelId === id)).toMatchObject({
      contextLimit: 200_000,
      outputLimit: 64_192,
      reasoning: false,
      toolCall: false,
    });
  }
});
