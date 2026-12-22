import type {
  ProviderDispatchTarget,
  ProviderId,
  ProviderAdapter,
  ProviderDispatchContext,
} from "../provider-registry";
import type { CanonicalRequest, WireFamily } from "../../transport/canonical-model";
import { GatewayError } from "../../transport/gateway-error";
import { OpenAICompatibleAdapter, withBearerAuthentication } from "../compatible-adapter";
import { providerBaseUrl } from "../provider-metadata";

export function ensurePayloadModel(
  payload: Record<string, unknown>,
  candidate: ProviderDispatchTarget,
  providerName: string,
): string {
  const value = payload["model"];
  const model = typeof value === "string" && value.trim() ? value.trim() : candidate.model_id.trim();
  if (!model) throw new GatewayError("invalid_request", 400, `${providerName} model is required`);
  payload["model"] = model;
  return model;
}
/**
 * Declarative description of one bearer-authenticated OpenAI-compatible provider.
 *
 * A spec carries data only: identity, wire contract, endpoint paths, and the
 * per-provider hooks the shared factory already supports. `base_url` is
 * resolved from `BUNDLED_PROVIDER_METADATA` via `providerBaseUrl(provider_id)` so a
 * provider's upstream origin has exactly one declaration.
 */
export interface ApiKeyProviderSpec {
  readonly provider_id: ProviderId;
  /**
   * Upstream origin. Defaults to `providerBaseUrl(provider_id)` so a provider's
   * base URL has exactly one declaration; only adapters whose origin differs
   * from the bundled metadata (Cline, Grok Build, …) set it explicitly.
   */
  readonly base_url?: string;
  /** Endpoint path per wire family; families absent here fall back to `BUILTIN_DEFAULT_ENDPOINTS`. */
  readonly endpoint_paths_by_wire_family?: Partial<Record<WireFamily, string>>;
  /** Wire families this adapter serves; anything else rejects with `capability_unsupported`. */
  readonly supported_wire_families?: readonly WireFamily[];
  /** Static headers applied to every dispatch, before `buildExtraHeaders`. */
  readonly extra_headers?: Readonly<Record<string, string>>;
  /** Per-dispatch header hook for providers needing fresh values (correlation IDs, credential-derived auth). */
  readonly buildExtraHeaders?: (
    context: ProviderDispatchContext,
    request?: CanonicalRequest,
    candidate?: ProviderDispatchTarget,
  ) => Record<string, string> | Promise<Record<string, string>>;
  /** `"never"` withholds `Authorization` for genuinely public endpoints (OpenCode Free). */
  readonly credential_forwarding?: "account" | "never";
  /**
   * Declares that upstream never receives a caller identity, so a 429 is keyed
   * on the source address. Only for endpoints that accept no credential at all
   * — not a restatement of `credential_forwarding`, which also covers providers
   * that stamp their own credential header.
   */
  readonly presentsCredential?: boolean;
  /**
   * Opts this provider into the gateway identity (`LianRouter/<version>` as
   * the upstream `user-agent`). Explicit only: providers with their own
   * first-party identity (Codex, Claude Code) and unprovisioned BYOK rows
   * never get it.
   */
  readonly gatewayUserAgent?: boolean;
  /** `false` drops OpenAI prompt-cache controls from the payload (OpenCode). */
  readonly promptCache?: boolean;
  /**
   * Forces the upstream leg to stream even when the client asked for a
   * buffered response. 12ZX answers some non-stream bodies with a flaky 400
   * `request_rejected`; the gateway re-aggregates the SSE stream into the
   * client's requested shape.
   */
  readonly force_stream?: boolean;
  /**
   * Whether streamed calls ask the upstream for a usage frame.
   *
   * The shared factory injects an OpenAI-shaped `stream_options` unless this is
   * `"none"`. A non-OpenAI wire (Anthropic Messages) must opt out: the field is
   * meaningless there and an upstream that inspects the body rejects it.
   */
  readonly streaming_usage_mode?: "include_usage" | "none";
  /** Canonical request hook, applied before wire translation. Use for
   * provider-side request contracts (e.g. OpenCode Free's agent tool
   * fingerprint) so every wire codec serializes the same canonical input.
   * Raw post-serialization fixes belong in `prePayload`, not here. */
  readonly prepareRequest?: (request: CanonicalRequest) => CanonicalRequest;
  /** Final payload mutation, after canonical translation. */
  readonly prePayload?: (
    payload: Record<string, unknown>,
    request: CanonicalRequest,
    candidate: ProviderDispatchTarget,
  ) => void;
  /**
   * Observer for one failed dispatch, before the error propagates. A provider
   * whose upstream identity is a handle it mints per client drops a spent
   * handle here so the retry presents a fresh one.
   */
  readonly onUpstreamFailure?: (
    error: unknown,
    context: ProviderDispatchContext,
  ) => void | Promise<unknown>;
}

/** Builds the adapter for one spec; `fetchImpl` is the transport seam. */
export function createApiKeyAdapter(
  spec: ApiKeyProviderSpec,
  fetchImpl?: typeof fetch,
): ProviderAdapter {
  return new OpenAICompatibleAdapter(
    withBearerAuthentication({
      provider_id: spec.provider_id,
      base_url: spec.base_url ?? providerBaseUrl(spec.provider_id),
      endpoint_paths_by_wire_family: spec.endpoint_paths_by_wire_family ?? {},
      supported_wire_families: spec.supported_wire_families ?? ["chat"],
      ...(spec.extra_headers ? { extra_headers: spec.extra_headers } : {}),
      ...(spec.buildExtraHeaders ? { buildExtraHeaders: spec.buildExtraHeaders } : {}),
      ...(spec.credential_forwarding ? { credential_forwarding: spec.credential_forwarding } : {}),
      ...(spec.presentsCredential === undefined
        ? {}
        : { presents_credential: spec.presentsCredential }),
      ...(spec.promptCache === false ? { supports_prompt_caching: false } : {}),
      ...(spec.force_stream === true ? { force_stream: true } : {}),
      ...(spec.streaming_usage_mode === undefined
        ? {}
        : { streaming_usage_mode: spec.streaming_usage_mode }),
      ...(spec.prepareRequest ? { prepareRequest: spec.prepareRequest } : {}),
      ...(spec.prePayload ? { prePayload: spec.prePayload } : {}),
      ...(spec.onUpstreamFailure ? { onUpstreamFailure: spec.onUpstreamFailure } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(spec.gatewayUserAgent === true ? { gateway_user_agent: true } : {}),
    }),
  );
}

