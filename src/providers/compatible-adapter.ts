import { GatewayError } from "../transport/gateway-error";
import type { CanonicalEvent, CanonicalRequest, WireFamily } from "../transport/canonical-model";
import { throwIfHtmlResponse, mapUpstreamHttpError, extractUpstreamMessage, extractHtmlTitle, upstreamProviderCode } from "../transport/failure-policy";
import type {
  ProviderAdapter,
  ProviderDispatchTarget,
  ProviderId,
  ProviderDispatchContext,
} from "./provider-registry";
import { LIANROUTER_PROBE_MARKER } from "./provider-registry";
import { createUpstreamDeadlineLifecycle, abortFailure } from "./operations/upstream-deadline";
import { encodeWireRequest, decodeWireResponse, decodeWireStream } from "../protocol/registry";
import { postUpstreamJson } from "../protocol/transport/openai";
import { bodyIsSse, stripTrailingSseTerminator } from "../protocol/transport/framing";
import { GATEWAY_USER_AGENT } from "./operations/gateway-user-agent";
import {
  BUILTIN_DEFAULT_ENDPOINTS,
  filterProviderCustomHeaders,
  joinUrl,
  normalizeBearerToken,
  type AuthHeaderShape,
} from "../protocol/primitives";
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false });

/** Shared template-method lifecycle for HTTP-backed provider adapters. */
export abstract class BaseProviderAdapter implements ProviderAdapter {
  abstract readonly provider_id: ProviderId;
  protected abstract get supportedFamilies(): readonly WireFamily[];

  async *dispatch(
    request: CanonicalRequest,
    target: ProviderDispatchTarget,
    context: ProviderDispatchContext,
  ): AsyncIterable<CanonicalEvent> {
    if (request.model.includes("?")) {
      throw new GatewayError("invalid_request", 400, "model must not contain query string");
    }
    if (this.supportedFamilies.length > 0 && !this.supportedFamilies.includes(target.wire_family)) {
      throw new GatewayError(
        "capability_unsupported",
        400,
        `${this.provider_id} supports only wire family "${this.supportedFamilies.join(", ")}", got "${target.wire_family}"`,
        { provider: this.provider_id, wire_family: target.wire_family },
      );
    }

    const headers = await this.prepareHeaders(context, request, target);
    const payload = await this.preparePayload(request, target);
    const lifecycle = createUpstreamDeadlineLifecycle(context);
    const transportContext: ProviderDispatchContext = { ...context, abort_signal: lifecycle.signal };
    try {
      const response = await this.executeTransport(headers, payload, transportContext, request, target);
      // The HTTP headers establish the upstream stream. The original
      // pre-stream deadline must not kill a healthy long response body; the
      // outer request watchdog now owns inter-event stall detection.
      lifecycle.release();
      yield* this.transformStream(response, request, target, transportContext);
    } catch (error: unknown) {
      // A slow upstream and a client disconnect are both aborts; only the
      // latter is a cancellation. `abortFailure` reads the signal's reason so
      // the deadline surfaces as `deadline_exceeded`, not "cancelled".
      const failure = abortFailure(lifecycle.signal, error);
      if (failure) throw failure;
      // A hook may free a spent upstream handle before answering, and may hand
      // back the error the attempt loop should see instead of the original.
      const replacement = await this.onUpstreamFailure(error, transportContext);
      throw replacement ?? error;
    } finally {
      lifecycle.release();
    }
  }

  /**
   * Observer for one failed attempt, run before the error propagates.
   *
   * A provider whose per-request identity is a handle it mints itself has to
   * learn when upstream says that handle is spent; the failure surfaces here,
   * where the same `context` that built the headers is still in hand, so the
   * next attempt can present a different one. Default: nothing to do.
   */
  protected onUpstreamFailure(
    _error: unknown,
    _context: ProviderDispatchContext,
  ): unknown | Promise<unknown> {
    return undefined;
  }

  protected abstract prepareHeaders(
    context: ProviderDispatchContext,
    request: CanonicalRequest,
    target: ProviderDispatchTarget,
  ): Promise<Record<string, string>>;
  protected abstract preparePayload(
    request: CanonicalRequest,
    target: ProviderDispatchTarget,
  ): Promise<unknown>;
  protected abstract executeTransport(
    headers: Record<string, string>,
    payload: unknown,
    context: ProviderDispatchContext,
    request?: CanonicalRequest,
    target?: ProviderDispatchTarget,
  ): Promise<Response>;
  protected abstract transformStream(
    response: Response,
    request: CanonicalRequest,
    target: ProviderDispatchTarget,
    context: ProviderDispatchContext,
  ): AsyncIterable<CanonicalEvent>;
}

