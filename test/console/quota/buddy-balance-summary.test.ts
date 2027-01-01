import { describe, expect, test } from "bun:test";
import { summarizeBuddyQuota } from "../../../src/console/quota/buddy-balance-summary";

describe("summarizeBuddyQuota", () => {
  test("sums exact remaining credits from limit and used", () => {
    const s = summarizeBuddyQuota([
      { kind: "quota:monthly", label: "Monthly", usedPercent: 0, remainingPercent: 100, used: 0, limit: 100, recurring: true, resetsAt: "2027-01-31T15:59:59.000Z" },
      { kind: "bonus:1", label: "Bonus Pack 1", usedPercent: 57.46, remainingPercent: 42.54, used: 17.24, limit: 30, recurring: false, resetsAt: "2027-01-01T18:04:52.000Z" },
      { kind: "bonus:2", label: "Bonus Pack 2", usedPercent: 0, remainingPercent: 100, used: 0, limit: 30, recurring: false, resetsAt: "2027-01-02T18:38:49.000Z" },
    ]);
    expect(s.totalRemaining).toBe(142.76);
    expect(s.totalLimit).toBe(160);
    expect(s.packs.length).toBe(3);
    expect(s.packs[1]?.remaining).toBe(12.76);
    expect(s.nearestExpiry).toBe("2027-01-01T18:04:52.000Z");
  });

  test("never over-reports a negative remaining and skips windows with missing numbers", () => {
    const s = summarizeBuddyQuota([
      { kind: "bonus:1", label: "Overdrawn", usedPercent: 100, remainingPercent: 0, used: 40, limit: 30, recurring: false, resetsAt: null },
      { kind: "bonus:2", label: "Unknown", usedPercent: null, remainingPercent: null, used: null, limit: 50, recurring: false, resetsAt: "2027-01-01T00:00:00Z" },
    ]);
    expect(s.totalRemaining).toBe(0);
    expect(s.packs.length).toBe(1);
    expect(s.nearestExpiry).toBeNull();
  });
});
