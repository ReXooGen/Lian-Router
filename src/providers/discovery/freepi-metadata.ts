import type { ModelsDevModelMetadata } from "./models-dev-catalog";

/** Freepi's exact serving, not a bare-id default for other providers or variants.
 * https://freepi.ai/models/deepseek-v4.1-flash.md */
export const FREEPI_FLASH = {
  id: "deepseek-v4.1-flash",
  contextLimit: 1_048_576,
  outputLimit: 393_216,
  modalities: { input: ["text", "image"], output: ["text"] },
  reasoning: true,
  toolCall: true,
  webSearch: false,
  cost: { input: 0, output: 0, pricing_model: "pay-per-use" },
} as const satisfies ModelsDevModelMetadata & { readonly webSearch: boolean };