export interface OpenAICompatibleAdapterConfig {
  readonly provider_id: ProviderId;
  readonly base_url: string;
  readonly authentication_header_shape: AuthHeaderShape;
  readonly endpoint_paths_by_wire_family?: Partial<Record<WireFamily, string>>;
  readonly extra_headers?: Readonly<Record<string, string>>;
  readonly extra_query_params?: Readonly<Record<string, string>>;
  readonly streaming_usage_mode?: "include_usage" | "none";
  readonly structured_output?: { readonly mode: "json_object" | "json_schema"; readonly enabled: boolean; readonly schema?: Record<string, unknown> };
  /** Whether this provider accepts OpenAI prompt cache controls on its wire. */
  readonly supports_prompt_caching?: boolean;
  /** Declared wire families this adapter serves; others reject with `capability_unsupported`. Required — adapters must declare their wire contract explicitly. */
  readonly supported_wire_families: readonly WireFamily[];
  /** Final payload mutation hook — runs after canonical translation, before serialization. Lets a provider promote extension-namespaced `generation_controls` fields (e.g. Cerebras `extra_body`) without a fetch-wrapping hack. */
  /**
   * Per-dispatch dynamic header hook, applied after `extra_headers` (so it
   * can layer on top of static config). Unlike `extra_headers`, this runs
   * once per request — for providers that need fresh per-request values
   * (e.g. OpenCode's `x-opencode-session`/`x-opencode-request` correlation
   * IDs) rather than a fixed header set.
   */
  readonly buildExtraHeaders?: (
    context: ProviderDispatchContext,
    request?: CanonicalRequest,
    candidate?: ProviderDispatchTarget,
  ) => Record<string, string> | Promise<Record<string, string>>;
  /**
   * Called with each failed attempt before the error propagates, for providers
   * whose upstream identity is a handle they mint per client: a spent handle
   * has to be dropped here so the retry presents a fresh one.
   */
  readonly onUpstreamFailure?: (
    error: unknown,
    context: ProviderDispatchContext,
  ) => void | Promise<unknown>;
  /**
   * "account" (default) forwards whatever `credential_kind` the dispatched
   * account declares. "never" unconditionally withholds `Authorization`
   * regardless of account configuration — for providers with a genuinely
   * public/unauthenticated endpoint (e.g. OpenCode Free) where sending a
   * stray key would be actively wrong, not merely unnecessary. Console
   * account creation still allows any `credentialKind` for these providers;
   * this is the enforcement boundary, not account-creation validation.
   */
  readonly credential_forwarding?: "account" | "never";
  /**
   * Declares that this provider's upstream cannot key an allowance on a
   * credential, so a 429 is keyed on the source address. Required for a public
   * endpoint served through a BYOK row: the row's id is not a bundled id, so
   * the catalog cannot recognize it, and the request's own credential is the
   * only remaining evidence. Absent ⇒ inferred from the id table.
   */
  readonly presents_credential?: boolean;
  /**
   * Stamps `user-agent: LianRouter/<version>` on every dispatch. Explicit
   * opt-in per provider spec — never a default — so first-party cloaking
   * (Codex, Claude Code) is untouched.
   */
  readonly gateway_user_agent?: boolean;
  /** Forces the upstream leg to stream regardless of the client's request flag. */
  readonly force_stream?: boolean;
  /** Canonical request hook, applied before wire translation. Narrower than
   * `prePayload`: the returned request is what every wire codec serializes. */
  readonly prepareRequest?: (request: CanonicalRequest) => CanonicalRequest;
  readonly prePayload?: (
    payload: Record<string, unknown>,
    request: CanonicalRequest,
    candidate: ProviderDispatchTarget,
  ) => void;
  /** Transport injection for tests; defaults to global fetch. */
  readonly fetch?: typeof fetch;
}

export function withBearerAuthentication(
  decl: Omit<OpenAICompatibleAdapterConfig, "authentication_header_shape" | "fetch"> & {
    fetchImpl?: typeof fetch;
  },
): OpenAICompatibleAdapterConfig {
  const { fetchImpl, ...rest } = decl;
  return {
    ...rest,
    authentication_header_shape: "authorization_bearer",
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  };
}

function resolveEndpoint(
  wireFamily: WireFamily,
  overrides?: Partial<Record<WireFamily, string>>,
): string {
  return overrides?.[wireFamily] ?? BUILTIN_DEFAULT_ENDPOINTS[wireFamily] ?? "/v1/chat/completions";
}

