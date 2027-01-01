import { describe, expect, test } from "bun:test";
import { parseWorkBuddyConfigModels } from "../../../../src/providers/integrations/buddy/workbuddy-model-meta";

describe("parseWorkBuddyConfigModels", () => {
  test("extracts limits, flags and credit rates and skips media-only rows", () => {
    const metas = parseWorkBuddyConfigModels({
      models: [
        { id: "glm-5.4", name: "GLM-5.4", credits: "x0.69", maxInputTokens: 1000000, maxOutputTokens: 32768, supportsImages: true, supportsToolCall: true, supportsReasoning: true },
        { id: "glm-5.3-flash", name: "GLM-5.3-Flash", credits: "x0.00", maxInputTokens: 1000000, maxOutputTokens: 131072, supportsImages: true, supportsToolCall: true, reasoning: { defaultEffort: "high" } },
        { id: "kling-video-v3", name: "Kling-Video-V3", videoGeneration: true },
      ],
    });
    expect(metas.length).toBe(2);
    expect(metas[0]).toMatchObject({ modelId: "glm-5.4", contextLimit: 1000000, outputLimit: 32768, vision: true, toolCall: true, reasoning: true, isFreeRate: false });
    expect(metas[1]).toMatchObject({ modelId: "glm-5.3-flash", isFreeRate: true, creditsLabel: "x0.00" });
    expect(metas[1]?.reasoning).toBe(true);
  });
});
