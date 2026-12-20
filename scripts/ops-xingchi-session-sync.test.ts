import { describe, expect, test } from "bun:test";
import { MIN_REMAINING_MS, planSync, type FileAccount } from "./ops-xingchi-session-sync";

const NOW = Date.parse("2026-12-15T13:00:00.000Z");

const at = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString();

const account = (overrides: Partial<FileAccount> = {}): FileAccount => ({
  email: "a@example.test",
  access_token: "access-1",
  refresh_token: "refresh-1",
  access_expires_at: at(86_400_000),
  ...overrides,
});

describe("planSync", () => {
  test("copies a session that still has life", () => {
    const plan = planSync([account()], NOW);
    expect(plan.candidates).toEqual([
      { email: "a@example.test", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: at(86_400_000) },
    ]);
    expect(plan.skipped).toEqual([]);
  });

  test("skips a token that expired long ago", () => {
    // The eight rows that read as banned: the file held sessions whose access
    // token had died days earlier, and copying them over live rows would have
    // replaced refreshable sessions with unusable ones.
    const plan = planSync([account({ access_expires_at: at(-86_400_000 * 10) })], NOW);
    expect(plan.candidates).toEqual([]);
    expect(plan.skipped).toEqual([{ email: "a@example.test", reason: "expired" }]);
  });

  test("skips a token inside the remaining-validity margin", () => {
    const plan = planSync([account({ access_expires_at: at(MIN_REMAINING_MS - 1) })], NOW);
    expect(plan.candidates).toEqual([]);
    expect(plan.skipped[0]?.reason).toBe("expired");
  });

  test("skips an unparseable expiry rather than guessing", () => {
    const plan = planSync([account({ access_expires_at: "not-a-date" })], NOW);
    expect(plan.candidates).toEqual([]);
    expect(plan.skipped[0]?.reason).toBe("expired");
  });

  test("skips a row missing any half of the pair", () => {
    const plan = planSync(
      [
        account({ refresh_token: undefined }),
        account({ email: "b@example.test", access_token: "" }),
      ],
      NOW,
    );
    expect(plan.candidates).toEqual([]);
    expect(plan.skipped.map((skip) => skip.reason)).toEqual(["missing_fields", "missing_fields"]);
  });

  test("keeps the first entry for an address and reports the repeat", () => {
    // The runner appends, so a re-run writes the same address again with a
    // token the earlier rotation may already have retired.
    const plan = planSync(
      [
        account({ access_token: "fresh" }),
        account({ access_token: "stale" }),
      ],
      NOW,
    );
    expect(plan.candidates.map((candidate) => candidate.accessToken)).toEqual(["fresh"]);
    expect(plan.skipped).toEqual([{ email: "a@example.test", reason: "duplicate" }]);
  });

  test("lowercases the address so casing cannot create a second row", () => {
    const plan = planSync([account({ email: "  A@Example.TEST  " })], NOW);
    expect(plan.candidates[0]?.email).toBe("a@example.test");
  });

  test("an empty file plans nothing", () => {
    expect(planSync([], NOW)).toEqual({ candidates: [], skipped: [] });
  });
});
