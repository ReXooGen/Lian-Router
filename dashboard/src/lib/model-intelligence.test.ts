import { describe, expect, test } from "bun:test";
import { modelIntelligence } from "./model-intelligence";

describe("model intelligence identity", () => {
  test("resolves bare and maker-qualified exact models", () => {
    expect(modelIntelligence("gpt-6-astra")).toBe(56.9);
    expect(modelIntelligence("gpt-6.3-astra")).toBe(64);
    expect(modelIntelligence(" OpenAI/GPT-6.1-Sol ")).toBe(54.7);
    expect(modelIntelligence("google/gemini-4-neon")).toBe(61.5);
  });
  test("does not invent scores for deployments, unknown models, or arbitrary namespaces", () => {
    for (const id of ["gemini-4-hydrogen-high", "gpt-6.1-sol-preview", "private/gpt-6-astra", "a/b/gpt-6-astra", "unknown", "toString", "__proto__"]) {
      expect(modelIntelligence(id)).toBeNull();
    }
  });
  test("Antigravity effort variants use base-model references only on Antigravity", () => {
    for (const [base, score] of [["claude-opus-5-5", 59.1], ["claude-sonnet-5-5", 54.5], ["gemini-4-carbon", 60.1], ["gemini-4-hydrogen", 54.1], ["gemini-4-neon", 61.5]] as const) {
      for (const suffix of ["low", "medium", "high", "xhigh", "tiered-high", "tiered-xhigh", "sonar"]) {
        expect(modelIntelligence(`${base}-${suffix}`, "antigravity")).toBe(score);
        expect(modelIntelligence(`${base}-${suffix}`, "other")).toBeNull();
      }
    }
    expect(modelIntelligence("unknown-high", "antigravity")).toBeNull();
    expect(modelIntelligence("gpt-6-astra-high", "antigravity")).toBeNull();
  });
  test("recognizes known provider spellings without guessing opaque aliases", () => {
    expect(modelIntelligence("deepseek-v4.1-flash-free", "opencodeft")).toBe(39.5);
    expect(modelIntelligence("glm-5.3-flash-free", "opencodeft")).toBe(27.7);
    expect(modelIntelligence("zai_glm-5.3-flash", "autoclaw")).toBe(27.7);
    expect(modelIntelligence("zaicoding_glm-5.3", "autoclaw")).toBe(31.6);
    expect(modelIntelligence("minimax-m2.7", "rdhx")).toBe(22.8);
    expect(modelIntelligence("mistral-medium-3-5", "rdhx")).toBe(4.6);
    for (const id of ["auto", "cmodel", "zai_glm-x-preview", "zai_glm-5.3-flashx-legal"]) expect(modelIntelligence(id, "autoclaw")).toBeNull();
    expect(modelIntelligence("deepseek-v4.1-flash-free", "other")).toBeNull();
    expect(modelIntelligence("moonshotai/Kimi-K2.6", "nvidia")).toBe(27);
    expect(modelIntelligence("cline-free/deepseek-v4.1-flash", "cline")).toBe(39.5);
    expect(modelIntelligence("cline-free/deepseek-v4.1-flash", "other")).toBeNull();
    expect(modelIntelligence("Qwen/Qwen3.6-Plus", "nvidia")).toBe(27);
  });
});
