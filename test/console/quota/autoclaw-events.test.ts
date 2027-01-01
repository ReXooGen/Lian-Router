import { describe, expect, test } from "bun:test";
import { parseAutoClawCardCheckin, parseAutoClawModelConfig } from "../../../src/console/quota/autoclaw-events";

describe("AutoClaw event parsers", () => {
  test("parses check-in card streak window and bonus milestone", () => {
    const parsed = parseAutoClawCardCheckin({
      claim_status: "claimed",
      identity: { payment: "free", stage: "old" },
      day_end_at: Math.floor(Date.now() / 1000) + 3600,
      vip_benefit: { text: "Upgrade to earn 600 points per daily check-in and double streak bonuses" },
      claimed_items: [{ amount: 300, expires_at: Math.floor(Date.now() / 1000) + 7 * 86400 }],
      daily: {
        amount: 300,
        streak: {
          current_streak_days: 1,
          days: [
            { biz_date: "2026-12-30", amount: 300, bonus_amount: 0, status: "missed" },
            { biz_date: "2026-12-31", amount: 300, bonus_amount: 0, status: "missed" },
            { biz_date: "2027-01-01", amount: 300, bonus_amount: 0, status: "checked" },
            { biz_date: "2027-01-02", amount: 300, bonus_amount: 0, status: "upcoming" },
            { biz_date: "2027-01-03", amount: 300, bonus_amount: 500, status: "upcoming" },
          ],
        },
      },
    });
    expect(parsed.dailyAmount).toBe(300);
    expect(parsed.currentStreakDays).toBe(1);
    expect(parsed.totalStreakWindow).toBe(5);
    expect(parsed.nextBonusDay).toBe(5);
    expect(parsed.nextBonusAmount).toBe(500);
    expect(parsed.vipText).toContain("600 points");
    expect(parsed.identityTier).toBe("free");
  });

  test("parses model-config discount badges, usage tiers and context options", () => {
    const models = parseAutoClawModelConfig({
      models: [
        {
          id: "zai_glm-5.4",
          name: "GLM-5.4",
          creditConsumptionLevel: "High",
          creditCostFactor: 2.25,
          contextWindow: 1048576,
          metadata: {
            pricingPromotion: { badge: "50% Off", enabled: true },
            contextLength: { options: [{ tokens: 300000 }, { tokens: 600000 }, { tokens: 1048576 }] },
          },
        },
        {
          id: "zai_glm-5.3-flash",
          name: "GLM-5.3-Flash",
          creditConsumptionLevel: "Low",
          creditCostFactor: 0.5,
          contextWindow: 1048576,
          metadata: {},
        },
      ],
    });
    expect(models.length).toBe(2);
    expect(models[0]).toMatchObject({
      id: "zai_glm-5.4",
      routerModelId: "glm-5.4",
      usageTier: "High",
      promoBadge: "50% Off",
      contextOptions: [300000, 600000, 1048576],
    });
    expect(models[1]).toMatchObject({ usageTier: "Low", promoBadge: null });
  });
});
