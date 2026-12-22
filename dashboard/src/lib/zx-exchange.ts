export interface ZxExchangeOfferState {
  readonly id: string;
  readonly rate: number;
  readonly enabled: boolean;
  readonly minimumLevel: number;
}

export interface ZxExchangeState {
  readonly available: number;
  readonly level: number;
  readonly offers: readonly ZxExchangeOfferState[];
}

export interface ZxPublicAiExchange {
  readonly available: number;
  readonly rate: number | null;
  readonly canExchange: boolean;
  readonly reason: "exchange_unavailable" | "no_points" | "level_too_low" | null;
}

export function zxPublicAiExchange(state: ZxExchangeState): ZxPublicAiExchange {
  const offer = state.offers.find((item) => item.id === "public-ai" && item.enabled);
  if (!offer) return { available: state.available, rate: null, canExchange: false, reason: "exchange_unavailable" };
  if (state.level < offer.minimumLevel) return { available: state.available, rate: offer.rate, canExchange: false, reason: "level_too_low" };
  if (state.available < 1) return { available: state.available, rate: offer.rate, canExchange: false, reason: "no_points" };
  return { available: state.available, rate: offer.rate, canExchange: true, reason: null };
}
