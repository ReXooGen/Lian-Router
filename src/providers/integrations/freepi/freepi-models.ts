/** The published groups are informational. Only /v1/models describes what
 * the selected account can route; the bundle supplies one startup fallback. */
import { FREEPI_FLASH } from "../../discovery/freepi-metadata";
import { defineModel } from "../../model-definition";
import type { ModelDefinition } from "../../provider-registry";
import { FREEPI_ENDPOINTS, FREEPI_SERVED_MODEL_ID } from "./freepi-onboarding-config";

/** Groups on `https://freepi.ai/models`, in the order the page shows them. */
export type FreepiModelGroup = "unlimited" | "allowance" | "credits" | "defense";

/** One row of the vendor's published catalog, with the group it was listed under. */
export interface FreepiCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly maker: string | null;
  readonly group: FreepiModelGroup;
  readonly contextLimit: number | null;
  readonly vision: boolean;
  readonly reasoning: boolean;
  readonly toolCall: boolean;
  readonly intelligence: number | null;
  /**
   * Multiplier against the default model's credit cost. `null` on the
   * `unlimited` group, which is free outright rather than cheap.
   */
  readonly allowanceMultiplier: number | null;
}

/**
 * The published catalog, transcribed from `https://freepi.ai/models` on
 * 2026-12-13. `particle` (Particle-1) is the vendor's own model and publishes
 * no facts, so its capability flags stay false rather than being guessed.
 */
