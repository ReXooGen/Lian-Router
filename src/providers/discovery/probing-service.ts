/**
 * Provider probing and model-discovery orchestration.
 *
 * Network probes and `/v1/models` discovery stay separate from the Drizzle
 * catalog repository while sharing the provider catalog contract.
 */
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { LianRouterDatabase } from "../../persistence/postgres";
import { models, providerAccounts, providers } from "../../persistence/schema";
import type { CanonicalEvent, CanonicalRequest, WireFamily } from "../../transport/canonical-model";
import { WIRE_FAMILIES } from "../../transport/canonical-model";
import { isRecord } from "../../protocol/primitives";
import type { FetchLike } from "../quota/quota-contracts";
import type { CompatibilityProfile } from "../provider-metadata";
import {
  type ByokConnectionTestRequest,
  type ByokConnectionTestResult,
  type ProbeAllAccountsResult,
  type ProbeAllModelsResult,
  type ProbeModelRequest,
  type ProbeModelResult,
  type ProbeResultKind,
} from "./discovery-types";
import type { ProbeDispatchFn, ProbeDispatchOutcome } from "./probe-dispatch";
import { modelsDevCatalog } from "./models-dev-catalog";
import { XINGCHI_API_BASE_URL } from "../integrations/xingchi/xingchi-onboarding-config";
import {
  parseAccountModelCatalog,
  type AccountModelCatalogEntry,
} from "./account-catalog";
import { fetchOpenAICompatibleModels } from "./openai-model-discovery";
import {
  applyDiscoveredWire,
  resolveDiscoveredWire,
  staticEndpointForWire,
  type DiscoveredModelWire,
} from "./probe-wire";
import {
  buildProbeCanonicalRequest,
  computeProbeVerdict,
  extractSample,
  hasMeaningfulOutput,
  loadProbePreferences,
  loadAccountSystemPrompt,
  recordProbeHealth,
  resolveProbeAdapter,
  resolveProbeTarget,
  selectProbeAccount,
  wireContextFrom,
  type ProbeAccountSelection,
  type ProbeProviderRow,
} from "./probe-phases";
import { chatAdapter } from "../../transport/surface/chat/adapter";
import { messagesAdapter } from "../../transport/surface/messages/adapter";
import { responsesAdapter } from "../../transport/surface/responses/adapter";
import { createDefaultProviderRegistry } from "../default-registry";
import { createProbeFetch } from "../operations/probe-fetch";
import {
  captureProviderExchange,
  type ProviderExchangeCapture,
} from "../../transport/dispatch/attempt-finalize";
import { LIANROUTER_PROBE_MARKER } from "../provider-registry";
import { authHeaders } from "../compatible-adapter";
import {
  byokAuthHeaderShape,
  modelDiscoveryBaseUrl,
  modelListUrl,
  resolveByokWireProfile,
} from "../operations/byok-wire-profile";
import { resolveCustomCliHeaders } from "../operations/custom-cli-headers";
import { resolveCredentialForAccount } from "../operations/provider-credential-service";
import { GatewayError } from "../../transport/gateway-error";
import { withProviderSystemPrompt } from "../../transport/dispatch/provider-system-prompt";
import { classifyUpstreamFailure, isEgressScopedProvider } from "../../transport/failure-policy";
import { shouldCooldownPool, isPoolConnectFailure } from "../../transport/dispatch/retry-policy";
import { flagPoolCooldown } from "../../network/pool-health";
import { loadPoolEgressHost } from "../../network/pool/loader";
import type { NetworkPoolSelector } from "../../network/pool/selector";
import type { ProxyConnectError } from "../../network/pool/agent";
import type { TelemetryBatchBuffer } from "../../observability/telemetry-buffer";
import { computeTokensPerSec } from "../../observability/token-speed";
import { resolveUpstreamTimeoutMs } from "../../config";
import { TelemetryPayloadCapture } from "../../observability/payload-capture";
import {
  providerBaseUrl,
  parseProviderId,
  type ProviderDispatchTarget as AdapterDispatchTarget,
  type ModelDefinition,
  type ValidatedOutboundFetch,
  type ProviderRegistry,
} from "../provider-registry";