/**
 * Builds the credential header for one wire family's auth shape. Exported so
 * the BYOK ad-hoc connection test stamps the exact same header the adapter
 * will send at dispatch time, instead of a hand-rolled copy that can drift.
 */
export function authHeaders(
  shape: AuthHeaderShape,
  secret: Uint8Array | undefined,
  credentialKind: string,
): Record<string, string> {
  if (credentialKind === "none" || !secret || secret.length === 0) return {};
  const token = normalizeBearerToken(TEXT_DECODER.decode(secret));
  if (token.length === 0) return {};
  if (shape === "x_api_key") {
    return { "x-api-key": token };
  }
  return { authorization: `Bearer ${token}` };
}

/**
 * Concrete provider adapter implementation for the OpenAI-compatible family,
 * extending BaseProviderAdapter and implementing both /chat/completions and /v1/responses.
 */
export class OpenAICompatibleAdapter extends BaseProviderAdapter {
  readonly provider_id: ProviderId;
  private readonly config: OpenAICompatibleAdapterConfig;

  constructor(config: OpenAICompatibleAdapterConfig) {
    super();
    this.config = config;
    this.provider_id = config.provider_id;
  }

  protected get supportedFamilies(): readonly WireFamily[] {
    return this.config.supported_wire_families;
  }

  private usesAstraResponses(target: ProviderDispatchTarget): boolean {
    return this.provider_id === "xingchi" && target.provider_id === "xingchi" &&
      (target.model_id === "gpt-6-astra" || target.model_id === "gpt-6.3-astra") &&
      (target.wire_family === "chat" || target.wire_family === "responses") &&
      this.supportedFamilies.includes("responses");
  }

  override dispatch(
    request: CanonicalRequest,
    target: ProviderDispatchTarget,
    context: ProviderDispatchContext,
  ): AsyncIterable<CanonicalEvent> {
    if (this.usesAstraResponses(target) && this.supportedFamilies.includes(target.wire_family)) {
      // Only the upstream leg streams. The proxy still encodes the caller's
      // original surface and stream mode from the resulting canonical events.
      const path = resolveEndpoint("responses", this.config.endpoint_paths_by_wire_family);
      if (target.wire_family !== "responses" || target.endpoint_path !== path) {
        target = { ...target, wire_family: "responses", endpoint_path: path };
      }
      if (!request.stream) request = { ...request, stream: true };
    } else if (this.config.force_stream === true && !request.stream) {
      // Operator-declared upstream requirement: stream on the wire, re-aggregate
      // for the client. Only the upstream leg changes.
      request = { ...request, stream: true };
    }
    return super.dispatch(request, target, context);
  }

  protected override async onUpstreamFailure(
    error: unknown,
    context: ProviderDispatchContext,
  ): Promise<unknown> {
    return this.config.onUpstreamFailure?.(error, context);
  }