export const FREEPI_CATALOG: readonly FreepiCatalogEntry[] = [
  // Free, no daily limit — these keep working after the allowance is spent.
  { id: "particle", name: "Particle-1", maker: null, group: "unlimited", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: null },
  { id: FREEPI_SERVED_MODEL_ID, name: "DeepSeek V4.1 Flash", maker: "DeepSeek", group: "unlimited",
    contextLimit: FREEPI_FLASH.contextLimit, vision: FREEPI_FLASH.modalities.input.includes("image"),
    reasoning: FREEPI_FLASH.reasoning, toolCall: FREEPI_FLASH.toolCall, intelligence: 32, allowanceMultiplier: null },
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash", maker: "Z.ai", group: "unlimited", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 28, allowanceMultiplier: null },

  // Free in your daily allowance — metered against the current daily cap for this account.
  { id: "gpt-oss-20b", name: "GPT-OSS 20B", maker: "OpenAI", group: "allowance", contextLimit: 131_000, vision: false, reasoning: true, toolCall: true, intelligence: null, allowanceMultiplier: 0.2 },
  { id: "hy4-flash", name: "Hy4 Flash", maker: "Tencent", group: "allowance", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 24, allowanceMultiplier: 0.2 },
  { id: "ling-3.0-flash", name: "Ling 3.0 Flash", maker: "inclusionAI", group: "allowance", contextLimit: 262_000, vision: false, reasoning: true, toolCall: true, intelligence: null, allowanceMultiplier: 0.1 },
  { id: "ling-3.1-flash", name: "Ling 3.1 Flash", maker: "inclusionAI", group: "allowance", contextLimit: 1_050_000, vision: false, reasoning: true, toolCall: true, intelligence: 30, allowanceMultiplier: 0.3 },
  { id: "qwen3.7-flash", name: "Qwen 3.7 Flash", maker: "Qwen", group: "allowance", contextLimit: 1_000_000, vision: true, reasoning: true, toolCall: true, intelligence: null, allowanceMultiplier: 0.7 },
  { id: "savant-1.4", name: "Savant 1.4", maker: "DeepSeek", group: "allowance", contextLimit: 1_050_000, vision: false, reasoning: true, toolCall: true, intelligence: null, allowanceMultiplier: 0.6 },
  { id: "solar-mini-4", name: "Solar Mini 4", maker: null, group: "allowance", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: 0.3 },

  // With premium credits — paid from the credit balance, not the allowance.
  { id: "qwen4-35b-a3b", name: "Qwen4 35B A3B", maker: "Qwen", group: "credits", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 25, allowanceMultiplier: 0.3 },
  { id: "deepseek-v4.1-flash-1017-ultrafast", name: "DeepSeek V4.1 Flash Ultrafast", maker: "DeepSeek", group: "credits", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: 0.5 },
  { id: "inkling-2-mini", name: "Inkling 2 Mini", maker: "Thinking Machines", group: "credits", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 20, allowanceMultiplier: 0.5 },
  { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash", maker: "Xiaomi", group: "credits", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 27, allowanceMultiplier: 0.6 },
  { id: "solar-pro-4", name: "Solar Pro 4", maker: "Upstage", group: "credits", contextLimit: 524_000, vision: false, reasoning: true, toolCall: true, intelligence: 14, allowanceMultiplier: 0.9 },
  { id: "qwen3.5-35b-darkbloom", name: "Qwen3.5 35B Darkbloom", maker: "Qwen", group: "credits", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: 1.6 },
  { id: "ultra-ultra-fast-credits", name: "Ultra Ultra Fast", maker: null, group: "credits", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: 2.6 },
  { id: "amazon-ergo-1.0", name: "Amazon Ergo 1.0", maker: "Amazon", group: "credits", contextLimit: 1_050_000, vision: false, reasoning: true, toolCall: true, intelligence: 38, allowanceMultiplier: 4.3 },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", maker: "DeepSeek", group: "credits", contextLimit: 1_050_000, vision: false, reasoning: true, toolCall: true, intelligence: 21, allowanceMultiplier: 5.9 },
  { id: "glm-5.4", name: "GLM 5.4", maker: "Z.ai", group: "credits", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 42, allowanceMultiplier: 9.2 },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", maker: "Google", group: "credits", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 54, allowanceMultiplier: 9.6 },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", maker: "Google", group: "credits", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 60, allowanceMultiplier: 13 },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", maker: "Moonshot AI", group: "credits", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 47, allowanceMultiplier: 15 },
  { id: "gemini-4-neon", name: "Gemini 4 Neon", maker: "Google", group: "credits", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 62, allowanceMultiplier: 19 },
  { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", maker: "OpenAI", group: "credits", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 62, allowanceMultiplier: 51 },
  { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", maker: "OpenAI", group: "credits", contextLimit: 1_050_000, vision: true, reasoning: true, toolCall: true, intelligence: 64, allowanceMultiplier: 51 },

  // Defense — uncensored and abliterated variants, listed under their own group.
  { id: "abliterated-large-flash", name: "Abliterated Large Flash", maker: null, group: "defense", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: 24 },
  { id: "abliterated-large-v2", name: "Abliterated Large V2", maker: null, group: "defense", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: 73 },
  { id: "deepseek-v4.1-flash-abliterated", name: "DeepSeek V4.1 Flash Abliterated", maker: "DeepSeek", group: "defense", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: 24 },
  { id: "gemma-4-uncensored", name: "Gemma 4 Uncensored", maker: "Google", group: "defense", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: 24 },
  { id: "glm-4.7-flash-heretic", name: "GLM 4.7 Flash Heretic", maker: "Z.ai", group: "defense", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: 24 },
  { id: "qwen3.6-plus-uncensored", name: "Qwen3.6 Plus Uncensored", maker: "Qwen", group: "defense", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: 24 },
  { id: "uncensored-1.2", name: "Uncensored 1.2", maker: null, group: "defense", contextLimit: null, vision: false, reasoning: false, toolCall: false, intelligence: null, allowanceMultiplier: 24 },
];

/** Catalog lookup by exact id. */
export function freepiCatalogEntry(modelId: string): FreepiCatalogEntry | undefined {
  return FREEPI_CATALOG.find((entry) => entry.id === modelId);
}

/** Groups in the order the vendor page shows them, with their operator-facing labels. */
export const FREEPI_GROUP_LABELS: Readonly<Record<FreepiModelGroup, { readonly title: string; readonly note: string }>> = {
  unlimited: {
    title: "Free, no daily limit",
    note: "Free for a limited time, and they keep working after your daily allowance runs out.",
  },
  allowance: {
    title: "Free in your daily allowance",
    note: "Free every day up to your allowance. The number shows how fast a model uses it, compared with the default model.",
  },
  credits: {
    title: "With premium credits",
    note: "Paid from the credit balance, not the daily allowance.",
  },
  defense: {
    title: "Defense",
    note: "These models use premium credits, not the daily allowance.",
  },
};

export const FREEPI_MODELS: readonly ModelDefinition[] = [
  defineModel({
    id: FREEPI_SERVED_MODEL_ID,
    providerId: "freepi",
    endpoint: FREEPI_ENDPOINTS.chat,
    ctx: FREEPI_FLASH.contextLimit,
    out: FREEPI_FLASH.outputLimit,
    vision: FREEPI_FLASH.modalities.input.includes("image"),
    reasoning: FREEPI_FLASH.reasoning,
    toolCall: FREEPI_FLASH.toolCall,
    free: true,
  }),
];
