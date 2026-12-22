import { describe, expect, test } from "bun:test";
import { formatZxBalance, formatZxCountdown } from "./ZxBalanceCard";

describe("12ZX API key expiry countdown", () => {
  test("formats quota and its 500,000-per-unit USD value clearly", () => {
    expect(formatZxBalance(293_144_506, 500_000)).toEqual({ quota: "293,144,506 quota", usd: "$586.29" });
  });

  test("formats active keys down to seconds and clamps expired keys", () => {
    const now = 1_800_000_000_000;
    expect(formatZxCountdown(1_800_003_661, now)).toBe("1h 1m 1s");
    expect(formatZxCountdown(1_799_999_999, now)).toBe("Expired");
    expect(formatZxCountdown(null, now)).toBe("No expiry");
  });
});
