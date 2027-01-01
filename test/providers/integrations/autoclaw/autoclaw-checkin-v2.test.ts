import { describe, expect, test } from "bun:test";
import { claimAutoClawCheckin } from "../../../../src/providers/integrations/autoclaw/autoclaw-credits";

const CARD_URL = "https://autoglm-api.autoglm.ai/asset-operation/api/v2/checkin/card";
const CLAIM_URL = "https://autoglm-api.autoglm.ai/asset-operation/api/v2/checkin/claim";

function makeFetcher(cardData: Record<string, unknown>, claimData?: Record<string, unknown>) {
  const calls: Array<{ url: string; method: string }> = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, method: init?.method ?? "GET" });
    if (u === CARD_URL) {
      return new Response(JSON.stringify({ code: 0, msg: "success", data: cardData }), { status: 200 });
    }
    if (u === CLAIM_URL) {
      return new Response(JSON.stringify({ code: 0, msg: "success", data: claimData }), { status: 200 });
    }
    return new Response("404 page not found", { status: 404 });
  }) as typeof fetch;
  return { fetcher, calls };
}

describe("claimAutoClawCheckin (wallet check-in card v2)", () => {
  test("claims +300 points when card is unclaimed", async () => {
    const { fetcher, calls } = makeFetcher(
      { card_visible: true, claim_status: "unclaimed", claimed_amount: 0 },
      { result: "success", claim_status: "claimed", claimed_amount: 300 },
    );
    const result = await claimAutoClawCheckin("Bearer Bearer test-token", fetcher);
    expect(result.state).toBe("claimed");
    expect(result.credit).toBe(300);
    expect(calls.map((c) => c.url)).toEqual([CARD_URL, CLAIM_URL]);
  });

  test("returns already_claimed without posting when card is already claimed", async () => {
    const { fetcher, calls } = makeFetcher({ card_visible: true, claim_status: "claimed", claimed_amount: 300 });
    const result = await claimAutoClawCheckin("test-token", fetcher);
    expect(result.state).toBe("already_claimed");
    expect(result.credit).toBe(0);
    expect(calls.map((c) => c.url)).toEqual([CARD_URL]);
  });

  test("surfaces business errors with their message instead of 'no task result'", async () => {
    const fetcher = (async () => new Response(JSON.stringify({ code: 410000, msg: "Invalid access token" }), { status: 200 })) as unknown as typeof fetch;
    const result = await claimAutoClawCheckin("test-token", fetcher);
    expect(result.state).toBe("error");
    expect(result.error).toBeTruthy();
    expect(result.error).not.toContain("no task result");
  });
});