/** An upstream sentence that only ever means "send this as a stream". */
const STREAM_REQUIRED_RE =
  /(?:only|not)\s+(?:accept|support)s?\s+stream(?:ing|ed)?|stream(?:ing)?\s+(?:is\s+)?required|(?:please\s+)?(?:set|enable|turn\s+on)\s+["']?stream["']?|只接受流式|仅支持流式|流式输出|流式请求/i;

/**
 * An opaque upstream 400 that says nothing about the credential, the account,
 * or the model: the request shape was refused. Some hosts only reveal *why* in
 * the message body ("only accepts streaming requests; set stream: true"), so
 * that sentence marks the attempt as retryable with `stream: true` instead of
 * spending the account on a shape we can correct.
 */
function isBareProbeShapeRefusal(error: unknown): error is GatewayError {
  return error instanceof GatewayError && error.origin === "upstream" &&
    error.status === 400 && error.code === "invalid_request" &&
    error.details.providerCode === undefined && error.details.credentialEvidence !== true &&
    error.details.clientPolicyDenial !== true && error.details.rateLimitScope === undefined &&
    error.details.retryAfterMs === undefined;
}


/** Max models probed concurrently per batch (outside the sequential warm-up). */
const PROBE_CONCURRENCY = 5;

/**
 * Output allowance for the empty-content retry only.
 *
 * The first attempt asks for `PROBE_MAX_OUTPUT_TOKENS` so a reasoning model
 * cannot burn a full deliberation pass on a connectivity check. A model that
 * returns nothing at all gets one streamed retry with room for a reasoning
 * pass plus a short answer — bounded at 256 instead of the old 1024, because
 * 1024 tokens of reasoning room was itself the ~90-117 s cost on xingchi's
 * `gpt-6.1-sol` / `gpt-6-astra` probes.
 */
const PROBE_RETRY_MAX_OUTPUT_TOKENS = 256;

/**
 * Max accounts probed concurrently per batch.
 *
 * Deliberately separate from `PROBE_CONCURRENCY`: a model probe is a cheap
 * catalog warm-up on one provider, while an account probe is a full upstream
 * turn. A provider can hold thousands of accounts (`cb` has ~2.3k), and an
 * unbounded fan-out opened one socket and one upstream session per account —
 * enough to exhaust the process fd budget (soft limit 1024) and to look like a
 * burst to the provider being probed.
 */
const PROBE_ACCOUNT_CONCURRENCY = 8;

/**
 * Extra exits one probe attempt may burn after a pool CONNECT handshake fails.
 * A refused tunnel is an egress fault: no upstream saw the request, so the
 * account is untouched and a different exit can still answer. Mirrors the
 * dispatch loop's `MAX_EGRESS_FAILOVERS` so probe and live traffic bound the
 * same retry spend.
 */
const MAX_PROBE_EGRESS_FAILOVERS = 2;

/**
 * How long a probe remembers that it already refreshed a provider's catalogs
 * after a gate miss.
 *
 * The refresh exists so a probe cannot report "no account lists this model"
 * for a catalog that simply has not been synced since the vendor added it.
 * Refreshing on every miss would hammer `/v1/models` — an operator clicking a
 * stale model, or a harness retrying a genuinely absent id, would each spend a
 * vendor round trip. One refresh per provider per window is enough to catch a
 * stale catalog, and the window is short enough that a genuine vendor addition
 * is picked up on the next attempt rather than needing a manual sync.
 */
const CATALOG_REFRESH_INTERVAL_MS = 60_000;

/** One `(model, route)` pair a credential answered for, before catalog shaping. */
interface AccountCatalogPair {
  readonly modelId: string;
  readonly endpointPath: string;
  readonly wireFamily: WireFamily;
}

/** Everything needed to persist one credential's discovery answer. */
interface DiscoveryPlan {
  readonly discovered: readonly ModelDefinition[];
  readonly resolve: (modelId: string) => DiscoveredModelWire;
  readonly endpointOverrides: Partial<Record<WireFamily, string>> | undefined;
  readonly baseUrl: string | undefined;
  readonly supportedWireFamilies: readonly WireFamily[] | undefined;
  readonly replaceMode: boolean;
}

export interface ProbeOutboundBinding {
  readonly fetch: ValidatedOutboundFetch;
  readonly networkPoolId?: string;
  readonly release?: () => void;
}

export type ProbeOutboundResolver = (
  tenantId: string,
  providerId?: string,
) => Promise<ValidatedOutboundFetch | ProbeOutboundBinding> | ValidatedOutboundFetch | ProbeOutboundBinding;

interface ProviderProbingDeps {
  readonly db: LianRouterDatabase;
  readonly telemetryBuffer: TelemetryBatchBuffer | undefined;
  readonly defaultEndpoints: Record<WireFamily, string>;
  readonly bundledModelCatalog: ReadonlyMap<string, readonly ModelDefinition[]>;
  readonly outboundFetchFor: ProbeOutboundResolver;
  readonly snapshotInvalidator: { invalidate(): unknown };
  readonly providerRegistry: ProviderRegistry;
  /**
  /**
   * The same selector live dispatch flags, so a probe that burns an egress
   * retires it instead of leaving it selectable (429-shaped failures).
   */
  readonly poolSelector?: NetworkPoolSelector | undefined;
  /**
   * Cools one (pool, provider) pair after its CONNECT handshake failed, so the
   * selector stops handing that exit to this provider. Injected rather than
   * imported: the selector and its durable audit row belong to the network
   * layer, and discovery must keep working without a pool selector (tests,
   * direct-only tenants).
   */
  readonly coolPool?: (poolId: string, providerId: string, error: ProxyConnectError) => void;
  /**
   * The one paid path: a real completion dispatched through the shared lease
   * layer (`createProbeDispatcher`). Required rather than optional so a service
   * can never silently fall back to a bespoke fetch — the probe's whole value
   * is that it reproduces what live traffic does, including the refusals that
   * happen before any upstream is contacted.
   */
  readonly dispatchProbe: ProbeDispatchFn;
}

interface ProviderProbingTestDeps {
  readonly db: LianRouterDatabase;
  readonly telemetryBuffer?: TelemetryBatchBuffer;
  readonly defaultEndpoints?: Record<WireFamily, string>;
  readonly bundledModelCatalog?: ReadonlyMap<string, readonly ModelDefinition[]>;
  readonly outboundFetchFor?: ProbeOutboundResolver;
  readonly snapshotInvalidator?: { invalidate(): unknown };
  readonly providerRegistry?: ProviderRegistry;
  readonly poolSelector?: NetworkPoolSelector;
  readonly coolPool?: (poolId: string, providerId: string, error: ProxyConnectError) => void;
  /**
   * The dispatch double. Required: a test that cannot observe the paid path
   * would let the flag silently stop working. The default is a refusal so a
   * suite that does not care about generation never fabricates one.
   */
  readonly dispatchProbe?: ProbeDispatchFn;
}

export function createProviderProbingServiceForTests(deps: ProviderProbingTestDeps): ProviderProbingService {
  return new ProviderProbingService({
    db: deps.db,
    telemetryBuffer: deps.telemetryBuffer,
    defaultEndpoints: deps.defaultEndpoints ?? {
      chat: "/v1/chat/completions",
      responses: "/v1/responses",
      messages: "/v1/messages",
      embeddings: "/v1/embeddings",
      native: "/v1/chat/completions",
    },
    bundledModelCatalog: deps.bundledModelCatalog ?? new Map(),
    outboundFetchFor:
      deps.outboundFetchFor ??
      (() => ({ fetch: (async () => new Response("{}", { status: 500 })) as ValidatedOutboundFetch })),
    snapshotInvalidator: deps.snapshotInvalidator ?? { invalidate: () => 0 },
    providerRegistry: deps.providerRegistry ?? createDefaultProviderRegistry(),
    ...(deps.poolSelector ? { poolSelector: deps.poolSelector } : {}),
    ...(deps.coolPool ? { coolPool: deps.coolPool } : {}),
    // A suite that never wires a dispatcher must not silently observe a
    // fabricated generation: the default reports "nothing was dispatched" so a
    // paid probe under an unwired double fails loudly instead of passing.
    dispatchProbe:
      deps.dispatchProbe ??
      (async () => {
        throw new Error("test probe dispatcher not wired");
      }),
  });
}

/**
 * Adapts a validated outbound fetch to the `FetchLike` shape discovery
 * helpers expect. Only the call signature is consumed downstream.
 */
function asFetchLike(fetchFn: ValidatedOutboundFetch): FetchLike {
  const wrapped = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    fetchFn(input, init);
  return Object.assign(wrapped, { preconnect: () => undefined });
}

function asOutboundBinding(
  resolved: ValidatedOutboundFetch | ProbeOutboundBinding,
): ProbeOutboundBinding {
  return typeof resolved === "function" ? { fetch: resolved } : resolved;
}

export class ProviderProbingService {
  private readonly db: LianRouterDatabase;
  private readonly telemetryBuffer: TelemetryBatchBuffer | undefined;
  private readonly payloadCapture: TelemetryPayloadCapture;
  private readonly defaultEndpoints: Record<WireFamily, string>;
  private readonly bundledModelCatalog: ReadonlyMap<string, readonly ModelDefinition[]>;
  private readonly outboundFetchFor: ProbeOutboundResolver;
  private readonly snapshotInvalidator: { invalidate(): unknown };
  private readonly providerRegistry: ProviderRegistry;
  private readonly poolSelector: NetworkPoolSelector | undefined;
  private readonly coolPool: ((poolId: string, providerId: string, error: ProxyConnectError) => void) | undefined;
  private readonly dispatchProbe: ProbeDispatchFn;
  /**
   * Last time each `(tenant, provider)` got a catalog refresh triggered by a
   * probe's gate miss, so a stale-catalog check cannot become a vendor flood.
   * Process-local on purpose: it bounds one instance's probe traffic, and a
   * second instance refreshing once too is still one round trip, not a storm.
   */
  private readonly catalogRefreshAt = new Map<string, number>();

  constructor(deps: ProviderProbingDeps) {
    this.db = deps.db;
    this.telemetryBuffer = deps.telemetryBuffer;
    this.payloadCapture = new TelemetryPayloadCapture(this.db);
    this.defaultEndpoints = deps.defaultEndpoints;
    this.bundledModelCatalog = deps.bundledModelCatalog;
    this.outboundFetchFor = deps.outboundFetchFor;
    this.snapshotInvalidator = deps.snapshotInvalidator;
    this.providerRegistry = deps.providerRegistry;
    this.poolSelector = deps.poolSelector;
    this.coolPool = deps.coolPool;
    this.dispatchProbe = deps.dispatchProbe;
  }

  /**
   * The provider row columns that decide wire-family/endpoint resolution.
   * `probeModel` loads this once and reuses it for the contract gate, the
   * custom-adapter fallback, and the wire context.
   */
  private async loadProviderWireRow(providerId: string): Promise<ProbeProviderRow | undefined> {
    const rows = await this.db
      .select({
        baseUrl: providers.baseUrl,
        wireFamilyDefault: providers.wireFamilyDefault,
        compatibilityProfile: providers.compatibilityProfile,
        requiresAccount: providers.requiresAccount,
      })
      .from(providers)
      .where(eq(providers.id, providerId))
      .limit(1);
    return rows[0];
  }

  /**
   * Select the account a probe runs as, refreshing a stale catalog once first.
   *
   * The per-account catalog is a cache of `/v1/models` per credential. When the
   * gate excludes every healthy account, the honest possibilities are "this
   * provider's keys do not serve the model" and "the catalog has not been
   * synced since the vendor added it". Only a refresh can tell them apart, so
   * a gate miss spends exactly one sync before the probe answers. The refresh
   * is rate-limited per provider: a retried probe for a genuinely absent id
   * must not turn into a `/v1/models` loop against the vendor.
   *
   * A refresh that fails proves nothing about the model — it must not replace
   * the gate's own answer with a discovery error — so its failures are
   * swallowed and the original selection is reported.
   */
  private async selectProbeAccountWithRefresh(args: {
    readonly tenantId: string;
    readonly providerId: string;
    readonly modelId: string | undefined;
    readonly requestedAccountId: string | undefined;
    readonly requiresAccount: boolean;
  }): Promise<ProbeAccountSelection> {
    const first = await selectProbeAccount({ db: this.db, ...args });
    if (first.ok || first.reason !== "catalog_miss") return first;
    const key = `${args.tenantId}\u0000${args.providerId}`;
    const now = Date.now();
    const last = this.catalogRefreshAt.get(key);
    if (last !== undefined && now - last < CATALOG_REFRESH_INTERVAL_MS) return first;
    // Stamp before awaiting so two probes racing for the same provider share
    // one refresh instead of each spending a round trip.
    this.catalogRefreshAt.set(key, now);
    try {
      await this.syncModels(args.tenantId, args.providerId);
    } catch {
      return first;
    }
    return await selectProbeAccount({ db: this.db, ...args });
  }

  /**
   * Static endpoint for one provider + wire family, if the bundled catalog
   * ships a static definition for it. Used by manual registration (via the
   * console store) so it resolves the same provider-truth endpoints as probes.
   */
  async resolveStaticEndpoint(
    providerId: string,
    wireFamily: WireFamily,
  ): Promise<string | undefined> {
    return staticEndpointForWire(this.bundledModelCatalog, providerId, wireFamily);
  }


  /**
   * The opted-in path: one real completion, and the honest verdict it yields.
   *
   * Everything here exists so the operator's answer is the same one live
   * traffic would get. The request is built by the same `buildProbeCanonicalRequest`
   * the catalog-free path uses (a trivial prompt, a small budget, non-streaming
   * client request — the adapter's own `ensureFreeAgentRequest` forces
   * `stream: true` upstream, which is the wire's requirement, not ours to
   * fight), and it is dispatched through `createProbeDispatcher`, which acquires
   * the same admission lease, pool slot, and routing reservation live traffic
   * does. That is why a local refusal arrives here as
   * `proxy_pool_unhealthy` / `candidate_pool_missing` instead of as a bespoke
   * transport error: the refusal happened in the shared layer, so it is
   * classified by the shared classifier.
   *
   * One candidate, one question. Candidate failover and retry-after-backoff
   * stay out: a second candidate would answer for a route the operator did not
   * ask about. The dispatcher does re-lease the *same* candidate after an
   * egress-keyed 429, because that attempt produced no answer and the next exit
   * has its own untouched allowance — the rationale for one shot covers
   * account-scoped failures, never an exit that was already spent.
   */
  private async probeByGeneration(
    tenantId: string,
    providerId: string,
    modelId: string,
    request: ProbeModelRequest,
    providerWireRow: ProbeProviderRow | undefined,
    requiresAccount: boolean,
    startedAt: number,
  ): Promise<ProbeModelResult> {
    const { wireFamily, endpointPath, sourceSurface } = await resolveProbeTarget({
      db: this.db,
      bundledModelCatalog: this.bundledModelCatalog,
      defaultEndpoints: this.defaultEndpoints,
      providerId,
      modelId,
      request,
      providerWireRow,
    });
    const account = await this.selectProbeAccountWithRefresh({
      tenantId,
      providerId,
      modelId,
      requestedAccountId: request.accountId,
      requiresAccount,
    });
    if (!account.ok) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        httpStatus: 503,
        code: "accounts_unavailable",
        error: account.error,
      };
    }
    const adapter = await resolveProbeAdapter({
      providerRegistry: this.providerRegistry,
      providerId,
      providerWireRow,
    });
    if (!adapter) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        httpStatus: 500,
        code: "internal_error",
        error: `No adapter registered for provider ${providerId}`,
      };
    }
    const { probeReasoning } = await loadProbePreferences({
      db: this.db,
      tenantId,
      wireFamily,
      request,
    });
    const canonicalRequest = buildProbeCanonicalRequest({
      modelId,
      request,
      probeReasoning,
      sourceSurface,
      wireFamily,
    });
    // The probe must carry the same account prompt live dispatch stamps, or a
    // group gated on a client fingerprint answers 403 to the probe only.
    const accountPrompt = account.accountId
      ? await loadAccountSystemPrompt(this.db, account.accountId)
      : undefined;
    const probeRequest = withProviderSystemPrompt(canonicalRequest, accountPrompt);
    const credential = account.accountId
      ? await resolveCredentialForAccount(this.db, providerId, account.accountId)
      : { provider_id: parseProviderId(providerId), credential_kind: "none" as const };
    const probeBudgetMs = resolveUpstreamTimeoutMs();
    let outcome: ProbeDispatchOutcome;
    try {
      outcome = await this.dispatchProbe({
        providerId,
        modelId,
        tenantId,
        canonicalRequest: probeRequest,
        credential,
        adapter,
        deadlineMs: Date.now() + probeBudgetMs,
        // Each exit attempt gets its own budget, re-armed by the dispatcher;
        // the overall signal below stays the outer bound so a failover cannot
        // outlive the probe. One shared signal for every attempt would abort a
        // retry before it could answer.
        attemptBudgetMs: probeBudgetMs,
        signal: AbortSignal.timeout(probeBudgetMs),
      });
    } catch (error) {
      // A planner or candidate-resolution failure is a gateway-side verdict: the
      // request never reached the lease layer, so nothing was dispatched and no
      // allowance was charged.
      return {
        ok: false,
        kind: "refused",
        latencyMs: Date.now() - startedAt,
        httpStatus: 502,
        code: error instanceof GatewayError ? error.code : "internal_error",
        errorOrigin: error instanceof GatewayError ? error.origin : "gateway",
        error: error instanceof Error ? error.message : "Model probe dispatch failed",
      };
    }
    const { ok, errorMessage, httpStatus, code, origin } = computeProbeVerdict({
      events: outcome.events,
      dispatchError: outcome.error,
      providerId,
      modelId,
      wireFamily,
      endpointPath,
    });
    const poolHost =
      outcome.networkPoolId === undefined
        ? undefined
        : await loadPoolEgressHost(this.db, outcome.networkPoolId).catch(() => undefined);
    const gateway = outcome.error instanceof GatewayError ? outcome.error : undefined;
    // The classified sub-reason, when the gateway recorded one. A bare
    // `proxy_pool_unhealthy` cannot distinguish "the candidate carried no pool"
    // from "every pool was unhealthy", and those are different operator actions.
    const reason =
      typeof gateway?.details.reason === "string" ? gateway.details.reason : undefined;
    const kind: ProbeResultKind = ok ? "generated" : "refused";
    // A probe that burned this egress must retire it exactly as live dispatch
    // does, or the (pool, provider) pair stays marked healthy and keeps being
    // handed out — which is how probe traffic once spent a set of addresses
    // while client traffic never saw a 429. This path takes its leases from
    // `acquireAttemptLeases` but does not run the attempt loop, so the loop's
    // cooldown does not apply to it and the same predicate set is applied here.
    // A bad model id, empty content, deadline, or 400 says nothing about the
    // pool and must not sideline it.
    if (
      this.poolSelector &&
      outcome.networkPoolId &&
      outcome.error !== undefined &&
      (shouldCooldownPool(outcome.error) || isPoolConnectFailure(outcome.error))
    ) {
      flagPoolCooldown(
        this.poolSelector,
        this.db,
        outcome.networkPoolId,
        providerId,
        outcome.error,
      );
    }
    await recordProbeHealth({
      db: this.db,
      invalidator: this.snapshotInvalidator,
      accountId: account.accountId,
      dispatchError: outcome.error,
      modelId,
      upstreamStatusCode:
        gateway !== undefined && typeof gateway.details.upstreamStatus === "number"
          ? gateway.details.upstreamStatus
          : undefined,
    });
    const sample = extractSample(outcome.events);
    // The probe rides the same batch buffer as live traffic so the operator can
    // open the refusal in Console Log and see the request that produced it. A
    // local refusal is recorded as `failed` with origin `network` and its real
    // status — that is the row that explains why nothing left the box.
    this.telemetryBuffer?.enqueue({
      tenantId,
      requestId: crypto.randomUUID(),
      sourceSurface,
      requestedModel: modelId,
      endpoint: endpointPath,
      userAgent: LIANROUTER_PROBE_MARKER,
      providerId,
      ...(account.accountId ? { accountId: account.accountId } : {}),
      ...(outcome.networkPoolId ? { networkPoolId: outcome.networkPoolId } : {}),
      latencyMs: Date.now() - startedAt,
      ...(outcome.ttfbMs !== undefined ? { ttfbMs: outcome.ttfbMs } : {}),
      stream: canonicalRequest.stream,
      httpStatus,
      status: ok ? "completed" : "failed",
      ...(ok ? {} : { errorCategory: code ?? "unknown_error", errorOrigin: origin ?? "gateway" }),
    });
    // Cost accounting is derived, not asserted: reaching the adapter is the only
    // way a unit can be spent, and a refusal raised during lease acquisition is
    // free. A 429 is the provider confirming an earlier unit was already gone,
    // so it still counts as having gone upstream.
    const allowanceSpent = outcome.reachedUpstream;
    const upstreamStatusCode =
      gateway !== undefined && typeof gateway.details.upstreamStatus === "number"
        ? gateway.details.upstreamStatus
        : undefined;
    return {
      ...(account.accountId ? { accountId: account.accountId } : {}),
      ok,
      kind,
      latencyMs: Date.now() - startedAt,
      httpStatus,
      ...(allowanceSpent ? { allowanceSpent: true as const } : {}),
      ...(sample ? { sample } : {}),
      ...(code === undefined ? {} : { code }),
      ...(origin === undefined ? {} : { errorOrigin: origin }),
      ...(reason === undefined ? {} : { reason }),
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(outcome.ttfbMs !== undefined ? { ttfbMs: outcome.ttfbMs } : {}),
      ...(upstreamStatusCode === undefined ? {} : { statusCode: upstreamStatusCode }),
      ...(outcome.networkPoolId === undefined ? {} : { networkPoolId: outcome.networkPoolId }),
      ...(poolHost === undefined ? {} : { poolHost }),
      // Only meaningful once more than one exit was burned: the console row
      // already reads "one exit refused" from a single attempt, and an
      // always-present `1` would change every existing caller's payload to say
      // what it already implied.
      ...(outcome.exitsTried > 1 ? { exitsTried: outcome.exitsTried } : {}),
    };
  }

  /**
   * Shapes the probe's canonical events into the client-facing body the caller
   * would have received on this surface — the same encoders the dispatch paths
   * feed, so the drawer's Client Response panel shows the real reply instead of
   * "No payload captured". Returns `undefined` when nothing meaningful streamed.
   */
  /** Bounded wait on the teed provider response; mirrors the dispatch path's
   * 2s settle so a slow clone never stalls the probe result. */
  private async resolvedProbeResponse(
    capture: ProviderExchangeCapture | undefined,
  ): Promise<unknown> {
    if (!capture) return null;
    return await Promise.race([
      capture.response,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
    ]);
  }

  private encodeProbeClientBody(
    events: readonly CanonicalEvent[],
    sourceSurface: string,
  ): unknown | undefined {
    try {
      if (sourceSurface === "chat") {
        const out = chatAdapter.encode([...events], { created: Date.now() / 1000 });
        return new TextDecoder().decode(out.bytes);
      }
      if (sourceSurface === "messages") {
        return messagesAdapter.encodeOutput([...events], {
          model: "",
        } as never);
      }
      if (sourceSurface === "responses") {
        return responsesAdapter.encodeOutput([...events], {} as never);
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** One-shot connectivity test: resolves a usable account + the real per-provider
   * adapter, dispatches a minimal canonical request through the model's own wire
   * family/endpoint (never a hardcoded `/v1/chat/completions`), and records the
   * outcome into `telemetry_events` via the same writer live traffic uses. */
  async probeModel(
    tenantId: string,
    providerId: string,
    request: ProbeModelRequest,
  ): Promise<ProbeModelResult> {
    const startedAt = Date.now();
    const modelId = request.modelId;
    // One provider snapshot per probe: the contract gate, the account gate, the
    // custom-adapter fallback, and the wire context all read this same row, so a
    // concurrent edit cannot make two reads disagree.
    const providerWireRow = await this.loadProviderWireRow(providerId);
    const requiresAccount = providerWireRow?.requiresAccount ?? true;

    // A probe answers one question — does this model generate — and only a real
    // completion answers it. A catalog lookup was offered here as a free
    // substitute for an egress-scoped provider, but a listing is not evidence
    // about generation: it produced an intermediate state the console had to
    // explain, and the operator had to click a second button to get the answer
    // they asked for. The probe now always dispatches.
    //
    // Egress-scoped providers get the leaner single-candidate dispatch: their
    // allowance is keyed on the source address, so one attempt is one honest
    // answer. Credential-keyed providers keep the account failover path below,
    // which is the behaviour their probes have always had.
    if (isEgressScopedProvider(providerId)) {
      return await this.probeByGeneration(
        tenantId,
        providerId,
        modelId,
        request,
        providerWireRow,
        requiresAccount,
        startedAt,
      );
    }

    const { wireFamily, endpointPath, sourceSurface } = await resolveProbeTarget({
      db: this.db,
      bundledModelCatalog: this.bundledModelCatalog,
      defaultEndpoints: this.defaultEndpoints,
      providerId,
      modelId,
      request,
      providerWireRow,
    });

    const account = await this.selectProbeAccountWithRefresh({
      tenantId,
      providerId,
      modelId,
      requestedAccountId: request.accountId,
      requiresAccount,
    });
    if (!account.ok) {
      // No usable credential is the catalog's `accounts_unavailable` (503), not
      // a gateway fault: nothing was dispatched and the caller can fix it by
      // adding or recovering an account.
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        httpStatus: 503,
        code: "accounts_unavailable",
        error: account.error,
      };
    }

    const adapter = await resolveProbeAdapter({
      providerRegistry: this.providerRegistry,
      providerId,
      providerWireRow,
    });
    if (!adapter) {
      // A provider with no registered adapter is our own wiring gap, so this
      // stays a 500 — the one class of probe failure that should.
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        httpStatus: 500,
        code: "internal_error",
        error: `No adapter registered for provider ${providerId}`,
      };
    }

    const { probeReasoning, payloadCaptureEnabled } = await loadProbePreferences({
      db: this.db,
      tenantId,
      wireFamily,
      request,
    });
    const canonicalRequest = buildProbeCanonicalRequest({
      modelId,
      request,
      probeReasoning,
      sourceSurface,
      wireFamily,
    });
    let capturedRequest = canonicalRequest;
    // Last attempt's provider exchange — the probe capture writes whichever
    // attempt produced the final verdict, matching how `capturedRequest` and
    // `events` carry the same attempt out of the loop.
    let lastProviderCapture: ProviderExchangeCapture | undefined;
    const parsedProviderId = parseProviderId(providerId);
    const candidate: AdapterDispatchTarget = {
      provider_id: parsedProviderId,
      model_id: modelId,
      wire_family: wireFamily,
      endpoint_path: endpointPath,
      capabilities: {},
    };

    const events: CanonicalEvent[] = [];
    let ttfbMs: number | undefined;
    let dispatchError: unknown;
    let networkPoolId: string | undefined;
    let accountId = account.accountId;

    // A probe against a pooled provider must fail over like live traffic. A
    // single restricted account (CodeBuddy 403 `11140` "account has been
    // restricted") otherwise reports a provider-wide fault while the rest of
    // the pool is healthy, and every repeated probe re-selects the same row.
    const attemptAccounts = account.accountIds.length > 0 ? account.accountIds : [undefined];
    let accountAttempt = 0;
    let streamedRetry = false;
    let firstOpaqueFailure: {
      error: GatewayError; events: CanonicalEvent[]; ttfbMs: number | undefined;
      accountId: string | undefined; networkPoolId: string | undefined;
      capturedRequest: CanonicalRequest; capture: ProviderExchangeCapture | undefined;
    } | undefined;
    for (const attemptAccountId of attemptAccounts) {
      accountAttempt += 1;
      let accountStreamRetryUsed = false;
      accountId = attemptAccountId;
      dispatchError = undefined;
      // Prompt is per credential, and a failover attempt can land on a
      // different account: build it inside the loop, never before it.
      const attemptPrompt = attemptAccountId
        ? await loadAccountSystemPrompt(this.db, attemptAccountId)
        : undefined;
      const attemptRequest = withProviderSystemPrompt(canonicalRequest, attemptPrompt);
      // A probe must answer the same question live traffic asks: "does this
      // model return a response inside the upstream contract?" A reasoning
      // model can spend longer than any small fixed budget before its first
      // token, and a budget tighter than `LIANROUTER_UPSTREAM_TIMEOUT_MS`
      // reports a healthy model as `transport_closed` — the operator sees
      // "request was cancelled" for a provider that is merely thinking. The
      // pre-stream phase is bounded by the same value dispatch uses.
      const probeBudgetMs = resolveUpstreamTimeoutMs();
      let attemptPoolId: string | undefined;
      // A refused CONNECT says nothing about the account: the tunnel never
      // opened, so no upstream saw the request. Retry the same account on a
      // fresh exit, bounded like the dispatch loop, and cool the failed pair
      // so the selector stops handing it to this provider. Burning one
      // account attempt per bad exit misreports a proxy fault as an account
      // fault and exhausts the probe's account budget before reaching a
      // working exit.
      for (let egressTry = 0; ; egressTry += 1) {
        events.length = 0;
        ttfbMs = undefined;
        dispatchError = undefined;
        capturedRequest = attemptRequest;
        // Each attempt gets its own signal: the streamed retry below used to
        // inherit a signal and deadline already consumed by the first attempt,
        // so a slow-but-working model failed the retry before it could answer.
        let probeSignal = AbortSignal.timeout(probeBudgetMs);
        attemptPoolId = undefined;
        try {
          // Public providers (`requires_account: false`) probe credential-free;
          // anything else resolves the health-filtered account selected above.
          const credential = attemptAccountId
            ? await resolveCredentialForAccount(this.db, providerId, attemptAccountId)
            : { provider_id: parsedProviderId, credential_kind: "none" as const };
          const outbound = asOutboundBinding(await this.outboundFetchFor(tenantId, providerId));
          attemptPoolId = outbound.networkPoolId;
          const providerCapture: ProviderExchangeCapture = {
            request: null,
            response: Promise.resolve(null),
          };
          const probeFetch = captureProviderExchange(
            createProbeFetch(outbound.fetch),
            providerCapture,
          );
          lastProviderCapture = providerCapture;
          const dispatchProbe = async (request: CanonicalRequest): Promise<void> => {
            capturedRequest = request;
            for await (const event of adapter.dispatch(request, candidate, {
              credential,
              deadline: Date.now() + probeBudgetMs,
              abort_signal: probeSignal,
              outbound_fetch: probeFetch,
              probe_marker: LIANROUTER_PROBE_MARKER,
              ...(attemptPoolId ? { network_pool_id: attemptPoolId } : {}),
            })) {
              if (ttfbMs === undefined) ttfbMs = Date.now() - startedAt;
              events.push(event);
            }
          };
          try {
            try {
              await dispatchProbe(attemptRequest);
            } catch (firstError) {
              // Any wire can refuse the non-stream shape: some Responses hosts
              // answer 400 "only accepts streaming", and other gateways do the
              // same on chat. A message that names the fix wins over the opaque
              // heuristic; otherwise Responses keeps its historical retry.
              if (attemptRequest.stream || accountStreamRetryUsed) throw firstError;
              const refusalMessage = firstError instanceof Error ? firstError.message : String(firstError);
              const demandsStream = STREAM_REQUIRED_RE.test(refusalMessage);
              if (!demandsStream && (wireFamily !== "responses" || !isBareProbeShapeRefusal(firstError))) {
                throw firstError;
              }
              accountStreamRetryUsed = true;
              streamedRetry = true;
              const firstCapture = { ...providerCapture };
              events.length = 0;
              ttfbMs = undefined;
              probeSignal = AbortSignal.timeout(probeBudgetMs);
              try {
                await dispatchProbe({
                  ...attemptRequest, stream: true,
                  generation_controls: {
                    ...attemptRequest.generation_controls,
                    max_tokens: Math.min(attemptRequest.generation_controls.max_output_tokens ?? 32, 32),
                    max_output_tokens: Math.min(attemptRequest.generation_controls.max_output_tokens ?? 32, 32),
                  },
                });
                if (!hasMeaningfulOutput(events)) throw firstError;
              } catch (retryError) {
                events.length = 0;
                capturedRequest = attemptRequest;
                Object.assign(providerCapture, firstCapture);
                // The retry is the attempt that followed the upstream's own
                // stream instruction; its refusal is the real reason the model
                // failed (e.g. a paused model id), not the stream_required
                // hint that triggered this retry.
                throw retryError;
              }
            }
            if (!hasMeaningfulOutput(events)) throw new Error("probe response content empty");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!/empty\s+(?:response\s+)?content|response\s+content\s+empty/i.test(message)) {
              throw error;
            }
            // Some reasoning models spend the short non-stream probe budget before
            // producing visible text. Retry generically as a streamed probe with a
            // larger output allowance; no provider/model id special case is needed.
            //
            // The escalation is bounded on purpose. `PROBE_MAX_OUTPUT_TOKENS` is
            // deliberately tiny so a reasoning model cannot spend a full
            // deliberation pass on a connectivity check; this retry exists only
            // for a model that produced *nothing*, and handing it 1024 tokens
            // (with the old `medium` effort) is exactly the shape that took
            // ~117 s on xingchi's `gpt-6.1-sol`. 256 is enough for a reasoning
            // pass plus a short answer, and the reasoning effort stays at the
            // probe's own value instead of being raised here.
            events.length = 0;
            ttfbMs = undefined;
            probeSignal = AbortSignal.timeout(probeBudgetMs);
            await dispatchProbe({
              ...attemptRequest,
              stream: true,
              generation_controls: {
                ...canonicalRequest.generation_controls,
                max_tokens: PROBE_RETRY_MAX_OUTPUT_TOKENS,
                max_output_tokens: PROBE_RETRY_MAX_OUTPUT_TOKENS,
              },
            });
          } finally {
            outbound.release?.();
          }
        } catch (error) {
          dispatchError = error;
        }
        networkPoolId = attemptPoolId;

        if (!isPoolConnectFailure(dispatchError) || attemptPoolId === undefined) break;
        this.coolPool?.(attemptPoolId, providerId, dispatchError);
        if (egressTry >= MAX_PROBE_EGRESS_FAILOVERS) break;
      }

      // A probe that burned this egress must retire it exactly as live dispatch
      // does, or the (pool, provider) pair stays marked healthy and keeps being
      // handed out — which is how probe traffic spent a set of addresses while
      // client traffic never saw a 429. Same predicate set as the attempt loop:
      // an egress-scoped or provider-capacity 429, or a failed CONNECT tunnel.
      // A bad model id, empty content, deadline, or 400 says nothing about the
      // pool and must not sideline it.
      if (
        this.poolSelector &&
        attemptPoolId &&
        dispatchError !== undefined &&
        (shouldCooldownPool(dispatchError) || isPoolConnectFailure(dispatchError))
      ) {
        flagPoolCooldown(
          this.poolSelector,
          this.db,
          attemptPoolId,
          providerId,
          dispatchError,
        );
      }

      const attemptStatus =
        dispatchError instanceof GatewayError && typeof dispatchError.details.upstreamStatus === "number"
          ? dispatchError.details.upstreamStatus
          : undefined;
      await recordProbeHealth({
        db: this.db,
        invalidator: this.snapshotInvalidator,
        accountId: attemptAccountId,
        dispatchError,
        modelId,
        upstreamStatusCode: attemptStatus,
      });
      if (dispatchError === undefined) break;
      const opaqueUpstream400 = isBareProbeShapeRefusal(dispatchError);
      // An opaque provider refusal does not establish a request-shape defect.
      // Try one other eligible account, without changing normal retry policy.
      if (opaqueUpstream400 && dispatchError instanceof GatewayError && firstOpaqueFailure === undefined) {
        firstOpaqueFailure = {
          error: dispatchError, events: [...events], ttfbMs, accountId, networkPoolId,
          capturedRequest, capture: lastProviderCapture,
        };
        continue;
      }
      if (!classifyUpstreamFailure(dispatchError).retryable) break;
    }
    if (dispatchError !== undefined && firstOpaqueFailure !== undefined) {
      dispatchError = firstOpaqueFailure.error;
      events.splice(0, events.length, ...firstOpaqueFailure.events);
      ttfbMs = firstOpaqueFailure.ttfbMs;
      accountId = firstOpaqueFailure.accountId;
      networkPoolId = firstOpaqueFailure.networkPoolId;
      capturedRequest = firstOpaqueFailure.capturedRequest;
      lastProviderCapture = firstOpaqueFailure.capture;
    }

    const upstreamStatusCode =
      dispatchError instanceof GatewayError && typeof dispatchError.details.upstreamStatus === "number"
        ? dispatchError.details.upstreamStatus
        : undefined;

    const latencyMs = Date.now() - startedAt;
    const { ok, errorMessage, usage, httpStatus, code, origin } = computeProbeVerdict({
      events,
      dispatchError,
      providerId,
      modelId,
      wireFamily,
      endpointPath,
    });

    const requestId = crypto.randomUUID();

    // Token speed shared with live traffic (`computeTokensPerSec`): probes
    // record TTFT+latency only, so they report end-to-end effective speed.
    const tokensPerSec = computeTokensPerSec({
      outputTokens: usage?.output_tokens,
      latencyMs,
    });

    // Probe telemetry rides the same batch buffer as live traffic. Keep the
    // probe bodies linked by request_id so the console can inspect the exact
    // canonical request and provider event stream that produced the result.
    this.telemetryBuffer?.enqueue({
      tenantId,
      requestId,
      sourceSurface,
      requestedModel: modelId,
      endpoint: endpointPath,
      userAgent: LIANROUTER_PROBE_MARKER,
      providerId,
      ...(accountId ? { accountId } : {}),
      ...(networkPoolId ? { networkPoolId } : {}),
      latencyMs,
      ...(ttfbMs !== undefined ? { ttfbMs } : {}),
      stream: capturedRequest.stream,
      // The probe's outcome IS the response: a 429 from upstream stays a 429 in
      // the console instead of the `failed`→500 default. Without this column a
      // rate limit read as "the gateway broke" and invited blind retries.
      httpStatus,
      status: ok ? "completed" : "failed",
      ...(ok ? {} : { errorCategory: code ?? "unknown_error", errorOrigin: origin ?? "gateway" }),
      ...(usage ? { usage } : {}),
      ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
    });
    if (this.telemetryBuffer && payloadCaptureEnabled) {
      // Capture the whole exchange, not just the canonical pair: the drawer's
      // Client panel reads clientResponse — leaving it out made probe rows show
      // "No payload captured" there even with capture on. The canonical events
      // stay the provider-side body; the client-side body is the surface shape
      // the caller would actually have received.
      const clientBody = this.encodeProbeClientBody(events, sourceSurface);
      const providerRequest = lastProviderCapture?.request ?? null;
      const providerResponse = await this.resolvedProbeResponse(lastProviderCapture);
      await this.payloadCapture
        .capture({
          tenantId,
          requestId,
          requestBody: capturedRequest,
          responseBody: events,
          ...(clientBody === undefined ? {} : { clientResponseBody: clientBody }),
          ...(providerRequest === null ? {} : { providerRequestBody: providerRequest }),
          ...(providerResponse === null ? {} : { providerResponseBody: providerResponse }),
          scope: "tenant",
          tenantOptIn: true,
        })
        .catch(() => undefined);
    }

    const sample = extractSample(events);
    // The exit is part of the answer: a free-tier 429 is keyed on the egress
    // address, so an operator comparing two probes needs to see whether the
    // pool actually rotated. A failed lookup must not discard a verdict that
    // was already measured — the attempt still happened, only its label is
    // missing.
    const poolHost =
      networkPoolId === undefined
        ? undefined
        : await loadPoolEgressHost(this.db, networkPoolId).catch(() => undefined);
    return {
      ...(accountId ? { accountId } : {}),
      ok,
      kind: ok ? "generated" : "refused",
      accountAttempt,
      streamedRetry,
      latencyMs,
      httpStatus,
      ...(code === undefined ? {} : { code }),
      ...(ttfbMs !== undefined ? { ttfbMs } : {}),
      ...(upstreamStatusCode === undefined ? {} : { statusCode: upstreamStatusCode }),
      ...(sample ? { sample } : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(networkPoolId === undefined ? {} : { networkPoolId }),
      ...(poolHost === undefined ? {} : { poolHost }),
    };
  }

  /**
   * Ad-hoc connectivity test for a not-yet-persisted BYOK provider.
   *
   * Dispatches a real `GET <base>/models` through the same SSRF-validated
   * outbound fetch live traffic uses, stamping the credential with the auth
   * header the chosen wire family actually reads (`x-api-key` for Messages,
   * `Authorization: Bearer` otherwise) plus that wire's CLI identity headers.
   * Reachability is the contract: any HTTP response proves the operator's base
   * URL, credential, and egress path work — a 4xx is reported with its status
   * rather than disguised as a transport failure.
   */
  async testByokConnection(
    tenantId: string,
    request: ByokConnectionTestRequest,
  ): Promise<ByokConnectionTestResult> {
    const startedAt = Date.now();
    const requestedWire = request.wireFamily;
    const wireFamily: WireFamily = (WIRE_FAMILIES as readonly string[]).includes(requestedWire)
      ? (requestedWire as WireFamily)
      : "chat";
    const url = modelListUrl(request.baseUrl);
    const outbound = asOutboundBinding(await this.outboundFetchFor(tenantId));
    const probeFetch = createProbeFetch(outbound.fetch);
    try {
      const headers: Record<string, string> = {
        accept: "application/json",
        ...authHeaders(
          byokAuthHeaderShape([wireFamily]),
          new TextEncoder().encode(request.apiKey),
          request.apiKey.trim().length > 0 ? "api_key" : "none",
        ),
        ...(request.cliIdentity === false ? {} : resolveCustomCliHeaders(wireFamily)),
        ...(request.extraHeaders ?? {}),
      };
      const response = await probeFetch(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      const latencyMs = Date.now() - startedAt;
      if (!response.ok) {
        return {
          ok: false,
          latencyMs,
          statusCode: response.status,
          error: `Upstream rejected the connection test with HTTP ${response.status}`,
        };
      }
      // A body is nice to have but not required: some gateways answer `/models`
      // with an empty envelope. Read it defensively so a non-JSON body cannot
      // turn a successful reachability check into a failure.
      let modelCount: number | undefined;
      try {
        const payload = (await response.json()) as unknown;
        const entries = Array.isArray(payload)
          ? payload
          : isRecord(payload) && Array.isArray(payload["data"])
            ? payload["data"]
            : isRecord(payload) && Array.isArray(payload["models"])
              ? payload["models"]
              : undefined;
        if (entries) modelCount = entries.length;
      } catch {
        // Non-JSON success body: reachability already proven by the 2xx.
      }
      return {
        ok: true,
        latencyMs,
        statusCode: response.status,
        ...(modelCount === undefined ? {} : { modelCount }),
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : "Connection test failed",
      };
    } finally {
      outbound.release?.();
    }
  }

  /**
   * Fetches `/models` for every usable account of a provider and unions the
   * result into the provider-level catalog.
   *
   * Per account, not per provider: one vendor login may hold several keys,
   * each belonging to a group that serves a different model set. Each key's
   * answer is recorded on its own row (`provider_accounts.model_catalog`) and
   * the union still drives `models` / `/v1/models`, so the public contract is
   * unchanged while routing can tell which key may serve which model.
   *
   * A failing account does not abort the pass: its catalog is left as it was
   * (an unreadable answer proves nothing) and the remaining accounts still
   * sync. The first error is rethrown only when no account succeeded at all,
   * which preserves the single-account behavior operators already depend on.
   */
  async syncModels(tenantId: string, providerId: string): Promise<{ synced: number }> {
    const outbound = asOutboundBinding(await this.outboundFetchFor(tenantId, providerId));
    try {
      const discoveryFetch = asFetchLike(outbound.fetch);
      const requiresCredential = await this.discoveryNeedsCredential(providerId);
      const accounts = requiresCredential ? await this.usableAccounts(tenantId, providerId) : [];
      if (requiresCredential && accounts.length === 0) {
        throw new GatewayError(
          "invalid_request",
          409,
          `Model sync needs a usable (active, non-cooldown) ${providerId} account first`,
        );
      }
      // A credential-less provider (OpenCode Free) has no account to answer
      // for, so it runs once with an empty credential, exactly as before.
      const targets: ReadonlyArray<{ readonly id: string | null }> = accounts.length > 0
        ? accounts
        : [{ id: null }];
      let synced = 0;
      let anyCatalog = false;
      let firstError: unknown;
      for (const target of targets) {
        try {
          const secret = target.id === null ? "" : await this.accountSecret(providerId, target.id);
          const plan = await this.discoverModelsPlan(providerId, secret, discoveryFetch);
          if (plan === undefined) continue;
          if (plan.discovered.length === 0) {
            if (plan.replaceMode) {
              throw new GatewayError(
                "transport_unavailable",
                502,
                `Model discovery failed for ${providerId}: endpoint returned no usable models`,
              );
            }
            // A successful empty answer is a fact: this key serves nothing.
            if (target.id !== null) await this.writeAccountCatalog(target.id, []);
            anyCatalog = true;
            continue;
          }
          const result = await this.persistDiscoveredModels(
            providerId,
            plan.discovered,
            plan.resolve,
            plan.endpointOverrides,
            plan.baseUrl,
            plan.supportedWireFamilies,
            plan.replaceMode,
            // With no account to record a catalog, the run's own pair list is
            // the only truth available, so replacement providers must prune
            // here. Account-based runs defer pruning to the union below.
            target.id === null ? plan.replaceMode : false,
          );
          synced += result.synced;
          if (target.id !== null) {
            await this.writeAccountCatalog(target.id, result.pairs);
            anyCatalog = true;
          }
        } catch (error) {
          firstError ??= error;
        }
      }
      if (anyCatalog) {
        await this.pruneOrphanedModels(
          providerId,
          this.providerRegistry.modelDiscoveryMode(providerId) === "replace",
        );
      }
      if (firstError !== undefined && synced === 0 && !anyCatalog) {
        throw firstError instanceof GatewayError
          ? firstError
          : new GatewayError(
              "transport_unavailable",
              502,
              `Model discovery failed for ${providerId}: ${firstError instanceof Error ? firstError.message : "unknown error"}`,
            );
      }
      return { synced };
    } finally {
      outbound.release?.();
    }
  }

  /**
   * Syncs one account's key only.
   *
   * This is the operation the console exposes per account row: it records the
   * model set this credential answers for and leaves every sibling account's
   * catalog untouched, so keys that belong to different vendor groups can be
   * kept honest one at a time.
   */
  async syncAccountModels(
    tenantId: string,
    providerId: string,
    accountId: string,
  ): Promise<{ synced: number }> {
    const owned = await this.db
      .select({ id: providerAccounts.id })
      .from(providerAccounts)
      .where(
        and(
          eq(providerAccounts.id, accountId),
          eq(providerAccounts.providerId, providerId),
          or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, tenantId)),
        ),
      )
      .limit(1);
    if (owned.length === 0) {
      throw new GatewayError("invalid_request", 404, `provider account ${accountId} not found`);
    }
    const outbound = asOutboundBinding(await this.outboundFetchFor(tenantId, providerId));
    try {
      const discoveryFetch = asFetchLike(outbound.fetch);
      const secret = await this.accountSecret(providerId, accountId);
      const plan = await this.discoverModelsPlan(providerId, secret, discoveryFetch);
      if (plan === undefined) {
        throw new GatewayError(
          "transport_unavailable",
          502,
          `Model discovery is not configured for ${providerId}`,
        );
      }
      if (plan.discovered.length === 0 && plan.replaceMode) {
        throw new GatewayError(
          "transport_unavailable",
          502,
          `Model discovery failed for ${providerId}: endpoint returned no usable models`,
        );
      }
      const result = await this.persistDiscoveredModels(
        providerId,
        plan.discovered,
        plan.resolve,
        plan.endpointOverrides,
        plan.baseUrl,
        plan.supportedWireFamilies,
        plan.replaceMode,
        false,
      );
      await this.writeAccountCatalog(accountId, result.pairs);
      await this.pruneOrphanedModels(
        providerId,
        this.providerRegistry.modelDiscoveryMode(providerId) === "replace",
      );
      return { synced: result.synced };
    } finally {
      outbound.release?.();
    }
  }

  /** Whether the provider's roster requires a credential (registry flag, or a BYOK base URL). */
  private async discoveryNeedsCredential(providerId: string): Promise<boolean> {
    if (providerId === "xingchi") return true;
    if (await this.providerRegistry.resolveModelDiscovery(providerId)) {
      return this.providerRegistry.modelDiscoveryRequiresCredential(providerId);
    }
    const row = await this.loadProviderWireRow(providerId);
    return row?.baseUrl !== undefined;
  }

  /** Tenant-visible, enabled, non-cooling accounts, tenant-owned first. */
  private async usableAccounts(
    tenantId: string,
    providerId: string,
  ): Promise<ReadonlyArray<{ readonly id: string }>> {
    const rows = await this.db
      .select({ id: providerAccounts.id, tenantId: providerAccounts.tenantId, status: providerAccounts.status, cooldownUntil: providerAccounts.cooldownUntil })
      .from(providerAccounts)
      .where(
        and(
          eq(providerAccounts.providerId, providerId),
          or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, tenantId)),
        ),
      );
    const now = Date.now();
    return rows
      .filter(
        (row) =>
          row.status !== "disabled" &&
          (row.cooldownUntil === null || row.cooldownUntil.getTime() <= now),
      )
      .sort((left, right) => Number(right.tenantId !== null) - Number(left.tenantId !== null))
      .map((row) => ({ id: row.id }));
  }

  /** One account's decrypted credential, through the refresh-aware resolver. */
  private async accountSecret(providerId: string, accountId: string): Promise<string> {
    // The row's own provider id, not the caller's: a stale id passed through a
    // route would make the resolver reject a credential that is perfectly valid
    // for the row it belongs to.
    const rows = await this.db
      .select({ providerId: providerAccounts.providerId })
      .from(providerAccounts)
      .where(eq(providerAccounts.id, accountId))
      .limit(1);
    const providerForCredential = rows[0]?.providerId ?? providerId;
    const secret = await resolveCredentialForAccount(this.db, providerForCredential, accountId);
    return secret.secret ? new TextDecoder().decode(secret.secret) : "";
  }

  /**
   * Discovers the model set for one credential and describes how to persist
   * it. Registry-provided rosters and BYOK `/models` differ only here, so the
   * two sync entry points share one plan instead of duplicating the branches.
   */
  private async discoverModelsPlan(
    providerId: string,
    secret: string,
    discoveryFetch: FetchLike | undefined,
  ): Promise<DiscoveryPlan | undefined> {
    const replaceMode = this.providerRegistry.modelDiscoveryMode(providerId) === "replace";
    const providerRow = await this.loadProviderWireRow(providerId);
    if (providerId === "xingchi" && providerRow?.baseUrl && !["https://xingchiapi.com", "https://xingchiapi.com/v1", XINGCHI_API_BASE_URL].includes(providerRow.baseUrl.replace(/\/+$/, ""))) {
      throw new GatewayError("invalid_request",409,"Xingchi model discovery requires its official API endpoint");
    }
    const resolver = await this.providerRegistry.resolveModelDiscovery(providerId);
    if (resolver) {
      const requiresCredential = this.providerRegistry.modelDiscoveryRequiresCredential(providerId);
      const effectiveBaseUrl = providerId === "xingchi" ? XINGCHI_API_BASE_URL : providerRow?.baseUrl ?? providerBaseUrl(providerId);
      let discovered: readonly ModelDefinition[] | null;
      try {
        discovered = await resolver({
          baseUrl: effectiveBaseUrl,
          credential: requiresCredential ? secret : "",
          ...(discoveryFetch ? { fetcher: discoveryFetch } : {}),
        });
      } catch (error) {
        throw new GatewayError(
          "transport_unavailable",
          502,
          `Model discovery failed for ${providerId}: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      }
      if (!discovered || (providerId === "xingchi" && discovered.length === 0)) {
        throw new GatewayError(
          "transport_unavailable",
          502,
          `Model discovery failed for ${providerId}: endpoint returned no usable models`,
        );
      }
      const ctx = wireContextFrom(providerRow);
      return {
        discovered,
        resolve: (modelId) => resolveDiscoveredWire(modelId, ctx, undefined, this.defaultEndpoints),
        endpointOverrides: ctx.endpointPathsByWireFamily,
        // Freepi accepts a versioned discovery base but dispatches from the
        // bare origin. Don't strip /v1 from persisted endpoints in that case.
        baseUrl: providerId === "freepi" ? providerBaseUrl("freepi")
          : providerId === "xingchi" ? new URL(XINGCHI_API_BASE_URL).origin : effectiveBaseUrl,
        supportedWireFamilies: undefined,
        replaceMode,
      };
    }
    if (!providerRow?.baseUrl) return undefined;
    // An Anthropic-compatible root reads `x-api-key`, not bearer auth, and a
    // bare host needs its `/v1` segment before `/models` joins on. Both are
    // derived from the same wire profile dispatch uses, so auto-fetch behaves
    // identically for either flavor of custom provider.
    const wireProfile = resolveByokWireProfile(
      providerRow.wireFamilyDefault,
      providerRow.compatibilityProfile as CompatibilityProfile | null,
    );
    const modelsBaseUrl = modelDiscoveryBaseUrl(providerRow.baseUrl);
    let discovered: readonly ModelDefinition[] | null;
    try {
      discovered = await fetchOpenAICompatibleModels({
        baseUrl: modelsBaseUrl,
        providerId,
        headers: {
          ...authHeaders(
            wireProfile.authHeaderShape,
            new TextEncoder().encode(secret),
            "api_key",
          ),
        },
        ...(discoveryFetch ? { fetcher: discoveryFetch as typeof fetch } : {}),
      });
    } catch (error) {
      throw new GatewayError(
        "transport_unavailable",
        502,
        `Model discovery failed for ${providerId}: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
    if (!discovered) {
      throw new GatewayError(
        "transport_unavailable",
        502,
        `Model discovery failed for ${providerId}: endpoint returned no usable models`,
      );
    }
    const ctx = wireContextFrom(providerRow);
    return {
      discovered,
      resolve: (modelId) => resolveDiscoveredWire(modelId, ctx, undefined, this.defaultEndpoints),
      endpointOverrides: ctx.endpointPathsByWireFamily,
      baseUrl: providerRow.baseUrl ?? undefined,
      // The generic `/models` fetch guesses a wire from the model id; the
      // row's own profile is what the adapter will enforce, so it decides
      // which guess is admissible.
      supportedWireFamilies: wireProfile.supportedWireFamilies,
      replaceMode,
    };
  }

  /** Persists one account's own model slice; the routing gate reads this. */
  private async writeAccountCatalog(
    accountId: string,
    pairs: readonly AccountCatalogPair[],
  ): Promise<void> {
    const syncedAt = new Date().toISOString();
    const catalog: AccountModelCatalogEntry[] = [];
    const seen = new Set<string>();
    for (const pair of pairs) {
      if (seen.has(pair.modelId)) continue;
      seen.add(pair.modelId);
      catalog.push({
        modelId: pair.modelId,
        endpointPath: pair.endpointPath,
        wireFamily: pair.wireFamily,
        syncedAt,
      });
    }
    await this.db
      .update(providerAccounts)
      .set({ modelCatalog: catalog })
      .where(eq(providerAccounts.id, accountId));
  }

  private async persistDiscoveredModels(
    providerId: string,
    discoveredModels: readonly (string | ModelDefinition)[],
    resolve: (modelId: string) => DiscoveredModelWire,
    endpointOverrides?: Partial<Record<WireFamily, string>>,
    baseUrl?: string,
    supportedWireFamilies?: readonly WireFamily[],
    replaceMode = false,
    // Pruning is skipped when several accounts are synced in one pass: the
    // union of every catalog decides what is orphaned, and that decision is
    // made once by `pruneOrphanedModels`, not once per account.
    prune = replaceMode,
  ): Promise<{ synced: number; pairs: AccountCatalogPair[] }> {
    // Static definitions are the injected bundled catalog; the probing service
    // and the console store are both handed the same startup-built map.
    const staticDefinitions: readonly ModelDefinition[] =
      this.bundledModelCatalog.get(providerId) ?? [];
    const staticEndpoints: Partial<Record<WireFamily, string>> = {};
    for (const definition of staticDefinitions) {
      staticEndpoints[definition.wireFamily] ??= definition.endpointPath;
    }
    // Fetch only adds genuinely new models: an id the builtin catalog
    // already owns stays exactly one (builtin) row instead of gaining a
    // discovered shadow that confuses pickers and deletes.
    const builtinIds = replaceMode ? new Set<string>() : new Set(staticDefinitions.map((definition) => definition.modelId));
    const manualIds = replaceMode
      ? new Set((await this.db.select({ modelId: models.modelId }).from(models).where(
          and(eq(models.providerId, providerId), eq(models.source, "manual")),
        )).map((row) => row.modelId))
      : new Set<string>();
    // `(modelId, endpointPath)` is the row identity, so a corrected wire family
    // lands on a *new* row and would leave the old one behind as a dead route.
    // Collect this run's pairs and drop the provider's superseded discovered
    // rows for the same ids afterwards.
    const resolvedPairs: AccountCatalogPair[] = [];
    const rows: Array<typeof models.$inferInsert> = [];
    // `(modelId, endpointPath)` is the row identity and the upsert's conflict
    // target, so a listing that repeats a pair (the bespoke discoveries return
    // raw upstream ids) would make a multi-row `ON CONFLICT DO UPDATE` fail with
    // "cannot affect row a second time". Keep the first row per pair, as the
    // builtin seeder does, so one statement can carry a whole chunk.
    const seenPairs = new Set<string>();
    for (const item of discoveredModels) {
      const modelId = typeof item === "string" ? item : item.modelId;
      const resolved = resolve(modelId);
      const discDef = typeof item === "string" ? undefined : item;
      const { wireFamily, endpointPath } = applyDiscoveredWire({
        resolvedWireFamily: resolved.wireFamily,
        resolvedEndpointPath: resolved.endpointPath,
        ...(discDef !== undefined
          ? { discoveredWireFamily: discDef.wireFamily, discoveredEndpointPath: discDef.endpointPath }
          : {}),
        staticEndpoints,
        ...(endpointOverrides !== undefined ? { endpointOverrides } : {}),
        ...(supportedWireFamilies !== undefined ? { supportedWireFamilies } : {}),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
      });
      // Every id the account answered for lands in the catalog, including the
      // ones the `models` table already owns as builtin/manual rows: the
      // catalog answers "can this key serve it", which is independent of which
      // row describes it.
      resolvedPairs.push({ modelId, endpointPath, wireFamily });
      // The catalog is recorded before the builtin/manual skip so a key that
      // serves a bundled model still proves it.
      if (builtinIds.has(modelId)) continue;
      if (manualIds.has(modelId)) continue;
      const pairKey = `${modelId}\u0000${endpointPath}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      const knownDefinition = replaceMode ? undefined : staticDefinitions.find((definition) => definition.modelId === modelId);
      const sourceUpdatedAt = new Date();
      const metadata = {
        contextLimit: knownDefinition?.contextLimit ?? discDef?.contextLimit ?? null,
        outputLimit: knownDefinition?.outputLimit ?? discDef?.outputLimit ?? null,
        modalities: knownDefinition?.modalities ?? discDef?.modalities ?? null,
        reasoning: knownDefinition?.reasoning ?? discDef?.reasoning ?? false,
        toolCall: knownDefinition?.toolCall ?? discDef?.toolCall ?? false,
        webSearch: knownDefinition?.webSearch ?? discDef?.webSearch ?? false,
        cost: modelsDevCatalog.costFor(providerId, modelId),
      };
      rows.push({
        providerId,
        modelId,
        wireFamily,
        endpointPath,
        ...metadata,
        source: "discovered",
        sourceUpdatedAt,
        enabled: true,
      });
    }
    // One statement per chunk (500, the account-health batch step) instead of
    // one round-trip per row. `excluded.*` reads the proposed row, so the update
    // set is the same columns the per-row upsert wrote.
    const persist = async (db: typeof this.db): Promise<void> => {
      for (let offset = 0; offset < rows.length; offset += 500) {
        await db
          .insert(models)
          .values(rows.slice(offset, offset + 500))
          .onConflictDoUpdate({
            target: [models.providerId, models.modelId, models.endpointPath],
            set: {
              ...(replaceMode ? { wireFamily: sql`excluded.wire_family` } : {}),
              contextLimit: sql`excluded.context_limit`,
              outputLimit: sql`excluded.output_limit`,
              modalities: sql`excluded.modalities`,
              reasoning: sql`excluded.reasoning`,
              toolCall: sql`excluded.tool_call`,
              webSearch: sql`excluded.web_search`,
              cost: sql`excluded.cost`,
              source: sql`'discovered'`,
              sourceUpdatedAt: sql`excluded.source_updated_at`,
            },
            ...(replaceMode ? { setWhere: ne(models.source, "manual") } : {}),
          });
      }
      if (replaceMode && prune) {
        const autoSource = or(eq(models.source, "builtin"), eq(models.source, "discovered"));
        const keepLivePairs = resolvedPairs.length === 0
          ? undefined
          : sql`(${models.modelId}, ${models.endpointPath}) NOT IN (${sql.join(
              resolvedPairs.map((pair) => sql`(${pair.modelId}, ${pair.endpointPath})`),
              sql`, `,
            )})`;
        await db.delete(models).where(and(
          eq(models.providerId, providerId),
          autoSource,
          ...(keepLivePairs === undefined ? [] : [keepLivePairs]),
        ));
        return;
      }
      if (!prune || resolvedPairs.length === 0) return;
      const pairs = resolvedPairs.map((pair) => sql`(${pair.modelId}, ${pair.endpointPath})`);
      const ids = resolvedPairs.map((pair) => pair.modelId);
      await db.delete(models).where(and(
        eq(models.providerId, providerId),
        eq(models.source, "discovered"),
        sql`${models.modelId} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`,
        sql`(${models.modelId}, ${models.endpointPath}) NOT IN (${sql.join(pairs, sql`, `)})`,
      ));
    };
    if (replaceMode) await this.db.transaction((tx) => persist(tx));
    else await persist(this.db);
    return { synced: rows.length, pairs: resolvedPairs };
  }

  /**
   * Deletes auto rows no account lists any more.
   *
   * Runs only once at least one account carries a catalog; a provider whose
   * accounts have never been synced keeps its existing provider-level rows
   * untouched (empty catalog = "unknown", not "serves nothing").
   */
  private async pruneOrphanedModels(
    providerId: string,
    includeBuiltin: boolean,
  ): Promise<void> {
    const accountRows = await this.db
      .select({ catalog: providerAccounts.modelCatalog })
      .from(providerAccounts)
      .where(eq(providerAccounts.providerId, providerId));
    const keep = new Set<string>();
    let anyCatalog = false;
    for (const row of accountRows) {
      for (const entry of parseAccountModelCatalog(row.catalog)) {
        anyCatalog = true;
        keep.add(`${entry.modelId}\u0000${entry.endpointPath}`);
      }
    }
    if (!anyCatalog) return;
    const sources = includeBuiltin ? ["builtin", "discovered"] : ["discovered"];
    const autoRows = await this.db
      .select({ id: models.id, modelId: models.modelId, endpointPath: models.endpointPath })
      .from(models)
      .where(and(eq(models.providerId, providerId), inArray(models.source, sources)));
    // Identity is `(model, route)`: a corrected wire family lands on a new row
    // and leaves the old pair behind, so pruning by id alone would keep a dead
    // route forever.
    const orphaned = autoRows
      .filter((row) => !keep.has(`${row.modelId}\u0000${row.endpointPath}`))
      .map((row) => row.id);
    if (orphaned.length === 0) return;
    await this.db.delete(models).where(inArray(models.id, orphaned));
  }

  /**
   * Batched provider-wide probe: `modelIds[0]` runs sequentially (it warms
   * OAuth token caches and connection pools for the provider), the rest run
   * with `Promise.allSettled` bounded to `PROBE_CONCURRENCY`. Any per-model
   * failure is captured in its own result entry; the batch never rejects.
   */
  async probeAllModels(
    tenantId: string,
    providerId: string,
    modelIds: readonly string[],
  ): Promise<ProbeAllModelsResult> {
    const results: Array<ProbeAllModelsResult["results"][number]> = [];
    const [firstModelId, ...restModelIds] = modelIds;
    if (firstModelId === undefined) return { providerId, results };

    // Every model is dialed for real, including on an egress-scoped provider.
    // The old shortcut read the published catalog once and reported a listing
    // for the whole batch, which answered a different question than the button
    // asks and left the console rendering a state that was not "generated" or
    // "refused". One model, one completion, one verdict.
    const runOne = async (modelId: string): Promise<void> => {
      const outcome = await this.probeModel(tenantId, providerId, { modelId });
      results.push({
        modelId,
        ok: outcome.ok,
        latencyMs: outcome.latencyMs,
        ...(outcome.error ? { error: outcome.error } : {}),
      });
    };

    await runOne(firstModelId);
    for (let offset = 0; offset < restModelIds.length; offset += PROBE_CONCURRENCY) {
      const batch = restModelIds.slice(offset, offset + PROBE_CONCURRENCY);
      await Promise.allSettled(batch.map((modelId) => runOne(modelId)));
    }
    return { providerId, results };
  }
  /**
   * Probes every probeable account of a provider in bounded batches.
   *
   * `disabled` accounts are skipped: a probe cannot say anything useful about
   * an account an operator (or the health machine) already turned off, and
   * they add real upstream traffic for a verdict nobody acts on. `cooldown`
   * accounts stay in the set — probing is how an operator finds out whether
   * the cooldown is still deserved.
   *
   * Batches run sequentially and each batch settles before the next starts, so
   * at most `PROBE_ACCOUNT_CONCURRENCY` upstream turns exist at once. Results
   * keep one entry per probed account, in the order the accounts were read.
   */
  async probeAllAccounts(
    tenantId: string,
    providerId: string,
    request: ProbeModelRequest,
  ): Promise<ProbeAllAccountsResult> {
    const accounts = await this.db
      .select({ id: providerAccounts.id })
      .from(providerAccounts)
      .where(
        and(
          eq(providerAccounts.providerId, providerId),
          or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, tenantId)),
          ne(providerAccounts.status, "disabled"),
        ),
      );
    const results: ProbeModelResult[] = [];
    for (let offset = 0; offset < accounts.length; offset += PROBE_ACCOUNT_CONCURRENCY) {
      const batch = accounts.slice(offset, offset + PROBE_ACCOUNT_CONCURRENCY);
      const settled = await Promise.all(
        batch.map(async (account) => {
          const result = await this.probeModel(tenantId, providerId, {
            ...request,
            accountId: account.id,
          });
          // No health write here: this used to regex the model's own answer text
          // for "202" and degrade the account on a match. A probe that genuinely
          // fails already reports through `recordAccountFailure`, which classifies
          // the real status; matching answer text is not a health signal.
          return { ...result, accountId: account.id };
        }),
      );
      results.push(...settled);
    }
    return { providerId, modelId: request.modelId, results };
  }
}
