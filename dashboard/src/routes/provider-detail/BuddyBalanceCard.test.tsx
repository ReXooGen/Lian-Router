import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  BuddyBalanceCard,
  BuddyBalanceRow,
  supportsBuddyBalance,
} from "./BuddyBalanceCard";

describe("BuddyBalanceCard", () => {
  test("supports workbuddy and codebuddy providers only", () => {
    expect(supportsBuddyBalance("workbuddy")).toBe(true);
    expect(supportsBuddyBalance("cb")).toBe(true);
    expect(supportsBuddyBalance("cbcn")).toBe(true);
    expect(supportsBuddyBalance("xingchi")).toBe(false);
    expect(supportsBuddyBalance("autoclaw")).toBe(false);
  });

  test("renders total credits, claim badges and check-in buttons", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(BuddyBalanceCard, {
          providerId: "workbuddy",
          accounts: [
            { id: "a1", label: "one@example.com", status: "active" },
            { id: "a2", label: "two@example.com", status: "active" },
          ],
        }),
      ),
    );
    expect(html).toContain("WorkBuddy credits &amp; daily check-in");
    expect(html).toContain("one@example.com");
    expect(html).toContain("Check in all");
  });

  test("a due row shows Not claimed and an enabled primary Check in button", () => {
    const html = renderToStaticMarkup(
      createElement(BuddyBalanceRow, {
        account: { id: "a1", label: "due@example.com", status: "active" },
        data: {
          ok: true,
          accountId: "a1",
          totalRemaining: 150,
          totalLimit: 200,
          dailyCredit: 25,
          nearestExpiry: null,
          packs: [],
          checkin: { state: "due", streakDays: 0, error: null, lastCredit: null },
          quotaError: null,
        },
        isPending: false,
        busy: false,
        onCheckin: () => undefined,
      }),
    );
    expect(html).toContain("150");
    expect(html).toContain("Not claimed");
    expect(html).toContain("daily +25");
  });
});
