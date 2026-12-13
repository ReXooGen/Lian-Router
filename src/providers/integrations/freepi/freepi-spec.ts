/** Freepi's inference origin serves OpenAI Chat, Responses and Anthropic Messages. */
import type { ApiKeyProviderSpec } from "../configured-provider";
import { FREEPI_ENDPOINTS, FREEPI_INFERENCE_ORIGIN } from "./freepi-onboarding-config";

export const FREEPI_SPEC: ApiKeyProviderSpec = {
  provider_id: "freepi",
  base_url: FREEPI_INFERENCE_ORIGIN,
  endpoint_paths_by_wire_family: FREEPI_ENDPOINTS,
  supported_wire_families: ["chat", "responses", "messages"],
  streaming_usage_mode: "include_usage",
  prePayload(payload, _request, candidate) {
    // Only Chat Completions needs the shared adapter's include_usage option.
    if (candidate.wire_family !== "chat") delete payload.stream_options;
  },
};
