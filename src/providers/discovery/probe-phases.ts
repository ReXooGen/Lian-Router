/**
 * Phase helpers extracted from `ProviderProbingService.probeModel`.
 *
 * `probeModel` stays the orchestrator: it loads the provider snapshot once and
 * then runs these phases in order — resolve the wire target, select a
 * health-filtered account, resolve an adapter, load the tenant's probe
 * preferences, build the canonical request, dispatch (still inline: it owns the
 * `events`/`ttfbMs`/`capturedRequest` mutations), record account health, and
 * compute the verdict. The pure stream helpers (`extractSample`,
 * `hasMeaningfulOutput`) and the provider-row → wire-context mapping live here
 * too; the mapping is shared with `syncModels`.
 */
import { and, eq, isNull, or } from "drizzle-orm";
import type { LianRouterDatabase } from "../../persistence/postgres";
import { consoleSettings, models, providerAccounts } from "../../persistence/schema";
import type {
  CanonicalEvent,
  CanonicalRequest,
  SourceSurface,
  UsageRecord,
  WireFamily,
} from "../../transport/canonical-model";
import type { CompatibilityProfile } from "../provider-metadata";
import type { ProbeModelRequest } from "./discovery-types";
import {
  constrainWireFamily,
  discoveryPathsFor,
  resolveDiscoveredWire,
  staticEndpointForWire,
  supportedWireFamiliesForProvider,
  type ProviderWireContext,
} from "./probe-wire";
import { accountCatalogModelIds, accountServesModel } from "./account-catalog";
import { OpenAICompatibleAdapter } from "../compatible-adapter";
import { resolveByokWireProfile, stripEndpointBasePath } from "../operations/byok-wire-profile";
import { recordAccountFailure, recordAccountSuccess } from "../operations/account-health-service";
import { classifyUpstreamFailure } from "../../transport/failure-policy";
import { GatewayError, type GatewayErrorOrigin } from "../../transport/gateway-error";
import type {
  ModelDefinition,
  ProviderAdapter,
  ProviderId,
  ProviderRegistry,
} from "../provider-registry";

/**
 * The provider row columns `loadProviderWireRow` selects, shared by the phases
 * so one row shape serves wire resolution, the account gate, and the
 * custom-adapter fallback.
 */
export interface ProbeProviderRow {
  readonly baseUrl: string | null;
  readonly wireFamilyDefault: WireFamily | null;
  readonly compatibilityProfile: unknown;
  readonly requiresAccount: boolean;
}

/**
 * Maps a provider row onto the wire-resolution context. Nullable columns
 * normalize to `undefined` so the resolver's `??` layering applies.
 */
export function wireContextFrom(
  row: { wireFamilyDefault: WireFamily | null; compatibilityProfile: unknown } | undefined,
): ProviderWireContext {
  return {
    wireFamilyDefault: (row?.wireFamilyDefault as WireFamily | undefined) ?? undefined,
    endpointPathsByWireFamily: (row?.compatibilityProfile as CompatibilityProfile | null)
      ?.endpoint_paths_by_wire_family as Partial<Record<WireFamily, string>> | undefined,
    modelWireFamilies: (row?.compatibilityProfile as CompatibilityProfile | null)
      ?.model_wire_families as
      ReadonlyArray<{ pattern: string; wire_family: WireFamily }> | undefined,
  };
}

/** Best-effort visible text extracted from a probe's streamed content deltas, capped for display. */
export function extractSample(events: readonly CanonicalEvent[]): string | undefined {
  let text = "";
  for (const event of events) {
    if (event.type === "content_delta" && event.content.kind === "text")
      text += event.content.text;
  }
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 200) : undefined;
}

