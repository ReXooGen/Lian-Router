import { FREEPI_FLASH } from "../../discovery/freepi-metadata";
import { providerBaseUrl } from "../../provider-metadata";

export const FREEPI_MODELS_URL = "https://freepi.ai/models";

export const FREEPI_INFERENCE_ORIGIN = providerBaseUrl("freepi");

/** Paths are relative to the bare origin, for both dispatch and probes. */
export const FREEPI_ENDPOINTS = {
  chat: "/v1/chat/completions",
  responses: "/v1/responses",
  messages: "/v1/messages",
} as const;

/** First-run fallback only. The account's /v1/models roster controls sync. */
export const FREEPI_SERVED_MODEL_ID = FREEPI_FLASH.id;
