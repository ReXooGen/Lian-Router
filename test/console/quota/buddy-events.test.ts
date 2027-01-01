import { describe, expect, test } from "bun:test";
import {
  buildDailyCreditEvent,
  buildInviteEvent,
  buildStreakEvent,
  catalogModelIdsForPromo,
  parseModelPromotions,
} from "../../../src/console/quota/buddy-events";

const NOW = new Date("2027-01-01T12:00:00Z");

const PROMOS = {
  modelPromotions: [
    {
      id: "ds-free",
      enabled: true,
      badge: { labelEn: "Free now" },
      modelIds: ["deepseek-v4.1-flash"],
      schedule: { validFrom: "2026-12-31T00:00:00+08:00", validUntil: "2027-01-15T00:00:00+08:00" },
      matchers: [{ date_range: { start: "2026-12-31", end: "2027-01-14" } }],
    },
    {
      id: "hy4-free",
      enabled: true,
      badge: { labelEn: "Free now" },
      modelIds: ["hy4flash-free", "hy4.1-flash"],
      schedule: { validFrom: "2026-11-16T00:00:00+08:00", validUntil: "2027-02-01T00:00:00+08:00" },
      matchers: [{ date_range: { start: "2026-11-16", end: "2027-01-31" } }],
    },
    {
      id: "expired",
      enabled: true,
      badge: { labelEn: "Free now" },
      modelIds: ["glm-old"],
      schedule: { validFrom: "2026-10-01T00:00:00+08:00", validUntil: "2026-10-31T00:00:00+08:00" },
    },
  ],
};

describe("buddy-events parsers", () => {
  test("parses active model promotions and maps catalog aliases", () => {
    const promos = parseModelPromotions(PROMOS, NOW);
    expect(promos.length).toBe(2);
    const hy4 = promos.find((p) => p.modelIds.includes("hy4-flash"));
    expect(hy4?.endsAt).toBe("2027-01-31");
    expect(hy4?.label).toBe("Free now");
    expect(promos.some((p) => p.modelIds.includes("glm-old"))).toBe(false);
    expect(catalogModelIdsForPromo(["hy4.1-flash"])).toContain("hy4-flash");
  });

  test("builds daily credit event with milestones", () => {
    const ev = buildDailyCreditEvent({
      active: true,
      today_checked_in: true,
      daily_credit: 25,
      cumulative_days: 1,
      end_time: "2027-01-31 23:59:59",
      milestones: [
        { days: 3, credit: 50, claimed: false },
        { days: 14, credit: 100, claimed: false },
      ],
    });
    expect(ev).not.toBeNull();
    expect(ev?.claimable).toBe(false);
    expect(ev?.badgeLabel).toBe("25 credits/day");
    expect(ev?.summary).toContain("25/day");
    expect(ev?.summary).toContain("+50 @ 3d");
    expect(ev?.endsAt).toBe("2027-01-31");
  });

  test("builds streak and invite events", () => {
    const streak = buildStreakEvent({
      streak: { days: 1, next_tier: "7d", next_tier_remaining: 6 },
      redemption_status: {
        tier_7d_status: "locked",
        tiers: [{ tier: "7d", credit: 0, energy: 2 }, { tier: "14d", credit: 50, energy: 3 }],
      },
    });
    expect(streak?.summary).toContain("14d");
    const invite = buildInviteEvent({ welcome_credits: 350, inviter_reward_credits: 100, invite_count: 0, max_invite_count: 15 });
    expect(invite?.badgeLabel).toBe("350cr welcome");
  });
});