export function hasMeaningfulOutput(events: readonly CanonicalEvent[]): boolean {
  return events.some((event) => {
    if (event.type === "tool_call_delta") return true;
    // A non-empty vector is the embeddings route's whole output.
    if (event.type === "embedding") return event.embedding.length > 0;
    if (event.type !== "content_delta") return false;
    const content = event.content;
    if (content.kind === "text" || content.kind === "refusal")
      return content.text.trim().length > 0;
    if (content.kind === "reasoning")
      return typeof content.summary === "string" && content.summary.trim().length > 0;
    return false;
  });
}

/** Resolved wire target for one probe: family, endpoint path, canonical surface. */
export interface ProbeTarget {
  readonly wireFamily: WireFamily;
  readonly endpointPath: string;
  readonly sourceSurface: SourceSurface;
}

/**
 * Phase 1 — resolve which wire family and endpoint path the probe dispatches
 * to. The provider's own contract decides which wires are reachable at all (the
 * adapter rejects anything else with `capability_unsupported`), so a stored
 * row, a bundled catalog row, or a discovery guess naming an unserved family
 * can only produce a 400; the resolved family is constrained to the contract
 * and a corrected family recomputes its endpoint.
 */
export async function resolveProbeTarget(args: {
  readonly db: LianRouterDatabase;
  readonly bundledModelCatalog: ReadonlyMap<string, readonly ModelDefinition[]>;
  readonly defaultEndpoints: Record<WireFamily, string>;
  readonly providerId: string;
  readonly modelId: string;
  readonly request: ProbeModelRequest;
  readonly providerWireRow: ProbeProviderRow | undefined;
}): Promise<ProbeTarget> {
  const { db, bundledModelCatalog, defaultEndpoints, providerId, modelId, request, providerWireRow } =
    args;
  const declaredFamilies = supportedWireFamiliesForProvider(
    providerId,
    providerWireRow?.wireFamilyDefault,
    providerWireRow?.compatibilityProfile,
  );
  // Operator profile > the provider's own bundled catalog (cline serves chat
  // from `/chat/completions`; the generic `/v1/…` default would join into an
  // unreachable path and surface as upstream 404) > probe map > generic
  // default. A custom provider's operator-entered base may already carry
  // `/v1`, so the resolved path is stripped to avoid `/v1/v1/messages`.
  const endpointForFamily = (family: WireFamily): string => {
    const profile = providerWireRow?.compatibilityProfile as CompatibilityProfile | null;
    const ep =
      profile?.endpoint_paths_by_wire_family?.[family] ??
      staticEndpointForWire(bundledModelCatalog, providerId, family) ??
      discoveryPathsFor(providerId)?.[family];
    return stripEndpointBasePath(
      ep ?? defaultEndpoints[family] ?? "/v1/chat/completions",
      providerWireRow?.baseUrl ?? undefined,
    );
  };

  let wireFamily: WireFamily;
  let endpointPath: string;
  if (request.wireFamily) {
    wireFamily = request.wireFamily as WireFamily;
    endpointPath = endpointForFamily(wireFamily);
  } else {
    const staticDef = bundledModelCatalog
      .get(providerId)
      ?.find(
        (def) => def.modelId === modelId && (!request.route || def.endpointPath === request.route),
      );
    if (staticDef) {
      wireFamily = staticDef.wireFamily;
      endpointPath = staticDef.endpointPath;
    } else {
      const existing = await db
        .select({ wireFamily: models.wireFamily, endpointPath: models.endpointPath })
        .from(models)
        .where(
          request.route
            ? and(
                eq(models.providerId, providerId),
                eq(models.modelId, modelId),
                eq(models.endpointPath, request.route),
              )
            : and(eq(models.providerId, providerId), eq(models.modelId, modelId)),
        )
        .limit(1);
      if (existing[0]) {
        wireFamily = existing[0].wireFamily as WireFamily;
        endpointPath = existing[0].endpointPath;
      } else {
        const ctx = wireContextFrom(providerWireRow);
        const resolved = resolveDiscoveredWire(
          modelId,
          ctx,
          discoveryPathsFor(providerId),
          defaultEndpoints,
        );
        wireFamily = resolved.wireFamily;
        endpointPath = resolved.endpointPath;
      }
    }
  }
  // A stored row is a cache of the derivation, not an authority: a row written
  // before the provider's contract was respected (or by a hand edit) names a
  // wire the adapter refuses. The contract wins and the endpoint is recomputed
  // for the family it selected, so the probe reports the provider's real shape
  // instead of an opaque `capability_unsupported` 400. Re-sync to rewrite the row.
  const contracted = constrainWireFamily(wireFamily, declaredFamilies);
  if (contracted.corrected) {
    wireFamily = contracted.wireFamily;
    endpointPath = endpointForFamily(wireFamily);
  }
  const sourceSurface: SourceSurface = wireFamily === "native" ? "chat" : wireFamily;
  return { wireFamily, endpointPath, sourceSurface };
}