  protected async prepareHeaders(
    context: ProviderDispatchContext,
    request: CanonicalRequest,
    candidate: ProviderDispatchTarget,
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      // Explicit opt-in only (`gateway_user_agent: true` on the spec): the
      // default Bun/undici agent stays for everyone else, and first-party
      // cloaking paths never pass through here.
      ...(this.config.gateway_user_agent === true ? { "user-agent": GATEWAY_USER_AGENT } : {}),
    };
    Object.assign(
      headers,
      authHeaders(
        this.config.authentication_header_shape,
        context.credential.secret,
        this.config.credential_forwarding === "never" ? "none" : context.credential.credential_kind,
      ),
    );
    if (this.config.extra_headers) Object.assign(headers, this.config.extra_headers);
    if (this.config.buildExtraHeaders) {
      // Await the hook so version-discovery-backed header builders block on
      // resolving the true latest client version instead of racing it and
      // serving the stale pinned fallback on the first dispatch.
      Object.assign(headers, await this.config.buildExtraHeaders(context, request, candidate));
    }
    Object.assign(headers, filterProviderCustomHeaders(context.credential.custom_headers));
    return headers;
  }

  protected async preparePayload(
    request: CanonicalRequest,
    candidate: ProviderDispatchTarget,
  ): Promise<unknown> {
    const wireFamily = candidate.wire_family;
    const effectiveRequest = this.config.prepareRequest?.(request) ?? request;
    const payload = encodeWireRequest(wireFamily, effectiveRequest, {
      supportsPromptCaching: this.config.supports_prompt_caching !== false,
    });
    if (this.usesAstraResponses(candidate)) {
      // Astra reports usage in response.completed. Drop even caller-supplied
      // stream_options forwarded by the Responses codec.
      delete payload["stream_options"];
    } else if (this.config.streaming_usage_mode !== "none" && effectiveRequest.stream) {
      // OpenAI-compatible bridges only report token usage on a stream when the
      // caller asks for it. Without this, a custom provider's streamed
      // requests record input 0 / output 0 because the upstream never sends a
      // usage frame. "none" is the explicit opt-out for bridges that reject
      // the field.
      const existing = payload["stream_options"] as Record<string, unknown> | undefined;
      payload["stream_options"] = { ...(existing ?? {}), include_usage: true };
    }
    // Apply structured_output configuration
    if (this.config.structured_output?.enabled) {
      if (this.config.structured_output.mode === "json_object") {
        payload["response_format"] = { type: "json_object" };
      } else if (this.config.structured_output.mode === "json_schema" && this.config.structured_output.schema) {
        // Only emit strict:true when a real schema was supplied by the caller
        payload["response_format"] = {
          type: "json_schema",
          json_schema: { 
            name: "response", 
            strict: true, 
            schema: this.config.structured_output.schema 
          },
        };
      } else {
        // Default to json_object for generic case without a real schema
        payload["response_format"] = { type: "json_object" };
      }
    }
    this.config.prePayload?.(payload, effectiveRequest, candidate);
    return payload;
  }

  protected async executeTransport(
    headers: Record<string, string>,
    payload: unknown,
    context: ProviderDispatchContext,
    _request?: CanonicalRequest,
    candidate?: ProviderDispatchTarget,
  ): Promise<Response> {
    const wireFamily = candidate?.wire_family ?? "chat";
    const endpointPath =
      candidate?.endpoint_path && candidate.endpoint_path.length > 0
        ? candidate.endpoint_path
        : resolveEndpoint(wireFamily, this.config.endpoint_paths_by_wire_family);
    const baseEndpointUrl = joinUrl(this.config.base_url, endpointPath);
    const fetchUrl = (() => {
      if (!this.config.extra_query_params || Object.keys(this.config.extra_query_params).length === 0)
        return baseEndpointUrl;
      const u = new URL(baseEndpointUrl);
      for (const [key, value] of Object.entries(this.config.extra_query_params)) {
        u.searchParams.set(key, value);
      }
      return u.toString();
    })();
    const outboundFetch = context.outbound_fetch ?? this.config.fetch ?? globalThis.fetch;
    const upstream = await postUpstreamJson(
      fetchUrl,
      headers,
      payload as Record<string, unknown>,
      context,
      outboundFetch,
    );
    upstream.release();
    return upstream.res;
  }

  protected async *transformStream(
    res: Response,
    request: CanonicalRequest,
    candidate: ProviderDispatchTarget,
    context: ProviderDispatchContext,
  ): AsyncIterable<CanonicalEvent> {
    if (
      res.status === 202 &&
      candidate?.wire_family === "responses" &&
      context.probe_marker === LIANROUTER_PROBE_MARKER
    ) {
      throw new GatewayError(
        "transport_unavailable",
        502,
        "upstream probe returned HTTP 202",
        { upstreamStatus: 202, providerCode: "rate_limit_exceeded" },
        "upstream",
      );
    }
    if (!res.ok) {
      await throwIfHtmlResponse(res);
      // The request's own credential is the evidence a provider id cannot
      // supply: a BYOK row pointed at a public endpoint dispatches with a
      // `none` credential, so upstream keys its 429 on the source address. This
      // reads the credential the request actually carried, never
      // `credential_forwarding: "never"` — that flag also covers providers that
      // stamp their own credential header (MiniMax `x-api-key`, Z.AI bearer)
      // and therefore *do* present an identity.
      await mapUpstreamHttpError(res, this.provider_id, {
        presentsCredential:
          this.config.presents_credential ??
          context.credential.credential_kind !== "none",
        // The free-tier message claims the gateway cools a (pool, provider)
        // pair. That action is skipped for a direct dial, so a direct 429 must
        // not describe it: `network_pool_id` is set only when this attempt
        // actually held a pool slot.
        poolLeased: context.network_pool_id !== undefined,
      });
    }
    // Edge proxies (Cloudflare etc.) can return an HTML error page with a
    // 2xx/3xx status when the origin is unreachable — surface it as a typed
    // 502 instead of a cryptic SSE/JSON decode failure.
    await throwIfHtmlResponse(res);

    const contentType = res.headers.get("content-type") ?? "";
    const wireFamily = candidate.wire_family;
    const headerIsSse = contentType.includes("text/event-stream");
    // A true stream stays unbuffered: sniffing the body to verify the header
    // would defeat streaming for every healthy response. A non-stream caller
    // is buffered anyway, so there the body's own framing decides — a gateway
    // that labels a JSON answer `text/event-stream` must still yield content.
    if (headerIsSse && request.stream) {
      if (!res.body) {
        throw new GatewayError(
          "platform_unavailable",
          502,
          wireFamily === "responses" ? "Responses returned empty stream" : "Chat returned empty stream",
          {},
          "upstream",
        );
      }
      yield* decodeWireStream(wireFamily, res.body, request, { signal: context.abort_signal });
      return;
    }
    // Everything below is buffered: a non-stream caller was going to be
    // buffered anyway, and a stream caller whose header said JSON has no
    // stream to protect. The body's own framing then picks the decoder.
    const raw = await res.text().catch(() => "");
    if (bodyIsSse(raw)) {
      const stream = new Response(raw).body;
      if (stream === null) {
        throw new GatewayError(
          "platform_unavailable",
          502,
          wireFamily === "responses" ? "Responses returned empty stream" : "Chat returned empty stream",
          {},
          "upstream",
        );
      }
      yield* decodeWireStream(wireFamily, stream, request, { signal: context.abort_signal });
      return;
    }
    // A streaming request answered with a non-SSE body is a provider
    // protocol violation, and the body is often an error envelope or a
    // plain-text/HTML page. `res.json()` on that threw a bare `SyntaxError`,
    // which no classifier recognizes: it reached telemetry as
    // `unknown_error` and the client as a 500 "the upstream failure could
    // not be classified" — a gateway-blaming 500 for a perfectly
    // identifiable upstream response. Parse defensively and raise a typed
    // upstream error carrying the provider's own message when there is one.
    let json: Record<string, unknown>;
    try {
      // Some gateways append the SSE terminator even to a JSON body; parsing
      // that verbatim fails on otherwise complete content.
      const parsed: unknown = JSON.parse(stripTrailingSseTerminator(raw));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("body is not a JSON object");
      }
      json = parsed as Record<string, unknown>;
    } catch {
      const summary = extractHtmlTitle(raw) || raw.trim() || `HTTP ${res.status}`;
      throw new GatewayError(
        "transport_unavailable",
        502,
        `Upstream returned a non-JSON response: ${summary}`.slice(0, 300),
        { upstreamStatus: res.status, contentType },
        "upstream",
      );
    }
    // A JSON error envelope on a 2xx is still an upstream failure: surface
    // the provider's own code/message instead of decoding it as a normal
    // completion (which would silently yield an empty response). Gated on
    // the absence of every completion shape so a provider that merely
    // echoes an `error` field alongside real output is not misread.
    const envelopeError = json["error"];
    const hasCompletionShape =
      json["choices"] !== undefined ||
      json["output"] !== undefined ||
      json["content"] !== undefined ||
      json["candidates"] !== undefined ||
      // Embeddings return `data[]` with no choices; without this an upstream
      // that echoes an `error` field alongside real vectors is misread as a
      // failed response.
      json["data"] !== undefined;
    if (envelopeError !== undefined && envelopeError !== null && !hasCompletionShape) {
      const message = extractUpstreamMessage(json) || "Upstream reported an error";
      const providerCode = upstreamProviderCode(json);
      throw new GatewayError(
        "transport_unavailable",
        502,
        message.slice(0, 300),
        {
          upstreamStatus: res.status,
          ...(providerCode === undefined ? {} : { providerCode }),
        },
        "upstream",
      );
    }
    // A `{code, msg}` envelope with a non-zero code is an error even though it
    // carries neither an `error` field nor a completion shape. Measured live:
    // the plan lane answers a spent balance with `HTTP 200
    // {"code":1005,"msg":"exceed quota limit"}`. Without this branch that body
    // decoded as a completion with no content, so the client received
    // `content: null` with `finish_reason: "stop"` in 0.3s — a silent empty
    // answer that reads to the user as the model being slow or broken, while
    // the real cause (no quota) was dropped on the floor.
    if (!hasCompletionShape) {
      const envelopeCode = json["code"];
      if (typeof envelopeCode === "number" && envelopeCode !== 0) {
        const message = extractUpstreamMessage(json) || `Upstream reported code ${envelopeCode}`;
        throw new GatewayError(
          "quota_exceeded",
          429,
          message.slice(0, 300),
          { upstreamStatus: res.status, providerCode: envelopeCode },
          "upstream",
        );
      }
    }
    for (const ev of decodeWireResponse(wireFamily, json, request)) yield ev;
  }
}
