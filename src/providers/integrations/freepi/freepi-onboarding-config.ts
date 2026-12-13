import { FREEPI_FLASH } from "../../discovery/freepi-metadata";
import { providerBaseUrl } from "../../provider-metadata";

/**
 * Freepi registration constants.
 *
 * Every account this gateway creates is attributed to the operator's own
 * referral code, because the referral is what pays for the daily allowance:
 * a friend who signs up through `?ref=` gives both sides +5,000 credits/day for
 * thirty days on top of the base 4,000. Registering without the code produces
 * a working account that is worth less, so the code travels with the link
 * rather than being something the operator has to remember to append.
 */
export const FREEPI_SIGN_IN_URL = "https://freepi.ai/sign-in";
export const FREEPI_SIGN_UP_URL = "https://freepi.ai/?ref=6vmehfcm";
export const FREEPI_REFERRAL_CODE = "6vmehfcm";
export const FREEPI_DASHBOARD_URL = "https://freepi.ai/dashboard/api";
export const FREEPI_USAGE_URL = "https://freepi.ai/dashboard/usage";
export const FREEPI_MODELS_URL = "https://freepi.ai/models";
export const FREEPI_SITE_ORIGIN = "https://freepi.ai";

/** Inference origin. Both wires are served from here. */
export const FREEPI_INFERENCE_ORIGIN = providerBaseUrl("freepi");

/** Paths are relative to the bare origin, for both dispatch and probes. */
export const FREEPI_ENDPOINTS = {
  chat: "/v1/chat/completions",
  responses: "/v1/responses",
  messages: "/v1/messages",
} as const;

/** First-run fallback only. The account's /v1/models roster controls sync. */
export const FREEPI_SERVED_MODEL_ID = FREEPI_FLASH.id;