/**
 * The accounts a probe may use, in the order they should be tried.
 *
 * The failure arm carries `reason` because the three ways a probe can find no
 * account are genuinely different operator actions — the provider has no
 * account at all, every account is parked, or every account that is healthy
 * serves a different model set. Collapsing them into one sentence is how an
 * operator ends up re-reading a catalog that was never the problem.
 */
export type ProbeAccountSelection =
  | { readonly ok: true; readonly accountIds: readonly string[]; readonly accountId: string | undefined }
  | { readonly ok: false; readonly reason: ProbeAccountUnavailableReason; readonly error: string };

/** Why a probe could not be given an account to run as. */
export type ProbeAccountUnavailableReason = "no_account" | "all_unusable" | "catalog_miss";

/**
 * How many usable accounts one probe may try.
 *
 * A probe is an operator action against a pooled provider, and a pooled
 * provider can hold accounts the upstream has already restricted — CodeBuddy
 * answers those with 403 `11140` "account has been restricted" for *every*
 * model. Picking only the first usable row made the probe report a provider
 * fault while thousands of healthy accounts sat unused, and the restricted row
 * was only parked after the probe had already failed. Trying a few rows turns
 * that into the same failover live traffic performs.
 */
const PROBE_ACCOUNT_ATTEMPTS = 12;

/**
 * The prompt this account's credential needs prepended to a request.
 *
 * Null/empty inherits the provider prompt, which the probe does not otherwise
 * read — a probe must reproduce live dispatch, and live dispatch stamps the
 * account override before sending. Without this, a group gated on a client
 * fingerprint (xingchi's Claude models) reports a 403 that only the probe sees.
 */
