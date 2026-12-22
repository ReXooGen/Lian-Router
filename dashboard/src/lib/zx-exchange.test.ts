import { expect, test } from "bun:test";
import { zxPublicAiExchange } from "./zx-exchange";

test("enables points exchange only for a live eligible public AI offer", () => {
  const state = { available: 12, level: 2, offers: [{ id: "public-ai", rate: 10, enabled: true, minimumLevel: 1 }] };
  expect(zxPublicAiExchange(state)).toEqual({ available: 12, rate: 10, canExchange: true, reason: null });
  expect(zxPublicAiExchange({ ...state, available: 0 })).toEqual({ available: 0, rate: 10, canExchange: false, reason: "no_points" });
  expect(zxPublicAiExchange({ ...state, level: 0 })).toEqual({ available: 12, rate: 10, canExchange: false, reason: "level_too_low" });
});

test("does not offer exchange when the public AI offer is missing or disabled", () => {
  expect(zxPublicAiExchange({ available: 4, level: 1, offers: [] })).toEqual({ available: 4, rate: null, canExchange: false, reason: "exchange_unavailable" });
  expect(zxPublicAiExchange({ available: 4, level: 1, offers: [{ id: "public-ai", rate: 10, enabled: false, minimumLevel: 1 }] }).reason).toBe("exchange_unavailable");
});