export async function loadAccountSystemPrompt(
  db: LianRouterDatabase,
  accountId: string,
): Promise<string | undefined> {
  const rows = await db
    .select({ systemPrompt: providerAccounts.systemPrompt })
    .from(providerAccounts)
    .where(eq(providerAccounts.id, accountId))
    .limit(1);
  const value = rows[0]?.systemPrompt;
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * Phase 2 — pick the accounts the probe runs as. Snapshot-equivalent health
 * filtering: disabled accounts and live cooldowns never route, so probes must
 * not select them either. Tenant-owned accounts win over shared global ones.
 */
export async function selectProbeAccount(args: {
  readonly db: LianRouterDatabase;
  readonly tenantId: string;
  readonly providerId: string;
  /** The model the probe will dial. Required: the catalog gate is a per-model
   * question, and a probe that skips it dials an account live routing would
   * never choose. */
  readonly modelId: string | undefined;
  readonly requestedAccountId: string | undefined;
  readonly requiresAccount: boolean;
}): Promise<ProbeAccountSelection> {
  const { db, tenantId, providerId, modelId, requestedAccountId, requiresAccount } = args;
  const accountRows = requiresAccount
    ? await db
        .select({
          id: providerAccounts.id,
          tenantId: providerAccounts.tenantId,
          credentialKind: providerAccounts.credentialKind,
          status: providerAccounts.status,
          cooldownUntil: providerAccounts.cooldownUntil,
          lastErrorAt: providerAccounts.lastErrorAt,
          consecutiveFailures: providerAccounts.consecutiveFailures,
          modelCatalog: providerAccounts.modelCatalog,
        })
        .from(providerAccounts)
        .where(
          and(
            eq(providerAccounts.providerId, providerId),
            or(isNull(providerAccounts.tenantId), eq(providerAccounts.tenantId, tenantId)),
            ...(requestedAccountId ? [eq(providerAccounts.id, requestedAccountId)] : []),
          ),
        )
    : [];
  const now = Date.now();
  const healthyAccounts = accountRows.filter(
    (row) =>
      row.status !== "disabled" &&
      (row.cooldownUntil === null || row.cooldownUntil.getTime() <= now),
  );
  // Same predicate `route-catalog.ts` uses, so a probe and live routing can
  // never disagree about which accounts may serve this model.
  const usableAccounts = (
    modelId === undefined
      ? healthyAccounts
      : healthyAccounts.filter((row) => accountServesModel(row.modelCatalog, modelId))
  ).sort((left, right) => {
    // An account that positively lists the model outranks one whose catalog is
    // empty. `accountServesModel` treats an empty catalog as "serves anything"
    // for back-compat with rows that were never synced, but that is a guess,
    // and a guess must not be dialed before an account that states the fact.
    // Without this a stale empty-catalog row sorted first and the probe spent
    // its failover budget on accounts the vendor does not serve the model from.
    if (modelId !== undefined) {
      const leftLists = accountCatalogModelIds(left.modelCatalog).includes(modelId);
      const rightLists = accountCatalogModelIds(right.modelCatalog).includes(modelId);
      const listingRank = Number(rightLists) - Number(leftLists);
      if (listingRank !== 0) return listingRank;
    }
    // Tenant-owned rows win over shared ones, then the least-recently-failed
    // and least-failed rows: a pooled provider can hold many accounts the
    // upstream has already restricted, and always starting from the same
    // head kept re-probing the blocked ones.
    const tenantRank = Number(right.tenantId !== null) - Number(left.tenantId !== null);
    if (tenantRank !== 0) return tenantRank;
    const leftFailedAt = left.lastErrorAt?.getTime() ?? 0;
    const rightFailedAt = right.lastErrorAt?.getTime() ?? 0;
    if (leftFailedAt !== rightFailedAt) return leftFailedAt - rightFailedAt;
    return left.consecutiveFailures - right.consecutiveFailures;
  });
  const accountIds = (
    requestedAccountId !== undefined
      ? [requestedAccountId]
      : usableAccounts.slice(0, PROBE_ACCOUNT_ATTEMPTS).map((row) => row.id)
  );
  const accountId = accountIds[0];
  if (!accountId && requiresAccount) {
    // Three different situations, three different sentences. "No account" and
    // "every account parked" were already distinct; the third — healthy
    // accounts that simply do not list this model — used to collapse into the
    // second, sending the operator to wait out a cooldown that never ran.
    if (accountRows.length === 0) {
      return {
        ok: false,
        reason: "no_account",
        error: "No account configured for this provider yet — add one before probing a model.",
      };
    }
    if (healthyAccounts.length === 0) {
      return {
        ok: false,
        reason: "all_unusable",
        error: "All configured accounts for this provider are disabled or cooling down.",
      };
    }
    return {
      ok: false,
      reason: "catalog_miss",
      error:
        modelId === undefined
          ? "No usable account for this provider is currently routable."
          : `No account's model catalog lists '${modelId}' — sync this provider's models, then probe again.`,
    };
  }
  return { ok: true, accountIds, accountId };
}

/**
 * Phase 3 — resolve the adapter that dispatches the probe. Custom/BYOK
 * providers (e.g. infercrot) have no bundled adapter but carry a baseUrl; fall
 * back to the generic OpenAI-compatible adapter so probe/dispatch still works.
 * The low-level compatible adapter is used directly to avoid importing concrete
 * integrations from discovery (which would violate the provider-architecture
 * layering test). `loadOne` returning `undefined` means "no bundled adapter";
 * a throw is a registry failure and propagates rather than being reported as
 * "no adapter registered".
 */
export async function resolveProbeAdapter(args: {
  readonly providerRegistry: ProviderRegistry;
  readonly providerId: string;
  readonly providerWireRow: ProbeProviderRow | undefined;
}): Promise<ProviderAdapter | undefined> {
  const { providerRegistry, providerId, providerWireRow } = args;
  let adapter = await providerRegistry.loadOne(providerId);
  if (!adapter) {
    try {
      if (providerWireRow?.baseUrl) {
        const wireProfile = resolveByokWireProfile(
          providerWireRow.wireFamilyDefault,
          providerWireRow.compatibilityProfile as CompatibilityProfile | null,
        );
        const compatibilityProfile = providerWireRow.compatibilityProfile as CompatibilityProfile | null;
        adapter = new OpenAICompatibleAdapter({
          provider_id: providerId as ProviderId,
          base_url: providerWireRow.baseUrl,
          authentication_header_shape: wireProfile.authHeaderShape,
          endpoint_paths_by_wire_family: wireProfile.endpointPathsByWireFamily,
          supported_wire_families: wireProfile.supportedWireFamilies,
          ...(compatibilityProfile?.force_stream === true ? { force_stream: true } : {}),
          ...(compatibilityProfile?.prompt_caching === false ? { supports_prompt_caching: false } : {}),
        });
      }
    } catch {
      // Custom adapter resolution failures safely fall through to unconfigured provider response.
    }
  }
  return adapter;
}

/** The reasoning shape a Responses-wire probe carries. */
export interface ProbeReasoning {
  effort: "minimal" | "low" | "medium" | "high" | "xhigh";
  summary_mode: "auto" | "concise" | "detailed";
}

/**
 * Output budget a probe asks for.
 *
 * A probe only has to prove the model answers, but on the Responses wire
 * `max_output_tokens` also bounds the reasoning pass: a model handed 1024
 * tokens of room thinks until it hits the cap instead of stopping at the one
 * sentence the prompt asks for. That budget was the dominant cost on xingchi's
 * `gpt-6.1-sol` / `gpt-6-astra` probes (~90-117 s measured locally and on the
 * VPS). 32 tokens is enough for a short identity answer and ends the run early
 * when the model would rather keep thinking — `computeProbeVerdict` already
 * counts a `length`-capped run that produced reasoning as a pass, so a
 * reasoning model that never reaches visible text is still reported as working.
 */
export const PROBE_MAX_OUTPUT_TOKENS = 32;

/**
 * Effort a probe asks for when the caller names none.
 *
 * `medium` was the old default and asked a reasoning model for a full
 * deliberation pass to answer "what model are you". `minimal` is the canonical
 * floor; the wire encoder clamps it to whatever the model actually serves
 * (`gpt-6*` has no `minimal`, so it lands on `low`), which is still an order of
 * magnitude cheaper than `medium`. An explicit `reasoningEffort` on the probe
 * request still wins.
 */
export const PROBE_DEFAULT_REASONING_EFFORT = "minimal" as const;

/** Tenant probe preferences that shape the request and telemetry. */
export interface ProbePreferences {
  readonly probeReasoning: ProbeReasoning | undefined;
  readonly payloadCaptureEnabled: boolean;
}

/**
 * Phase 4 — load the tenant's probe preferences. Global Responses reasoning
 * mode defaults to `detailed` (not hard-coded probe/v1). When the probed model
 * is a Responses wire (muse-spark etc) the summary is forced to the tenant's
 * preference.
 */
export async function loadProbePreferences(args: {
  readonly db: LianRouterDatabase;
  readonly tenantId: string;
  readonly wireFamily: WireFamily;
  readonly request: ProbeModelRequest;
}): Promise<ProbePreferences> {
  const { db, tenantId, wireFamily, request } = args;
  let probeReasoning: ProbeReasoning | undefined;
  let payloadCaptureEnabled = false;
  try {
    const rows = await db
      .select({ preferences: consoleSettings.preferences })
      .from(consoleSettings)
      .where(eq(consoleSettings.tenantId, tenantId))
      .limit(1);
    const preferences = rows[0]?.preferences;
    const raw = preferences?.responsesReasoningSummary;
    const mode: "auto" | "concise" | "detailed" =
      raw === "auto" || raw === "concise" || raw === "detailed" ? raw : "detailed";
    // Same factory default as dispatch's `isPayloadCaptureEnabled`: an absent
    // settings row means bounded capture, an explicit `none` wins. The probe
    // must agree with live traffic or the drawer shows bodies for one path and
    // dashes for the other.
    payloadCaptureEnabled = (preferences?.telemetryPayloads ?? "bounded") === "bounded";
    if (wireFamily === "responses") {
      probeReasoning = {
        effort: request.reasoningEffort ?? PROBE_DEFAULT_REASONING_EFFORT,
        summary_mode: mode,
      };
    }
  } catch {
    if (wireFamily === "responses") {
      probeReasoning = {
        effort: request.reasoningEffort ?? PROBE_DEFAULT_REASONING_EFFORT,
        summary_mode: "detailed",
      };
    }
  }
  return { probeReasoning, payloadCaptureEnabled };
}

/**
 * Phase 5 — build the canonical probe request. The probe prompt must pass every
 * provider's content-policy review (a bare "hi" trips CodeBuddy's 11140 safety
 * filter) AND produce a useful sample: ask the model to identify itself and
 * state its knowledge cutoff, which both proves a live text response and
 * surfaces a small diagnostic sample in the probe result.
 */
export function buildProbeCanonicalRequest(args: {
  readonly modelId: string;
  readonly request: ProbeModelRequest;
  readonly probeReasoning: ProbeReasoning | undefined;
  readonly sourceSurface: SourceSurface;
  readonly wireFamily?: WireFamily;
}): CanonicalRequest {
  const { modelId, request, probeReasoning, sourceSurface, wireFamily } = args;
  // An embeddings probe is one short input, not a chat turn: the wire carries
  // no messages, and a chat-shaped body would be rejected upstream.
  if (wireFamily === "embeddings") {
    return {
      model: modelId,
      messages: [],
      generation_controls: {},
      stream: false,
      source_surface: "embeddings",
      embedding_input: request.prompt ?? "ping",
    };
  }
  return {
    model: modelId,
    messages: [
      {
        role: "user",
        content: [
          {
            kind: "text",
            text:
              request.prompt ??
              "What model are you, and what is your knowledge cutoff date? Answer in one sentence.",
          },
        ],
      },
    ],
    generation_controls: {
      max_tokens: request.maxOutputTokens ?? PROBE_MAX_OUTPUT_TOKENS,
      max_output_tokens: request.maxOutputTokens ?? PROBE_MAX_OUTPUT_TOKENS,
      temperature: 0.2,
    },
    ...(probeReasoning ? { reasoning: probeReasoning as never } : {}),
    stream: request.stream ?? false,
    source_surface: sourceSurface,
  };
}

/**
 * Phase 7 — mirror the probe's outcome onto the account's health machine. A
 * probe that fails against a real account carries the same health signal as
 * live traffic (quota exhaustion, dead credentials): record it so the account
 * cools down / disables instead of staying green while every probe fails.
 * Non-mutating categories (unknown, degraded) are no-ops inside
 * `recordAccountFailure`; this never throws. A successful probe proves the
 * account works, so recover it symmetrically (a degraded account flips back to
 * active instead of staying stale).
 */
export async function recordProbeHealth(args: {
  readonly db: LianRouterDatabase;
  readonly invalidator: { invalidate(): unknown } | undefined;
  readonly accountId: string | undefined;
  readonly dispatchError: unknown;
  readonly modelId: string;
  readonly upstreamStatusCode: number | undefined;
}): Promise<void> {
  const { db, invalidator, accountId, dispatchError, modelId, upstreamStatusCode } = args;
  if (dispatchError !== undefined && accountId) {
    const failureEvidence = {
      ...classifyUpstreamFailure(dispatchError),
      modelId,
      ...(upstreamStatusCode === undefined ? {} : { statusCode: upstreamStatusCode }),
    };
    // The health machine owns the outcome. A 202 that carries a rate limit is
    // already classified as `rate_limit_transient` with a real cooldown by
    // `classifyAccountError`, so writing `degraded`/`cooldownUntil: null` here
    // only clobbered that cooldown with a state nothing recovers from.
    await recordAccountFailure(db, accountId, dispatchError, failureEvidence)
      .then((classification) => {
        if (classification?.mutatesAccount) void invalidator?.invalidate();
      })
      .catch(() => {});
  }
  // Symmetric: a successful probe proves the account works, so recover it
  // (a degraded account flips back to active instead of staying stale).
  // recordAccountSuccess is a no-op write for already-healthy accounts and
  // never throws.
  if (dispatchError === undefined && accountId) {
    await recordAccountSuccess(db, accountId, modelId)
      .then((recovered) => {
        if (recovered) void invalidator?.invalidate();
      })
      .catch(() => {});
  }
}

/** The connectivity verdict a probe's event stream and dispatch error yield. */
export interface ProbeVerdict {
  readonly ok: boolean;
  readonly errorMessage: string | undefined;
  readonly usage: UsageRecord | undefined;
  /**
   * The HTTP status this probe outcome stands for — 200 on success, otherwise
   * the failing error's own status. A probe has no client response of its own,
   * so this is what the console records and what the single-probe route
   * answers with: an upstream 429 stays a 429 instead of collapsing to a
   * gateway-blaming 500.
   */
  readonly httpStatus: number;
  /** Failure category (the `GatewayError` code); absent on success. */
  readonly code: string | undefined;
  /** Which boundary produced the failure; absent on success. */
  readonly origin: GatewayErrorOrigin | undefined;
}

/**
 * Phase 8 — turn the probe's event stream and any dispatch error into the
 * verdict. Reasoning-only models can exhaust the tiny probe budget before
 * emitting visible text: a `length`-capped run that still produced reasoning
 * content proves connectivity, so count it as a pass.
 */
export function computeProbeVerdict(args: {
  readonly events: readonly CanonicalEvent[];
  readonly dispatchError: unknown;
  readonly providerId: string;
  readonly modelId: string;
  readonly wireFamily: WireFamily;
  readonly endpointPath: string;
}): ProbeVerdict {
  const { events, dispatchError, providerId, modelId, wireFamily, endpointPath } = args;
  const terminal = events.find((event) => event.type === "terminal");
  const producedReasoning = events.some(
    (event) => event.type === "content_delta" && event.content.kind === "reasoning",
  );
  // Any visible output proves the model answered, so a run the probe's own
  // small output budget cut short is a pass, not a failure. Without this the
  // reduced probe budget would turn a healthy chat model that answers in more
  // than a few tokens into a false "refused".
  const producedVisible = events.some(
    (event) =>
      event.type === "content_delta" &&
      (event.content.kind === "text" || event.content.kind === "refusal") &&
      event.content.text.trim().length > 0,
  );
  const cappedButProduced =
    terminal?.type === "terminal" &&
    terminal.state === "complete" &&
    terminal.stop_reason === "length" &&
    (producedReasoning || producedVisible);
  // A complete terminal with nothing in it is not evidence the model works: an
  // upstream can answer 200 with an empty body. `hasMeaningfulOutput` is the
  // same predicate the dispatch loop uses to reject that shape, so the verdict
  // agrees with it instead of reading an empty run as a pass.
  const producedOutput = producedVisible || producedReasoning || hasMeaningfulOutput(events);
  const ok =
    dispatchError === undefined &&
    terminal?.type === "terminal" &&
    producedOutput &&
    (terminal.state === "complete" || cappedButProduced);
  let errorMessage: string | undefined;
  if (dispatchError !== undefined) {
    const base =
      dispatchError instanceof GatewayError
        ? dispatchError.message
        : dispatchError instanceof Error
          ? dispatchError.message
          : "Model probe failed";
    // Present upstream errors with provider/wire/status context instead of a
    // raw JSON blob like "{\"error\":\"Not Found\",\"success\":false}".
    // Try to unwrap a JSON-stringified error body first.
    let pretty = base;
    const trimmed = base.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const inner =
          typeof parsed.error === "string"
            ? parsed.error
            : typeof parsed.message === "string"
              ? parsed.message
              : undefined;
        if (inner) pretty = inner;
      } catch {
        // Malformed or non-standard JSON error payloads safely retain original error message.
      }
    }
    const status =
      dispatchError instanceof GatewayError && typeof dispatchError.status === "number"
        ? dispatchError.status
        : undefined;
    // Only an upstream-origin error carries the provider's own status. A
    // gateway-authored failure (deadline, admission, pool) has a status of its
    // own, and labelling it "(upstream 504)" sent operators to the provider's
    // logs for a timeout this router produced.
    const upstreamOwned =
      dispatchError instanceof GatewayError && dispatchError.origin === "upstream";
    const wireLabel = `${wireFamily} ${endpointPath}`;
    const statusLabel =
      status === undefined ? "" : upstreamOwned ? ` (upstream ${status})` : ` (${status})`;
    // An upstream failure is the provider's own sentence, not this gateway's.
    // Vendors answer with text that sounds like a routing verdict — xingchi's
    // 503 body is literally "No available accounts" — so an unattributed
    // passthrough reads as "the gateway has no account for this model" and
    // sends the operator looking for a catalog problem that does not exist.
    // Exactly one sentence is emitted: the provider's, labelled as such.
    const body = upstreamOwned ? `upstream error: ${pretty}` : pretty;
    errorMessage = `${providerId}/${modelId} via ${wireLabel} — ${body}${statusLabel}`;
    // Surface the upstream request id when present for quick log correlation.
    if (
      dispatchError instanceof GatewayError &&
      typeof dispatchError.details.upstreamRequestId === "string"
    ) {
      errorMessage += ` [req ${dispatchError.details.upstreamRequestId}]`;
    }
  } else if (terminal?.type === "terminal" && terminal.state !== "complete") {
    errorMessage = terminal.stop_reason ?? "Model probe failed";
  } else {
    errorMessage = undefined;
  }
  const usage = terminal?.type === "terminal" ? terminal.usage : undefined;
  // The probe has no client response of its own, so the verdict carries the
  // status this outcome stands for. A typed failure keeps its own status and
  // code — the same contract live dispatch records — instead of collapsing to
  // a gateway-blaming 500; only a genuinely unclassified throw becomes one.
  const gateway = dispatchError instanceof GatewayError ? dispatchError : undefined;
  const httpStatus = ok
    ? 200
    : gateway?.status ?? (dispatchError === undefined ? 502 : 500);
  const code = ok ? undefined : gateway?.code ?? "unknown_error";
  const origin = ok ? undefined : gateway?.origin ?? "gateway";
  return { ok, errorMessage, usage, httpStatus, code, origin };
}
